import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { armTrial, countsText, planCounts, planTrialReset, trialConfig, trialCutoff } from "@/lib/hr/trial-reset";

/**
 * 開発担当用の手直し (/api/cron/data-fix。お客様のご連絡 2026-12-10)
 * - attendance-trial: 勤怠の確認の期間の最後の日を決める (?until=YYYY-MM-DD。src/lib/hr/trial-reset.ts)。期間の翌日 0:00 (日本時間) に
 *   確認の期間の打刻・申請を消す (/api/cron/attendance-trial・打刻端末・画面の 1 分ごとの確認)。消去のあとは変えない。
 *   既定は確認だけ (今消すとしたら何件か・残すもの) → apply=1 で決める
 */
export async function attendanceTrialFix(url: URL) {
  const until = url.searchParams.get("until") ?? "";
  const db0 = await syncDb();
  const cur = trialConfig(db0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return NextResponse.json({ error: "until (YYYY-MM-DD) を指定してください", current: cur ?? null }, { status: 400 });
  const plan = planTrialReset(db0, until);
  const counts = planCounts(plan);
  const view = { until, cutoff: trialCutoff(until), current: cur ?? null, now: { ...counts, text: countsText(counts) }, keep: plan.keep };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...view });
  if (cur?.doneAt) return NextResponse.json({ ok: false, applied: false, error: `消去済みです (${cur.doneAt})`, ...view }, { status: 409 });
  await mutate((db) => {
    const at = nowIso();
    armTrial(db, until, SYSTEM_USER, at);
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "setting", entityId: "attendance_trial", entityLabel: "勤怠の確認の期間", summary: `勤怠の確認の期間を 〜${until} に設定 (${trialCutoff(until)} に確認の期間の打刻・申請を消去。移行した有給・振休の残日数と設定は残す)`, changes: [{ field: "until", before: cur?.until ?? null, after: until }] });
  });
  return NextResponse.json({ ok: true, applied: true, ...view, at: nowIso() });
}
