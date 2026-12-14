import type { Customer, Database, Invoice, Order, StoreId } from "@/lib/db/types";
import { isBatchInvoice, liveInvoicesOfOrder } from "@/lib/billing";
import { PRE_ISSUE_STATUSES } from "@/lib/invoice-rules";
import { sendIndex, type SendStateKey } from "@/lib/invoice-send";
import { PAYMENT_MAX, paymentMethodsOf } from "@/lib/site-info";
import { addDays } from "@/lib/format";

/**
 * 前払いのお取引先・案件 (お客様のご要望 2026-12-14「■10」: 納品・施工の前に請求書を発行して送るまでを分かりやすく)
 * ------------------------------------------------------------
 * 前払いの案件 = お客様の請求の条件が「前払い」(CustomerBillingTerms.prepay) か、案件の支払い方法に「前払い」(現場の情報。見積 → 受注)。
 * 流れ: ① 前払いの請求書を発行 (作業の担当・ポスティングはまだ決まらないので聞かない。売上確定のときに決める) → ② 送る (/docs/send) →
 * ③ 入金 (請求書の「入金を登録」・銀行の明細の照合。売上確定までは前受金) → ④ 納品・施工 → 売上確定。
 * 受注の状態は売上確定まで変えない (billing.ts の settleInvoiceOrders・awaitsCompletion)。表・列は増やさない。import は型と純粋な関数だけ
 */

export const PREPAY_OPTION = "前払い";
export const PREPAY_NOTE = "前払いにてお願いしております。ご入金の確認後に、納品・施工いたします。";

export const isPrepayCustomer = (c: Pick<Customer, "billingTerms"> | undefined): boolean => Boolean(c?.billingTerms?.prepay);

type Db = Pick<Database, "customers" | "quotes">;

/** 案件の支払い方法 (受注になければ見積) */
export function orderPaymentMethods(db: Pick<Database, "quotes">, o: Pick<Order, "siteInfo" | "quoteId">): string[] {
  const own = paymentMethodsOf(o.siteInfo);
  return own.length ? own : paymentMethodsOf(o.quoteId ? db.quotes.find((q) => q.id === o.quoteId)?.siteInfo : undefined);
}

export function isPrepayOrder(db: Db, o: Pick<Order, "customerId" | "siteInfo" | "quoteId">): boolean {
  return isPrepayCustomer(db.customers.find((c) => c.id === o.customerId)) || orderPaymentMethods(db, o).includes(PREPAY_OPTION);
}

/** 案件の支払い方法に「前払い」を足す (3 つまで。いっぱいのときは最後の 1 つを置き換える) */
export function withPrepayMethod(methods: string[]): string[] {
  if (methods.includes(PREPAY_OPTION)) return methods;
  return [PREPAY_OPTION, ...methods].slice(0, PAYMENT_MAX);
}

/** issue 請求書を発行する / send 送る / pay 入金を待つ / work 入金済み = 納品・施工ができる / done 売上確定済み */
export type PrepayState = "issue" | "send" | "pay" | "work" | "done";

export const PREPAY_STATE: Record<PrepayState, { label: string; tone: "neutral" | "info" | "accent" | "warn" | "good" | "critical" }> = {
  issue: { label: "請求書の発行待ち", tone: "warn" },
  send: { label: "請求書の送付待ち", tone: "warn" },
  pay: { label: "入金待ち", tone: "info" },
  work: { label: "入金済み・納品 (施工) できます", tone: "good" },
  done: { label: "売上確定済み", tone: "neutral" },
};

export interface PrepayView {
  order: Order;
  state: PrepayState;
  invoice?: Invoice;
  sent?: SendStateKey;
  paid: number;
  remaining: number;
  /** 支払期限を過ぎた入金待ち */
  overdue: boolean;
  /** 最初の納品・引取・施工の日 (登録があれば) */
  workDate?: string;
}

/** 前払いの請求書を発行できる受注か (売上確定の前・請求書なし)。発行できないときは理由 */
export function prepayIssueBlock(db: Pick<Database, "invoices" | "quotes">, o: Order): string | undefined {
  if (o.deleted || o.status === "cancelled") return "キャンセル・削除した案件です。";
  if (!PRE_ISSUE_STATUSES.includes(o.status)) return o.status === "pending_approval" || o.status === "returned" ? "契約の承認のあとに請求書を発行できます。" : "売上確定のあとの案件は、「売上確定・請求書発行」の画面から請求書を発行してください。";
  if (liveInvoicesOfOrder(db.invoices, o).length) return "すでに請求書が発行されています。";
  if (!(o.total > 0)) return "金額が 0 円の案件です。見積の明細・金額を入れてから発行してください。";
  if (o.quoteId && db.quotes.find((q) => q.id === o.quoteId)?.pendingChange) return "明細・金額の変更が承認待ちです。承認のあとに請求書を発行してください。";
  return undefined;
}

export function prepayView(db: Pick<Database, "invoices" | "docOutputs">, o: Order, today: string, stateOf = sendIndex(db)): PrepayView {
  const invoice = liveInvoicesOfOrder(db.invoices, o)[0];
  const paid = invoice?.paidAmount ?? 0;
  const remaining = invoice ? Math.max(0, invoice.total - paid) : o.total;
  const sent = invoice ? stateOf(invoice) : undefined;
  const open = PRE_ISSUE_STATUSES.includes(o.status);
  const state: PrepayState = !open ? "done" : !invoice ? "issue" : remaining <= 0 ? "work" : sent === "unsent" && paid === 0 ? "send" : "pay";
  return { order: o, state, invoice, sent, paid, remaining, overdue: state === "pay" && Boolean(invoice && invoice.dueDate < today), workDate: o.scheduledStart };
}

const ORDER_OF: Record<PrepayState, number> = { issue: 0, send: 1, pay: 2, work: 3, done: 4 };

/** 売上確定の前の、前払いの案件の一覧 (発行 → 送付 → 入金待ち (期限を過ぎたもの・期限の近い順) → 納品できる) */
export function prepayRows(db: Pick<Database, "customers" | "quotes" | "orders" | "invoices" | "docOutputs">, today: string, inScope: (storeId: StoreId) => boolean): PrepayView[] {
  const stateOf = sendIndex(db);
  return db.orders
    .filter((o) => !o.deleted && o.source !== "import" && PRE_ISSUE_STATUSES.includes(o.status) && inScope(o.storeId) && isPrepayOrder(db, o))
    .map((o) => prepayView(db, o, today, stateOf))
    .sort((a, b) => ORDER_OF[a.state] - ORDER_OF[b.state] || (a.invoice?.dueDate ?? a.workDate ?? "9999").localeCompare(b.invoice?.dueDate ?? b.workDate ?? "9999") || a.order.number.localeCompare(b.order.number));
}

/** 支払期限の初期値: 納品・施工の日の前の日 (明日より後のとき)。日程がなければ発行日の 7 日後 */
export function prepayDueDate(o: Pick<Order, "scheduledStart">, issueDate: string): string {
  const before = o.scheduledStart ? addDays(o.scheduledStart.slice(0, 10), -1) : "";
  return before > issueDate ? before : addDays(issueDate, 7);
}

/** 前払いの請求書か (売上確定の前の前払いの案件 1 件の請求書で、まだ入金が済んでいない) = 送る文面を前払いの文にする */
export function prepayInvoice(db: Pick<Database, "customers" | "quotes" | "orders">, inv: Invoice): boolean {
  if (isBatchInvoice(inv) || inv.paidAmount >= inv.total) return false;
  const o = db.orders.find((x) => x.id === inv.orderId);
  return Boolean(o && PRE_ISSUE_STATUSES.includes(o.status) && isPrepayOrder(db, o));
}
