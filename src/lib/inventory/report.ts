import type { XCell, XSheet } from "@/lib/xlsx-write";
import {
  codePrefix,
  isGoneLine,
  lineAmount,
  listStocktakes,
  PRICE_SOURCE_LABEL,
  readStocktakeItems,
  round2,
  STOCKTAKE_CATEGORIES,
  STOCKTAKE_STATUS_LABEL,
  storeLabel,
  type Stocktake,
  type StocktakeCategory,
  type StocktakeItem,
  type StocktakeLine,
  type StocktakePrice,
} from "./model";
import { buildPriceIndex, effectivePrice, type PriceDb, type PriceIndex } from "./price";

/**
 * 棚卸の集計と出力 (画面・印刷・Excel で同じ値)
 * - 明細 = いまの棚卸表の「棚卸入力」と同じ列 (棚卸日・店舗・分類・商品名・今回数量・単価区分・単価・金額・前回数量・数量増減・備考) + 単価の出どころ
 * - 表紙 = 分類 × 店舗 の金額・店舗の合計・総合計
 * 確定した棚卸は行に写した単価、記入中・確認中は price.ts で計算した単価 (確定の前の目安)
 */

export interface LineView extends StocktakeLine {
  /** 使う単価 (確定 = 写した単価・ほか = 計算) */
  effPrice?: number;
  effSource?: StocktakePrice;
  amount: number;
  /** 今回数量 − 前回数量 */
  diff?: number;
  item?: StocktakeItem;
}

export interface StocktakeView {
  st: Stocktake;
  prefix: string;
  storeName: string;
  lines: LineView[];
  byCategory: { category: StocktakeCategory; lines: LineView[]; amount: number }[];
  total: number;
  counted: number;
  missing: number;
  unpriced: number;
  /** 前回と数量が違う行 */
  changed: number;
  /** 数量 0 の行 */
  zero: number;
}

export function stocktakeView(db: PriceDb, st: Stocktake, idx?: PriceIndex): StocktakeView {
  const index = idx ?? buildPriceIndex(db, st.date);
  const items = new Map(readStocktakeItems(db).map((x) => [x.id, x]));
  const lines: LineView[] = st.lines.map((l) => {
    const item = l.itemId ? items.get(l.itemId) : undefined;
    const r = effectivePrice(index, st, l, item);
    const diff = l.qty !== undefined || l.prevQty !== undefined ? round2((l.qty ?? 0) - (l.prevQty ?? 0)) : undefined;
    return { ...l, item, effPrice: r?.unitPrice, effSource: r?.price, amount: lineAmount(l.qty, r?.unitPrice), diff };
  });
  const byCategory = STOCKTAKE_CATEGORIES.map((category) => {
    const ls = lines.filter((l) => l.category === category);
    return { category, lines: ls, amount: round2(ls.reduce((s, l) => s + l.amount, 0)) };
  }).filter((c) => c.lines.length);
  return {
    st,
    prefix: codePrefix(st.storeId, db.stores),
    storeName: storeLabel(db.stores, st.storeId),
    lines,
    byCategory,
    total: round2(lines.reduce((s, l) => s + l.amount, 0)),
    counted: lines.filter((l) => l.qty !== undefined).length,
    missing: lines.filter((l) => l.qty === undefined).length,
    unpriced: lines.filter((l) => (l.qty ?? 0) > 0 && l.effPrice === undefined).length,
    changed: lines.filter((l) => l.qty !== undefined && (l.diff ?? 0) !== 0).length,
    zero: lines.filter((l) => l.qty === 0).length,
  };
}
export interface DateSummary {
  date: string;
  stores: { storeId: string; label: string; status: Stocktake["status"]; statusLabel: string; amount: number; source?: string }[];
  categories: { category: StocktakeCategory; byStore: Record<string, number>; total: number }[];
  total: number;
  views: StocktakeView[];
}

/** 棚卸日の表紙 (分類 × 店舗の金額。店舗の並びは店舗の一覧の順) */
export function dateSummary(db: PriceDb, date: string, storeIds?: string[]): DateSummary {
  const idx = buildPriceIndex(db, date);
  const order = new Map(db.stores.map((s, i) => [s.id, i]));
  const sts = listStocktakes(db)
    .filter((s) => s.date === date && (!storeIds || storeIds.includes(s.storeId)))
    .sort((a, b) => (order.get(a.storeId) ?? 99) - (order.get(b.storeId) ?? 99));
  const views = sts.map((s) => stocktakeView(db, s, idx));
  const categories = STOCKTAKE_CATEGORIES.map((category) => {
    const byStore: Record<string, number> = {};
    for (const v of views) byStore[v.st.storeId] = v.byCategory.find((c) => c.category === category)?.amount ?? 0;
    return { category, byStore, total: round2(Object.values(byStore).reduce((s, n) => s + n, 0)) };
  });
  return {
    date,
    stores: views.map((v) => ({ storeId: v.st.storeId, label: v.storeName, status: v.st.status, statusLabel: STOCKTAKE_STATUS_LABEL[v.st.status], amount: v.total, source: v.st.source })),
    categories,
    total: round2(views.reduce((s, v) => s + v.total, 0)),
    views,
  };
}

/** 新しい棚卸表に載せない行 (在庫なし = 0・二重線) の数 */
export const goneCount = (views: Pick<StocktakeView, "lines">[]): number => views.reduce((n, v) => n + v.lines.filter(isGoneLine).length, 0);

/** 単価の出どころの短い文 (Excel・印刷) */
export function priceSourceText(p: StocktakePrice | undefined): string {
  if (!p) return "";
  return p.label ? `${PRICE_SOURCE_LABEL[p.source]}: ${p.label}` : PRICE_SOURCE_LABEL[p.source];
}

/* ------------------------------------------------------------------ */
/* Excel                                                                */
/* ------------------------------------------------------------------ */

const slash = (d: string) => d.replaceAll("-", "/");
const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF1FB", align: "center", wrap: true });
const T = (v: string | number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v ?? "", border: true, ...extra });
const N = (v: number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v ?? "", border: true, num: true, align: "right", ...extra });
/** 数量 (小数 2 桁まで) */
const Q = (v: number | null | undefined): XCell => ({ v: v ?? "", border: true, align: "right" });

/** 表紙 + 棚卸入力 (+ 確定していない店舗があれば注意) のシート */
export function stocktakeSheets(sum: DateSummary, today: string, opts: { zero?: boolean } = {}): XSheet[] {
  const stores = sum.stores;
  const gone = opts.zero ? 0 : goneCount(sum.views);
  const unconfirmed = stores.filter((s) => s.status !== "confirmed");
  const cover: XCell[][] = [
    [{ v: `棚卸集計 ${slash(sum.date)}`, bold: true, size: 14 }],
    [{ v: `金額は税抜 (今回数量 × 単価)・出力 ${slash(today)}${unconfirmed.length ? `・確定していない店舗 (${unconfirmed.map((s) => `${s.label} ${s.statusLabel}`).join("・")}) は確定の前の目安` : ""}${gone ? `・在庫なし (0) の ${gone} 行は載せていません` : ""}`, size: 9 }],
    [],
    [{ v: "品目別集計", bold: true }],
    [H("品目"), ...stores.map((s) => H(s.label)), H("品目合計")],
    ...sum.categories.map((c) => [T(c.category), ...stores.map((s) => N(c.byStore[s.storeId] ?? 0)), N(c.total, { bold: true })]),
    [T("合計", { bold: true }), ...stores.map((s) => N(s.amount, { bold: true })), N(sum.total, { bold: true })],
    [],
    [{ v: "店舗", bold: true }],
    [H("店舗"), H("店舗合計"), H("状態")],
    ...stores.map((s) => [T(s.label), N(s.amount), T(s.statusLabel)]),
    [],
    [T("総合計", { bold: true }), N(sum.total, { bold: true })],
  ];
  const detail: XCell[][] = [["棚卸日", "店舗", "分類", "商品名", "今回数量", "単価区分", "単価", "金額", "前回数量", "数量増減", "備考", "単価の出どころ", "行番号"].map(H)];
  for (const v of sum.views) {
    for (const c of v.byCategory) {
      for (const l of opts.zero ? c.lines : c.lines.filter((x) => !isGoneLine(x))) {
        detail.push([
          T(slash(sum.date)),
          T(v.storeName),
          T(l.category),
          T(l.name + (l.supplier ? ` / ${l.supplier}` : "") + (l.unit ? ` (${l.unit})` : "")),
          Q(l.qty),
          T(l.priceClass ?? (l.lot && !l.lot.last ? "旧" : "現行")),
          N(l.effPrice),
          N(l.amount),
          Q(l.prevQty),
          Q(l.diff),
          T(l.note ?? ""),
          T(priceSourceText(l.effSource), { size: 9 }),
          T(l.code),
        ]);
      }
    }
  }
  return [
    { name: "表紙", rows: cover, widths: [16, ...stores.map(() => 13), 14], page: { paper: 9, orientation: "landscape", fitToPage: true } },
    { name: "棚卸入力", rows: detail, widths: [11, 8, 12, 34, 9, 8, 10, 12, 9, 9, 24, 48, 9], page: { paper: 9, orientation: "landscape", fitToWidth: true } },
  ];
}

/* ------------------------------------------------------------------ */
/* 印刷する棚卸表 (記入用)                                               */
/* ------------------------------------------------------------------ */

export type PrintRow = { kind: "head"; category: string } | { kind: "line"; line: StocktakeLine } | { kind: "blank"; category: string; n: number };

export const PRINT_ROWS_PER_PAGE = 34;
export const BLANK_ROWS_PER_CATEGORY = 3;
export const EXTRA_BLANK_ROWS = 8;
export const EXTRA_SECTION = "表にない品目";

/**
 * 記入用の棚卸表の行 (分類の見出し → 行 → 手書き用の空の行 3 行。最後に「表にない品目」の空の行 8 行)。
 * ページの最後に見出しだけが残らないように、見出しは次のページへ送る
 */
export function printPages(st: Pick<Stocktake, "lines">, perPage = PRINT_ROWS_PER_PAGE): PrintRow[][] {
  const flat: PrintRow[] = [];
  for (const category of STOCKTAKE_CATEGORIES) {
    const ls = st.lines.filter((l) => l.category === category);
    if (!ls.length) continue;
    flat.push({ kind: "head", category });
    for (const l of ls) flat.push({ kind: "line", line: l });
    for (let i = 0; i < BLANK_ROWS_PER_CATEGORY; i++) flat.push({ kind: "blank", category, n: i });
  }
  flat.push({ kind: "head", category: EXTRA_SECTION });
  for (let i = 0; i < EXTRA_BLANK_ROWS; i++) flat.push({ kind: "blank", category: EXTRA_SECTION, n: i });
  const pages: PrintRow[][] = [];
  let cur: PrintRow[] = [];
  for (let i = 0; i < flat.length; i++) {
    const r = flat[i];
    if (cur.length >= perPage || (r.kind === "head" && cur.length >= perPage - 1)) {
      pages.push(cur);
      cur = [];
    }
    // 続きのページの最初は分類の見出しを繰り返す
    if (!cur.length && r.kind !== "head") {
      const cat = r.kind === "line" ? r.line.category : r.category;
      cur.push({ kind: "head", category: `${cat} (続き)` });
    }
    cur.push(r);
  }
  if (cur.length) pages.push(cur);
  return pages;
}

/** 手書きで足す品目の用紙 (空の行だけ 1 枚。足す品目が多いとき) */
export function blankPages(perPage = PRINT_ROWS_PER_PAGE): PrintRow[][] {
  return [[{ kind: "head", category: EXTRA_SECTION }, ...Array.from({ length: perPage - 1 }, (_, n): PrintRow => ({ kind: "blank", category: EXTRA_SECTION, n }))]];
}
