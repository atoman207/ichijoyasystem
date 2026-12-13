import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseBillInbox } from "@/lib/auth/permissions";
import { PART_SIZE, receivePart } from "@/lib/bills/upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 請求書の受信箱へ大きなファイルを 8 MB ずつ送る (まとめてスキャンした 50 通ほどの PDF。1 ファイル 150 MB・300 ページまで。src/lib/bills/upload.ts)
 * multipart/form-data: chunk (かけら), uploadId (画面が作る印), index (0 から), total (かけらの数), size (ファイル全体のバイト数), name, storeId, noticeId
 * 応答 JSON: 途中 = { ok, received } / 最後 = /api/bills/upload と同じ { ok, ids, existing, skipped, error }
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  if (!canUseBillInbox(user)) return json(403, "請求書の受信箱は店長・本部スタッフ・管理者が使えます。");
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。通信を確かめて、もう一度お試しください。");
  }
  const chunk = form.get("chunk");
  if (!chunk || typeof chunk === "string" || chunk.size === 0 || chunk.size > PART_SIZE) return json(400, "ファイルのかけらを受け取れませんでした。");
  const db = await syncDb();
  const num = (k: string) => Number(String(form.get(k) ?? ""));
  const r = await receivePart(user, db, {
    uploadId: String(form.get("uploadId") ?? ""),
    index: num("index"),
    total: num("total"),
    size: num("size"),
    name: String(form.get("name") ?? "請求書").slice(0, 200),
    chunk: Buffer.from(await chunk.arrayBuffer()),
    storeId: String(form.get("storeId") ?? ""),
    noticeId: String(form.get("noticeId") ?? "") || undefined,
  });
  return NextResponse.json(r.body, { status: r.status });
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
