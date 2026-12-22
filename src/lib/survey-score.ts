/**
 * アンケートはがきの ①〜④ の評価の整え (お客様のご連絡 2026-12-22)
 * - ○が付いていない設問は 3 (普通)
 * - ①〜④ がすべて 1 (大変不満) で、⑦ 「次も頼みたい」(はい) に○があるときは記入の取り違えとして、すべて 5 (大変満足)
 * import なし。読み取り・確認の保存・登録・まとめての一覧で同じ決まりを使う
 */

export const SURVEY_SCORE_KEYS = ["phoneScore", "salesScore", "craftsmanScore", "finishScore"] as const;
export type SurveyScoreKey = (typeof SURVEY_SCORE_KEYS)[number];

const LABEL: Record<SurveyScoreKey, string> = { phoneScore: "①", salesScore: "②", craftsmanScore: "③", finishScore: "④" };

export function surveyScoreOf(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5) return v;
  if (typeof v === "string" && v.trim()) {
    const x = Number(v.normalize("NFKC").trim());
    if (Number.isInteger(x) && x >= 1 && x <= 5) return x;
  }
  return undefined;
}

/** ⑦ 次回も依頼したいか。はがきの「はい」「次も頼みたい」は はい */
export function wouldUseAgainOf(v: unknown): "はい" | "いいえ" | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.normalize("NFKC").trim();
  if (!t) return undefined;
  if (t === "はい" || /次も頼みたい|次回も依頼/.test(t)) return "はい";
  if (t === "いいえ" || /頼まない|依頼しない/.test(t)) return "いいえ";
  return undefined;
}

export interface SurveyScoreFix {
  scores: Record<SurveyScoreKey, number>;
  /** ○なしで 3 にした設問 */
  filled: SurveyScoreKey[];
  /** すべて 1 を、次も頼みたいのため 5 にした */
  flipped: boolean;
  warnings: string[];
}

export function applySurveyScoreRules(ex: Record<string, unknown>, opts: { flip?: boolean } = {}): SurveyScoreFix {
  const filled: SurveyScoreKey[] = [];
  const scores = {} as Record<SurveyScoreKey, number>;
  for (const k of SURVEY_SCORE_KEYS) {
    const n = surveyScoreOf(ex[k]);
    if (n === undefined) {
      scores[k] = 3;
      filled.push(k);
    } else scores[k] = n;
  }
  const again = wouldUseAgainOf(ex.wouldUseAgain);
  // 確認の画面で担当者が直したあとは、すべて 1 を 5 にしない (読み取りのときの取り違えだけ直す)
  const flipped = opts.flip !== false && again === "はい" && SURVEY_SCORE_KEYS.every((k) => scores[k] === 1);
  if (flipped) for (const k of SURVEY_SCORE_KEYS) scores[k] = 5;
  const warnings: string[] = [];
  if (filled.length) warnings.push(`${filled.map((k) => LABEL[k]).join("・")} は○が付いていないため 3 (普通) として扱いました`);
  if (flipped) warnings.push("①〜④ がすべて 1 (大変不満) で、⑦ 次も頼みたいに○があるため、記入の取り違えとしてすべて 5 (大変満足) にしました");
  return { scores, filled, flipped, warnings };
}

/** 確認の画面で保存したはがきは、すべて 1 を 5 にしない */
export function surveyScoresReviewed(ex: Record<string, unknown> | undefined): boolean {
  return ex?._surveyReviewed === true;
}

/** 読み取った値・確認の画面の値に、上の決まりを入れて返す */
export function withSurveyScoreRules<T extends Record<string, unknown>>(ex: T, opts: { flip?: boolean } = {}): T & Record<SurveyScoreKey, number> & { wouldUseAgain?: "はい" | "いいえ" } {
  const fix = applySurveyScoreRules(ex, { flip: opts.flip ?? !surveyScoresReviewed(ex) });
  const again = wouldUseAgainOf(ex.wouldUseAgain);
  return { ...ex, ...fix.scores, ...(again ? { wouldUseAgain: again } : {}) };
}
