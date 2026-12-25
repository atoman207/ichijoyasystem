import "server-only";
import { addAudit, diffChanges, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { AppSetting, Database, HolidayWork, LeaveGrant, LeaveRequest, LeaveSlot, LeaveType, ScheduleEvent, User } from "@/lib/db/types";
import { isClosedDay } from "@/lib/schedule-capacity";
import { toDateKey } from "@/lib/format";
import { baseDateOf, planLeaveImport, type LeaveImportPlan } from "./leave-import";
import { canApproveLeave, canCancelLeave, canChangeLeaveDate, canExceptLeave, canManageLeaveGrants, canManageLeaveSettings, canRegisterHolidayWork, canRequestLeaveFor } from "@/lib/auth/permissions";
import {
  HR_SETTINGS_ID,
  LEAVE_SLOT,
  LEAVE_TYPE,
  compBalance,
  compBreaksWithout,
  compOverMessage,
  compShortageMessage,
  fmtDays,
  grantExpiry,
  hrSettings,
  isDateKey,
  adoptableLeaveEvent,
  leaveConflicts,
  leaveDates,
  leaveDays,
  leaveEventShape,
  md,
  openingGrantParts,
  overlappingLeave,
  paidBreaksWith,
  paidLedger,
  paidShortageMessage,
  shiftDays,
  type HrSettings,
  type LeaveProfile,
  type OpeningRow,
} from "./leave";

/**
 * 有給・休日出勤の記録の変更 (申請・承認・却下・取消し・休日出勤・付与・取込・設定)
 * ------------------------------------------------------------
 * mutate() の中で呼ぶ (db はその時点の最新)。断るときは LeaveError を投げる (操作 src/lib/actions/leave.ts が画面のメッセージにする)。
 * 権限は src/lib/auth/permissions.ts の関数だけで判定する。変更履歴の entity は leave / holiday_work / leave_grant / settings
 */

export class LeaveError extends Error {}

const err = (msg: string): never => {
  throw new LeaveError(msg);
};

const userOf = (db: Database, id: string) => db.users.find((u) => u.id === id);
const nameOf = (db: Database, id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
const when = (r: Pick<LeaveRequest, "date" | "endDate" | "slot">) => `${md(r.date)}${r.endDate && r.endDate > r.date ? `〜${md(r.endDate)}` : ""}${r.slot === "day" ? "" : ` ${LEAVE_SLOT[r.slot]}`}`;
export const leaveLabel = (db: Database, r: Pick<LeaveRequest, "userId" | "leaveType" | "date" | "endDate" | "slot" | "number">) => `${r.number} ${nameOf(db, r.userId)} ${LEAVE_TYPE[r.leaveType].label} ${when(r)}`;

/* ---------------- 休暇の申請 ---------------- */

export interface LeaveInput {
  userId: string;
  leaveType: LeaveType;
  date: string;
  endDate?: string;
  slot: LeaveSlot;
  reason?: string;
  holidayWorkId?: string;
  /** 当日・事後の有給を例外として認める理由 (管理者だけ) */
  exception?: string;
}

/** 今日 (日本時間。テストでは引数で渡す) */
const todayKey = () => toDateKey(new Date());

/** 当日・事後の有給か (前日までの申請が原則。お客様のご要望 2026-12-01「■8」) */
export function isLatePaid(leaveType: LeaveType, date: string, today: string): boolean {
  return leaveType === "paid" && date <= today;
}

export interface LeaveResult {
  request: LeaveRequest;
  /** 承認済みになった (承認できる人の登録・管理者の自分の申請) */
  approved: boolean;
  /** 期間に入っている本人の予定 (承認したときの重複の警告) */
  conflicts: string[];
}

/**
 * 休暇の申請 (本人・代理)。承認できる人が登録したときはそのまま承認する。replaces = 日付の変更の申請の元の休暇 (changeLeaveDate)。
 * withdraw = 申請中の日付の変更をもう一度変えるときの、取り下げる申請中の変更 (元の承認済みの休暇は replaces)
 */
export function createLeave(db: Database, actor: User, input: LeaveInput, today: string = todayKey(), opts: { replaces?: LeaveRequest; withdraw?: LeaveRequest } = {}): LeaveResult {
  const target = userOf(db, input.userId);
  if (!target || !target.active) err("社員が見つかりません。");
  if (!canRequestLeaveFor(actor, target!)) err("この社員の休暇を申請する権限がありません (店長は自店舗の社員、本部・管理者は全員の分を登録できます)。");
  if (!LEAVE_TYPE[input.leaveType]) err("休暇の種類を選んでください。");
  if (!isDateKey(input.date)) err("日付を正しく入力してください。");
  let endDate = input.endDate || undefined;
  if (endDate && !isDateKey(endDate)) err("終了日を正しく入力してください。");
  if (endDate && endDate < input.date) err("終了日は開始日以降の日付にしてください。");
  if (endDate === input.date) endDate = undefined;
  if (endDate && input.slot !== "day") err("半日 (午前・午後) の休暇は 1 日ずつ申請してください。");
  if (endDate && endDate > shiftDays(input.date, 30)) err("1 回の申請は 31 日以内にしてください。");
  const reason = input.reason?.trim() || undefined;
  // 有給は前日まで。当日・事後の有給は、管理者が理由を残して例外として登録したときだけ (お客様のご要望 2026-12-01「■8」)
  const exception = input.exception?.trim().slice(0, 200) || undefined;
  // 日付の変更を承認できる人 (店長・管理者) が変えるときは、前日までの決まりを通さない (過ぎた日・始まった休暇の区分・終わりの日を直せるように)
  const approverChange = Boolean(opts.replaces && canApproveLeave(actor, opts.replaces));
  if (!approverChange && isLatePaid(input.leaveType, input.date, today) && hrSettings(db).sameDayPaid === "deny") {
    if (!canExceptLeave(actor)) err(`有給は前日までに申請してください (休む当日・過ぎた日の有給の申請は認めていません)。振休の残りがあれば、当日・事後でも振休を申請できます。やむを得ない事情があるときは、管理者に例外の登録を依頼してください。`);
    if (!exception) err("当日・過ぎた日の有給です。例外として認めるときは「例外として認める理由」を入力してください (前日までの申請が原則です)。");
  }
  if (input.leaveType === "special" && !reason) err("特別休暇は理由 (慶弔など) を入力してください。");
  const dates = leaveDates(db, input.date, endDate, input.slot);
  if (!dates.length) err("期間がすべて休業日のため、休暇の日数が 0 日です。");
  // 日付の変更: 元の休暇は、重なり・残日数の確かめに数えない (承認されると入れ替わる)
  const replaces = opts.replaces;
  const withdraw = opts.withdraw;
  const checkDb: Database = replaces || withdraw ? { ...db, leaveRequests: db.leaveRequests.filter((r) => r.id !== replaces?.id && r.id !== withdraw?.id) } : db;
  const dup = overlappingLeave(checkDb, target!.id, dates, input.slot);
  if (dup) err(`同じ日に休暇があります (${dup.number} ${LEAVE_TYPE[dup.leaveType].label} ${when(dup)}・${dup.status === "pending" ? "申請中" : "承認済み"})。`);
  let holidayWorkId: string | undefined;
  if (input.leaveType === "comp" && input.holidayWorkId) {
    const w = db.holidayWorks.find((x) => x.id === input.holidayWorkId && x.userId === target!.id);
    if (!w) err("充てる休日出勤が見つかりません。");
    holidayWorkId = w!.id;
  }
  const late = !approverChange && isLatePaid(input.leaveType, input.date, today) && hrSettings(db).sameDayPaid === "deny";
  const now = nowIso();
  const request: LeaveRequest = {
    id: newId("lv"),
    number: nextNumber(db, "LV", db.leaveRequests, now.slice(0, 10)),
    userId: target!.id,
    storeId: target!.storeId,
    leaveType: input.leaveType,
    date: input.date,
    endDate,
    slot: input.slot,
    dates,
    days: leaveDays(dates, input.slot),
    reason,
    holidayWorkId,
    status: "pending",
    requestedBy: actor.id,
    requestedAt: now,
    updatedAt: now,
    ...(late && exception ? { exception } : {}),
    ...(replaces ? { replacesId: replaces.id } : {}),
  };
  // 残日数の確認 (申請中の分も差し引く)
  if (request.leaveType === "paid") {
    const m = paidShortageMessage(checkDb, request, true);
    if (m) err(m);
  } else if (request.leaveType === "comp") {
    const m = compShortageMessage(checkDb, request, true, today);
    if (m) err(m);
  }
  db.leaveRequests.push(request);
  const proxy = actor.id !== target!.id;
  addAudit(db, {
    userId: actor.id,
    action: "create",
    entity: "leave",
    entityId: request.id,
    entityLabel: leaveLabel(db, request),
    summary: replaces
      ? `${LEAVE_TYPE[request.leaveType].label}の日付の変更を申請 (${replaces.number} ${when(replaces)} → ${when(request)}・${fmtDays(request.days)}${proxy ? `・${actor.name} が代理で` : ""}${request.exception ? `・当日/事後の有給の例外: ${request.exception}` : ""})`
      : `${LEAVE_TYPE[request.leaveType].label}を申請 (${fmtDays(request.days)}${proxy ? `・${actor.name} が代理で登録` : ""}${request.exception ? `・当日/事後の有給の例外: ${request.exception}` : ""})`,
    storeId: request.storeId,
    ...(replaces ? { changes: [{ field: "date", before: when(replaces), after: when(request) }] } : {}),
  });
  // 申請中の休暇の日付の変更: 元の申請はすぐに取り下げる (承認済みの休暇は、変更が承認されるまで元の日付のまま)
  if (replaces?.status === "pending") retireLeave(db, actor, replaces, `日付の変更 (${request.number}) のため取下げ`);
  // 申請中の日付の変更をもう一度変えた: 前の変更の申請を取り下げる (元の休暇は承認されるまでそのまま)
  if (withdraw && withdraw.status === "pending") retireLeave(db, actor, withdraw, `日付の変更 (${request.number}) のため取下げ`);
  if (canApproveLeave(actor, request)) {
    const conflicts = approveIn(db, actor, request, request.exception ? `例外として承認 (${request.exception})` : proxy ? "承認できる人の登録のため、そのまま承認" : "管理者の申請のため承認を省略", today);
    return { request, approved: true, conflicts };
  }
  return { request, approved: false, conflicts: [] };
}

/** 承認の反映: 残日数を確かめ、予定表に「休暇」を登録する。日付の変更の申請は、先に元の休暇を取り消す (予定表の「休暇」も消え、残日数が戻る) */
function approveIn(db: Database, actor: User, req: LeaveRequest, comment?: string, today: string = todayKey()): string[] {
  const replaced = req.replacesId ? db.leaveRequests.find((r) => r.id === req.replacesId && r.status === "approved") : undefined;
  // 先に残日数を確かめる (元の休暇を除いた形で)。足りないときは何も変えずに断る (まとめての承認でも途中まで反映しない)
  const view: Database = replaced ? { ...db, leaveRequests: db.leaveRequests.filter((r) => r.id !== replaced.id) } : db;
  if (req.leaveType === "paid") {
    const m = paidShortageMessage(view, req, false);
    if (m) err(m);
  } else if (req.leaveType === "comp") {
    const m = compShortageMessage(view, req, false, today);
    if (m) err(m);
  }
  if (replaced) {
    // 休日出勤の申請と一緒に決めた振休だったときは、つながりを新しい休暇に付け替える (休日出勤の取消しで一緒に消えるように)
    for (const ar of db.attendanceRequests) {
      if (ar.comp?.leaveId === replaced.id) ar.comp = { ...ar.comp, leaveId: req.id, date: req.date, slot: req.slot };
    }
    retireLeave(db, actor, replaced, `日付を変更 (${req.number} ${when(req)})`);
    // 同じ休暇のほかの日付の変更の申請 (残っていれば) も取り下げる
    withdrawPendingChanges(db, actor, replaced.id, `${req.number} の日付の変更を承認したため取下げ`, req.id);
  }
  const now = nowIso();
  const adopted = adoptableLeaveEvent(db, req);
  const shape = leaveEventShape(db, req);
  let event: ScheduleEvent;
  if (adopted) {
    Object.assign(adopted, shape);
    event = adopted;
  } else {
    event = { id: newId("ev"), ...shape, createdBy: actor.id, createdAt: now };
    db.schedule.push(event);
  }
  const before = req.status;
  req.status = "approved";
  req.decidedBy = actor.id;
  req.decidedAt = now;
  req.decisionComment = comment || undefined;
  req.eventId = event.id;
  req.updatedAt = now;
  const label = leaveLabel(db, req);
  addAudit(db, { userId: actor.id, action: "approve", entity: "leave", entityId: req.id, entityLabel: label, summary: `${LEAVE_TYPE[req.leaveType].label}${replaced ? `の日付の変更を承認 (${replaced.number} ${when(replaced)} → ${when(req)}。元の休暇は取り消し、予定表を入れ替え)` : adopted ? "を承認 (予定表の休暇に結び付け)" : "を承認 (予定表に登録)"}${comment ? ` (${comment})` : ""}`, storeId: req.storeId, changes: [{ field: "status", before, after: "approved" }] });
  addAudit(db, { userId: actor.id, action: adopted ? "update" : "create", entity: "schedule", entityId: event.id, entityLabel: event.title, summary: adopted ? `休暇の承認で予定表の休暇に結び付け (${req.number})` : `休暇の承認で予定を登録 (${req.number})`, storeId: event.storeId });
  return leaveConflicts(db, req).map((c) => c.label);
}

/** 承認・却下 */
export function decideLeave(db: Database, actor: User, id: string, decision: "approved" | "rejected", comment: string): LeaveResult {
  const req = db.leaveRequests.find((r) => r.id === id);
  if (!req) err("休暇の申請が見つかりません。");
  if (req!.status !== "pending") err("この申請はすでに処理済みです。");
  if (!canApproveLeave(actor, req!)) err(req!.userId === actor.id ? "自分の休暇は承認できません (管理者が承認します)。" : "この申請は所属店舗の店長か管理者が判断します。");
  if (decision === "approved") {
    const conflicts = approveIn(db, actor, req!, comment);
    return { request: req!, approved: true, conflicts };
  }
  if (!comment.trim()) err("却下の理由をコメントに入力してください (申請者に伝わります)。");
  const now = nowIso();
  req!.status = "rejected";
  req!.decidedBy = actor.id;
  req!.decidedAt = now;
  req!.decisionComment = comment.trim();
  req!.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "reject", entity: "leave", entityId: req!.id, entityLabel: leaveLabel(db, req!), summary: `${LEAVE_TYPE[req!.leaveType].label}を却下 (${comment.trim()})`, storeId: req!.storeId, changes: [{ field: "status", before: "pending", after: "rejected" }] });
  return { request: req!, approved: false, conflicts: [] };
}

/**
 * 承認済みの休暇をそのまま登録する (申請の決まり = 前日まで などを通さない。残日数は確かめる)。
 * - 休日出勤と一緒に決めた振休 (前取り・上限を超えたときの取得日): 休日出勤の承認 (timecard-apply.ts) から
 * - ほかの勤怠システム (キャスタイム) で承認済みの休暇の取込 (leave-import.ts)
 */
export function addApprovedLeave(db: Database, actor: User, input: LeaveInput & { requestedBy?: string; comment: string; source?: string }, today: string = todayKey()): LeaveRequest {
  const target = userOf(db, input.userId);
  if (!target) err("社員が見つかりません。");
  const endDate = input.endDate && input.endDate > input.date ? input.endDate : undefined;
  const dates = leaveDates(db, input.date, endDate, input.slot);
  if (!dates.length) err(`${md(input.date)} の休暇: 期間がすべて休業日です。`);
  const dup = overlappingLeave(db, target!.id, dates, input.slot);
  if (dup) err(`${target!.name} さん: 同じ日に休暇があります (${dup.number} ${LEAVE_TYPE[dup.leaveType].label} ${when(dup)})。`);
  const now = nowIso();
  const request: LeaveRequest = {
    id: newId("lv"),
    number: nextNumber(db, "LV", db.leaveRequests, now.slice(0, 10)),
    userId: target!.id,
    storeId: target!.storeId,
    leaveType: input.leaveType,
    date: input.date,
    endDate,
    slot: input.slot,
    dates,
    days: leaveDays(dates, input.slot),
    reason: input.reason?.trim() || undefined,
    holidayWorkId: input.holidayWorkId,
    status: "pending",
    requestedBy: input.requestedBy ?? actor.id,
    requestedAt: now,
    updatedAt: now,
    ...(input.source ? { source: input.source } : {}),
  };
  db.leaveRequests.push(request);
  try {
    approveIn(db, actor, request, input.comment, today);
  } catch (e) {
    // 残日数が足りないなど: 途中の申請を残さない
    db.leaveRequests = db.leaveRequests.filter((r) => r.id !== request.id);
    throw e;
  }
  return request;
}

export interface LeaveImportResult {
  profiles: number;
  balances: number;
  leaves: number;
  failed: string[];
}

/** 勤怠システムからの引き継ぎを書き込む (leave-import.ts の計画。エラーの行は書かない)。本部・管理者 */
export function applyLeaveImport(db: Database, actor: User, plan: LeaveImportPlan, today: string = todayKey()): LeaveImportResult {
  if (!canManageLeaveGrants(actor)) err("勤怠のデータの取込は本部スタッフ (事務)・管理者が行います。");
  const res: LeaveImportResult = { profiles: 0, balances: 0, leaves: 0, failed: [] };
  // 対象外 (退職した社員・アカウントのない社員・「取り込まない」にした行) と登録できない行は登録しない
  const rows = plan.balances.filter((b) => b.user && !b.errors.length && !b.skipped);
  for (const b of rows) {
    const base = baseDateOf(b);
    if (!b.hiredOn && !base && !b.weeklyDays) continue;
    writeProfile(db, actor, b.user!.id, (p) => ({ ...p, hiredOn: b.hiredOn ?? p.hiredOn, baseDate: base ?? p.baseDate, weeklyDays: b.weeklyDays ? (b.weeklyDays === 5 ? undefined : b.weeklyDays) : p.weeklyDays }));
    res.profiles += 1;
  }
  const opening = rows.map((b) => b.opening).filter((o): o is OpeningRow => Boolean(o && (o.baseDate || o.comp !== undefined)));
  if (opening.length) res.balances = applyOpeningImport(db, actor, opening).users;
  const takeLeave = (l: (typeof plan.leaves)[number], comment: string) => {
    try {
      addApprovedLeave(db, actor, { userId: l.user!.id, leaveType: l.leaveType!, date: l.date!, endDate: l.endDate, slot: l.slot, reason: l.reason, comment, source: "import" }, today);
      res.leaves += 1;
    } catch (e) {
      if (!(e instanceof LeaveError)) throw e;
      res.failed.push(`${l.user!.name} さん ${md(l.date!)}: ${e.message}`);
    }
  };
  for (const l of [...plan.leaves].filter((x) => x.status === "new").sort((a, b) => a.date!.localeCompare(b.date!))) {
    takeLeave(l, "以前の勤怠システムで承認済みの休暇の引き継ぎ");
  }
  // 残日数を書いたあと、予定表の締め後の休暇を登録する (計画の時点では残日数がまだない)
  const after = planLeaveImport(db, [], today);
  for (const l of after.scheduleLeaves.filter((x) => x.status === "new").sort((a, b) => a.date!.localeCompare(b.date!))) {
    takeLeave(l, "予定表に入れた休暇の引き継ぎ");
  }
  const edited = plan.balances.filter((b) => b.edit && b.user && !b.errors.length);
  const outside = plan.balances.filter((b) => b.skipped);
  addAudit(db, {
    userId: actor.id,
    action: "import",
    entity: "leave",
    entityId: `import:${today}`,
    entityLabel: "勤怠のデータの引き継ぎ",
    summary: `勤怠のデータを取込: 入社日・基準日 ${res.profiles} 人・残日数 ${res.balances} 人・承認済みの休暇 ${res.leaves} 件${res.failed.length ? `・登録できない休暇 ${res.failed.length} 件` : ""}${edited.length ? `・取込の画面で直した行 ${edited.length} 件 (${edited.map((b) => `${b.user!.name}: ${b.edit!.skip ? "取り込まない" : b.edit!.reason}`).join(" / ")})` : ""}${outside.length ? `・対象外 ${outside.length} 行` : ""}`.slice(0, 1000),
  });
  return res;
}

/** 取消し (承認済みは予定表の「休暇」も消し、残日数を戻す) */
export function cancelLeave(db: Database, actor: User, id: string, reason: string, today: string): LeaveRequest {
  const req = db.leaveRequests.find((r) => r.id === id);
  if (!req) err("休暇の申請が見つかりません。");
  if (req!.status !== "pending" && req!.status !== "approved") err("この申請はすでに却下・取消しされています。");
  if (!canCancelLeave(actor, req!, today)) err(req!.status === "approved" ? "承認済みの休暇の取消しは、承認できる人 (店長・管理者) と、まだ始まっていない休暇の本人ができます。" : "申請者・本人・承認できる人が取り下げられます。");
  const out = retireLeave(db, actor, req!, reason);
  // この休暇の日付の変更の申請 (申請中) も取り下げる (元の休暇がないのに、変更の承認で新しい日の休暇ができないように)
  withdrawPendingChanges(db, actor, req!.id, `元の休暇 ${req!.number} の取消しのため取下げ`);
  return out;
}

/** 休暇の日付の変更の申請 (申請中) を取り下げる。except = 残す申請 */
function withdrawPendingChanges(db: Database, actor: User, originalId: string, reason: string, except?: string): void {
  for (const r of db.leaveRequests) {
    if (r.replacesId === originalId && r.status === "pending" && r.id !== except) retireLeave(db, actor, r, reason);
  }
}

/** 休暇を取り消す (権限は呼ぶ側で確かめる。承認済みは予定表の「休暇」も消す = 残日数が戻る) */
function retireLeave(db: Database, actor: User, req: LeaveRequest, reason: string): LeaveRequest {
  const before = req!.status;
  const now = nowIso();
  if (req!.eventId) {
    const ev = db.schedule.find((e) => e.id === req!.eventId);
    if (ev) {
      db.schedule = db.schedule.filter((e) => e.id !== ev.id);
      addAudit(db, { userId: actor.id, action: "delete", entity: "schedule", entityId: ev.id, entityLabel: ev.title, summary: `休暇の取消しで予定を削除 (${req!.number})`, storeId: ev.storeId, changes: [{ field: "date", before: ev.date, after: undefined }, { field: "kind", before: ev.kind, after: undefined }] });
    }
  }
  req!.status = "cancelled";
  req!.cancelledBy = actor.id;
  req!.cancelledAt = now;
  req!.cancelReason = reason.trim() || undefined;
  req!.updatedAt = now;
  addAudit(db, { userId: actor.id, action: "status", entity: "leave", entityId: req!.id, entityLabel: leaveLabel(db, req!), summary: `${LEAVE_TYPE[req!.leaveType].label}を取消し${before === "approved" ? " (予定表の休暇も削除)" : " (申請の取下げ)"}${reason.trim() ? ` (${reason.trim()})` : ""}`, storeId: req!.storeId, changes: [{ field: "status", before, after: "cancelled" }] });
  return req!;
}

/** 休暇の日付の変更 (お客様のご要望 2026-12-11「■5」) */
export interface LeaveChangeInput {
  id: string;
  date: string;
  endDate?: string;
  slot: LeaveSlot;
  reason?: string;
  exception?: string;
}

/**
 * 申請中・承認済みの休暇の日付を変える。新しい日付の休暇の申請 (replacesId = 元の申請) を作る。
 * - 申請中の休暇: 元の申請は取り下げ、新しい日付で申請し直したことになる
 * - 承認済みの休暇: 変更が承認されたときに元の休暇を取り消し、新しい日付の「休暇」を予定表に入れる (残日数も入れ替わる)。
 *   承認されるまで・却下されたときは元の日付のまま。店長・管理者が変えたときはそのまま入れ替わる
 */
export function changeLeaveDate(db: Database, actor: User, input: LeaveChangeInput, today: string = todayKey()): LeaveResult & { replaced: LeaveRequest } {
  const old = db.leaveRequests.find((r) => r.id === input.id);
  if (!old) err("休暇の申請が見つかりません。");
  if (old!.status !== "pending" && old!.status !== "approved") err("取り消し・却下された休暇の日付は変えられません。新しく申請してください。");
  if (!canChangeLeaveDate(actor, old!, today)) err(old!.status === "approved" && old!.date <= today ? "始まっている (過ぎた) 休暇の日付の変更は、店長・管理者が行います。" : "この休暇の日付を変える権限がありません。");
  // 申請中の日付の変更をもう一度変える: 新しい申請も元の承認済みの休暇を置き換える (前の変更の申請は取り下げる)。
  // 以前は前の変更の申請を置き換えていたため、承認で元の休暇が残り、休暇が 2 つになっていた
  const original = old!.status === "pending" && old!.replacesId ? db.leaveRequests.find((r) => r.id === old!.replacesId && r.status === "approved") : undefined;
  const base = original ?? old!;
  const waiting = db.leaveRequests.find((r) => r.replacesId === base.id && r.status === "pending" && r.id !== old!.id);
  if (waiting) err(`この休暇の日付の変更はすでに申請中です (${waiting.number} ${when(waiting)})。取り下げてから申請し直してください。`);
  if (input.endDate && input.endDate < input.date) err(`終了日 (${md(input.endDate)}) が新しい開始日 (${md(input.date)}) より前です。終了日も直してください。`);
  const endDate = input.endDate && input.endDate > input.date ? input.endDate : undefined;
  if (input.date === old!.date && (endDate ?? "") === (old!.endDate ?? "") && input.slot === old!.slot) err("日付・区分が変わっていません。");
  const r = createLeave(
    db,
    actor,
    { userId: old!.userId, leaveType: old!.leaveType, date: input.date, endDate, slot: input.slot, reason: input.reason?.trim() || old!.reason, holidayWorkId: old!.holidayWorkId, exception: input.exception },
    today,
    original ? { replaces: original, withdraw: old! } : { replaces: old! },
  );
  return { ...r, replaced: base };
}

/* ---------------- 休日出勤 ---------------- */

export interface HolidayWorkInput {
  userId: string;
  date: string;
  slot: LeaveSlot;
  note?: string;
  /** 振休を取る日 (前取り・上限を超えるとき) */
  comp?: { date: string; slot: LeaveSlot };
  /** 上限を超えても取る日を決めずに登録する理由 (管理者だけ) */
  exception?: string;
}

/** 休日出勤と一緒に決める振休の日の確かめ (休日出勤の登録・申請で共通) */
export function checkCompDate(db: Database, userId: string, work: { date: string; slot: LeaveSlot }, comp: { date: string; slot: LeaveSlot }): void {
  if (!isDateKey(comp.date)) err("振休を取る日を正しく入力してください。");
  if (!LEAVE_SLOT[comp.slot]) err("振休の終日・午前・午後を選んでください。");
  if (comp.date === work.date) err("振休を取る日は、休日出勤の日と別の日にしてください。");
  if (isClosedDay(db, comp.date)) err(`${md(comp.date)} は会社の休業日です。振休を取る日は出勤日にしてください (休業日は休日カレンダー)。`);
  if (comp.slot === "day" && work.slot !== "day") err("半日の休日出勤の振休は、午前か午後の半日にしてください。");
  const dup = overlappingLeave(db, userId, [comp.date], comp.slot);
  if (dup) err(`${md(comp.date)} には休暇があります (${dup.number} ${LEAVE_TYPE[dup.leaveType].label}・${dup.status === "pending" ? "申請中" : "承認済み"})。振休を取る日を選び直してください。`);
}

const slotDays = (slot: LeaveSlot) => (slot === "day" ? 1 : 0.5);

/** 振休の残りが上限を超える休日出勤は、振休を取る日が必要 (設定 compOver = require)。管理者は理由を残して例外にできる。超えないときは undefined */
export function assertCompLimit(db: Database, actor: User, userId: string, slot: LeaveSlot, comp: { slot: LeaveSlot } | undefined, exception: string | undefined): string | undefined {
  const over = compOverMessage(db, userId, slotDays(slot), comp ? slotDays(comp.slot) : 0);
  if (!over) return undefined;
  if (hrSettings(db).compOver === "require") {
    if (!exception) err(`${over}。振休を取る日を入れてください${canExceptLeave(actor) ? " (取る日を決めずに登録するときは「例外として認める理由」を入れます)" : " (取る日が決められない事情があるときは、管理者に登録を依頼してください)"}。`);
    if (!canExceptLeave(actor)) err(`${over}。例外の登録は管理者が行います。`);
  }
  return over;
}

export function addHolidayWork(db: Database, actor: User, input: HolidayWorkInput, opts: { approved?: boolean; today?: string; /** 申請のときに上限を確かめ済み (休日出勤の申請の承認)。承認のときは断らずに知らせるだけ */ limitChecked?: boolean } = {}): { work: HolidayWork; warning?: string; comp?: LeaveRequest } {
  const target = userOf(db, input.userId);
  if (!target || !target.active) err("社員が見つかりません。");
  if (!canRegisterHolidayWork(actor, target!)) err("この社員の休日出勤を登録する権限がありません (店長は自店舗の社員、本部・管理者は全員)。");
  if (!isDateKey(input.date)) err("休日出勤の日付を正しく入力してください。");
  if (!LEAVE_SLOT[input.slot]) err("終日・午前・午後を選んでください。");
  const dup = db.holidayWorks.find((w) => w.userId === target!.id && w.kind === "work" && w.date === input.date && (w.slot === "day" || input.slot === "day" || w.slot === input.slot));
  if (dup) err(`${md(input.date)} の休日出勤はすでに登録されています。`);
  if (input.comp) checkCompDate(db, target!.id, { date: input.date, slot: input.slot }, input.comp);
  // 振休の上限の確かめは申請のとき (お客様のご要望 2026-12-11「■7」)。申請のあとに残りが増えていても、承認では断らない (店長が承認のときに振休の日を入れられないため)
  const over = opts.limitChecked ? undefined : assertCompLimit(db, actor, target!.id, input.slot, input.comp, input.exception);
  const now = nowIso();
  const work: HolidayWork = { id: newId("hw"), userId: target!.id, storeId: target!.storeId, kind: "work", date: input.date, slot: input.slot, days: input.slot === "day" ? 1 : 0.5, note: input.note?.trim() || undefined, createdBy: actor.id, createdAt: now };
  db.holidayWorks.push(work);
  addAudit(db, { userId: actor.id, action: "create", entity: "holiday_work", entityId: work.id, entityLabel: `${target!.name} 休日出勤 ${md(work.date)}${work.slot === "day" ? "" : ` ${LEAVE_SLOT[work.slot]}`}`, summary: `休日出勤を登録 (振休 ${fmtDays(work.days)} が発生${input.comp ? `・振休を取る日 ${md(input.comp.date)}${input.comp.slot === "day" ? "" : ` ${LEAVE_SLOT[input.comp.slot]}`}` : ""}${over && input.exception ? `・上限を超える例外: ${input.exception}` : ""})`, storeId: work.storeId });
  let comp: LeaveRequest | undefined;
  if (input.comp) {
    // 振休を取る日も一緒に決める (休日出勤より前の日 = 前取り)。休暇を承認できる人 (店長・管理者) なら承認済み、本部スタッフの登録は店長・管理者の承認待ち
    const advance = input.comp.date < work.date;
    const req = { userId: target!.id, leaveType: "comp" as const, date: input.comp.date, slot: input.comp.slot, holidayWorkId: work.id, reason: `${md(work.date)} の休日出勤の振休${advance ? " (前取り)" : ""}` };
    comp = canApproveLeave(actor, { userId: target!.id, storeId: target!.storeId })
      ? addApprovedLeave(db, actor, { ...req, comment: `休日出勤 ${md(work.date)} と一緒に決めた振休${advance ? " (前取り)" : ""}` }, opts.today)
      : createLeave(db, actor, req, opts.today).request;
  }
  const bal = compBalance(db, target!.id, opts.today ?? todayKey());
  const overNow = over || (opts.limitChecked && bal.remaining + bal.planned > bal.limit);
  return { work, comp, warning: overNow && !input.comp ? `${target!.name} さんの振休の未取得が ${fmtDays(bal.remaining + bal.planned)} になりました (社内規定の上限 ${fmtDays(bal.limit)})。早めに振休の日を決めてください。` : undefined };
}

export function removeHolidayWork(db: Database, actor: User, id: string): HolidayWork {
  const w = db.holidayWorks.find((x) => x.id === id);
  if (!w) err("休日出勤が見つかりません。");
  const target = userOf(db, w!.userId);
  if (!canRegisterHolidayWork(actor, target ?? { storeId: w!.storeId })) err("この休日出勤を削除する権限がありません。");
  if (w!.kind === "opening" && !canManageLeaveGrants(actor)) err("切り替え時点の振休の残は、本部・管理者が取込で直します。");
  if (compBreaksWithout(db, w!.userId, w!.id)) err("この休日出勤に充てた振休があり、消すと振休が足りなくなります。先に振休 (休暇の申請) を取り消してください。");
  db.holidayWorks = db.holidayWorks.filter((x) => x.id !== w!.id);
  addAudit(db, { userId: actor.id, action: "delete", entity: "holiday_work", entityId: w!.id, entityLabel: `${nameOf(db, w!.userId)} 休日出勤 ${md(w!.date)}`, summary: "休日出勤を削除", storeId: w!.storeId, changes: [{ field: "date", before: w!.date, after: undefined }, { field: "days", before: w!.days, after: undefined }] });
  return w!;
}

/* ---------------- 有給の付与 ---------------- */

const validDays = (d: number) => Number.isFinite(d) && d > 0 && d <= 40 && Number.isInteger(d * 2);

export function addGrant(db: Database, actor: User, input: { userId: string; grantDate: string; days: number; expiresOn?: string; note?: string }): LeaveGrant {
  if (!canManageLeaveGrants(actor)) err("有給の付与は本部スタッフ (事務)・管理者が登録します。");
  const target = userOf(db, input.userId);
  if (!target) err("社員が見つかりません。");
  if (!isDateKey(input.grantDate)) err("付与日を正しく入力してください。");
  if (!validDays(input.days)) err("付与日数は 0.5 日単位で 0.5〜40 日にしてください。");
  const expiresOn = input.expiresOn || grantExpiry(input.grantDate);
  if (!isDateKey(expiresOn) || expiresOn < input.grantDate) err("有効期限は付与日より後の日付にしてください。");
  if (db.leaveGrants.some((g) => g.userId === target!.id && g.kind === "grant" && g.grantDate === input.grantDate)) err(`${md(input.grantDate)} の付与はすでに登録されています (修正してください)。`);
  const now = nowIso();
  const g: LeaveGrant = { id: newId("lg"), userId: target!.id, kind: "grant", grantDate: input.grantDate, expiresOn, days: input.days, note: input.note?.trim() || undefined, createdBy: actor.id, createdAt: now };
  db.leaveGrants.push(g);
  addAudit(db, { userId: actor.id, action: "create", entity: "leave_grant", entityId: g.id, entityLabel: `${target!.name} 有給の付与 ${g.grantDate}`, summary: `有給を ${fmtDays(g.days)} 付与 (期限 ${g.expiresOn})`, storeId: target!.storeId });
  return g;
}

export function updateGrant(db: Database, actor: User, id: string, input: { days: number; expiresOn: string; note?: string }, today: string): LeaveGrant {
  if (!canManageLeaveGrants(actor)) err("有給の付与は本部スタッフ (事務)・管理者が修正します。");
  const g = db.leaveGrants.find((x) => x.id === id);
  if (!g) err("付与が見つかりません。");
  if (!validDays(input.days)) err("日数は 0.5 日単位で 0.5〜40 日にしてください。");
  if (!isDateKey(input.expiresOn) || input.expiresOn < g!.grantDate) err("有効期限は付与日より後の日付にしてください。");
  const next: LeaveGrant = { ...g!, days: input.days, expiresOn: input.expiresOn, note: input.note?.trim() || undefined, updatedBy: actor.id, updatedAt: nowIso() };
  if (paidBreaksWith(db, g!.userId, db.leaveGrants.map((x) => (x.id === id ? next : x)), today)) err("この変更をすると、承認済みの有給が足りなくなります (先に休暇を取り消すか、日数・期限を見直してください)。");
  const changes = diffChanges(g!, next, ["days", "expiresOn", "note"]);
  Object.assign(g!, next);
  if (changes.length) addAudit(db, { userId: actor.id, action: "update", entity: "leave_grant", entityId: g!.id, entityLabel: `${nameOf(db, g!.userId)} 有給の付与 ${g!.grantDate}`, summary: "有給の付与を修正", storeId: userOf(db, g!.userId)?.storeId, changes });
  return g!;
}

export function removeGrant(db: Database, actor: User, id: string, today: string): LeaveGrant {
  if (!canManageLeaveGrants(actor)) err("有給の付与は本部スタッフ (事務)・管理者が削除します。");
  const g = db.leaveGrants.find((x) => x.id === id);
  if (!g) err("付与が見つかりません。");
  const rest = db.leaveGrants.filter((x) => x.id !== id);
  if (paidBreaksWith(db, g!.userId, rest, today)) err("この付与を消すと、承認済みの有給が足りなくなります (先に休暇を取り消してください)。");
  db.leaveGrants = rest;
  addAudit(db, { userId: actor.id, action: "delete", entity: "leave_grant", entityId: g!.id, entityLabel: `${nameOf(db, g!.userId)} 有給の付与 ${g!.grantDate}`, summary: `有給の付与 (${fmtDays(g!.days)}) を削除`, storeId: userOf(db, g!.userId)?.storeId, changes: [{ field: "days", before: g!.days, after: undefined }, { field: "expiresOn", before: g!.expiresOn, after: undefined }] });
  return g!;
}

/* ---------------- 切り替え時点の残日数の取込 ---------------- */

export interface ImportResult {
  users: number;
  grants: number;
  works: number;
  /** 社員ごとの結果 (画面のメッセージ) */
  lines: string[];
}

/** 取り込む (同じ社員の前回の取込分は置き換える)。エラーのある行が 1 つでもあれば何もしない */
export function applyOpeningImport(db: Database, actor: User, rows: OpeningRow[]): ImportResult {
  if (!canManageLeaveGrants(actor)) err("切り替え時点の残日数の取込は本部スタッフ (事務)・管理者が行います。");
  const bad = rows.filter((r) => r.errors.length);
  if (bad.length) err(`取り込めない行があります: ${bad.slice(0, 3).map((r) => `${r.line} 行目 ${r.errors[0]}`).join(" / ")}${bad.length > 3 ? ` ほか ${bad.length - 3} 行` : ""}`);
  if (!rows.length) err("取り込む行がありません。");
  const now = nowIso();
  const res: ImportResult = { users: 0, grants: 0, works: 0, lines: [] };
  for (const row of rows) {
    const u = row.user!;
    const before = paidLedger(db, u.id, row.asOf).shortHalves;
    const oldGrants = db.leaveGrants.filter((g) => g.userId === u.id && g.kind === "opening");
    const parts = openingGrantParts(row);
    const fresh: LeaveGrant[] = parts.map((p) => ({ id: newId("lg"), userId: u.id, kind: "opening", grantDate: row.asOf, baseDate: p.baseDate, expiresOn: p.expiresOn, days: p.days, note: p.note, createdBy: actor.id, createdAt: now }));
    const nextGrants = [...db.leaveGrants.filter((g) => !oldGrants.includes(g)), ...fresh];
    if (paidLedger({ ...db, leaveGrants: nextGrants }, u.id, row.asOf).shortHalves > before) err(`${u.name} さん: この残日数にすると承認済みの有給が足りなくなります (時点より後の休暇を確かめてください)。`);
    db.leaveGrants = nextGrants;
    res.grants += fresh.length;
    let compNote = "";
    if (row.comp !== undefined) {
      const oldWorks = db.holidayWorks.filter((w) => w.userId === u.id && w.kind === "opening");
      const work: HolidayWork | undefined = row.comp > 0 ? { id: newId("hw"), userId: u.id, storeId: u.storeId, kind: "opening", date: row.asOf, slot: "day", days: row.comp, note: "切り替え時点の振休の残 (休日出勤管理表の未取得分)", createdBy: actor.id, createdAt: now } : undefined;
      const nextWorks = [...db.holidayWorks.filter((w) => !oldWorks.includes(w)), ...(work ? [work] : [])];
      const compBefore = compBalance(db, u.id).shortage;
      if (compBalance({ ...db, holidayWorks: nextWorks }, u.id).shortage > compBefore) err(`${u.name} さん: この振休の残にすると承認済みの振休が足りなくなります。`);
      db.holidayWorks = nextWorks;
      if (work) res.works += 1;
      compNote = ` / 振休 ${fmtDays(row.comp)}`;
    }
    // 基準日の設定がなければ、本年基準日を社員の基準日にする (次の付与の目安に使う)。
    // 取込で数えた付与日と時点も残す (残が 0 日で付与の記録ができなくても、その付与は済んだものとして次の付与の目安を出す)
    writeProfile(db, actor, u.id, (p) => ({ ...p, baseDate: p.baseDate ?? row.baseDate, openingBase: row.baseDate ?? p.openingBase, openingAsOf: row.asOf }), false);
    const total = fresh.reduce((s, g) => s + g.days, 0);
    res.users += 1;
    res.lines.push(`${u.name} 有給 ${fmtDays(total)}${compNote}`);
    addAudit(db, {
      userId: actor.id,
      action: "import",
      entity: "leave_grant",
      entityId: u.id,
      entityLabel: `${u.name} 切り替え時点の残日数 (${row.asOf})`,
      summary: `切り替え時点の残日数を取込: 当年度分 ${fmtDays(row.current)}・繰越分 ${fmtDays(row.carry)} (本年基準日 ${row.baseDate ?? "-"})${compNote}${oldGrants.length ? " (前回の取込を置き換え)" : ""}${row.note ? ` (取込の画面で直した理由: ${row.note})` : ""}`,
      storeId: u.storeId,
      changes: [{ field: "days", before: oldGrants.reduce((s, g) => s + g.days, 0) || undefined, after: total }],
    });
  }
  return res;
}

/* ---------------- 設定 (社員の基準日・ルール) ---------------- */

function settingsRow(db: Database, actor: User): AppSetting {
  let row = db.settings.find((s) => s.id === HR_SETTINGS_ID);
  if (!row) {
    row = { id: HR_SETTINGS_ID, value: {}, updatedBy: actor.id, updatedAt: nowIso() };
    db.settings.push(row);
  }
  return row;
}

/** 雇い入れ日 (入社日) だけを変える (KPI → インセンティブ の入社日の欄。有給の設定と同じ値。お客様のご要望 2026-12-17 夜「■1」) */
export function setHireDate(db: Database, actor: User, userId: string, hiredOn: string | undefined): void {
  writeProfile(db, actor, userId, (p) => ({ ...p, hiredOn: hiredOn || undefined }));
}

function writeProfile(db: Database, actor: User, userId: string, f: (p: LeaveProfile) => LeaveProfile, audit = true): void {
  const row = settingsRow(db, actor);
  const profiles = { ...((row.value.profiles as Record<string, LeaveProfile> | undefined) ?? {}) };
  const before = profiles[userId] ?? {};
  const after = Object.fromEntries(Object.entries(f(before)).filter(([, v]) => v !== undefined && v !== "")) as LeaveProfile;
  profiles[userId] = after;
  row.value = { ...row.value, profiles };
  row.updatedBy = actor.id;
  row.updatedAt = nowIso();
  const changes = diffChanges(before, after, ["hiredOn", "baseDate", "weeklyDays", "noAutoGrant"]);
  if (audit && changes.length) addAudit(db, { userId: actor.id, action: "update", entity: "settings", entityId: HR_SETTINGS_ID, entityLabel: `${nameOf(db, userId)} の有給の基準日・雇い入れ日`, summary: "社員の有給の設定を変更", storeId: userOf(db, userId)?.storeId, changes });
}

export function saveProfile(db: Database, actor: User, userId: string, input: LeaveProfile): void {
  if (!canManageLeaveGrants(actor)) err("社員の基準日・雇い入れ日は本部スタッフ (事務)・管理者が設定します。");
  if (!userOf(db, userId)) err("社員が見つかりません。");
  if (input.hiredOn && !isDateKey(input.hiredOn)) err("雇い入れ日を正しく入力してください。");
  if (input.baseDate && !isDateKey(input.baseDate)) err("基準日を正しく入力してください。");
  if (input.weeklyDays !== undefined && !(input.weeklyDays >= 1 && input.weeklyDays <= 5)) err("週の所定労働日数は 1〜5 日にしてください (5 = 通常)。");
  writeProfile(db, actor, userId, (p) => ({ ...p, hiredOn: input.hiredOn || undefined, baseDate: input.baseDate || undefined, weeklyDays: input.weeklyDays === 5 ? undefined : input.weeklyDays, noAutoGrant: input.noAutoGrant === undefined ? p.noAutoGrant : input.noAutoGrant || undefined }));
}

/** 有給の自動の付与の対象にする・しない だけを変える */
export function setNoAutoGrant(db: Database, actor: User, userId: string, off: boolean): void {
  if (!canManageLeaveGrants(actor)) err("有給の自動の付与の設定は本部スタッフ (事務)・管理者が行います。");
  writeProfile(db, actor, userId, (p) => ({ ...p, noAutoGrant: off || undefined }));
}

export type RuleInput = Omit<HrSettings, "profiles">;

export function saveRules(db: Database, actor: User, input: RuleInput): void {
  if (!canManageLeaveSettings(actor)) err("有給・振休のルールは管理者が変更します。");
  if (!(input.compLimit >= 0 && input.compLimit <= 60 && Number.isInteger(input.compLimit * 2))) err("振休のため込みの上限は 0〜60 日 (0.5 日単位) にしてください。");
  if (!(input.fiscalStartMonth >= 1 && input.fiscalStartMonth <= 12)) err("年度の始まりの月は 1〜12 にしてください。");
  if (!(input.closingDay >= 1 && input.closingDay <= 31)) err("締め日は 1〜31 にしてください (31 = 月末)。");
  for (const t of [input.amStart, input.amEnd, input.pmStart, input.pmEnd]) if (!/^\d{2}:\d{2}$/.test(t)) err("半日の時間帯は HH:MM で入力してください。");
  if (input.compOver !== "require" && input.compOver !== "warn") err("振休の上限を超えるときの扱いを選んでください。");
  if (input.sameDayPaid !== "deny" && input.sameDayPaid !== "allow") err("当日・事後の有給の扱いを選んでください。");
  if (input.amStart >= input.amEnd || input.pmStart >= input.pmEnd) err("半日の時間帯は、終わりを始まりより後にしてください。");
  const before = hrSettings(db);
  const row = settingsRow(db, actor);
  row.value = { ...row.value, ...input };
  row.updatedBy = actor.id;
  row.updatedAt = nowIso();
  const changes = diffChanges(before as unknown as Record<string, unknown>, { ...before, ...input } as unknown as Record<string, unknown>, ["compLimit", "consumeOrder", "autoGrant", "fiscalStartMonth", "closingDay", "compOver", "sameDayPaid", "amStart", "amEnd", "pmStart", "pmEnd"]);
  if (changes.length) addAudit(db, { userId: actor.id, action: "update", entity: "settings", entityId: HR_SETTINGS_ID, entityLabel: "有給・振休のルール", summary: "有給・振休のルールを変更", changes });
}
