import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canAccessStore, canSeeAllStores } from "@/lib/auth/permissions";
import { inspectPdf } from "@/lib/maps/pdf";
import { putObject } from "@/lib/storage";
import { POSTCARD_MAX_PAGES, POSTCARD_UPLOAD_MAX, postcardUploadKey, type PostcardUpload } from "@/lib/survey-bulk-upload";
import { countMonthForFiscalYear, defaultCountMonth, parseCountMonth, readingFiscalYears } from "@/lib/survey-count";
import { kpiSettings } from "@/lib/kpi-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TYPES: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/**
 * アンケートはがきをまとめて読み取る画面 (/kpi/surveys/bulk) のファイルの受け取り (1 回の送信で 1 ファイル)。
 * 写真 1 枚 = はがき 1 枚、PDF (複合機でまとめてスキャン) は 1 ページ = はがき 1 枚。
 * ファイルは一時保存 (storage の imports/postcards/<社員>/) にだけ置き、読み取りは画面が 1 枚ずつ readPostcardPage を呼ぶ。
 * 応答 JSON: { ok, key, pages, error }
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  const db = await syncDb();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > POSTCARD_UPLOAD_MAX) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。1 ファイル 9.5 MB までです (PDF は何回かに分けてスキャンしてください)。`);
  const ext = TYPES[f.type] ?? (/\.pdf$/i.test(f.name) ? "pdf" : /\.jpe?g$/i.test(f.name) ? "jpg" : /\.png$/i.test(f.name) ? "png" : undefined);
  if (!ext) return json(400, `「${f.name}」は写真 (JPEG・PNG・WebP) か PDF ではありません。`);
  const asked = String(form.get("storeId") ?? "");
  const storeId = canSeeAllStores(user) && db.stores.some((s) => s.id === asked) ? asked : user.storeId;
  if (!canAccessStore(user, storeId)) return json(403, "この店舗のアンケートを登録する権限がありません。");
  // 画面で選ぶのは年度だけ (お客様のご要望 2026-12-25)。集計月は年度から決める
  const start = kpiSettings(db).fiscalStartMonth;
  const fy = Number(form.get("fiscalYear"));
  const countMonth = readingFiscalYears(start).includes(fy) ? countMonthForFiscalYear(fy, start) : (parseCountMonth(form.get("countMonth")) ?? defaultCountMonth());
  const bytes = Buffer.from(await f.arrayBuffer());
  let pages = 1;
  if (ext === "pdf") {
    const chk = await inspectPdf(bytes, POSTCARD_UPLOAD_MAX);
    if (!chk.ok) return json(400, `「${f.name}」: ${chk.error ?? "PDF を読めません。"}`);
    if (chk.encrypted) return json(400, `「${f.name}」はパスワードのかかった PDF です。パスワードなしで保存し直してください。`);
    pages = chk.pages ?? 1;
    if (pages > POSTCARD_MAX_PAGES) return json(400, `「${f.name}」は ${pages} ページあります。1 つの PDF は ${POSTCARD_MAX_PAGES} ページ (はがき ${POSTCARD_MAX_PAGES} 枚) までにしてください。`);
  }
  const key = `pc${randomBytes(8).toString("hex")}`;
  const meta: PostcardUpload = { name: (f.name || "はがき").slice(0, 120), ext, pages, storeId, countMonth, at: new Date().toISOString() };
  try {
    await putObject(postcardUploadKey(user.id, key, ext), bytes);
    await putObject(postcardUploadKey(user.id, key, "json"), Buffer.from(JSON.stringify(meta)));
  } catch (err) {
    console.error("[kpi/postcards] store failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
  return NextResponse.json({ ok: true, key, pages });
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
