import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canRegisterPurchase, canViewPurchase } from "@/lib/auth/permissions";
import { PURCHASE_STATUS } from "@/lib/constants";
import { similarPurchases } from "@/lib/payables/match";

/** 仕入請求書の二重登録の注意 (仕入先・金額・請求日。src/lib/payables/match.ts)。仕入を登録できる人だけ */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user || !canRegisterPurchase(user)) return NextResponse.json({ list: [] }, { status: 403 });
  const p = new URL(req.url).searchParams;
  const amount = Math.round(Number(p.get("amount")));
  const date = p.get("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(amount > 0)) return NextResponse.json({ list: [] });
  const db = await syncDb();
  const list = similarPurchases(db, { supplierId: p.get("supplier") ?? "", amount, invoiceDate: date, invoiceNo: p.get("no") ?? undefined, exceptId: p.get("except") || undefined });
  // 見られない店舗の仕入は番号だけ知らせる
  return NextResponse.json({ list: list.slice(0, 6).map(({ purchase: x, level }) => ({ id: x.id, number: x.number, invoiceDate: x.invoiceDate, amount: x.amount, description: canViewPurchase(user, x) ? x.description : "(ほかの店舗の仕入)", status: PURCHASE_STATUS[x.status].label, level })) }, { headers: { "Cache-Control": "no-store" } });
}
