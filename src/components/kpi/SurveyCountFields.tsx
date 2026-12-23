"use client";

import { countMonthLabel, fiscalMonths, fiscalYearLabel, fiscalYearOfCountMonth } from "@/lib/survey-count";

/**
 * はがき取込の年度・集計月 (郵便の消印の月)。
 * はがきに書かれた日付は使わず、ここで選んだ月に集計する
 */
export function SurveyCountFields({
  fiscalStartMonth,
  years,
  countMonth,
  onCountMonth,
  disabled,
  compact,
  name = "countMonth",
}: {
  fiscalStartMonth: number;
  years: number[];
  countMonth: string;
  onCountMonth: (month: string) => void;
  disabled?: boolean;
  compact?: boolean;
  name?: string;
}) {
  const fy = years.includes(fiscalYearOfCountMonth(countMonth, fiscalStartMonth)) ? fiscalYearOfCountMonth(countMonth, fiscalStartMonth) : years[years.length - 1];
  const months = fiscalMonths(fy, fiscalStartMonth);
  const month = months.includes(countMonth) ? countMonth : months[months.length - 1];
  const field = compact ? "field h-9 w-auto py-1 text-sm" : "field";
  const wrap = compact ? "flex flex-wrap items-center gap-2" : "grid grid-cols-1 gap-3 @xl:grid-cols-2";
  return (
    <div className={wrap} data-testid="survey-count-fields">
      <label className={compact ? "flex items-center gap-1 text-sm" : "block"}>
        <span className={compact ? "text-ink-2" : "label"}>集計の年度</span>
        <select
          className={field}
          aria-label="集計の年度"
          data-testid="survey-fiscal-year"
          disabled={disabled}
          value={fy}
          onChange={(e) => {
            const next = Number(e.target.value);
            const list = fiscalMonths(next, fiscalStartMonth);
            onCountMonth(list.includes(month) ? month : list[list.length - 1]);
          }}
        >
          {years.map((y) => (
            <option key={y} value={y}>
              {fiscalYearLabel(y, fiscalStartMonth)}
            </option>
          ))}
        </select>
      </label>
      <label className={compact ? "flex items-center gap-1 text-sm" : "block"}>
        <span className={compact ? "text-ink-2" : "label"}>集計月 (消印の月)</span>
        <select className={field} name={name} aria-label="集計月 (消印の月)" data-testid="survey-count-month" disabled={disabled} value={month} onChange={(e) => onCountMonth(e.target.value)}>
          {months.map((m) => (
            <option key={m} value={m}>
              {countMonthLabel(m)}
            </option>
          ))}
        </select>
      </label>
      {!compact && <p className="text-[11px] text-ink-3 @xl:col-span-2">はがきに書かれた日付は使いません。郵便の消印の月を選んでください (例: 12月に届いても消印が11月なら11月)。</p>}
    </div>
  );
}
