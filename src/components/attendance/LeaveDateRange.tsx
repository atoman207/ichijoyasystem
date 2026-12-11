"use client";

import { useState } from "react";
import { Field, Input } from "@/components/ui";
import { shiftEndDate } from "@/lib/hr/date-range";

/**
 * 休暇の日付の変更の「新しい日付」と「終了日」(お客様のご要望 2026-12-11「■5」)。
 * 複数日の休暇で開始日を動かしたときは、終了日も同じ日数だけ動かす (日数を保つ)。終了日を手で直したあとは動かさない。
 * 以前は元の終了日のままだったため、開始日だけを動かすと休暇の日数が変わっていた
 */
export function LeaveDateRange({ defaultStart, defaultEnd }: { defaultStart: string; defaultEnd?: string }) {
  const [start, setStart] = useState(defaultStart);
  const [end, setEnd] = useState(defaultEnd ?? "");
  const [touched, setTouched] = useState(false);
  return (
    <div className="grid grid-cols-2 gap-2">
      <Field label="新しい日付" required>
        <Input
          type="date"
          name="date"
          value={start}
          required
          onChange={(e) => {
            const next = e.target.value;
            if (!touched && defaultEnd) setEnd(shiftEndDate(defaultStart, defaultEnd, next) ?? "");
            setStart(next);
          }}
        />
      </Field>
      <Field label="終了日 (複数日)">
        <Input
          type="date"
          name="endDate"
          value={end}
          min={start || undefined}
          onChange={(e) => {
            setTouched(true);
            setEnd(e.target.value);
          }}
        />
      </Field>
    </div>
  );
}
