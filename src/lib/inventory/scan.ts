import type { StocktakeRead, StocktakeReadRow } from "@/lib/ai/stocktake";
import { codeNumber, findLineByCode, isStocktakeCategory, nameKey, nameSimilarity, parseQty, round2, STOCKTAKE_CATEGORIES, type ScanReadRow, type Stocktake } from "./model";

/**
 * 撮影・スキャンした棚卸表の読み取りの整え (AI の答え → 確認の画面の行)。
 * 行番号の照合・商品名の食い違い・数量の読めない行・同じ行番号の 2 回目は「要確認」にする (自動では反映しない)
 */

/** 保存先 (storage の inventory/<棚卸日>/<店舗>/<スキャン>/) */
export const scanDir = (date: string, storeId: string, scanId: string) => `inventory/${date}/${storeId.replace(/[^A-Za-z0-9_-]/g, "_")}/${scanId}`;
export const SCAN_UPLOAD_MAX = Math.floor(9.5 * 1024 * 1024);
export const SCAN_MAX_PAGES = 30;
export const SCAN_ID_RE = /^sc[0-9a-f]{12}$/;

/** テストで AI の代わりに使う読み取り (本番では使わない) */
export const scanReaderHooks: { reader?: (p: { mediaType: string; base64: string; codes: { code: string; name: string }[] }) => Promise<StocktakeRead> } = {};

const categoryOf = (v: string | null | undefined): string | undefined => {
  if (!v) return undefined;
  const t = v.normalize("NFKC").replace(/[\s()（）]/g, "").replace(/\(続き\)|続き$/, "");
  if (isStocktakeCategory(t)) return t;
  return STOCKTAKE_CATEGORIES.find((c) => t.includes(c));
};

export function normalizeScanRows(st: Pick<Stocktake, "lines">, prefix: string, rows: StocktakeReadRow[]): ScanReadRow[] {
  const out: ScanReadRow[] = [];
  const seen = new Map<number, ScanReadRow>();
  rows.forEach((r, i) => {
    const issues: string[] = [];
    if (r.issue?.trim()) issues.push(r.issue.trim());
    let sure = r.sure !== false;
    const qtyFromText = r.qtyText ? parseQty(r.qtyText) : undefined;
    const qty = typeof r.qty === "number" && Number.isFinite(r.qty) && r.qty >= 0 ? round2(r.qty) : qtyFromText;
    const note = r.note?.trim() || undefined;
    const name = r.name?.trim() || undefined;
    const rawCode = r.code?.trim() || undefined;
    const n = codeNumber(rawCode, prefix);
    const line = rawCode ? findLineByCode(st, rawCode, prefix) : undefined;
    const isNew = !line && (r.isNew || !rawCode);
    const row: ScanReadRow = { id: `r${i + 1}`, isNew, sure: true };
    if (line) {
      row.code = line.code;
      row.name = line.name;
      if (name && nameSimilarity(name, line.name) < 0.4 && !nameKey(line.name).includes(nameKey(name)) && !nameKey(name).includes(nameKey(line.name))) {
        issues.push(`読み取った商品名「${name}」が表の「${line.name}」と違います`);
        sure = false;
      }
      const dup = n !== undefined ? seen.get(n) : undefined;
      if (dup) {
        issues.push(`同じ行番号 ${line.code} を 2 回読み取りました`);
        dup.sure = false;
        dup.issue = [dup.issue, `同じ行番号 ${line.code} を 2 回読み取りました`].filter(Boolean).join("・");
        sure = false;
      }
      if (n !== undefined) seen.set(n, row);
    } else if (rawCode && !r.isNew) {
      row.code = rawCode;
      row.name = name;
      issues.push(`行番号 ${rawCode} の行が表にありません`);
      sure = false;
    } else {
      row.name = name;
      const cat = categoryOf(r.category);
      if (cat) row.category = cat;
      if (!name) {
        issues.push("商品名が読めません");
        sure = false;
      }
      if (!cat) {
        issues.push("分類を選んでください");
        sure = false;
      }
      if (r.unit?.trim()) row.unit = r.unit.trim().slice(0, 10);
    }
    if (qty !== undefined) row.qty = qty;
    if (r.qtyText?.trim() && (qty === undefined || String(qty) !== r.qtyText.normalize("NFKC").trim())) row.qtyText = r.qtyText.trim();
    if (qty === undefined && !note) {
      issues.push("数量が読めません");
      sure = false;
    } else if (qty === undefined) {
      issues.push("数量がありません (備考だけ)");
      sure = false;
    }
    if (note) row.note = note;
    row.sure = sure;
    if (issues.length) row.issue = issues.join("・");
    out.push(row);
  });
  return out;
}
