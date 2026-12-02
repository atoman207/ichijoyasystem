import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canOutputDocument } from "@/lib/auth/permissions";
import { quoteAccessInfo } from "@/lib/case-access";
import { pdfHeaders } from "@/lib/pdf/data";
import { buildProposalPdf } from "@/lib/proposal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 提案資料の PDF (見積書 + 工程表 + 商品資料): /api/pdf/proposal/<見積ID>?koutei=<工程表>&docs=<資料,資料>
 * お客様へ送る前に、送る内容を確かめる用 (見積を出力できる社員。工程表・商品資料は見られるものだけ)
 */
export async function GET(req: Request, { params }: { params: Promise<{ quoteId: string }> }) {
  const { quoteId } = await params;
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const db = await syncDb();
  const q = db.quotes.find((x) => x.id === quoteId && !x.deleted);
  if (!q) return new NextResponse("見積が見つかりません。", { status: 404 });
  if (!canOutputDocument(user, quoteAccessInfo(db, user, q).access)) return new NextResponse("この見積を出力する権限がありません。", { status: 403 });
  const url = new URL(req.url);
  try {
    const r = await buildProposalPdf(db, q, { kouteiId: url.searchParams.get("koutei") || undefined, docIds: (url.searchParams.get("docs") ?? "").split(",").filter(Boolean).slice(0, 40) }, user);
    if ("error" in r) return new NextResponse(r.error, { status: 500 });
    return new NextResponse(Buffer.from(r.bytes), { status: 200, headers: pdfHeaders(`ご提案資料_${q.number}.pdf`, false) });
  } catch (err) {
    console.error("[pdf] proposal failed:", err);
    return new NextResponse("PDF を作成できませんでした。時間をおいて、もう一度お試しください。", { status: 500 });
  }
}
