import type { CommLog, Database, Delivery, User } from "@/lib/db/types";
import { canSeeAllStores, canUseSupplierTalk } from "@/lib/auth/permissions";
import { customerAccess, inquiryAccessInfo, invoiceAccessInfo, orderAccessInfo, quoteAccessInfo } from "@/lib/case-access";
import { matchesSearch } from "@/lib/search-text";

/**
 * システムから送ったメール (お客様のご要望 2026-12-14「■11」: 送信後に内容を確認できるように。各案件からと、送ったメールの一覧から)
 * ------------------------------------------------------------
 * 正本は送信履歴 (deliveries)。案件とのつながりは、送信履歴の関係する記録 (relatedType・relatedId) と、やりとり履歴 (comm_logs の deliveryId) から引く。
 * 社内の自動の通知 (purpose = notify)・接続の確認 (test) は出さない。添付ファイルは送ったときのまま storage の sent-mail/<送信履歴の ID>/<番号> に残す (send.ts)。
 * 見られる人: 本部・管理者 = すべて / 送った本人 / 関係する案件・お客様を見られる社員 / 仕入先・協力業者へのメールは全社員 (発注のトークと同じ)。
 * どれにも当たらないメール (労務士へ送る勤務表など) は本部・管理者と送った本人だけ
 */

export type SentMailKind = "quote" | "invoice" | "delivery" | "receipt" | "proposal" | "purchase_order" | "schedule" | "message" | "other";
export const SENT_MAIL_KIND_LABEL: Record<SentMailKind, string> = {
  quote: "見積書",
  invoice: "請求書",
  delivery: "納品書",
  receipt: "領収書",
  proposal: "ご提案資料",
  purchase_order: "発注書",
  schedule: "候補日のご案内",
  message: "通常のメール",
  other: "そのほかの書類",
};

export const sentAttachmentKey = (deliveryId: string, n: number): string => `sent-mail/${deliveryId}/${n}`;

export const isSentMail = (d: Pick<Delivery, "channel" | "purpose">): boolean => d.channel === "email" && d.purpose !== "notify" && d.purpose !== "test";

export interface SentMailRef {
  type: string;
  id: string;
  label: string;
  href: string;
}

export interface SentMailRow {
  d: Delivery;
  kind: SentMailKind;
  log?: CommLog;
  customer?: { id: string; name: string };
  supplier?: { id: string; name: string };
  ref?: SentMailRef;
}

type Index = Map<string, CommLog>;
export function commByDelivery(db: Pick<Database, "commLogs">): Index {
  const m: Index = new Map();
  for (const c of db.commLogs) if (c.deliveryId) m.set(c.deliveryId, c);
  return m;
}

function kindOf(d: Delivery): SentMailKind {
  if (d.purpose === "schedule_offer") return "schedule";
  if (d.relatedType === "purchase_order") return "purchase_order";
  if (d.purpose === "message") return "message";
  const name = `${d.subject ?? ""} ${(d.attachments ?? []).join(" ")}`;
  if (/提案/.test(name)) return "proposal";
  if (/納品書/.test(name)) return "delivery";
  if (/領収(書|証)/.test(name)) return "receipt";
  if (d.relatedType === "invoice" || /請求書/.test(name)) return "invoice";
  if (d.relatedType === "quote" || /見積/.test(name)) return "quote";
  return "other";
}

/** 関係する記録の ID (送信履歴 → やりとり履歴) */
const relatedOf = (d: Delivery, log?: CommLog) => (log?.relatedId ? { type: log.relatedType as string, id: log.relatedId } : d.relatedId && d.relatedType ? { type: d.relatedType as string, id: d.relatedId } : undefined);

export function sentMailRow(db: Database, d: Delivery, logs: Index): SentMailRow {
  const log = logs.get(d.id);
  const rel = relatedOf(d, log);
  let ref: SentMailRef | undefined;
  let customerId = log?.customerId;
  let supplierId = log?.supplierId;
  if (rel) {
    if (rel.type === "quote") {
      const q = db.quotes.find((x) => x.id === rel.id);
      if (q) ref = { type: "quote", id: q.id, label: `見積 ${q.number}`, href: `/quotes/${q.id}` };
      customerId ??= q?.customerId;
    } else if (rel.type === "order") {
      const o = db.orders.find((x) => x.id === rel.id);
      if (o) ref = { type: "order", id: o.id, label: `受注 ${o.number}`, href: `/orders/${o.id}` };
      customerId ??= o?.customerId;
    } else if (rel.type === "inquiry") {
      const i = db.inquiries.find((x) => x.id === rel.id);
      if (i) ref = { type: "inquiry", id: i.id, label: `問い合わせ ${i.number}`, href: `/inquiries/${i.id}` };
      customerId ??= i?.customerId;
    } else if (rel.type === "invoice") {
      const v = db.invoices.find((x) => x.id === rel.id);
      if (v) ref = { type: "invoice", id: v.id, label: `請求書 ${v.number}`, href: `/invoices/${v.id}` };
      customerId ??= v?.customerId;
    } else if (rel.type === "purchase_order") {
      const p = db.purchaseOrders.find((x) => x.id === rel.id);
      if (p) ref = { type: "purchase_order", id: p.id, label: `発注書 ${p.number}`, href: `/purchase-orders/${p.id}` };
      supplierId ??= p?.supplierId;
    } else if (rel.type === "customer") customerId ??= rel.id;
    else if (rel.type === "supplier") supplierId ??= rel.id;
  }
  const c = customerId ? db.customers.find((x) => x.id === customerId) : undefined;
  const s = supplierId ? db.suppliers.find((x) => x.id === supplierId) : undefined;
  return { d, kind: kindOf(d), log, ...(c ? { customer: { id: c.id, name: c.name } } : {}), ...(s ? { supplier: { id: s.id, name: s.name } } : {}), ...(ref ? { ref } : {}) };
}

/** このメールの内容を見られるか */
export function canSeeSentMail(db: Database, user: User, row: SentMailRow): boolean {
  if (!user.active) return false;
  if (canSeeAllStores(user) || row.d.userId === user.id) return true;
  const ref = row.ref;
  if (ref?.type === "quote") return ok(quoteAccessInfo(db, user, db.quotes.find((x) => x.id === ref.id)!));
  if (ref?.type === "order") return ok(orderAccessInfo(db, user, db.orders.find((x) => x.id === ref.id)!));
  if (ref?.type === "inquiry") return ok(inquiryAccessInfo(db, user, db.inquiries.find((x) => x.id === ref.id)!));
  if (ref?.type === "invoice") return ok(invoiceAccessInfo(db, user, db.invoices.find((x) => x.id === ref.id)!));
  if (row.customer) {
    const c = db.customers.find((x) => x.id === row.customer!.id);
    return Boolean(c) && customerAccess(db, user, c!) !== "none";
  }
  if (row.supplier || ref?.type === "purchase_order") return canUseSupplierTalk(user);
  return false;
}
const ok = (i: { access: string }) => i.access !== "none";

export interface SentMailFilter {
  q?: string;
  kind?: SentMailKind;
  mine?: boolean;
  customerId?: string;
}

/** 送ったメールの一覧 (新しい順。見られるものだけ) */
export function sentMails(db: Database, user: User, f: SentMailFilter = {}): SentMailRow[] {
  const logs = commByDelivery(db);
  const q = (f.q ?? "").trim();
  return db.deliveries
    .filter((d) => isSentMail(d) && (!f.mine || d.userId === user.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((d) => sentMailRow(db, d, logs))
    .filter((r) => (!f.kind || r.kind === f.kind) && (!f.customerId || r.customer?.id === f.customerId))
    .filter((r) => !q || matchesSearch([r.d.subject, r.d.body, r.d.recipient, r.d.recipientLabel, r.customer?.name, r.supplier?.name, r.ref?.label, ...(r.d.attachments ?? [])], q))
    .filter((r) => canSeeSentMail(db, user, r));
}

/** 案件のメール: ids = 案件の問い合わせ・見積・受注・請求書の ID */
export function sentMailsOfCase(db: Database, user: User, ids: ReadonlySet<string>): SentMailRow[] {
  const logs = commByDelivery(db);
  return db.deliveries
    .filter((d) => isSentMail(d) && ((d.relatedId && ids.has(d.relatedId)) || ids.has(logs.get(d.id)?.relatedId ?? "")))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((d) => sentMailRow(db, d, logs))
    .filter((r) => canSeeSentMail(db, user, r));
}

export const sentMailHref = (id: string, returnTo?: string): string => `/mail/sent/${id}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`;
