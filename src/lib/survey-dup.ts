/**
 * アンケートはがきの二重登録 (お客様のご要望 2026-12-23「■7」)
 * ------------------------------------------------------------
 * - 本当に同じはがきを二重に取り込んだとき: 記入内容が同じなので自動で重複と判定し、登録しない
 * - はがき No. が同じでも記入内容が違うとき: 別のはがきの可能性があるので、2 枚の画像を並べて確かめてから、それぞれ登録できる
 * このファイルは画面・サーバー・テストから読むため、サーバー専用の import をしない
 */

export interface SurveyCardFields {
  phoneScore?: number | null;
  salesScore?: number | null;
  craftsmanScore?: number | null;
  finishScore?: number | null;
  salesName?: string | null;
  craftsmanName?: string | null;
  comment?: string | null;
  wouldUseAgain?: string | null;
  orderNumber?: string | null;
}

const clean = (s: string | null | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　]/g, "").toLowerCase();

const score = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n : undefined);

/** 比べる記入内容 (点数・担当の名前・ご意見・次回も依頼したいか・受注番号) */
export function surveyCardKey(x: SurveyCardFields): string {
  return [
    score(x.phoneScore) ?? "",
    score(x.salesScore) ?? "",
    score(x.craftsmanScore) ?? "",
    score(x.finishScore) ?? "",
    clean(x.salesName),
    clean(x.craftsmanName),
    clean(x.comment),
    clean(x.wouldUseAgain),
    clean(x.orderNumber),
  ].join("|");
}

/** 記入内容が同じはがきか (読み取りの揺れを除いて比べる)。どちらも中身が空なら、同じはがきの取り込み直しとみなす */
export function sameSurveyCard(a: SurveyCardFields, b: SurveyCardFields): boolean {
  // 登録済みのアンケートには書き足された受注番号の項目がないので、受注番号は両方に書かれているときだけ比べる
  const x = clean(a.orderNumber), y = clean(b.orderNumber);
  if (x && y && x !== y) return false;
  return surveyCardKey({ ...a, orderNumber: undefined }) === surveyCardKey({ ...b, orderNumber: undefined });
}

/** 点数・担当の名前・ご意見などの記入があるか */
export function surveyCardHasContent(x: SurveyCardFields): boolean {
  return [x.phoneScore, x.salesScore, x.craftsmanScore, x.finishScore].some((v) => typeof v === "number") || Boolean(clean(x.salesName) || clean(x.craftsmanName) || clean(x.comment) || clean(x.wouldUseAgain) || clean(x.orderNumber));
}

export function surveyCardFieldsOf(ex: Record<string, unknown> | SurveyCardFields): SurveyCardFields {
  const r = ex as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    phoneScore: num(r.phoneScore),
    salesScore: num(r.salesScore),
    craftsmanScore: num(r.craftsmanScore),
    finishScore: num(r.finishScore),
    salesName: str(r.salesName),
    craftsmanName: str(r.craftsmanName),
    comment: str(r.comment),
    wouldUseAgain: str(r.wouldUseAgain),
    orderNumber: str(r.orderNumber),
  };
}
