"use client";

import { countMonthForFiscalYear, fiscalYearLabel, fiscalYearOfCountMonth } from "@/lib/survey-count";

/**
 * はがきを集計する年度 (お客様のご要望 2026-12-25「集計は年度単位・消印の登録は不要」)。
 * 送る値は今までと同じ集計月 (YYYY-MM)。年度を変えなければ、いまの集計月のまま
 */
export function SurveyCountFields({ fiscalStartMonth, years, countMonth, onCountMonth, disabled, name = "countMonth" }: { fiscalStartMonth: number; years: number[]; countMonth: string; onCountMonth: (month: string) => void; disabled?: boolean; name?: string }) {
  const fy = fiscalYearOfCountMonth(countMonth, fiscalStartMonth);
  const list = years.includes(fy) ? years : [fy, ...years].sort((a, b) => a - b);
  return (
    <label className="block" data-testid="survey-count-fields">
      <span className="label">集計の年度</span>
      <select className="field" aria-label="集計の年度" data-testid="survey-fiscal-year" disabled={disabled} value={fy} onChange={(e) => onCountMonth(countMonthForFiscalYear(Number(e.target.value), fiscalStartMonth))}>
        {list.map((y) => (
          <option key={y} value={y}>
            {fiscalYearLabel(y, fiscalStartMonth)}
          </option>
        ))}
      </select>
      <input type="hidden" name={name} value={countMonth} />
    </label>
  );
}
