import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewCashbook } from "@/lib/auth/permissions";
import { arCandidates } from "@/lib/cash-ar-match";
import type { StoreId } from "@/lib/db/types";

/**
 * 現金出納帳の入金の記帳: 相手先・金額から、その店舗の未入金の請求書の候補を返す (お客様のご要望 2026-12-02「■3」)。
 * 見られるのは現金出納帳を扱える人 (その店舗の社員・本部・管理者)
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const storeId = (url.searchParams.get("store") ?? "") as StoreId;
  if (!storeId || !canViewCashbook(user, storeId)) return NextResponse.json({ candidates: [] }, { status: 403 });
  const amount = Number((url.searchParams.get("amount") ?? "").normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  const candidates = arCandidates(await syncDb(), storeId, { name: (url.searchParams.get("q") ?? "").slice(0, 60), amount: Number.isFinite(amount) ? amount : undefined });
  return NextResponse.json({ candidates }, { headers: { "Cache-Control": "no-store" } });
}
