import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { readObject } from "@/lib/storage";
import { canSeeSentMail, commByDelivery, isSentMail, sentAttachmentKey, sentMailRow } from "@/lib/sent-mails";
import { quoteFileResponse } from "@/lib/costing/file-response";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** 送ったメールの添付ファイル (送ったときのまま。src/lib/sent-mails.ts)。メールの内容を見られる人だけ。n = 番号 (0 から) */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id, n } = await params;
  const db = await syncDb();
  const d = db.deliveries.find((x) => x.id === id);
  if (!d || !isSentMail(d) || !canSeeSentMail(db, user, sentMailRow(db, d, commByDelivery(db)))) return new Response("見つかりません。", { status: 404 });
  const i = /^\d{1,2}$/.test(n) ? Number(n) : -1;
  const name = d.attachments?.[i];
  const bytes = name ? await readObject(sentAttachmentKey(d.id, i)) : null;
  if (!name || !bytes) return new Response("添付ファイルの控えがありません。", { status: 404 });
  if (/\.pdf$/i.test(name) && bytes.subarray(0, 1024).includes("%PDF-")) return quoteFileResponse(req, bytes, name, "application/pdf");
  const image = name.match(/\.(jpe?g|png|webp|gif)$/i)?.[1].toLowerCase().replace("jpg", "jpeg");
  if (image) return quoteFileResponse(req, bytes, name, `image/${image}`);
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
