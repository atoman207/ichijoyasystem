import "server-only";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { AttendanceMonth, Database } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { sendAndRecord } from "@/lib/notify/send";
import { toDateKey } from "@/lib/format";
import { applyBuiltMonth, buildAttendanceMonth, mailDraft } from "./attendance-build";
import { attendanceFileName, attendanceXlsx } from "./attendance-xlsx";
import { attendanceMonthOf, attendancePeriod, attendanceSettings, shiftMonth } from "./timecard";
import { attendanceTablesReady } from "./tables";
import { shiftDays } from "./leave";

/**
 * 締めのあとの自動化 (お客様のご要望 2026-12-01「■6 毎月の勤怠締めから労務士への勤務表提出までを自動化」)
 * ------------------------------------------------------------
 * - 締めの翌日 (21 日) から 9 日間: 締めた月の勤務表を打刻・休暇・インセンティブから自動で作る (設定 auto.build)。打刻・申請が直されたら作り直す。
 *   人が作り直した・直した勤務表 (updatedBy が社員) と確定した勤務表には触らない
 * - 確かめること (打刻漏れ・承認待ち・手入力の社員など) が 1 件もなく、設定 auto.send がオンのときだけ、自動で確定して労務士へメールで送る (既定オフ)
 * きっかけは画面の 1 分ごとの /api/notifications/summary (10 分に 1 回まで)。失敗しても画面には影響させない
 */

const WINDOW_DAYS = 9;
const THROTTLE_MS = 10 * 60_000;
const state = { last: 0, running: false };

/** 自動で作る月 (締めの翌日から 9 日間だけ) */
export function autoMonth(db: Pick<Database, "settings">, today: string): string | undefined {
  const s = attendanceSettings(db);
  if (!s.startDate) return undefined;
  const ym = shiftMonth(attendanceMonthOf(db, today), -1);
  const { to } = attendancePeriod(db, ym);
  if (to >= today || today > shiftDays(to, WINDOW_DAYS) || s.startDate > to) return undefined;
  return ym;
}

/** 期間の打刻・申請・休暇の、いちばん新しい変更の日時 */
function lastChange(db: Database, from: string, to: string): string {
  const inRange = (d: string) => d >= from && d <= to;
  let t = "";
  const bump = (v?: string) => {
    if (v && v > t) t = v;
  };
  for (const r of db.attendanceDays) if (inRange(r.date)) bump(r.updatedAt);
  for (const r of db.attendanceRequests) if (inRange(r.date)) bump(r.updatedAt);
  for (const r of db.leaveRequests) if (r.dates.some(inRange)) bump(r.updatedAt);
  for (const w of db.holidayWorks) if (inRange(w.date)) bump(w.updatedAt ?? w.createdAt);
  for (const x of db.settings) if (x.id === "attendance_settings" || x.id === "attendance_special") bump(x.updatedAt);
  return t;
}

export interface AutoResult {
  month?: string;
  built?: boolean;
  sent?: boolean;
  warnings?: number;
}

export async function runAttendanceAuto(now = new Date()): Promise<AutoResult> {
  if (!attendanceTablesReady()) return {};
  const today = toDateKey(now);
  const db = getDb();
  const s = attendanceSettings(db);
  const ym = autoMonth(db, today);
  if (!ym || !s.auto.build) return {};
  const cur = db.attendanceMonths.find((m) => m.yearMonth === ym);
  if (cur && (cur.status !== "draft" || cur.updatedBy !== SYSTEM_USER)) return { month: ym };
  const { from, to } = attendancePeriod(db, ym);
  let built = false;
  if (!cur || toDateKey(new Date(cur.updatedAt)) < today || lastChange(db, from, to) > cur.updatedAt) {
    await mutate((d) => {
      const m = d.attendanceMonths.find((x) => x.yearMonth === ym);
      if (m && (m.status !== "draft" || m.updatedBy !== SYSTEM_USER)) return;
      const b = buildAttendanceMonth(d, ym, today);
      const first = !m;
      applyBuiltMonth(d, b, { userId: SYSTEM_USER, now: nowIso(), makeId: newId });
      built = true;
      if (first) addAudit(d, { userId: SYSTEM_USER, action: "create", entity: "attendance_month", entityId: ym, entityLabel: ym, summary: `勤務表 ${ym} を自動で作成 (確かめること ${b.warnings.length} 件)` });
    });
  }
  const warnings = buildAttendanceMonth(getDb(), ym, today).warnings.length;
  if (warnings || !s.auto.send || !s.sharoushi.to || s.startDate > from || now.getHours() < 9) return { month: ym, built, warnings };
  return { month: ym, built, warnings, sent: await sendAuto(ym) };
}

/** 確定して労務士へ送る (確かめることがないときだけ。送れなければ確定のまま、送信の記録に失敗を残す) */
async function sendAuto(ym: string): Promise<boolean> {
  const ready = await mutate((d) => {
    const m = d.attendanceMonths.find((x) => x.yearMonth === ym);
    if (!m || m.status !== "draft" || m.updatedBy !== SYSTEM_USER) return undefined;
    m.status = "final";
    m.finalizedBy = SYSTEM_USER;
    m.finalizedAt = nowIso();
    m.updatedAt = nowIso();
    addAudit(d, { userId: SYSTEM_USER, action: "status", entity: "attendance_month", entityId: m.id, entityLabel: ym, summary: `勤務表 ${ym} を自動で確定 (確かめることがないため)`, changes: [{ field: "status", before: "draft", after: "final" }] });
    return m.id;
  });
  if (!ready) return false;
  const db = getDb();
  const month = db.attendanceMonths.find((m) => m.id === ready) as AttendanceMonth;
  const s = attendanceSettings(db);
  const mail = mailDraft(db, ym);
  const to = s.sharoushi.to.split(/[,、\s]+/).filter(Boolean);
  const attachments = [{ filename: attendanceFileName(month), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", base64: attendanceXlsx(db, month).toString("base64") }];
  const deliveries = await sendAndRecord(to.map((addr) => ({ channel: "email" as const, to: addr, toLabel: s.sharoushi.name || addr, subject: mail.subject, body: mail.body, attachments, purpose: "document" as const })), SYSTEM_USER);
  const sent = deliveries.filter((x) => x.status === "sent");
  await mutate((d) => {
    const m = d.attendanceMonths.find((x) => x.id === ready);
    if (!m) return;
    if (sent.length) {
      m.sentAt = nowIso();
      m.sentBy = SYSTEM_USER;
      m.sentTo = to.join(", ");
    }
    m.deliveryIds = [...(m.deliveryIds ?? []), ...deliveries.map((x) => x.id)].slice(-20);
    m.updatedAt = nowIso();
    addAudit(d, { userId: SYSTEM_USER, action: "update", entity: "attendance_month", entityId: m.id, entityLabel: ym, summary: sent.length ? `勤務表 ${ym} を労務士へ自動で送信 (${to.join(", ")})` : `勤務表 ${ym} の自動の送信に失敗 (${deliveries.map((x) => x.status).join("・")})` });
  });
  return sent.length > 0;
}

/** 画面の 1 分ごとの読み込みから呼ぶ (10 分に 1 回まで・応答は待たない) */
export function triggerAttendanceAuto(): void {
  const t = Date.now();
  if (state.running || t - state.last < THROTTLE_MS) return;
  state.last = t;
  state.running = true;
  runAttendanceAuto()
    .catch((err) => console.warn("[attendance-auto] failed:", (err as Error).message))
    .finally(() => {
      state.running = false;
    });
}

/** 本部・管理者に知らせる、自動で作った勤務表 (まだ確定していない・送れなかった) */
export function attendanceTodo(db: Database, today: string): { month: AttendanceMonth; warnings: number; failed: boolean } | undefined {
  const m = [...db.attendanceMonths].filter((x) => x.updatedBy === SYSTEM_USER || x.finalizedBy === SYSTEM_USER).sort((a, b) => b.yearMonth.localeCompare(a.yearMonth))[0];
  if (!m || m.sentAt || attendancePeriod(db, m.yearMonth).to >= today || shiftDays(attendancePeriod(db, m.yearMonth).to, 40) < today) return undefined;
  if (m.status === "final" && m.finalizedBy !== SYSTEM_USER) return undefined;
  const warnings = db.attendanceLines.filter((l) => l.monthId === m.id).reduce((t, l) => t + (l.calc?.warnings.length ?? 0), 0);
  return { month: m, warnings, failed: m.status === "final" && !m.sentAt };
}
