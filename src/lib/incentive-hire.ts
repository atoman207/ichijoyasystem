/**
 * 入社の時期とインセンティブの支給 (お客様のご要望 2026-12-17 夜「■1」)
 * ------------------------------------------------------------
 * - 入社した月を 1 か月目とする (入社日が月の何日でも)
 * - 締めの月 (年度の最後の月) の時点で入社 4 か月目以降なら支給の対象。3 か月目までは 0 円
 * - 支給額は年度の中の在籍の月数 (入社月から締めの月まで、12 か月まで) で月割り
 *   例: 年度 12/1〜11/30・5 月入社 → 11 月の締めで 7 か月目 → 7 か月分 (12 か月分 × 7/12)
 * - 年度の始まりより前の入社・入社日の登録がない社員は 12 か月分
 * import なし (画面・テストで共通)
 */

export const HIRE_PAY_FROM_MONTH = 4;

export interface HireInfo {
  hiredOn?: string;
  /** 締めの月の時点の入社何か月目 (年度の途中の入社だけ) */
  monthIndex?: number;
  /** 年度の中の支給の月数 (1〜12) */
  months: number;
  /** 支給の対象 (締めの月で入社 4 か月目以降) */
  eligible: boolean;
  /** 年度の途中の入社 (月割り) */
  prorated: boolean;
  /** 年度の中に在籍している (締めの日より後の入社は false) */
  employed: boolean;
}

const monthNo = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;

export function hireInfo(hiredOn: string | undefined, p: { from: string; to: string } | null): HireInfo {
  const full: HireInfo = { hiredOn, months: 12, eligible: true, prorated: false, employed: true };
  if (!hiredOn || !/^\d{4}-\d{2}-\d{2}$/.test(hiredOn) || !p) return full;
  if (hiredOn > p.to) return { hiredOn, months: 0, eligible: false, prorated: true, employed: false };
  // 年度の始まりの月より前に入社 = 12 か月分 (入社月を 1 か月目と数えるので、始まりの月の入社も 12 か月分)
  if (monthNo(hiredOn) <= monthNo(p.from)) return full;
  const monthIndex = monthNo(p.to) - monthNo(hiredOn) + 1;
  const months = Math.max(0, Math.min(12, monthIndex));
  return { hiredOn, monthIndex, months, eligible: monthIndex >= HIRE_PAY_FROM_MONTH, prorated: months < 12, employed: true };
}

/** 画面の説明 「2026/5 入社 · 11 月の締めで 7 か月目 → 7 か月分」 */
export function hireNote(h: HireInfo, closeMonth: string): string | undefined {
  if (!h.hiredOn || !h.prorated || !h.employed) return undefined;
  const ym = `${Number(h.hiredOn.slice(0, 4))}/${Number(h.hiredOn.slice(5, 7))} 入社`;
  const close = `${Number(closeMonth.slice(5, 7))} 月の締めで ${h.monthIndex} か月目`;
  return h.eligible ? `${ym} · ${close} → ${h.months} か月分を支給` : `${ym} · ${close} (入社 ${HIRE_PAY_FROM_MONTH} か月目から支給のため対象外)`;
}
