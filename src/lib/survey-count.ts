import { fiscalRange, fiscalYearOf } from "@/lib/kpi-settings";

/**
 * アンケートはがきの集計月 (郵便の消印の月)。
 * はがきに書かれた日付は使わない。取込のときに選んだ年度・集計月を countMonth にする
 * (お客様のご連絡 2026-12-23: 12 月に届いても消印が 11 月なら 11 月分)。
 */

export const COUNT_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function parseCountMonth(v: unknown): string | undefined {
  const t = String(v ?? "")
    .normalize("NFKC")
    .trim();
  return COUNT_MONTH_RE.test(t) ? t : undefined;
}

/** 日本時間の今月 (YYYY-MM) */
export function defaultCountMonth(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit" }).format(now).slice(0, 7);
}

/** 集計月の末日 (案件を探すときの基準日) */
export function countMonthEnd(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}

export function countMonthOf(ex: Record<string, unknown> | undefined, fallback?: string): string | undefined {
  return parseCountMonth(ex?._countMonth) ?? parseCountMonth(fallback);
}

export function fiscalYearOfCountMonth(month: string, startMonth: number): number {
  return fiscalYearOf(`${month}-01`, startMonth);
}

export function fiscalMonths(fy: number, startMonth: number): string[] {
  const out: string[] = [];
  let y = startMonth === 1 ? fy : fy - 1;
  let m = startMonth;
  for (let i = 0; i < 12; i++) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export function recentFiscalYears(startMonth: number, now = new Date(), back = 2, ahead = 1): number[] {
  const cur = fiscalYearOfCountMonth(defaultCountMonth(now), startMonth);
  const years: number[] = [];
  for (let y = cur - back; y <= cur + ahead; y++) years.push(y);
  return years;
}

export function fiscalYearLabel(fy: number, startMonth: number): string {
  const r = fiscalRange(fy, startMonth);
  const from = `${Number(r.from.slice(0, 4))}年${Number(r.from.slice(5, 7))}月`;
  const to = `${Number(r.to.slice(0, 4))}年${Number(r.to.slice(5, 7))}月`;
  return `${fy}年度 (${from}〜${to})`;
}

export function countMonthLabel(month: string): string {
  return `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;
}

/**
 * 年度だけを選んだときの集計月 (お客様のご要望 2026-12-25「年度単位で問題ない・消印の登録は不要」)。
 * 今の年度なら今月、前の年度ならその年度の最後の月 (例: 12 月に届いた前の年度のはがき → 11 月)。先の年度は最初の月
 */
export function countMonthForFiscalYear(fy: number, startMonth: number, now = new Date()): string {
  const cur = defaultCountMonth(now);
  const curFy = fiscalYearOfCountMonth(cur, startMonth);
  if (fy === curFy) return cur;
  const months = fiscalMonths(fy, startMonth);
  return fy < curFy ? months[months.length - 1] : months[0];
}

/** はがきを読み込む画面で選べる年度 (前の年度・今の年度) */
export function readingFiscalYears(startMonth: number, now = new Date()): number[] {
  return recentFiscalYears(startMonth, now, 1, 0);
}

/** 取込書類・画面で使う年度と集計月の組 */
export function surveyCountChoice(opts: { countMonth?: string; fiscalStartMonth: number; now?: Date }): { countMonth: string; fiscalYear: number; months: string[]; years: number[] } {
  const start = opts.fiscalStartMonth;
  const years = recentFiscalYears(start, opts.now);
  const month = parseCountMonth(opts.countMonth) ?? defaultCountMonth(opts.now);
  const fy = fiscalYearOfCountMonth(month, start);
  const months = fiscalMonths(years.includes(fy) ? fy : years[years.length - 1], start);
  return { countMonth: months.includes(month) ? month : months[months.length - 1], fiscalYear: years.includes(fy) ? fy : years[years.length - 1], months, years };
}

/** 読み取りの注意のうち、はがきの日付に関するもの (判定に使わない) */
export function isSurveyDateWarning(w: string): boolean {
  return /日付「|回答日|右上の日付|日付が|日付を読み取/.test(w);
}
