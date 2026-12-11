import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { canCountStocktake, canManageStocktake, canViewStocktake } from "@/lib/auth/permissions";
import { inspectPdf } from "@/lib/maps/pdf";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { isStocktakeDate, readStocktake, stocktakeId, storeLabel, writeStocktake, type StocktakeScan } from "@/lib/inventory/model";
import { scanDir, SCAN_ID_RE, SCAN_MAX_PAGES, SCAN_UPLOAD_MAX } from "@/lib/inventory/scan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TYPES: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

/**
 * 手書きの棚卸表の撮影・スキャンの受け取り (棚卸 → 撮影・スキャン。1 回の送信で 1 ファイル)。
 * 写真 1 枚 = 1 ページ、PDF (複合機でまとめてスキャン) は 1 ページずつ読み取る。ファイルは storage の inventory/<棚卸日>/<店舗>/<スキャン>/ に置く。
 * 読み取りは画面が 1 ページずつ readStocktakeScanPage を呼ぶ。応答 JSON: { ok, scanId, pages, error }
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  await syncDb();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const date = String(form.get("date") ?? "");
  const storeId = String(form.get("store") ?? "");
  if (!isStocktakeDate(date) || !storeId) return json(400, "棚卸が見つかりません。");
  if (!canCountStocktake(user, storeId)) return json(403, "この店舗の棚卸を記入する権限がありません。");
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > SCAN_UPLOAD_MAX) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。1 ファイル 9.5 MB までです (PDF は何回かに分けてスキャンしてください)。`);
  const ext = TYPES[f.type] ?? (/\.pdf$/i.test(f.name) ? "pdf" : /\.jpe?g$/i.test(f.name) ? "jpg" : /\.png$/i.test(f.name) ? "png" : undefined);
  if (!ext) return json(400, `「${f.name}」は写真 (JPEG・PNG・WebP) か PDF ではありません。`);
  const bytes = Buffer.from(await f.arrayBuffer());
  let pages = 1;
  if (ext === "pdf") {
    const chk = await inspectPdf(bytes, SCAN_UPLOAD_MAX);
    if (!chk.ok) return json(400, `「${f.name}」: ${chk.error ?? "PDF を読めません。"}`);
    if (chk.encrypted) return json(400, `「${f.name}」はパスワードのかかった PDF です。パスワードなしで保存し直してください。`);
    pages = chk.pages ?? 1;
    if (pages > SCAN_MAX_PAGES) return json(400, `「${f.name}」は ${pages} ページあります。1 つの PDF は ${SCAN_MAX_PAGES} ページまでにしてください。`);
  }
  const scanId = `sc${randomBytes(6).toString("hex")}`;
  const sourceKey = `${scanDir(date, storeId, scanId)}/src.${ext}`;
  try {
    await putObject(sourceKey, bytes);
  } catch (err) {
    console.error("[inventory/scans] store failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
  const scan: StocktakeScan = { id: scanId, fileName: (f.name || "棚卸表").slice(0, 120), ext, sourceKey, pages: Array.from({ length: pages }, (_, i) => ({ page: i + 1, status: "pending" as const, rows: [] })), uploadedBy: user.id, uploadedAt: nowIso() };
  let error = "";
  await mutate((db) => {
    const st = readStocktake(db, date, storeId);
    if (!st) return void (error = "この棚卸は見つかりません。");
    if (st.status === "confirmed") return void (error = "確定した棚卸です。");
    if (st.status === "reviewing" && !canManageStocktake(user)) return void (error = "記入を終えた棚卸です。直すときは本部に「記入に戻す」を頼んでください。");
    if (st.scans.length >= 60) return void (error = "読み取ったファイルが多すぎます (60 まで)。使わないファイルを外してください。");
    st.scans.push(scan);
    writeStocktake(db, st, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "stocktake", entityId: stocktakeId(date, storeId), entityLabel: `${date.replaceAll("-", "/")} ${storeLabel(db.stores, storeId)} の棚卸`, summary: `棚卸表の撮影・スキャンを登録: ${scan.fileName} (${pages} ページ)`, storeId });
  });
  if (error) {
    await removeObjects([sourceKey]).catch(() => undefined);
    return json(400, error);
  }
  return NextResponse.json({ ok: true, scanId, pages });
}

/** 読み取った棚卸表の画像 (?date=&store=&scan=&page=)。その店舗の棚卸を見られる人だけ */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const db = await syncDb();
  const q = new URL(req.url).searchParams;
  const date = q.get("date") ?? "";
  const storeId = q.get("store") ?? "";
  const scanId = q.get("scan") ?? "";
  const page = Number(q.get("page") ?? "1");
  if (!isStocktakeDate(date) || !SCAN_ID_RE.test(scanId)) return new NextResponse("画像が見つかりません。", { status: 404 });
  if (!canViewStocktake(user, storeId)) return new NextResponse("この画像を表示する権限がありません。", { status: 403 });
  const scan = readStocktake(db, date, storeId)?.scans.find((s) => s.id === scanId);
  const pg = scan?.pages.find((p) => p.page === page);
  if (!scan || !pg) return new NextResponse("画像が見つかりません。", { status: 404 });
  const key = pg.imageKey ?? (scan.ext === "pdf" ? undefined : scan.sourceKey);
  const body = key ? await readObject(key) : scan.ext === "pdf" ? await readObject(scan.sourceKey) : null;
  if (!body) return new NextResponse("画像が見つかりません。", { status: 404 });
  const type = key ? (key.endsWith(".png") ? "image/png" : (MIME[scan.ext] ?? "application/octet-stream")) : "application/pdf";
  return new NextResponse(new Uint8Array(body), {
    headers: { "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff", "Content-Type": type, "Content-Length": String(body.length), "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(scan.fileName)}` },
  });
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
