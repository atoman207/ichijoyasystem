import type { Database } from "@/lib/db/types";
import type { SheetCtx } from "@/lib/accountant/sheets";
import { salesSummary, summaryYear } from "@/lib/sales-summary";
import { colName, type XCell, type XSheet, type XStyle } from "@/lib/xlsx-write";

/**
 * 月別売上集計表 (お客様の「月別売上集計表」と同じ形)
 * ------------------------------------------------------------
 * 上 = 品目 × 店舗 (税別) と 税別合計・消費税・税込合計 / 下 = 年度 (7 月〜翌 6 月) の月ごとの 合計・畳・襖・その他 (税別)。
 * 合計の列と行は数式 (数字を直しても合う)。列は 本部 → いまの表の店舗の並び → あとから足した店舗
 */

/** いまの表の店舗の列の並び (ほかの店舗は後ろに足す) */
const COLUMN_ORDER = ["hq", "koshi", "tamana", "chuo", "nishi"];

/** 列の名前 (1 = A) */
const col = (n: number) => colName(n - 1);

const box: XStyle = { border: true };
const money: XStyle = { border: true, num: true, align: "right" };
const center: XStyle = { border: true, align: "center" };

export function salesSummarySheet(db: Database, c: SheetCtx): XSheet {
  const s = salesSummary(db, c.month, c.inScope);
  const year = summaryYear(db, c.month, c.inScope);
  const [y, m] = c.month.split("-").map(Number);
  const fy = m >= 7 ? y : y - 1;
  const pos = (id: string) => (COLUMN_ORDER.includes(id) ? COLUMN_ORDER.indexOf(id) : COLUMN_ORDER.length);
  const stores = s.stores.map((x, i) => ({ ...x, i })).sort((a, b) => pos(a.id) - pos(b.id) || a.i - b.i);
  const n = stores.length;
  const net = col(n + 2);
  const tax = col(n + 3);
  const gross = col(n + 4);
  const firstStore = col(2);
  const lastStore = col(n + 1);
  const first = 3;
  const last = first + s.rows.length - 1;
  const pad = (k: number): XCell[] => Array.from({ length: Math.max(0, k) }, () => "");
  const rows: XCell[][] = [
    [{ v: `${y}年` }, { v: `${m}月`, align: "center" }, { v: "売上集計表" }, ...pad(n - 1), { v: "", fill: "FFC000" }, { v: "=非課税" }],
    [{ v: "" }, ...stores.map((x) => ({ v: x.name, ...center })), { v: "税別合計", ...center }, { v: "消費税", ...center }, { v: "税込合計", ...center }],
    ...s.rows.map((r, i): XCell[] => {
      const at = first + i;
      const st: XStyle = r.id === "own_exempt" ? { ...money, fill: "FFC000" } : money;
      return [
        { v: r.label, ...center, shrink: true },
        ...stores.map((x): XCell => ({ v: r.byStore[x.id]?.net ?? "", ...(r.byStore[x.id]?.net && r.id === "own_exempt" ? st : money) })),
        { v: r.net, f: n ? `SUM(${firstStore}${at}:${lastStore}${at})` : undefined, ...money },
        { v: r.tax, ...money },
        { v: r.gross, f: `${net}${at}+${tax}${at}`, ...money },
      ];
    }),
    [
      { v: "合計", ...center },
      ...stores.map((x, i): XCell => ({ v: s.total.byStore[x.id]?.net ?? 0, f: `SUM(${col(i + 2)}${first}:${col(i + 2)}${last})`, ...money })),
      { v: s.total.net, f: `SUM(${net}${first}:${net}${last})`, ...money, fill: "FFFF00" },
      { v: s.total.tax, f: `SUM(${tax}${first}:${tax}${last})`, ...money },
      { v: s.total.gross, f: `SUM(${gross}${first}:${gross}${last})`, ...money },
    ],
    [],
    [{ v: `令和${fy - 2018}年度（${fy}.7～${fy + 1}.6）` }, "", "", "", { v: "【税別】", align: "right" }],
    ["月", "合計", "畳", "襖", "その他"].map((v): XCell => ({ v, ...center })),
  ];
  const yearFirst = rows.length + 1;
  const yearLast = yearFirst + year.length - 1;
  year.forEach((r, i) => {
    const at = yearFirst + i;
    rows.push(r.source === "none" ? [{ v: Number(r.month.slice(5)), ...center }, ...Array.from({ length: 4 }, (): XCell => ({ v: "", ...box }))] : [{ v: Number(r.month.slice(5)), ...center }, { v: r.total, f: `SUM(C${at}:E${at})`, ...money }, { v: r.tatami, ...money }, { v: r.fusuma, ...money }, { v: r.other, ...money }]);
  });
  rows.push([{ v: "年計", ...center }, ...(["total", "tatami", "fusuma", "other"] as const).map((k, i): XCell => ({ v: year.reduce((a, r) => a + r[k], 0), f: `SUM(${col(i + 2)}${yearFirst}:${col(i + 2)}${yearLast})`, ...money }))]);
  return {
    name: c.month.replace(/-0?/, "."),
    rows,
    widths: [17.5, ...stores.map(() => 15.6), 15.6, 15.6, 15.6],
    heights: rows.map((_, i) => (i + 1 === last + 1 ? 30 : 18)),
    page: { paper: 9, orientation: "landscape", fitToPage: true, margins: { left: 0.3, right: 0.3, top: 0.6, bottom: 0.4, header: 0.3, footer: 0.3 } },
  };
}
