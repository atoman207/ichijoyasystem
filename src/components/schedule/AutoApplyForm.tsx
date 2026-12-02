"use client";

import { useEffect, useRef, useTransition, type FocusEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";

/**
 * 予定表の絞り込みのフォーム (お客様のご要望 2026-12-01「■3」: カレンダーから日付を選んだら「表示」を押さずに、すぐその日の予定表へ)。
 * - 日付: カレンダー (日付の選択の画面) で選んだらすぐ移る。キーボードで打っているあいだは、打ち終わってから (1.2 秒) 移る
 *   (年の 4 桁を 1 文字ずつ打つと途中で「0002 年」「202701 年」などの日付になるため。移るのは 2000〜2099 年の正しい日付だけで、
 *   打っている途中の日付になったら待っていた移動も取りやめる)。欄から離れたら・Enter ですぐ
 * - 担当者・種別・重複のみ: 選んだらすぐ移る
 * - Enter・「表示」(画面には出さない。読み上げとキーボードのため残す) でも移る
 * 移るのは画面の中の移動 (router.push)。空の値は URL に入れない (予定表の link() と同じ形)
 */
export function AutoApplyForm({ action, className, label, children, testId = "schedule-filter" }: { action: string; className?: string; label: string; children: ReactNode; testId?: string }) {
  const router = useRouter();
  const ref = useRef<HTMLFormElement>(null);
  const typedAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // 月の欄 (現金出納帳。type = month) も日付と同じ扱い
  const isDate = (el: EventTarget | null): el is HTMLInputElement => el instanceof HTMLInputElement && (el.type === "date" || el.type === "month");
  const okDate = (v: string) => {
    const m = v.match(/^(\d{4})-\d{2}(-\d{2})?$/);
    return Boolean(m && Number(m[1]) >= 2000 && Number(m[1]) <= 2099);
  };

  const go = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const f = ref.current;
    if (!f) return;
    // 打っている途中の日付 (「202701-08-21」など) では移らない
    const day = f.querySelector<HTMLInputElement>('input[type="date"], input[type="month"]');
    if (day && day.value && !okDate(day.value)) return;
    const q = new URLSearchParams();
    for (const [k, v] of new FormData(f)) if (typeof v === "string" && v) q.set(k, v);
    const url = `${action}?${q.toString()}`;
    if (url === `${window.location.pathname}${window.location.search}`) return;
    startTransition(() => router.push(url));
  };

  const onChange = (e: FormEvent<HTMLFormElement>) => {
    const el = e.target;
    if (isDate(el)) {
      // 待っていた移動は取りやめ、今の値で決め直す (途中の日付の古い移動が遅れて動かないように)
      window.clearTimeout(timer.current);
      timer.current = undefined;
      if (!okDate(el.value)) return;
      // キーボードで打っている (直前にキーを押した) ときは打ち終わるのを待つ。カレンダーで選んだときはすぐ
      if (Date.now() - typedAt.current < 1500) timer.current = window.setTimeout(go, 1200);
      else go();
      return;
    }
    if (el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && el.type === "checkbox")) go();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (isDate(e.target) && e.key !== "Enter" && e.key !== "Tab") typedAt.current = Date.now();
  };

  const onBlur = (e: FocusEvent<HTMLFormElement>) => {
    // 日付を打ち終えて欄を離れたら、待たずに移る
    if (isDate(e.target) && timer.current !== undefined && okDate(e.target.value)) go();
  };

  return (
    <form
      ref={ref}
      method="get"
      action={action}
      className={className}
      aria-label={label}
      aria-busy={pending || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        go();
      }}
      onChange={onChange}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      data-testid={testId}
    >
      {children}
      {pending && (
        <span className="text-xs text-ink-3" role="status">
          表示しています…
        </span>
      )}
    </form>
  );
}
