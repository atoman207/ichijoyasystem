import Link from "@/components/ui/Link";
import type { AttendanceRequest } from "@/lib/db/types";
import { Printer } from "lucide-react";
import { canApproveAttendance, canExceptLeave, canRequestAttendanceFor, canViewAttendance, canViewLeaveBalanceOf } from "@/lib/auth/permissions";
import { noteFor } from "@/lib/hr/attendance-build";
import { incentiveNote, monthIncentives } from "@/lib/hr/incentive-month";
import { changeHolidayWork, requestAttendance } from "@/lib/actions/timecard";
import { compGateOf, fmtDays, LEAVE_SLOT, LEAVE_TYPE, type CompGate } from "@/lib/hr/leave";
import { PUNCH_LOG_LABEL, jstStamp, punchLogText } from "@/lib/hr/punch-log";
import { KIND_LABEL, attendancePeriod, clock, fixedOvertimeOf, fmtHm, periodSummary, STAFF_CATEGORY, type DayCalc } from "@/lib/hr/timecard";
import { matchCastimeRecords } from "@/lib/hr/castime-month";
import { readCastimeFile } from "@/lib/hr/castime-store";
import { beforeTimecards, simpleFromCastime, simpleFromSummary } from "@/lib/hr/simple-sheet";
import { SheetDayTable, SheetFigures } from "@/components/attendance/SimpleSheetView";
import { PendingButton } from "@/components/ui/PendingButton";
import { CompDateGate } from "@/components/attendance/CompDateGate";
import { Badge, Card, CardHeader, Field, Input, Select, Stat, buttonClass } from "@/components/ui";
import { DayTypeBadge, mdw, monthChoices, visibleEmployees, ymLabel, type Ctx } from "./parts";

const hm = (m?: number) => (m === undefined ? "" : clock(m));
const zero = (m: number) => (m > 0 ? fmtHm(m) : "");

/**
 * 勤務表。いちばん上は出勤表の 5 つの数字 (出勤日数・実働時間・残業時間・有給・振休の取得と残り。お客様のご要望 2026-12-21)、
 * 労務士に提出する数字と計算の内訳は開いたときだけ。次に「確かめること」(打刻漏れなど) だけを出し、日ごとの表は要点だけ
 * (くわしくに切り替えると休憩・遅刻・早退・深夜も。お客様のご要望 2026-12-01「■6 情報量が多く、必要な情報が分かりにくい」)。
 * 打刻を使う前の月は、取り込んだキャスタイムの勤務記録表を同じ形で (読むだけ)
 */
export async function SheetTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, today, clerks } = ctx;
  const employees = visibleEmployees(ctx);
  const target = employees.find((u) => u.id === sp.user) ?? user;
  const months = monthChoices(ctx);
  const ym = sp.month && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : months[1];
  const { from, to } = attendancePeriod(db, ym);
  const sum = periodSummary(db, target, from, to, today, clerks);
  const balance = canViewLeaveBalanceOf(user, target);
  const canAsk = canRequestAttendanceFor(user, target) && ctx.ready;
  const settles = canApproveAttendance(user, { userId: target.id, storeId: target.storeId });
  const full = sp.detail === "1";
  const base = `/attendance?tab=sheet&month=${ym}${target.id !== user.id ? `&user=${target.id}` : ""}`;
  const back = `${base}${full ? "&detail=1" : ""}`;
  const part = sum.category === "part";
  const officer = sum.category === "officer";
  // 労務士の書式の備考 (振休消化・休日出勤・深夜残業・インセンティブ)。インセンティブは本人と本部・管理者だけ
  const incentive = balance && !officer ? incentiveNote(monthIncentives(db, ym, [target], today, ctx.settings).persons.get(target.id)) : [];
  const note = noteFor(sum, incentive);
  const todo = sum.days.filter((d) => d.date <= today && (d.missing || d.warnings.length > 0 || d.pending.length > 0));
  const except = canExceptLeave(user);
  const comp = compGateOf(db, target.id, balance);
  const store = db.stores.find((s) => s.id === target.storeId);
  const castime = beforeTimecards(ctx.settings.startDate, to) ? await readCastimeFile(ym) : null;
  const castimeRec = castime ? matchCastimeRecords(db, castime.records).find((m) => m.user?.id === target.id)?.rec : undefined;
  const fixed = fixedOvertimeOf(ctx.settings, target, clerks, from);
  const simple = castime ? (castimeRec ? simpleFromCastime(castimeRec, { part, fixedMin: fixed.on ? fixed.min : undefined, showBalance: balance }) : undefined) : simpleFromSummary(sum, balance);
  const picker = (
      <Card>
        <form method="get" action="/attendance" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="tab" value="sheet" />
          {employees.length > 1 && (
            <Field label="社員">
              <Select name="user" defaultValue={target.id}>
                {employees.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                    {u.id === user.id ? " (自分)" : ""} · {db.stores.find((s) => s.id === u.storeId)?.shortName ?? ""}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="月 (20 日締め)">
            <Select name="month" defaultValue={ym}>
              {months.map((m) => (
                <option key={m} value={m}>
                  {ymLabel(m)}
                </option>
              ))}
            </Select>
          </Field>
          <button type="submit" className={buttonClass("secondary", "md")}>表示</button>
          <Link href={`/print/attendance?month=${ym}&user=${target.id}`} className={buttonClass("ghost", "md")} target="_blank">
            <Printer aria-hidden /> 印刷
          </Link>
        </form>
      </Card>
  );
  if (castime) {
    return (
      <div className="space-y-4">
        {picker}
        <Card>
          <CardHeader title={`${target.name} · ${ymLabel(ym)}`} description={`${Number(from.slice(5, 7))}/${Number(from.slice(8))}〜${Number(to.slice(5, 7))}/${Number(to.slice(8))} · ${store?.shortName ?? ""} · キャスタイムの勤務記録表から (打刻を使う前の月)`} />
          {simple ? <SheetFigures sheet={simple} /> : <p className="text-sm text-ink-3">この月の勤務記録表に {target.name} さんの記録はありません。</p>}
        </Card>
        {simple && (
          <Card padded={false}>
            <div className="px-4 pt-3 text-sm font-medium text-ink">日ごとの記録</div>
            <div className="mt-2 overflow-x-auto">
              <SheetDayTable sheet={simple} />
            </div>
          </Card>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {picker}

      <Card>
        <CardHeader
          title={`${target.name} · ${ymLabel(ym)}`}
          description={`${Number(from.slice(5, 7))}/${Number(from.slice(8))}〜${Number(to.slice(5, 7))}/${Number(to.slice(8))} · ${store?.shortName ?? ""} · ${STAFF_CATEGORY[sum.category].label} · シフト ${sum.shift.name} ${sum.shift.start}〜${sum.shift.end}`}
        />
        {simple && <SheetFigures sheet={simple} />}
        <details className="mt-3 text-sm" open={full}>
          <summary className="cursor-pointer text-xs text-accent">{officer ? "集計の内訳 (役員は労務士へ送る勤務表に載せません)" : "労務士に提出する数字と計算の内訳"}</summary>
        <div className="mt-2 rounded-xl border border-line p-3" data-testid="sheet-form-numbers">
          <div className="mb-2 text-xs font-semibold text-accent-ink">{officer ? "集計" : "労務士に提出する数字 (打刻・申請から自動で集計)"}</div>
          <div className="grid grid-cols-2 gap-3 @xl:grid-cols-3 @4xl:grid-cols-6">
            <Stat label="出勤日数" value={`${sum.attendDays} 日`} />
            {!part && <Stat label="欠勤" value={`${sum.absentDays} 日`} tone={sum.absentDays ? "warn" : undefined} />}
            {!part && <Stat label="遅刻・早退" value={fmtHm(sum.lateMin + sum.earlyMin)} />}
            {part ? <Stat label="出勤時間" value={fmtHm(sum.workedMin)} /> : <Stat label="残業" value={fmtHm(sum.overtimeMin)} sub={sum.fixed.on ? `固定残業 ${fmtHm(sum.fixedMin)} を超えた分` : officer ? undefined : "固定残業なし (全部)"} />}
            <Stat label="有給" value={fmtDays(sum.paidDays)} />
            <div className="col-span-2 @xl:col-span-3 @4xl:col-span-2">
              <div className="text-xs text-ink-3">備考</div>
              <div className="mt-0.5 whitespace-pre-line text-sm text-ink">{note ?? "-"}</div>
            </div>
          </div>
        </div>
          <div className="mt-3 text-xs font-semibold text-ink-2">計算の内訳</div>
          <div className="mt-2 grid grid-cols-2 gap-3 @xl:grid-cols-4">
            <Stat label="勤務時間" value={fmtHm(sum.workedMin)} />
            {!part && <Stat label="実際の残業" value={fmtHm(sum.targetMin)} sub={sum.fixed.on ? `固定残業 ${sum.fixed.hours} 時間${sum.fixed.from ? ` (${sum.fixed.from.replace(/-/g, "/")} から)` : ""}` : "固定残業制の適用なし"} />}
            <Stat label="所定休日の労働" value={fmtHm(sum.scheduledOffMin)} />
            <Stat label="法定休日の労働" value={fmtHm(sum.legalOffMin)} />
            <Stat label="深夜 (22:00〜5:00)" value={fmtHm(sum.nightMin)} />
            <Stat label="振休消化 / 休日出勤" value={`${fmtDays(sum.compDays)} / ${fmtDays(sum.holidayWorkDays)}`} />
            {sum.specialShiftDays > 0 && <Stat label="変則勤務" value={`${sum.specialShiftDays} 日`} />}
            {balance && <Stat label="有給の残り" value={fmtDays(sum.paidRemaining)} sub={`${to} 時点`} />}
            {balance && <Stat label="振休の残り" value={fmtDays(sum.compRemaining)} />}
          </div>
        </details>
        {todo.length > 0 ? (
          <div className="mt-3 rounded-xl border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn-ink" data-testid="sheet-todo">
            <div className="font-medium">確かめること ({todo.length} 日)。締めまでに直してください</div>
            <ul className="mt-1 space-y-0.5 text-xs">
              {todo.slice(0, 12).map((d) => (
                <li key={d.date}>
                  <a href={`#d-${d.date}`} className="font-medium underline-offset-2 hover:underline">{mdw(d.date)}</a> {d.pending.map((p) => `${KIND_LABEL[p.kind]}の申請が承認待ち`).join("・")}
                  {d.pending.length && d.warnings.length ? " / " : ""}
                  {d.warnings.join(" / ")}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="mt-3 text-sm text-good-ink">確かめることはありません。</p>
        )}
      </Card>

      <Card padded={false}>
        <div className="flex items-center justify-between gap-2 px-4 pt-3 text-sm">
          <span className="font-medium text-ink">日ごとの記録</span>
          <span className="inline-flex overflow-hidden rounded-lg border border-line text-xs">
            <Link href={base} className={`px-3 py-1.5 ${full ? "text-ink-2 hover:bg-subtle" : "bg-accent text-white"}`}>要点</Link>
            <Link href={`${base}&detail=1`} className={`px-3 py-1.5 ${full ? "bg-accent text-white" : "text-ink-2 hover:bg-subtle"}`}>くわしく</Link>
          </span>
        </div>
        <div className="mt-2 overflow-x-auto">
          <table className={`w-full text-left text-xs ${full ? "min-w-[980px]" : "min-w-[640px]"}`}>
            <thead className="bg-subtle text-ink-2">
              <tr>
                <th className="px-2 py-2">日付</th>
                <th className="px-2 py-2">出勤</th>
                <th className="px-2 py-2">退勤</th>
                {full && <th className="px-2 py-2">休憩</th>}
                {full && <th className="px-2 py-2">勤務</th>}
                {full ? <th className="px-2 py-2">遅刻</th> : <th className="px-2 py-2">遅刻・早退</th>}
                {full && <th className="px-2 py-2">早退</th>}
                <th className="px-2 py-2">残業</th>
                {full && <th className="px-2 py-2">深夜</th>}
                <th className="px-2 py-2">休暇・休日出勤</th>
                <th className="px-2 py-2">状態</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {sum.days.map((d) => (
                <DayRow key={d.date} d={d} ctx={ctx} targetId={target.id} canAsk={canAsk && (d.date <= today || d.dayType !== "work")} settles={settles} back={back} full={full} except={except} comp={comp} />
              ))}
            </tbody>
            <tfoot className="border-t-2 border-line bg-subtle font-medium">
              <tr>
                <td className="px-2 py-2">合計</td>
                <td className="px-2 py-2" colSpan={full ? 3 : 2}>
                  出勤 {sum.attendDays} 日{sum.absentDays ? ` · 欠勤 ${sum.absentDays} 日` : ""}
                </td>
                {full && <td className="px-2 py-2">{fmtHm(sum.workedMin)}</td>}
                <td className="px-2 py-2">{zero(full ? sum.lateMin : sum.lateMin + sum.earlyMin)}</td>
                {full && <td className="px-2 py-2">{zero(sum.earlyMin)}</td>}
                <td className="px-2 py-2">{zero(sum.outsideMin)}</td>
                {full && <td className="px-2 py-2">{zero(sum.nightMin)}</td>}
                <td className="px-2 py-2" colSpan={3}>
                  有給 {fmtDays(sum.paidDays)}
                  {sum.compDays ? ` · 振休 ${fmtDays(sum.compDays)}` : ""}
                  {sum.specialDays ? ` · 特別休暇 ${fmtDays(sum.specialDays)}` : ""}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
      <p className="text-xs text-ink-3">
        休憩は、シフトの休憩の時間に働いていた (出勤〜退勤の中にまるごと入る) ときだけ引きます。早退・遅刻で休憩をとらなかった時間は勤務です。遅刻・早退はシフトの勤務時間のうち出勤前・退勤後の時間 (半日の休暇の日はその半分を除く)。
        休日 (会社の休業日) の打刻は、休日出勤の申請が承認されると出勤日数に入ります。有給・振休・特別休暇は <Link href={`/leave?tab=me${target.id !== user.id ? `&user=${target.id}` : ""}`} className="text-accent hover:underline">有給・休暇</Link> で申請します。
      </p>
    </div>
  );
}

function DayRow({ d, ctx, targetId, canAsk, settles, back, full, except, comp }: { d: DayCalc; ctx: Ctx; targetId: string; canAsk: boolean; settles: boolean; back: string; full: boolean; except: boolean; comp: CompGate }) {
  const off = d.dayType !== "work";
  const warn = d.missing || d.warnings.length > 0;
  const tone = d.date === ctx.today ? "bg-accent-soft/40" : off ? "bg-subtle/60" : "";
  const leaveText = [
    ...d.leaves.map((l) => `${LEAVE_TYPE[l.type].short}${l.slot === "day" ? "" : `(${LEAVE_SLOT[l.slot]})`}`),
    ...(d.holidayWork ? [`休日出勤${d.holidayWork.slot === "day" ? "" : `(${LEAVE_SLOT[d.holidayWork.slot]})`}`] : []),
  ].join(" ");
  const breakText = d.breaks.filter((b) => b.counted).length ? fmtHm(d.breakMin) : d.inMin !== undefined && d.outMin !== undefined ? "0:00" : "";
  const skipped = d.breaks.filter((b) => b.skipped);
  return (
    <tr id={`d-${d.date}`} className={`scroll-mt-24 border-t border-line align-top ${tone}`}>
      <td className="whitespace-nowrap px-2 py-1.5">
        <span className={off ? "text-critical-ink" : "text-ink"}>{mdw(d.date)}</span>
        {d.holiday && <div className="text-[10px] text-ink-3">{d.holiday}</div>}
        <div className="mt-0.5">
          <DayTypeBadge d={d} />
        </div>
        {d.special && <div className="text-[10px] text-accent-ink">{d.special.name} {d.shift.start}〜{d.shift.end}</div>}
      </td>
      <td className="px-2 py-1.5 tabular-nums">{hm(d.inMin)}</td>
      <td className="px-2 py-1.5 tabular-nums">{d.outMin !== undefined && d.outMin >= 1440 ? `翌${clock(d.outMin - 1440)}` : hm(d.outMin)}</td>
      {full && (
        <td className="px-2 py-1.5 tabular-nums">
          {breakText}
          {skipped.length > 0 && <div className="text-[10px] text-ink-3">外した休憩 {skipped.length}</div>}
        </td>
      )}
      {full && <td className="px-2 py-1.5 tabular-nums">{zero(d.workedMin)}</td>}
      <td className="px-2 py-1.5 tabular-nums">{zero(full ? d.lateMin : d.lateMin + d.earlyMin)}</td>
      {full && <td className="px-2 py-1.5 tabular-nums">{zero(d.earlyMin)}</td>}
      <td className="px-2 py-1.5 tabular-nums">{zero(d.outsideMin)}</td>
      {full && <td className="px-2 py-1.5 tabular-nums">{zero(d.nightMin)}</td>}
      <td className="px-2 py-1.5">{leaveText}</td>
      <td className="px-2 py-1.5">
        {d.absent && <Badge tone="critical" dot={false}>欠勤</Badge>}
        {d.working && <Badge tone="good" dot={false}>出勤中</Badge>}
        {d.pending.map((p) => (
          <Badge key={p.id} tone="warn" dot={false}>
            {KIND_LABEL[p.kind]} 申請中
          </Badge>
        ))}
        {warn && <div className="mt-0.5 max-w-[14rem] text-[11px] text-critical-ink">{d.warnings.join(" / ")}</div>}
      </td>
      <td className="px-2 py-1.5">
        {canAsk && (
          <details className="group">
            <summary className="cursor-pointer list-none text-accent hover:underline">{off && !d.holidayWork ? "申請" : "直す"}</summary>
            <div className="mt-2 w-[20rem] max-w-[80vw] space-y-3 rounded-xl border border-line bg-panel p-3 shadow-card">
              {!off || d.holidayWork ? <CorrectionForm d={d} targetId={targetId} back={back} settles={settles} /> : <HolidayWorkForm date={d.date} targetId={targetId} back={back} settles={settles} future={d.date > ctx.today} except={except} clockIn={hm(d.inMin)} clockOut={hm(d.outMin)} comp={comp} />}
              {d.record?.log.length ? (
                <div className="border-t border-line pt-2 text-[11px] text-ink-3">
                  <div className="mb-1 font-medium text-ink-2">打刻の記録</div>
                  <ul className="space-y-0.5">
                    {d.record.log.slice(-8).map((l, i) => (
                      <li key={i}>
                        {jstStamp(l.at).slice(5, 16)} {l.device ? `[${l.device}] ` : ""}{PUNCH_LOG_LABEL[l.kind] ?? l.kind} {l.kind === "in" || l.kind === "out" ? (l.value ?? "") : punchLogText({ kind: l.kind, label: "", value: l.value, before: l.before })}
                        {l.before && (l.kind === "in" || l.kind === "out") ? ` (前: ${l.before})` : ""} · {ctx.db.users.find((u) => u.id === l.by)?.name ?? ""}
                        {l.note ? ` · ${l.note}` : ""}
                      </li>
                    ))}
                  </ul>
                  {canViewAttendance(ctx.user) ? (
                    <Link href={`/attendance?tab=log&from=${d.date}&to=${d.date}&user=${targetId}`} className="mt-1 inline-block text-accent hover:underline">
                      この日の打刻の記録をすべて見る{d.record.log.length > 8 ? ` (${d.record.log.length} 件)` : ""}
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>
          </details>
        )}
      </td>
    </tr>
  );
}

function CorrectionForm({ d, targetId, back, settles }: { d: DayCalc; targetId: string; back: string; settles: boolean }) {
  return (
    <form action={requestAttendance} className="space-y-2">
      <input type="hidden" name="kind" value="correction" />
      <input type="hidden" name="userId" value={targetId} />
      <input type="hidden" name="date" value={d.date} />
      <input type="hidden" name="returnTo" value={back} />
      <div className="text-xs font-medium text-ink">打刻修正 {mdw(d.date)}</div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="出勤">
          <Input name="clockIn" defaultValue={hm(d.inMin)} placeholder="08:00" inputMode="numeric" />
        </Field>
        <Field label="退勤" hint="翌朝は 25:30 など">
          <Input name="clockOut" defaultValue={hm(d.outMin)} placeholder="17:00" inputMode="numeric" />
        </Field>
      </div>
      {d.shift.breaks.length > 0 && (
        <fieldset className="space-y-1 text-xs">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" name="changeBreaks" value="1" /> 休憩を直す (とらなかった休憩にチェック)
          </label>
          {d.shift.breaks.map((b, i) => (
            <label key={i} className="ml-5 flex items-center gap-1.5 text-ink-2">
              <input type="checkbox" name={`skip_${i}`} value="1" defaultChecked={d.breaks[i]?.skipped} /> {b.start}〜{b.end} をとらなかった
            </label>
          ))}
        </fieldset>
      )}
      <Field label="理由" required>
        <Input name="reason" required placeholder="例: 退勤の打刻を忘れた" />
      </Field>
      <PendingButton type="submit" className={buttonClass("primary", "sm")}>
        {settles ? "直す (承認済みにする)" : "打刻修正を申請"}
      </PendingButton>
    </form>
  );
}

/** 休日出勤の申請 (先の日付も可)。振休を取る日も一緒に決められる (休日出勤より前の日 = 振休の前取り。お客様のご要望 2026-12-01「■7」「■8」) */
export function HolidayWorkForm({ date, targetId, back, settles, future, except, clockIn, clockOut, comp }: { date?: string; targetId: string; back: string; settles: boolean; future?: boolean; except: boolean; clockIn?: string; clockOut?: string; /** 振休の上限 (取る日の決まっていない振休の日数・上限・必須か)。お客様のご要望 2026-12-11「■7」 */ comp: CompGate }) {
  return (
    <form action={requestAttendance} className="space-y-2">
      <input type="hidden" name="kind" value="holiday_work" />
      <input type="hidden" name="userId" value={targetId} />
      <input type="hidden" name="returnTo" value={back} />
      {date ? (
        <>
          <input type="hidden" name="date" value={date} />
          <div className="text-xs font-medium text-ink">休日出勤 {mdw(date)} (承認で振休が付きます)</div>
        </>
      ) : (
        <Field label="休日出勤する日 (会社の休業日)" required>
          <Input type="date" name="date" required />
        </Field>
      )}
      <Field label="区分">
        <Select name="slot" defaultValue="day">
          <option value="day">終日 (振休 1 日)</option>
          <option value="am">午前 (振休 0.5 日)</option>
          <option value="pm">午後 (振休 0.5 日)</option>
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label={future || !date ? "出勤の予定" : "出勤"} hint={future || !date ? "空で可 (打刻は当日)" : "打刻があれば空で可"}>
          <Input name="clockIn" defaultValue={clockIn} placeholder="08:00" inputMode="numeric" />
        </Field>
        <Field label={future || !date ? "退勤の予定" : "退勤"}>
          <Input name="clockOut" defaultValue={clockOut} placeholder="17:20" inputMode="numeric" />
        </Field>
      </div>
      <CompDateGate untaken={comp.untaken} limit={comp.limit} require={comp.require} except={except} showDays={comp.showDays} />
      <Field label="理由" required>
        <Input name="reason" required placeholder="例: 現場の納品のため" />
      </Field>
      <PendingButton type="submit" className={buttonClass("primary", "sm")}>
        {settles ? "休日出勤を登録 (承認済み)" : "休日出勤を申請"}
      </PendingButton>
    </form>
  );
}

/**
 * 休日出勤の日付の変更 (お客様のご要望 2026-12-11「■5」)。申請中の休日出勤と、まだ来ていない承認済みの休日出勤。
 * 承認済みは、変更が承認されたときに予定表の「休日出勤」と振休が新しい日付に移る (承認されるまでは今の日付のまま。店長・管理者の変更はそのまま反映)
 */
export function HolidayWorkChangeForm({ r, back, settles, except, comp }: { r: AttendanceRequest; back: string; settles: boolean; except: boolean; comp: CompGate }) {
  return (
    <details className="group" data-testid="holiday-change">
      <summary className="cursor-pointer list-none text-xs text-accent hover:underline">日付を変更</summary>
      <form action={changeHolidayWork} className="mt-2 w-[20rem] max-w-[80vw] space-y-2 rounded-xl border border-line bg-panel p-3 shadow-card">
        <input type="hidden" name="id" value={r.id} />
        <input type="hidden" name="returnTo" value={back} />
        <div className="text-[11px] text-ink-3">今の日付: {mdw(r.date)} {LEAVE_SLOT[r.slot ?? "day"]} ({r.number})</div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="新しい休日出勤の日" required>
            <Input type="date" name="date" defaultValue={r.date} required />
          </Field>
          <Field label="区分">
            <Select name="slot" defaultValue={r.slot ?? "day"}>
              <option value="day">終日</option>
              <option value="am">午前</option>
              <option value="pm">午後</option>
            </Select>
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="出勤の予定" hint="空で可">
            <Input name="clockIn" defaultValue={r.clockIn} placeholder="08:00" inputMode="numeric" />
          </Field>
          <Field label="退勤の予定">
            <Input name="clockOut" defaultValue={r.clockOut} placeholder="17:20" inputMode="numeric" />
          </Field>
        </div>
        <CompDateGate untaken={comp.untaken} limit={comp.limit} require={comp.require} except={except} showDays={comp.showDays} defaultDate={r.comp?.date} defaultSlot={r.comp && r.comp.slot !== (r.slot ?? "day") ? r.comp.slot : ""} testId="holiday-change-comp" />
        <Field label="理由">
          <Input name="reason" defaultValue={r.reason} />
        </Field>
        <p className="text-[11px] text-ink-3">{settles ? "変更すると、予定表の「休日出勤」と振休がすぐに新しい日付に移ります。" : r.status === "approved" ? "店長の承認で移ります。承認されるまでは今の日付のままです。" : "新しい日付で申請し直します。"}</p>
        <PendingButton type="submit" className={buttonClass("primary", "sm")}>{settles ? "日付を変更する" : "日付の変更を申請"}</PendingButton>
      </form>
    </details>
  );
}
