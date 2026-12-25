import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getDb, syncDb } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { isDateKey } from "@/lib/hr/leave";
import { planAutoGrants } from "@/lib/hr/leave-auto-grant";
import { runLeaveAutoGrant } from "@/lib/hr/leave-auto-grant-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 付与日の来た社員に有給を付与する (src/lib/hr/leave-auto-grant.ts)。毎日 0:01 に deploy/run-task.sh から呼ぶ。
 *   ?dry=1 (&on=YYYY-MM-DD) … その日に付与する社員と日数の確認 (書かない)
 */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  await syncDb();
  const q = new URL(req.url).searchParams;
  if (q.get("dry") === "1") {
    const on = q.get("on");
    const plan = planAutoGrants(getDb(), isDateKey(on) ? on : toDateKey(new Date()));
    return NextResponse.json({
      dry: true,
      due: plan.due.map((d) => ({ userId: d.user.id, date: d.date, days: d.days })),
      hold: plan.hold.map((h) => ({ userId: h.user.id, date: h.date, reason: h.reason })),
    });
  }
  return NextResponse.json(await runLeaveAutoGrant());
}
