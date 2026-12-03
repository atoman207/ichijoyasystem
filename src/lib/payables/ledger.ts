import type { BookAs, Database, PurchasePayMethod, StoreId, User } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { bookAsOf, bookAsOfMethod, expenseBookAs, splitsOf } from "@/lib/payables/book";
import { recurringRows } from "@/lib/payables/recurring";
import { payDateOf } from "@/lib/suppliers";
import { canAccessStore, canViewExpense, canViewPurchase } from "@/lib/auth/permissions";

/**
 * 支払の台帳 (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 仕入請求書・経費精算・定期の支払・現金出納帳に直接記帳した現金の支払を 1 つの一覧にする。
 * 支払の区分 (総合振込・都度振込・口座振替・カード・店舗現金) と状況 (支払予定 / 支払済み) で絞り、過去の請求書と支払の履歴を探す。
 * 記録は元の画面のまま (ここは集めて見せるだけ)。閲覧の範囲は元の記録と同じ
 */

export type PayState = "check" | "approval" | "planned" | "late" | "paid" | "skip" | "rejected";
export const PAY_STATE: Record<PayState, { label: string; tone: "neutral" | "warn" | "accent" | "critical" | "good" }> = {
  check: { label: "確認中 (支払依頼前)", tone: "neutral" },
  approval: { label: "承認待ち", tone: "warn" },
  planned: { label: "支払予定", tone: "accent" },
  late: { label: "期限超過・未払い", tone: "critical" },
  paid: { label: "支払済み", tone: "good" },
  skip: { label: "取引なし", tone: "neutral" },
  rejected: { label: "却下", tone: "neutral" },
};

export type PayKind = "purchase" | "expense" | "recurring" | "cash";
export const PAY_KIND_LABEL: Record<PayKind, string> = { purchase: "仕入請求書", expense: "経費精算", recurring: "定期の支払", cash: "現金出納帳" };

export interface PayRow {
  key: string;
  kind: PayKind;
  href: string;
  number: string;
  payee: string;
  supplierId?: string;
  description: string;
  storeIds: StoreId[];
  accounts: string[];
  /** 請求日・発生日 */
  date: string;
  payDate: string;
  paidAt?: string;
  amount: number;
  method?: PurchasePayMethod;
  bookAs: BookAs;
  state: PayState;
  invoiceNo?: string;
  reference?: string;
}

const CASH_TRANSFER = /銀行預入|小口現金|入金の取消し/;

export function payLedger(db: Pick<Database, "purchases" | "suppliers" | "expenses" | "cashEntries" | "settings" | "users" | "stores">, user: User, today: string, opts: { months?: { from: string; to: string }; storeId?: StoreId } = {}): PayRow[] {
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const out: PayRow[] = [];
  for (const p of db.purchases) {
    if (!canViewPurchase(user, p)) continue;
    const s = suppliers.get(p.supplierId);
    const splits = splitsOf(p);
    const payDate = payDateOf(p);
    const state: PayState = p.status === "paid" ? "paid" : p.status === "rejected" ? "rejected" : payDate < today ? "late" : p.status === "approved" ? "planned" : p.status === "pending_approval" ? "approval" : "check";
    out.push({ key: `purchase:${p.id}`, kind: "purchase", href: `/purchases/${p.id}`, number: p.number, payee: s?.name ?? "(仕入先不明)", supplierId: p.supplierId, description: p.description, storeIds: [...new Set(splits.map((x) => x.storeId))], accounts: [...new Set(splits.map((x) => x.account))], date: p.invoiceDate, payDate, paidAt: p.paidAt, amount: p.amount, method: purchaseMethodOf(p, s), bookAs: bookAsOf(p, s), state, invoiceNo: p.supplierInvoiceNo, reference: p.payReference });
  }
  for (const e of db.expenses) {
    if (!canViewExpense(user, e) || e.status === "draft") continue;
    const method: PurchasePayMethod = e.paymentMethod === "transfer" ? "transfer" : e.paymentMethod;
    const state: PayState = e.status === "paid" ? "paid" : e.status === "denied" ? "rejected" : e.status === "approved" ? "planned" : "approval";
    out.push({ key: `expense:${e.id}`, kind: "expense", href: `/expenses/${e.id}`, number: e.number, payee: e.vendor, description: `${e.description}${users.get(e.submittedBy) ? ` (${users.get(e.submittedBy)})` : ""}`, storeIds: [e.storeId], accounts: [e.account], date: e.date, payDate: e.paidAt ?? e.date, paidAt: e.paidAt ?? (e.status === "paid" ? e.updatedAt.slice(0, 10) : undefined), amount: e.amount, method, bookAs: expenseBookAs(e), state });
  }
  // 定期の支払 (同じ仕入先の請求書を登録した月は、請求書の行だけ)
  const thisMonth = today.slice(0, 7);
  const from = opts.months?.from ?? thisMonth;
  const to = opts.months?.to ?? thisMonth;
  for (const r of recurringRows(db, from, to, (id) => canAccessStore(user, id))) {
    if (r.purchase) continue;
    const state: PayState = r.status === "paid" ? "paid" : r.status === "skip" ? "skip" : r.date < today ? "late" : "planned";
    out.push({ key: `recurring:${r.key}`, kind: "recurring", href: `/payables?tab=recurring&month=${r.month}`, number: "定期", payee: (r.item.supplierId ? suppliers.get(r.item.supplierId)?.name : undefined) ?? r.item.name, supplierId: r.item.supplierId, description: `${r.item.name}${r.item.note ? ` (${r.item.note})` : ""}`, storeIds: [r.item.storeId], accounts: [r.item.account], date: r.date, payDate: r.date, paidAt: r.status === "paid" ? r.date : undefined, amount: r.amount, method: r.item.method, bookAs: bookAsOfMethod(r.item.method), state, reference: r.done?.note });
  }
  // 現金出納帳に直接記帳した現金の支払 (請求書・経費精算のないもの。銀行への預け入れ・小口現金の戻しなどは除く)
  for (const c of db.cashEntries) {
    if (c.source !== "manual" || c.direction !== "out" || CASH_TRANSFER.test(c.account) || !canAccessStore(user, c.storeId)) continue;
    out.push({ key: `cash:${c.id}`, kind: "cash", href: `/cashbook?store=${c.storeId}&month=${c.date.slice(0, 7)}`, number: c.number, payee: c.counterparty ?? "", description: c.description, storeIds: [c.storeId], accounts: [c.account], date: c.date, payDate: c.date, paidAt: c.date, amount: c.amount, method: "cash", bookAs: "expense", state: "paid" });
  }
  return out.filter((r) => !opts.storeId || r.storeIds.includes(opts.storeId));
}

export interface PayFilter {
  q?: string;
  method?: PurchasePayMethod | "unset";
  state?: "open" | PayState;
  book?: BookAs;
  kind?: PayKind;
  /** 支払予定日・支払日の月 */
  month?: string;
  supplierId?: string;
}

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

export function filterPayRows(rows: PayRow[], f: PayFilter): PayRow[] {
  const q = norm(f.q ?? "");
  const amount = /^[\d,]+$/.test((f.q ?? "").trim()) ? Number((f.q ?? "").replace(/,/g, "")) : undefined;
  return rows
    .filter((r) => (f.state === "open" ? !["paid", "skip", "rejected"].includes(r.state) : !f.state || r.state === f.state))
    .filter((r) => !f.method || (f.method === "unset" ? !r.method : r.method === f.method))
    .filter((r) => !f.book || r.bookAs === f.book)
    .filter((r) => !f.kind || r.kind === f.kind)
    .filter((r) => !f.supplierId || r.supplierId === f.supplierId)
    .filter((r) => !f.month || (r.paidAt ?? r.payDate).startsWith(f.month))
    .filter((r) => !q || norm([r.number, r.payee, r.description, r.invoiceNo ?? "", r.reference ?? "", r.accounts.join(" ")].join(" ")).includes(q) || (amount !== undefined && r.amount === amount))
    .sort((a, b) => (a.state === "paid" || b.state === "paid" ? (b.paidAt ?? b.payDate).localeCompare(a.paidAt ?? a.payDate) : a.payDate.localeCompare(b.payDate)) || a.number.localeCompare(b.number));
}
