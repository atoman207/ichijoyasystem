/**
 * 取込のファイル (.xlsx か、タブごとの CSV) → タブの表。サーバー専用 (storage.ts を使う)
 */
import { decodeCsv, parseCsv } from "@/lib/csv";
import { readXlsx, type XlsxSheet } from "@/lib/xlsx";
import { readObject } from "@/lib/storage";
import type { PlanImportFile } from "./model";
import { sheetFromGrid } from "./workbook";

/** 取り込むタブ (ほかのタブは読まない = 大きなファイルでも速く読む) */
export const wantedSheet = (name: string) => /町別反応率|個人件数売上|年度チラシ計画/.test(name.normalize("NFKC")) && !/合志店町別反応率/.test(name.normalize("NFKC"));

/** CSV のファイル名 → タブの名前 (「年間チラシ計画 - 町別反応率.csv」→「町別反応率」) */
export function csvSheetName(fileName: string): string {
  const base = fileName.replace(/\.(csv|tsv|txt)$/i, "").trim();
  const parts = base.split(/\s+-\s+/);
  return parts[parts.length - 1].trim() || base;
}

export function sheetsFromFile(name: string, bytes: Buffer): XlsxSheet[] {
  if (/\.xlsx$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return readXlsx(bytes, { sheet: wantedSheet });
  const tab = csvSheetName(name);
  if (!wantedSheet(tab)) return [];
  const { text } = decodeCsv(new Uint8Array(bytes));
  return [sheetFromGrid(tab, parseCsv(text, { keepEmpty: true }))];
}

export async function readImportFiles(files: PlanImportFile[]): Promise<{ sheets: XlsxSheet[]; errors: string[] }> {
  const sheets: XlsxSheet[] = [];
  const errors: string[] = [];
  for (const f of files) {
    const bytes = await readObject(f.key);
    if (!bytes) {
      errors.push(`「${f.name}」が見つかりません。もう一度読み込んでください。`);
      continue;
    }
    try {
      sheets.push(...sheetsFromFile(f.name, bytes));
    } catch (e) {
      errors.push(`「${f.name}」を読めません (${(e as Error).message})。`);
    }
  }
  return { sheets, errors };
}
