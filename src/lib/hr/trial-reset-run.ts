import "server-only";
import { addAudit, getDb, mutate, nowIso, syncDb } from "@/lib/db/store";
import { putObject } from "@/lib/storage";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { attendanceTablesReady } from "./tables";
import { applyTrialReset, countsText, planTrialReset, trialConfig, trialCutoff, trialDue, type TrialResetCounts, type TrialResetPlan } from "./trial-reset";

/**
 * 勤怠の確認の期間の記録の消去を動かす (src/lib/hr/trial-reset.ts)。
 * きっかけ: ① 定期処理 /api/cron/attendance-trial (ichijoya の crontab。期間の翌日 0:00) ② 打刻端末の画面 (打刻の前・20 秒ごとの読み直し)
 * ③ 画面の 1 分ごとの /api/notifications/summary。どれでも、期間が過ぎて消していなければ 1 回だけ消す (先に控えを書けなければ消さない)
 */

export interface TrialRunResult {
  ran: boolean;
  reason?: string;
  counts?: TrialResetCounts;
  backupKey?: string;
}

const rowsOf = (p: TrialResetPlan) => ({ until: p.until, cutoff: p.cutoff, attendanceDays: p.days, attendanceRequests: p.requests, leaveRequests: p.leaves, holidayWorks: p.works, schedule: p.events, attendanceMonths: p.months, attendanceLines: p.lines });

let running: Promise<TrialRunResult> | null = null;

export async function runTrialReset(now = new Date(), actor = SYSTEM_USER): Promise<TrialRunResult> {
  if (running) return running;
  running = (async (): Promise<TrialRunResult> => {
    await syncDb();
    if (!attendanceTablesReady()) return { ran: false, reason: "勤怠の表がありません" };
    const db0 = getDb();
    const cfg = trialConfig(db0);
    if (!cfg) return { ran: false, reason: "確認の期間が決まっていません" };
    if (cfg.doneAt) return { ran: false, reason: `消去済み (${cfg.doneAt})` };
    if (!trialDue(db0, now)) return { ran: false, reason: `まだ期間中です (${trialCutoff(cfg.until)} から消去)` };
    // 先に控えを書く (書けなければ消さない)
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const backupKey = `imports/attendance-trial/${stamp}.json`;
    await putObject(backupKey, Buffer.from(JSON.stringify(rowsOf(planTrialReset(db0, cfg.until)), null, 1)));
    const holder: { plan?: TrialResetPlan } = {};
    const counts = await mutate((db) => {
      const c = trialConfig(db);
      if (!c || c.doneAt) return null;
      const plan = planTrialReset(db, c.until);
      holder.plan = plan;
      const at = nowIso();
      const out = applyTrialReset(db, plan, actor, at, backupKey);
      addAudit(db, { userId: actor, action: "delete", entity: "attendance_trial", entityId: "attendance_trial", entityLabel: `勤怠の確認の期間 (〜${c.until})`, summary: `確認の期間 (〜${c.until}) の勤怠の記録を消去 (${countsText(out)})。移行した有給・振休の残日数と設定は残す。控え ${backupKey}` });
      return out;
    });
    if (!counts) return { ran: false, reason: "ほかの処理が先に消去しました" };
    // 実際に消した行の控え (先の控えのあとに増えた行も含む)
    if (holder.plan) await putObject(backupKey.replace(/\.json$/, "-final.json"), Buffer.from(JSON.stringify(rowsOf(holder.plan), null, 1))).catch(() => undefined);
    return { ran: true, counts, backupKey };
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

/** 期間が過ぎていれば消す (打刻の前に呼ぶ。期間が決まっていない・消去済みならすぐ戻る) */
export async function runTrialResetIfDue(now = new Date()): Promise<void> {
  const db = getDb();
  if (!trialDue(db, now)) return;
  await runTrialReset(now).catch((e) => console.error("[attendance-trial]", e));
}

let lastTrigger = 0;
/** 応答を待たずに確かめる (1 分に 1 回まで) */
export function triggerTrialReset(): void {
  const t = Date.now();
  if (t - lastTrigger < 60_000) return;
  lastTrigger = t;
  if (!trialDue(getDb(), new Date())) return;
  void runTrialReset().catch((e) => console.error("[attendance-trial]", e));
}
