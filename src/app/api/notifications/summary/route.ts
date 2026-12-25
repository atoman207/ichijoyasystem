import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { liveSignature } from "@/lib/notify-live";
import { triggerInquiryFollowups } from "@/lib/inquiry-followup";
import { triggerInboundMail } from "@/lib/inbound/mail";
import { triggerAttendanceAuto } from "@/lib/hr/attendance-auto";
import { triggerLeaveAutoGrant } from "@/lib/hr/leave-auto-grant-run";
import { triggerTrialReset } from "@/lib/hr/trial-reset-run";
import { triggerSharedTableReminders } from "@/lib/shared-tables/reminders-run";
import { triggerGoogleReviews } from "@/lib/google/business-reviews";
import { triggerRequestAutoClose } from "@/lib/request-autoclose-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** ヘッダーの件数の印 (AppShell が 1 分ごとに読み、変わったら画面を読み直す。src/lib/notify-live.ts) */
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
  // 期限を過ぎた問い合わせの依頼の再通知 (5 分に 1 回まで。応答は待たない。src/lib/inquiry-followup.ts)
  triggerInquiryFollowups();
  // 会社のメールボックスの新しいメール (2 分に 1 回まで。設定でオンのときだけ。src/lib/inbound/mail.ts)
  triggerInboundMail();
  // 締めのあとの勤務表の自動作成 (10 分に 1 回まで。締めの翌日から 9 日間だけ。src/lib/hr/attendance-auto.ts)
  triggerAttendanceAuto();
  // 付与日の来た社員への有給の自動の付与 (10 分に 1 回まで。1 つの付与日に 1 回だけ。src/lib/hr/leave-auto-grant.ts)
  triggerLeaveAutoGrant();
  // 勤怠の確認の期間の記録の消去 (期間の翌日 0:00 から 1 回だけ。定期処理の予備。src/lib/hr/trial-reset-run.ts)
  triggerTrialReset();
  // 共有の表の期限のお知らせ (10 分に 1 回まで。1 つの行・1 人に 1 日 1 回。src/lib/shared-tables/reminders-run.ts)
  triggerSharedTableReminders();
  // Google 口コミの取り込みと返信のない口コミの知らせ (管理者が Google に接続したときだけ。30 分に 1 回まで。src/lib/google/business-reviews.ts)
  triggerGoogleReviews();
  // 案件の対応が済んだ依頼を完了にする (1 分に 1 回まで。要対応から消える。お客様のご要望 2026-12-11「■3」。src/lib/request-autoclose.ts)
  triggerRequestAutoClose();
  return NextResponse.json(liveSignature(user), { headers: { "Cache-Control": "private, no-store" } });
}
