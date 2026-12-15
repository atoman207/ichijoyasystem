/**
 * 電話番号で検索したときの並び順 (お客様のご要望 2026-12-15「■4」: 完全一致・下 4 桁の一致を上に、番号の途中の数字の一致は下に)
 * ------------------------------------------------------------
 * 検索の言葉が電話番号らしいとき (数字・ハイフン・空白・かっこ・+ だけで、数字が 4 桁以上) に、番号ごとの一致の度合いを決める。
 *   0 = 完全一致 (ハイフン・空白・+81 の書き方の違いは同じ番号)
 *   1 = 下 4 桁の一致 (「1234」で 096-348-1234。4 桁より長い言葉は、番号の末尾がその数字で終わるとき = 市外局番を省いた番号)
 *   2 = 途中の数字の一致
 *   3 = 一致なし
 * 画面 (クライアント)・サーバー・テストから読むため、import をしない
 */

export type PhoneRank = 0 | 1 | 2 | 3;

const digitsOf = (v: string | null | undefined): string => String(v ?? "").normalize("NFKC").replace(/[^0-9]/g, "");

/** 国際形式 (+81 / 81) を国内の形 (0…) にそろえる */
function domestic(d: string): string {
  return d.startsWith("81") && (d.length === 11 || d.length === 12) ? `0${d.slice(2)}` : d;
}

/** 検索の言葉が電話番号らしいときの数字 (違えば "") */
export function phoneQueryDigits(query: string | null | undefined): string {
  const q = String(query ?? "").normalize("NFKC").trim();
  if (!q || !/^[0-9\s\-‐ー−()+]+$/.test(q)) return "";
  const d = digitsOf(q);
  return d.length >= 4 ? domestic(d) : "";
}

/** 1 つの番号と検索の数字の一致の度合い */
export function phoneRankOf(phone: string | null | undefined, queryDigits: string): PhoneRank {
  const p = domestic(digitsOf(phone));
  if (!p || !queryDigits) return 3;
  if (p === queryDigits) return 0;
  if (p.endsWith(queryDigits)) return 1;
  if (p.includes(queryDigits)) return 2;
  return 3;
}

/** いくつかの番号のうち、いちばん近い一致の度合い */
export function bestPhoneRank(phones: readonly (string | null | undefined)[], queryDigits: string): PhoneRank {
  let best: PhoneRank = 3;
  for (const p of phones) {
    const r = phoneRankOf(p, queryDigits);
    if (r < best) best = r;
    if (best === 0) break;
  }
  return best;
}

/**
 * 一覧を電話番号の一致の順に並べ替える (同じ度合いの中は元の並びのまま = 新しい順など)。
 * 言葉が電話番号らしくなければ、元の並びのまま返す
 */
export function sortByPhoneRank<T>(rows: readonly T[], query: string | null | undefined, phonesOf: (row: T) => readonly (string | null | undefined)[]): T[] {
  const q = phoneQueryDigits(query);
  if (!q) return [...rows];
  return rows
    .map((row, i) => ({ row, i, r: bestPhoneRank(phonesOf(row), q) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.row);
}
