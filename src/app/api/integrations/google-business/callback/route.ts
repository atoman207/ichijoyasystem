import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { canManageIntegrations } from "@/lib/auth/permissions";
import { checkGbpState, finishGbpConnect } from "@/lib/google/business-reviews";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const back = (msg: string, kind: "msg" | "err") => new NextResponse(null, { status: 303, headers: { Location: `/kpi/reviews?${kind}=${encodeURIComponent(msg)}#google`, "Cache-Control": "no-store" } });

/**
 * Google の許可の画面からの戻り先 (認可コード → 更新用のトークンを保存 → 店舗の一覧)。検索パラメーターだけを読む。
 * 口コミはここでは取り込まない: 管理者が Google の店舗とシステムの店舗の対応を確かめて保存してから (推測の対応で全部を取り込まない)
 */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new NextResponse(null, { status: 303, headers: { Location: "/login", "Cache-Control": "no-store" } });
  if (!canManageIntegrations(user)) return back("Google との接続は管理者が行います。", "err");
  const sp = new URL(req.url).searchParams;
  if (sp.get("error")) return back(`Google との接続をやめました (${sp.get("error")})。`, "err");
  const code = sp.get("code") ?? "";
  if (!code || !checkGbpState(sp.get("state") ?? "", user.id)) return back("接続の確認ができませんでした。もう一度「Google のアカウントで接続する」から始めてください。", "err");
  const r = await finishGbpConnect(code, user.id);
  if (!r.ok) return back(r.error, "err");
  return back(`Google に接続しました (店舗 ${r.locations} か所)。Google の店舗とシステムの店舗の対応・集計を始める日を確かめて「保存する」を押すと、口コミの取り込みを始めます。`, "msg");
}
