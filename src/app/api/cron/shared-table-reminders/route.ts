import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { runSharedTableReminders } from "@/lib/shared-tables/reminders-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 共有の表の期限のお知らせ (定期実行。deploy/run-task.sh shared-table-reminders。CRON_SECRET で確かめる) */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const r = await runSharedTableReminders();
  return NextResponse.json({ ok: true, ...r });
}
