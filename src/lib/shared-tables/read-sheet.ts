import { decodeCsv, parseCsv } from "@/lib/csv";
import { readXlsxDetailed, type XlsxDateFormat } from "@/lib/xlsx";
import { serialToDate } from "./columns";
import { colIndex, parseRange, type SourceGrid } from "./import";

/**
 * 取込のファイル (.xlsx・CSV・TSV) → シートごとの SourceGrid (行番号どおり・日付の書式のセルは日付の文字)
 * Google スプレッドシートは src/lib/data-io.ts の fetchSheetCsv で CSV にしてから gridFromCsvText
 */

export class SheetReadError extends Error {}

/** 1 回の取込のファイルの大きさ */
export const MAX_IMPORT_BYTES = 9.5 * 1024 * 1024;

const pad = (n: number) => String(n).padStart(2, "0");

/** 日付の書式の数値のセル → 文字 (年月日 = 2026-05-25・月日 = 5/25・年月 = 2026年5月・時刻 = 9:30) */
function dateText(v: string, fmt: XlsxDateFormat): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (fmt === "time") {
    const mins = Math.round((n - Math.floor(n)) * 24 * 60);
    return `${Math.floor(mins / 60)}:${pad(mins % 60)}`;
  }
  const d = serialToDate(n);
  if (!d) return v;
  const [y, m, day] = d.split("-").map(Number);
  if (fmt === "md") return `${m}/${day}`;
  if (fmt === "ym") return `${y}年${m}月`;
  return d;
}

/** 数のセルの文字 ("2833.0" → "2833"・浮動小数点の端数をそろえる) */
function numberText(v: string): string {
  if (/^-?\d+\.0+$/.test(v)) return v.replace(/\.0+$/, "");
  if (/^-?\d+\.\d{8,}$/.test(v)) return String(Math.round(Number(v) * 1e6) / 1e6);
  return v;
}

export function gridsFromXlsx(buf: Buffer): SourceGrid[] {
  let sheets;
  try {
    sheets = readXlsxDetailed(buf);
  } catch {
    throw new SheetReadError("Excel のファイルを読めません。Excel で .xlsx の形で保存し直してください。");
  }
  return sheets.map((s) => {
    const maxRow = Math.max(0, ...s.rows.keys());
    let width = 0;
    for (const row of s.rows.values()) for (const c of row.keys()) width = Math.max(width, colIndex(c) + 1);
    const rows: string[][] = [];
    const isoDates: Record<string, string> = {};
    for (let r = 1; r <= maxRow; r++) {
      const line: string[] = Array.from({ length: width }, () => "");
      for (const [c, v] of s.rows.get(r) ?? []) {
        const fmt = s.dateCells.get(`${c}${r}`);
        const ci = colIndex(c);
        line[ci] = fmt ? dateText(v, fmt) : numberText(String(v));
        if (fmt === "md" || fmt === "ym") {
          const iso = serialToDate(Number(v));
          if (iso) isoDates[`${r},${ci}`] = iso;
        }
      }
      rows.push(line);
    }
    const merges = s.merges.map(parseRange).filter((m): m is NonNullable<typeof m> => !!m);
    return { sheet: s.name, rows, width, merges, isoDates };
  });
}

export function gridFromCsvText(text: string, sheet: string): SourceGrid {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const tsv = firstLine.includes("\t") && !firstLine.includes(",");
  const rows = tsv ? text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((l) => l.split("\t")) : parseCsv(text, { keepEmpty: true });
  const width = Math.max(0, ...rows.map((r) => r.length));
  return { sheet, rows: rows.map((r) => r.map((x) => x ?? "")), width, merges: [] };
}

/** ファイル → シート (拡張子と中身で見分ける) */
export function gridsFromFile(fileName: string, buf: Buffer): SourceGrid[] {
  if (!buf.length) throw new SheetReadError("ファイルが空です。");
  if (buf.length > MAX_IMPORT_BYTES) throw new SheetReadError("ファイルが大きすぎます (9.5 MB まで)。");
  const lower = fileName.toLowerCase();
  const zip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (lower.endsWith(".xls") && !zip) throw new SheetReadError("Excel 97-2003 の形式 (.xls) は読めません。Excel で開いて .xlsx の形で保存し直してください。");
  if (zip || lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) return gridsFromXlsx(buf);
  if (/\.(csv|tsv|txt)$/.test(lower) || !zip) {
    const { text } = decodeCsv(new Uint8Array(buf));
    return [gridFromCsvText(text, fileName.replace(/\.[^.]+$/, ""))];
  }
  throw new SheetReadError("読めない形式のファイルです (.xlsx・.csv・.tsv)。");
}
