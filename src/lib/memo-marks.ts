/**
 * 受付メモの略称 (お客様のご要望 2026-12-01「■2 問い合わせ時の写真読み取り」)
 * ------------------------------------------------------------
 * 手書きの受付メモでは 畳 = タ・襖 = フ・障子 = シ・網戸 = ア・カーテン = カ・クロス = ク・リフォーム = リ と書き、丸で囲むことも多い (㋟ ㋫ ㋛ ㋐ ㋕ ㋗ ㋷)。
 * AI への説明 (MEMO_MARK_GUIDE)・種別の判定・読み取った文の読みやすい形 (「㋟6」→「畳6」) を 1 か所に集める。
 * このファイルは画面・テストからも読み込む (サーバー専用の import をしない)
 */

export const MEMO_MARKS: { mark: string; circled: string; label: string }[] = [
  { mark: "タ", circled: "㋟", label: "畳" },
  { mark: "フ", circled: "㋫", label: "襖" },
  { mark: "シ", circled: "㋛", label: "障子" },
  { mark: "ア", circled: "㋐", label: "網戸" },
  { mark: "カ", circled: "㋕", label: "カーテン" },
  { mark: "ク", circled: "㋗", label: "クロス" },
  { mark: "リ", circled: "㋷", label: "リフォーム" },
];

const BY_MARK = new Map(MEMO_MARKS.flatMap((m) => [[m.mark, m.label] as const, [m.circled, m.label] as const]));
const HALF: Record<string, string> = { ﾀ: "タ", ﾌ: "フ", ｼ: "シ", ｱ: "ア", ｶ: "カ", ｸ: "ク", ﾘ: "リ", た: "タ", ふ: "フ", し: "シ", あ: "ア", か: "カ", く: "ク", り: "リ" };

const CIRCLED_RE = /[㋟㋫㋛㋐㋕㋗㋷]|[（(○〇]\s*([タフシアカクリﾀﾌｼｱｶｸﾘ])\s*[)）]/g;
/** 1 文字の略称: 前後がカタカナの言葉の一部でなく、数字・「新」・「半」が続く (「タ6」「フ 2」「シ新4」) */
const PLAIN_RE = /(?<![ァ-ヶーｦ-ﾟぁ-ゖ一-龥々〆A-Za-z])([タフシアカクリﾀﾌｼｱｶｸﾘ])(?=\s*(?:新|半)?\s*[0-9０-９])/g;

/** 略称を言葉に直す (「㋟6 フ2」→「畳6 襖2」「○タ 表替え」→「畳 表替え」) */
export function expandMemoMarks(text: string | undefined | null): string {
  if (!text) return "";
  return text
    .replace(CIRCLED_RE, (m, k: string | undefined) => (k ? (BY_MARK.get(HALF[k] ?? k) ?? m) : (BY_MARK.get(m) ?? m)))
    .replace(PLAIN_RE, (m, k: string) => BY_MARK.get(HALF[k] ?? k) ?? m);
}

/** メモに書かれた略称・丸の略称の種別 (書かれた順・重なりなし)。行の頭の 1 文字だけの「タ」「フ」も読む */
export function memoMarkLabels(text: string | undefined | null): string[] {
  if (!text) return [];
  const out: { at: number; label: string }[] = [];
  for (const m of text.matchAll(CIRCLED_RE)) {
    const label = m[1] ? BY_MARK.get(HALF[m[1]] ?? m[1]) : BY_MARK.get(m[0]);
    if (label) out.push({ at: m.index ?? 0, label });
  }
  for (const m of text.matchAll(PLAIN_RE)) {
    const label = BY_MARK.get(HALF[m[1]] ?? m[1]);
    if (label) out.push({ at: m.index ?? 0, label });
  }
  // 略称だけを並べた行 (「タ・フ・シ」「タ フ」)
  let at = 0;
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/[\s　・,、，/／+＋]+/).filter(Boolean);
    if (parts.length && parts.every((p) => BY_MARK.has(HALF[p] ?? p) && p.length === 1)) parts.forEach((p) => out.push({ at, label: BY_MARK.get(HALF[p] ?? p)! }));
    at += line.length + 1;
  }
  return [...new Set(out.sort((a, b) => a.at - b.at).map((x) => x.label))];
}

/** AI への説明 (受付メモの読み取り) */
export const MEMO_MARK_GUIDE = [
  `- 受付メモでは品目を 1 文字で略して書きます: ${MEMO_MARKS.map((m) => `${m.mark} = ${m.label}`).join("・")}。1 文字を丸で囲んで書く (${MEMO_MARKS.map((m) => m.circled).join(" ")}) ことも多く、意味は同じです。「タ6 フ2」= 畳 6 枚・襖 2 枚、「シ4」= 障子 4 枚、「ア」だけなら網戸、「タ新6」= 畳の新調 6 枚。`,
  "- この略称から種別 (category) を決めます (2 つ以上あれば、いちばん主な工事)。summary・detail では略称のままにせず「畳6枚の表替え、襖2枚」のように品目の名前に直して書いてください (memoText は書かれた文字のまま)。",
  "- 丸で囲んだ 1 文字・品目の略称は、お名前・住所・地名には入れません。",
].join("\n");
