import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { FaxError } from "@/lib/fax/inbound";
import { MAX_SCAN_BYTES, addPoScan } from "@/lib/po-scans";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 手書きの発注書 (フリーハンド用・建具注文表) を撮影・スキャンして取り込む (src/lib/po-scans.ts)
 * multipart/form-data: file (PDF・JPEG・PNG。1 回 1 ファイル)。応答 JSON: { ok, name, pages, bumped } / { ok: false, error }
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > MAX_SCAN_BYTES) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。1 ファイル 9.5 MB までです。`);
  try {
    const db = await syncDb();
    const r = await addPoScan(user, db, id, Buffer.from(await f.arrayBuffer()), f.name || "手書きの発注書");
    revalidatePath(`/purchase-orders/${id}`);
    return NextResponse.json({ ok: true, name: r.scan.name, pages: r.scan.pages, bumped: r.bumped });
  } catch (err) {
    if (err instanceof FaxError) return json(400, err.message);
    console.error("[po/scan] failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
