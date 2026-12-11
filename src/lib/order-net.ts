import type { Database, Order } from "@/lib/db/types";
import { orderTaxIndex } from "@/lib/billing";

/**
 * 受注の税抜の金額 (売上の税抜の表示。経営ダッシュボード src/lib/management.ts とホームのダッシュボードで共通)
 * ------------------------------------------------------------
 * 受注の金額 (税込) から、その受注の見積・請求書の消費税を引く (金額が合わなければ 10% の内税として計算 = billing.ts の orderTaxIndex)。
 * 免税・非課税・不課税で登録した受注 (管理会計の売上の帰属の税区分) は税を引かない。
 * 請求・入金・売掛 (未入金残高) は実際のお金の動きなので、どの画面も税込のまま (ここは使わない)
 */
export function orderNetIndex(db: Pick<Database, "quotes" | "invoices"> & Partial<Pick<Database, "orderAttributions">>): (o: Pick<Order, "id" | "quoteId" | "total">) => number {
  const taxOf = orderTaxIndex(db);
  const noTax = new Set((db.orderAttributions ?? []).filter((a) => a.taxCategory === "exempt" || a.taxCategory === "non_taxable" || a.taxCategory === "out_of_scope").map((a) => a.orderId));
  const cache = new Map<string, number>();
  return (o) => {
    let v = cache.get(o.id);
    if (v === undefined) {
      v = o.total - (noTax.has(o.id) ? 0 : taxOf(o));
      cache.set(o.id, v);
    }
    return v;
  };
}
