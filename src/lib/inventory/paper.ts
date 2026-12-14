import type { XlsxSheet } from "@/lib/xlsx";
import { isStocktakeCategory, parsePrice, type StocktakeCategory } from "./model";

/**
 * 紙の棚卸表と同じ形の Excel (令和8年6月期の正本など) を読む
 * ------------------------------------------------------------
 * シートは 表紙 + 店舗 × 分類ごとの明細。「棚卸入力」の 1 枚の表ではない。
 * 見出しは「項目品名」「数量」「単価」「価格」。日付は「令和8年6月30日現在」。
 * 店舗はシート名か表題の【合志店】、分類はシート名か 3 行目の分類の欄。
 */

export interface PaperImportRow {
  row: number;
  sheet: string;
  storeText: string;
  categoryText: string;
  category: StocktakeCategory;
  raw: string;
  qtyRaw: string;
  priceRaw: string;
  amountRaw: string;
  note: string;
}

export interface PaperCoverLine {
  category?: StocktakeCategory;
  storeText?: string;
  label: string;
  value: number;
}

const compact = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "");
const SKIP_SHEET = /^(日付設定|表紙|白紙)$/;

function sortedRows(s: XlsxSheet) {
  return [...s.rows].sort((a, b) => a[0] - b[0]);
}

function cell(c: Map<string, string> | undefined, col: string) {
  return (c?.get(col) ?? "").trim();
}

function headerRow(s: XlsxSheet): { row: number; name: string; qty: string; price: string; amount: string; value: string; note: string } | undefined {
  for (const [r, cells] of sortedRows(s).slice(0, 8)) {
    const labels = new Map<string, string>();
    for (const [col, v] of cells) labels.set(compact(v), col);
    const name = labels.get("項目品名") ?? labels.get("品名");
    const qty = labels.get("数量");
    const price = labels.get("単価");
    const amount = labels.get("価格") ?? labels.get("金額");
    if (name && qty && price && amount) {
      return { row: r, name, qty, price, amount, value: labels.get("現在評価") ?? "", note: labels.get("備考") ?? "" };
    }
  }
  return undefined;
}

/** 紙の棚卸表か (表紙があり、明細のシートに「項目品名」の見出しがある) */
export function isPaperStocktakeWorkbook(sheets: XlsxSheet[]): boolean {
  const names = sheets.map((s) => compact(s.name));
  if (names.some((n) => n === "棚卸入力")) return false;
  if (!names.some((n) => n === "表紙")) return false;
  return sheets.some((s) => !SKIP_SHEET.test(compact(s.name)) && headerRow(s));
}

function storeFromText(t: string): string | undefined {
  const c = compact(t);
  const m = /【([^】]+)】/.exec(c);
  const raw = (m?.[1] ?? c).replace(/店$/, "");
  if (/本部/.test(raw)) return "本部";
  if (/合志/.test(raw)) return "合志";
  if (/中央/.test(raw)) return "中央";
  if (/玉名/.test(raw)) return "玉名";
  if (/^西/.test(raw)) return "西";
  return undefined;
}

function storeOfSheet(s: XlsxSheet): string | undefined {
  const fromName = storeFromText(s.name);
  if (fromName) return fromName;
  for (const [, cells] of sortedRows(s).slice(0, 4)) {
    for (const v of cells.values()) {
      const st = storeFromText(v);
      if (st) return st;
    }
  }
  const n = compact(s.name);
  if (/畳小物|畳材料/.test(n)) return "本部";
  return undefined;
}

function categoryOfSheet(s: XlsxSheet): StocktakeCategory {
  const n = compact(s.name);
  if (/仕掛/.test(n)) return "仕掛品";
  if (/広告/.test(n)) return "広告";
  if (/カーテン/.test(n)) return "カーテン材料";
  if (/リフォーム外注|ﾘﾌｫｰﾑ外注/.test(n)) return "リフォーム外注";
  if (/リフォーム/.test(n)) return "リフォーム材料";
  if (/畳小物/.test(n)) return "畳小物";
  if (/畳材料/.test(n)) return "畳材料";
  for (const [, cells] of sortedRows(s).slice(0, 4)) {
    for (const v of cells.values()) {
      const t = compact(v);
      if (/仕掛/.test(t)) return "仕掛品";
      if (/広告/.test(t)) return "広告";
      if (/カーテン/.test(t)) return "カーテン材料";
      if (/リフォーム外注|ﾘﾌｫｰﾑ外注/.test(t)) return "リフォーム外注";
      if (/リフォーム/.test(t)) return "リフォーム材料";
      if (/畳小物/.test(t)) return "畳小物";
      if (/畳材料/.test(t)) return "畳材料";
      if (/襖材料|材料$/.test(t) && !/畳|リフォーム|カーテン/.test(t)) return "襖材料";
    }
  }
  return "襖材料";
}

/** 令和・R の日付 (「令和8年6月30日現在」) とこれまでの日付の形 */
export function paperDate(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.normalize("NFKC").replace(/[\s　]/g, "");
  const r = /(?:令和|R)(\d{1,2})年(\d{1,2})月(\d{1,2})日/.exec(t);
  if (r) {
    const y = 2018 + Number(r[1]);
    const iso = `${y}-${r[2].padStart(2, "0")}-${r[3].padStart(2, "0")}`;
    return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? undefined : iso;
  }
  return undefined;
}

function dateFromSheets(sheets: XlsxSheet[]): string | undefined {
  for (const s of sheets) {
    for (const [, cells] of sortedRows(s).slice(0, 5)) {
      for (const v of cells.values()) {
        const d = paperDate(v);
        if (d) return d;
      }
    }
  }
  return undefined;
}

function categoryFromCoverLabel(label: string): { category?: StocktakeCategory; storeText?: string; total?: boolean } {
  const t = compact(label);
  if (/小計|総合計/.test(t)) return { total: true };
  if (/全店合計/.test(t)) return {};
  const cats: [RegExp, StocktakeCategory][] = [
    [/畳小物/, "畳小物"],
    [/畳材料/, "畳材料"],
    [/襖材料/, "襖材料"],
    [/リフォーム材料/, "リフォーム材料"],
    [/カーテン材料/, "カーテン材料"],
    [/リフォーム外注/, "リフォーム外注"],
    [/^広告|広告/, "広告"],
    [/仕掛品/, "仕掛品"],
  ];
  const category = cats.find(([re]) => re.test(t))?.[1];
  if (!category) return {};
  const storeText = /本部/.test(t) ? "本部" : /合志/.test(t) ? "合志" : /中央/.test(t) ? "中央" : /玉名/.test(t) ? "玉名" : /西/.test(t) ? "西" : undefined;
  return { category, storeText };
}

/** 表紙の分類 × 店舗 の金額と小計 */
export function paperCover(sheets: XlsxSheet[]): PaperCoverLine[] {
  const s = sheets.find((x) => compact(x.name) === "表紙");
  if (!s) return [];
  const head = headerRow(s);
  const amountCol = head?.amount ?? "D";
  const nameCol = head?.name ?? "A";
  const out: PaperCoverLine[] = [];
  for (const [r, cells] of sortedRows(s)) {
    if (head && r <= head.row) continue;
    const label = cell(cells, nameCol);
    if (!label) continue;
    const value = parsePrice(cell(cells, amountCol));
    if (value === undefined) continue;
    const info = categoryFromCoverLabel(label);
    if (info.total) {
      out.push({ label: "総合計", value });
      continue;
    }
    if (!info.category) continue;
    const store = info.storeText;
    out.push({
      category: info.category,
      storeText: store,
      label: store ? `${info.category} × ${store}` : info.category,
      value,
    });
  }
  return out;
}

/** 明細の行 (空の行・金額 0 だけの行は除く) */
export function paperRows(sheets: XlsxSheet[]): { date?: string; rows: PaperImportRow[]; skipped: string[] } {
  const rows: PaperImportRow[] = [];
  const skipped: string[] = [];
  let seq = 0;
  for (const s of sheets) {
    const name = compact(s.name);
    if (SKIP_SHEET.test(name)) continue;
    const head = headerRow(s);
    if (!head) {
      skipped.push(s.name.trim());
      continue;
    }
    const storeText = storeOfSheet(s) ?? "";
    const category = categoryOfSheet(s);
    const categoryText = category;
    for (const [r, cells] of sortedRows(s)) {
      if (r <= head.row) continue;
      const raw = cell(cells, head.name);
      if (!raw) continue;
      if (/^(小計|合計|総合計|品目合計)$/.test(compact(raw))) continue;
      seq += 1;
      const evalRaw = head.value ? cell(cells, head.value) : "";
      const priceRaw = cell(cells, head.amount);
      rows.push({
        row: seq,
        sheet: s.name.trim(),
        storeText,
        categoryText,
        category: isStocktakeCategory(category) ? category : "その他",
        raw,
        qtyRaw: cell(cells, head.qty),
        priceRaw: cell(cells, head.price),
        amountRaw: evalRaw || priceRaw,
        note: head.note ? cell(cells, head.note) : "",
      });
    }
  }
  return { date: dateFromSheets(sheets), rows, skipped };
}
