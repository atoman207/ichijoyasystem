/**
 * 業者の区域表・反応率エリアの貼り付け (Excel・スプレッドシートからコピーした行 / CSV)
 * このファイルは画面・サーバー・テストで共通に使う
 */
import { cellNumber } from "./workbook";
import { splitAreaLabel, townKey, vendorAreaTowns } from "./towns";

/** 貼り付けた文字 → 行 × 列 (タブ区切り。タブがなければカンマ) */
export function pasteGrid(text: string): string[][] {
  const lines = (text ?? "").replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim());
  const tab = lines.some((l) => l.includes("\t"));
  return lines.map((l) => (tab ? l.split("\t") : l.split(",")).map((x) => x.trim()));
}

export interface VendorAreaRow {
  name: string;
  code?: string;
  households?: number;
  towns: string[];
}

const HEAD_NAME = /(エリア|区域|地区|町名|町丁|地域|名称|住所)/;
const HEAD_HH = /(世帯|部数|配布数|合計|計)/;
const HEAD_CODE = /(番号|コード|No|NO|№)/;
const HEAD_TOWNS = /(含む町|町名一覧|対象の町)/;

/**
 * 区域表の行 → 発注エリア。見出しの行があれば見出しの言葉で列を決める。
 * 見出しがなければ: 最初の文字の列 = エリア名、その前の数字 = 番号、後ろの最後の数字 = 世帯数
 */
export function vendorAreaRows(grid: string[][]): { rows: VendorAreaRow[]; errors: string[] } {
  const errors: string[] = [];
  const rows: VendorAreaRow[] = [];
  let start = 0;
  let cols: { name: number; code?: number; hh?: number; towns?: number } | undefined;
  const headIdx = grid.findIndex((r, i) => i < 5 && r.some((c) => HEAD_NAME.test(c)) && r.every((c) => cellNumber(c) === undefined || c === ""));
  if (headIdx >= 0) {
    const h = grid[headIdx];
    const find = (re: RegExp, skip: number[] = []) => {
      const i = h.findIndex((c, j) => !skip.includes(j) && re.test(c));
      return i >= 0 ? i : undefined;
    };
    const name = find(HEAD_NAME)!;
    const towns = find(HEAD_TOWNS, [name]);
    const code = find(HEAD_CODE, [name]);
    let hh: number | undefined;
    for (let j = h.length - 1; j >= 0; j--) if (j !== name && HEAD_HH.test(h[j])) {
      hh = j;
      break;
    }
    cols = { name, code, hh, towns };
    start = headIdx + 1;
  }
  for (let i = start; i < grid.length; i++) {
    const r = grid[i];
    let name = "";
    let code: string | undefined;
    let hh: number | undefined;
    let towns: string[] = [];
    if (cols) {
      name = (r[cols.name] ?? "").trim();
      code = cols.code !== undefined ? (r[cols.code] ?? "").trim() || undefined : undefined;
      hh = cols.hh !== undefined ? cellNumber(r[cols.hh]) : undefined;
      if (cols.towns !== undefined) towns = (r[cols.towns] ?? "").split(/[・、,，\s]+/).map((t) => townKey(t)).filter(Boolean);
    } else {
      const ni = r.findIndex((c) => c && cellNumber(c) === undefined);
      if (ni < 0) continue;
      name = r[ni].trim();
      const before = r.slice(0, ni).filter((c) => cellNumber(c) !== undefined);
      if (before.length) code = before[before.length - 1];
      const after = r.slice(ni + 1).map((c) => cellNumber(c)).filter((x): x is number => x !== undefined);
      if (after.length) hh = after[after.length - 1];
    }
    if (!name || /^(合計|小計|計)$/.test(name)) continue;
    if (!towns.length) towns = vendorAreaTowns(name);
    if (!towns.length) errors.push(`「${name}」から町名が読めません (登録したあとで町名を入れてください)`);
    rows.push({ name: name.slice(0, 80), code, households: hh !== undefined ? Math.round(hh) : undefined, towns });
  }
  return { rows, errors };
}

export interface ResponseAreaRow {
  name: string;
  towns: string[];
  exclude: string[];
  review: string[];
}

/** 1 行 1 エリア。「名前<タブ>町名 町名…」なら 2 列目からが町名、1 列だけなら名前の書き方から町名を読む */
export function responseAreaRows(text: string): ResponseAreaRow[] {
  const out: ResponseAreaRow[] = [];
  for (const r of pasteGrid(text)) {
    const name = (r[0] ?? "").trim();
    if (!name) continue;
    const rest = r.slice(1).join(" ").trim();
    const split = splitAreaLabel(rest || name);
    out.push({ name: name.slice(0, 200), towns: split.towns, exclude: split.exclude, review: split.review });
  }
  return out;
}

/** 町名の欄 (改行・「、」・空白区切り) */
export function townListField(text: string): string[] {
  return [...new Set((text ?? "").normalize("NFKC").split(/[\n、,，\s]+/).map((t) => t.trim()).filter(Boolean))];
}
