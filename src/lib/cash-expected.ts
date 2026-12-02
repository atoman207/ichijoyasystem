import type { Database, Invoice, Order, PaymentMethod, StoreId } from "@/lib/db/types";
import { invoiceOrderIds } from "@/lib/billing";
import { activeReceipts, pendingReceiptCash, unrecordedByMethod } from "@/lib/receipts";
import { paymentMethodsOf } from "@/lib/site-info";

/**
 * 現金の入金予定 (お客様のご要望 2026-12-02「■2 現金入金の確定と消込のタイミング」)
 * ------------------------------------------------------------
 * 現金は、現金出納帳に記帳したときに入金が確定し、売掛金が消し込まれる。現金払いの予定・領収書の発行の時点ではまだ入金予定
 * (急な後日集金・手直しで集金できない・カードや振込への変更・支払方法の組み合わせがあるため)。
 * ここでは店舗の「現金の入金予定」(現金出納帳の画面で記帳を待っている請求書) を記録から毎回作る。表・列は持たない:
 * - receipt: 領収書を発行した現金のうち、まだ現金出納帳に記帳していない額 (領収書の現金の内訳 − 現金の入金の記録。請求の残りまで)
 * - plan: 領収書はまだだが、案件の支払予定方法が現金 (現場の情報の支払い方法・受注の入金の予定方法) で、請求の残りがある
 * 記帳は src/lib/payments.ts の postExpectedCash (入金の記録 + 現金出納帳の行を同時に作る)
 */

export interface ExpectedCash {
  invoiceId: string;
  number: string;
  storeId: StoreId;
  customerId: string;
  orderId?: string;
  /** receipt = 領収書を発行済み (現金) / plan = 現金払いの予定 */
  basis: "receipt" | "plan";
  /** 入金予定の現金 (記帳の欄の初期値) */
  amount: number;
  /** 請求の残り (記帳できる上限) */
  remaining: number;
  /** 領収書 (現金の内訳のあるもの) */
  receipts: { id: string; number: string; issueDate: string; cash: number; createdBy: string }[];
  /** 領収書に書いた現金以外の内訳で、まだ入金に記録していない分 (記帳の画面の「ほかの支払方法」の初期値。お客様のご要望 2026-12-02「■4」) */
  others: { method: PaymentMethod; amount: number }[];
  /** 並べる日 (領収日 → 請求書の発行日) */
  date: string;
}

const plansCash = (db: Pick<Database, "quotes">, o: Order | undefined): boolean => {
  if (!o) return false;
  const quote = o.quoteId ? db.quotes.find((q) => q.id === o.quoteId) : undefined;
  const site = paymentMethodsOf(o.siteInfo).length ? paymentMethodsOf(o.siteInfo) : paymentMethodsOf(quote?.siteInfo);
  if (site.length) return site.some((m) => m.includes("現金"));
  return o.plannedPayment === "cash" || o.plannedPayment === "visit";
};

/** 請求書 1 件の現金の入金予定 (なければ undefined) */
export function expectedCashOf(db: Pick<Database, "receipts" | "payments" | "orders" | "quotes">, inv: Invoice): ExpectedCash | undefined {
  if (inv.status === "void" || inv.status === "draft") return undefined;
  const remaining = inv.total - inv.paidAmount;
  if (remaining <= 0) return undefined;
  const pending = pendingReceiptCash(db, inv);
  // 領収書の現金以外の内訳でまだ記録していない分 (現金と合わせて請求の残りまで)
  let room = remaining - pending;
  const others: ExpectedCash["others"] = [];
  for (const [method, v] of unrecordedByMethod(db, inv.id)) {
    if (method === "cash") continue;
    const amount = Math.min(v, room);
    if (amount <= 0) continue;
    others.push({ method, amount });
    room -= amount;
  }
  const base = { invoiceId: inv.id, number: inv.number, storeId: inv.storeId, customerId: inv.customerId, orderId: inv.orderId, remaining, others };
  if (pending > 0) {
    const receipts = activeReceipts(db, inv.id)
      .map((r) => ({ id: r.id, number: r.number, issueDate: r.issueDate, cash: r.parts.filter((p) => p.method === "cash").reduce((a, p) => a + p.amount, 0), createdBy: r.createdBy }))
      .filter((r) => r.cash > 0);
    return { ...base, basis: "receipt", amount: pending, receipts, date: receipts[0]?.issueDate ?? inv.issueDate };
  }
  // 領収書がすべて記録済み・現金以外の領収書だけの請求書は、残りを現金の予定にしない (支払方法が決まっている)
  if (activeReceipts(db, inv.id).reduce((a, r) => a + r.amount, 0) >= inv.total) return undefined;
  const ids = invoiceOrderIds(inv);
  if (ids.length !== 1) return undefined;
  if (!plansCash(db, db.orders.find((o) => o.id === ids[0]))) return undefined;
  return { ...base, basis: "plan", amount: remaining, receipts: [], date: inv.issueDate };
}

/** 店舗の現金の入金予定 (領収書を発行済みのものが先。古い順) */
export function expectedCash(db: Pick<Database, "invoices" | "receipts" | "payments" | "orders" | "quotes">, storeId: StoreId): ExpectedCash[] {
  const out: ExpectedCash[] = [];
  for (const inv of db.invoices) {
    if (inv.storeId !== storeId) continue;
    const e = expectedCashOf(db, inv);
    if (e) out.push(e);
  }
  return out.sort((a, b) => (a.basis === b.basis ? a.date.localeCompare(b.date) || a.number.localeCompare(b.number) : a.basis === "receipt" ? -1 : 1));
}
