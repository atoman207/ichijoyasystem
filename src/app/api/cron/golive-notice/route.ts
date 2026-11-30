import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { addAudit, getDb, mutate, nowIso, syncDb } from "@/lib/db/store";
import { GOLIVE_NOTICE_ID, GOLIVE_NOTICE_INTRO, GOLIVE_NOTICE_TITLE, addGoliveNotice, goliveRecipients } from "@/lib/golive-notice";
import { mentionNotices } from "@/lib/notify/events";
import { sendAndRecord } from "@/lib/notify/send";

/**
 * 本番の運用の開始 (2026-12-01 0:00) のお知らせを全社員に送る (src/lib/golive-notice.ts)。
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3000/api/cron/golive-notice"          … 送る (1 回だけ)
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3000/api/cron/golive-notice?dry=1"    … 宛先の確認だけ
 * 2 回目からは何もしない (sent = false・already = true)
 */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  await syncDb();
  const before = getDb();
  const recipients = goliveRecipients(before).map((u) => u.name);
  const already = before.threads.some((t) => t.id === GOLIVE_NOTICE_ID);
  if (dry || already) return NextResponse.json({ sent: false, already, dry, title: GOLIVE_NOTICE_TITLE, recipients: recipients.length });
  const added = await mutate((db) => {
    const r = addGoliveNotice(db, nowIso());
    if (r) addAudit(db, { userId: "system", action: "create", entity: "thread", entityId: r.thread.id, entityLabel: r.thread.title, summary: `社内連絡を作成 (${r.thread.title} / 全社員 ${r.message.mentions.length} 名にメンション)` });
    return r ? { threadId: r.thread.id, messageId: r.message.id, mentions: r.message.mentions.length } : null;
  });
  if (!added) return NextResponse.json({ sent: false, already: true, recipients: recipients.length });
  const db = getDb();
  const t = db.threads.find((x) => x.id === added.threadId);
  const m = db.messages.find((x) => x.id === added.messageId);
  const deliveries = t && m ? await sendAndRecord(mentionNotices(db, t, m, GOLIVE_NOTICE_INTRO), "system") : [];
  return NextResponse.json({
    sent: true,
    threadId: added.threadId,
    mentions: added.mentions,
    deliveries: deliveries.map((d) => ({ channel: d.channel, status: d.status })),
  });
}
