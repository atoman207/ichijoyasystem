import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { sheetOf } from "@/lib/costing/store";
import { readObject } from "@/lib/storage";
import { detectType } from "@/lib/attachments";

export const dynamic = "force-dynamic";

/** 原価・粗利の計算で読み取った協力業者様の見積書 (画面から選んだファイル)。計算を見られる人だけ */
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
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": t?.contentType ?? "application/octet-stream",
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
