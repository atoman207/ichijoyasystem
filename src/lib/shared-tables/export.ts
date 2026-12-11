import type { SharedColumn, SharedTable } from "@/lib/db/types-shared";
import { writeXlsx, type XCell } from "@/lib/xlsx-write";
import { toCsv } from "@/lib/csv";
import { numericOf } from "./columns";
import { totalOf } from "./query";
import type { ClientRow } from "./view";

/**
 * 共有の表の書き出し (.xlsx・CSV)。画面と同じ並べ替え・絞り込み・隠す列のまま (view.ts の tableRows の結果を渡す)。
 * 数値・金額は数として、日付は 2026/12/10 の文字で、お客様・案件は見る人が見られる名前だけ
 */

function cellOf(col: SharedColumn, r: ClientRow): XCell {
  const v = r.cells[col.id];
  if (col.type === "number") return numericOf(v ?? null) ?? (r.text[col.id] || null);
  if (col.type === "money") {
    const n = numericOf(v ?? null);
    return n === null ? null : { v: n, num: true };
  }
  return r.text[col.id] || null;
}

export function exportXlsx(t: Pick<SharedTable, "name">, columns: SharedColumn[], rows: ClientRow[], totals: Record<string, "sum" | "count" | "avg"> = {}): Buffer {
  const head: XCell[] = columns.map((c) => ({ v: c.name, bold: true, border: true, fill: "E8F0FB" }));
  const body: XCell[][] = rows.map((r) => columns.map((c) => cellOf(c, r)));
  const out: XCell[][] = [head, ...body];
  if (Object.keys(totals).length) out.push(columns.map((c) => (totals[c.id] ? { v: totalOf(c, rows, totals[c.id]), bold: true } : null)));
  const widths = columns.map((c) => Math.max(6, Math.min(50, Math.round((c.width ?? 140) / 9))));
  const name = t.name.replace(/[\\/?*[\]:]/g, "_").slice(0, 31) || "表";
  return writeXlsx([{ name, rows: out, widths, page: { paper: 9, orientation: columns.length > 6 ? "landscape" : "portrait", fitToWidth: true } }]);
}

export function exportCsv(columns: SharedColumn[], rows: ClientRow[]): string {
  return toCsv([columns.map((c) => c.name), ...rows.map((r) => columns.map((c) => (c.type === "number" || c.type === "money" ? (numericOf(r.cells[c.id] ?? null) ?? "") : r.text[c.id] ?? "")))]);
}

/** 書き出しのファイル名 (表の名前_日付) */
export function exportFileName(t: Pick<SharedTable, "name">, ext: "xlsx" | "csv", today: string): string {
  return `${t.name.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 60)}_${today.replaceAll("-", "")}.${ext}`;
}
