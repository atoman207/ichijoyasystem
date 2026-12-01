import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canViewAttendance, canViewAttendanceOf } from "@/lib/auth/permissions";
import { toCsv } from "@/lib/csv";
import { toDateKey } from "@/lib/format";
import { isDateKey, shiftDays } from "@/lib/hr/leave";
import { PUNCH_LOG_MAX_DAYS, jstStamp, punchLogActor, punchLogRows, punchLogText, punchLogUsers, type PunchLogKind } from "@/lib/hr/punch-log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 打刻の記録の CSV (勤怠 →「打刻の記録」と同じ条件)。/api/attendance/punch-log?from=&to=&user=&device=&kind=
 * 店長は自店舗の社員、本部・管理者は全員 (退職した社員の記録も含む)。書き出しは変更履歴に残す
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const user = await getSessionUser();
  if (!user || !canViewAttendance(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const p = new URL(req.url).searchParams;
  const db = await syncDb();
  const today = toDateKey(new Date());
  const to = isDateKey(p.get("to") ?? "") ? p.get("to")! : today;
  const from = isDateKey(p.get("from") ?? "") ? p.get("from")! : shiftDays(to, -6);
  if (to < from || to > shiftDays(from, PUNCH_LOG_MAX_DAYS)) return NextResponse.json({ error: `期間を正しく指定してください (${PUNCH_LOG_MAX_DAYS} 日以内)。` }, { status: 400 });
  const users = punchLogUsers(db, from, to, (u) => canViewAttendanceOf(user, u));
  const kind: PunchLogKind = p.get("kind") === "stamp" || p.get("kind") === "changes" ? (p.get("kind") as PunchLogKind) : "all";
  const rows = punchLogRows(db, { from, to, users, userId: p.get("user") || undefined, device: p.get("device") || undefined, kind });
  const store = (id: string) => db.stores.find((s) => s.id === id)?.shortName ?? id;
  const out: (string | number)[][] = [["操作の日時", "社員", "所属店舗", "勤務日", "操作", "内容", "時刻", "直す前", "経路", "端末", "操作した人", "申請", "理由・メモ"]];
  for (const r of rows) {
    out.push([jstStamp(r.at), r.userName, store(r.storeId), r.date, r.label, punchLogText(r), r.value ?? "", r.before ?? "", r.viaLabel, r.device ?? "", punchLogActor(r), r.request?.number ?? "", r.note ?? ""]);
  }
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "attendance", entityId: `punch-log:${from}`, entityLabel: `打刻の記録 ${from}〜${to}`, summary: `打刻の記録を書き出し: ${from}〜${to} (${rows.length} 件)` });
  });
  const name = `打刻の記録_${from.replace(/-/g, "")}-${to.replace(/-/g, "")}.csv`;
  return new NextResponse(toCsv(out), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "no-store" },
  });
}
