import type { CommLog, Database, PurchaseOrder, Supplier } from "@/lib/db/types";

/**
 * 仕入先・協力業者とのやりとり (発注のトーク。お客様のご要望 2026-12-09「■1 LINE・メールでの発注」)
 * ------------------------------------------------------------
 * - 仕入先様と会社の LINE 公式アカウントの 1 対 1 のトーク (TAKEDA様 = 古賀様) を、システムの仕入先にひも付ける「連携番号」
 *   (仕入先の画面・発注のトークの画面で発行 → 仕入先様が公式アカウントに番号だけを送る → その LINE を仕入先に登録。取り違えないため)
 * - 仕入先様からの返信 (LINE・メール・FAX) を知らせるのは、発注した社員だけ (talkOrderers: 本文の発注番号の発注書 → なければ最近送った発注書)。
 *   発注が見つからないメッセージは、これまでどおり本部・管理者に知らせる
 * - 発注のトークの画面 (/purchase-orders/talk/<仕入先>) は全社員が見る: どの店舗の社員が何を発注したか・仕入先様とのやりとり (届いた写真を含む)
 * 記録は settings の id = "supplier_talk" (連携番号・届いた写真の置き場所)。表・列は増やさない。import は型だけ (テストで直接読む)
 */

export const SUPPLIER_TALK_ID = "supplier_talk";
/** 連携番号の有効期限 (日) */
export const LINK_CODE_DAYS = 14;
/** 発注番号の書かれていない返信を、最近送った発注書の返信とみなす日数 */
export const ORDER_REPLY_DAYS = 30;

export interface SupplierLinkCode {
  supplierId: string;
  by: string;
  at: string;
  expires: string;
  /** 使った日時と LINE のユーザー ID */
  usedAt?: string;
  lineUserId?: string;
}

/** 仕入先様から届いた写真・ファイル (このサーバーの storage.ts に保存。キー = やりとりの記録の ID) */
export interface SupplierTalkFile {
  supplierId: string;
  key?: string;
  fileName: string;
  contentType?: string;
  size?: number;
  error?: string;
}

export interface SupplierTalkValue {
  codes?: Record<string, SupplierLinkCode>;
  files?: Record<string, SupplierTalkFile>;
}

export function talkValue(db: Pick<Database, "settings">): SupplierTalkValue {
  const v = (db.settings ?? []).find((s) => s.id === SUPPLIER_TALK_ID)?.value;
  return v && typeof v === "object" ? (v as SupplierTalkValue) : {};
}

/** mutate の中で書き換える (なければ作る) */
export function talkRow(db: Database, by: string): SupplierTalkValue {
  let row = db.settings.find((s) => s.id === SUPPLIER_TALK_ID);
  const now = new Date().toISOString();
  if (!row) {
    row = { id: SUPPLIER_TALK_ID, value: {}, updatedBy: by, updatedAt: now };
    db.settings.push(row);
  }
  if (!row.value || typeof row.value !== "object") row.value = {};
  row.updatedBy = by;
  row.updatedAt = now;
  return row.value as SupplierTalkValue;
}

/* ---------------- 連携番号 ---------------- */

const fold = (s: string) => s.normalize("NFKC");

/** 仕入先の有効な連携番号 (まだ使っていない・期限内) */
export function activeLinkCode(db: Pick<Database, "settings">, supplierId: string, now = Date.now()): (SupplierLinkCode & { code: string }) | undefined {
  const iso = new Date(now).toISOString();
  const hit = Object.entries(talkValue(db).codes ?? {}).find(([, c]) => c.supplierId === supplierId && !c.usedAt && c.expires > iso);
  return hit ? { ...hit[1], code: hit[0] } : undefined;
}

/** 連携番号を発行する (同じ仕入先の前の番号は使えなくする)。random = 0〜1 の乱数 (テストで固定) */
export function issueLinkCode(db: Database, supplierId: string, by: string, now = Date.now(), random: () => number = Math.random): string {
  const v = talkRow(db, by);
  const codes = (v.codes ??= {});
  const iso = new Date(now).toISOString();
  for (const [k, c] of Object.entries(codes)) {
    // 期限切れ・使った番号は 30 日で消す。同じ仕入先のまだ使っていない番号は取り消す
    if ((c.usedAt ?? c.expires) < new Date(now - 30 * 86_400_000).toISOString() || (c.supplierId === supplierId && !c.usedAt)) delete codes[k];
  }
  let code = "";
  for (let i = 0; i < 50 && (!code || codes[code]); i++) code = String(100000 + Math.floor(random() * 900000));
  codes[code] = { supplierId, by, at: iso, expires: new Date(now + LINK_CODE_DAYS * 86_400_000).toISOString() };
  return code;
}

/** 発行した番号を取り消す */
export function revokeLinkCode(db: Database, supplierId: string, by: string): boolean {
  const v = talkRow(db, by);
  let hit = false;
  for (const [k, c] of Object.entries(v.codes ?? {})) {
    if (c.supplierId === supplierId && !c.usedAt) {
      delete v.codes![k];
      hit = true;
    }
  }
  return hit;
}

/**
 * LINE のメッセージが連携番号か (番号だけ・「一畳屋 123456」「連携番号：123456」のような短い文)。
 * 有効な番号のときだけ返す (6 桁の数字でも、発行していない番号はふつうのメッセージ)
 */
export function matchLinkCode(db: Pick<Database, "settings">, text: string, now = Date.now()): { code: string; supplierId: string } | undefined {
  const t = fold(text).replace(/\s+/g, "");
  if (!t || t.length > 24) return undefined;
  const m = /^(?:一畳屋|いちじょうや|イチジョウヤ)?(?:の)?(?:連携|登録)?(?:番号|コード)?[:：]?(\d{6})(?:です|でした)?[。.!！]?$/.exec(t);
  if (!m) return undefined;
  const c = talkValue(db).codes?.[m[1]];
  if (!c || c.usedAt || c.expires <= new Date(now).toISOString()) return undefined;
  return { code: m[1], supplierId: c.supplierId };
}

/** 連携番号を使って LINE を仕入先に登録する (mutate の中)。登録した仕入先を返す */
export function redeemLinkCode(db: Database, code: string, lineUserId: string, at: string): Supplier | undefined {
  const v = talkRow(db, "system");
  const c = v.codes?.[code];
  if (!c || c.usedAt) return undefined;
  const supplier = db.suppliers.find((s) => s.id === c.supplierId);
  if (!supplier) return undefined;
  // ほかの仕入先に登録していた同じ LINE は外す (1 つの LINE = 1 つの仕入先)
  for (const s of db.suppliers) if (s.id !== supplier.id && s.lineId === lineUserId) s.lineId = undefined;
  supplier.lineId = lineUserId;
  c.usedAt = at;
  c.lineUserId = lineUserId;
  return supplier;
}

/* ---------------- 発注した社員 ---------------- */

/** 本文に書かれた発注番号 (PO-2026-0001・ＰＯ－２０２６－０００１・PO2026-1) */
export function poNumbersIn(text: string): string[] {
  const t = fold(text).replace(/[‐‑‒–—―ー−]/g, "-");
  const out: string[] = [];
  for (const m of t.matchAll(/PO\s*-?\s*(20\d{2})\s*-\s*(\d{1,5})(?!\d)/gi)) {
    const n = `PO-${m[1]}-${m[2].padStart(4, "0")}`;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** 発注書を送った日時 (送信済み・完了。取消は除く) */
const sentAtOf = (po: PurchaseOrder) => po.sentAt ?? po.issuedAt ?? po.createdAt;

/** 発注書を発注した社員 (送った人 = LINE・メール・FAX の送信 → 作った人)。有効な社員だけ */
export function poOrderers(db: Pick<Database, "users" | "deliveries" | "faxMessages">, po: PurchaseOrder): string[] {
  const ids: string[] = [];
  const sends = [
    ...db.deliveries.filter((d) => d.relatedType === "purchase_order" && d.relatedId === po.id && d.status === "sent").map((d) => ({ at: d.createdAt, by: d.userId })),
    ...(db.faxMessages ?? []).filter((f) => f.direction === "outbound" && f.purchaseOrderId === po.id && f.status !== "failed").map((f) => ({ at: f.at, by: f.userId })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  for (const s of sends.slice(0, 1)) ids.push(s.by);
  ids.push(po.createdBy);
  return [...new Set(ids)].filter((id) => db.users.some((u) => u.id === id && u.active));
}

export interface TalkOrderers {
  /** 返信と判断した発注書 */
  po?: PurchaseOrder;
  /** 発注番号が書かれていたか (書かれていなければ最近送った発注書) */
  byNumber: boolean;
  userIds: string[];
}

/**
 * 仕入先様からのメッセージを知らせる社員 = 発注した社員。
 * 本文の発注番号のその仕入先の発注書 → なければその仕入先に最近 (30 日) 送った発注書。どちらもなければ userIds は空 (本部・管理者に知らせる)
 */
export function talkOrderers(db: Pick<Database, "users" | "deliveries" | "faxMessages" | "purchaseOrders">, supplierId: string, text: string, at: string): TalkOrderers {
  const mine = db.purchaseOrders.filter((p) => p.supplierId === supplierId && p.status !== "draft" && p.status !== "cancelled");
  const nums = poNumbersIn(text);
  const named = nums.map((n) => mine.find((p) => p.number === n)).find(Boolean);
  if (named) return { po: named, byNumber: true, userIds: poOrderers(db, named) };
  const since = new Date(Date.parse(at) - ORDER_REPLY_DAYS * 86_400_000).toISOString();
  const recent = mine.filter((p) => (p.status === "sent" || p.status === "completed") && sentAtOf(p) >= since && sentAtOf(p) <= at).sort((a, b) => sentAtOf(b).localeCompare(sentAtOf(a)))[0];
  if (recent) return { po: recent, byNumber: false, userIds: poOrderers(db, recent) };
  return { byNumber: false, userIds: [] };
}

/* ---------------- やりとりの一覧 ---------------- */

export type TalkRowKind = "in" | "out" | "po";

export interface TalkRow {
  id: string;
  at: string;
  kind: TalkRowKind;
  /** line / email / fax / chatwork / phone ほか */
  channel: string;
  /** 送った社員 (out・po) */
  userId?: string;
  /** 相手の担当者・グループ */
  who?: string;
  subject?: string;
  body: string;
  po?: { id: string; number: string; storeId: string; version: number };
  file?: SupplierTalkFile;
  /** 送れなかった (送信の記録) */
  failed?: string;
}

const CHANNEL_OF_DELIVERY: Record<string, string> = { email: "email", line: "line", chatwork: "chatwork" };

/** 仕入先とのやりとり (古い順)。発注書の送信 (LINE・メール・FAX)・受信 (LINE・メール・FAX)・社員が残した記録 */
export function supplierTalkRows(db: Pick<Database, "commLogs" | "deliveries" | "faxMessages" | "purchaseOrders" | "settings">, supplierId: string): TalkRow[] {
  const files = talkValue(db).files ?? {};
  const pos = db.purchaseOrders.filter((p) => p.supplierId === supplierId);
  const poIds = new Set(pos.map((p) => p.id));
  const poRef = (id?: string) => {
    const p = id ? pos.find((x) => x.id === id) : undefined;
    return p ? { id: p.id, number: p.number, storeId: p.storeId, version: p.version } : undefined;
  };
  const rows: TalkRow[] = [];
  const logDeliveries = new Set<string>();
  for (const c of db.commLogs as CommLog[]) {
    if (c.supplierId !== supplierId) continue;
    if (c.deliveryId) logDeliveries.add(c.deliveryId);
    const d = c.deliveryId ? db.deliveries.find((x) => x.id === c.deliveryId) : undefined;
    rows.push({
      id: c.id,
      at: c.at,
      kind: c.direction === "inbound" ? "in" : "out",
      channel: c.channel,
      userId: c.direction === "outbound" ? c.userId : undefined,
      who: c.contactName,
      subject: c.subject,
      body: c.body,
      po: poRef(pos.find((p) => poNumbersIn(`${c.subject}\n${c.body}`).includes(p.number))?.id),
      file: files[c.id],
      failed: d && d.status !== "sent" ? (d.error ?? "送れませんでした") : undefined,
    });
  }
  for (const d of db.deliveries) {
    if (d.relatedType !== "purchase_order" || !d.relatedId || !poIds.has(d.relatedId) || logDeliveries.has(d.id) || d.status === "skipped") continue;
    rows.push({ id: d.id, at: d.createdAt, kind: "po", channel: CHANNEL_OF_DELIVERY[d.channel] ?? d.channel, userId: d.userId, who: d.recipientLabel, subject: d.subject, body: d.body, po: poRef(d.relatedId), failed: d.status !== "sent" ? (d.error ?? "送れませんでした") : undefined });
  }
  for (const f of db.faxMessages ?? []) {
    const mineFax = f.supplierId === supplierId || (f.purchaseOrderId && poIds.has(f.purchaseOrderId));
    if (!mineFax || f.triage === "junk") continue;
    const po = poRef(f.purchaseOrderId);
    if (f.direction === "outbound") rows.push({ id: f.id, at: f.at, kind: po ? "po" : "out", channel: "fax", userId: f.userId, subject: f.subject ?? (po ? `発注書 ${po.number} 第${f.poVersion ?? po.version}版` : "FAX"), body: f.provider === "manual" ? "FAX 機で送信 (記録)" : `FAX を送信 (${f.status === "sent" ? "送信完了" : f.status === "failed" ? "送れませんでした" : f.status === "unknown" ? "送れたか要確認" : "送信中"})`, po, failed: f.status === "failed" ? (f.lastError ?? "送れませんでした") : undefined });
    else rows.push({ id: f.id, at: f.at, kind: "in", channel: "fax", who: f.remoteName, subject: f.ai?.documentType ? `FAX: ${f.ai.documentType}` : "FAX を受信", body: f.ai?.summary ?? "", po });
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export interface TalkSupplier {
  supplier: Supplier;
  lastAt?: string;
  lastIn?: string;
  /** 最後の受信が最後の送信より新しい (仕入先様からの返事が最後) */
  replied: boolean;
  orders: number;
  line: boolean;
  email: boolean;
  fax: boolean;
}

/** 発注のトークの一覧 (発注・やりとりのある仕入先・LINE かメールを登録した仕入先。新しい順) */
export function talkSuppliers(db: Database, lineGroupSuppliers: Set<string> = new Set()): TalkSupplier[] {
  const out: TalkSupplier[] = [];
  for (const s of db.suppliers) {
    if (s.active === false) continue;
    const rows = supplierTalkRows(db, s.id);
    const line = Boolean(s.lineId) || lineGroupSuppliers.has(s.id);
    const email = Boolean(s.email);
    if (!rows.length && !line) continue;
    const lastIn = [...rows].reverse().find((r) => r.kind === "in")?.at;
    const lastOut = [...rows].reverse().find((r) => r.kind !== "in")?.at;
    out.push({ supplier: s, lastAt: rows.at(-1)?.at, lastIn, replied: Boolean(lastIn && (!lastOut || lastIn > lastOut)), orders: db.purchaseOrders.filter((p) => p.supplierId === s.id && p.status !== "draft" && p.status !== "cancelled").length, line, email, fax: Boolean(s.fax) });
  }
  return out.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "") || a.supplier.name.localeCompare(b.supplier.name, "ja"));
}

/** 知らせの宛先の説明 (画面・記録) */
export function ordererLabel(db: Pick<Database, "users">, t: TalkOrderers): string {
  if (!t.userIds.length) return "本部・管理者";
  return t.userIds.map((id) => db.users.find((u) => u.id === id)?.name ?? id).join("・");
}
