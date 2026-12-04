import { decodeCsv, parseCsv } from "@/lib/csv";
import { readXlsx } from "@/lib/xlsx";

/**
 * 明細のファイルの読み取り (経理の第 2・第 3 段階で共通。お客様の契約 2026-12-01〜12-03)
 * ------------------------------------------------------------
 * 決済会社 (PayPay・タイムズペイ) の取引・入金の明細、銀行の入出金明細、会社のカードの利用明細、仕入先の請求明細などは
 * 会社ごとに列の名前・並び・文字コードが違い、見本の届いていないものもあるため、列は見出しの言葉で見分ける (並びに頼らない)。
 * - ファイル: CSV・TSV・テキスト (UTF-8 / Shift_JIS を自動判定) と .xlsx (シートごと)
 * - 金額: 「¥1,234」「1,234円」「△1,234」「▲1,234」「-1,234」「(1,234)」・全角の数字
 * - 日付: 2026/11/19・2026-11-19・2026年11月19日・R8.11.19・令和8年11月19日・20261119・Excel の日付の番号、年のない「11/19」は年の手がかりから
 * - 名前 (振込依頼人名・加盟店名): 半角カナ・全角カナ・ひらがなをそろえ、法人格の略号 (ｶ) ﾕ) など) を外して比べる
 * import は csv.ts と xlsx.ts だけ (サーバー・テストで共通。ブラウザーでは使わない)
 */

export interface StatementTable {
  /** シートの名前 (CSV は undefined) */
  sheet?: string;
  rows: string[][];
  encoding?: "UTF-8" | "Shift_JIS";
}

const colIndex = (letters: string) => [...letters].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** ファイルを表 (行 × 列の文字) にする。読めない形式は空の配列 */
export function readStatementFile(name: string, bytes: Buffer): StatementTable[] {
  const lower = name.toLowerCase();
  const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (isZip || /\.xlsx$|\.xlsm$/.test(lower)) {
    try {
      return readXlsx(bytes).map((s) => {
        const rows: string[][] = [];
        const nums = [...s.rows.keys()].sort((a, b) => a - b);
        const last = nums.length ? nums[nums.length - 1] : 0;
        for (let r = 1; r <= last; r++) {
          const cells = s.rows.get(r);
          if (!cells) {
            rows.push([]);
            continue;
          }
          const row: string[] = [];
          for (const [col, v] of cells) row[colIndex(col)] = v;
          rows.push(Array.from(row, (v) => v ?? ""));
        }
        return { sheet: s.name, rows };
      });
    } catch {
      return [];
    }
  }
  const { text, encoding } = decodeCsv(bytes);
  const tsv = /\.tsv$/.test(lower) || (!text.includes(",") && text.includes("\t"));
  const rows = tsv ? text.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim()).map((l) => l.split("\t")) : parseCsv(text);
  return [{ rows, encoding }];
}

/** 見出しの比べ方: 全角・半角をそろえ、空白・かっこ・記号を外す */
export function headKey(s: string | undefined): string {
  return (s ?? "")
    .normalize("NFKC")
    .replace(/[\s　"'「」『』【】\[\]()（）<>＜＞:：・/／\\|_\-‐－―ー.。,、]/g, "")
    .toLowerCase();
}

export type ColumnSpec<K extends string> = Record<K, (string | RegExp)[]>;

export interface FoundColumns<K extends string> {
  /** 見出しの行 (0 始まり) */
  headerRow: number;
  cols: Partial<Record<K, number>>;
  /** 見出しの文字 (画面に出す) */
  headers: string[];
}

const matches = (cell: string, pat: string | RegExp) => (typeof pat === "string" ? cell === headKey(pat) : pat.test(cell));

/**
 * 見出しの行を探して、項目ごとの列の番号を返す。required の項目がすべて見つかった最初の行 (上から maxScan 行まで)。
 * 1 つの列は 1 つの項目にだけ使う (spec の順に先に当たった項目)。見つからなければ undefined
 * - 文字の比べ方: 文字列 = 見出しの言葉と同じ (headKey) / 正規表現 = headKey にした見出しに当てる
 */
export function findColumns<K extends string>(rows: string[][], spec: ColumnSpec<K>, opts: { required: K[]; maxScan?: number }): FoundColumns<K> | undefined {
  const max = Math.min(rows.length, opts.maxScan ?? 20);
  for (let r = 0; r < max; r++) {
    const keys = (rows[r] ?? []).map(headKey);
    if (keys.filter(Boolean).length < Math.max(2, opts.required.length)) continue;
    const used = new Set<number>();
    const cols: Partial<Record<K, number>> = {};
    for (const k of Object.keys(spec) as K[]) {
      // 文字列の完全一致を先に、正規表現をあとに (「入金額」と「入金額(税込)」などを取り違えない)
      const pats = spec[k];
      let idx = -1;
      for (const pass of [0, 1]) {
        for (const p of pats) {
          if ((typeof p === "string") !== (pass === 0)) continue;
          idx = keys.findIndex((c, i) => c && !used.has(i) && matches(c, p));
          if (idx >= 0) break;
        }
        if (idx >= 0) break;
      }
      if (idx >= 0) {
        cols[k] = idx;
        used.add(idx);
      }
    }
    if (opts.required.every((k) => cols[k] !== undefined)) return { headerRow: r, cols, headers: rows[r].map((x) => (x ?? "").trim()) };
  }
  return undefined;
}

/** 行の項目の値 (列がなければ空文字) */
export const cell = <K extends string>(row: string[], found: Pick<FoundColumns<K>, "cols">, k: K): string => {
  const i = found.cols[k];
  return i === undefined ? "" : (row[i] ?? "").trim();
};

/** 金額の文字 → 円の整数 (読めなければ undefined)。「△」「▲」「-」「(…)」はマイナス */
export function parseYen(v: string | number | undefined | null): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : undefined;
  if (v === undefined || v === null) return undefined;
  let s = String(v).normalize("NFKC").trim();
  if (!s) return undefined;
  let neg = false;
  if (/^[△▲-]/.test(s) || /^\(.*\)$/.test(s) || /-$/.test(s)) neg = true;
  s = s.replace(/[△▲()\s¥￥円,，+\\]/g, "").replace(/-/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  const n = Math.round(Number(s));
  return neg ? -n : n;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ERA: Record<string, number> = { r: 2018, 令和: 2018, h: 1988, 平成: 1988, s: 1925, 昭和: 1925 };

function validDate(y: number, m: number, d: number): string | undefined {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return undefined;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return undefined;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/**
 * 日付の文字 → "YYYY-MM-DD" (読めなければ undefined)。年のない「11/19」「11月19日」は opts.year (なければ refDate の年。
 * refDate より 6 か月以上先になるなら前の年) で補う
 */
export function parseDate(v: string | number | undefined | null, opts: { year?: number; refDate?: string } = {}): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number" || /^\d{5}(\.\d+)?$/.test(String(v).trim())) {
    // Excel の日付の番号 (1900 年 1 月 1 日 = 1。読み取りでは文字のことが多い)
    const n = Math.floor(Number(v));
    if (n > 30000 && n < 80000) {
      const t = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
      return validDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
    }
    return undefined;
  }
  const s = String(v).normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!s) return undefined;
  let m = /^(\d{4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})/.exec(s);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = /^(令和|平成|昭和|[RHSrhs])\s*(\d{1,2}|元)[/.\-年](\d{1,2})[/.\-月](\d{1,2})/.exec(s);
  if (m) {
    const base = ERA[m[1].toLowerCase()] ?? ERA[m[1]];
    return validDate(base + (m[2] === "元" ? 1 : +m[2]), +m[3], +m[4]);
  }
  m = /^(\d{4})(\d{2})(\d{2})(?:\D|$)/.exec(s);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.\-月](\d{1,2})日?(?:\D|$)/.exec(s);
  if (m) {
    const ref = opts.refDate ?? new Date().toISOString().slice(0, 10);
    let y = opts.year ?? Number(ref.slice(0, 4));
    if (!opts.year) {
      const guess = validDate(y, +m[1], +m[2]);
      if (guess && guess > addMonths(ref, 6)) y -= 1;
    }
    return validDate(y, +m[1], +m[2]);
  }
  return undefined;
}

function addMonths(date: string, n: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCMonth(t.getUTCMonth() + n);
  return t.toISOString().slice(0, 10);
}

/** 日時の文字 → 日付と時刻 ("HH:MM")。時刻がなければ time は undefined */
export function parseDateTime(v: string | undefined | null, opts: { year?: number; refDate?: string } = {}): { date: string; time?: string } | undefined {
  if (!v) return undefined;
  const s = String(v).normalize("NFKC").trim();
  const date = parseDate(s, opts);
  if (!date) return undefined;
  const t = /(\d{1,2})[:時](\d{2})/.exec(s.replace(/^[^ T]*[ T]?/, (head) => (/\d{1,2}:\d{2}/.test(head) ? head : "")));
  const t2 = t ?? /[ T](\d{1,2}):(\d{2})/.exec(s);
  const time = t2 && +t2[1] < 24 && +t2[2] < 60 ? `${pad(+t2[1])}:${t2[2]}` : undefined;
  return { date, time };
}

const SMALL: Record<string, string> = { ァ: "ア", ィ: "イ", ゥ: "ウ", ェ: "エ", ォ: "オ", ッ: "ツ", ャ: "ヤ", ュ: "ユ", ョ: "ヨ", ヮ: "ワ", ヵ: "カ", ヶ: "ケ" };

/**
 * 名前の比べ方 (振込依頼人名・カナの支払先・加盟店名): NFKC (半角カナ → 全角) → ひらがなをカタカナに → 小さいカナを大きく →
 * 法人格の略号 (カ) (カ ユ) (ユ ド) など・カブシキガイシヤ) と空白・記号を外す。漢字はそのまま
 */
export function nameKey(s: string | undefined): string {
  let t = (s ?? "").normalize("NFKC").replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  t = t.replace(/[ァィゥェォッャュョヮヵヶ]/g, (c) => SMALL[c] ?? c);
  t = t
    .replace(/カブシキガイシ[ヤャ]|ユウゲンガイシ[ヤャ]|ゴウドウガイシ[ヤャ]|イリヨウホウジン|シヤカイフクシホウジン|株式会社|有限会社|合同会社|\(株\)|\(有\)|\(同\)|㈱|㈲/g, "")
    .replace(/(^|[\s(（.])(?:カ|ユ|ド|メ|イ|シ|ザイ|シヤ|ガク|フク)[)）.]/g, "$1")
    .replace(/[(（](?:カ|ユ|ド|メ|イ|シ|ザイ)(?=$|[\s.])/g, "");
  return t.replace(/[\s　()（）.,、。・\-‐－―ー'"「」\/]/g, "").toUpperCase();
}

/**
 * 2 つの名前の近さ (0〜1): 同じ = 1 / 片方がもう片方を含む (3 文字以上) = 0.85 / 先頭の 4 文字が同じ = 0.6 / ほか 0。
 * 振込依頼人名は銀行で長さが切られる・名字だけのことがあるため、含む・先頭も見る
 */
export function nameScore(a: string | undefined, b: string | undefined): number {
  const x = nameKey(a);
  const y = nameKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  if (s.length >= 3 && l.includes(s)) return 0.85;
  if (s.length >= 4 && x.slice(0, 4) === y.slice(0, 4)) return 0.6;
  return 0;
}

/** 行の内容の印 (同じ明細を 2 回取り込まない。日付・金額・名前・残高などをつなげた文字の簡単なハッシュ) */
export function rowFingerprint(parts: (string | number | undefined)[]): string {
  const s = parts.map((p) => (p === undefined ? "" : String(p))).join("|");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}`;
}

/** "YYYY-MM-DD" の差 (日数。b − a) */
export function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
