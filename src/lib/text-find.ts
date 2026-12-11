/**
 * ページの中の検索と強調 (社内総合マニュアル・議事録の画面)
 * ------------------------------------------------------------
 * 全角・半角・大文字・小文字の違いをそろえて (NFKC + 小文字) 探す。import なし (画面・サーバー・テストで共通)
 */

/** 探す言葉 (空白で区切る。重ねない) */
export function findTerms(q: string | undefined): string[] {
  const out: string[] = [];
  for (const t of (q ?? "").normalize("NFKC").toLowerCase().split(/[\s　]+/)) {
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 8);
}

/**
 * 文字の位置をそろえたまま比べるための形 (1 文字ずつ NFKC + 小文字)。
 * 1 文字が 2 文字以上になる文字 (㈱ など) もあるので、元の位置との対応を返す
 */
function folded(text: string): { s: string; at: number[] } {
  let s = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const f = text[i].normalize("NFKC").toLowerCase();
    for (let j = 0; j < f.length; j++) at.push(i);
    s += f;
  }
  at.push(text.length);
  return { s, at };
}

/** 言葉の当たった範囲 (元の文字の位置。重なりはまとめる) */
export function findRanges(text: string, terms: string[]): [number, number][] {
  if (!terms.length || !text) return [];
  const { s, at } = folded(text);
  const ranges: [number, number][] = [];
  for (const t of terms) {
    let from = 0;
    for (;;) {
      const i = s.indexOf(t, from);
      if (i < 0) break;
      ranges.push([at[i], at[i + t.length - 1] + 1]);
      from = i + t.length;
      if (ranges.length > 2000) break;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** すべての言葉が入っているか */
export function hasAllTerms(text: string, terms: string[]): boolean {
  if (!terms.length) return true;
  const s = text.normalize("NFKC").toLowerCase();
  return terms.every((t) => s.includes(t));
}

/** 当たった数 */
export function countHits(text: string, terms: string[]): number {
  return findRanges(text, terms).length;
}

export interface Segment {
  text: string;
  hit: boolean;
}

/** 強調する部分とそうでない部分に分ける (画面で <mark> にする) */
export function highlightSegments(text: string, terms: string[]): Segment[] {
  const ranges = findRanges(text, terms);
  if (!ranges.length) return [{ text, hit: false }];
  const out: Segment[] = [];
  let pos = 0;
  for (const [a, b] of ranges) {
    if (a > pos) out.push({ text: text.slice(pos, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    pos = b;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

/** 最初に当たったところの前後 (一覧に出す該当箇所)。当たらなければ先頭 */
export function hitSnippet(text: string, terms: string[], width = 70): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const r = findRanges(flat, terms)[0];
  if (!r) return flat.length > width * 2 ? `${flat.slice(0, width * 2)}…` : flat;
  const from = Math.max(0, r[0] - width);
  const to = Math.min(flat.length, r[1] + width);
  return `${from > 0 ? "…" : ""}${flat.slice(from, to)}${to < flat.length ? "…" : ""}`;
}
