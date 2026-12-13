import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseBillInbox } from "@/lib/auth/permissions";
import { intakeUpload } from "@/lib/bills/upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 画面からの 1 回の送信の上限 (nginx の 10 MB に収める。それより大きなファイルは /api/bills/upload-part で 8 MB ずつ) */
const UPLOAD_MAX = Math.floor(9.5 * 1024 * 1024);

/**
 * 請求書の受信箱へ画面から追加 (1 回の送信で 1 ファイル。何枚もは画面側で順に送る。src/lib/bills/upload.ts・intake.ts)
 * multipart/form-data: file, storeId (本部・管理者が選んだ店舗。任意), noticeId (Web の請求書のお知らせから取得した PDF。任意)
 * 応答 JSON: { ok, ids, existing, skipped, error }。AI のキーがあれば、応答のあとに順に読み取る
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  if (!canUseBillInbox(user)) return json(403, "請求書の受信箱は店長・本部スタッフ・管理者が使えます。");
  const db = await syncDb();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > UPLOAD_MAX) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。画面を読み込み直してから、もう一度追加してください (大きなファイルは分けて送ります)。`);
  const r = await intakeUpload(user, db, { name: f.name, bytes: Buffer.from(await f.arrayBuffer()), storeId: String(form.get("storeId") ?? ""), noticeId: String(form.get("noticeId") ?? "") || undefined });
  return NextResponse.json(r.body, { status: r.status });
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
