"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { stampSelf, undoSelfStamp } from "@/lib/actions/timecard";
import { toast } from "@/components/ui/toast";
import { PunchToggleButton, nextPunch, useRemaining, type PunchKind } from "./PunchToggleButton";

/**
 * 勤怠 → 打刻 のボタン (お客様のご要望 2026-12-17「■10」)。ボタンは 1 つ: 出勤前は「出勤」、出勤後は「退勤」。
 * 打刻のあと 10 秒間は同じボタンが「取り消す」になり、もう一度押すと直前の打刻を取り消す (src/lib/actions/timecard.ts の stampSelf / undoSelfStamp)
 */
const RESTAMP_UNDO_MS = 10_000;

export function StampToggle({ clockIn, clockOut, ready }: { clockIn?: string; clockOut?: string; ready: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [just, setJust] = useState<{ kind: PunchKind; until: number } | null>(null);
  // 打刻した直後は、画面の読み直しを待たずにボタンの状態を進める (読み直したら画面の値を使う)
  const [local, setLocal] = useState<{ clockIn?: string; clockOut?: string } | null>(null);
  const [seen, setSeen] = useState({ clockIn, clockOut });
  if (seen.clockIn !== clockIn || seen.clockOut !== clockOut) {
    // 画面を読み直した (サーバーの値が変わった) → その値を使う
    setSeen({ clockIn, clockOut });
    setLocal(null);
  }
  const remaining = useRemaining(just?.until ?? null);
  const cur = local ?? { clockIn, clockOut };
  const recent = just && remaining > 0 ? just.kind : null;

  const press = (kind: PunchKind, undo: boolean) =>
    start(async () => {
      const r = undo ? await undoSelfStamp(kind) : await stampSelf(kind);
      if (!r.ok) {
        toast.error(r.message);
        router.refresh();
        return;
      }
      toast.success(r.message);
      if (undo) {
        setJust(null);
        setLocal({ ...cur, [kind === "in" ? "clockIn" : "clockOut"]: undefined });
      } else {
        setJust({ kind, until: Date.now() + RESTAMP_UNDO_MS });
        setLocal({ ...cur, [kind === "in" ? "clockIn" : "clockOut"]: "now" });
      }
      router.refresh();
    });

  return (
    <div className="w-full max-w-md">
      <PunchToggleButton next={nextPunch(cur.clockIn, cur.clockOut)} recent={recent} remaining={remaining} busy={pending} disabled={!ready} onPress={press} size="md" testId="stamp-toggle" />
    </div>
  );
}
