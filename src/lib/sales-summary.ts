import type { Database, Order, StoreId } from "@/lib/db/types";
import { salesFacts } from "@/lib/assistant/facts";
import { invoiceOrderIds, orderTaxIndex } from "@/lib/billing";
import { recognizedSales } from "@/lib/ar-ledger";
import { orderCategorySales } from "@/lib/mgmt/categories";
import { apportion } from "@/lib/mgmt/decimal";

/**
 * 月別売上集計表 (品目 × 店舗の税別・消費税・税込。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * いまの「月別売上集計表」と同じ並び (畳・襖・カーテン・リフォーム・自社商品・諸経費・その他・自社商品(非課税))。
 * - 対象は売上計上日 (施工完了日) がこの月の売上: 売掛一覧の当月売上と同じもの (recognizedSales) + 移行した受注 (source = import。
 *   売上台帳・販売管理ソフトの売上。2026 年 11 月はシステムの数字を正にする = お客様の決定 2026-12-05)。経営ダッシュボードと同じく取消の受注を除いて数える
 * - 移行した受注の売掛はコンパスで管理していて売掛一覧には入らないので、税込の合計 = 売掛一覧の当月売上 + 移行した売上 (migrated)。
 *   売掛一覧と比べる値は arGross (月末の確認の「月別売上集計表と売掛一覧の当月売上の一致」)。移行した受注がない月は total.gross = arGross
 * - 移行した受注にひも付いた請求書は、売上を受注で数えるので集計表に入れない (二重に数えない。売掛一覧には入るので arGross には入れる = migratedInvoiceGross)
 * - 移行した受注の消費税は、見積・請求書がないので 10% の内税 (orderTaxIndex。売上配分の税区分で免税などを登録した受注は 0)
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
  /** 移行した受注 (売上台帳・販売管理ソフトの売上。売掛はコンパスで管理。集計表には入れる) */
  migrated: { byStore: Record<string, { net: number; tax: number; gross: number }>; net: number; tax: number; gross: number; orders: number };
  /** 売掛一覧の当月売上と同じ範囲の税込 (= total.gross − migrated.gross + migratedInvoiceGross) */
  arGross: number;
  /** 移行した受注にひも付いた請求書 (売掛一覧には入るが、集計表は受注で数える) */
  migratedInvoiceGross: number;
}

/** 集計表に入れる移行した受注 (売上計上日がこの月・取消を除く。経営ダッシュボードと同じ) */
export function migratedSales(db: Pick<Database, "orders">, month: string, inScope: (storeId: StoreId) => boolean): Order[] {
  return db.orders.filter((o) => o.source === "import" && o.status !== "cancelled" && Boolean(o.salesDate?.startsWith(month)) && inScope(o.storeId));
}

const ROW_OF: Record<string, SummaryRowId> = { tatami: "tatami", fusuma: "fusuma", curtain: "curtain", reform: "reform", own: "own", misc: "misc", other: "misc" };

export function salesSummary(db: Database, month: string, inScope: (storeId: StoreId) => boolean): SalesSummary {
  const recognized = recognizedSales(db, month, inScope);
  const migratedOrders = migratedSales(db, month, inScope);
  // 移行した受注 (売上日のある取消でないもの。どの月でも) の請求書は集計表に入れない
  const migratedIds = new Set(db.orders.filter((o) => o.source === "import" && o.status !== "cancelled" && o.salesDate).map((o) => o.id));
  const ofMigrated = (i: (typeof recognized.invoices)[number]) => invoiceOrderIds(i).some((id) => migratedIds.has(id));
  const invoices = recognized.invoices.filter((i) => !ofMigrated(i));
  const migratedInvoiceGross = recognized.invoices.filter(ofMigrated).reduce((a, i) => a + i.total, 0);
  const orders = [...recognized.orders, ...migratedOrders];
  const migratedSet = new Set(migratedOrders.map((o) => o.id));
  const { byId } = salesFacts(db);
  const taxOf = orderTaxIndex(db);
  const atts = new Map((db.orderAttributions ?? []).map((a) => [a.orderId, a]));
  const cell = () => ({ net: 0, tax: 0, gross: 0 });
  // 店舗の並び: 本部・ショールーム → 店舗マスタの順 (いまの表と同じ。本部が先頭)
  const stores = [...db.stores.filter((s) => s.kind === "hq"), ...db.stores.filter((s) => s.kind !== "hq")].filter((s) => inScope(s.id)).map((s) => ({ id: s.id, name: s.kind === "hq" ? "本部" : s.name }));
  const rows: SalesSummary["rows"] = SUMMARY_ROWS.map((r) => ({ ...r, byStore: {}, ...cell() }));
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const total: SalesSummary["total"] = { byStore: {}, ...cell() };
  const migrated: SalesSummary["migrated"] = { byStore: {}, ...cell(), orders: migratedOrders.length };
  let current: string | undefined;
  const add = (id: SummaryRowId, storeId: StoreId, gross: number, tax: number) => {
    const r = rowOf.get(id)!;
    const extra = current && migratedSet.has(current) ? [(migrated.byStore[storeId] ??= cell()), migrated] : [];
    for (const x of [(r.byStore[storeId] ??= cell()), r, (total.byStore[storeId] ??= cell()), total, ...extra]) {
      x.gross += gross;
      x.tax += tax;
      x.net += gross - tax;
    }
  };
  for (const o of orders) {
    current = o.id;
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
  current = undefined;
  for (const i of invoices) add("misc", i.storeId, i.total, i.tax);
  return { month, stores, rows, total, orders: orders.length + invoices.length, migrated, arGross: total.gross - migrated.gross + migratedInvoiceGross, migratedInvoiceGross };
}

/* ---------------- 年度の表 (月 × 合計・畳・襖・その他、税別) ---------------- */

/**
 * このシステムより前の月 (2026 年 10 月まで) の数字は手で入れる (settings の id = sales_summary_prior)。
 * 2026 年 11 月は移行した受注も数えるのでシステムの集計 (手で入れた月は手入力が優先)
 */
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
