import { QUALITY_ORIGINS } from "@/lib/kpi-core";

/**
 * クレーム・手直しの発生由来 (きっかけ) の選択。点検電話・点検 DM などは「記録のみ」= クレーム率・ポイント・インセンティブに入れない
 * (お客様のご要望 2026-12-17 夜「■2」)。以前に書いた値 (選択肢にない言葉) はそのまま残す
 */
export function QualityOriginSelect({ value = "", name = "origin", className = "field", required = false, id }: { value?: string; name?: string; className?: string; required?: boolean; id?: string }) {
  const known = QUALITY_ORIGINS.some((o) => o.value === value);
  return (
    <select name={name} defaultValue={value} className={className} required={required} id={id} data-testid="quality-origin">
      <option value="">{required ? "選んでください" : "(未選択)"}</option>
      <optgroup label="通常 (クレーム率・ポイントに入れる)">
        {QUALITY_ORIGINS.filter((o) => !o.inspection).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </optgroup>
      <optgroup label="当社からの点検がきっかけ (記録のみ)">
        {QUALITY_ORIGINS.filter((o) => o.inspection).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </optgroup>
      {value && !known && <option value={value}>{value} (以前の記録)</option>}
    </select>
  );
}
