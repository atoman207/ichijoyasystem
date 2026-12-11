import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { canManageIntegrations } from "@/lib/auth/permissions";
import { gbpAuthUrl } from "@/lib/google/business-reviews";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const back = (msg: string, kind: "msg" | "err" = "err") => new NextResponse(null, { status: 303, headers: { Location: `/kpi/reviews?${kind}=${encodeURIComponent(msg)}#google`, "Cache-Control": "no-store" } });

/** Google のビジネス プロフィールへの接続を始める (管理者。Google の許可の画面へ。お客様のご要望 2026-12-11「■12」。src/lib/google/business-reviews.ts) */
export async function GET() {
  const user = await getSessionUser();
  if (!user) return new NextResponse(null, { status: 303, headers: { Location: "/login?next=%2Fkpi%2Freviews", "Cache-Control": "no-store" } });
  if (!canManageIntegrations(user)) return back("Google との接続は管理者が行います。");
  const to = gbpAuthUrl(user.id);
  if (!to) return back("Google との接続の準備 (Google の API の利用の申請と、接続の設定) がまだ済んでいません。");
  return new NextResponse(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store" } });
}
