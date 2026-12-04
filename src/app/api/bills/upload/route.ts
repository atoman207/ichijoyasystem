import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canSeeAllStores, canUseBillInbox } from "@/lib/auth/permissions";
import { canSeeNotice, findNotice } from "@/lib/bills/inbox";
import { intakeBill, readBillsLater } from "@/lib/bills/intake";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 画面からの 1 回の送信の上限 (nginx の 10 MB に収める。メール・FAX は 15 MB まで) */
const UPLOAD_MAX = Math.floor(9.5 * 1024 * 1024);

/**
 * 請求書の受信箱へ画面から追加 (1 回の送信で 1 ファイル。何枚もは画面側で順に送る。src/lib/bills/intake.ts)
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
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > UPLOAD_MAX) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。画面からは 1 ファイル 9.5 MB までです (大きな PDF はページを分けてください)。`);
  const noticeId = String(form.get("noticeId") ?? "");
  const notice = noticeId ? findNotice(db, noticeId) : undefined;
  if (noticeId && (!notice || !canSeeNotice(user, notice))) return json(404, "お知らせが見つかりません。");
  const asked = String(form.get("storeId") ?? "");
  // 店長は自店舗の請求書として入れる。本部・管理者は選んだ店舗 (選ばなければ仕入先のいつもの店舗 → 本部)
  const storeId: StoreId | undefined = !canSeeAllStores(user) ? user.storeId : db.stores.some((s) => s.id === asked) ? asked : notice && notice.storeId !== "hq" ? notice.storeId : undefined;
  try {
    const r = await intakeBill({
      via: "upload",
      from: notice ? (notice.fromName ?? notice.service) : undefined,
      fromAddress: notice?.fromAddress,
      subject: notice?.subject,
      supplierId: notice?.supplierId,
      supplierBy: notice?.supplierId ? notice.supplierBy : undefined,
      storeId,
      noticeId: notice?.id,
      files: [{ name: f.name || "請求書", bytes: Buffer.from(await f.arrayBuffer()) }],
      userId: user.id,
    });
    readBillsLater(r.ids, user.id);
    revalidatePath("/payables/inbox");
    if (!r.ids.length && r.existing.length) return NextResponse.json({ ok: true, ids: [], existing: r.existing, skipped: r.skipped, note: `「${f.name}」は受信箱にあります (同じファイル)。` });
    if (!r.ids.length) return json(400, r.skipped[0] ?? "取り込めませんでした。");
    return NextResponse.json({ ok: true, ids: r.ids, existing: r.existing, skipped: r.skipped });
  } catch (err) {
    console.error("[bills/upload] failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
