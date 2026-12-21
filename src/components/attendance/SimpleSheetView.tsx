import { fmtDays } from "@/lib/hr/leave";
import { fmtHm } from "@/lib/hr/timecard";
import type { SheetTone, SimpleSheet } from "@/lib/hr/simple-sheet";

/** 出勤表の上の数字 (大きく 5 つ + あるときだけの項目)。画面の勤務表と印刷で共通 */
export function SheetFigures({ sheet, print }: { sheet: SimpleSheet; print?: boolean }) {
  const big = print ? "text-xl" : "text-2xl";
  const box = `rounded-xl border border-line bg-panel ${print ? "px-2 py-1.5" : "px-3 py-2"}`;
  const leaveBox = (label: string, taken: number, remaining?: number) => (
    <div className={box}>
      <div className="text-xs text-ink-2">{label}</div>
      <div className="mt-0.5 flex items-baseline gap-2">
        <span className={`${big} font-semibold tabular-nums text-ink`}>{fmtDays(taken).replace(" 日", "")}</span>
        <span className="text-xs text-ink-2">日 取得</span>
      </div>
      {remaining !== undefined && (
        <div className="text-xs text-ink-2">
          残り <span className="font-semibold tabular-nums text-ink">{fmtDays(remaining)}</span>
        </div>
      )}
    </div>
  );
  const extras = [
    sheet.holidayWorkDays > 0 && `休日出勤 ${fmtDays(sheet.holidayWorkDays)}`,
    sheet.absentDays > 0 && `欠勤 ${fmtDays(sheet.absentDays)}`,
    sheet.lateEarlyMin > 0 && `遅刻・早退 ${fmtHm(sheet.lateEarlyMin)}`,
    sheet.specialDays > 0 && `特別休暇 ${fmtDays(sheet.specialDays)}`,
  ].filter(Boolean) as string[];
  return (
    <div className="@container" data-testid="sheet-figures">
      <div className="grid grid-cols-2 gap-2 @xl:grid-cols-5">
        <div className={box}>
          <div className="text-xs text-ink-2">出勤日数</div>
          <div className="mt-0.5 flex items-baseline gap-1">
            <span className={`${big} font-semibold tabular-nums text-ink`}>{fmtDays(sheet.attendDays).replace(" 日", "")}</span>
            <span className="text-xs text-ink-2">日</span>
          </div>
        </div>
        <div className={box}>
          <div className="text-xs text-ink-2">実働時間</div>
          <div className={`mt-0.5 ${big} font-semibold tabular-nums text-ink`}>{fmtHm(sheet.workedMin)}</div>
        </div>
        <div className={box}>
          <div className="text-xs text-ink-2">残業時間</div>
          <div className={`mt-0.5 ${big} font-semibold tabular-nums text-ink`}>{fmtHm(sheet.overtimeMin)}</div>
          {!sheet.part && sheet.fixedMin !== undefined && (
            <div className="text-[11px] leading-tight text-ink-3">
              固定残業 {fmtHm(sheet.fixedMin)} を超えた分 {fmtHm(sheet.overFixedMin)}
            </div>
          )}
        </div>
        {leaveBox("有給", sheet.paidTaken, sheet.paidRemaining)}
        {leaveBox("振休", sheet.compTaken, sheet.compRemaining)}
      </div>
      {extras.length > 0 && <p className="mt-2 text-sm text-ink-2">{extras.join("　/　")}</p>}
    </div>
  );
}

const TONE: Record<SheetTone, string> = {
  work: "",
  none: "",
  off: "bg-subtle/70 text-ink-3",
  leave: "bg-good-soft/60",
  holiday: "bg-accent-soft/60",
  absent: "bg-critical-soft/60",
};

const LABEL_TONE: Record<SheetTone, string> = {
  work: "text-ink",
  none: "text-ink-3",
  off: "text-ink-3",
  leave: "font-medium text-good-ink",
  holiday: "font-medium text-accent-ink",
  absent: "font-medium text-critical-ink",
};

/** 日ごとの表 (読むだけ。区分・出勤・退勤・休憩・実働・残業・メモ) */
export function SheetDayTable({ sheet, print }: { sheet: SimpleSheet; print?: boolean }) {
  const cell = print ? "border border-line px-1 py-[1px]" : "px-2 py-1.5";
  const hm = (m: number) => (m > 0 ? fmtHm(m) : "");
  return (
    <table className={`w-full border-collapse text-left ${print ? "text-[10px]" : "min-w-[560px] text-xs"}`}>
      <thead className="bg-subtle text-ink-2">
        <tr>
          {["日付", "区分", "出勤", "退勤", "休憩", "実働", "残業", "メモ"].map((h) => (
            <th key={h} className={`${cell} font-medium`}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sheet.days.map((d) => (
          <tr key={d.date} className={`${print ? "" : "border-t border-line"} ${TONE[d.tone]}`}>
            <td className={`${cell} whitespace-nowrap tabular-nums`}>
              {Number(d.date.slice(5, 7))}/{Number(d.date.slice(8))} <span className={d.weekday === "日" ? "text-critical-ink" : d.weekday === "土" ? "text-accent-ink" : ""}>({d.weekday})</span>
            </td>
            <td className={`${cell} ${LABEL_TONE[d.tone]}`}>{d.label}</td>
            <td className={`${cell} tabular-nums`}>{d.in ?? ""}</td>
            <td className={`${cell} tabular-nums`}>{d.out ?? ""}</td>
            <td className={`${cell} tabular-nums`}>{d.in || d.out ? hm(d.breakMin) : ""}</td>
            <td className={`${cell} tabular-nums`}>{hm(d.workedMin)}</td>
            <td className={`${cell} tabular-nums`}>{hm(d.overtimeMin)}</td>
            <td className={`${cell} text-ink-2`}>{d.memo}</td>
          </tr>
        ))}
      </tbody>
      <tfoot className="bg-subtle font-medium">
        <tr>
          <td className={cell}>合計</td>
          <td className={cell}>出勤 {fmtDays(sheet.attendDays)}</td>
          <td className={cell} colSpan={3} />
          <td className={`${cell} tabular-nums`}>{fmtHm(sheet.workedMin)}</td>
          <td className={`${cell} tabular-nums`}>{fmtHm(sheet.overtimeMin)}</td>
          <td className={cell}>
            {[sheet.paidTaken > 0 && `有給 ${fmtDays(sheet.paidTaken)}`, sheet.compTaken > 0 && `振休 ${fmtDays(sheet.compTaken)}`].filter(Boolean).join("・")}
          </td>
        </tr>
      </tfoot>
    </table>
  );
}
