"use client";

import { useEffect, useRef, useState } from "react";
import { Field, Input, Select } from "@/components/ui";

/**
 * 休日出勤の申請・登録の「振休を取る日」(お客様のご要望 2026-12-11「■7」: 振休の上限 3 日)。
 * 取る日の決まっていない振休 (未取得・申請中の休日出勤を含む) がこの休日出勤を足しても上限以内なら入力はいらない
 * (前取りなどで決めたいときだけ開く)。上限を超えるときだけ「振休を取る日」を必須にする。判定は画面で自動。
 * サーバーも同じ判定で断る (src/lib/hr/apply.ts の assertCompLimit)。
 * 同じフォームの slot (終日・午前・午後) と userId (社員を選ぶフォーム) を読む。
 */
export function CompDateGate({ untaken, byUser, limit, require, except, showDays = true, defaultDate = "", defaultSlot = "", testId = "comp-gate" }: {
  /** 取る日の決まっていない振休の日数 (この休日出勤を足す前) */
  untaken?: number;
  /** 社員を選ぶフォームのときは社員ごとの日数 */
  byUser?: Record<string, number>;
  limit: number;
  /** 上限を超えるときは取る日が必須 (設定 compOver = require) */
  require: boolean;
  /** 管理者: 例外として取る日を決めずに登録できる */
  except: boolean;
  /** 日数を出す (残日数を見られる人 = 本人・本部・管理者。店長が代わりに申請するときは、いるかどうかだけ) */
  showDays?: boolean;
  /** 日付の変更のときの、今の振休を取る日 */
  defaultDate?: string;
  defaultSlot?: string;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState("day");
  const [userId, setUserId] = useState("");
  const [compSlot, setCompSlot] = useState(defaultSlot);
  const [compDate, setCompDate] = useState(defaultDate);
  const [exception, setException] = useState("");
  const [open, setOpen] = useState(Boolean(defaultDate));

  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const read = () => {
      const s = form.elements.namedItem("slot");
      if (s instanceof HTMLSelectElement || s instanceof HTMLInputElement) setSlot(s.value || "day");
      const u = form.elements.namedItem("userId");
      if (u instanceof HTMLSelectElement || u instanceof HTMLInputElement) setUserId(u.value);
    };
    read();
    form.addEventListener("change", read);
    form.addEventListener("input", read);
    return () => {
      form.removeEventListener("change", read);
      form.removeEventListener("input", read);
    };
  }, []);

  const base = byUser ? (userId ? byUser[userId] ?? 0 : undefined) : untaken ?? 0;
  const workDays = slot === "day" ? 1 : 0.5;
  const after = base === undefined ? undefined : base + workDays;
  const over = after !== undefined && after > limit;
  const compDays = compDate ? ((compSlot || slot) === "day" ? 1 : 0.5) : 0;
  const stillOver = over && compDate && after! - compDays > limit;
  const show = over || open;
  const needed = over && require && !(except && exception.trim());
  const days = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} 日`;

  return (
    <div ref={ref} className="space-y-2" data-testid={testId} data-over={over ? "1" : "0"}>
      {after === undefined ? (
        <p className="text-[11px] text-ink-3">社員を選ぶと、振休を取る日がいるかを表示します (取る日の決まっていない振休が {days(limit)} を超えるときだけ必要です)。</p>
      ) : over ? (
        <p className={`rounded-md px-2 py-1.5 text-xs ${require ? "bg-warn-soft text-warn-ink" : "bg-canvas text-ink-2"}`} data-testid={`${testId}-over`}>
          この休日出勤で、取る日の決まっていない振休が{showDays ? ` ${days(after)} になり、` : ""}上限 {days(limit)} を超えます。
          {require ? "振休を取る日を入れてください (入れないと申請できません)。" : "振休を取る日を決めておくことをおすすめします。"}
        </p>
      ) : (
        <p className="text-[11px] text-ink-3" data-testid={`${testId}-ok`}>
          取る日の決まっていない振休は、この休日出勤を足して{showDays ? ` ${days(after)} ` : ""}(上限 {days(limit)} 以内) なので、振休を取る日の入力はいりません。
          {!open && (
            <>
              {" "}
              <button type="button" className="text-accent hover:underline" onClick={() => setOpen(true)} data-testid={`${testId}-open`}>
                振休を取る日を決めて申請する (前取りなど)
              </button>
            </>
          )}
        </p>
      )}
      {show && (
        <div className="grid grid-cols-2 gap-2">
          <Field label={needed ? "振休を取る日" : "振休を取る日 (任意)"} required={needed} hint="休日出勤より前の日 = 振休の前取り">
            <Input type="date" name="compDate" required={needed} value={compDate} onChange={(e) => setCompDate(e.target.value)} data-testid={`${testId}-date`} />
          </Field>
          <Field label="振休の区分">
            <Select name="compSlot" value={compSlot} onChange={(e) => setCompSlot(e.target.value)}>
              <option value="">休日出勤と同じ</option>
              <option value="day">終日</option>
              <option value="am">午前</option>
              <option value="pm">午後</option>
            </Select>
          </Field>
        </div>
      )}
      {open && !over && (
        <button type="button" className="text-[11px] text-ink-3 hover:underline" onClick={() => { setOpen(false); setCompDate(""); setCompSlot(""); }}>
          振休を取る日を決めずに申請する
        </button>
      )}
      {stillOver && <p className="text-[11px] text-warn-ink">振休を半日にすると、まだ上限を超えます。振休の区分を「終日」にしてください。</p>}
      {over && require && except && (
        <Field label="例外として認める理由 (管理者)" hint="上限を超えて、取る日を決めずに登録するときだけ">
          <Input name="exception" value={exception} onChange={(e) => setException(e.target.value)} />
        </Field>
      )}
    </div>
  );
}
