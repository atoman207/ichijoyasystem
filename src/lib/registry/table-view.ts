/**
 * 表計算の資料の節を、AI が列を取り違えずに読めるようにする (import なし。資料庫の検索・全文・先に渡す候補で使う)。
 *
 * 読み取り (extract.ts の rowsToText) は 1 行を「a | b | c」にし、行の先頭の空のセルは 1 つの「| 」にまとめている。
 * 列で意味が決まる表 (書類保管期限 = 1 行目が「永年 | 10年 | 7年 …」・店舗ごとの列の計画表) で、AI が何番目の列かを数え違えた
 * (2026-12-10 の確認: 「仕訳帳は何年保管？」に 7 年の列の仕訳帳を 10 年と答えた)。
 * 表らしい節では、左端 (A 列) から始まる行のセルに列の印 (A: B: C: …) を付け、空のセルは省く。
 * 先頭の空のセルをまとめた行 (「| 」で始まる。2026-12-10 より前の読み取り) は列の位置が分からないので「(B列以降・位置不明)」と書く
 * (同じ印の列として読ませない)。それより後の読み取りは、表らしい節の先頭が空の行に「[D列] 」(始まりの列) を書くので、その列から印を付ける。
 * 文章の節 (マニュアルの説明など) はそのまま
 */

const SEP = " | ";

/** 0 → A, 25 → Z, 26 → AA */
export function columnLetter(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const START_COL = /^\[([A-Z]{1,2})列\] /;

/** 列の位置の分かる (左端から始まるか「[D列] 」で始まる)、3 つ以上の列にまたがる行 */
const isWideRow = (line: string) => !line.startsWith("| ") && line.replace(START_COL, "").split(SEP).length >= 3;

/** 表らしい節か (列の位置の分かる、3 つ以上の列にまたがる行が 3 行以上) */
export function isTabular(body: string): boolean {
  let n = 0;
  for (const line of body.split("\n")) {
    if (isWideRow(line) && ++n >= 3) return true;
  }
  return false;
}

/** "A" → 0, "AA" → 26 */
export function columnIndex(letters: string): number {
  return [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}

/** 列の印つきの 1 行 */
function labelRow(line: string): string {
  if (line.startsWith("| ")) return `(B列以降・位置不明) ${line.slice(2)}`;
  const m = line.match(START_COL);
  const start = m ? columnIndex(m[1]) : 0;
  const rest = m ? line.slice(m[0].length) : line;
  if (!m && !rest.includes(SEP)) return line;
  return rest
    .split(SEP)
    .map((c, i) => (c.trim() ? `${columnLetter(start + i)}:${c}` : ""))
    .filter(Boolean)
    .join(SEP);
}

/** 表らしい節は列の印つきにする (そうでなければそのまま) */
export function tableView(body: string): string {
  if (!isTabular(body)) return body;
  return body.split("\n").map(labelRow).join("\n");
}

/** 列の見出しの行 (表らしい節の、左端から始まる最初の広い行) を列の印つきで */
export function tableHeader(body: string): string | undefined {
  if (!isTabular(body)) return undefined;
  const line = body.split("\n").find(isWideRow);
  return line ? labelRow(line) : undefined;
}

/** AI に渡すときの表の読み方の注意 (表らしい節だけ) */
export const TABLE_NOTE = "表の読み方: 「A:」「B:」は列の印で、同じ印は同じ列 (上のほうに見出しの行があれば、同じ印の見出しがその値の意味)。「(B列以降・位置不明)」の行は列の位置が分からないので、見出しとの対応を断定しない。";
