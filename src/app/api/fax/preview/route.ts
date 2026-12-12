import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { FaxError } from "@/lib/fax/inbound";
import { parseDocTargets, parseStaged, previewGeneralFax } from "@/lib/fax/general";
import { canSeeAllStores } from "@/lib/auth/permissions";
import type { StoreId } from "@/lib/db/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 送る前の確かめ: 選んだ PDF・写真・帳票を 1 つにまとめた PDF (FAX で送る内容そのもの)
 * GET /api/fax/preview?files=<ID|名前 を改行区切り>&docs=<q:ID,i:ID,…>[&cover=1&coverSubject=&coverBody=&to=&toName=&store=]。
 * 保存しない・帳票の出力の記録も残さない。cover=1 で FAX 送付状 (頭紙) を 1 枚目に付ける
 */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const url = new URL(req.url);
  try {
    const q = url.searchParams;
    const asked = (q.get("store") ?? "") as StoreId;
    const cover = q.get("cover") === "1" ? { input: { subject: q.get("coverSubject") ?? "", body: q.get("coverBody") ?? "" }, to: q.get("to") ?? "", toName: q.get("toName") ?? "", storeId: canSeeAllStores(user) && asked ? asked : user.storeId } : undefined;
    const bytes = await previewGeneralFax(user, parseStaged(q.get("files") ?? ""), parseDocTargets(q.get("docs") ?? ""), cover);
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
