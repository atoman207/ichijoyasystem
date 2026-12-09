import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AttachmentParent, Channel, Database, Inquiry, ServiceCategory, StoreId } from "@/lib/db/types";
import { addAudit, nextNumber, nowIso } from "@/lib/db/store";
import { CATEGORY_LABEL } from "@/lib/constants";
import { detectType } from "@/lib/attachments";
import { customerHasPhone } from "@/lib/customer-contacts";
import { LINE_GROUP_ID_RE, LINE_GROUP_PURPOSE_LABEL, ensureLineGroup, findLineGroup, lineGroupName, touchLineGroups, trimPending, type LineGroup, type PendingLineMessage } from "@/lib/line-groups";
import { addInbound } from "@/lib/inbound/feed";
import { isQuoteLineFile } from "@/lib/costing/inbox";
import { matchLinkCode, talkOrderers, redeemLinkCode, type TalkOrderers } from "@/lib/supplier-talk";
import type { PushPayload } from "@/lib/notify/push";

/**
 * 外部からの受信 (LINE・Chatwork・Web フォーム) をやりとり履歴・問い合わせに登録する
 * ------------------------------------------------------------
 * - 署名・共有鍵を確かめてから呼ぶ (各ルート)
 * - 同じメッセージを 2 回受け取っても 1 件だけ登録する (メッセージの ID から記録の ID を決める)
 * - 登録した人は "system" (画面では「システム (外部連携)」)
 * - 受け取ったメッセージは通知の一覧 (src/lib/inbound/feed.ts の addInbound) にも足し、届いた店舗の社員と本部・管理者のベルに出す
 */

export const SYSTEM_USER = "system";

/** HMAC-SHA256 (base64) の署名を一定時間で比べる */
export function verifyHmac(key: string | Buffer, body: string, signature: string | null): boolean {
  if (!signature) return false;
  const expected = Buffer.from(createHmac("sha256", key).update(body).digest("base64"));
  const given = Buffer.from(signature.trim());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const safeId = (v: string) => v.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
const digits = (v: string | undefined) => (v ?? "").replace(/[^0-9]/g, "");

/** 未対応の問い合わせ (同じ相手からの続きのメッセージはここに追記する) */
function openInquiry(db: Database, refPrefix: string): Inquiry | undefined {
  return db.inquiries.find((i) => i.sourceRef?.startsWith(refPrefix) && (i.status === "new" || i.status === "in_progress"));
}

/* ---------------- LINE ---------------- */

export interface LineEvent {
  type?: string;
  timestamp?: number;
  webhookEventId?: string;
  /** 返信のトークン (受け取ってすぐ 1 回だけ。応答のメッセージは送信の通数に数えられない) */
  replyToken?: string;
  source?: { type?: string; userId?: string; groupId?: string; roomId?: string };
  message?: { id?: string; type?: string; text?: string; fileName?: string; contentProvider?: { type?: string } };
}

const LINE_TYPE_LABEL: Record<string, string> = { image: "[画像]", video: "[動画]", audio: "[音声]", file: "[ファイル]", location: "[位置情報]", sticker: "[スタンプ]" };

/** 受信のあとで LINE から本体を取得して添付ファイルに保存する写真・資料 */
export interface LineMediaJob {
  messageId: string;
  fileName: string;
  parentType: Extract<AttachmentParent, "order" | "customer" | "inquiry">;
  parentId: string;
  /** 保存したら本文を書き換えるやりとり履歴 */
  logId?: string;
  caption?: string;
}

export interface LineInboundResult {
  recorded: number;
  media: LineMediaJob[];
  /** 名前を LINE から取得するグループ */
  groupsToName: string[];
  /** 施工事例写真・整理整頓の確認のグループの写真 (受信のあとでこのサーバーに保存する。src/lib/line-photos.ts) */
  held: LineHeldJob[];
  /** 協力業者様の見積書らしいファイル (受信のあとで取得して「届いた見積書」にする。src/lib/costing/inbox.ts) */
  quotes: LineQuoteJob[];
  /** 仕入先様から届いた写真・ファイル (受信のあとで取得して発注のトークに保存する。src/lib/supplier-talk.ts) */
  talkFiles?: LineTalkFileJob[];
  /** 発注した社員へのプッシュ通知 (仕入先様からの返信) */
  pushes?: { userIds: string[]; payload: PushPayload }[];
  /** 応答のメッセージ (LINE の連携ができたときのお礼) */
  replies?: { token: string; text: string }[];
}

/** 仕入先様の写真・ファイルを発注のトークに保存する依頼 */
export interface LineTalkFileJob {
  messageId: string;
  fileName: string;
  supplierId: string;
  /** やりとりの記録の ID (cl_line_<メッセージ>) */
  logId: string;
}

/** LINE の連携ができたときに仕入先様へ返す文 */
export const LINK_DONE_REPLY = "株式会社一畳屋です。LINE の連携が完了しました。今後の発注のご連絡はこのトークでお送りします。ご返信もこのトークにお願いいたします。よろしくお願いいたします。";

/** 仕入先様からのメッセージの通知の宛先と見出し (発注した社員だけ。発注が見つからなければ本部・管理者) */
function supplierNotice(db: Database, supplierId: string, supplierName: string, text: string, at: string, via: string): { t: TalkOrderers; ref: string; push?: { userIds: string[]; payload: PushPayload } } {
  const t = talkOrderers(db, supplierId, text, at);
  const ref = t.po ? `発注書 ${t.po.number} の返信` : "仕入先・協力業者";
  const push = t.userIds.length ? { userIds: t.userIds, payload: { title: `${supplierName} から返信 (${via})`, body: `${t.po ? `${t.po.number}: ` : ""}${text.replace(/\s+/g, " ").slice(0, 120)}`, url: `/purchase-orders/talk/${supplierId}`, tag: `talk-${supplierId}`, priority: true } } : undefined;
  return { t, ref, push };
}

/** 届いた見積書にする LINE のファイル */
export interface LineQuoteJob {
  messageId: string;
  fileName: string;
  at: string;
  from: string;
  fromDetail?: string;
  supplierId?: string;
  /** ひも付けたグループの受注 (案件の候補) */
  caseHint?: string;
  storeId?: StoreId;
  /** 差出人の印 (g:グループ / l:ユーザー。同じ差出人から前に届いた見積書の案件を候補にする) */
  senderKey?: string;
}

/** 用途のグループ (施工事例写真・整理整頓の確認) の写真を、受信のあとで取得してこのサーバーに保存する依頼 */
export interface LineHeldJob {
  groupId: string;
  messageId: string;
  fileName: string;
}

export const LINE_MEDIA_SAVING = "(写真・資料に保存しています)";
export const LINE_MEDIA_SAVED = "(写真・資料に保存しました)";
export const LINE_MEDIA_APP = "(LINE のアプリで確認してください)";

/** 写真・資料として保存するファイル名 (保存できない種類は undefined) */
export function lineMediaFileName(m: { id: string; type?: string; fileName?: string; contentProvider?: { type?: string } }, at: string): string | undefined {
  if (m.contentProvider?.type === "external") return undefined;
  const stamp = at.slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
  const name = m.type === "image" ? `LINE_${stamp}_${m.id}.jpg` : m.type === "file" ? (m.fileName || `LINE_${stamp}_${m.id}`).slice(0, 200) : undefined;
  return name && detectType(name, "") ? name : undefined;
}

function lineText(m: { type?: string; text?: string; fileName?: string }, saving: boolean): string {
  if (m.type === "text") return String(m.text ?? "");
  return `${LINE_TYPE_LABEL[m.type ?? ""] ?? "[メッセージ]"}${m.fileName ? ` ${m.fileName}` : ""} ${saving ? LINE_MEDIA_SAVING : LINE_MEDIA_APP}`;
}

/**
 * LINE の Webhook のイベントを登録する
 * - 1 対 1: 登録済みのお客様・協力業者 → やりとり履歴 / 未登録 → 問い合わせ (入口: LINE)
 * - グループ・複数人トーク: 案件・協力業者にひも付けたグループ → 案件のやりとり履歴 / 未登録 → グループの一覧に保留 (設定 → 外部連携・AI)
 * - 写真・ファイルは media に入れ、ルートが応答のあとで取得して添付ファイルに保存する
 */
export function recordLineEvents(db: Database, events: LineEvent[]): LineInboundResult {
  const res: LineInboundResult = { recorded: 0, media: [], groupsToName: [], held: [], quotes: [], talkFiles: [], pushes: [], replies: [] };
  for (const ev of events) {
    const at = new Date(Number.isFinite(ev.timestamp) ? Number(ev.timestamp) : Date.now()).toISOString();
    const groupId = ev.source?.type === "group" ? ev.source.groupId : ev.source?.type === "room" ? ev.source.roomId : undefined;
    const kind = ev.source?.type === "room" ? "room" : "group";

    // 公式アカウントがグループに招待された・グループから外れた
    if (ev.type === "join" && groupId && LINE_GROUP_ID_RE.test(groupId)) {
      const g = ensureLineGroup(db, groupId, kind, at);
      g.status = "joined";
      delete g.leftAt;
      if (kind === "group") res.groupsToName.push(groupId);
      addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "settings", entityId: groupId, entityLabel: lineGroupName(g), summary: "LINE の公式アカウントがグループに参加しました (設定 → 外部連携・AI、または受注の画面で案件にひも付けてください)" });
      res.recorded++;
      continue;
    }
    if (ev.type === "leave" && groupId) {
      const g = findLineGroup(db, groupId);
      if (g) {
        g.status = "left";
        g.leftAt = at;
        touchLineGroups(db, SYSTEM_USER);
        addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: groupId, entityLabel: lineGroupName(g), summary: "LINE の公式アカウントがグループから退出しました" });
        res.recorded++;
      }
      continue;
    }

    if (ev.type !== "message" || !ev.message?.id) continue;
    const msgId = safeId(ev.message.id);
    if (!msgId) continue;
    const logId = `cl_line_${msgId}`;
    if (db.commLogs.some((c) => c.id === logId) || db.inquiries.some((i) => i.id === `inq_line_${msgId}`)) continue;
    const fileName = lineMediaFileName({ ...ev.message, id: msgId }, at);

    // ---- グループ・複数人トーク ----
    if (groupId) {
      if (!LINE_GROUP_ID_RE.test(groupId)) continue;
      const g = ensureLineGroup(db, groupId, kind, at);
      if (g.status === "left") {
        g.status = "joined";
        delete g.leftAt;
      }
      if (!g.name && kind === "group" && !res.groupsToName.includes(groupId)) res.groupsToName.push(groupId);
      if (g.pending.some((p) => p.id === msgId)) continue;
      g.lastMessageAt = at;
      g.messageCount = (g.messageCount ?? 0) + 1;
      const pm: PendingLineMessage = { id: msgId, at, userId: ev.source?.userId, type: ev.message.type ?? "", text: ev.message.type === "text" ? String(ev.message.text ?? "").slice(0, 5000) : "", fileName: ev.message.type === "file" ? ev.message.fileName : undefined };
      // 協力業者様の見積書: 業者のグループのファイル・写真 / 案件にひも付けた現場のグループの PDF / そのほかのグループは名前に「見積」「内訳」のある PDF
      if (fileName && isQuoteLineFile(pm.fileName ?? fileName, { fromSupplier: Boolean(g.supplierId), siteGroup: Boolean(g.orderId) })) {
        const supplier = g.supplierId ? db.suppliers.find((x) => x.id === g.supplierId) : undefined;
        res.quotes.push({ messageId: msgId, fileName: pm.fileName ?? fileName, at, from: supplier?.name ?? lineSender(db, pm.userId), fromDetail: `LINE グループ: ${lineGroupName(g)}`, supplierId: supplier?.id, caseHint: g.orderId, storeId: g.storeId, senderKey: pm.userId && !db.customers.some((c) => c.lineId === pm.userId) ? `l:${pm.userId}` : `g:${groupId}` });
      }
      if (!g.orderId && !g.supplierId) {
        // ひも付け前・用途のグループ (店舗別・クレーム報告など) はグループのメッセージとして残す
        g.pending.push(pm);
        trimPending(g);
        addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: lineSender(db, pm.userId), fromDetail: lineGroupName(g), text: lineText(pm, false).replace(` ${LINE_MEDIA_APP}`, ""), storeId: g.storeId ?? "hq", href: lineGroupHref(g), ref: g.purpose ? LINE_GROUP_PURPOSE_LABEL[g.purpose].replace(/ \(.*\)$/, "") : "ひも付け前の LINE グループ" });
        // 施工事例写真・整理整頓の確認のグループの写真は、LINE のサーバーに一定期間しか残らないため受信のあとでこのサーバーに保存する
        if ((g.purpose === "photos" || g.purpose === "tidy") && pm.type === "image" && fileName) res.held.push({ groupId, messageId: msgId, fileName });
        res.recorded++;
        continue;
      }
      const job = recordLineGroupMessage(db, g, pm, Boolean(fileName), true, res);
      if (job) res.media.push(job);
      res.recorded++;
      continue;
    }

    // ---- 1 対 1 ----
    const userId = ev.source?.userId;
    if (!userId) continue;
    const customer = db.customers.find((c) => c.lineId === userId);
    // 仕入先様が連携番号を送った: この LINE を仕入先に登録する (お客様として登録済みの LINE は除く)
    const code = !customer && ev.message.type === "text" ? matchLinkCode(db, String(ev.message.text ?? ""), Date.parse(at)) : undefined;
    if (code) {
      const linked = redeemLinkCode(db, code.code, userId, at);
      if (linked) {
        const by = talkCodeIssuer(db, code.code);
        db.commLogs.push({ id: logId, supplierId: linked.id, storeId: "hq", channel: "line", direction: "inbound", subject: "LINE: 連携番号", body: `連携番号 ${code.code} が届き、この LINE を ${linked.name} に登録しました`, at, userId: SYSTEM_USER });
        addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: linked.id, entityLabel: linked.name, summary: "仕入先様から連携番号が届き、LINE を登録しました (1 対 1 のトーク)", storeId: "hq", changes: [{ field: "lineId", before: "", after: "登録あり (連携番号)" }] });
        linked.updatedAt = nowIso();
        addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: linked.name, fromDetail: "LINE (1 対 1)", text: "LINE の連携が完了しました。このトークで発注・やりとりができます", storeId: "hq", href: `/purchase-orders/talk/${linked.id}`, ref: "仕入先・協力業者", party: "supplier", ...(by ? { toUserIds: [by] } : {}) });
        if (ev.replyToken) res.replies!.push({ token: ev.replyToken, text: LINK_DONE_REPLY });
        res.recorded++;
        continue;
      }
    }
    const supplier = customer ? undefined : db.suppliers.find((s) => s.lineId === userId);
    // 協力業者・仕入先の写真は発注のトークに保存する (案件は分からないため添付ファイルにはしない)
    const saveTo = customer ? { parentType: "customer" as const, parentId: customer.id } : undefined;
    if (customer || supplier) {
      const text = lineText(ev.message, Boolean(fileName && (saveTo || supplier)));
      db.commLogs.push({ id: logId, customerId: customer?.id, supplierId: supplier?.id, storeId: customer?.storeId ?? "hq", channel: "line", direction: "inbound", subject: `LINE: ${text.slice(0, 30)}`, body: text, at, userId: SYSTEM_USER });
      addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "comm", entityId: logId, entityLabel: customer?.name ?? supplier?.name ?? "", summary: `LINE のメッセージを受信 (${customer ? `お客様: ${customer.name}` : `協力業者・仕入先: ${supplier!.name}`})`, storeId: customer?.storeId ?? "hq" });
      if (fileName && saveTo) res.media.push({ messageId: msgId, fileName, ...saveTo, logId, caption: "LINE で受信" });
      // 協力業者様から 1 対 1 で届いた PDF・写真は「届いた見積書」に (案件はあとで選ぶ)
      if (supplier && fileName && isQuoteLineFile(ev.message.fileName ?? fileName, { fromSupplier: true })) res.quotes.push({ messageId: msgId, fileName: ev.message.fileName ?? fileName, at, from: supplier.name, fromDetail: "LINE (1 対 1)", supplierId: supplier.id, senderKey: `l:${userId}` });
      if (supplier && fileName) res.talkFiles!.push({ messageId: msgId, fileName: ev.message.fileName ?? fileName, supplierId: supplier.id, logId });
      const plain = lineText(ev.message, false).replace(` ${LINE_MEDIA_APP}`, "");
      if (customer) addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: `${customer.name} 様`, fromDetail: "LINE (1 対 1)", text: plain, storeId: customer.storeId ?? "hq", href: `/customers/${customer.id}`, ref: "お客様", party: "customer" });
      else {
        const n = supplierNotice(db, supplier!.id, supplier!.name, plain, at, "LINE");
        addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: supplier!.name, fromDetail: "LINE (1 対 1)", text: plain, storeId: "hq", href: `/purchase-orders/talk/${supplier!.id}`, ref: n.ref, party: "supplier", ...(n.t.userIds.length ? { toUserIds: n.t.userIds } : {}) });
        if (n.push) res.pushes!.push(n.push);
      }
      res.recorded++;
      continue;
    }
    // 登録していない相手からの、名前に「見積」「内訳」のある PDF (協力業者様が公式アカウントに送ったなど) も「届いた見積書」に (問い合わせの登録はいつもどおり)
    if (fileName && isQuoteLineFile(ev.message.fileName ?? fileName, { fromSupplier: false })) res.quotes.push({ messageId: msgId, fileName: ev.message.fileName ?? fileName, at, from: "LINE (未登録の相手)", fromDetail: "LINE (1 対 1)", senderKey: `l:${userId}` });
    const text = lineText(ev.message, Boolean(fileName));
    const ref = `line:${userId}`;
    const open = openInquiry(db, ref);
    if (open) {
      open.detail = `${open.detail}\n\n[${at.slice(0, 16).replace("T", " ")}] ${text}`.slice(0, 8000);
      open.updatedAt = nowIso();
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "inquiry", entityId: open.id, entityLabel: open.number, summary: "LINE の続きのメッセージを追記", storeId: open.storeId });
      if (fileName) res.media.push({ messageId: msgId, fileName, parentType: "inquiry", parentId: open.id, caption: "LINE で受信" });
      addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: open.contactName || "LINE のお客様", fromDetail: "LINE (1 対 1)", text: lineText(ev.message, false).replace(` ${LINE_MEDIA_APP}`, ""), storeId: open.storeId, href: `/inquiries/${open.id}`, ref: `問い合わせ ${open.number}`, party: "customer" });
      res.recorded++;
      continue;
    }
    const inqId = `inq_line_${msgId}`;
    res.recorded += createInquiry(db, { id: inqId, channel: "line", storeId: "hq", contactName: "LINE のお客様 (未登録)", summary: text.split(/\r?\n/)[0].slice(0, 60) || "LINE のメッセージ", detail: `${text}\n\nLINE ユーザー ID: ${userId} (お客様を登録するときは顧客情報の LINE ID に入れると、次から自動でひも付きます)`, receivedAt: at, sourceRef: `${ref}:${msgId}` });
    if (fileName) res.media.push({ messageId: msgId, fileName, parentType: "inquiry", parentId: inqId, caption: "LINE で受信" });
    const created = db.inquiries.find((i) => i.id === inqId);
    addInbound(db, { id: `line_${msgId}`, channel: "line", at, from: "LINE のお客様 (未登録)", fromDetail: "LINE (1 対 1)", text: lineText(ev.message, false).replace(` ${LINE_MEDIA_APP}`, ""), storeId: created?.storeId ?? "hq", href: `/inquiries/${inqId}`, ref: created ? `新しい問い合わせ ${created.number}` : "新しい問い合わせ", party: "customer" });
  }
  return res;
}

/** 連携番号を発行した社員 (連携ができたことを知らせる) */
function talkCodeIssuer(db: Database, code: string): string | undefined {
  const v = db.settings.find((x) => x.id === "supplier_talk")?.value as { codes?: Record<string, { by?: string }> } | undefined;
  const by = v?.codes?.[code]?.by;
  return by && db.users.some((u) => u.id === by && u.active) ? by : undefined;
}

/** LINE の送り主 (登録済みのお客様・協力業者なら名前) */
function lineSender(db: Database, userId: string | undefined): string {
  const c = userId ? db.customers.find((x) => x.lineId === userId) : undefined;
  if (c) return `${c.name} 様`;
  const s = userId ? db.suppliers.find((x) => x.lineId === userId) : undefined;
  return s?.name ?? "グループのメンバー";
}

/** 用途のグループのメッセージを開く画面 (クレーム報告 = KPI のクレーム・手直し / 施工事例写真 = LINE の写真) */
function lineGroupHref(g: Pick<LineGroup, "purpose">): string | undefined {
  if (g.purpose === "quality") return "/kpi/quality";
  if (g.purpose === "photos" || g.purpose === "tidy") return "/materials/cases/line";
  return undefined;
}

/**
 * ひも付け済みのグループのメッセージを、案件 (受注) のやりとり履歴に登録する (mutate の中で呼ぶ)。
 * 写真・資料を保存するときは取得の依頼を返す
 */
export function recordLineGroupMessage(db: Database, g: LineGroup, m: PendingLineMessage, saveMedia: boolean, notify = true, res?: Pick<LineInboundResult, "talkFiles" | "pushes">): LineMediaJob | undefined {
  const logId = `cl_line_${m.id}`;
  if (db.commLogs.some((c) => c.id === logId)) return undefined;
  const order = g.orderId ? db.orders.find((o) => o.id === g.orderId) : undefined;
  const supplier = g.supplierId ? db.suppliers.find((s) => s.id === g.supplierId) : undefined;
  const senderCustomer = m.userId ? db.customers.find((c) => c.lineId === m.userId) : undefined;
  const senderSupplier = m.userId && !senderCustomer ? db.suppliers.find((s) => s.lineId === m.userId) : undefined;
  const fileName = saveMedia && order ? lineMediaFileName({ id: m.id, type: m.type, fileName: m.fileName }, m.at) : undefined;
  // 仕入先のグループ (案件にひも付けていない) の写真・ファイルは発注のトークに保存する
  const talkFile = saveMedia && !order && supplier && res ? lineMediaFileName({ id: m.id, type: m.type, fileName: m.fileName }, m.at) : undefined;
  const text = lineText(m, Boolean(fileName || talkFile));
  const gname = lineGroupName(g);
  const storeId = order?.storeId ?? "hq";
  db.commLogs.push({
    id: logId,
    customerId: order?.customerId,
    supplierId: supplier?.id ?? senderSupplier?.id,
    storeId,
    channel: "line",
    direction: "inbound",
    subject: `LINE (${gname.slice(0, 20)}): ${text.slice(0, 30)}`,
    body: text,
    at: m.at,
    userId: SYSTEM_USER,
    relatedType: order ? "order" : undefined,
    relatedId: order?.id,
    contactName: senderCustomer?.name ?? senderSupplier?.name ?? (m.userId ? "グループのメンバー" : undefined),
  });
  addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "comm", entityId: logId, entityLabel: order?.number ?? supplier?.name ?? gname, summary: `LINE グループ「${gname}」のメッセージを受信${order ? ` (案件 ${order.number})` : ""}`, storeId });
  // グループを案件にひも付けたときに保留のメッセージを移す (notify = false) は、届いたときに通知済みなので足さない
  if (talkFile && supplier) res!.talkFiles?.push({ messageId: m.id, fileName: m.fileName ?? talkFile, supplierId: supplier.id, logId });
  const plain = lineText(m, false).replace(` ${LINE_MEDIA_APP}`, "");
  if (notify && !order && supplier) {
    // 仕入先のグループ (TAKEDA様のグループなど): 発注した社員だけに知らせる
    const n = supplierNotice(db, supplier.id, supplier.name, plain, m.at, "LINE グループ");
    addInbound(db, { id: `line_${m.id}`, channel: "line", at: m.at, from: senderSupplier?.name ?? supplier.name, fromDetail: gname, text: plain, storeId, href: `/purchase-orders/talk/${supplier.id}`, ref: n.ref, party: "supplier", ...(n.t.userIds.length ? { toUserIds: n.t.userIds } : {}) });
    if (n.push) res?.pushes?.push(n.push);
  } else if (notify) addInbound(db, { id: `line_${m.id}`, channel: "line", at: m.at, from: senderCustomer ? `${senderCustomer.name} 様` : senderSupplier?.name ?? "グループのメンバー", fromDetail: gname, text: plain, storeId, href: order ? `/orders/${order.id}` : supplier ? `/purchase-orders/talk/${supplier.id}` : undefined, ref: order ? `案件 ${order.number}` : supplier ? "協力業者・仕入先" : undefined, ...(senderSupplier || (supplier && !senderCustomer) ? { party: "supplier" as const } : senderCustomer ? { party: "customer" as const } : {}) });
  return fileName && order ? { messageId: m.id, fileName, parentType: "order", parentId: order.id, logId, caption: `LINE グループ「${gname}」で受信` } : undefined;
}

/* ---------------- Chatwork ---------------- */

export interface ChatworkPayload {
  webhook_event_type?: string;
  /** message_created: account_id (投稿した人) / mention_to_me: from_account_id (メンションした人) */
  webhook_event?: { message_id?: string | number; room_id?: string | number; account_id?: string | number; from_account_id?: string | number; body?: string; send_time?: number };
}

/** Chatwork の投稿: 協力業者・仕入先のルーム (ルーム ID を登録した取引先) の投稿をやりとり履歴に登録する */
export function recordChatworkEvent(db: Database, p: ChatworkPayload, selfAccountId?: string): "recorded" | "ignored" {
  const ev = p.webhook_event;
  if (!ev || !["message_created", "mention_to_me"].includes(p.webhook_event_type ?? "")) return "ignored";
  const room = String(ev.room_id ?? "");
  const msgId = safeId(String(ev.message_id ?? ""));
  if (!room || !msgId) return "ignored";
  if (selfAccountId && String(ev.account_id ?? ev.from_account_id ?? "") === selfAccountId) return "ignored";
  const supplier = db.suppliers.find((s) => s.chatworkRoomId === room);
  if (!supplier) return "ignored";
  const logId = `cl_cw_${msgId}`;
  if (db.commLogs.some((c) => c.id === logId)) return "ignored";
  const body = String(ev.body ?? "").replace(/\[(To|rp|toall)[^\]]*\][^\n]*\n?/g, "").trim() || String(ev.body ?? "");
  // こちらから送った投稿 (送信履歴に同じ本文がある) は受信として数えない
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  if (db.deliveries.some((d) => d.channel === "chatwork" && d.recipient === room && d.createdAt >= since && d.body.trim() === body)) return "ignored";
  const at = new Date(Number.isFinite(ev.send_time) ? Number(ev.send_time) * 1000 : Date.now()).toISOString();
  db.commLogs.push({ id: logId, supplierId: supplier.id, storeId: "hq", channel: "chatwork", direction: "inbound", subject: `Chatwork: ${body.slice(0, 30)}`, body, at, userId: SYSTEM_USER });
  addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "comm", entityId: logId, entityLabel: supplier.name, summary: `Chatwork の投稿を受信 (${supplier.name})`, storeId: "hq" });
  const n = supplierNotice(db, supplier.id, supplier.name, body, at, "Chatwork");
  addInbound(db, { id: `cw_${msgId}`, channel: "chatwork", at, from: supplier.name, fromDetail: "Chatwork", text: body, storeId: "hq", href: `/purchase-orders/talk/${supplier.id}`, ref: n.ref, party: "supplier", ...(n.t.userIds.length ? { toUserIds: n.t.userIds } : {}) });
  return "recorded";
}

/* ---------------- Web フォーム ---------------- */

export interface WebFormInput {
  id?: string;
  name?: string;
  kana?: string;
  phone?: string;
  email?: string;
  postalCode?: string;
  address?: string;
  category?: string;
  message?: string;
  store?: string;
}

/** Web フォームの送信を問い合わせ (入口: Webフォーム) にする。電話・メールが一致するお客様がいればひも付ける */
export function recordWebForm(db: Database, f: WebFormInput): { created: boolean; inquiry?: Inquiry; error?: string } {
  const name = (f.name ?? "").trim().slice(0, 60);
  const message = (f.message ?? "").trim().slice(0, 4000);
  if (!name || !message) return { created: false, error: "name と message は必須です" };
  const extId = f.id ? safeId(f.id) : "";
  if (extId) {
    const dup = db.inquiries.find((i) => i.sourceRef === `web:${extId}`);
    if (dup) return { created: false, inquiry: dup };
  }
  const store = db.stores.find((s) => s.id === f.store || s.name === f.store || s.shortName === f.store);
  const catKey = (Object.keys(CATEGORY_LABEL) as ServiceCategory[]).find((k) => k === f.category || CATEGORY_LABEL[k] === f.category);
  const phone = digits(f.phone);
  const customer = db.customers.find((c) => customerHasPhone(c, phone) || (f.email && c.email && c.email.toLowerCase() === f.email.trim().toLowerCase()));
  const detail = [
    message,
    "",
    `お名前: ${name}${f.kana ? ` (${f.kana})` : ""}`,
    f.phone ? `電話: ${f.phone}` : "",
    f.email ? `メール: ${f.email}` : "",
    f.postalCode || f.address ? `住所: ${f.postalCode ? `〒${f.postalCode} ` : ""}${f.address ?? ""}` : "",
  ]
    .filter((l, i) => i < 2 || l)
    .join("\n");
  const id = `inq_web_${extId || Date.now().toString(36)}`;
  const inq = buildInquiry(db, { id, channel: "web", storeId: store?.id ?? customer?.storeId ?? "hq", contactName: customer?.name ?? name, contactPhone: f.phone, customerId: customer?.id, category: catKey, summary: message.split(/\r?\n/)[0].slice(0, 60), detail, receivedAt: nowIso(), sourceRef: extId ? `web:${extId}` : "web" });
  db.inquiries.push(inq);
  addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `Web フォームから問い合わせを受信 (${name}${customer ? ` / 既存のお客様 ${customer.code}` : ""})`, storeId: inq.storeId });
  if (customer) db.commLogs.push({ id: `cl_${inq.id}`, customerId: customer.id, storeId: inq.storeId, channel: "web", direction: "inbound", subject: inq.summary, body: message, at: inq.receivedAt, userId: SYSTEM_USER, relatedType: "inquiry", relatedId: inq.id });
  return { created: true, inquiry: inq };
}

export function buildInquiry(db: Database, p: { id: string; channel: Channel; storeId: StoreId; contactName: string; contactPhone?: string; customerId?: string; category?: ServiceCategory; summary: string; detail: string; receivedAt: string; sourceRef: string }): Inquiry {
  return {
    id: p.id,
    number: nextNumber(db, "INQ", db.inquiries, p.receivedAt.slice(0, 10)),
    customerId: p.customerId,
    contactName: p.contactName,
    contactPhone: p.contactPhone || undefined,
    channel: p.channel,
    storeId: p.storeId,
    category: p.category ?? "other",
    summary: p.summary,
    detail: p.detail,
    status: "new",
    receivedAt: p.receivedAt,
    createdBy: SYSTEM_USER,
    updatedAt: nowIso(),
    source: "app",
    sourceRef: p.sourceRef,
  };
}

function createInquiry(db: Database, p: Parameters<typeof buildInquiry>[1]): number {
  const inq = buildInquiry(db, p);
  db.inquiries.push(inq);
  addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `${p.channel === "line" ? "LINE" : "外部"}から問い合わせを受信 (${p.summary})`, storeId: inq.storeId });
  return 1;
}
