import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { readObject } from "@/lib/storage";
import { canSeeInboxItem, inboxItem } from "@/lib/costing/inbox";
import { quoteFileResponse } from "@/lib/costing/file-response";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** 届いた見積書のファイル: /api/costing/inbox/<ID>/file?n=<番号 0〜> (?p=<ページ> で PDF のページの画像)。見られる人だけ */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id } = await params;
  const db = await syncDb();
  const it = inboxItem(db, id);
  if (!it || !canSeeInboxItem(user, db, it)) return new Response("見つかりません。", { status: 404 });
  const n = Math.floor(Number(new URL(req.url).searchParams.get("n") ?? "0"));
  const f = it.files[n];
  if (!f) return new Response("見つかりません。", { status: 404 });
  const bytes = await readObject(f.key);
  if (!bytes) return new Response("ファイルが見つかりません。", { status: 404 });
  return quoteFileResponse(req, bytes, f.name, f.contentType);
}
