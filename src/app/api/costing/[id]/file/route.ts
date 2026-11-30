import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { sheetOf } from "@/lib/costing/store";
import { readObject } from "@/lib/storage";
import { detectType } from "@/lib/attachments";
import { quoteFileResponse } from "@/lib/costing/file-response";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** 原価・粗利の計算で読み取った協力業者様の見積書 (画面から選んだファイル・届いた見積書から写したファイル)。計算を見られる人だけ。?p= でページの画像 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id } = await params;
  const db = await syncDb();
  const sheet = sheetOf(db, id);
  if (!sheet || !canUseCosting(user, sheet.storeId)) return new Response("見つかりません。", { status: 404 });
  const key = new URL(req.url).searchParams.get("key") ?? "";
  const file = sheet.state.sources.flatMap((s) => s.files).find((f) => f.key === key);
  if (!file || !key.startsWith(`costing/${id}/`)) return new Response("見つかりません。", { status: 404 });
  const bytes = await readObject(key);
  if (!bytes) return new Response("ファイルが見つかりません。", { status: 404 });
  const t = detectType(key, "");
  return quoteFileResponse(req, bytes, file.name, t?.contentType ?? "application/octet-stream");
}
