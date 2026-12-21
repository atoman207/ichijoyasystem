import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { canViewAttendanceOf, canViewLeaveBalanceOf } from "@/lib/auth/permissions";
import { documentSettings } from "@/lib/doc-settings";
import { attendanceEmployees, attendanceMonthOf, attendancePeriod, attendanceSettings, fixedOvertimeOf, periodSummary, staffCategory } from "@/lib/hr/timecard";
import { matchCastimeRecords } from "@/lib/hr/castime-month";
import { readCastimeFile } from "@/lib/hr/castime-store";
import { beforeTimecards, simpleFromCastime, simpleFromSummary, type SimpleSheet } from "@/lib/hr/simple-sheet";
import { kpiSettings } from "@/lib/kpi-settings";
import { PrintToolbar } from "@/components/features/PrintToolbar";
import { SheetDayTable, SheetFigures } from "@/components/attendance/SimpleSheetView";

export const dynamic = "force-dynamic";

/**
 * 出勤表の印刷 (1 人 = 1 枚、A4 縦)。上に 出勤日数・実働時間・残業時間・有給・振休 (取得と残り)、下に日ごとの表 (simple-sheet.ts)。
 * ?month=YYYY-MM (20 日締め) &user=<社員> (なければ見られる全員。役員は除く)。打刻を使う前の月はキャスタイムの勤務記録表 (取り込んだ PDF) から
 */
export default async function AttendancePrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = await syncDb();
  const today = toDateKey(new Date());
  const ym = sp.month && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : attendanceMonthOf(db, today);
  const { from, to } = attendancePeriod(db, ym);
  const s = attendanceSettings(db);
  const clerks = kpiSettings(db).clerkUserIds;
  const all = attendanceEmployees(db).filter((u) => canViewAttendanceOf(user, u));
  const users = sp.user ? all.filter((u) => u.id === sp.user) : all.filter((u) => staffCategory(s, u, clerks) !== "officer");
  if (!users.length) redirect(`/attendance?tab=sheet&err=${encodeURIComponent("印刷できる出勤表がありません。")}`);
  const castime = beforeTimecards(s.startDate, to) ? await readCastimeFile(ym) : null;
  const matches = castime ? matchCastimeRecords(db, castime.records) : [];
  const sheets = users
    .map((u) => {
      const bal = canViewLeaveBalanceOf(user, u);
      const part = staffCategory(s, u, clerks) === "part";
      if (castime) {
        const rec = matches.find((m) => m.user?.id === u.id)?.rec;
        if (!rec) return undefined;
        const fixed = fixedOvertimeOf(s, u, clerks, rec.from);
        return { u, sheet: simpleFromCastime(rec, { part, fixedMin: fixed.on ? fixed.min : undefined, showBalance: bal }) };
      }
      return { u, sheet: simpleFromSummary(periodSummary(db, u, from, to, today, clerks), bal) };
    })
    .filter((x): x is { u: (typeof users)[number]; sheet: SimpleSheet } => Boolean(x));
  if (!sheets.length) redirect(`/attendance?tab=sheet&month=${ym}&err=${encodeURIComponent("この月の出勤表がありません (キャスタイムの勤務記録表を取り込むと表示できます)。")}`);
  const company = documentSettings(db).companyName;
  const [y, m] = ym.split("-").map(Number);
  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 portrait; margin: 8mm; } * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } .sheet { break-after: page; } .sheet:last-child { break-after: auto; }"}</style>
      <PrintToolbar backHref={`/attendance?tab=sheet&month=${ym}`} />
      {sheets.map(({ u, sheet }) => (
        <section key={u.id} className="sheet mx-auto mb-6 w-[210mm] max-w-full bg-white px-[8mm] py-[6mm] text-ink shadow print:mb-0 print:w-auto print:px-0 print:py-0 print:shadow-none">
          <div className="mb-2 flex items-end justify-between gap-3">
            <div>
              <h1 className="text-lg font-semibold">
                出勤表 {y}年{m}月分
              </h1>
              <p className="text-sm text-ink-2">
                <span className="font-semibold text-ink">{u.name}</span> · {db.stores.find((x) => x.id === u.storeId)?.shortName ?? ""} · {sheet.from.replaceAll("-", "/")}〜{sheet.to.replaceAll("-", "/")}
              </p>
            </div>
            <p className="text-right text-[10px] text-ink-3">
              {company}
              <br />
              {sheet.source === "castime" ? "キャスタイムの勤務記録表から" : `出力 ${today.replaceAll("-", "/")}`}
            </p>
          </div>
          <SheetFigures sheet={sheet} print />
          <div className="mt-3">
            <SheetDayTable sheet={sheet} print />
          </div>
        </section>
      ))}
    </div>
  );
}
