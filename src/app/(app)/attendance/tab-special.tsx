import Link from "@/components/ui/Link";
import { canManageSpecialShift } from "@/lib/auth/permissions";
import { saveSpecialShifts, updateSpecialShift } from "@/lib/actions/attendance-special";
import { specialShifts, type SpecialShift } from "@/lib/hr/special-shift";
import { attendanceEmployees, type ShiftDef } from "@/lib/hr/timecard";
import { PendingButton } from "@/components/ui/PendingButton";
import { Card, CardHeader, EmptyState, Field, Input, Note, buttonClass } from "@/components/ui";
import { mdw, type Ctx } from "./parts";

/** 変則勤務 (イベントなどの勤務時間。日ごと・社員ごとに前もって決める。お客様のご要望 2026-12-01「■10」) */
export function SpecialTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, today, settings } = ctx;
  const all = specialShifts(db);
  const manageable = attendanceEmployees(db).filter((u) => canManageSpecialShift(user, u));
  const mine = new Set(manageable.map((u) => u.id));
  const visible = all.filter((s) => s.userIds.some((id) => mine.has(id)));
  const upcoming = visible.filter((s) => s.date >= today);
  const past = visible.filter((s) => s.date < today).reverse();
  const editing = visible.find((s) => s.id === sp.edit);
  const base = settings.shifts.find((s) => s.id === settings.defaultShift.staff) ?? settings.shifts[0];
  const back = "/attendance?tab=special";
  const nameOf = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  return (
    <div className="space-y-4">
      <Note>
        イベントなどで勤務時間が変わる日を、前もって日・社員ごとに決めておきます。その日は、ここで決めた始業・終業・休憩を基準に 遅刻・早退・残業 を計算します (時間どおりなら 1 日の出勤で、遅刻・早退になりません)。実際の出勤・退勤の時刻はそのまま記録します。会社の休業日の日は、休日出勤の申請も必要です。
      </Note>
      {editing ? (
        <Card>
          <CardHeader title={`変則勤務を変更 (${editing.name} ${mdw(editing.date)})`} action={<Link href={back} className="text-xs text-ink-3 hover:underline">閉じる</Link>} />
          <form action={updateSpecialShift} className="space-y-3">
            <input type="hidden" name="id" value={editing.id} />
            <input type="hidden" name="returnTo" value={back} />
            <Field label="名前"><Input name="name" defaultValue={editing.name} required /></Field>
            <DayFields i={0} base={base} value={editing} required />
            <StaffChecks ctx={ctx} manageable={manageable.map((u) => u.id)} checked={editing.userIds} />
            <PendingButton type="submit" className={buttonClass("primary", "md")}>変更を保存</PendingButton>
          </form>
        </Card>
      ) : (
        <Card>
          <CardHeader title="変則勤務を登録" description="対象日は 5 日までまとめて登録できます (日ごとに時間を変えられます)。社員は複数選べます" />
          <form action={saveSpecialShifts} className="space-y-3" data-testid="special-form">
            <input type="hidden" name="returnTo" value={back} />
            <Field label="名前" required><Input name="name" required placeholder="例: 冬の感謝祭 (イベント)" /></Field>
            <DayFields i={0} base={base} required />
            <DayFields i={1} base={base} />
            <details>
              <summary className="cursor-pointer text-xs text-accent">3 日目から 5 日目も入れる</summary>
              <div className="mt-2 space-y-3">
                <DayFields i={2} base={base} />
                <DayFields i={3} base={base} />
                <DayFields i={4} base={base} />
              </div>
            </details>
            <StaffChecks ctx={ctx} manageable={manageable.map((u) => u.id)} checked={[]} />
            <Field label="メモ (任意)"><Input name="note" /></Field>
            <PendingButton type="submit" className={buttonClass("primary", "md")}>変則勤務を登録</PendingButton>
          </form>
        </Card>
      )}
      <Card>
        <CardHeader title={`これからの変則勤務 (${upcoming.length})`} />
        {upcoming.length === 0 ? <EmptyState title="登録はありません" /> : <List rows={upcoming} nameOf={nameOf} back={back} editable />}
      </Card>
      {past.length > 0 && (
        <Card>
          <details>
            <summary className="cursor-pointer text-sm font-medium text-ink">過ぎた変則勤務 ({past.length})</summary>
            <div className="mt-2">
              <List rows={past.slice(0, 100)} nameOf={nameOf} back={back} editable />
            </div>
          </details>
        </Card>
      )}
    </div>
  );
}

function DayFields({ i, base, value, required }: { i: number; base: ShiftDef; value?: SpecialShift; required?: boolean }) {
  const breaks = value ? value.breaks : base.breaks;
  return (
    <div className="grid grid-cols-2 gap-2 rounded-lg border border-line p-2 @3xl:grid-cols-[10rem_6rem_6rem_minmax(0,1fr)]">
      <Field label={`${i + 1} 日目`}><Input type="date" name={`date_${i}`} defaultValue={value?.date} required={required} /></Field>
      <Field label="始業"><Input name={`start_${i}`} defaultValue={value?.start ?? base.start} inputMode="numeric" placeholder="08:00" /></Field>
      <Field label="終業"><Input name={`end_${i}`} defaultValue={value?.end ?? base.end} inputMode="numeric" placeholder="16:30" /></Field>
      <div className="col-span-2 @3xl:col-span-1">
        <span className="label">休憩 (取らない休憩は空に)</span>
        <div className="flex flex-wrap gap-1 text-xs">
          {[0, 1, 2].map((j) => (
            <span key={j} className="inline-flex items-center gap-0.5">
              <Input name={`b${j}s_${i}`} defaultValue={breaks[j]?.start ?? ""} className="w-20" aria-label={`休憩${j + 1}の始まり`} />
              〜
              <Input name={`b${j}e_${i}`} defaultValue={breaks[j]?.end ?? ""} className="w-20" aria-label={`休憩${j + 1}の終わり`} />
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function StaffChecks({ ctx, manageable, checked }: { ctx: Ctx; manageable: string[]; checked: string[] }) {
  const { db } = ctx;
  const ids = new Set(manageable);
  const on = new Set(checked);
  return (
    <fieldset className="space-y-2">
      <legend className="label">対象の社員</legend>
      {db.stores.map((s) => {
        const list = attendanceEmployees(db).filter((u) => u.storeId === s.id && ids.has(u.id));
        if (!list.length) return null;
        return (
          <div key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
            <span className="w-16 shrink-0 text-xs font-medium text-ink-2">{s.shortName}</span>
            {list.map((u) => (
              <label key={u.id} className="inline-flex items-center gap-1.5">
                <input type="checkbox" name="userIds" value={u.id} defaultChecked={on.has(u.id)} className="h-4 w-4" /> {u.name}
              </label>
            ))}
          </div>
        );
      })}
    </fieldset>
  );
}

function List({ rows, nameOf, back, editable }: { rows: SpecialShift[]; nameOf: (id: string) => string; back: string; editable: boolean }) {
  return (
    <ul className="divide-y divide-line text-sm">
      {rows.map((s) => (
        <li key={s.id} className="flex flex-wrap items-start justify-between gap-2 py-2.5">
          <div className="min-w-0">
            <span className="font-medium text-ink">{mdw(s.date)}</span> {s.name} <span className="tabular-nums text-ink">{s.start}〜{s.end}</span>
            <span className="ml-1 text-xs text-ink-3">休憩 {s.breaks.length ? s.breaks.map((b) => `${b.start}〜${b.end}`).join("・") : "なし"}</span>
            <div className="text-xs text-ink-2">{s.userIds.map(nameOf).join("・")}{s.note ? ` · ${s.note}` : ""}</div>
          </div>
          {editable && (
            <div className="flex shrink-0 gap-1.5">
              <Link href={`${back}&edit=${s.id}`} className={buttonClass("secondary", "sm")}>変更</Link>
              <form action={updateSpecialShift}>
                <input type="hidden" name="id" value={s.id} />
                <input type="hidden" name="op" value="remove" />
                <input type="hidden" name="returnTo" value={back} />
                <PendingButton type="submit" className={buttonClass("danger", "sm")}>取りやめる</PendingButton>
              </form>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
