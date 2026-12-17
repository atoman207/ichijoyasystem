"use client";

import { useEffect, useState } from "react";
import { Check, LogIn, LogOut, RefreshCw, Undo2 } from "lucide-react";

/**
 * 打刻のボタン 1 つ (お客様のご要望 2026-12-17「■10」: 出勤ボタンと退勤ボタンが並ぶと押し間違えるため)。
 * 出勤前は「出勤」、出勤後は「退勤」。打刻のあと 10 秒間は同じ場所が「取り消す」になり、もう一度押すと直前の打刻を取り消す。
 * 打刻端末の画面 (PunchBoard) と 勤怠 → 打刻 (StampToggle) で共通
 */

export type PunchKind = "in" | "out";

/** 今の打刻の状態から、次に押すボタン (出勤 → 退勤 → なし) */
export function nextPunch(clockIn?: string | null, clockOut?: string | null): PunchKind | null {
  if (!clockIn) return "in";
  if (!clockOut) return "out";
  return null;
}

/** 打刻したあとの「取り消せる」時間の残り (秒)。過ぎたら 0 */
export function useRemaining(until: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 250);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [until]);
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
}

const LABEL: Record<PunchKind, string> = { in: "出勤", out: "退勤" };

export function PunchToggleButton({
  next,
  recent,
  remaining,
  busy,
  disabled,
  onPress,
  size = "lg",
  testId = "punch-toggle",
}: {
  next: PunchKind | null;
  /** 直前に押した打刻 (10 秒のあいだ。このときボタンは「取り消す」) */
  recent: PunchKind | null;
  remaining: number;
  busy: boolean;
  disabled?: boolean;
  onPress: (kind: PunchKind, undo: boolean) => void;
  size?: "lg" | "md";
  testId?: string;
}) {
  const h = size === "lg" ? "h-32 text-3xl [&>svg]:h-9 [&>svg]:w-9" : "h-24 text-2xl [&>svg]:h-7 [&>svg]:w-7";
  const base = `inline-flex w-full flex-col items-center justify-center gap-1 rounded-2xl font-semibold shadow-card transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-accent/25 disabled:cursor-not-allowed disabled:opacity-40 ${h}`;
  if (recent && remaining > 0) {
    return (
      <button type="button" onClick={() => onPress(recent, true)} disabled={busy || disabled} className={`${base} border-2 border-warn bg-warn-soft text-warn-ink hover:bg-warn-soft/70`} data-testid={testId} data-state="undo" aria-live="polite">
        <span className="inline-flex items-center gap-2">
          {busy ? <RefreshCw className="animate-spin" aria-hidden /> : <Check aria-hidden />} {LABEL[recent]}しました
        </span>
        <span className="inline-flex items-center gap-1.5 text-base font-medium">
          <Undo2 className="h-5 w-5" aria-hidden /> 押し間違いなら、もう一度押すと取り消します (あと {remaining} 秒)
        </span>
      </button>
    );
  }
  if (!next) {
    return (
      <button type="button" disabled className={`${base} border border-line bg-subtle text-ink-2`} data-testid={testId} data-state="done">
        本日は退勤済みです
      </button>
    );
  }
  const Icon = next === "in" ? LogIn : LogOut;
  return (
    <button type="button" onClick={() => onPress(next, false)} disabled={busy || disabled} className={`${base} ${next === "in" ? "bg-accent text-white hover:bg-accent-hover" : "bg-[#0f766e] text-white hover:bg-[#115e59]"}`} data-testid={testId} data-state={next}>
      <span className="inline-flex items-center gap-2">
        {busy ? <RefreshCw className="animate-spin" aria-hidden /> : <Icon aria-hidden />} {LABEL[next]}
      </span>
      <span className="text-sm font-medium opacity-90">{next === "in" ? "まだ出勤していません" : "出勤中です。帰るときに押します"}</span>
    </button>
  );
}
