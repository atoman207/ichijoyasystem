import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { canSendFax } from "@/lib/auth/permissions";
import { FaxError } from "@/lib/fax/inbound";
import { MAX_STAGE_BYTES, stageFaxFile } from "@/lib/fax/general";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * FAX で送る PDF・写真を預ける (1 回の送信で 1 ファイル。何枚もは画面が順に送る。src/lib/fax/general.ts)
 * multipart/form-data: file。応答 JSON: { ok, id, name, pages, contentType } / { ok: false, error }
 * 預けたファイルは送った人だけが使える (送信のときに 1 つの PDF にまとめて消す)
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  if (!canSendFax(user)) return json(403, "FAX を送る権限がありません。");
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > MAX_STAGE_BYTES) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。1 ファイル 9.5 MB までです。`);
  try {
    const r = await stageFaxFile(user, Buffer.from(await f.arrayBuffer()), f.name || "資料");
    return NextResponse.json({ ok: true, ...r });
  } catch (err) {
    if (err instanceof FaxError) return json(400, err.message);
    console.error("[fax/stage] failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
