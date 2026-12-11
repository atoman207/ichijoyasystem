import type { SharedColumn, SharedColumnType, SharedValue } from "@/lib/db/types-shared";
import { MAX_CHOICES, MAX_COLUMNS, MAX_ROWS, choiceKey, half, isColumnType, isDitto, matchStore, matchUser, parseCheckText, parseDateText, parseInput, parseNumberText, splitMulti, type PersonOption, type StoreOption } from "./columns";

/**
 * 共有の表の取込の計画 (Excel・CSV・Google スプレッドシート → 表の列と行)
 * ------------------------------------------------------------
 * 何も書かない純粋な関数 (import は型と columns.ts だけ)。読み込み (ファイル → SourceGrid) は read-sheet.ts、書き込みは ops.ts の applyImport。
 * - 見出しの行を探す (はじめの 30 行で、見出しらしい言葉の多い最初の行)。2 段の見出し (結合したグループの見出し + その下の見出し) は「グループ 見出し」の列名
 * - 見出しを結合した列 (下に見出しのない「車検満了日」= 年号・年・月日のセル) は 1 つの列にまとめる (値は空白でつなぐ)
 * - 縦に結合したセルは下の行にも同じ値、横に結合したデータのセルは最初の列だけ
 * - 空の行・※ で始まる注記の行・合計の行は取り込まない。見出しの繰り返し (同じ見出しの別の表) から先は取り込まない
 * - 〃・同上 = 上の行と同じ値。左の列で空欄の多い列 (店名など) は「空欄は上の行と同じ」を初めから選ぶ
 * - 列の種類を値から推定 (日付・金額・数値・URL・チェック・店舗・社員・選択肢・長い文・文字)。日付は和暦・年なし (12/10)・Excel の日数も読む
 * - 読めない値は空欄にして理由を残す (取り込める行の数と、読めなかった値の一覧を確認の画面に出す)
 */

/** 読み込んだ 1 つのシート (行は表計算の行番号 1〜。空の行も含む) */
export interface SourceGrid {
  sheet: string;
  /** rows[i] = 行番号 i + 1 のセル (列 0 = A) */
  rows: string[][];
  width: number;
  /** 結合したセル (行番号 1〜・列 0〜) */
  merges: { r1: number; c1: number; r2: number; c2: number }[];
  /** 月日・年月の書式で年を隠した日付のセルの本当の日付 ("行,列" → YYYY-MM-DD)。日付の列に取り込むときに使う */
  isoDates?: Record<string, string>;
}

export interface ImportColumnSetting {
  name?: string;
  type?: SharedColumnType;
  skip?: boolean;
  fillDown?: boolean;
  /** 既存の表に取り込むとき: 入れる列の ID ("new" = 列を足す) */
  target?: string;
}

export interface ImportSettings {
  /** 見出しの行 (表計算の行番号。0 = 見出しなし) */
  headerRow?: number;
  /** 見出しの段の数 */
  headerRows?: 1 | 2;
  /** 年のない日付 (12/10) の年 */
  baseYear: number;
  /** 見出しの繰り返し (別の表) で止める (既定 true) */
  stopAtRepeat?: boolean;
  /** 取り込む最後の行 (表計算の行番号。表の下の合計・別の表を除く。空 = 最後まで) */
  lastRow?: number;
  /** 列ごとの指定 (キー = ImportColumnPlan.key) */
  columns?: Record<string, ImportColumnSetting>;
}

export interface ImportContext {
  users: PersonOption[];
  stores: StoreOption[];
  /** 既存の表に取り込むときの列 */
  target?: SharedColumn[];
}

export interface ImportColumnPlan {
  key: string;
  /** 元の列 (0 = A) */
  sources: number[];
  /** 元の列の文字 (A・F〜H) */
  letters: string;
  name: string;
  type: SharedColumnType;
  guessed: SharedColumnType;
  choices?: string[];
  fillDown: boolean;
  /** 空欄が多い左の列 (「空欄は上の行と同じ」を初めから選んだ列) */
  fillSuggested: boolean;
  skip: boolean;
  /** 既存の表の列 (ID)。"new" = 列を足す */
  target?: string;
  samples: string[];
  /** 値の入った行の数 */
  filled: number;
  /** 読めなかった値の数 */
  rejected: number;
  /** 補った値の数 (年・日を補った日付・円未満の四捨五入) */
  noted: number;
  /** 補ったことの説明 (最初の 1 つ) */
  note?: string;
}

export interface ImportRowPlan {
  /** 表計算の行番号 */
  row: number;
  /** 列の key → 値 */
  cells: Record<string, SharedValue>;
}

export interface ImportRejected {
  row: number;
  column: string;
  value: string;
  reason: string;
}

export interface ImportPlan {
  sheet: string;
  /** 見出しの行 (表計算の行番号。0 = 見出しなし) */
  headerRow: number;
  headerRows: 1 | 2;
  /** 見出しの候補 (画面で選び直す) */
  headerCandidates: number[];
  columns: ImportColumnPlan[];
  rows: ImportRowPlan[];
  /** 読めなかった値 (空欄にして取り込む) */
  rejected: ImportRejected[];
  /** 必ず入れる列が空の行など、取り込まない行 */
  rejectedRows: { row: number; reason: string }[];
  /** 取り込まない行 (空の行・※ の注記・合計・「止めない」ときの見出しの繰り返し) */
  skipped: { blank: number; notes: number; totals: number; headers: number };
  /** 止めた行 (見出しの繰り返し)・行数の上限 */
  stoppedAt?: { row: number; reason: string };
  notes: string[];
}

/* ---------------- 列の文字 ---------------- */

export function colLetter(c: number): string {
  let s = "";
  let n = c + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** "F2:H2" → 結合の範囲 */
export function parseRange(ref: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(ref.trim());
  if (!m) return null;
  const c1 = colIndex(m[1]);
  const r1 = Number(m[2]);
  const c2 = m[3] ? colIndex(m[3]) : c1;
  const r2 = m[4] ? Number(m[4]) : r1;
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

/* ---------------- セルの読み方 ---------------- */

class Sheet {
  private anchor = new Map<string, { r: number; c: number; r2: number; c2: number }>();
  constructor(readonly g: SourceGrid) {
    for (const m of g.merges) {
      for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) if (r !== m.r1 || c !== m.c1) this.anchor.set(`${r},${c}`, { r: m.r1, c: m.c1, r2: m.r2, c2: m.c2 });
    }
  }
  raw(r: number, c: number): string {
    return (this.g.rows[r - 1]?.[c] ?? "").trim();
  }
  /** 結合を考えたセルの値 (縦の結合は同じ値・横の結合の 2 列目からは空) */
  value(r: number, c: number): string {
    const a = this.anchor.get(`${r},${c}`);
    if (!a) return this.raw(r, c);
    if (a.c !== c) return "";
    return this.raw(a.r, a.c);
  }
  /** 年を隠した日付のセルの本当の日付 */
  iso(r: number, c: number): string | undefined {
    const a = this.anchor.get(`${r},${c}`);
    if (a && a.c !== c) return undefined;
    return this.g.isoDates?.[a ? `${a.r},${a.c}` : `${r},${c}`];
  }
  /** 見出しの横の結合 (その行の c から始まる範囲) */
  hspan(r: number, c: number): number {
    const m = this.g.merges.find((x) => x.r1 <= r && r <= x.r2 && x.c1 === c && x.c2 > x.c1);
    return m ? m.c2 : c;
  }
  /** 結合の続きのセル (見出しの行で、左のセルの結合に含まれる) */
  covered(r: number, c: number): boolean {
    const a = this.anchor.get(`${r},${c}`);
    return !!a && a.c !== c;
  }
  get height() {
    return this.g.rows.length;
  }
}

const LETTER = /[A-Za-zぁ-ゖァ-ヺ一-龥々〆ヵヶ]/;

/** 見出しらしい言葉 (数・日付・チェックの記号・年号の 1 文字でない、40 文字までの言葉) */
export function isLabelLike(v: string): boolean {
  const s = v.trim();
  if (!s || s.length > 40) return false;
  if (!LETTER.test(s)) return false;
  if (/^[A-Za-z]$/.test(half(s))) return false;
  if (isDitto(s)) return false;
  if (parseNumberText(s).ok) return false;
  if (parseDateText(s, { baseYear: 2000 }).ok) return false;
  const ch = parseCheckText(s);
  if (ch.ok && half(s).length <= 2) return false;
  return true;
}

const NOTE_RE = /^[※＊*]|^(注|備考|メモ)[:：]/;
const TOTAL_WORDS = new Set(["合計", "小計", "総計", "計", "総合計", "合計金額", "総額", "累計"]);

function rowCells(sh: Sheet, r: number, width: number): string[] {
  const out: string[] = [];
  for (let c = 0; c < width; c++) out.push(sh.value(r, c));
  return out;
}

const nonEmpty = (cells: string[]) => cells.filter((x) => x !== "").length;

/** 見出しの行の候補 (見出しらしい言葉の多い行。先頭がいちばん見出しらしい行) */
export function headerCandidates(g: SourceGrid): number[] {
  const sh = new Sheet(g);
  const rows: { r: number; labels: number; filled: number }[] = [];
  for (let r = 1; r <= sh.height && rows.length < 30; r++) {
    const cells = rowCells(sh, r, g.width);
    const filled = nonEmpty(cells);
    if (!filled) continue;
    rows.push({ r, labels: cells.filter(isLabelLike).length, filled });
  }
  if (!rows.length) return [];
  const width = Math.max(...rows.map((x) => x.filled));
  const good = rows.filter((x) => x.labels >= 2 && x.labels >= Math.ceil(width * 0.5) && x.labels / x.filled >= 0.6).map((x) => x.r);
  const rest = rows.filter((x) => x.labels >= 2 && !good.includes(x.r)).map((x) => x.r);
  const list = [...good, ...rest];
  return list.length ? list.slice(0, 8) : [rows[0].r];
}

/** 2 段の見出しか (見出しの行の横の結合の下に、見出しらしい言葉が 2 つ以上ある) */
function isTwoRowHeader(sh: Sheet, header: number, width: number): boolean {
  const next = header + 1;
  if (next > sh.height) return false;
  const cells = rowCells(sh, next, width);
  const filled = nonEmpty(cells);
  if (!filled) return false;
  if (cells.filter(isLabelLike).length / filled < 0.6) return false;
  for (let c = 0; c < width; c++) {
    const end = sh.hspan(header, c);
    if (end === c || !sh.raw(header, c)) continue;
    let subs = 0;
    for (let x = c; x <= end; x++) if (isLabelLike(sh.raw(next, x))) subs++;
    if (subs >= 2) return true;
  }
  return false;
}

/* ---------------- 種類の推定 ---------------- */

const MONEY_NAME = /金額|料金|代金|価格|単価|費用|費$|額$|円|請求|売上|支払|予算|保険料/;
const ID_NAME = /番号|No\.?$|№|ナンバー|コード|TEL|ＴＥＬ|電話|FAX|ＦＡＸ|携帯|車番|〒|郵便|品番|型番|ID$/i;

export interface GuessCtx {
  users: PersonOption[];
  stores: StoreOption[];
  baseYear: number;
}

/** 値から列の種類を推定する (選択肢の候補も) */
export function guessType(name: string, values: string[], ctx: GuessCtx): { type: SharedColumnType; choices?: string[] } {
  const vals = values.map((v) => v.trim()).filter(Boolean);
  if (!vals.length) return { type: "text" };
  const share = (f: (v: string) => boolean) => vals.filter(f).length / vals.length;
  const idLike = ID_NAME.test(name);
  // 値が 2 つまでの列は決めつけない (URL・長い文だけ)
  if (vals.length < 3) {
    if (vals.every((v) => /^(https?:\/\/|www\.)\S+$/i.test(half(v)))) return { type: "url" };
    return { type: vals.some((v) => v.includes("\n") || v.length > 60) ? "longtext" : "text" };
  }
  if (share((v) => /^(https?:\/\/|www\.)\S+$/i.test(half(v))) >= 0.9) return { type: "url" };
  if (share((v) => parseDateText(v, { baseYear: ctx.baseYear }).ok) >= 0.9) return { type: "date" };
  if (!idLike && share((v) => parseNumberText(v).ok) >= 0.9) {
    const money = MONEY_NAME.test(name) || vals.some((v) => /[¥￥円]/.test(v));
    return { type: money ? "money" : "number" };
  }
  if (vals.every((v) => parseCheckText(v).ok) && vals.some((v) => parseCheckText(v).ok && (parseCheckText(v) as { value: boolean }).value)) {
    const distinct = new Set(vals.map((v) => half(v)));
    if (distinct.size <= 3) return { type: "check" };
  }
  if (ctx.stores.length && vals.every((v) => matchStore(ctx.stores, v))) return { type: "store" };
  if (ctx.users.length && vals.every((v) => matchUser(ctx.users, v))) return { type: "user" };
  if (vals.some((v) => v.includes("\n") || v.length > 60)) return { type: "longtext" };
  if (!idLike) {
    const distinct: string[] = [];
    const keys = new Set<string>();
    for (const v of vals) {
      const k = choiceKey(v);
      if (!keys.has(k)) {
        keys.add(k);
        distinct.push(v);
      }
    }
    const dateish = distinct.some((v) => /\d{1,2}\s*[/月]\s*\d{1,2}/.test(v));
    if (vals.length >= 4 && distinct.length >= 2 && distinct.length <= 12 && distinct.length <= Math.max(2, vals.length / 2) && distinct.every((v) => v.length <= 20) && !dateish) return { type: "choice", choices: distinct };
  }
  return { type: "text" };
}

/** 選択肢の列の候補 (取り込む値から。複数の選択肢は区切りで分ける) */
function choicesOf(type: SharedColumnType, values: string[]): string[] {
  const out: string[] = [];
  const keys = new Set<string>();
  const list = type === "multi" ? values.flatMap(splitMulti) : values.map((v) => v.trim());
  for (const v of list) {
    if (!v) continue;
    const k = choiceKey(v);
    if (keys.has(k)) continue;
    keys.add(k);
    out.push(v.slice(0, 60));
    if (out.length >= MAX_CHOICES) break;
  }
  return out;
}

/* ---------------- 計画 ---------------- */

interface RawColumn {
  key: string;
  sources: number[];
  name: string;
}

function headerColumns(sh: Sheet, header: number, rows: 1 | 2, width: number, used: (c: number) => boolean): RawColumn[] {
  const out: RawColumn[] = [];
  if (header === 0) {
    for (let c = 0; c < width; c++) if (used(c)) out.push({ key: `c${c}`, sources: [c], name: `列 ${colLetter(c)}` });
    return out;
  }
  for (let c = 0; c < width; c++) {
    if (sh.covered(header, c)) continue;
    const end = sh.hspan(header, c);
    const label = sh.value(header, c).replace(/\s+/g, " ").trim();
    if (end > c) {
      const sub = rows === 2 ? Array.from({ length: end - c + 1 }, (_, i) => sh.raw(header + 1, c + i).replace(/\s+/g, " ").trim()) : [];
      if (rows === 2 && sub.some(Boolean)) {
        for (let x = c; x <= end; x++) {
          const s = sub[x - c];
          if (!s && !used(x)) continue;
          out.push({ key: `c${x}`, sources: [x], name: [label, s || colLetter(x)].filter(Boolean).join(" ") });
        }
      } else {
        const anyUsed = Array.from({ length: end - c + 1 }, (_, i) => c + i).some(used);
        if (label || anyUsed) out.push({ key: `c${c}_${end}`, sources: Array.from({ length: end - c + 1 }, (_, i) => c + i), name: label || `列 ${colLetter(c)}〜${colLetter(end)}` });
      }
      c = end;
      continue;
    }
    const sub = rows === 2 ? sh.raw(header + 1, c).replace(/\s+/g, " ").trim() : "";
    const name = [label, sub].filter(Boolean).join(" ");
    if (!name && !used(c)) continue;
    out.push({ key: `c${c}`, sources: [c], name: name || `列 ${colLetter(c)}` });
  }
  // 同じ名前の列は (2)・(3)
  const seen = new Map<string, number>();
  for (const col of out) {
    const k = choiceKey(col.name);
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    if (n > 1) col.name = `${col.name} (${n})`;
  }
  return out.slice(0, MAX_COLUMNS);
}

const lettersOf = (sources: number[]) => (sources.length > 1 ? `${colLetter(sources[0])}〜${colLetter(sources[sources.length - 1])}` : colLetter(sources[0]));

/** 列の値 (まとめた列は空白でつなぐ) */
const joinedValue = (cells: string[], sources: number[]) => sources.map((c) => cells[c] ?? "").filter(Boolean).join(" ").trim();

/** シートの取込の計画 */
export function planImport(g: SourceGrid, settings: ImportSettings, ctx: ImportContext): ImportPlan {
  const sh = new Sheet(g);
  const width = Math.min(g.width, 200);
  const candidates = headerCandidates(g);
  const headerRow = settings.headerRow ?? candidates[0] ?? 0;
  const headerRows: 1 | 2 = settings.headerRows ?? (headerRow > 0 && isTwoRowHeader(sh, headerRow, width) ? 2 : 1);
  const dataStart = headerRow > 0 ? headerRow + headerRows : 1;
  const notes: string[] = [];
  const skipped = { blank: 0, notes: 0, totals: 0, headers: 0 };

  // 列が使われているか (見出しのあとの値)
  const usedCols = new Set<number>();
  for (let r = dataStart; r <= sh.height; r++) for (let c = 0; c < width; c++) if (sh.value(r, c)) usedCols.add(c);
  const rawCols = headerColumns(sh, headerRow, headerRows, width, (c) => usedCols.has(c));
  const headerSet = new Set(rawCols.flatMap((c) => (headerRow > 0 ? c.sources.map((s) => choiceKey(sh.value(headerRow, s))) : [])).filter(Boolean));

  // 行を集める (空の行・注記・合計を除く、見出しの繰り返しで止める)
  const kept: { row: number; values: string[]; isos: (string | undefined)[] }[] = [];
  let stoppedAt: ImportPlan["stoppedAt"];
  const lastRow = settings.lastRow && settings.lastRow >= dataStart ? Math.min(settings.lastRow, sh.height) : sh.height;
  if (lastRow < sh.height && [...Array(sh.height - lastRow).keys()].some((i) => rowCells(sh, lastRow + 1 + i, width).some(Boolean))) {
    stoppedAt = { row: lastRow + 1, reason: `${lastRow} 行目までを取り込みます (${lastRow + 1} 行目から先は取り込みません)` };
  }
  for (let r = dataStart; r <= lastRow; r++) {
    const cells = rowCells(sh, r, width);
    const values = rawCols.map((c) => joinedValue(cells, c.sources));
    const filled = values.filter(Boolean);
    // 縦に結合したセル (区分など) の値しかない行は空の行 (結合した範囲の中の空いた行。元の行に書いた値がない)
    if (!filled.length || !rawCols.some((c) => c.sources.some((s) => sh.raw(r, s)))) {
      skipped.blank++;
      continue;
    }
    if (headerRow > 0 && headerSet.size >= 2) {
      const same = cells.filter((v) => v && headerSet.has(choiceKey(v))).length;
      if (same >= 2 && same >= nonEmpty(cells) * 0.6) {
        if (settings.stopAtRepeat !== false) {
          stoppedAt = { row: r, reason: `${r} 行目に見出しがもう一度あるため、ここから先 (別の表) は取り込みません` };
          break;
        }
        // 止めないときも、見出しの繰り返しの行そのものは取り込まない
        skipped.headers++;
        continue;
      }
    }
    if (NOTE_RE.test(filled[0]) && filled.length <= 3) {
      skipped.notes++;
      continue;
    }
    if (filled.some((v) => TOTAL_WORDS.has(half(v).replace(/[\s　]/g, ""))) && filled.every((v) => TOTAL_WORDS.has(half(v).replace(/[\s　]/g, "")) || parseNumberText(v).ok)) {
      skipped.totals++;
      continue;
    }
    if (kept.length >= MAX_ROWS) {
      stoppedAt = { row: r, reason: `1 つの表は ${MAX_ROWS.toLocaleString("ja-JP")} 行までのため、${r} 行目から先は取り込みません` };
      break;
    }
    kept.push({ row: r, values, isos: rawCols.map((c) => (c.sources.length === 1 ? sh.iso(r, c.sources[0]) : undefined)) });
  }

  // 左の列で空欄の多い列 (店名など) は「空欄は上の行と同じ」
  const firstFull = rawCols.findIndex((_, i) => kept.filter((k) => k.values[i]).length >= kept.length * 0.7);
  const fillSuggest = new Set<number>();
  if (kept.length >= 3 && firstFull > 0) {
    for (let i = 0; i < firstFull; i++) {
      const n = kept.filter((k) => k.values[i]).length;
      if (n > 0 && n < kept.length * 0.7 && kept[0].values[i]) fillSuggest.add(i);
    }
  }

  // 〃・同上と「空欄は上の行と同じ」を入れた値
  const columnsOut: ImportColumnPlan[] = [];
  const valuesBy: string[][] = rawCols.map(() => []);
  const settingsOf = (key: string) => settings.columns?.[key] ?? {};
  let dittoCount = 0;
  {
    const prev: string[] = rawCols.map(() => "");
    const prevIso: (string | undefined)[] = rawCols.map(() => undefined);
    for (const k of kept) {
      rawCols.forEach((col, i) => {
        let v = k.values[i];
        let iso = k.isos[i];
        if (v && isDitto(v)) {
          v = prev[i];
          iso = prevIso[i];
          dittoCount++;
        }
        const fill = settingsOf(col.key).fillDown ?? fillSuggest.has(i);
        if (!v && fill) {
          v = prev[i];
          iso = prevIso[i];
        }
        k.values[i] = v;
        k.isos[i] = iso;
        if (v) {
          prev[i] = v;
          prevIso[i] = iso;
        }
        valuesBy[i].push(v);
      });
    }
  }
  if (dittoCount) notes.push(`「〃」「同上」の ${dittoCount} か所は上の行と同じ値にしました`);

  // 既存の表の列の対応 (同じ名前)
  const targetCols = ctx.target ?? [];
  const byName = new Map(targetCols.map((c) => [choiceKey(c.name), c]));

  const gctx: GuessCtx = { users: ctx.users, stores: ctx.stores, baseYear: settings.baseYear };
  rawCols.forEach((col, i) => {
    const st = settingsOf(col.key);
    const name = (st.name ?? col.name).trim().slice(0, 60) || col.name;
    const target = ctx.target ? (st.target ?? byName.get(choiceKey(name))?.id ?? "new") : undefined;
    const tcol = target && target !== "new" ? targetCols.find((c) => c.id === target) : undefined;
    const guessed = guessType(name, valuesBy[i], gctx);
    let type: SharedColumnType = tcol?.type ?? (st.type && isColumnType(st.type) ? st.type : guessed.type);
    if (type === "file" || type === "record") type = tcol ? type : "text"; // ファイル・お客様の列は取り込めない
    const choices = tcol ? tcol.choices : type === "choice" || type === "multi" ? (st.type && st.type !== guessed.type ? choicesOf(type, valuesBy[i]) : (guessed.choices ?? choicesOf(type, valuesBy[i]))) : undefined;
    const filled = valuesBy[i].filter(Boolean).length;
    columnsOut.push({
      key: col.key,
      sources: col.sources,
      letters: lettersOf(col.sources),
      name,
      type,
      guessed: guessed.type,
      choices,
      fillDown: st.fillDown ?? fillSuggest.has(i),
      fillSuggested: fillSuggest.has(i),
      skip: Boolean(st.skip) || (tcol?.type === "file"),
      target,
      samples: [...new Set(valuesBy[i].filter(Boolean))].slice(0, 4).map((v) => v.slice(0, 40)),
      filled,
      rejected: 0,
      noted: 0,
    });
  });

  // 値の読み取り
  const rows: ImportRowPlan[] = [];
  const rejected: ImportRejected[] = [];
  const rejectedRows: ImportPlan["rejectedRows"] = [];
  const vctx = { users: ctx.users, stores: ctx.stores, baseYear: settings.baseYear };
  for (const k of kept) {
    const cells: Record<string, SharedValue> = {};
    let missing: string | null = null;
    columnsOut.forEach((col, i) => {
      if (col.skip) return;
      const raw = k.values[i];
      const tcol = col.target && col.target !== "new" ? targetCols.find((c) => c.id === col.target) : undefined;
      const def: SharedColumn = tcol ?? { id: col.key, name: col.name, type: col.type, choices: col.choices };
      const iso = def.type === "date" ? k.isos[i] : undefined;
      const p = parseInput({ ...def, required: false }, iso ?? (raw === "" ? null : raw), vctx);
      if (p.ok) {
        cells[col.key] = p.value;
        if (p.note) {
          col.noted++;
          col.note ??= p.note;
        }
        if (tcol?.required && (p.value === null || p.value === "")) missing ??= `「${tcol.name}」が空欄です`;
      } else {
        cells[col.key] = null;
        col.rejected++;
        rejected.push({ row: k.row, column: col.name, value: raw.slice(0, 60), reason: p.reason });
        if (tcol?.required) missing ??= `「${tcol.name}」を読めません (${p.reason})`;
      }
    });
    if (missing) rejectedRows.push({ row: k.row, reason: missing });
    else rows.push({ row: k.row, cells });
  }

  if (skipped.blank) notes.push(`空の行 ${skipped.blank} 行は取り込みません`);
  if (skipped.notes) notes.push(`※ で始まる注記の行 ${skipped.notes} 行は取り込みません`);
  if (skipped.totals) notes.push(`合計の行 ${skipped.totals} 行は取り込みません (合計は表の下で出せます)`);
  if (skipped.headers) notes.push(`見出しの繰り返しの行 ${skipped.headers} 行は取り込みません`);
  if (g.width > width) notes.push(`${width} 列より右は取り込みません`);
  if (rawCols.length >= MAX_COLUMNS) notes.push(`1 つの表は ${MAX_COLUMNS} 列までのため、右の列は取り込みません`);

  return { sheet: g.sheet, headerRow, headerRows, headerCandidates: candidates, columns: columnsOut, rows, rejected, rejectedRows, skipped, stoppedAt, notes };
}

/** 計画の列 → 表の列の定義 (新しい表・既存の表に足す列) */
export function planColumnsToTable(plan: Pick<ImportPlan, "columns">, newId: () => string): { key: string; column: SharedColumn }[] {
  return plan.columns
    .filter((c) => !c.skip && (!c.target || c.target === "new"))
    .map((c) => ({ key: c.key, column: { id: newId(), name: c.name, type: c.type, ...(c.choices?.length ? { choices: c.choices } : {}) } }));
}
