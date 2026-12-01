import type { Database, Invoice, Order, Payment } from "@/lib/db/types";
import { invoiceOrderIds } from "@/lib/billing";
import { receiptWait } from "@/lib/payment-status";

/**
 * 請求書・受注の「入金済」の表示の補足 (お客様のご連絡 2026-12-01「■2」)
 * ------------------------------------------------------------
 * お客様の支払いは済んだ (状態 = 入金済) が、カード・電子決済の決済会社からの入金・自治体などの商品券の換金・現場で受け取った現金の
 * 店舗での確認がまだの請求書・受注に「カード決済済・入金待ち」などの表示を返す (payment-status.ts の receiptWait)。
 * 状態の値は変えない (売掛・会計データ・入金済の判定はこれまでどおり。決済会社からの入金の確認は 入出金の予定 → 消込)。
 * 一覧の画面で 1 回作って使い回す
 */
export function receiptWaitIndex(db: Pick<Database, "payments" | "invoices">) {
  const byInvoice = new Map<string, Payment[]>();
  for (const p of db.payments) {
    const list = byInvoice.get(p.invoiceId);
    if (list) list.push(p);
    else byInvoice.set(p.invoiceId, [p]);
  }
  const invoicesByOrder = new Map<string, Invoice[]>();
  for (const inv of db.invoices) {
    if (inv.status === "void") continue;
    for (const id of invoiceOrderIds(inv)) {
      const list = invoicesByOrder.get(id);
      if (list) list.push(inv);
      else invoicesByOrder.set(id, [inv]);
    }
  }
  const invoice = (inv: Pick<Invoice, "id" | "status">) => (inv.status === "paid" ? receiptWait(byInvoice.get(inv.id) ?? []) : undefined);
  const order = (o: Pick<Order, "id" | "status">) => {
    if (o.status !== "paid") return undefined;
    for (const inv of invoicesByOrder.get(o.id) ?? []) {
      const w = receiptWait(byInvoice.get(inv.id) ?? []);
      if (w) return w;
    }
    return undefined;
  };
  return { invoice, order };
}
