"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { getDb, mutate, syncDb } from "@/lib/db/store";
import type { Database, LeaveSlot, LeaveType, User } from "@/lib/db/types";
import { canChangeHolidayWorkDate, canChangeLeaveDate, canStampAttendance } from "@/lib/auth/permissions";
import { verifyPassword } from "@/lib/auth/password";
import { toDateKey } from "@/lib/format";
import { LeaveError, changeLeaveDate, createLeave } from "@/lib/hr/apply";
import { LEAVE_SLOT, LEAVE_STATUS, LEAVE_TYPE, compBalance, compGateForChange, compGateOf, fmtDays, fromHalves, hrSettings, liveHolidayComp, md, paidBalance, shiftDays } from "@/lib/hr/leave";
import { HM_RE, KIND_LABEL, attendanceSettings, clock, dayRecordId, dayTypeOf, minutesOnDay, punchEmployees, shiftOn } from "@/lib/hr/timecard";
import { changeHolidayWorkDate, createAttendanceRequest, requestSummary } from "@/lib/hr/timecard-apply";
import { attendanceTablesMissing, hrTablesMissing } from "@/lib/hr/tables";
import { currentPunchDevice, extendPunchCookie } from "@/lib/hr/punch-cookie";
import { touchPunchDevice } from "@/lib/hr/devices";
import { createApplyToken, passwordPrint, readApplyToken } from "@/lib/hr/punch-apply-token";
import { runTrialResetIfDue } from "@/lib/hr/trial-reset-run";
import { kpiSettings } from "@/lib/kpi-settings";
import { attendanceRequestNotices, attendanceResultNotices, leaveRequestNotices, leaveResultNotices } from "@/lib/notify/events";
import { sendAndRecord } from "@/lib/notify/send";

/**
 * 打刻端末の画面からの申請 (お客様のご要望 2026-12-10「■7」: キャスタイムのように打刻端末の画面から 有給休暇・振替休日・打刻修正・休日出勤 を申請)
 * ------------------------------------------------------------
 * 店舗の打刻端末 (/punch) で名前を押す →「申請する」→ ログインのパスワードで本人を確かめる (共用の端末のため) → 申請。
 * 申請・承認・反映は個人のスマートフォンの「勤怠」「有給・休日出勤」と同じ処理 (createLeave・createAttendanceRequest):
 * 承認の依頼・結果の知らせ、承認で予定表に「休暇」「休日出勤」、打刻修正は勤務表に反映。変更履歴には打刻端末の名前を残す。
 * パスワードの間違いが続いたら、しばらく断る (社員ごと・端末の接続元ごと)
 */

export interface ApplyRequestRow {
  id: string;
  number: string;
  label: string;
  when: string;
  status: string;
  statusLabel: string;
  /** 日付を変えられる申請 (お客様のご要望 2026-12-11「■5」): 申請の欄に入れる今の値 */
  change?: { kind: "paid" | "comp" | "special" | "holiday_work"; date: string; endDate?: string; slot: LeaveSlot; reason?: string; compDate?: string; compSlot?: LeaveSlot; clockIn?: string; clockOut?: string; approved: boolean; untaken?: number };
  /** 日付の変更の申請中・この申請が変えた元の申請 */
  note?: string;
}

export interface PunchApplyInfo {
  userId: string;
  name: string;
  today: string;
  /** 有給の残 (日)・申請中 */
  paid: { remaining: number; pending: number };
  /** 振休の残 (日)・申請中・充てられる休日出勤。untaken = 取る日の決まっていない振休 (申請中の休日出勤を含む)・limit = 上限・require = 超えるときは取る日が必須 (お客様のご要望 2026-12-11「■7」) */
  comp: { remaining: number; pending: number; open: { id: string; date: string; remaining: number }[]; untaken: number; limit: number; require: boolean };
  /** 有給は前日まで (当日・事後は不可) */
  paidNeedsAdvance: boolean;
  requests: ApplyRequestRow[];
}

export interface PunchApplyDay {
  date: string;
  clockIn?: string;
  clockOut?: string;
  breaks: { start: string; end: string }[];
  skipped: number[];
  /** 出勤日 / 休業日 */
  dayType: string;
  workday: boolean;
}

export interface PunchApplyResult {
  ok: boolean;
  message: string;
  token?: string;
  info?: PunchApplyInfo;
  day?: PunchApplyDay;
  /** 本人の確認がやり直し (期限切れ・端末の登録が外れた) */
  expired?: boolean;
}

/* ---------------- パスワードの間違いの回数 ---------------- */

const misses = new Map<string, { n: number; at: number }>();
const WINDOW = 15 * 60_000;
const MAX_USER = 5;
const MAX_IP = 20;

function over(key: string, max: number): boolean {
  const t = misses.get(key);
  return Boolean(t && Date.now() - t.at < WINDOW && t.n >= max);
}

function miss(key: string): void {
  const t = misses.get(key);
  const fresh = !t || Date.now() - t.at >= WINDOW;
  misses.set(key, { n: fresh ? 1 : t!.n + 1, at: fresh ? Date.now() : t!.at });
  if (misses.size > 2000) misses.clear();
}

async function clientIp(): Promise<string> {
  const h = await headers();
  // 接続元: nginx が付ける X-Real-IP (X-Forwarded-For の先頭は端末が書き換えられる)
  return (h.get("x-real-ip") || h.get("x-forwarded-for")?.split(",").pop() || "local").trim();
}

/* ---------------- 表示の材料 ---------------- */

const fmtWhen = (date: string, endDate: string | undefined, slot?: LeaveSlot) => `${md(date)}${endDate && endDate !== date ? `〜${md(endDate)}` : ""}${slot && slot !== "day" ? ` ${LEAVE_SLOT[slot]}` : ""}`;

function infoOf(db: Database, u: User, today: string): PunchApplyInfo {
  const paid = paidBalance(db, u.id, today);
  const comp = compBalance(db, u.id, today);
  const recent = shiftDays(today, -45);
  const leaves: (ApplyRequestRow & { at: string })[] = db.leaveRequests
    .filter((r) => r.userId === u.id && (r.status === "pending" || r.requestedAt.slice(0, 10) >= recent || r.date >= today))
    .map((r) => {
      const from = r.replacesId ? db.leaveRequests.find((x) => x.id === r.replacesId) : undefined;
      const waiting = db.leaveRequests.find((x) => x.replacesId === r.id && x.status === "pending");
      const can = !waiting && canChangeLeaveDate(u, r, today);
      return {
        id: r.id,
        number: r.number,
        label: `${LEAVE_TYPE[r.leaveType].label} (${fmtDays(r.days)})`,
        when: fmtWhen(r.date, r.endDate, r.slot),
        status: r.status,
        statusLabel: LEAVE_STATUS[r.status].label,
        at: r.requestedAt,
        ...(can ? { change: { kind: r.leaveType, date: r.date, endDate: r.endDate, slot: r.slot, reason: r.reason, approved: r.status === "approved" } } : {}),
        ...(waiting ? { note: `日付の変更を申請中 → ${fmtWhen(waiting.date, waiting.endDate, waiting.slot)} (${waiting.number})` } : from ? { note: `${fmtWhen(from.date, from.endDate, from.slot)} からの日付の変更` } : {}),
      };
    });
  const fixes: (ApplyRequestRow & { at: string })[] = db.attendanceRequests
    .filter((r) => r.userId === u.id && (r.status === "pending" || r.requestedAt.slice(0, 10) >= recent || r.date >= today))
    .map((r) => {
      const from = r.replacesId ? db.attendanceRequests.find((x) => x.id === r.replacesId) : undefined;
      const waiting = db.attendanceRequests.find((x) => x.replacesId === r.id && x.status === "pending");
      const can = !waiting && canChangeHolidayWorkDate(u, r, today);
      return {
        id: r.id,
        number: r.number,
        label: KIND_LABEL[r.kind],
        when: fmtWhen(r.date, undefined, r.slot),
        status: r.status,
        statusLabel: LEAVE_STATUS[r.status].label,
        at: r.requestedAt,
        ...(can
          ? { change: { kind: "holiday_work" as const, date: r.date, slot: r.slot ?? "day", reason: r.reason, compDate: liveHolidayComp(db, r)?.date, compSlot: liveHolidayComp(db, r)?.slot, clockIn: r.clockIn, clockOut: r.clockOut, approved: r.status === "approved", untaken: compGateForChange(db, r, true).untaken } }
          : {}),
        ...(waiting ? { note: `日付の変更を申請中 → ${md(waiting.date)} (${waiting.number})` } : from ? { note: `${md(from.date)} からの日付の変更` } : {}),
      };
    });
  return {
    userId: u.id,
    name: u.name,
    today,
    paid: { remaining: paid.remaining, pending: paid.pending },
    comp: { remaining: comp.remaining, pending: comp.pending, open: comp.open.map((w) => ({ id: w.work.id, date: w.work.date, remaining: fromHalves(w.remainingHalves) })), ...compGateOf(db, u.id, true) },
    paidNeedsAdvance: hrSettings(db).sameDayPaid === "deny",
    requests: [...leaves, ...fixes].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12).map((r) => ({ ...r, at: undefined })),
  };
}

function dayOf(db: Database, u: User, date: string): PunchApplyDay {
  const s = attendanceSettings(db);
  const shift = shiftOn(db, s, u, date, kpiSettings(db).clerkUserIds);
  const rec = db.attendanceDays.find((r) => r.id === dayRecordId(u.id, date));
  const hm = (iso?: string) => {
    const m = minutesOnDay(iso, date);
    return m === undefined ? undefined : clock(m);
  };
  const typ = dayTypeOf(db, s, date);
  return {
    date,
    clockIn: hm(rec?.clockIn),
    clockOut: hm(rec?.clockOut),
    breaks: shift.breaks.map((b) => ({ start: b.start, end: b.end })),
    skipped: rec?.skipBreaks ?? [],
    dayType: typ === "work" ? "出勤日" : "休業日",
    workday: typ === "work",
  };
}

/** 端末と本人の確認の印を確かめる */
async function who(token: string): Promise<{ user: User; device: { id: string; name: string } } | { error: PunchApplyResult }> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return { error: { ok: false, expired: true, message: "この端末は打刻端末として登録されていません。" } };
  const t = readApplyToken(token);
  const user = t ? punchEmployees(getDb()).find((u) => u.id === t.userId) : undefined;
  if (!t || !user || t.deviceId !== device.id || passwordPrint(user) !== t.print || !canStampAttendance(user)) {
    return { error: { ok: false, expired: true, message: "時間がたったため、もう一度パスワードを入れてください。" } };
  }
  return { user, device: { id: device.id, name: device.name } };
}

/* ---------------- 操作 ---------------- */

/** 本人の確認 (ログインのパスワード)。確かめたら 10 分使える印と、残日数・最近の申請を返す */
export async function openPunchApply(userId: string, password: string): Promise<PunchApplyResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return { ok: false, expired: true, message: "この端末は打刻端末として登録されていません。" };
  await runTrialResetIfDue();
  const user = punchEmployees(getDb()).find((u) => u.id === String(userId));
  if (!user || !canStampAttendance(user)) return { ok: false, message: "社員が見つかりません。画面を読み直してください。" };
  const ip = await clientIp();
  const userKey = `u:${user.id}`;
  const ipKey = `ip:${ip}`;
  if (over(userKey, MAX_USER) || over(ipKey, MAX_IP)) return { ok: false, message: "パスワードの間違いが続いたため、しばらく申請できません。15 分ほどたってから、もう一度入れてください。" };
  if (!password || !verifyPassword(user, String(password))) {
    miss(userKey);
    miss(ipKey);
    return { ok: false, message: "パスワードが違います。ログインのときと同じパスワードを入れてください。" };
  }
  misses.delete(userKey);
  const today = toDateKey(new Date());
  return { ok: true, message: "", token: createApplyToken(user.id, device.id, passwordPrint(user)), info: infoOf(getDb(), user, today), day: dayOf(getDb(), user, today) };
}

/** 打刻修正の日を選んだとき: その日の打刻とシフトの休憩 */
export async function punchApplyDay(token: string, date: string): Promise<PunchApplyResult> {
  const w = await who(token);
  if ("error" in w) return w.error;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return { ok: false, message: "日付を選んでください。" };
  return { ok: true, message: "", day: dayOf(getDb(), w.user, String(date)) };
}

export interface PunchApplyInput {
  /** special = 特別休暇 (画面の「その他」から。お客様のご要望 2026-12-11「■6」) */
  kind: "paid" | "comp" | "special" | "correction" | "holiday_work";
  date: string;
  endDate?: string;
  slot?: LeaveSlot;
  reason?: string;
  holidayWorkId?: string;
  clockIn?: string;
  clockOut?: string;
  /** 休憩を直す (とらなかった休憩の番号) */
  changeBreaks?: boolean;
  skipBreaks?: number[];
  compDate?: string;
  compSlot?: LeaveSlot;
  /** 日付の変更: 変える申請の ID (お客様のご要望 2026-12-11「■5」) */
  replacesId?: string;
}

function hmOf(raw: string | undefined, label: string): string | undefined {
  const v = String(raw ?? "").trim().replace(/：/g, ":");
  if (!v) return undefined;
  const m = /^(\d{1,2}):?(\d{2})$/.exec(v);
  if (!m) throw new LeaveError(`${label}は 8:00 の形で入れてください。`);
  const hm = `${m[1].padStart(2, "0")}:${m[2]}`;
  if (!HM_RE.test(hm)) throw new LeaveError(`${label}の時刻が正しくありません。`);
  return hm;
}

const slotOf = (v: unknown, fallback: LeaveSlot = "day"): LeaveSlot => (typeof v === "string" && v in LEAVE_SLOT ? (v as LeaveSlot) : fallback);

/** 申請する (本人の申請。承認できる人 (店長など) の申請はそのまま承認 = 画面と同じ) */
export async function submitPunchApply(token: string, input: PunchApplyInput): Promise<PunchApplyResult> {
  const w = await who(token);
  if ("error" in w) return w.error;
  const { user, device } = w;
  const kind = input?.kind;
  const leave = kind === "paid" || kind === "comp" || kind === "special";
  const missing = leave ? await hrTablesMissing() : await attendanceTablesMissing();
  if (missing) return { ok: false, message: missing };
  const today = toDateKey(new Date());
  const via = `・打刻端末「${device.name}」から本人が申請`;
  try {
    if (leave) {
      const replacesId = input.replacesId ? String(input.replacesId) : undefined;
      const r = await mutate((db) => {
        const u = db.users.find((x) => x.id === user.id)!;
        // 日付の変更 (お客様のご要望 2026-12-11「■5」): 本人の休暇だけ (changeLeaveDate が権限を確かめる)
        const old = replacesId ? db.leaveRequests.find((x) => x.id === replacesId && x.userId === u.id) : undefined;
        if (replacesId && !old) throw new LeaveError("日付を変える休暇が見つかりません。");
        const out = old
          ? changeLeaveDate(db, u, { id: old.id, date: String(input.date ?? ""), endDate: input.endDate || undefined, slot: slotOf(input.slot), reason: input.reason?.trim() || undefined }, today)
          : { ...createLeave(db, u, { userId: u.id, leaveType: kind as LeaveType, date: String(input.date ?? ""), endDate: input.endDate || undefined, slot: slotOf(input.slot), reason: input.reason?.trim() || undefined, holidayWorkId: kind === "comp" ? input.holidayWorkId || undefined : undefined }, today), replaced: undefined };
        const log = db.auditLogs.findLast((a) => a.entityId === out.request.id && a.action === "create");
        if (log) log.summary += via;
        touchPunchDevice(db, device.id);
        return out;
      });
      const db = getDb();
      await sendAndRecord(r.approved ? leaveResultNotices(db, { ...r.request }) : leaveRequestNotices(db, { ...r.request }), user.id);
      revalidate();
      await extendPunchCookie();
      const what = `${LEAVE_TYPE[r.request.leaveType].label} (${fmtWhen(r.request.date, r.request.endDate, r.request.slot)}・${fmtDays(r.request.days)})`;
      const old = r.replaced;
      const message = old
        ? r.approved
          ? `${LEAVE_TYPE[r.request.leaveType].label}の日付を ${fmtWhen(old.date, old.endDate, old.slot)} から ${fmtWhen(r.request.date, r.request.endDate, r.request.slot)} に変更し、予定表の「休暇」を入れ替えました。`
          : old.status === "approved"
            ? `${what}への日付の変更を申請しました (${r.request.number})。承認されるまでは元の日付 (${fmtWhen(old.date, old.endDate, old.slot)}) のままです。`
            : `${what}に日付を変えて申請し直しました (${r.request.number})。`
        : r.approved
          ? `${what}を登録し、予定表に「休暇」を入れました。`
          : `${what}を申請しました (${r.request.number})。承認されると予定表に「休暇」として入ります。`;
      return { ok: true, message, info: infoOf(db, db.users.find((x) => x.id === user.id)!, today) };
    }
    if (kind !== "correction" && kind !== "holiday_work") return { ok: false, message: "申請の種類を選んでください。" };
    const date = String(input.date ?? "");
    const db0 = getDb();
    const shift = /^\d{4}-\d{2}-\d{2}$/.test(date) ? shiftOn(db0, attendanceSettings(db0), user, date, kpiSettings(db0).clerkUserIds) : undefined;
    const skipBreaks = kind === "correction" && input.changeBreaks && shift ? (input.skipBreaks ?? []).map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < shift.breaks.length) : undefined;
    const slot = slotOf(input.slot);
    const req = {
      userId: user.id,
      kind,
      date,
      clockIn: hmOf(input.clockIn, "出勤"),
      clockOut: hmOf(input.clockOut, "退勤"),
      skipBreaks,
      slot,
      reason: String(input.reason ?? ""),
      comp: kind === "holiday_work" && input.compDate ? { date: String(input.compDate), slot: slotOf(input.compSlot, slot) } : undefined,
    };
    const replacesId = kind === "holiday_work" && input.replacesId ? String(input.replacesId) : undefined;
    const r = await mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)!;
      // 休日出勤の日付の変更 (お客様のご要望 2026-12-11「■5」): 本人の申請だけ
      const old = replacesId ? db.attendanceRequests.find((x) => x.id === replacesId && x.userId === u.id) : undefined;
      if (replacesId && !old) throw new LeaveError("日付を変える休日出勤が見つかりません。");
      const out = old
        ? changeHolidayWorkDate(db, u, { id: old.id, date: req.date, slot: req.slot, reason: req.reason || undefined, clockIn: req.clockIn, clockOut: req.clockOut, comp: req.comp }, today)
        : { ...createAttendanceRequest(db, u, req, today), replaced: undefined };
      const log = db.auditLogs.findLast((a) => a.entityId === out.request.id && a.action === "create");
      if (log) log.summary += via;
      touchPunchDevice(db, device.id);
      return out;
    });
    const db = getDb();
    const names = shift?.breaks.map((b) => `${b.start}〜${b.end}`);
    await sendAndRecord(r.approved ? attendanceResultNotices(db, r.request) : attendanceRequestNotices(db, r.request, requestSummary(r.request, names)), user.id);
    revalidate();
    await extendPunchCookie();
    const what = `${KIND_LABEL[r.request.kind]} (${md(r.request.date)})`;
    const comp = r.request.comp ? `・振休 ${md(r.request.comp.date)}${r.request.comp.date < r.request.date ? " (前取り)" : ""}` : "";
    const moved = r.replaced;
    const message = moved
      ? r.approved
        ? `休日出勤の日付を ${md(moved.date)} から ${md(r.request.date)} に変更し、予定表の「休日出勤」と振休を移しました。`
        : moved.status === "approved"
          ? `休日出勤の日付の変更 (${md(moved.date)} → ${md(r.request.date)}) を申請しました (${r.request.number})。承認されるまでは元の日付のままです。`
          : `休日出勤の日付を ${md(r.request.date)} に変えて申請し直しました (${r.request.number})。`
      : r.approved
      ? `${what}${comp}を登録し、${r.request.kind === "holiday_work" ? "予定表に「休日出勤」を入れ、振休を付けました" : "勤務表に反映しました"}。${r.warning ? ` ※${r.warning}` : ""}`
      : `${what}${comp}を申請しました (${r.request.number})。承認されると${r.request.kind === "holiday_work" ? "予定表に「休日出勤」が入り、振休が付きます" : "勤務表に反映されます"}。`;
    return { ok: true, message, info: infoOf(db, db.users.find((x) => x.id === user.id)!, today) };
  } catch (e) {
    if (e instanceof LeaveError) return { ok: false, message: e.message };
    if (e instanceof Error && /確定済み/.test(e.message)) return { ok: false, message: e.message };
    throw e;
  }
}

function revalidate() {
  revalidatePath("/attendance");
  revalidatePath("/leave");
  revalidatePath("/schedule");
}
