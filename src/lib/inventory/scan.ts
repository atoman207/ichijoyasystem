import type { StocktakeRead, StocktakeReadRow } from "@/lib/ai/stocktake";
import { codeNumber, findLineByCode, isStocktakeCategory, nameKey, nameSimilarity, parsePrice, parseQty, qtyText, round2, STOCKTAKE_CATEGORIES, type ScanReadRow, type Stocktake } from "./model";

/**
 * 撮影・スキャンした棚卸表の読み取りの整え (AI の答え → 確認の画面の行)。
 * 行番号の照合・商品名の食い違い・数量の読めない行・同じ行番号の 2 回目・前回と桁の違う数量・ほかの店舗や別の棚卸日の用紙は
 * 「要確認」にする (自動では反映しない)。行に引かれた二重線は 数量 0 (在庫なし)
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

/**
 * 用紙の見出し (印刷した店舗・棚卸日) が、開いている棚卸と違うときの注意。
 * 行番号の頭の文字だけでは気づけない (以前の棚卸日の用紙・番号だけ読めた用紙) ため、違えばページのすべての行を要確認にする
 */
export function headerProblem(header: { store?: string | null; date?: string | null } | undefined, mine: { store: string; date: string; otherStores: string[] }): string | undefined {
  const d = /(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})/.exec((header?.date ?? "").normalize("NFKC"));
  const ymd = d ? `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}` : undefined;
  if (ymd && ymd !== mine.date) return `用紙の棚卸日 ${ymd.replaceAll("-", "/")} が、この棚卸 (${mine.date.replaceAll("-", "/")}) と違います`;
  const key = (t: string) => nameKey(t).replace(/店$/, "");
  const s = key(header?.store ?? "");
  if (s && !s.includes(key(mine.store)) && mine.otherStores.some((o) => key(o) && s.includes(key(o)))) return `用紙の店舗「${header!.store!.trim()}」が、この棚卸の店舗 (${mine.store}) と違います`;
  return undefined;
}

/** 前回と桁の違う数量 (読み違い・小数点の見落としが多い。10 倍以上・10 分の 1 以下) */
export function farFromPrev(qty: number, prev: number | undefined): boolean {
  if (!prev || prev <= 0 || qty <= 0) return false;
  return (qty >= prev * 10 && qty - prev >= 10) || (qty * 10 <= prev && prev - qty >= 20);
}

export function normalizeScanRows(st: Pick<Stocktake, "lines">, prefix: string, rows: StocktakeReadRow[], pageIssue?: string): ScanReadRow[] {
  const out: ScanReadRow[] = [];
  const seen = new Map<number, ScanReadRow>();
  rows.forEach((r, i) => {
    const issues: string[] = [];
    if (r.issue?.trim()) issues.push(r.issue.trim());
    let sure = r.sure !== false;
    if (pageIssue) {
      issues.push(pageIssue);
      sure = false;
    }
    // 書かれた文字 (qtyText) が読めればそれを使う (AI の qty は「3と1/2」を 3 と答えることがある)。違えば要確認
    const qtyFromText = r.qtyText ? parseQty(r.qtyText) : undefined;
    const qtyFromAi = typeof r.qty === "number" && Number.isFinite(r.qty) && r.qty >= 0 ? round2(r.qty) : undefined;
    const struck = r.struck === true;
    // 行に二重線 = 在庫なし (0)。数量も書かれていればどちらか分からないので要確認
    const written = qtyFromText ?? qtyFromAi;
    const qty = written ?? (struck ? 0 : undefined);
    if (struck && written !== undefined && written > 0) {
      issues.push(`二重線が引かれていますが、数量 ${written} も書かれています`);
      sure = false;
    }
    const priceText = r.priceText?.trim() || undefined;
    const price = priceText ? parsePrice(priceText) : undefined;
    if (priceText && price === undefined) {
      issues.push(`書かれた単価「${priceText}」を金額として読めません`);
      sure = false;
    }
    if (qtyFromText !== undefined && qtyFromAi !== undefined && qtyFromText !== qtyFromAi) {
      issues.push(`書かれた数量「${r.qtyText!.trim()}」を ${qtyFromText} と読みました (AI の読み取りは ${qtyFromAi})`);
      sure = false;
    } else if (qtyFromText === undefined && qtyFromAi !== undefined && r.qtyText?.trim() && !/^[\d.,\s]+$/.test(r.qtyText.normalize("NFKC"))) {
      issues.push(`書かれた数量「${r.qtyText.trim()}」を確かめてください`);
      sure = false;
    }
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
      if (qty !== undefined && farFromPrev(qty, line.prevQty)) {
        issues.push(`前回の数量 ${qtyText(line.prevQty)} と大きく違います`);
        sure = false;
      }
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
      if (r.supplier?.trim()) row.supplier = r.supplier.trim().slice(0, 40);
    }
    if (qty !== undefined) row.qty = qty;
    if (struck) row.struck = true;
    if (price !== undefined) row.price = price;
    if (r.qtyText?.trim() && (qty === undefined || String(qty) !== r.qtyText.normalize("NFKC").trim())) row.qtyText = r.qtyText.trim();
    if (qty === undefined && !note && price === undefined) {
      issues.push("数量が読めません");
      sure = false;
    } else if (qty === undefined) {
      issues.push(price !== undefined ? "数量がありません (単価だけ)" : "数量がありません (備考だけ)");
      sure = false;
    }
    if (note) row.note = note;
    row.sure = sure;
    if (issues.length) row.issue = issues.join("・");
    out.push(row);
  });
  return out;
}
