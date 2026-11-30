import { colName, writeXlsx, type XCell, type XSheet } from "@/lib/xlsx-write";
import type { GanttPage } from "./koutei";

/**
 * 工程表の .xlsx (お客様の「工事予定日・工程表.xlsx」の「工程表」のシートと同じ並び: A 列 = 工事、B〜S 列 = 18 日、
 * 1 行目 = 表題、2 行目 = お客様・工事場所・会社、3 行目 = 工事№・担当者、4・5 行目 = 日付・曜日、6 行目から工程、下に備考)。
 * 工程が 19 日以上なら 18 日ごとにシートを分ける。A4 横・1 ページに収める
 */

export interface KouteiXlsxMeta {
  customer: string;
  site: string;
  orderNumber?: string;
  staff: string;
  remarks: string;
  company: string;
}

const BAR = "DBEAFE";
const CLOSED = "E5E7EB";

function sheetOf(pg: GanttPage, meta: KouteiXlsxMeta, name: string): XSheet {
  const n = pg.days.length;
  const last = colName(n);
  const taskRows = Math.max(18, pg.rows.length);
  const rows: XCell[][] = [];
  const merges: string[] = [`A1:${last}1`, "A2:B2", `D2:${colName(n - 7)}2`, `${colName(n - 6)}2:${last}2`, `${colName(n - 6)}3:${colName(n - 4)}3`, `${colName(n - 3)}3:${last}3`, "A4:A5"];
  const blank = (style: object = {}) => Array.from({ length: n + 1 }, () => ({ v: "", ...style }) as XCell);
  // 1: 表題
  const r1 = blank();
  r1[0] = { v: "工　　　程　　　表", size: 18, bold: true, align: "center" };
  rows.push(r1);
  // 2: お客様・工事場所・会社
  const r2 = blank();
  r2[0] = { v: `${meta.customer}様`, size: 14, bold: true, valign: "center" };
  r2[3] = { v: `工事場所：${meta.site}`, size: 11, valign: "center" };
  r2[n - 6] = { v: meta.company, size: 14, bold: true, align: "right" };
  rows.push(r2);
  // 3: 工事№・担当者
  const r3 = blank();
  r3[n - 7] = { v: "工事№", align: "right" };
  r3[n - 6] = { v: meta.orderNumber ?? "", align: "left" };
  r3[n - 3] = { v: `担当者　：　${meta.staff}`, align: "left" };
  rows.push(r3);
  // 4・5: 日付・曜日
  const r4: XCell[] = [{ v: "工事", border: true, align: "center" }];
  const r5: XCell[] = [{ v: "", border: true }];
  pg.days.forEach((d, i) => {
    const fill = d.closed ? CLOSED : undefined;
    r4.push({ v: i === 0 || d.day === 1 ? `${d.month}/${d.day}` : String(d.day), border: true, align: "center", text: true, ...(fill ? { fill } : {}) });
    r5.push({ v: d.wd, border: true, align: "center", ...(d.wd === "日" ? { color: "B91C1C" } : d.wd === "土" ? { color: "1D4ED8" } : {}), ...(fill ? { fill } : {}) });
  });
  rows.push(r4, r5);
  // 6〜: 工程
  for (let ri = 0; ri < taskRows; ri++) {
    const row = pg.rows[ri];
    const r: XCell[] = [{ v: row?.first ? row.group : "", border: true, wrap: true, size: 10 }];
    for (let c = 0; c < n; c++) r.push({ v: "", border: true, ...(pg.days[c].closed ? { fill: CLOSED } : {}) });
    for (const b of row?.bars ?? []) {
      r[b.col + 1] = { v: `${b.cont === "left" || b.cont === "both" ? "◀ " : ""}${b.label}${b.cont === "right" || b.cont === "both" ? " ▶" : ""}`, border: true, align: "center", size: 9, fill: BAR, color: "1E3A8A" };
      for (let k = 1; k < b.span; k++) r[b.col + 1 + k] = { v: "", border: true, fill: BAR };
      if (b.span > 1) merges.push(`${colName(b.col + 1)}${rows.length + 1}:${colName(b.col + b.span)}${rows.length + 1}`);
    }
    rows.push(r);
  }
  // 備考 (3 行)
  const remarkRow = rows.length + 1;
  for (let k = 0; k < 3; k++) {
    const r: XCell[] = [{ v: k === 0 ? "備考" : "", border: true, align: "center" }];
    for (let c = 0; c < n; c++) r.push({ v: k === 0 && c === 0 ? meta.remarks : "", border: true, wrap: true, valign: "top" });
    rows.push(r);
  }
  merges.push(`A${remarkRow}:A${remarkRow + 2}`, `B${remarkRow}:${last}${remarkRow + 2}`);
  // 会社
  const rf = blank();
  rf[n - 2] = { v: meta.company, align: "right" };
  rows.push(rf);
  merges.push(`${colName(n - 2)}${rows.length}:${last}${rows.length}`);
  const heights: (number | undefined)[] = [30, 23.25, 18, ...Array.from({ length: 2 + taskRows + 1 }, () => 20.1), 19.5, 19.5, 14.25];
  return {
    name,
    rows,
    widths: [21.125, ...Array.from({ length: n }, () => 6.625)],
    heights,
    merges,
    page: { paper: 9, orientation: "landscape", fitToPage: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.4, header: 0.2, footer: 0.2 } },
  };
}

export function kouteiXlsx(pages: GanttPage[], meta: KouteiXlsxMeta): Buffer {
  const sheets = pages.map((pg, i) => sheetOf(pg, meta, pages.length > 1 ? `工程表 (${i + 1})` : "工程表"));
  return writeXlsx(sheets, { font: "ＭＳ Ｐゴシック" });
}
