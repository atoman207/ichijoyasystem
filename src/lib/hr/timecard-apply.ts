import "server-only";
import { addAudit, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { AttendanceDay, AttendanceRequest, Database, HolidayWork, LeaveSlot, ScheduleEvent, User } from "@/lib/db/types";
import { canApproveAttendance, canCancelAttendanceRequest, canChangeHolidayWorkDate, canExceptLeave, canRequestAttendanceFor, canStampAttendance } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { addApprovedLeave, addHolidayWork, assertCompLimit, cancelLeave, checkCompDate, LeaveError, removeHolidayWork } from "./apply";
import { LEAVE_SLOT, addYearsKey, compLedger, hrSettings, md } from "./leave";
import { HM_RE, KIND_LABEL, attendanceSettings, clock, dayRecordId, dayTypeOf, isoOnDay, minutesOnDay, shiftOn, toMin, DAY_TYPE } from "./timecard";
import { kpiSettings } from "@/lib/kpi-settings";

/**
 * 打刻・勤務表の記録の変更 (打刻・打刻修正・休日出勤の申請・承認・却下・取下げ)
 * ------------------------------------------------------------
 * mutate() の中で呼ぶ。断るときは LeaveError (操作 src/lib/actions/timecard.ts が画面のメッセージにする)。
 * 打刻の時刻は消さずに attendance_days.log に残す (労働時間の記録。直した人・理由・申請)。
 * 承認できる人 (店長・管理者) が申請したときは、申請と同時に承認する (休暇と同じ)
 */

const err = (msg: string): never => {
  throw new LeaveError(msg);
};

const nameOf = (db: Database, id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
export const requestLabel = (db: Database, r: Pick<AttendanceRequest, "number" | "userId" | "kind" | "date">) => `${r.number} ${nameOf(db, r.userId)} ${KIND_LABEL[r.kind]} ${md(r.date)}`;

/** 「8:05」(ISO → その勤務日の時刻。翌日は 24:00 以降) */
export function hmOf(iso: string | undefined, date: string): string | undefined {
  const m = minutesOnDay(iso, date);
  return m === undefined ? undefined : clock(m);
}

function dayRecord(db: Database, user: Pick<User, "id" | "storeId">, date: string, now: string): AttendanceDay {
  const id = dayRecordId(user.id, date);
  let rec = db.attendanceDays.find((r) => r.id === id);
  if (!rec) {
    rec = { id, userId: user.id, storeId: user.storeId, date, log: [], createdAt: now, updatedAt: now };
    db.attendanceDays.push(rec);
  }
  return rec;
}

/* ---------------- 打刻 ---------------- */

export interface StampResult {
  record: AttendanceDay;
  kind: "in" | "out";
  time: string;
  message: string;
}

/** 打刻した端末 (店舗の打刻端末。src/lib/hr/devices.ts) */
export interface StampDevice {
  id: string;
  name: string;
}

/**
 * 出勤・退勤の打刻 (本人。店舗の打刻端末では、端末の画面で選んだ社員 = お客様のご要望 2026-12-01「■5」)。退勤は今日の出勤に付ける (今日の出勤がなく、前の日の退勤がまだで朝 5 時までなら前の日の退勤)。
 * 二重の打刻は断る (直すときは打刻修正の申請)
 */
export function stamp(db: Database, actor: User, kind: "in" | "out", at: Date = new Date(), device?: StampDevice): StampResult {
  if (!canStampAttendance(actor)) err("打刻できないアカウントです。");
  const now = at.toISOString();
  let date = toDateKey(at);
  const yesterday = toDateKey(new Date(at.getTime() - 86_400_000));
  if (kind === "out") {
    const today = db.attendanceDays.find((r) => r.id === dayRecordId(actor.id, date));
    const prev = db.attendanceDays.find((r) => r.id === dayRecordId(actor.id, yesterday));
    if (!today?.clockIn && prev?.clockIn && !prev.clockOut && at.getHours() < 5) date = yesterday;
  }
  const rec = dayRecord(db, actor, date, now);
  const t = hmOf(now, date)!;
  if (kind === "in") {
    if (rec.clockIn) err(`今日の出勤は ${hmOf(rec.clockIn, date)} に打刻済みです。時刻を直すときは打刻修正の申請をしてください。`);
    rec.clockIn = now;
  } else {
    if (rec.clockOut) err(`今日の退勤は ${hmOf(rec.clockOut, date)} に打刻済みです。時刻を直すときは打刻修正の申請をしてください。`);
    rec.clockOut = now;
  }
  rec.storeId = actor.storeId;
  rec.log.push({ at: now, kind, value: t, by: actor.id, via: device ? "device" : "stamp", ...(device ? { deviceId: device.id, device: device.name } : {}) });
  rec.updatedAt = now;
  const label = kind === "in" ? "出勤" : "退勤";
  addAudit(db, { userId: actor.id, action: "create", entity: "attendance", entityId: rec.id, entityLabel: `${actor.name} ${md(date)} ${label}`, summary: `${label}を打刻 (${t}${device ? `・打刻端末 ${device.name}` : ""})`, storeId: actor.storeId });
  const s = attendanceSettings(db);
  const typ = dayTypeOf(db, s, date);
  const hw = db.holidayWorks.some((w) => w.userId === actor.id && w.kind === "work" && w.date === date);
  const note = kind === "in" && !rec.clockOut && typ !== "work" && !hw ? ` 今日は${DAY_TYPE[typ]}です。休日出勤のときは「休日出勤の申請」をしてください。` : kind === "out" && !rec.clockIn ? " 出勤の打刻がありません。打刻修正の申請をしてください。" : "";
  return { record: rec, kind, time: t, message: `${label}を打刻しました (${t})。${note}` };
}

/** 打刻端末での押し間違いの取消しができる時間 (分)。画面は打刻のあと 10 秒だけ同じボタンで取り消せる (RESTAMP_UNDO_SECONDS。通信の遅れの分、サーバーは長めに許す) */
export const UNDO_MINUTES = 5;
/** 打刻のあと、同じボタンをもう一度押すと取り消せる秒数 (お客様のご要望 2026-12-17「■10」) */
export const RESTAMP_UNDO_SECONDS = 10;

/**
 * 押し間違えた打刻を数分のうちに取り消す (記録は残す)。過ぎたら打刻修正の申請。
 * device あり = 同じ打刻端末で押した打刻だけ / なし = 本人がログインして押した打刻 (端末以外の打刻を許す設定のとき) だけ
 */
export function undoRecentStamp(db: Database, actor: User, kind: "in" | "out", device: StampDevice | undefined, at: Date = new Date()): AttendanceDay {
  const keys = [toDateKey(at), toDateKey(new Date(at.getTime() - 86_400_000))];
  const rec = keys.map((d) => db.attendanceDays.find((r) => r.id === dayRecordId(actor.id, d))).find((r) => {
    const last = r?.log.at(-1);
    if (!last || last.kind !== kind || at.getTime() - Date.parse(last.at) > UNDO_MINUTES * 60_000) return false;
    return device ? last.via === "device" && last.deviceId === device.id : last.via === "stamp" && last.by === actor.id;
  });
  if (!rec) err(`取り消せる打刻がありません (${device ? "この端末で" : "ご自身で"} ${UNDO_MINUTES} 分以内に押した打刻だけ取り消せます)。時刻を直すときは打刻修正を申請してください。`);
  const now = at.toISOString();
  const label = kind === "in" ? "出勤" : "退勤";
  const field = kind === "in" ? "clockIn" : "clockOut";
  const before = hmOf(rec![field], rec!.date);
  rec![field] = undefined;
  rec!.log.push({ at: now, kind: "clear", value: `${label} なし`, before: before ? `${label} ${before}` : undefined, by: actor.id, via: device ? "device" : "stamp", ...(device ? { deviceId: device.id, device: device.name } : {}), note: device ? "押し間違いの取消し (打刻端末)" : "押し間違いの取消し" });
  rec!.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "update", entity: "attendance", entityId: rec!.id, entityLabel: `${actor.name} ${md(rec!.date)} ${label}`, summary: `${label}の打刻を取消し (${before ?? ""}・${device ? `打刻端末 ${device.name} での押し間違い` : "押し間違い"})`, storeId: actor.storeId });
  return rec!;
}

/** 打刻端末で押し間違えた打刻を、同じ端末で数分のうちに取り消す (記録は残す)。過ぎたら打刻修正の申請 */
export function undoDeviceStamp(db: Database, actor: User, kind: "in" | "out", device: StampDevice, at: Date = new Date()): AttendanceDay {
  return undoRecentStamp(db, actor, kind, device, at);
}

/* ---------------- 申請 ---------------- */

export interface RequestInput {
  userId: string;
  kind: AttendanceRequest["kind"];
  date: string;
  clockIn?: string;
  clockOut?: string;
  skipBreaks?: number[];
  slot?: LeaveSlot;
  reason: string;
  /** 休日出勤の振休を取る日 (休日出勤より前の日 = 前取り) */
  comp?: { date: string; slot: LeaveSlot };
  /** 振休の上限を超えて取る日を決めないときの理由 (管理者だけ) */
  exception?: string;
}

/** 休日出勤の日より前に出した申請 (予定の休日出勤。打刻はその日に押す) */
export const isPlannedWork = (r: Pick<AttendanceRequest, "kind" | "date" | "requestedAt">) => r.kind === "holiday_work" && r.date > toDateKey(new Date(r.requestedAt));

const validHm = (v: string | undefined) => !v || (HM_RE.test(v) && toMin(v) <= 29 * 60 + 59);

export interface RequestResult {
  request: AttendanceRequest;
  approved: boolean;
  warning?: string;
}

/** replaces = 休日出勤の日付の変更の元の申請 (changeHolidayWorkDate)。withdraw = 申請中の日付の変更をもう一度変えるときに取り下げる変更の申請 */
export function createAttendanceRequest(db: Database, actor: User, input: RequestInput, today: string, opts: { replaces?: AttendanceRequest; withdraw?: AttendanceRequest } = {}): RequestResult {
  const target = db.users.find((u) => u.id === input.userId);
  if (!target || !target.active) err("社員が見つかりません。");
  if (!canRequestAttendanceFor(actor, target!)) err("この社員の申請をする権限がありません (店長は自店舗の社員、本部・管理者は全員の分を申請できます)。");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) err("日付を正しく入力してください。");
  if (input.date > today && input.kind === "correction") err("打刻修正は今日までの日にしてください。");
  // 休日出勤は先の日付も申請できる (事前の申請。振休の前取り = お客様のご要望 2026-12-01「■7」)
  if (input.date > addYearsKey(today, 1)) err("休日出勤の申請は、1 年先までの日にしてください。");
  if (!input.reason.trim()) err("理由を入力してください (キャスタイムと同じく理由は必ず残します)。");
  if (!validHm(input.clockIn) || !validHm(input.clockOut)) err("時刻は 8:00・17:30 の形で入力してください (翌日の朝は 25:30 のように 24 時より後で)。");
  if (input.clockIn && input.clockOut && toMin(input.clockOut) <= toMin(input.clockIn)) err("退勤は出勤より後の時刻にしてください。");
  const s = attendanceSettings(db);
  const typ = dayTypeOf(db, s, input.date);
  // 日付の変更: 元の申請・休日出勤・一緒に決めた振休は、重なり・上限の確かめに数えない (承認されると移る)
  const replaces = opts.replaces;
  const withdraw = opts.withdraw;
  const oldCompLeave = replaces?.comp?.leaveId;
  const checkDb: Database = replaces || withdraw
    ? {
        ...db,
        attendanceRequests: db.attendanceRequests.filter((r) => r.id !== replaces?.id && r.id !== withdraw?.id),
        holidayWorks: db.holidayWorks.filter((w) => w.id !== replaces?.holidayWorkId),
        leaveRequests: oldCompLeave ? db.leaveRequests.filter((l) => l.id !== oldCompLeave) : db.leaveRequests,
      }
    : db;
  if (input.kind === "holiday_work") {
    if (typ === "work") err(`${md(input.date)} は出勤日です。休日出勤の申請は会社の休業日にしてください (休業日は休日カレンダー)。`);
    if (!input.slot || !LEAVE_SLOT[input.slot]) err("終日・午前・午後を選んでください。");
    if (checkDb.holidayWorks.some((w) => w.userId === target!.id && w.kind === "work" && w.date === input.date)) err(`${md(input.date)} の休日出勤はすでに登録されています。`);
    if (input.comp) checkCompDate(checkDb, target!.id, { date: input.date, slot: input.slot! }, input.comp);
    assertCompLimit(checkDb, actor, target!.id, input.slot!, input.comp, input.exception);
    // 承認済みの休日出勤の日付の変更: 移したあとも、充てた振休が足りるか (半日にする・あとの日に移す) を先に確かめる
    if (replaces?.status === "approved") checkHolidayMove(db, replaces, { date: input.date, slot: input.slot!, comp: input.comp }, today);
  }
  const rec = db.attendanceDays.find((r) => r.id === dayRecordId(target!.id, input.date));
  if (input.kind === "correction" && !input.clockIn && !input.clockOut && !input.skipBreaks) err("直す出勤・退勤の時刻か、外す休憩を入れてください。");
  const dup = checkDb.attendanceRequests.find((r) => r.userId === target!.id && r.date === input.date && r.kind === input.kind && r.status === "pending");
  if (dup) err(`${md(input.date)} の${KIND_LABEL[input.kind]}はすでに申請中です (${dup.number})。取り下げてから申請し直してください。`);
  const now = nowIso();
  const req: AttendanceRequest = {
    id: newId("atr"),
    number: nextNumber(db, "AT", db.attendanceRequests, now.slice(0, 10)),
    userId: target!.id,
    storeId: target!.storeId,
    kind: input.kind,
    date: input.date,
    clockIn: input.clockIn || undefined,
    clockOut: input.clockOut || undefined,
    skipBreaks: input.skipBreaks,
    slot: input.kind === "holiday_work" ? input.slot : undefined,
    reason: input.reason.trim().slice(0, 300),
    status: "pending",
    requestedBy: actor.id,
    requestedAt: now,
    ...(input.kind === "holiday_work" && input.comp ? { comp: { date: input.comp.date, slot: input.comp.slot } } : {}),
    ...(input.kind === "holiday_work" && input.exception?.trim() ? { exception: input.exception.trim().slice(0, 200) } : {}),
    previous: rec ? { clockIn: hmOf(rec.clockIn, rec.date), clockOut: hmOf(rec.clockOut, rec.date), skipBreaks: rec.skipBreaks } : undefined,
    ...(replaces ? { replacesId: replaces.id } : {}),
    updatedAt: now,
  };
  db.attendanceRequests.push(req);
  addAudit(db, {
    userId: actor.id,
    action: "create",
    entity: "attendance_request",
    entityId: req.id,
    entityLabel: requestLabel(db, req),
    summary: `${KIND_LABEL[req.kind]}${replaces ? `の日付の変更を申請 (${replaces.number} ${hwWhen(replaces)} → ${hwWhen(req)})` : "を申請"}${req.userId !== actor.id ? ` (${actor.name} が代わりに)` : ""} (${req.reason}${req.comp ? `・振休を取る日 ${md(req.comp.date)}${req.comp.date < req.date ? " (前取り)" : ""}` : ""}${req.exception ? `・例外: ${req.exception}` : ""})`,
    storeId: req.storeId,
    ...(replaces ? { changes: [{ field: "date", before: hwWhen(replaces), after: hwWhen(req) }] } : {}),
  });
  // 申請中の休日出勤の日付の変更: 元の申請はすぐに取り下げる (承認済みは、変更が承認されたときに日付を移す)
  for (const w of [replaces, withdraw]) {
    if (w?.status !== "pending") continue;
    w.status = "cancelled";
    w.cancelledBy = actor.id;
    w.cancelledAt = now;
    w.updatedAt = now;
    addAudit(db, { userId: actor.id, action: "status", entity: "attendance_request", entityId: w.id, entityLabel: requestLabel(db, w), summary: `${KIND_LABEL[w.kind]}を取下げ (日付の変更 ${req.number} のため)`, storeId: w.storeId, changes: [{ field: "status", before: "pending", after: "cancelled" }] });
  }
  if (canApproveAttendance(actor, req)) {
    const r = approveIn(db, actor, req, "申請者が承認", today);
    return { request: req, approved: true, warning: r.warning };
  }
  return { request: req, approved: false };
}

/** 承認の反映: 打刻を直す・休日出勤 (振休が付く・予定表に「休日出勤」) */
function approveIn(db: Database, actor: User, req: AttendanceRequest, comment: string, today: string = toDateKey(new Date())): { warning?: string } {
  const now = nowIso();
  // 先に申請した休日出勤 (予定) は、打刻を作らない (打刻はその日に押す)
  const planned = isPlannedWork(req) || (req.kind === "holiday_work" && req.date > today);
  const target = db.users.find((u) => u.id === req.userId) ?? ({ id: req.userId, storeId: req.storeId } as User);
  const rec = planned ? undefined : dayRecord(db, target, req.date, now);
  let warning: string | undefined;
  const fix = (field: "clockIn" | "clockOut", hm?: string) => {
    if (!hm || !rec) return;
    const at = isoOnDay(req.date, toMin(hm));
    // 当日の朝に出した休日出勤の申請の時刻は予定の時刻: まだ来ていない時刻は打刻にしない (その時刻に本人が押す。
    // 先に入れると、本当の退勤が「打刻済み」と断られ、勤務表に予定の時刻が残っていた)
    if (req.kind === "holiday_work" && at > now) return;
    const before = hmOf(rec[field], rec.date);
    rec[field] = at;
    rec.log.push({ at: now, kind: "fix", value: `${field === "clockIn" ? "出勤" : "退勤"} ${hm}`, before: before ? `${field === "clockIn" ? "出勤" : "退勤"} ${before}` : undefined, by: actor.id, via: "request", requestId: req.id, note: req.reason });
  };
  fix("clockIn", req.clockIn);
  fix("clockOut", req.clockOut);
  if (req.skipBreaks && rec) {
    const before = (rec.skipBreaks ?? []).join(",");
    rec.skipBreaks = req.skipBreaks.length ? [...req.skipBreaks].sort() : undefined;
    rec.log.push({ at: now, kind: "breaks", value: (rec.skipBreaks ?? []).join(",") || "なし", before: before || "なし", by: actor.id, via: "request", requestId: req.id, note: req.reason });
  }
  if (rec) rec.updatedAt = now;
  if (req.kind === "holiday_work") {
    // 日付の変更の申請 (お客様のご要望 2026-12-11「■5」): 承認済みの元の休日出勤の日付を移す (充てた振休はそのまま)
    const old = req.replacesId ? db.attendanceRequests.find((r) => r.id === req.replacesId && r.status === "approved") : undefined;
    const oldWork = old?.holidayWorkId ? db.holidayWorks.find((w) => w.id === old.holidayWorkId) : undefined;
    if (old && oldWork) {
      moveHolidayWork(db, actor, req, old, oldWork, target, today, now);
    } else {
      if (old) cancelAttendanceRequest(db, actor, old.id, `日付を変更 (${req.number})`);
      const r = addHolidayWork(db, actor, { userId: req.userId, date: req.date, slot: req.slot ?? "day", note: `休日出勤の申請 ${req.number}: ${req.reason}`, comp: req.comp ? { date: req.comp.date, slot: req.comp.slot } : undefined, exception: req.exception ?? (canExceptLeave(actor) && comment.trim() && comment !== "申請者が承認" && comment !== "まとめて承認" ? comment.trim() : undefined) }, { today, limitChecked: true });
      req.holidayWorkId = r.work.id;
      if (req.comp && r.comp) req.comp = { ...req.comp, leaveId: r.comp.id };
      warning = r.warning;
      const ev: ScheduleEvent = { id: newId("ev"), ...holidayEventShape(db, req, target), createdBy: actor.id, createdAt: now };
      db.schedule.push(ev);
      req.eventId = ev.id;
      addAudit(db, { userId: actor.id, action: "create", entity: "schedule", entityId: ev.id, entityLabel: ev.title, summary: `休日出勤の承認で予定を登録 (${req.number})`, storeId: ev.storeId });
    }
  }
  req.status = "approved";
  req.decidedBy = actor.id;
  req.decidedAt = now;
  req.decisionComment = comment.trim() || undefined;
  req.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "approve", entity: "attendance_request", entityId: req.id, entityLabel: requestLabel(db, req), summary: `${KIND_LABEL[req.kind]}を承認${req.kind === "holiday_work" ? ` (振休を付与・予定表に登録${req.comp ? `・振休 ${md(req.comp.date)} も承認` : ""})` : " (打刻を修正)"}`, storeId: req.storeId, changes: [{ field: "status", before: "pending", after: "approved" }] });
  return { warning };
}

/** 休日出勤の予定表の予定 (承認・日付の変更で共通) */
function holidayEventShape(db: Database, req: AttendanceRequest, target: User): Omit<ScheduleEvent, "id" | "createdBy" | "createdAt"> {
  const s = attendanceSettings(db);
  const hr = hrSettings(db);
  const shift = shiftOn(db, s, target, req.date, kpiSettings(db).clerkUserIds);
  const slot = req.slot ?? "day";
  return {
    title: `${target.name ?? ""} 休日出勤${slot === "day" ? "" : ` (${LEAVE_SLOT[slot]})`}`,
    kind: "other",
    date: req.date,
    startTime: req.clockIn ?? (slot === "pm" ? hr.pmStart : shift.start),
    endTime: req.clockOut && toMin(req.clockOut) < 24 * 60 ? req.clockOut : slot === "am" ? hr.amEnd : shift.end,
    storeId: req.storeId,
    assigneeIds: [req.userId],
    source: "manual",
    memo: `休日出勤の申請 ${req.number} から登録 (勤怠の画面で取り消すと、この予定も消えます)。${req.reason}`,
  };
}

const hwWhen = (r: Pick<AttendanceRequest, "date" | "slot">) => `${md(r.date)}${(r.slot ?? "day") === "day" ? "" : ` ${LEAVE_SLOT[r.slot!]}`}`;
const sameComp = (a?: { date: string; slot: LeaveSlot }, b?: { date: string; slot: LeaveSlot }) => Boolean(a && b && a.date === b.date && a.slot === b.slot);

/**
 * 承認済みの休日出勤の日付を移す (日付の変更の申請の承認。お客様のご要望 2026-12-11「■5」)。
 * 休日出勤の記録 (振休) と予定表の「休日出勤」を新しい日付にし、充てた振休はそのまま。一緒に決めた振休の日が変わったときは振休も入れ替える
 * (取得済みの振休は変えない)。元の申請は取消しにする
 */
function moveHolidayWork(db: Database, actor: User, req: AttendanceRequest, old: AttendanceRequest, work: HolidayWork, target: User, today: string, now: string): void {
  // 何かを変える前に、すべて確かめる (まとめての承認でも途中まで反映しない)
  checkHolidayMove(db, old, { date: req.date, slot: req.slot ?? "day", comp: req.comp }, today);
  const slot = req.slot ?? "day";
  const before = { date: work.date, slot: work.slot, days: work.days };
  work.date = req.date;
  work.slot = slot;
  work.days = slot === "day" ? 1 : 0.5;
  work.note = `休日出勤の申請 ${req.number}: ${req.reason}`;
  addAudit(db, { userId: actor.id, action: "update", entity: "holiday_work", entityId: work.id, entityLabel: `${target.name ?? ""} 休日出勤 ${md(work.date)}`, summary: `休日出勤の日付を変更 (${old.number} → ${req.number})`, storeId: work.storeId, changes: [{ field: "date", before: before.date, after: work.date }, ...(before.slot !== work.slot ? [{ field: "slot", before: before.slot, after: work.slot }] : [])] });
  // 一緒に決めた振休
  const oldLeave = old.comp?.leaveId ? db.leaveRequests.find((l) => l.id === old.comp!.leaveId && (l.status === "approved" || l.status === "pending")) : undefined;
  if (oldLeave && (sameComp(req.comp, old.comp) || oldLeave.date <= today)) {
    if (req.comp && !sameComp(req.comp, old.comp)) err(`振休 (${md(oldLeave.date)}) はすでに取得しています。振休を取る日は変えられません。`);
    req.comp = { date: oldLeave.date, slot: oldLeave.slot, leaveId: oldLeave.id };
  } else {
    if (oldLeave) cancelLeave(db, actor, oldLeave.id, `休日出勤の日付の変更 (${req.number})`, today);
    if (req.comp) {
      const advance = req.comp.date < work.date;
      const leave = addApprovedLeave(db, actor, { userId: req.userId, leaveType: "comp", date: req.comp.date, slot: req.comp.slot, holidayWorkId: work.id, reason: `${md(work.date)} の休日出勤の振休${advance ? " (前取り)" : ""}`, comment: `休日出勤 ${md(work.date)} と一緒に決めた振休${advance ? " (前取り)" : ""}` }, today);
      req.comp = { ...req.comp, leaveId: leave.id };
    }
  }
  // 予定表の「休日出勤」
  const shape = holidayEventShape(db, req, target);
  const ev = old.eventId ? db.schedule.find((e) => e.id === old.eventId) : undefined;
  if (ev) {
    const prev = { date: ev.date, startTime: ev.startTime, endTime: ev.endTime };
    Object.assign(ev, { title: shape.title, date: shape.date, startTime: shape.startTime, endTime: shape.endTime, memo: shape.memo, updatedAt: now });
    req.eventId = ev.id;
    addAudit(db, { userId: actor.id, action: "update", entity: "schedule", entityId: ev.id, entityLabel: ev.title, summary: `休日出勤の日付の変更で予定を移動 (${req.number})`, storeId: ev.storeId, changes: [{ field: "date", before: prev.date, after: ev.date }, { field: "startTime", before: prev.startTime, after: ev.startTime }, { field: "endTime", before: prev.endTime, after: ev.endTime }] });
  } else {
    const created: ScheduleEvent = { id: newId("ev"), ...shape, createdBy: actor.id, createdAt: now };
    db.schedule.push(created);
    req.eventId = created.id;
    addAudit(db, { userId: actor.id, action: "create", entity: "schedule", entityId: created.id, entityLabel: created.title, summary: `休日出勤の日付の変更で予定を登録 (${req.number})`, storeId: created.storeId });
  }
  req.holidayWorkId = work.id;
  // 元の申請は取消し (休日出勤・予定・振休は新しい申請のもの)
  old.status = "cancelled";
  old.cancelledBy = actor.id;
  old.cancelledAt = now;
  old.updatedAt = now;
  old.holidayWorkId = undefined;
  old.eventId = undefined;
  if (old.comp) old.comp = { date: old.comp.date, slot: old.comp.slot };
  addAudit(db, { userId: actor.id, action: "status", entity: "attendance_request", entityId: old.id, entityLabel: requestLabel(db, old), summary: `休日出勤の日付を変更 (${hwWhen(old)} → ${hwWhen(req)}・${req.number})`, storeId: old.storeId, changes: [{ field: "status", before: "approved", after: "cancelled" }] });
}

/**
 * 承認済みの休日出勤を移せるか (日付の変更の申請のときと承認のときに確かめる。だめなら LeaveError)。
 * 元の日が過ぎていない・移したあとも充てた振休が足りる (今日より先の休日出勤は、その日より後の振休にだけ充てられる)・
 * 取得済みの振休の日は変えない・新しく決める振休の日が空いていて足りる
 */
function checkHolidayMove(db: Database, old: AttendanceRequest, next: { date: string; slot: LeaveSlot; comp?: { date: string; slot: LeaveSlot } }, today: string): void {
  if (old.date <= today) err(`元の休日出勤の日 (${md(old.date)}) が過ぎています。日付の変更ではなく、元の申請を取り消して (店長・管理者)、正しい日で申請し直してください。`);
  const work = old.holidayWorkId ? db.holidayWorks.find((w) => w.id === old.holidayWorkId) : undefined;
  if (!work) return;
  const oldLeave = old.comp?.leaveId ? db.leaveRequests.find((l) => l.id === old.comp!.leaveId && (l.status === "approved" || l.status === "pending")) : undefined;
  const keepComp = Boolean(oldLeave && (sameComp(next.comp, old.comp) || oldLeave.date <= today));
  if (oldLeave && oldLeave.date <= today && next.comp && !sameComp(next.comp, old.comp)) err(`振休 (${md(oldLeave.date)}) はすでに取得しています。振休を取る日は変えられません。`);
  const moved: HolidayWork = { ...work, date: next.date, slot: next.slot, days: next.slot === "day" ? 1 : 0.5 };
  const view = {
    holidayWorks: db.holidayWorks.map((w) => (w.id === work.id ? moved : w)),
    leaveRequests: keepComp || !oldLeave ? db.leaveRequests : db.leaveRequests.filter((l) => l.id !== oldLeave.id),
  };
  const shortBefore = compLedger(db, old.userId, { today }).shortHalves;
  if (compLedger(view, old.userId, { today }).shortHalves > shortBefore) err(next.slot !== (work.slot ?? "day") && next.slot !== "day" ? "半日に変えると、この休日出勤に充てた振休が足りなくなります。先に振休を見直してください。" : `${md(next.date)} に移すと、この休日出勤より前に取った振休に充てられなくなります (先の日の休日出勤は、その日より後の振休にだけ充てられます)。振休を見直すか、元の申請を取り消して申請し直してください。`);
  if (!keepComp && next.comp) {
    const dup = view.leaveRequests.find((l) => l.userId === old.userId && (l.status === "approved" || l.status === "pending") && l.dates.includes(next.comp!.date) && (l.slot === "day" || next.comp!.slot === "day" || l.slot === next.comp!.slot));
    if (dup) err(`${md(next.comp.date)} には休暇があります (${dup.number})。振休を取る日を選び直してください。`);
  }
}

/** 休日出勤の日付の変更 (お客様のご要望 2026-12-11「■5」) */
export interface HolidayWorkChangeInput {
  id: string;
  date: string;
  slot: LeaveSlot;
  reason?: string;
  clockIn?: string;
  clockOut?: string;
  comp?: { date: string; slot: LeaveSlot };
  exception?: string;
}

/**
 * 申請中・承認済み (まだ来ていない) の休日出勤の日付を変える。新しい日付の休日出勤の申請 (replacesId = 元の申請) を作る。
 * 申請中は元の申請を取り下げ、承認済みは変更が承認されたときに日付を移す (予定表の「休日出勤」・振休も)。店長・管理者が変えたときはそのまま移る
 */
export function changeHolidayWorkDate(db: Database, actor: User, input: HolidayWorkChangeInput, today: string): RequestResult & { replaced: AttendanceRequest } {
  const old = db.attendanceRequests.find((r) => r.id === input.id);
  if (!old || old.kind !== "holiday_work") err("休日出勤の申請が見つかりません。");
  if (old!.status !== "pending" && old!.status !== "approved") err("取り消し・却下された休日出勤の日付は変えられません。新しく申請してください。");
  if (!canChangeHolidayWorkDate(actor, old!, today)) err(old!.status === "approved" && old!.date <= today ? `${md(old!.date)} の休日出勤はすでに過ぎています。日付を変えるときは、店長・管理者が元の申請を取り消してから、正しい日で申請し直します。` : "この休日出勤の日付を変える権限がありません。");
  // 申請中の日付の変更をもう一度変える: 新しい申請も元の承認済みの休日出勤を置き換える (前の変更の申請は取り下げる)
  const original = old!.status === "pending" && old!.replacesId ? db.attendanceRequests.find((r) => r.id === old!.replacesId && r.status === "approved") : undefined;
  const base = original ?? old!;
  const waiting = db.attendanceRequests.find((r) => r.replacesId === base.id && r.status === "pending" && r.id !== old!.id);
  if (waiting) err(`この休日出勤の日付の変更はすでに申請中です (${waiting.number} ${hwWhen(waiting)})。取り下げてから申請し直してください。`);
  const compSame = (!input.comp && !old!.comp) || sameComp(input.comp, old!.comp);
  if (input.date === old!.date && input.slot === (old!.slot ?? "day") && compSame) err("日付・区分・振休を取る日が変わっていません。");
  const r = createAttendanceRequest(
    db,
    actor,
    { userId: old!.userId, kind: "holiday_work", date: input.date, slot: input.slot, reason: input.reason?.trim() || old!.reason, clockIn: input.clockIn, clockOut: input.clockOut, comp: input.comp, exception: input.exception },
    today,
    original ? { replaces: original, withdraw: old! } : { replaces: old! },
  );
  return { ...r, replaced: base };
}

export function decideAttendanceRequest(db: Database, actor: User, id: string, decision: "approved" | "rejected", comment: string): RequestResult {
  const req = db.attendanceRequests.find((r) => r.id === id);
  if (!req) err("申請が見つかりません。");
  if (req!.status !== "pending") err(`${req!.number} はすでに処理済みです。`);
  if (!canApproveAttendance(actor, req!)) err(req!.userId === actor.id ? "自分の申請は承認できません (管理者が承認します)。" : "この申請は所属店舗の店長か管理者が判断します。");
  if (decision === "approved") {
    const r = approveIn(db, actor, req!, comment);
    return { request: req!, approved: true, warning: r.warning };
  }
  if (!comment.trim()) err("却下の理由を入力してください (申請者に伝わります)。");
  const now = nowIso();
  req!.status = "rejected";
  req!.decidedBy = actor.id;
  req!.decidedAt = now;
  req!.decisionComment = comment.trim();
  req!.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "reject", entity: "attendance_request", entityId: req!.id, entityLabel: requestLabel(db, req!), summary: `${KIND_LABEL[req!.kind]}を却下 (${comment.trim()})`, storeId: req!.storeId, changes: [{ field: "status", before: "pending", after: "rejected" }] });
  return { request: req!, approved: false };
}

/** 取下げ・承認の取消し (承認済みの打刻修正は申請の前の打刻に戻す・休日出勤は振休と予定も消す) */
export function cancelAttendanceRequest(db: Database, actor: User, id: string, reason: string): AttendanceRequest {
  const req = db.attendanceRequests.find((r) => r.id === id);
  if (!req) err("申請が見つかりません。");
  if (!canCancelAttendanceRequest(actor, req!)) err(req!.status === "approved" ? "承認済みの申請の取消しは、承認できる人 (店長・管理者) ができます。" : "この申請は取り下げられません。");
  const now = nowIso();
  const before = req!.status;
  if (before === "approved") {
    const rec = db.attendanceDays.find((r) => r.id === dayRecordId(req!.userId, req!.date));
    if (rec) {
      const later = db.attendanceRequests.some((r) => r.id !== req!.id && r.userId === req!.userId && r.date === req!.date && r.status === "approved" && (r.decidedAt ?? "") > (req!.decidedAt ?? ""));
      if (later) err(`${md(req!.date)} はこの申請のあとにも打刻を直しています。新しい申請から取り消してください。`);
      // この申請の承認で実際に直した項目だけを戻す (先に出した休日出勤の申請の時刻は予定で、打刻を直していない。
      // 申請の時刻があるだけで戻すと、その日に本人が押した本当の打刻を消していた)
      const changedByReq = (kind: "fix" | "breaks", label?: string) => rec.log.some((l) => l.requestId === req!.id && l.via === "request" && l.kind === kind && (!label || (l.value ?? "").startsWith(label)));
      const restore = (field: "clockIn" | "clockOut", prev?: string, changed?: string) => {
        if (!changed || !changedByReq("fix", field === "clockIn" ? "出勤" : "退勤")) return;
        rec[field] = prev ? isoOnDay(rec.date, toMin(prev)) : undefined;
        rec.log.push({ at: now, kind: prev ? "fix" : "clear", value: prev ? `${field === "clockIn" ? "出勤" : "退勤"} ${prev}` : `${field === "clockIn" ? "出勤" : "退勤"} なし`, by: actor.id, via: "admin", requestId: req!.id, note: `申請 ${req!.number} の取消し${reason ? `: ${reason}` : ""}` });
      };
      restore("clockIn", req!.previous?.clockIn, req!.clockIn);
      restore("clockOut", req!.previous?.clockOut, req!.clockOut);
      if (req!.skipBreaks && changedByReq("breaks")) rec.skipBreaks = req!.previous?.skipBreaks;
      rec.updatedAt = now;
    }
    // 一緒に決めた振休: まだ取っていなければ取り消す。取り終わっている (前取り) ときは、その日の扱いを先に決めてもらう
    const leave = req!.comp?.leaveId ? db.leaveRequests.find((l) => l.id === req!.comp!.leaveId && l.status === "approved") : undefined;
    if (leave) {
      const today = toDateKey(new Date());
      if (leave.date <= today) err(`この休日出勤の振休 (${md(leave.date)}) はすでに取得しています。先に「有給・休暇」で ${md(leave.date)} の振休を取り消してください (有給に変えるときは、管理者が例外として登録します。どちらもしなければ欠勤になります)。`);
      cancelLeave(db, actor, leave.id, `休日出勤の申請 ${req!.number} の取消し`, today);
    }
    if (req!.holidayWorkId && db.holidayWorks.some((w) => w.id === req!.holidayWorkId)) removeHolidayWork(db, actor, req!.holidayWorkId);
    if (req!.eventId) {
      const ev = db.schedule.find((e) => e.id === req!.eventId);
      if (ev) {
        db.schedule = db.schedule.filter((e) => e.id !== ev.id);
        addAudit(db, { userId: actor.id, action: "delete", entity: "schedule", entityId: ev.id, entityLabel: ev.title, summary: `休日出勤の取消しで予定を削除 (${req!.number})`, storeId: ev.storeId, changes: [{ field: "date", before: ev.date, after: undefined }, { field: "kind", before: ev.kind, after: undefined }] });
      }
    }
  }
  req!.status = "cancelled";
  req!.cancelledBy = actor.id;
  req!.cancelledAt = now;
  req!.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "status", entity: "attendance_request", entityId: req!.id, entityLabel: requestLabel(db, req!), summary: `${KIND_LABEL[req!.kind]}を${before === "approved" ? "取消し (打刻を申請の前に戻す)" : "取下げ"}${reason ? ` (${reason})` : ""}`, storeId: req!.storeId, changes: [{ field: "status", before, after: "cancelled" }] });
  // この申請の日付の変更の申請 (申請中) も取り下げる (元の休日出勤がないのに、変更の承認で新しい休日出勤ができないように)
  for (const c of db.attendanceRequests) {
    if (c.replacesId !== req!.id || c.status !== "pending") continue;
    c.status = "cancelled";
    c.cancelledBy = actor.id;
    c.cancelledAt = now;
    c.updatedAt = now;
    addAudit(db, { userId: actor.id, action: "status", entity: "attendance_request", entityId: c.id, entityLabel: requestLabel(db, c), summary: `${KIND_LABEL[c.kind]}を取下げ (元の申請 ${req!.number} の取消しのため)`, storeId: c.storeId, changes: [{ field: "status", before: "pending", after: "cancelled" }] });
  }
  return req!;
}

/** 1 日の予定のラベル (申請の一覧) */
export function requestSummary(r: Pick<AttendanceRequest, "kind" | "clockIn" | "clockOut" | "skipBreaks" | "slot" | "comp" | "date">, breakNames?: string[]): string {
  const parts: string[] = [];
  if (r.kind === "holiday_work") parts.push(LEAVE_SLOT[r.slot ?? "day"]);
  if (r.clockIn) parts.push(`出勤 ${r.clockIn}`);
  if (r.clockOut) parts.push(`退勤 ${r.clockOut}`);
  if (r.comp) parts.push(`振休 ${md(r.comp.date)}${r.comp.slot === "day" ? "" : ` ${LEAVE_SLOT[r.comp.slot]}`}${r.comp.date < r.date ? " (前取り)" : ""}`);
  if (r.skipBreaks?.length) parts.push(`休憩を外す: ${r.skipBreaks.map((i) => breakNames?.[i] ?? `休憩${i + 1}`).join("・")}`);
  return parts.join(" / ");
}
