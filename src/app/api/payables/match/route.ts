import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canRegisterPurchase, canViewCashbook } from "@/lib/auth/permissions";
import { payCandidates } from "@/lib/payables/match";
import type { StoreId } from "@/lib/db/types";

/** 現金出納帳の出金の記帳: 相手先・金額から、その店舗の未払いの仕入請求書の候補 (src/lib/payables/match.ts)。現金出納帳を扱える人だけ */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const p = new URL(req.url).searchParams;
  const storeId = (p.get("store") ?? "") as StoreId;
  if (!storeId || !canViewCashbook(user, storeId)) return NextResponse.json({ candidates: [] }, { status: 403 });
  const amount = Number((p.get("amount") ?? "").normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  // 仕入請求書を見られない社員 (店舗スタッフ) には、支払の承認が済んで現金で払える請求書だけを出す
  const all = payCandidates(await syncDb(), storeId, { name: (p.get("q") ?? "").slice(0, 60), amount: Number.isFinite(amount) ? amount : undefined });
  return NextResponse.json({ candidates: canRegisterPurchase(user) ? all : all.filter((c) => c.payable) }, { headers: { "Cache-Control": "no-store" } });
}
