import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getDb, syncDb } from "@/lib/db/store";
import { countsText, planCounts, planTrialReset, trialConfig, trialCutoff } from "@/lib/hr/trial-reset";
import { runTrialReset } from "@/lib/hr/trial-reset-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 勤怠の確認の期間の記録を消す (src/lib/hr/trial-reset.ts)。ichijoya の crontab から期間の翌日 0:00 に呼ぶ (deploy/run-task.sh attendance-trial)。
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3000/api/cron/attendance-trial"         … 期間が過ぎていれば消す (1 回だけ)
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3000/api/cron/attendance-trial?dry=1"   … 今消すとしたら何件か (書かない)
 */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (new URL(req.url).searchParams.get("dry") === "1") {
    await syncDb();
    const db = getDb();
    const cfg = trialConfig(db);
    if (!cfg) return NextResponse.json({ ran: false, reason: "確認の期間が決まっていません" });
    const plan = planTrialReset(db, cfg.until);
    const counts = planCounts(plan);
    return NextResponse.json({ ran: false, dry: true, config: cfg, cutoff: trialCutoff(cfg.until), counts, text: countsText(counts), keep: plan.keep });
  }
  const r = await runTrialReset();
  return NextResponse.json(r);
}
