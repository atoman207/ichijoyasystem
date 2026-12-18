"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 時刻の入力 (時・分の 2 つの選択。お客様のご要望 2026-12-19「■3 分の選択は 10 分刻み (00・10・20・30・40・50)」)。
 * ------------------------------------------------------------
 * ブラウザーの時刻の欄 (type="time") は端末によって 1 分刻みになり、10 分刻みにできないため、時と分の選択にする。
 * - 送る値は hidden の name に「HH:MM」(時が空なら空 = 時刻なし)。分を選ばずに時だけ選んだら 00 分
 * - 登録済みの 10 分刻みでない時刻 (09:15 など) は、その分も選択肢に残して勝手に変えない
 * - value + onChange で親が持つ (今までの <input type="time"> と同じ) / defaultValue で部品が持つ のどちらでも使える
 * - min = この時刻より前は入力の誤り (送信のときにブラウザーが知らせる。終了時刻 < 開始時刻)
 */
export const MINUTE_STEP = 10;
const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 / MINUTE_STEP }, (_, i) => String(i * MINUTE_STEP).padStart(2, "0"));

const split = (v: string | undefined): [string, string] => {
  const m = (v ?? "").match(/^(\d{1,2}):(\d{2})/);
  return m ? [m[1].padStart(2, "0"), m[2]] : ["", ""];
};

export function TimeSelect({
  name,
  value,
  defaultValue,
  onChange,
  min,
  required,
  disabled,
  className = "",
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  placeholder = "--",
}: {
  name?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  min?: string;
  required?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  placeholder?: string;
}) {
  const controlled = value !== undefined;
  const [own, setOwn] = useState(defaultValue ?? "");
  const current = controlled ? value : own;
  const [h, m] = split(current);
  const hourRef = useRef<HTMLSelectElement>(null);
  const label = ariaLabel ?? "時刻";

  const emit = (next: string) => {
    if (!controlled) setOwn(next);
    onChange?.(next);
  };
  const onHour = (nh: string) => emit(nh ? `${nh}:${m || "00"}` : "");
  const onMinute = (nm: string) => emit(h ? `${h}:${nm}` : "");

  // 終了 < 開始 などの誤りは送信のときにブラウザーが知らせる (今までの min と同じ)
  const tooEarly = Boolean(current && min && current < min);
  useEffect(() => {
    hourRef.current?.setCustomValidity(tooEarly ? `${min} より後の時刻にしてください` : "");
  }, [tooEarly, min]);

  const minutes = m && !MINUTES.includes(m) ? [...MINUTES, m].sort() : MINUTES;
  const hours = h && !HOURS.includes(h) ? [...HOURS, h].sort() : HOURS;
  const sel = "field w-auto pr-6 tnum";
  return (
    <span className={`inline-flex items-center gap-1 ${className}`} data-time-select>
      {name !== undefined && <input type="hidden" name={name} value={current} />}
      <select
        ref={hourRef}
        value={h}
        onChange={(e) => onHour(e.target.value)}
        required={required}
        disabled={disabled}
        className={sel}
        aria-label={`${label} (時)`}
        aria-invalid={ariaInvalid || tooEarly || undefined}
      >
        <option value="">{placeholder}</option>
        {hours.map((x) => (
          <option key={x} value={x}>
            {Number(x)}
          </option>
        ))}
      </select>
      <span className="text-ink-3">時</span>
      <select value={m} onChange={(e) => onMinute(e.target.value)} disabled={disabled || !h} className={sel} aria-label={`${label} (分)`}>
        {!h && <option value="">{placeholder}</option>}
        {minutes.map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </select>
      <span className="text-ink-3">分</span>
    </span>
  );
}
