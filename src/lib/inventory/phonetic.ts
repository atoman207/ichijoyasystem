/**
 * 以前の棚卸表 (スプレッドシート) の商品名を整える (import なし)
 * ------------------------------------------------------------
 * 1. ふりがなの文字を外す: Excel で入力したときの読みが文字として残った「草履ゾウリ」「20　黒　クロ」「ワラ六一　45ｍｍ61」
 *    (漢字の後ろのカタカナの読み・漢数字の後ろの数字) を「草履」「20　黒」「ワラ六一　45ｍｍ」にする。
 *    商品名の一部のカタカナ (「障子紙　ストライク」「丁番　51ミリ」「グレー」) と品番の数字 (「三徳7218」「目積　国産100」) は残す
 * 2. 「〃」(上の行と同じ) を上の行の商品名で書き換える (「玄関マット　40×70」の次の「〃　50×80」=「玄関マット　50×80」)
 */

const KATA = "ァ-ヴヵヶー";
const HAN = /\p{Script=Han}/u;
const HAN_G = /\p{Script=Han}/gu;

/** 商品名の一部として使うカタカナ (読みと間違えない言葉) */
const WORDS = new Set([
  "ミリ", "センチ", "メートル", "キロ", "グラム", "ウルミ", "ストライク", "ネット", "ゴム", "マット", "セット", "ボンド", "テープ", "ブラケット", "キャップ", "ピンク", "ブラック", "ホワイト", "ゴールド", "シルバー", "グレー", "ブラウン", "ベージュ", "クリア", "ブロンズ", "ステン", "アルミ", "カラー", "サイズ", "タイプ", "ロール", "ケース", "パック", "ボード", "ベニア", "ノリ", "フリー", "ワイド", "ロング", "ショート", "ハーフ", "ミニ", "ジャンボ", "スリム",
]);

const DIGITS = "0-9０-９";
const NUMERALS: Record<string, string> = { 〇: "0", 零: "0", 一: "1", 二: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };
const toHalfDigits = (s: string) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/** 漢数字の並び → 数字 (「五八」→ 58・「六一」→ 61・「寸六」の「六」→ 6) */
export function kanjiNumeralRuns(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/[〇零一二三四五六七八九]+/g)) out.push([...m[0]].map((c) => NUMERALS[c]).join(""));
  return out;
}

/** 読みの文字らしくないカタカナ (長音・小さいア行・ヴ・決まった言葉・ほかの商品名の途中にある言葉) */
function isWord(k: string, words: ReadonlySet<string>): boolean {
  if (/[ーァィゥェォヴ]/.test(k)) return true;
  return WORDS.has(k) || words.has(k);
}

/**
 * スプレッドシートの全部の文字から「商品名の一部のカタカナ」を集める
 * (後ろに数字以外の文字が続くカタカナ・漢字のない名前のカタカナ。2 文字以上)
 */
export function wordsFrom(texts: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const re = new RegExp(`[${KATA}]{2,}`, "g");
  for (const t of texts) {
    if (!t) continue;
    const noHan = !HAN.test(t);
    for (const m of t.matchAll(re)) {
      const after = t.slice(m.index! + m[0].length);
      if (noHan || (after !== "" && !new RegExp(`^[${DIGITS}]`).test(after))) out.add(m[0]);
    }
  }
  return out;
}

/** ふりがなの文字を外す (外せないときはそのまま) */
export function stripReading(raw: string, words: ReadonlySet<string> = new Set()): string {
  const s = raw.replace(/[\s　]+$/, "");
  const m = new RegExp(`^([\\s\\S]*?)([\\s　]*)([${KATA}]*)([${DIGITS}]*)$`).exec(s);
  if (!m) return s;
  const [, base, , k, d] = m;
  if (!base || !HAN.test(base)) return s;
  const numerals = kanjiNumeralRuns(base);
  const dOk = d === "" || numerals.includes(toHalfDigits(d));
  if (k) {
    if (!dOk || isWord(k, words)) return s;
    const han = base.match(HAN_G)?.length ?? 0;
    if (k.length > 3 * han + 1) return s;
    return base.replace(/[\s　]+$/, "");
  }
  // カタカナがなく数字だけ: 漢数字の読み (「五八　半畳58」の 58) のときだけ外す
  if (d && numerals.includes(toHalfDigits(d))) {
    const rest = base.replace(/[\s　]+$/, "");
    return rest || s;
  }
  return s;
}

const tokens = (s: string) => s.split(/[\s　]+/).filter(Boolean);

/** 「〃」(上の行と同じ) を書き換える。上の行がなければ「〃」を外すだけ */
export function resolveDitto(prev: string | undefined, cur: string): string {
  const t = cur.trim();
  if (!/^[〃″"]/.test(t)) return cur;
  const rest = t.replace(/^[〃″"]+/, "").trim();
  if (!prev) return rest;
  if (!rest) return prev;
  const p = tokens(prev);
  const r = tokens(rest);
  const keep = Math.max(1, p.length - r.length);
  return [...p.slice(0, keep), ...r].join("　");
}

/** 「〃」で始まるか */
export const isDitto = (s: string) => /^[〃″"]/.test(s.trim());
