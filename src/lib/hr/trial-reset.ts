import type { AppSetting, AttendanceDay, AttendanceLine, AttendanceMonth, AttendanceRequest, Database, HolidayWork, LeaveRequest, ScheduleEvent } from "@/lib/db/types";
import { attendancePeriod } from "./timecard";
import { shiftDays } from "./leave";

/**
 * 勤怠の運用の確認の期間と、期間の終わりの記録の消去 (お客様のご要望 2026-12-10「■7」: 12/20 までは確認の期間、12/21 から本番。
 * 確認の期間の打刻・申請はすべて消し、移行した有給・振休の残日数と各種の設定は残す)
 * ------------------------------------------------------------
 * - 期間は settings の id = attendance_trial (until = 最後の日)。開発担当が /api/cron/data-fix?task=attendance-trial で決める (日付をコードに書かない)。
 *   決めていなければ何もしない
 * - 消すのは until の翌日 0:00 (日本時間) より前の記録だけ:
 *   打刻 (attendance_days の until までの日)・打刻修正と休日出勤の申請・休暇の申請 (以前の勤怠システムから引き継いだ休暇 source = import は残す)・
 *   休日出勤 (kind = work。切り替え時点の振休の残 opening は残す)・その申請の承認で予定表に入れた「休暇」「休日出勤」の予定・
 *   確認の期間の打刻から作った下書きの勤務表 (取り込んだ表・確定した表は残す)
 * - 残すもの: 有給の付与 (移行した残日数を含む)・振休の残 (opening)・引き継いだ休暇・打刻端末・勤怠と有給の設定・変則勤務・社員ごとの設定・変更履歴
 * - 1 回だけ (doneAt)。消す前の行は控え (imports/attendance-trial/) に残す (trial-reset-run.ts)
 */

export const ATTENDANCE_TRIAL_ID = "attendance_trial";

export interface TrialResetCounts {
  attendanceDays: number;
  attendanceRequests: number;
  leaveRequests: number;
  holidayWorks: number;
  events: number;
  months: number;
  lines: number;
}

export interface TrialConfig {
  /** 確認の期間の最後の日 (YYYY-MM-DD。この日まで) */
  until: string;
  armedBy: string;
  armedAt: string;
  doneAt?: string;
  doneBy?: string;
  result?: TrialResetCounts & { backupKey?: string };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function trialConfig(db: Pick<Database, "settings">): TrialConfig | undefined {
  const v = db.settings.find((s) => s.id === ATTENDANCE_TRIAL_ID)?.value as Partial<TrialConfig> | undefined;
  if (!v || typeof v !== "object" || typeof v.until !== "string" || !DATE_RE.test(v.until)) return undefined;
  return v as TrialConfig;
}

/** 確認の期間の終わり = until の翌日 0:00 (日本時間) の ISO の時刻 */
export function trialCutoff(until: string): string {
  return new Date(`${shiftDays(until, 1)}T00:00:00+09:00`).toISOString();
}

/** 画面に出す確認の期間のお知らせ (期間中で、まだ消去していないとき) */
export function trialNotice(db: Pick<Database, "settings">, today: string): { until: string; startsOn: string } | undefined {
  const c = trialConfig(db);
  if (!c || c.doneAt || today > c.until) return undefined;
  return { until: c.until, startsOn: shiftDays(c.until, 1) };
}

/** 消去する時か (期間が過ぎて、まだ消していない) */
export function trialDue(db: Pick<Database, "settings">, now: Date): boolean {
  const c = trialConfig(db);
  return Boolean(c && !c.doneAt && now.toISOString() >= trialCutoff(c.until));
}

/** 期間を決める (消去のあとは変えない) */
export function armTrial(db: Pick<Database, "settings">, until: string, actorId: string, now: string): AppSetting {
  if (!DATE_RE.test(until)) throw new Error("until は YYYY-MM-DD で指定してください。");
  const cur = trialConfig(db);
  if (cur?.doneAt) throw new Error(`確認の期間の記録は ${cur.doneAt} に消去済みです。`);
  const value: TrialConfig = { until, armedBy: actorId, armedAt: now };
  const row = db.settings.find((s) => s.id === ATTENDANCE_TRIAL_ID);
  if (row) {
    row.value = value as unknown as AppSetting["value"];
    row.updatedAt = now;
    return row;
  }
  const fresh = { id: ATTENDANCE_TRIAL_ID, value, updatedAt: now } as unknown as AppSetting;
  db.settings.push(fresh);
  return fresh;
}

export interface TrialResetPlan {
  until: string;
  cutoff: string;
  days: AttendanceDay[];
  requests: AttendanceRequest[];
  leaves: LeaveRequest[];
  works: HolidayWork[];
  events: ScheduleEvent[];
  months: AttendanceMonth[];
  lines: AttendanceLine[];
  /** 残すもの (件数) */
  keep: { leaveImports: number; grants: number; openingWorks: number; months: number; laterDays: number };
}

type ResetDb = Pick<Database, "settings" | "attendanceDays" | "attendanceRequests" | "leaveRequests" | "holidayWorks" | "schedule" | "attendanceMonths" | "attendanceLines" | "leaveGrants">;

const before = (iso: string | undefined, cutoff: string) => Boolean(iso) && new Date(iso!).toISOString() < cutoff;

export function planTrialReset(db: ResetDb, until: string): TrialResetPlan {
  const cutoff = trialCutoff(until);
  const days = db.attendanceDays.filter((d) => d.date <= until);
  const requests = db.attendanceRequests.filter((r) => before(r.requestedAt, cutoff));
  const leaves = db.leaveRequests.filter((r) => r.source !== "import" && before(r.requestedAt, cutoff));
  const works = db.holidayWorks.filter((w) => w.kind === "work" && before(w.createdAt, cutoff));
  const eventIds = new Set([...requests, ...leaves].map((r) => r.eventId).filter((x): x is string => Boolean(x)));
  const events = db.schedule.filter((e) => eventIds.has(e.id));
  // 確認の期間の打刻から作った下書きの勤務表 (取り込んだ表 = sourceLabel あり・確定した表は残す)
  const months = db.attendanceMonths.filter((m) => m.status === "draft" && !m.sourceLabel && attendancePeriod(db, m.yearMonth).to <= until);
  const monthIds = new Set(months.map((m) => m.id));
  const lines = db.attendanceLines.filter((l) => monthIds.has(l.monthId));
  return {
    until,
    cutoff,
    days,
    requests,
    leaves,
    works,
    events,
    months,
    lines,
    keep: {
      leaveImports: db.leaveRequests.filter((r) => r.source === "import").length,
      grants: db.leaveGrants.length,
      openingWorks: db.holidayWorks.filter((w) => w.kind === "opening").length,
      months: db.attendanceMonths.length - months.length,
      laterDays: db.attendanceDays.length - days.length,
    },
  };
}

export function planCounts(p: TrialResetPlan): TrialResetCounts {
  return { attendanceDays: p.days.length, attendanceRequests: p.requests.length, leaveRequests: p.leaves.length, holidayWorks: p.works.length, events: p.events.length, months: p.months.length, lines: p.lines.length };
}

/** 消す (同じ mutate の中で planTrialReset を作り直して渡す)。期間の設定に済みの印を付ける */
export function applyTrialReset(db: ResetDb, plan: TrialResetPlan, actorId: string, now: string, backupKey?: string): TrialResetCounts {
  const drop = <T extends { id: string }>(rows: T[], gone: { id: string }[]) => {
    const ids = new Set(gone.map((g) => g.id));
    for (let i = rows.length - 1; i >= 0; i--) if (ids.has(rows[i].id)) rows.splice(i, 1);
  };
  drop(db.attendanceDays, plan.days);
  drop(db.attendanceRequests, plan.requests);
  drop(db.leaveRequests, plan.leaves);
  drop(db.holidayWorks, plan.works);
  drop(db.schedule, plan.events);
  drop(db.attendanceLines, plan.lines);
  drop(db.attendanceMonths, plan.months);
  const counts = planCounts(plan);
  const row = db.settings.find((s) => s.id === ATTENDANCE_TRIAL_ID);
  if (row) {
    const cur = row.value as unknown as TrialConfig;
    row.value = { ...cur, doneAt: now, doneBy: actorId, result: { ...counts, ...(backupKey ? { backupKey } : {}) } } as unknown as AppSetting["value"];
    row.updatedAt = now;
  }
  return counts;
}

export function countsText(c: TrialResetCounts): string {
  return `打刻 ${c.attendanceDays} 日分・打刻修正と休日出勤の申請 ${c.attendanceRequests} 件・休暇の申請 ${c.leaveRequests} 件・休日出勤 ${c.holidayWorks} 件・予定表の休暇と休日出勤 ${c.events} 件・下書きの勤務表 ${c.months} か月 (${c.lines} 行)`;
}
