import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { getSessionUser } from "@/lib/auth/session";
import { mutate, nowIso, syncDb } from "@/lib/db/store";
import { canManagePromoPlan } from "@/lib/auth/permissions";
import { putObject } from "@/lib/storage";
import { PROMO_PLAN_IMPORT_ID, readImportState, writeSetting } from "@/lib/promo-plan/model";
import { sheetsFromFile } from "@/lib/promo-plan/import-files";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX = 9.5 * 1024 * 1024;

/**
 * 年間チラシ計画のスプレッドシートの読み込み (販促と媒体の分析 → エリア設定 →「スプレッドシートの取込」)。
 * 1 回の送信で 1 ファイル (.xlsx か、タブごとの CSV)。ファイルは一時保存 (storage の imports/promo-plan/) に置き、
 * 画面が確認の内容を出す → 「取り込む」(src/lib/actions/promo-plan.ts の applyPlanImport)。応答 JSON: { ok, error }
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  if (!canManagePromoPlan(user)) return json(403, "取込は本部スタッフ・管理者だけができます。");
  await syncDb();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 ファイル 9.5 MB まで)。");
  }
  const f = form.get("file");
  if (!f || typeof f === "string" || f.size === 0) return json(400, "ファイルを選んでください。");
  if (f.size > MAX) return json(413, `「${f.name}」は ${(f.size / 1048576).toFixed(1)} MB あります。1 ファイル 9.5 MB までです。取り込むタブ (町別反応率・個人件数売上・今年度のチラシ計画) だけを残して保存し直すか、タブごとに CSV で保存して読み込んでください。`);
  const name = (f.name || "年間チラシ計画").slice(0, 120);
  const ext = /\.xlsx$/i.test(name) ? "xlsx" : /\.(csv|tsv|txt)$/i.test(name) ? "csv" : undefined;
  if (!ext) return json(400, `「${name}」は Excel (.xlsx) か CSV ではありません。`);
  const bytes = Buffer.from(await f.arrayBuffer());
  try {
    const sheets = sheetsFromFile(name, bytes);
    if (!sheets.length) return json(400, `「${name}」に取り込めるタブ (町別反応率・個人件数売上・YYYY年度チラシ計画) がありません。`);
  } catch (e) {
    return json(400, `「${name}」を読めません (${(e as Error).message})。`);
  }
  const key = `imports/promo-plan/${randomBytes(8).toString("hex")}.${ext}`;
  try {
    await putObject(key, bytes);
  } catch (err) {
    console.error("[promotions/plan-import] store failed:", (err as Error).message);
    return json(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
  await mutate((db) => {
    const state = readImportState(db);
    const files = [...(state.pending?.files ?? []), { key, name, size: bytes.length }].slice(-12);
    writeSetting(db, PROMO_PLAN_IMPORT_ID, { pending: { files, by: user.id, at: nowIso() }, ...(state.last ? { last: state.last } : {}) }, user.id, nowIso());
  });
  return NextResponse.json({ ok: true });
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
