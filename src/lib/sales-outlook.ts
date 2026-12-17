import type { Database, Order, OrderStatus, StoreId, User } from "@/lib/db/types";
import { addDays, toDateKey, toMonthKey } from "@/lib/format";
import { orderStaffIndex } from "@/lib/order-staff";
import { orderNetIndex } from "@/lib/order-net";
import { isImportedOrder, visibleStores, type MgmtTax } from "@/lib/management";

/**
 * 月ごとの売上着地見込み (お客様のご要望 2026-12-17「■7」: ダッシュボードで当月・翌月・翌々月以降の売上着地見込みを工事完了予定日で確認)
 * ------------------------------------------------------------
 * - 売上実績 = 売上日 (売上計上日 Order.salesDate) がその月の受注 (経営ダッシュボードの売上と同じ数え方。移行した売上も)
 * - 売上予定 = 受注済み・工事未完了 (承認待ち・受注・施工予定・施工中) の受注を、工事完了予定日 (Order.scheduledEnd。なければ施工開始日 scheduledStart) の月に。
 *   工事完了予定日を変えれば、その月に動く (毎回の計算。記録は書き換えない)。完了予定日を過ぎてまだ完了していない受注は当月に入れ、「予定日超過」として別にも数える。
 *   完了予定日のない受注は「日程未定」(どの月にも入れない)
 * - 着地見込み = 売上実績 + 売上予定
 * 金額は経営ダッシュボードと同じ (税抜 = 受注・見積の消費税を引く src/lib/order-net.ts / 税込 = 受注の金額)。店舗・担当者の絞り込みも同じ
 */

export interface OutlookCell {
  actual: number;
  actualCount: number;
  planned: number;
  plannedCount: number;
  /** 着地見込み = actual + planned */
  forecast: number;
}

export interface OutlookMonth extends OutlookCell {
  /** YYYY-MM */
  month: string;
  /** 完了予定日を過ぎてまだ完了していない受注 (当月の売上予定に含む) */
  overdue: number;
  overdueCount: number;
  byStore: Record<string, OutlookCell>;
}

export interface OutlookOrder {
  id: string;
  number: string;
  storeId: StoreId;
  customerName: string;
  title: string;
  amount: number;
  /** 工事完了予定日 (なければ空) */
  plannedOn?: string;
  status: OrderStatus;
}

export interface SalesOutlook {
  months: OutlookMonth[];
  /** 表の最後の月より後に完了予定の受注 */
  later: OutlookCell & { byStore: Record<string, OutlookCell> };
  /** 完了予定日のない受注 */
  undated: { amount: number; count: number; orders: OutlookOrder[] };
  /** 当月の予定日超過の受注 (確かめる用) */
  overdueOrders: OutlookOrder[];
  stores: { id: StoreId; name: string; color: string }[];
  tax: MgmtTax;
  today: string;
}

/** 受注済み・工事未完了 (売上予定に数える状態) */
export const OUTLOOK_OPEN: readonly OrderStatus[] = ["pending_approval", "confirmed", "scheduled", "in_progress"];

const emptyCell = (): OutlookCell => ({ actual: 0, actualCount: 0, planned: 0, plannedCount: 0, forecast: 0 });

/** 受注の工事完了予定日 (施工終了日 → 施工開始日) */
export function plannedCompletion(o: Pick<Order, "scheduledEnd" | "scheduledStart">): string | undefined {
  const d = o.scheduledEnd || o.scheduledStart;
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
}

/** その月から n か月後の YYYY-MM */
function monthPlus(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

export function salesOutlook(
  db: Database,
  user: User,
  filter: { storeId?: StoreId; staffId?: string; tax: MgmtTax; months?: number },
  now = new Date(),
): SalesOutlook {
  const today = toDateKey(now);
  const thisMonth = toMonthKey(today);
  const count = Math.min(Math.max(filter.months ?? 6, 1), 12);
  const monthKeys = Array.from({ length: count }, (_, i) => monthPlus(thisMonth, i));
  const lastMonth = monthKeys[monthKeys.length - 1];
  const allowed = visibleStores(db, user);
  const storeIds = filter.storeId && allowed.includes(filter.storeId) ? [filter.storeId] : allowed;
  const inStores = new Set<StoreId>(storeIds);
  const stores = db.stores.filter((s) => inStores.has(s.id)).map((s) => ({ id: s.id, name: s.name, color: s.color }));
  const idx = filter.staffId ? orderStaffIndex(db) : undefined;
  const byStaff = (o: Order) => {
    if (!filter.staffId || !idx) return true;
    const st = idx.byOrder.get(o.id);
    return Boolean(st && (st.sales.includes(filter.staffId) || st.workers.includes(filter.staffId)));
  };
  const netOf = filter.tax === "ex" ? orderNetIndex(db) : undefined;
  const amt = (o: Order) => (netOf ? netOf(o) : o.total);
  const customerName = new Map(db.customers.map((c) => [c.id, c.name]));
  const toRow = (o: Order): OutlookOrder => ({ id: o.id, number: o.number, storeId: o.storeId, customerName: customerName.get(o.customerId) ?? "", title: o.title, amount: amt(o), plannedOn: plannedCompletion(o), status: o.status });

  const months = new Map<string, OutlookMonth>(monthKeys.map((m) => [m, { month: m, ...emptyCell(), overdue: 0, overdueCount: 0, byStore: {} }]));
  const later: SalesOutlook["later"] = { ...emptyCell(), byStore: {} };
  const undated: SalesOutlook["undated"] = { amount: 0, count: 0, orders: [] };
  const overdueOrders: OutlookOrder[] = [];
  const cellOf = (holder: { byStore: Record<string, OutlookCell> }, sid: StoreId) => (holder.byStore[sid] ??= emptyCell());
  const firstDay = `${thisMonth}-01`;
  const lastDay = addDays(`${monthPlus(lastMonth, 1)}-01`, -1);

  for (const o of db.orders) {
    if (!inStores.has(o.storeId) || o.status === "cancelled" || o.deleted) continue;
    // 売上実績 (売上日のある受注。期間の外は見ない)
    if (o.salesDate) {
      if (o.salesDate < firstDay || o.salesDate > lastDay || !byStaff(o)) continue;
      const mo = months.get(o.salesDate.slice(0, 7));
      if (!mo) continue;
      const v = amt(o);
      mo.actual += v;
      mo.actualCount++;
      const c = cellOf(mo, o.storeId);
      c.actual += v;
      c.actualCount++;
      continue;
    }
    // 売上予定 (受注済み・工事未完了。移行した過去の売上は数えない)
    if (!OUTLOOK_OPEN.includes(o.status) || isImportedOrder(o) || !byStaff(o)) continue;
    const v = amt(o);
    const planned = plannedCompletion(o);
    if (!planned) {
      undated.amount += v;
      undated.count++;
      undated.orders.push(toRow(o));
      continue;
    }
    const late = planned < today;
    const key = late || planned < firstDay ? thisMonth : planned.slice(0, 7);
    const mo = months.get(key);
    const holder = mo ?? later;
    holder.planned += v;
    holder.plannedCount++;
    const c = cellOf(holder, o.storeId);
    c.planned += v;
    c.plannedCount++;
    if (late && mo) {
      mo.overdue += v;
      mo.overdueCount++;
      overdueOrders.push(toRow(o));
    }
  }
  const finish = (c: OutlookCell) => {
    c.forecast = c.actual + c.planned;
  };
  for (const mo of months.values()) {
    finish(mo);
    Object.values(mo.byStore).forEach(finish);
  }
  finish(later);
  Object.values(later.byStore).forEach(finish);
  undated.orders.sort((a, b) => b.amount - a.amount);
  overdueOrders.sort((a, b) => (a.plannedOn ?? "").localeCompare(b.plannedOn ?? ""));
  return { months: [...months.values()], later, undated, overdueOrders, stores, tax: filter.tax, today };
}

/** CSV の行 (画面の表と同じ) */
export function outlookCsvRows(o: SalesOutlook, monthLabel: (m: string) => string): (string | number)[][] {
  const head = ["月", "売上実績", "売上実績 (件)", "売上予定", "売上予定 (件)", "着地見込み", "うち完了予定日を過ぎた受注", ...o.stores.map((s) => `着地見込み (${s.name})`)];
  const rows: (string | number)[][] = [head];
  for (const m of o.months) rows.push([monthLabel(m.month), m.actual, m.actualCount, m.planned, m.plannedCount, m.forecast, m.overdue, ...o.stores.map((s) => m.byStore[s.id]?.forecast ?? 0)]);
  rows.push(["それより後", 0, 0, o.later.planned, o.later.plannedCount, o.later.forecast, "", ...o.stores.map((s) => o.later.byStore[s.id]?.forecast ?? 0)]);
  rows.push(["日程未定 (完了予定日なし)", "", "", o.undated.amount, o.undated.count, "", "", ...o.stores.map(() => "")]);
  return rows;
}
