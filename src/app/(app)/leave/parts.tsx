import type { Database, LeaveRequest, LeaveSlot, User } from "@/lib/db/types";
import { LEAVE_SLOT, LEAVE_STATUS, LEAVE_TYPE, fmtDays, md, type CompGate, type HrSettings } from "@/lib/hr/leave";
import { CompDateGate } from "@/components/attendance/CompDateGate";
import { Badge, Field, Input, Select, StatusBadge, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { changeLeaveRequest } from "@/lib/actions/leave";

/** 有給・休日出勤の画面のタブが使う共通の情報 */
export interface Ctx {
  db: Database;
  user: User;
  sp: Record<string, string | undefined>;
  today: string;
  settings: HrSettings;
  /** 見られる社員 (本人・店長は自店舗・本部と管理者は全員) */
  employees: User[];
  /** 本番のデータベースに表がある (ない間は登録のボタンを出さない) */
  ready: boolean;
  /** 戻り先 (現在のタブ) */
  returnTo: string;
}

export function LeaveTypeBadge({ type }: { type: LeaveRequest["leaveType"] }) {
  const t = LEAVE_TYPE[type];
  return <Badge tone={t.tone} dot={false}>{t.label}</Badge>;
}

export function LeaveStatusBadge({ status }: { status: LeaveRequest["status"] }) {
  return <StatusBadge value={status} map={LEAVE_STATUS} />;
}

/** 7/3〜7/5 終日 / 7/3 午前 */
export function leaveWhen(r: Pick<LeaveRequest, "date" | "endDate" | "slot">): string {
  return `${md(r.date)}${r.endDate && r.endDate > r.date ? `〜${md(r.endDate)}` : ""} ${LEAVE_SLOT[r.slot]}`;
}

export function slotLabel(slot: LeaveSlot): string {
  return LEAVE_SLOT[slot];
}

/** 日数 (0 のときは -) */
export function Days({ value, tone }: { value: number; tone?: "warn" | "critical" | "good" }) {
  if (!value) return <span className="text-ink-3">-</span>;
  return <span className={tone === "critical" ? "font-medium text-critical-ink" : tone === "warn" ? "font-medium text-warn-ink" : tone === "good" ? "text-good-ink" : ""}>{fmtDays(value)}</span>;
}

/** 社員の選択肢 (店舗ごと) */
export function EmployeeOptions({ employees, db }: { employees: User[]; db: Database }) {
  const stores = db.stores.filter((s) => employees.some((u) => u.storeId === s.id));
  return (
    <>
      {stores.map((s) => (
        <optgroup key={s.id} label={s.name}>
          {employees.filter((u) => u.storeId === s.id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </optgroup>
      ))}
    </>
  );
}

/**
 * 休日出勤と一緒に決める「振休を取る日」(前取り・上限を超えるとき。お客様のご要望 2026-12-01「■7」「■8」)。
 * 取る日の決まっていない振休がこの休日出勤を足しても上限以内なら入力はいらず、超えるときだけ必須 (2026-12-11「■7」。判定は画面で自動)
 */
export function CompDateFields({ gate, byUser, except }: { gate: Omit<CompGate, "untaken"> & { untaken?: number }; byUser?: Record<string, number>; except: boolean }) {
  return <CompDateGate untaken={gate.untaken} byUser={byUser} limit={gate.limit} require={gate.require} except={except} showDays={gate.showDays} />;
}

/**
 * 休暇の日付の変更 (お客様のご要望 2026-12-11「■5」)。申請中・承認済みの休暇の一覧の行に出す。
 * 承認済みの休暇は、変更が承認されるまで元の日付のまま (店長・管理者の変更はそのまま反映)
 */
export function LeaveChangeForm({ r, returnTo, settles, except }: { r: LeaveRequest; returnTo: string; settles: boolean; except: boolean }) {
  return (
    <details className="group" data-testid="leave-change">
      <summary className="cursor-pointer list-none text-accent hover:underline">日付を変更</summary>
      <form action={changeLeaveRequest.bind(null, r.id)} className="mt-2 w-[18rem] max-w-[80vw] space-y-2 rounded-xl border border-line bg-panel p-3 shadow-card">
        <input type="hidden" name="returnTo" value={returnTo} />
        <div className="text-[11px] text-ink-3">今の日付: {leaveWhen(r)} ({r.number})</div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="新しい日付" required>
            <Input type="date" name="date" defaultValue={r.date} required />
          </Field>
          <Field label="終了日 (複数日)">
            <Input type="date" name="endDate" defaultValue={r.endDate} />
          </Field>
        </div>
        <Field label="区分">
          <Select name="slot" defaultValue={r.slot}>
            {(Object.keys(LEAVE_SLOT) as LeaveSlot[]).map((s) => <option key={s} value={s}>{LEAVE_SLOT[s]}</option>)}
          </Select>
        </Field>
        <Field label="理由・連絡 (任意)">
          <Input name="reason" defaultValue={r.reason} />
        </Field>
        {except && r.leaveType === "paid" && (
          <Field label="例外として認める理由 (管理者)" hint="新しい日付が今日・過ぎた日の有給のときだけ">
            <Input name="exception" />
          </Field>
        )}
        <p className="text-[11px] text-ink-3">{settles ? "変更すると、予定表の「休暇」と残日数がすぐに入れ替わります。" : r.status === "approved" ? "店長の承認で入れ替わります。承認されるまでは今の日付のままです。" : "新しい日付で申請し直します。"}</p>
        <PendingButton type="submit" className={buttonClass("primary", "sm")}>{settles ? "日付を変更する" : "日付の変更を申請"}</PendingButton>
      </form>
    </details>
  );
}

/** 日付の変更のつながり (この申請が変更した元の休暇・この休暇の変更の申請)。お客様のご要望 2026-12-11「■5」 */
export function ChangeNote({ r, requests }: { r: Pick<LeaveRequest, "id" | "replacesId">; requests: LeaveRequest[] }) {
  const from = r.replacesId ? requests.find((x) => x.id === r.replacesId) : undefined;
  const to = requests.find((x) => x.replacesId === r.id && (x.status === "pending" || x.status === "approved"));
  if (!from && !to) return null;
  return (
    <div className="mt-0.5 space-y-0.5 text-[11px]" data-testid="leave-change-note">
      {from && <div className="text-accent-ink">日付の変更 ({leaveWhen(from)} → この日付。{from.number})</div>}
      {to && <div className={to.status === "pending" ? "text-warn-ink" : "text-ink-3"}>{to.status === "pending" ? "日付の変更を申請中" : "日付を変更済み"}: {leaveWhen(to)} ({to.number})</div>}
    </div>
  );
}
