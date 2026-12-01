import Link from "@/components/ui/Link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { punchTable, type PunchRow } from "@/lib/hr/punch-board";
import { isDateKey, shiftDays } from "@/lib/hr/leave";
import { dayTypeOf } from "@/lib/hr/timecard";
import { Card, CardHeader, Field, Input, StoreTag, buttonClass } from "@/components/ui";
import { mdw, type Ctx } from "./parts";

/** 全員の出退勤 (誰が何時に出勤・退勤したか。全社員が見られる。お客様のご要望 2026-12-01「■5」)。1 日 (端末の名前つき) / 1 週間 */
export function EveryoneTab({ ctx }: { ctx: Ctx }) {
  const { db, sp, today, settings } = ctx;
  const week = sp.view === "week";
  const date = sp.date && isDateKey(sp.date) && sp.date <= shiftDays(today, 60) ? sp.date : today;
  const monday = shiftDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
  const from = week ? monday : date;
  const { dates, rows } = punchTable(db, from, week ? 7 : 1);
  const stores = db.stores.filter((s) => rows.some((r) => r.user.storeId === s.id));
  const step = week ? 7 : 1;
  const href = (d: string, v = week) => `/attendance?tab=everyone&date=${d}${v ? "&view=week" : ""}`;
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-end gap-2">
          <Link href={href(shiftDays(from, -step))} className={buttonClass("secondary", "md")} aria-label={week ? "前の週" : "前の日"}>
            <ChevronLeft aria-hidden />
          </Link>
          <form method="get" action="/attendance" className="flex items-end gap-2">
            <input type="hidden" name="tab" value="everyone" />
            {week && <input type="hidden" name="view" value="week" />}
            <Field label={week ? "週" : "日付"}>
              <Input type="date" name="date" defaultValue={date} />
            </Field>
            <button type="submit" className={buttonClass("secondary", "md")}>表示</button>
          </form>
          <Link href={href(shiftDays(from, step))} className={buttonClass("secondary", "md")} aria-label={week ? "次の週" : "次の日"}>
            <ChevronRight aria-hidden />
          </Link>
          <Link href={href(today)} className={buttonClass("ghost", "md")}>今日</Link>
          <span className="ml-auto inline-flex overflow-hidden rounded-xl border border-line text-sm">
            <Link href={href(date, false)} className={`px-3 py-2 ${week ? "text-ink-2 hover:bg-subtle" : "bg-accent text-white"}`}>1 日</Link>
            <Link href={href(date, true)} className={`px-3 py-2 ${week ? "bg-accent text-white" : "text-ink-2 hover:bg-subtle"}`}>1 週間</Link>
          </span>
        </div>
      </Card>
      <Card padded={false}>
        <div className="p-4 pb-2">
          <CardHeader title={week ? `${mdw(from)}〜${mdw(shiftDays(from, 6))}` : mdw(date)} description="出勤・退勤の時刻です (全社員が見られます)。打刻の修正は、勤務表の「直す」から申請します" />
        </div>
        <div className="overflow-x-auto">
          <table className={`w-full text-left text-sm ${week ? "min-w-[820px]" : "min-w-[520px]"}`} data-testid="everyone-table">
            <thead className="bg-subtle text-xs text-ink-2">
              <tr>
                <th className="px-3 py-2">社員</th>
                {week ? (
                  dates.map((d) => (
                    <th key={d} className={`px-2 py-2 ${dayTypeOf(db, settings, d) !== "work" ? "text-critical-ink" : ""}`}>
                      {mdw(d)}
                    </th>
                  ))
                ) : (
                  <>
                    <th className="px-3 py-2">状況</th>
                    <th className="px-3 py-2">出勤</th>
                    <th className="px-3 py-2">退勤</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {stores.flatMap((s) =>
                rows
                  .filter((r) => r.user.storeId === s.id)
                  .map((r, i) => (
                    <tr key={r.user.id} className="border-t border-line align-top">
                      <td className="whitespace-nowrap px-3 py-2">
                        <span className="font-medium text-ink">{r.user.name}</span> {i === 0 || !week ? <StoreTag store={s} short /> : null}
                      </td>
                      {week ? (
                        r.cells.map((c) => (
                          <td key={c.date} className="px-2 py-2 text-xs tabular-nums text-ink">
                            {c.clockIn || c.clockOut ? `${c.clockIn ?? "-"}〜${c.clockOut ?? ""}` : c.off ? <span className="text-ink-3">{offLabel(c)}</span> : ""}
                          </td>
                        ))
                      ) : (
                        <DayCells c={r.cells[0]} />
                      )}
                    </tr>
                  )),
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

const offLabel = (c: PunchRow) => (c.off === "day" ? "休暇" : c.off === "am" ? "午前 休暇" : "午後 休暇");

function DayCells({ c }: { c: PunchRow }) {
  const state = c.state === "in" ? "出勤中" : c.state === "done" ? "退勤済み" : c.state === "outOnly" ? "退勤だけ" : c.off ? offLabel(c) : "未出勤";
  return (
    <>
      <td className={`px-3 py-2 ${c.state === "in" ? "font-medium text-good-ink" : c.state === "done" ? "text-accent-ink" : "text-ink-3"}`}>
        {state}
        {c.state !== "none" && c.off && c.off !== "day" ? <span className="ml-1 text-xs text-ink-3">({offLabel(c)})</span> : null}
        {c.special && <div className="text-xs text-ink-3">変則勤務 {c.special}</div>}
      </td>
      <td className="px-3 py-2 tabular-nums">
        {c.clockIn ?? ""}
        {c.inDevice && <div className="text-[11px] text-ink-3">{c.inDevice}</div>}
      </td>
      <td className="px-3 py-2 tabular-nums">
        {c.clockOut ?? ""}
        {c.outDevice && <div className="text-[11px] text-ink-3">{c.outDevice}</div>}
      </td>
    </>
  );
}
