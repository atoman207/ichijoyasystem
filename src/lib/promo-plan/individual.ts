/**
 * 個人件数売上 (店舗 × 月。年度 7 月〜翌 6 月)
 * - 件数 = KPI の個人件数と同じ数え方 (kpi-basis.ts の caseUnits: 個人のお客様の案件・同じお客様の続けての案件 (リピート) は 1 件)
 * - 売上 = その案件の受注の売上 (税別。経営ダッシュボードの税抜と同じ引き方。リピートの案件の売上も入れる)
 * - 前年実績 = スプレッドシートから取り込んだ値 (なければシステムの前年の同じ月)
 * - 目標 = 件数と客単価 (画面で入力)
 */
import { orderTaxIndex } from "@/lib/billing";
import { caseUnits, repeatExclusions, kpiBasis } from "@/lib/kpi-basis";
import type { Database } from "@/lib/db/types";
import { promoFyMonths } from "@/lib/ops-reports/promo-products";
import { readIndividual } from "./model";

type IndividualDb = Pick<Database, "orders" | "customers" | "quotes" | "invoices" | "orderAttributions" | "settings">;

export interface IndividualCell {
  count: number;
  sales: number;
}

export interface IndividualMonthRow {
  month: string;
  prior?: number;
  /** 前年実績の出どころ (sheet = スプレッドシートの値 / system = システムの前年の値) */
  priorSource?: "sheet" | "system";
  priorSales: number;
  target?: number;
  actual: IndividualCell;
}

export interface IndividualStoreReport {
  storeId: string;
  unitTarget?: number;
  unitPrior?: number;
  months: IndividualMonthRow[];
  total: { prior: number; priorSales: number; target: number; targetSales?: number; count: number; sales: number; unit?: number; priorUnit?: number };
}

export interface IndividualReport {
  fy: number;
  months: string[];
  stores: IndividualStoreReport[];
  total: { prior: number; priorSales: number; target: number; targetSales?: number; count: number; sales: number; unit?: number; priorUnit?: number };
}

/** 店舗|月 → 件数・売上 (税別) */
export function individualActuals(db: IndividualDb): Map<string, IndividualCell> {
  const basis = kpiBasis(db);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const taxOf = orderTaxIndex(db);
  const noTax = new Set((db.orderAttributions ?? []).filter((a) => a.taxCategory === "exempt" || a.taxCategory === "non_taxable" || a.taxCategory === "out_of_scope").map((a) => a.orderId));
  const out = new Map<string, IndividualCell>();
  const at = (k: string) => {
    let c = out.get(k);
    if (!c) out.set(k, (c = { count: 0, sales: 0 }));
    return c;
  };
  const salesDone = new Set<string>();
  for (const u of caseUnits(db.orders, basis.repeatMonths, repeatExclusions(db.customers))) {
    if (customers.get(u.customerId)?.type === "corporate") continue;
    const cell = at(`${u.storeId}|${u.month}`);
    if (!u.repeat) cell.count++;
    if (salesDone.has(u.orderId)) continue;
    salesDone.add(u.orderId);
    const o = orders.get(u.orderId);
    if (o) cell.sales += o.total - (noTax.has(o.id) ? 0 : taxOf(o));
  }
  return out;
}

const prevMonth = (m: string) => `${Number(m.slice(0, 4)) - 1}${m.slice(4)}`;

export function individualReport(db: IndividualDb, fy: number, storeIds: string[], startMonth = 7, actuals = individualActuals(db)): IndividualReport {
  const months = promoFyMonths(fy, startMonth);
  const targets = readIndividual(db)[String(fy)] ?? {};
  const cell = (sid: string, m: string): IndividualCell => actuals.get(`${sid}|${m}`) ?? { count: 0, sales: 0 };
  const zero = () => ({ prior: 0, priorSales: 0, target: 0, targetSales: undefined as number | undefined, count: 0, sales: 0, unit: undefined as number | undefined, priorUnit: undefined as number | undefined });
  const total = zero();
  let anyTargetSales = false;
  const stores = storeIds.map((sid) => {
    const t = targets[sid];
    const rows: IndividualMonthRow[] = months.map((m) => {
      const v = t?.months[m];
      const sys = cell(sid, prevMonth(m));
      const prior = v?.prior ?? (sys.count || undefined);
      return { month: m, prior, priorSource: v?.prior !== undefined ? "sheet" : prior !== undefined ? "system" : undefined, priorSales: sys.sales, target: v?.target, actual: cell(sid, m) };
    });
    const tot = zero();
    for (const r of rows) {
      tot.prior += r.prior ?? 0;
      tot.priorSales += r.priorSales;
      tot.target += r.target ?? 0;
      tot.count += r.actual.count;
      tot.sales += r.actual.sales;
    }
    if (t?.unitTarget && tot.target) {
      tot.targetSales = Math.round(tot.target * t.unitTarget);
      anyTargetSales = true;
      total.targetSales = (total.targetSales ?? 0) + tot.targetSales;
    }
    tot.unit = tot.count ? Math.round(tot.sales / tot.count) : undefined;
    const sysPriorCount = rows.reduce((a, r) => a + cell(sid, prevMonth(r.month)).count, 0);
    tot.priorUnit = t?.unitPrior ?? (sysPriorCount ? Math.round(tot.priorSales / sysPriorCount) : undefined);
    total.prior += tot.prior;
    total.priorSales += tot.priorSales;
    total.target += tot.target;
    total.count += tot.count;
    total.sales += tot.sales;
    return { storeId: sid, unitTarget: t?.unitTarget, unitPrior: t?.unitPrior, months: rows, total: tot };
  });
  if (!anyTargetSales) total.targetSales = undefined;
  total.unit = total.count ? Math.round(total.sales / total.count) : undefined;
  const sysPrior = stores.reduce((a, s) => a + s.months.reduce((b, r) => b + cell(s.storeId, prevMonth(r.month)).count, 0), 0);
  total.priorUnit = sysPrior ? Math.round(total.priorSales / sysPrior) : undefined;
  return { fy, months, stores, total };
}
