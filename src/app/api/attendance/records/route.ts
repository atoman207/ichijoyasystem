import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canManageAttendance } from "@/lib/auth/permissions";
import { toCsv } from "@/lib/csv";
import { toDateKey } from "@/lib/format";
import { kpiSettings } from "@/lib/kpi-settings";
import { LEAVE_SLOT, LEAVE_TYPE, isDateKey, shiftDays } from "@/lib/hr/leave";
import { DAY_TYPE, STAFF_CATEGORY, attendancePeriod, clock, fmtHm, leavesByDate, periodSummary } from "@/lib/hr/timecard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 勤怠の記録の CSV (全員・日ごと。法定の保存期間の記録をいつでも出力する。お客様のご要望 2026-12-01「■6」)
 * /api/attendance/records?month=2027-01 または ?from=&to= (最長 3 年と 1 か月)。本部・管理者。退職した社員 (打刻・休暇の記録がある人) も含む
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const user = await getSessionUser();
  if (!user || !canManageAttendance(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const p = new URL(req.url).searchParams;
  const db = await syncDb();
  const today = toDateKey(new Date());
  const month = p.get("month");
  const range = month && /^\d{4}-\d{2}$/.test(month) ? attendancePeriod(db, month) : { from: p.get("from") ?? "", to: p.get("to") ?? "" };
  if (!isDateKey(range.from) || !isDateKey(range.to) || range.to < range.from || range.to > shiftDays(range.from, 1130)) return NextResponse.json({ error: "期間を正しく指定してください (3 年以内)。" }, { status: 400 });
  const clerks = kpiSettings(db).clerkUserIds;
  const ids = new Set([
    ...db.attendanceDays.filter((r) => r.date >= range.from && r.date <= range.to).map((r) => r.userId),
    ...db.leaveRequests.filter((r) => r.status === "approved" && r.dates.some((d) => d >= range.from && d <= range.to)).map((r) => r.userId),
    ...db.users.filter((u) => u.active && !u.signupStatus).map((u) => u.id),
  ]);
  const users = db.users.filter((u) => ids.has(u.id));
  const out: (string | number)[][] = [["社員", "所属店舗", "区分", "日付", "日の種類", "シフト", "出勤", "退勤", "休憩", "勤務時間", "遅刻", "早退", "残業 (シフト外)", "深夜", "休暇", "休日出勤", "状態", "出勤の端末", "退勤の端末", "打刻の修正・記録"]];
  const z = (m: number) => (m > 0 ? fmtHm(m) : "");
  const t = (m?: number) => (m === undefined ? "" : clock(m));
  const at = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  for (const u of users) {
    // 期間が長いときは 1 年ごとに計算する (periodSummary は 400 日まで)
    for (let from = range.from; from <= range.to; from = shiftDays(from, 366)) {
      const to = shiftDays(from, 365) < range.to ? shiftDays(from, 365) : range.to;
      const sum = periodSummary(db, u, from, to, today, clerks);
      const leaves = leavesByDate(db.leaveRequests, u.id, from, to);
      for (const d of sum.days) {
        const ls = leaves.get(d.date) ?? [];
        const log = d.record?.log ?? [];
        if (d.inMin === undefined && d.outMin === undefined && !ls.length && !d.holidayWork && !d.absent && !log.length) continue;
        out.push([
          u.name,
          db.stores.find((s) => s.id === u.storeId)?.shortName ?? u.storeId,
          STAFF_CATEGORY[sum.category].short,
          d.date,
          DAY_TYPE[d.dayType],
          `${d.special ? `変則勤務 ${d.special.name} ` : ""}${d.shift.start}〜${d.shift.end}`,
          t(d.inMin),
          t(d.outMin),
          z(d.breakMin),
          z(d.workedMin),
          z(d.lateMin),
          z(d.earlyMin),
          z(d.outsideMin),
          z(d.nightMin),
          ls.map((l) => `${LEAVE_TYPE[l.type].label}(${LEAVE_SLOT[l.slot]})`).join(" "),
          d.holidayWork ? LEAVE_SLOT[d.holidayWork.slot] : "",
          [d.absent ? "欠勤" : "", d.missing ? "打刻漏れ" : "", d.pending.length ? "申請中" : ""].filter(Boolean).join(" "),
          log.findLast((l) => l.kind === "in")?.device ?? "",
          log.findLast((l) => l.kind === "out")?.device ?? "",
          log.filter((l) => l.kind !== "in" && l.kind !== "out").map((l) => `${at(l.at)} ${l.value ?? ""}${l.before ? ` (前: ${l.before})` : ""}${l.device ? ` [${l.device}]` : ""} ${db.users.find((x) => x.id === l.by)?.name ?? ""}${l.note ? ` ${l.note}` : ""}`).join(" / "),
        ]);
      }
    }
  }
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "attendance", entityId: `records:${range.from}`, entityLabel: `勤怠の記録 ${range.from}〜${range.to}`, summary: `勤怠の記録 (全員・日ごと) を書き出し: ${range.from}〜${range.to} (${out.length - 1} 行)` });
  });
  const name = `勤怠の記録_${range.from.replace(/-/g, "")}-${range.to.replace(/-/g, "")}.csv`;
  return new NextResponse(toCsv(out), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "no-store" },
  });
}
