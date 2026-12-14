import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { mailAccess } from "@/lib/inbound/mail-access";
import { loadMailMessage } from "@/lib/inbound/mail-view";
import { quoteFileResponse } from "@/lib/costing/file-response";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 届いたメールの添付ファイル (src/lib/inbound/mail-view.ts)。メールを見られる人だけ。n = 添付ファイルの番号 (0 から)。
 * PDF・写真は画面で開き、ほかはダウンロード (HTML などを画面の中で動かさない)
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id, n } = await params;
  const acc = mailAccess(await syncDb(), user, id);
  if (!acc) return new Response("見つかりません。", { status: 404 });
  const got = await loadMailMessage(id, { fromAddress: acc.fromAddress, at: acc.at });
  if (!got.ok) return new Response(got.error, { status: 502 });
  const f = got.mail.files[Math.floor(Number(n))];
  if (!f) return new Response("添付ファイルが見つかりません。", { status: 404 });
  const magic = f.bytes.subarray(0, 1024).toString("latin1");
  if ((f.type === "application/pdf" || /\.pdf$/i.test(f.name)) && magic.includes("%PDF-")) return quoteFileResponse(req, f.bytes, f.name, "application/pdf");
  if (/^image\/(jpeg|png|webp|gif)$/.test(f.type)) return quoteFileResponse(req, f.bytes, f.name, f.type);
  return new Response(new Uint8Array(f.bytes), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
