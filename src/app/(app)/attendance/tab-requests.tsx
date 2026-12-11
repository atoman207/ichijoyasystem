import Link from "@/components/ui/Link";
import type { AttendanceRequest, LeaveRequest } from "@/lib/db/types";
import { canApproveAttendance, canApproveLeave, canCancelAttendanceRequest, canChangeHolidayWorkDate, canExceptLeave, canRequestAttendanceFor, canViewAttendanceOf, canViewLeaveBalanceOf, canViewLeaveOf, isLeaveApprover } from "@/lib/auth/permissions";
import { HolidayWorkChangeForm, HolidayWorkForm } from "./tab-sheet";
import { attendanceEmployees } from "@/lib/hr/timecard";
import { bulkApproveAttendance, cancelAttendance, decideAttendance } from "@/lib/actions/timecard";
import { compGateForChange, compGateOf, fmtDays, LEAVE_SLOT, LEAVE_STATUS, LEAVE_TYPE, liveHolidayComp } from "@/lib/hr/leave";
import { KIND_LABEL, shiftOn } from "@/lib/hr/timecard";
import { PendingButton } from "@/components/ui/PendingButton";
import { Badge, Card, CardHeader, EmptyState, Input, Select, buttonClass } from "@/components/ui";
import { mdw, type Ctx } from "./parts";

type Row = { key: string; kind: "at" | "lv"; userId: string; storeId: string; date: string; requestedAt: string; label: string; detail: string; reason?: string; requestedBy: string; at?: AttendanceRequest; lv?: LeaveRequest };

/**
 * 申請・承認 (キャスタイムの「管理者申請一覧」: 全員分の申請を種類・社員で絞り、1 件ずつ承認・否認、まとめて承認)。
 * 打刻修正・休日出勤 (attendance_requests) と 有給・振休・特別休暇 (leave_requests) を 1 つの一覧に
 */
export function RequestsTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, settings, clerks } = ctx;
  const nameOf = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const breakNames = (userId: string, date: string) => {
    const u = db.users.find((x) => x.id === userId);
    return u ? shiftOn(db, settings, u, date, clerks).breaks.map((b) => `${b.start}〜${b.end}`) : [];
  };
  const atRow = (r: AttendanceRequest): Row => {
    const names = breakNames(r.userId, r.date);
    const parts = [r.kind === "holiday_work" ? LEAVE_SLOT[r.slot ?? "day"] : "", r.comp ? `振休を取る日 ${mdw(r.comp.date)}${r.comp.slot === "day" ? "" : ` ${LEAVE_SLOT[r.comp.slot]}`}${r.comp.date < r.date ? " (前取り)" : ""}` : "", r.exception ? `例外: ${r.exception}` : "", r.clockIn ? `出勤 ${r.clockIn}` : "", r.clockOut ? `退勤 ${r.clockOut}` : "", r.skipBreaks ? `休憩を外す: ${r.skipBreaks.length ? r.skipBreaks.map((i) => names[i] ?? `休憩${i + 1}`).join("・") : "なし (元に戻す)"}` : ""].filter(Boolean);
    const prev = r.previous ? [r.previous.clockIn ? `出勤 ${r.previous.clockIn}` : "出勤 なし", r.previous.clockOut ? `退勤 ${r.previous.clockOut}` : "退勤 なし"].join(" · ") : "打刻なし";
    // 日付の変更の申請 (お客様のご要望 2026-12-11「■5」)
    const old = r.replacesId ? db.attendanceRequests.find((x) => x.id === r.replacesId) : undefined;
    const change = old ? `日付の変更: ${mdw(old.date)} → ${mdw(r.date)} (${old.number}${old.status === "approved" ? "。承認で予定表の「休日出勤」と振休が移ります" : ""}) / ` : "";
    return { key: `at:${r.id}`, kind: "at", userId: r.userId, storeId: r.storeId, date: r.date, requestedAt: r.requestedAt, label: `${r.number} ${KIND_LABEL[r.kind]}${old ? " (日付の変更)" : ""}`, detail: `${change}${parts.join(" / ")}${r.kind === "correction" ? ` (申請の前: ${prev})` : ""}`, reason: r.reason, requestedBy: r.requestedBy, at: r };
  };
  const lvRow = (r: LeaveRequest): Row => {
    const old = r.replacesId ? db.leaveRequests.find((x) => x.id === r.replacesId) : undefined;
    const when = (x: LeaveRequest) => `${mdw(x.date)}${x.endDate && x.endDate > x.date ? `〜${mdw(x.endDate)}` : ""}${x.slot === "day" ? "" : ` ${LEAVE_SLOT[x.slot]}`}`;
    return {
      key: `lv:${r.id}`,
      kind: "lv",
      userId: r.userId,
      storeId: r.storeId,
      date: r.date,
      requestedAt: r.requestedAt,
      label: `${r.number} ${LEAVE_TYPE[r.leaveType].label}${old ? " (日付の変更)" : ""}`,
      detail: `${old ? `日付の変更: ${when(old)} → ${when(r)} (${old.number}${old.status === "approved" ? "。承認で元の休暇と入れ替わります" : ""}) / ` : ""}${r.endDate && r.endDate > r.date ? `〜${mdw(r.endDate)} ` : ""}${LEAVE_SLOT[r.slot]} · ${fmtDays(r.days)}`,
      reason: r.reason,
      requestedBy: r.requestedBy,
      lv: r,
    };
  };
  const typeFilter = sp.type === "correction" || sp.type === "holiday_work" || sp.type === "leave" ? sp.type : "";
  const who = sp.who ?? "";
  const pass = (r: Row) => (!who || r.userId === who) && (!typeFilter || (typeFilter === "leave" ? r.kind === "lv" : r.at?.kind === typeFilter));
  // 承認待ち = 自分が承認する申請だけ (店舗スタッフの申請は所属店舗の店長。店長本人・本部・店長のいない店舗は管理者。お客様のご要望 2026-12-11「■2」)
  const byDate = (a: Row, b: Row) => a.date.localeCompare(b.date) || a.requestedAt.localeCompare(b.requestedAt);
  const approvable = [
    ...db.attendanceRequests.filter((r) => r.status === "pending" && isLeaveApprover(user, r, db.users)).map(atRow),
    ...db.leaveRequests.filter((r) => r.status === "pending" && isLeaveApprover(user, r, db.users)).map(lvRow),
  ]
    .filter(pass)
    .sort(byDate);
  // 店長の承認待ち (管理者は代わりに判断もできる。店長が不在のときなど。承認待ちには数えない)
  const standIn = [
    ...db.attendanceRequests.filter((r) => r.status === "pending" && !isLeaveApprover(user, r, db.users) && canApproveAttendance(user, r)).map(atRow),
    ...db.leaveRequests.filter((r) => r.status === "pending" && !isLeaveApprover(user, r, db.users) && canApproveLeave(user, r)).map(lvRow),
  ]
    .filter(pass)
    .sort(byDate);
  const mine = db.attendanceRequests
    .filter((r) => r.userId === user.id || r.requestedBy === user.id)
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
    .slice(0, 40);
  const decided = db.attendanceRequests
    .filter((r) => r.status !== "pending" && r.decidedBy && (canApproveAttendance(user, r) || canViewAttendanceOf(user, { id: r.userId, storeId: r.storeId })) && r.userId !== user.id)
    .sort((a, b) => (b.decidedAt ?? b.updatedAt).localeCompare(a.decidedAt ?? a.updatedAt))
    .slice(0, 30);
  // 休暇 (有給・振休・特別休暇) の最近の判断 (本部・管理者には店長が承認したお知らせからここへ来る)
  const decidedLeave = db.leaveRequests
    .filter((r) => r.status !== "pending" && r.decidedBy && r.decidedBy !== r.userId && canViewLeaveOf(user, { id: r.userId, storeId: r.storeId }) && r.userId !== user.id)
    .sort((a, b) => (b.decidedAt ?? b.updatedAt).localeCompare(a.decidedAt ?? a.updatedAt))
    .slice(0, 30);
  const approver = user.role === "admin" || user.role === "store_manager";
  const people = [...new Set([...db.attendanceRequests, ...db.leaveRequests].filter((r) => r.status === "pending").map((r) => r.userId))].filter((id) => canViewAttendanceOf(user, { id, storeId: db.users.find((u) => u.id === id)?.storeId ?? "" }));
  const back = `/attendance?tab=requests${typeFilter ? `&type=${typeFilter}` : ""}${who ? `&who=${who}` : ""}`;
  const item = (r: Row, bulk: boolean) => (
    <li key={r.key} className="flex flex-col gap-2 py-3 @3xl:flex-row @3xl:items-start @3xl:justify-between">
      <label className="flex min-w-0 items-start gap-2">
        {bulk && <input type="checkbox" name="pick" value={r.key} form="bulk-approve" className="mt-1" defaultChecked />}
        <span className="min-w-0">
          <span className="font-medium text-ink">{nameOf(r.userId)}</span> <span className="text-ink-2">{mdw(r.date)}</span> <Badge tone={r.kind === "lv" ? "accent" : r.at?.kind === "holiday_work" ? "warn" : "info"} dot={false}>{r.label}</Badge>
          <span className="block text-xs text-ink-2">{r.detail}</span>
          {r.reason && <span className="block text-xs text-ink-3">理由: {r.reason}</span>}
          {r.requestedBy !== r.userId && <span className="block text-[11px] text-ink-3">{nameOf(r.requestedBy)} さんが代わりに申請</span>}
        </span>
      </label>
      {r.kind === "at" ? (
        <form action={decideAttendance} className="flex shrink-0 flex-wrap items-center gap-1.5">
          <input type="hidden" name="id" value={r.at!.id} />
          <input type="hidden" name="returnTo" value={back} />
          <Input name="comment" placeholder="コメント (却下は必須)" className="w-48" aria-label="コメント" />
          <PendingButton type="submit" name="decision" value="approved" className={buttonClass("primary", "sm")}>承認</PendingButton>
          <PendingButton type="submit" name="decision" value="rejected" className={buttonClass("danger", "sm")}>却下</PendingButton>
        </form>
      ) : (
        <Link href="/leave?tab=approve" className={buttonClass("secondary", "sm", "shrink-0")}>有給・休暇で判断</Link>
      )}
    </li>
  );
  return (
    <div className="space-y-4">
      {approver && (
        <Card>
          <CardHeader title={`承認待ち (${approvable.length})`} description="打刻修正・休日出勤と、有給・振休・特別休暇。店舗スタッフの申請は所属店舗の店長の承認だけで完了します (本部・管理者の承認はいりません。承認すると本部・管理者にお知らせが届きます)。チェックしてまとめて承認できます (却下は 1 件ずつ理由を入れて)" />
          <form method="get" action="/attendance" className="mb-3 flex flex-wrap items-end gap-2 text-sm">
            <input type="hidden" name="tab" value="requests" />
            <Select name="type" defaultValue={typeFilter} aria-label="申請の種類">
              <option value="">すべての種類</option>
              <option value="correction">打刻修正</option>
              <option value="holiday_work">休日出勤</option>
              <option value="leave">有給・振休・特別休暇</option>
            </Select>
            <Select name="who" defaultValue={who} aria-label="社員">
              <option value="">すべての社員</option>
              {people.map((id) => (
                <option key={id} value={id}>
                  {nameOf(id)}
                </option>
              ))}
            </Select>
            <button type="submit" className={buttonClass("secondary", "sm")}>絞り込む</button>
          </form>
          {approvable.length === 0 ? (
            <EmptyState title="承認待ちの申請はありません" />
          ) : (
            <>
              <form id="bulk-approve" action={bulkApproveAttendance}>
                <input type="hidden" name="returnTo" value={back} />
              </form>
              <ul className="divide-y divide-line">
                {approvable.map((r) => item(r, true))}
              </ul>
              <div className="mt-3 border-t border-line pt-3">
                <PendingButton type="submit" form="bulk-approve" className={buttonClass("primary", "md")}>チェックした申請をまとめて承認</PendingButton>
              </div>
            </>
          )}
          {standIn.length > 0 && (
            <details className="mt-4 border-t border-line pt-3" data-testid="attendance-stand-in">
              <summary className="cursor-pointer text-sm text-accent">店長の承認待ち {standIn.length} 件 (承認は店長だけで完了します。店長が不在のときなどは、ここから管理者が代わりに判断できます)</summary>
              <ul className="mt-2 divide-y divide-line">{standIn.map((r) => item(r, false))}</ul>
            </details>
          )}
        </Card>
      )}

      <Card id="holiday-work">
        <CardHeader title="休日出勤・振休の前取りを申請" description="休日出勤する日 (先の日付も可) と、振休を取る日を一緒に申請します。休日出勤より前の日に振休を取るのが前取りです。承認されると両方が予定表に載ります" />
        <details open={sp.ask === "hw"}>
          <summary className="cursor-pointer text-sm text-accent">申請の欄を開く</summary>
          <div className="mt-3 max-w-xl">
            {approver || user.role === "hq_staff" ? (
              <form method="get" action="/attendance" className="mb-3 flex items-end gap-2">
                <input type="hidden" name="tab" value="requests" />
                <input type="hidden" name="ask" value="hw" />
                <Select name="for" defaultValue={sp.for ?? user.id} aria-label="社員">
                  {attendanceEmployees(db).filter((u) => canRequestAttendanceFor(user, u)).map((u) => (
                    <option key={u.id} value={u.id}>{u.name}{u.id === user.id ? " (自分)" : ""}</option>
                  ))}
                </Select>
                <button type="submit" className={buttonClass("secondary", "sm")}>この社員で申請</button>
              </form>
            ) : null}
            {(() => {
              const target = attendanceEmployees(db).find((u) => u.id === sp.for && canRequestAttendanceFor(user, u)) ?? user;
              return (
                <>
                  {target.id !== user.id && <p className="mb-2 text-sm font-medium text-ink">{target.name} さんの申請</p>}
                  <HolidayWorkForm targetId={target.id} back="/attendance?tab=requests" settles={canApproveAttendance(user, { userId: target.id, storeId: target.storeId })} except={canExceptLeave(user)} comp={compGateOf(db, target.id, canViewLeaveBalanceOf(user, target))} />
                </>
              );
            })()}
          </div>
        </details>
      </Card>

      <Card>
        <CardHeader title="自分の申請・代わりに出した申請" description="打刻修正・休日出勤。有給・振休は「有給・休暇」に出ます" action={<Link href="/attendance?tab=sheet" className={buttonClass("secondary", "sm")}>勤務表から申請</Link>} />
        {mine.length === 0 ? (
          <p className="text-sm text-ink-3">申請はありません。勤務表の行の「直す」から申請します。</p>
        ) : (
          <RequestList rows={mine} ctx={ctx} back={back} />
        )}
      </Card>

      {decided.length + decidedLeave.length > 0 && (
        <Card id="decided">
          <CardHeader title="最近処理した申請" description="打刻修正・休日出勤と、有給・振休・特別休暇。店長の承認で完了した申請もここに出ます" />
          {decided.length > 0 && <RequestList rows={decided} ctx={ctx} back={back} />}
          {decidedLeave.length > 0 && (
            <ul className="divide-y divide-line border-t border-line text-sm" data-testid="decided-leave">
              {decidedLeave.map((r) => (
                <li key={r.id} className="py-2">
                  <span className="font-mono text-xs text-ink-3">{r.number}</span> <span className="font-medium text-ink">{nameOf(r.userId)}</span> {mdw(r.date)}
                  {r.endDate && r.endDate > r.date ? `〜${mdw(r.endDate)}` : ""} {LEAVE_TYPE[r.leaveType].label} ({LEAVE_SLOT[r.slot]} · {fmtDays(r.days)}) <Badge tone={LEAVE_STATUS[r.status].tone} dot={false}>{LEAVE_STATUS[r.status].label}</Badge>
                  <div className="text-[11px] text-ink-3">
                    {nameOf(r.decidedBy!)} さんが{r.status === "rejected" ? "却下" : "承認"}
                    {r.decisionComment ? ` (${r.decisionComment})` : ""}
                    {r.reason ? ` · 理由: ${r.reason}` : ""} · <Link href={`/leave?tab=me&user=${r.userId}`} className="text-accent hover:underline">休暇の履歴</Link>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}

function RequestList({ rows, ctx, back }: { rows: AttendanceRequest[]; ctx: Ctx; back: string }) {
  const { db, user } = ctx;
  const nameOf = (id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  return (
    <ul className="divide-y divide-line text-sm">
      {rows.map((r) => (
        <li key={r.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
          <div className="min-w-0">
            <span className="font-mono text-xs text-ink-3">{r.number}</span> <span className="font-medium text-ink">{nameOf(r.userId)}</span> {mdw(r.date)} {KIND_LABEL[r.kind]} <Badge tone={LEAVE_STATUS[r.status].tone} dot={false}>{LEAVE_STATUS[r.status].label}</Badge>
            <div className="text-xs text-ink-2">
              {[r.clockIn && `出勤 ${r.clockIn}`, r.clockOut && `退勤 ${r.clockOut}`, r.kind === "holiday_work" && LEAVE_SLOT[r.slot ?? "day"], r.comp && `振休 ${mdw(r.comp.date)}${r.comp.date < r.date ? " (前取り)" : ""}`].filter(Boolean).join(" / ")} · 理由: {r.reason}
            </div>
            {r.decidedBy && (
              <div className="text-[11px] text-ink-3">
                {nameOf(r.decidedBy)} さんが{r.status === "rejected" ? "却下" : "承認"}
                {r.decisionComment ? ` (${r.decisionComment})` : ""}
              </div>
            )}
            {(() => {
              const from = r.replacesId ? db.attendanceRequests.find((x) => x.id === r.replacesId) : undefined;
              const to = db.attendanceRequests.find((x) => x.replacesId === r.id && (x.status === "pending" || x.status === "approved"));
              return (
                <>
                  {from && <div className="text-[11px] text-accent-ink">日付の変更 ({mdw(from.date)} → この日付。{from.number})</div>}
                  {to && <div className={`text-[11px] ${to.status === "pending" ? "text-warn-ink" : "text-ink-3"}`}>{to.status === "pending" ? "日付の変更を申請中" : "日付を変更済み"}: {mdw(to.date)} ({to.number})</div>}
                </>
              );
            })()}
          </div>
          <div className="flex flex-col items-end gap-1.5">
          {canChangeHolidayWorkDate(user, r, ctx.today) && !db.attendanceRequests.some((x) => x.replacesId === r.id && x.status === "pending") && (
            <HolidayWorkChangeForm r={{ ...r, comp: liveHolidayComp(db, r) }} back={back} settles={canApproveAttendance(user, r)} except={canExceptLeave(user)} comp={compGateForChange(db, r, canViewLeaveBalanceOf(user, { id: r.userId }))} />
          )}
          {canCancelAttendanceRequest(user, r) && (
            <form action={cancelAttendance} className="flex items-center gap-1.5">
              <input type="hidden" name="id" value={r.id} />
              <input type="hidden" name="returnTo" value={back} />
              {r.status === "approved" && <Input name="reason" placeholder="取消しの理由" className="w-40" aria-label="取消しの理由" />}
              <PendingButton type="submit" className={buttonClass("ghost", "sm")}>{r.status === "approved" ? "承認を取り消す" : "取り下げる"}</PendingButton>
            </form>
          )}
          </div>
        </li>
      ))}
    </ul>
  );
}
