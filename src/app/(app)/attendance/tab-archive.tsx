import Link from "@/components/ui/Link";
import { Download, Printer } from "lucide-react";
import { canManageAttendance } from "@/lib/auth/permissions";
import { attendanceFileName } from "@/lib/hr/attendance-xlsx";
import { attendanceMonthOf, attendancePeriod } from "@/lib/hr/timecard";
import { fmtDate } from "@/lib/format";
import { Badge, Card, CardHeader, Note, Table, Td, Th, Tr, buttonClass } from "@/components/ui";
import { monthChoices, ymLabel, type Ctx } from "./parts";

/**
 * 保管・出力 (紙で保管しなくてよいように、勤怠の記録を月ごとにいつでも開いて出力する。お客様のご要望 2026-12-01「■6」)。
 * 本人 = 自分の勤務記録。本部・管理者 = 全員の勤務記録・日ごとの記録の CSV・労務士へ送った勤務表。記録を消す操作はない (直した記録も残る)
 */
export function ArchiveTab({ ctx }: { ctx: Ctx }) {
  const { db, user, today, settings } = ctx;
  const manage = canManageAttendance(user);
  const cur = attendanceMonthOf(db, today);
  const start = settings.startDate ? attendanceMonthOf(db, settings.startDate) : "";
  const months = monthChoices(ctx).filter((m) => m <= cur && ((start && m >= start) || db.attendanceMonths.some((x) => x.yearMonth === m)));
  return (
    <div className="space-y-4">
      <Note>
        出勤・退勤の打刻、打刻修正 (直す前の時刻・直した人・理由)、有給・振休・休日出勤、労務士へ送った勤務表を、月ごとに電子データで保管しています。必要なときにここから画面で確かめ、印刷 (PDF で保存) や CSV で出力できます。打刻の記録を消す操作はありません。
      </Note>
      <Card padded={false}>
        <div className="p-4 pb-0">
          <CardHeader title="月ごとの記録" description="20 日締め。「勤務記録」は 1 人 1 枚 (A4)。印刷の画面で送信先を PDF にすると PDF で保存できます" />
        </div>
        <Table className="rounded-none border-0 shadow-none" minWidth="min-w-[720px]">
          <thead>
            <tr>
              <Th>月</Th>
              <Th>期間</Th>
              <Th>自分の勤務記録</Th>
              {manage && <Th>全員の勤務記録</Th>}
              {manage && <Th>労務士へ送る勤務表</Th>}
            </tr>
          </thead>
          <tbody>
            {months.map((m) => {
              const { from, to } = attendancePeriod(db, m);
              const month = db.attendanceMonths.find((x) => x.yearMonth === m);
              const punched = Boolean(start && m >= start);
              return (
                <Tr key={m}>
                  <Td className="font-medium">{ymLabel(m)}</Td>
                  <Td className="text-xs text-ink-2">{fmtDate(from)}〜{fmtDate(to)}</Td>
                  <Td>
                    {punched ? (
                      <div className="flex flex-wrap gap-1.5">
                        <Link href={`/attendance?tab=sheet&month=${m}`} className={buttonClass("ghost", "sm")}>見る</Link>
                        <Link href={`/print/attendance?month=${m}&user=${user.id}`} target="_blank" className={buttonClass("ghost", "sm")}><Printer aria-hidden /> 印刷・PDF</Link>
                      </div>
                    ) : (
                      <span className="text-xs text-ink-3">打刻を使い始める前</span>
                    )}
                  </Td>
                  {manage && (
                    <Td>
                      {punched ? (
                        <div className="flex flex-wrap gap-1.5">
                          <Link href={`/print/attendance?month=${m}`} target="_blank" className={buttonClass("ghost", "sm")}><Printer aria-hidden /> 印刷・PDF</Link>
                          <a href={`/api/attendance/records?month=${m}`} className={buttonClass("ghost", "sm")}><Download aria-hidden /> CSV</a>
                        </div>
                      ) : (
                        <span className="text-xs text-ink-3">-</span>
                      )}
                    </Td>
                  )}
                  {manage && (
                    <Td>
                      {month ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={month.sentAt ? "good" : month.status === "final" ? "info" : "neutral"} dot={false}>{month.sentAt ? `送信済み ${fmtDate(month.sentAt.slice(0, 10))}` : month.status === "final" ? "確定" : "下書き"}</Badge>
                          <Link href={`/attendance?tab=monthly&id=${month.id}`} className={buttonClass("ghost", "sm")}>見る</Link>
                          <a href={`/api/attendance/xlsx?id=${encodeURIComponent(month.id)}`} className={buttonClass("ghost", "sm")}><Download aria-hidden /> {attendanceFileName(month)}</a>
                        </div>
                      ) : (
                        <span className="text-xs text-ink-3">まだありません</span>
                      )}
                    </Td>
                  )}
                </Tr>
              );
            })}
            {months.length === 0 && (
              <Tr>
                <Td colSpan={5} className="py-6 text-center text-sm text-ink-3">打刻を使い始めると、月ごとの記録がここに並びます</Td>
              </Tr>
            )}
          </tbody>
        </Table>
      </Card>
      {manage && (
        <Card>
          <CardHeader title="期間を指定して出力" description="全員の日ごとの記録 (出勤・退勤・休憩・勤務・遅刻・早退・残業・深夜・休暇・打刻した端末・打刻の修正の記録)" />
          <form method="get" action="/api/attendance/records" className="flex flex-wrap items-end gap-2">
            <label className="block text-sm"><span className="label">はじめの日</span><input type="date" name="from" required defaultValue={settings.startDate || undefined} className="field" /></label>
            <label className="block text-sm"><span className="label">おわりの日</span><input type="date" name="to" required defaultValue={today} className="field" /></label>
            <button type="submit" className={buttonClass("secondary", "md")}><Download aria-hidden /> CSV を出力</button>
          </form>
        </Card>
      )}
    </div>
  );
}
