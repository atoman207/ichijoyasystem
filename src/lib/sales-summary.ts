import type { Database, StoreId } from "@/lib/db/types";
import { salesFacts } from "@/lib/assistant/facts";
import { orderTaxIndex } from "@/lib/billing";
import { recognizedSales } from "@/lib/ar-ledger";
import { orderCategorySales } from "@/lib/mgmt/categories";
import { apportion } from "@/lib/mgmt/decimal";

/**
 * 月別売上集計表 (品目 × 店舗の税別・消費税・税込。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * いまの「月別売上集計表」と同じ並び (畳・襖・カーテン・リフォーム・自社商品・諸経費・その他・自社商品(非課税))。
 * - 対象は売掛一覧の当月売上と同じ (売上計上日 = 施工完了日。recognizedSales)。税込の合計は売掛一覧の当月売上と必ず一致する
 * - 品目は管理会計と同じ分け方 (明細で選んだ品目 → 商品の品目 → 種別。orderCategorySales。案件ごとの合計は受注の金額と一致)
 * - 消費税は案件ごとの消費税 (見積・請求書) を品目の金額で按分する (合計が必ず一致)
 * - 店舗は施工店舗 (Order.storeId)。店舗間の配分 (内部受注) は入れない
 */

export type SummaryRowId = "tatami" | "fusuma" | "curtain" | "reform" | "own" | "misc" | "own_exempt";
export const SUMMARY_ROWS: { id: SummaryRowId; label: string }[] = [
  { id: "tatami", label: "畳" },
  { id: "fusuma", label: "襖" },
  { id: "curtain", label: "カーテン" },
  { id: "reform", label: "リフォーム" },
  { id: "own", label: "自社商品" },
  { id: "misc", label: "諸経費・その他" },
  { id: "own_exempt", label: "自社商品(非課税）" },
];

export interface SalesSummary {
  month: string;
  stores: { id: StoreId; name: string }[];
  rows: { id: SummaryRowId; label: string; byStore: Record<string, { net: number; tax: number; gross: number }>; net: number; tax: number; gross: number }[];
  total: { byStore: Record<string, { net: number; tax: number; gross: number }>; net: number; tax: number; gross: number };
  orders: number;
}

const ROW_OF: Record<string, SummaryRowId> = { tatami: "tatami", fusuma: "fusuma", curtain: "curtain", reform: "reform", own: "own", misc: "misc", other: "misc" };

export function salesSummary(db: Database, month: string, inScope: (storeId: StoreId) => boolean): SalesSummary {
  const { orders, invoices } = recognizedSales(db, month, inScope);
  const { byId } = salesFacts(db);
  const taxOf = orderTaxIndex(db);
  const atts = new Map((db.orderAttributions ?? []).map((a) => [a.orderId, a]));
  const cell = () => ({ net: 0, tax: 0, gross: 0 });
  // 店舗の並び: 本部・ショールーム → 店舗マスタの順 (いまの表と同じ。本部が先頭)
  const stores = [...db.stores.filter((s) => s.kind === "hq"), ...db.stores.filter((s) => s.kind !== "hq")].filter((s) => inScope(s.id)).map((s) => ({ id: s.id, name: s.kind === "hq" ? "本部" : s.name }));
  const rows: SalesSummary["rows"] = SUMMARY_ROWS.map((r) => ({ ...r, byStore: {}, ...cell() }));
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const total: SalesSummary["total"] = { byStore: {}, ...cell() };
  const add = (id: SummaryRowId, storeId: StoreId, gross: number, tax: number) => {
    const r = rowOf.get(id)!;
    for (const x of [(r.byStore[storeId] ??= cell()), r, (total.byStore[storeId] ??= cell()), total]) {
      x.gross += gross;
      x.tax += tax;
      x.net += gross - tax;
    }
  };
  for (const o of orders) {
    const cats = Object.entries(orderCategorySales(db, o, byId.get(o.id), o.salesDate ?? o.contractDate)).filter(([, v]) => v);
    const att = atts.get(o.id)?.taxCategory;
    const noTax = att === "exempt" || att === "non_taxable" || att === "out_of_scope";
    const tax = noTax ? 0 : taxOf(o);
    // 消費税を品目の金額で按分 (値引きでマイナスの品目は按分の重みを 0 にする)
    const shares = tax > 0 && cats.some(([, v]) => v > 0) ? apportion(tax, cats.map(([, v]) => Math.max(0, v))) : cats.map(() => 0);
    cats.forEach(([cat, gross], k) => {
      const id = ROW_OF[cat] ?? "misc";
      add(id === "own" && tax === 0 ? "own_exempt" : id, o.storeId, gross, shares[k]);
    });
    if (!cats.length) add("misc", o.storeId, o.total, tax);
  }
  for (const i of invoices) add("misc", i.storeId, i.total, i.tax);
  return { month, stores, rows, total, orders: orders.length + invoices.length };
}

/* ---------------- 年度の表 (月 × 合計・畳・襖・その他、税別) ---------------- */

/** このシステムより前の月 (2026 年 11 月まで) の数字は手で入れる (settings の id = sales_summary_prior) */
export const SUMMARY_PRIOR_ID = "sales_summary_prior";
export interface PriorMonth {
  tatami: number;
  fusuma: number;
  other: number;
}
export function priorMonths(settings: Database["settings"] | undefined): Record<string, PriorMonth> {
  const v = (settings ?? []).find((s) => s.id === SUMMARY_PRIOR_ID)?.value as { months?: Record<string, PriorMonth> } | undefined;
  return v?.months && typeof v.months === "object" ? v.months : {};
}

/** 年度 (7 月〜翌 6 月) の月 */
export function fiscalMonths(month: string): string[] {
  const [y, m] = month.split("-").map(Number);
  const start = m >= 7 ? y : y - 1;
  return Array.from({ length: 12 }, (_, i) => {
    const k = 6 + i;
    return `${start + Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
  });
}

export interface SummaryYearRow {
  month: string;
  total: number;
  tatami: number;
  fusuma: number;
  other: number;
  /** prior = 手で入れた月 / system = このシステムの集計 / none = まだ */
  source: "prior" | "system" | "none";
}

export function summaryYear(db: Database, month: string, inScope: (storeId: StoreId) => boolean): SummaryYearRow[] {
  const prior = priorMonths(db.settings);
  return fiscalMonths(month).map((m) => {
    if (prior[m]) return { month: m, total: prior[m].tatami + prior[m].fusuma + prior[m].other, ...prior[m], source: "prior" as const };
    if (m > month) return { month: m, total: 0, tatami: 0, fusuma: 0, other: 0, source: "none" as const };
    const s = salesSummary(db, m, inScope);
    const net = (id: SummaryRowId) => s.rows.find((r) => r.id === id)!.net;
    return { month: m, total: s.total.net, tatami: net("tatami"), fusuma: net("fusuma"), other: s.total.net - net("tatami") - net("fusuma"), source: s.orders ? ("system" as const) : ("none" as const) };
  });
}
