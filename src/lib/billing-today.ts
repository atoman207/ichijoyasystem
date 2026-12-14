import type { Customer, Database, Invoice, Order, StoreId } from "@/lib/db/types";
import { awaitsCompletion, batchDueDate, batchTerms, closingDateFor, closingPeriods, invoiceOrderIds, isRecognizedSale, type BatchGroup } from "@/lib/billing";
import { prepayRows, type PrepayView } from "@/lib/prepay";
import { compareStoreIds } from "@/lib/store-order";
import { sendByOf, sendIndex } from "@/lib/invoice-send";

/**
 * 今日の請求・送付 (経理の第 1 段階「請求・送付」2026-12-03)
 * ------------------------------------------------------------
 * 事務が毎日見る一覧。① 締め日を過ぎた取引先と対象の案件 ② 施工完了したのに請求書のない案件 (案件ごとに請求するお客様)
 * ③ 発行したが未送付 ④ 支払期限を過ぎた未入金 (督促)。
 * カード・PayPay などで決済済みの請求書と、前受 (施工完了の前にお渡しした請求書の入金) は自動で外す (外した件数も返す)。
 * import は型と billing・invoice-send・store-order だけ
 */

export interface TodayBilling {
  /** ① 締め日を過ぎた (今日が締め日を含む) まとめ請求 */
  closings: BatchGroup[];
  /** ② 施工完了・請求書なし */
  uninvoiced: { order: Order; customer?: Customer; days: number }[];
  /** ③ 発行済み・未送付 */
  unsent: { invoice: Invoice; customer?: Customer; by: ReturnType<typeof sendByOf> }[];
  /** ④ 支払期限を過ぎた未入金 */
  overdue: { invoice: Invoice; customer?: Customer; remaining: number; days: number; promised?: string; lastReminder?: string }[];
  /** 前払いの案件 (売上確定の前。請求書の発行待ち・送付待ち・入金待ち・納品できる。お客様のご要望 2026-12-14「■10」) */
  prepay: PrepayView[];
  /** 自動で外した請求書 (決済済み・入金済み / 施工完了前の前受) */
  excluded: { settled: number; advance: number };
  counts: { closings: number; uninvoiced: number; unsent: number; overdue: number; /** 前払い: 請求書の発行・送付がまだ、または支払期限を過ぎた入金待ち */ prepay: number; total: number };
}

const DAY = 86_400_000;
const daysBetween = (from: string, to: string) => Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY));

export function todayBilling(db: Pick<Database, "customers" | "quotes" | "orders" | "invoices" | "payments" | "docOutputs" | "commLogs">, today: string, inScope: (storeId: StoreId) => boolean): TodayBilling {
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  const covered = new Set<string>();
  for (const i of db.invoices) if (i.status !== "void") for (const id of invoiceOrderIds(i)) covered.add(id);

  const groups = new Map<string, BatchGroup>();
  const uninvoiced: TodayBilling["uninvoiced"] = [];
  for (const o of db.orders) {
    if (o.status !== "completed" || !isRecognizedSale(o) || !inScope(o.storeId) || covered.has(o.id)) continue;
    const c = customers.get(o.customerId);
    const terms = batchTerms(c);
    if (!c || !terms) {
      uninvoiced.push({ order: o, customer: c, days: daysBetween(o.salesDate!, today) });
      continue;
    }
    const closing = closingDateFor(o.salesDate!, terms);
    if (closing > today) continue;
    const key = `${c.id}|${o.storeId}|${closing}`;
    const g = groups.get(key) ?? { key, customer: c, storeId: o.storeId, terms, closingDate: closing, from: o.salesDate!, to: closing, dueDate: batchDueDate(closing, terms), orders: [], total: 0, issued: [] };
    g.orders.push({ order: o, earlier: false });
    g.total += o.total;
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    g.orders.sort((a, b) => a.order.salesDate!.localeCompare(b.order.salesDate!) || a.order.number.localeCompare(b.order.number));
    g.from = closingPeriods(g.closingDate.slice(0, 7), g.terms).find((p) => p.to === g.closingDate)?.from ?? g.from;
    g.issued = db.invoices.filter((i) => i.status !== "void" && i.customerId === g.customer.id && i.storeId === g.storeId && i.periodTo === g.closingDate);
  }

  const stateOf = sendIndex(db);
  const lastReminder = new Map<string, string>();
  for (const c of db.commLogs) if (c.relatedType === "invoice" && c.relatedId && c.subject.includes("督促") && (lastReminder.get(c.relatedId) ?? "") < c.at) lastReminder.set(c.relatedId, c.at);
  const unsent: TodayBilling["unsent"] = [];
  const overdue: TodayBilling["overdue"] = [];
  const excluded = { settled: 0, advance: 0 };
  const preIds: string[] = [];
  for (const i of db.invoices) {
    if (i.status === "void" || i.status === "draft" || !inScope(i.storeId)) continue;
    const remaining = i.total - i.paidAmount;
    const state = stateOf(i);
    const pre = awaitsCompletion(i, (id) => orderMap.get(id));
    if (pre) {
      // 納品・施工の日にお渡しする請求書 (施工完了の前)。送付・督促の対象にしない
      if (i.paidAmount > 0 || state === "unsent") {
        excluded.advance += 1;
        preIds.push(i.id);
      }
      continue;
    }
    if (remaining <= 0) {
      if (state === "unsent") excluded.settled += 1;
      continue;
    }
    const c = customers.get(i.customerId);
    if (state === "unsent") unsent.push({ invoice: i, customer: c, by: sendByOf(c) });
    if (i.dueDate < today) overdue.push({ invoice: i, customer: c, remaining, days: daysBetween(i.dueDate, today), promised: i.expectedDate && i.expectedDate >= today ? i.expectedDate : undefined, lastReminder: lastReminder.get(i.id) });
  }
  const closings = [...groups.values()].sort((a, b) => a.closingDate.localeCompare(b.closingDate) || a.customer.name.localeCompare(b.customer.name, "ja") || compareStoreIds(a.storeId, b.storeId));
  uninvoiced.sort((a, b) => a.order.salesDate!.localeCompare(b.order.salesDate!) || a.order.number.localeCompare(b.order.number));
  unsent.sort((a, b) => a.invoice.issueDate.localeCompare(b.invoice.issueDate) || a.invoice.number.localeCompare(b.invoice.number));
  overdue.sort((a, b) => Number(Boolean(a.promised)) - Number(Boolean(b.promised)) || a.invoice.dueDate.localeCompare(b.invoice.dueDate));
  const prepay = prepayRows(db, today, inScope);
  const prepayIds = new Set(prepay.map((r) => r.invoice?.id).filter(Boolean));
  excluded.advance -= preIds.filter((id) => prepayIds.has(id)).length;
  const counts = { closings: closings.length, uninvoiced: uninvoiced.length, unsent: unsent.length, overdue: overdue.length, prepay: prepay.filter((r) => r.state === "issue" || r.state === "send" || r.overdue).length, total: 0 };
  counts.total = counts.closings + counts.uninvoiced + counts.unsent + counts.overdue + counts.prepay;
  return { closings, uninvoiced, unsent, overdue, prepay, excluded, counts };
}
