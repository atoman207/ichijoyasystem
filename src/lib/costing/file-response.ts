import "server-only";
import { PDFDocument } from "pdf-lib";
import { pdfPageToPng } from "@/lib/maps/render";

/**
 * 協力業者様の見積書のファイルを返す (原価・粗利の計算・届いた見積書で共通)。
 * ?info=1 = PDF のページ数 (JSON) / ?p=<ページ> = PDF のページの画像 (PNG。元の見積書と読み取った内容を並べて見比べる画面) / なし = ファイルそのもの
 */
const MAX_PAGES = 20;
const WIDTH = 1400;

export async function quoteFileResponse(req: Request, bytes: Buffer, name: string, contentType: string): Promise<Response> {
  const url = new URL(req.url);
  const isPdf = contentType === "application/pdf";
  if (url.searchParams.get("info") === "1") {
    let pages = 1;
    if (isPdf) {
      try {
        pages = (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPageCount();
      } catch {
        return Response.json({ pages: 0, error: "PDF を読めませんでした。" }, { status: 422 });
      }
    }
    return Response.json({ pages: Math.min(pages, MAX_PAGES), total: pages, pdf: isPdf }, { headers: { "Cache-Control": "private, max-age=300" } });
  }
  const p = url.searchParams.get("p");
  if (p && isPdf) {
    const n = Math.floor(Number(p));
    if (!Number.isFinite(n) || n < 1 || n > MAX_PAGES) return new Response("ページがありません。", { status: 404 });
    try {
      const png = await pdfPageToPng(bytes, n, WIDTH);
      return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff" } });
    } catch (err) {
      console.error("[costing/file] page failed:", (err as Error).message);
      return new Response("ページを画像にできませんでした。", { status: 500 });
    }
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
