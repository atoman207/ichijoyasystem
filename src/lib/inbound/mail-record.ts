import type { Customer, Database, Supplier } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { addInbound } from "@/lib/inbound/feed";
import { talkOrderers } from "@/lib/supplier-talk";
import { supplierBySender } from "@/lib/bills/senders";
import { personsOf } from "@/lib/customer-contacts";
import { MAIL_SENDER_KIND_LABEL, isOwnDomain, mailSenderOf, mailSenders, noteSeenSender, type MailSender } from "@/lib/inbound/senders";
import { classifyMail } from "@/lib/inbound/triage";
import type { SenderAuthResult } from "@/lib/inbound/mail-auth";

/**
 * 会社のメールボックスに届いたメールを記録する (src/lib/inbound/mail.ts が IMAP で読んだあとに呼ぶ。mutate の中)
 * 記録するのは「登録した差出人」のメールだけ (お客様のご質問 2026-12-10「■15」: 届くメールの大半は迷惑メール・広告。src/lib/inbound/senders.ts):
 * - お客様 (顧客のメール・先方の担当者のメール)・仕入先・協力業者 (仕入先のメール・請求書を送ってくるアドレス・差出人の一覧で仕入先につないだアドレス) は、
 *   やりとり履歴 (channel = email・受信) にも残し、その店舗 (仕入先は発注した社員) に知らせる
 * - 差出人の一覧 (行政・金融機関・取引先など) と社員は通知の一覧だけ (一覧で決めた店舗、なければ本部・管理者)
 * - 登録のない差出人のメールは記録しない (「メールの確認」の一覧に、見分けた結果・件数・件名だけを数える = triage.ts・senders.ts)。問い合わせも自動では作らない
 * - 自社のドメインを名乗り、会社のメールサーバーの送信元の確認に通らないメール (なりすまし) は記録しない
 * - 自動送信・メールマガジン (Auto-Submitted・Precedence: bulk/list・List-Id・List-Unsubscribe) は bulk = 一覧だけ (ベルに出さない・履歴に残さない)
 * - 自分のアドレスから届いたメール (システムの送信の控えなど) は記録しない
 */

export interface MailLike {
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  text?: string;
  /** 送信日時 (ISO。なければ受け取った日時) */
  date?: string;
  autoSubmitted?: string;
  precedence?: string;
  listId?: boolean;
  listUnsubscribe?: boolean;
}

const SYSTEM_USER = "system";

/** 自動送信・メールマガジンか */
export function isBulkMail(m: Pick<MailLike, "autoSubmitted" | "precedence" | "listId" | "listUnsubscribe">): boolean {
  const auto = (m.autoSubmitted ?? "").trim().toLowerCase();
  if (auto && auto !== "no") return true;
  if (/^(bulk|list|junk|auto_reply)$/i.test((m.precedence ?? "").trim())) return true;
  return Boolean(m.listId || m.listUnsubscribe);
}

/**
 * 迷惑メールフィルタが件名の先頭に付ける印 (Xserver の「[SPAM]」、ほかのサーバーの「[meiwaku]」「【迷惑メール】」「***SPAM***」など)。
 * 印があれば外した件名と spam = true を返す (1 回だけ外す)
 */
const SPAM_TAG = /^\s*(?:\[(?:SPAM|meiwaku|迷惑メール|迷惑)\]|【(?:SPAM|迷惑メール|迷惑)】|\*{2,3}\s*SPAM\s*\*{2,3})\s*/i;
export function stripSpamTag(subject: string | undefined): { subject: string | undefined; spam: boolean } {
  if (subject === undefined) return { subject, spam: false };
  const m = SPAM_TAG.exec(subject);
  return m ? { subject: subject.slice(m[0].length), spam: true } : { subject, spam: false };
}

/** 本文から引用 (> の行)・前のメールの全文 (「-----Original Message-----」「〜 wrote:」「〜 のメッセージ:」以下) を外す */
export function mailBodyText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const l = line.trim();
    if (/^-{2,}\s*(original message|元のメッセージ|転送されたメッセージ|forwarded message)/i.test(l)) break;
    // 返信の前の行: 「On … wrote:」「… さんは書きました:」「2026年11月25日(水) 10:00 名前 <アドレス>:」(Gmail)・「2026/11/25 10:00, 名前 wrote:」
    if (/^on .{4,200} wrote:$/i.test(l) || /^.{4,120}(さんは書きました|wrote)[:：]$/.test(l) || /^20\d{2}[/年-].{2,80}(書きました|のメッセージ)[:：]?$/.test(l) || /^20\d{2}[/年-].{2,160}<[^<>\s]+@[^<>\s]+>\s*[:：]$/.test(l)) break;
    if (/^>/.test(l)) continue;
    out.push(line.replace(/\s+$/, ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 1 通を記録する。id = 通知の ID (mail_<UIDVALIDITY>_<UID>)、at = 受け取った日時 (IMAP の INTERNALDATE)。
 * selfAddresses = このシステムが送るときのアドレス (MAIL_FROM・SMTP_USER)
 */
export interface MailPush {
  userIds: string[];
  payload: { title: string; body: string; url: string; tag?: string; priority?: boolean };
}

/** 記録の結果: unregistered = 登録のない差出人 (記録しない) / forged = 自社のドメインのなりすまし (記録しない) */
export type MailRecordResult = "recorded" | "duplicate" | "self" | "skipped" | "unregistered" | "forged";

/** 差出人が誰か (お客様 → 仕入先 → 差出人の一覧 → 社員の順) */
export interface MailSenderMatch {
  customer?: Customer;
  supplier?: Supplier;
  entry?: MailSender;
  staff?: Database["users"][number];
}

export function matchMailSender(db: Pick<Database, "customers" | "suppliers" | "users" | "settings">, fromAddress: string | undefined): MailSenderMatch {
  const addr = (fromAddress ?? "").trim().toLowerCase();
  if (!addr) return {};
  const customer = db.customers.find((c) => (c.email ?? "").trim().toLowerCase() === addr || personsOf(c).some((p) => (p.email ?? "").trim().toLowerCase() === addr));
  if (customer) return { customer };
  const entry = mailSenderOf(mailSenders(db), addr);
  const supplier = supplierBySender(db.suppliers, addr)?.supplier ?? (entry?.supplierId ? db.suppliers.find((s) => s.id === entry.supplierId) : undefined);
  if (supplier || entry) return { supplier, entry };
  const staff = db.users.find((u) => u.email.toLowerCase() === addr || (u.notifyEmail ?? "").toLowerCase() === addr);
  return staff ? { staff } : {};
}

/**
 * suppliersOnly = 仕入先・協力業者 (取引先のメール) のメールだけを記録する (メールの受信の通知がオフのとき。
 * 発注のやりとり = お客様のご要望 2026-12-09「仕入先からの返信は発注した社員のみに通知」)。pushes = 発注した社員へのプッシュ通知を足す。
 * auth = 会社のメールサーバーの送信元の確認 (mail-auth.ts)。ownDomains = 自社のドメイン (info@ のドメインなど)
 */
/**
 * feedOnly = 届いたメッセージの一覧にだけ出す (やりとり履歴に残さない・プッシュ通知しない)。迷惑メールのフォルダに届き、送信元を確かめられないメール
 * (なりすましの可能性。仕入先を名乗る「振込先の変更」など) に使う (mail.ts)
 */
export function recordMail(db: Database, m: MailLike, meta: { id: string; at: string; selfAddresses?: string[]; suppliersOnly?: boolean; pushes?: MailPush[]; auth?: SenderAuthResult; ownDomains?: string[]; junk?: boolean; feedOnly?: boolean; ident?: string; fileNames?: string[]; folder?: string }): MailRecordResult {
  const addr = (m.fromAddress ?? "").trim().toLowerCase();
  if (addr && (meta.selfAddresses ?? []).some((a) => a.trim().toLowerCase() === addr)) return "self";
  const logId = `cl_${meta.id}`;
  if (db.commLogs.some((c) => c.id === logId) || (db.settings.find((s) => s.id === "inbound_feed")?.value as { items?: { id: string }[] } | undefined)?.items?.some((i) => i.id === meta.id)) return "duplicate";
  const own = isOwnDomain(addr, meta.ownDomains ?? []);
  // 自社のドメインを名乗る偽のメール (外から届き、SPF・DKIM が通らない。2026-12-10 の info@ に「【警告】お使いの端末で異常な通信を検知しました」など)
  if (own && meta.auth?.result === "fail") return "forged";
  const { customer, supplier, entry, staff } = matchMailSender(db, addr);
  // Xserver の迷惑メールフィルタは迷惑メールの件名の先頭に「[SPAM]」を付ける (受信箱に残す設定のときも)。表示では外し、迷惑メールの印にする
  const tag = stripSpamTag(m.subject);
  const junk = Boolean(meta.junk) || tag.spam;
  const subject = (tag.subject ?? "").trim() || "(件名なし)";
  const body = mailBodyText(m.text ?? "") || "(本文なし)";
  const bulk = isBulkMail(m);
  if (meta.suppliersOnly && (!supplier || bulk)) return "skipped";
  const senderName = (m.fromName ?? "").trim();
  if (!customer && !supplier && !entry && !staff) {
    // 「メールの確認」に並べる。一斉送信・迷惑メールのフォルダのメールは、差出人そのものに根拠があり (前にメールを送った相手・登録した会社の
    // ドメイン・行政や学校)、送信元を確かめられたものだけ (広告・詐欺のメールで一覧が埋まらないように)
    if (addr) {
      const t = classifyMail(db, { fromAddress: addr, fromName: senderName, subject: tag.subject, text: m.text, fileNames: meta.fileNames, bulk, auth: meta.auth?.result, dmarcFail: meta.auth?.dmarcFail, folder: meta.folder });
      const strong = t.strong && t.triage === "check" && meta.auth?.result === "pass";
      if ((!bulk && !junk) || strong || (meta.folder && t.triage === "check")) noteSeenSender(db, { address: addr, name: senderName, subject, at: meta.at, triage: t.triage, reasons: t.reasons.slice(0, 4), mail: { id: meta.id, at: meta.at, subject, ...(meta.ident ? { key: meta.ident } : {}), ...(meta.fileNames?.length ? { files: meta.fileNames.length } : {}) } });
    }
    return "unregistered";
  }
  const storeId = customer?.storeId ?? entry?.storeId ?? "hq";
  // 仕入先様のメール: 発注した社員だけに知らせる (件名・本文の発注番号 → 最近送った発注書。なければ本部・管理者)
  const talk = supplier && !bulk ? talkOrderers(db, supplier.id, `${subject}\n${body}`, meta.at) : undefined;
  if (supplier && talk?.userIds.length && meta.pushes && !meta.feedOnly) meta.pushes.push({ userIds: talk.userIds, payload: { title: `${supplier.name} から返信 (メール)`, body: `${talk.po ? `${talk.po.number}: ` : ""}${subject}`.slice(0, 160), url: `/purchase-orders/talk/${supplier.id}`, tag: `talk-${supplier.id}`, priority: true } });
  if ((customer || supplier) && !bulk && !meta.feedOnly) {
    db.commLogs.push({
      id: logId,
      customerId: customer?.id,
      supplierId: supplier?.id,
      storeId,
      channel: "email",
      direction: "inbound",
      subject: `メール: ${subject}`.slice(0, 200),
      body: body.slice(0, 8000),
      at: meta.at,
      userId: SYSTEM_USER,
      contactName: senderName || undefined,
    });
    addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "comm", entityId: logId, entityLabel: customer?.name ?? supplier?.name ?? "", summary: `メールを受信 (${customer ? `お客様: ${customer.name}` : `協力業者・仕入先: ${supplier!.name}`} · ${subject.slice(0, 40)})`, storeId });
  }
  const supplierLike = Boolean(supplier) || entry?.kind === "supplier";
  addInbound(db, {
    id: meta.id,
    channel: "email",
    at: meta.at,
    from: customer ? `${customer.name} 様` : supplier ? supplier.name : entry ? entry.name : `${staff!.name} (社員)`,
    fromDetail: addr || undefined,
    subject,
    text: body,
    storeId,
    href: customer ? `/customers/${customer.id}` : supplier ? `/purchase-orders/talk/${supplier.id}` : undefined,
    ref: customer ? "お客様" : supplier ? (talk?.po ? `発注書 ${talk.po.number} の返信` : "協力業者・仕入先") : entry ? MAIL_SENDER_KIND_LABEL[entry.kind] : "社員",
    bulk: bulk || undefined,
    // 送信元を確かめられなかったメール (転送・送信元の設定のない会社など。なりすましの可能性もあるため一覧に印を出す)
    ...(meta.auth?.result === "fail" && !own ? { unverified: true } : {}),
    ...(junk ? { junk: true } : {}),
    ...(customer ? { party: "customer" as const } : supplierLike ? { party: "supplier" as const } : entry ? { party: "other" as const } : {}),
    ...(talk?.userIds.length && !meta.feedOnly ? { toUserIds: talk.userIds } : {}),
  });
  return "recorded";
}
