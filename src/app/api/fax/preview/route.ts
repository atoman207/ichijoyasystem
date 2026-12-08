import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { FaxError } from "@/lib/fax/inbound";
import { parseDocTargets, parseStaged, previewGeneralFax } from "@/lib/fax/general";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 送る前の確かめ: 選んだ PDF・写真・帳票を 1 つにまとめた PDF (FAX で送る内容そのもの)
 * GET /api/fax/preview?files=<ID|名前 を改行区切り>&docs=<q:ID,i:ID,…>。保存しない・帳票の出力の記録も残さない
 */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const url = new URL(req.url);
  try {
    const bytes = await previewGeneralFax(user, parseStaged(url.searchParams.get("files") ?? ""), parseDocTargets(url.searchParams.get("docs") ?? ""));
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(bytes.length),
        "Content-Disposition": `inline; filename="fax-preview.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    if (err instanceof FaxError) return new NextResponse(err.message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    console.error("[fax/preview] failed:", (err as Error).message);
    return new NextResponse("PDF を作れませんでした。", { status: 500 });
  }
}
