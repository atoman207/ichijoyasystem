import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canCreateSharedTable, canManageSharedTable } from "@/lib/auth/permissions";
import { fetchSheetCsv } from "@/lib/data-io";
import { jstYear, tableOf } from "@/lib/shared-tables/ops";
import { SheetReadError, MAX_IMPORT_BYTES } from "@/lib/shared-tables/read-sheet";
import { buildPlan, cleanSettings, loadStage, previewOf, stageImport } from "@/lib/shared-tables/import-stage";
import { sharedTablesMissing } from "@/lib/shared-tables/tables";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * 共有の表の取込の確認 (何も書かない。取り込むのは Server Action の applySharedImport)
 * - multipart/form-data: file (.xlsx・.csv・.tsv) [, tableId] → 元のファイルを控え、はじめのシートの確認の内容
 * - JSON { link } (Google スプレッドシートの URL) [, tableId] → 同じ
 * - JSON { stageId, sheet, settings [, tableId] } → 見出しの行・列の種類を選び直した確認の内容
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return err(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return err(401, "ログインし直してください。");
  const missing = await sharedTablesMissing();
  if (missing) return err(503, missing);
  const db = await syncDb();
  const allowed = (tableId?: string) => {
    if (!tableId) return canCreateSharedTable(user);
    const t = tableOf(db, tableId);
    return !!t && canManageSharedTable(user, t);
  };
  try {
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        return err(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (9.5 MB まで)。");
      }
      const tableId = String(form.get("tableId") ?? "") || undefined;
      if (!allowed(tableId)) return err(403, "取り込む権限がありません (表を作るのは店長・本部・管理者、既存の表への取込は表の担当者と管理者)。");
      const f = form.get("file");
      if (!(f instanceof File) || !f.size) return err(400, "ファイルを選んでください。");
      if (f.size > MAX_IMPORT_BYTES) return err(400, "ファイルが大きすぎます (9.5 MB まで)。");
      const { stage, grids } = await stageImport(user, f.name || "file.xlsx", Buffer.from(await f.arrayBuffer()), /\.(csv|tsv|txt)$/i.test(f.name) ? "csv" : "xlsx");
      const settings = cleanSettings({}, jstYear());
      const { grid, plan } = buildPlan(db, grids, undefined, settings, tableId);
      return NextResponse.json({ ok: true, preview: previewOf(db, stage, grids, grid, plan) }, { headers: NO_STORE });
    }
    const body = (await req.json().catch(() => null)) as { link?: unknown; stageId?: unknown; sheet?: unknown; settings?: unknown; tableId?: unknown } | null;
    if (!body) return err(400, "内容を読めません。");
    const tableId = typeof body.tableId === "string" && body.tableId ? body.tableId : undefined;
    if (!allowed(tableId)) return err(403, "取り込む権限がありません (表を作るのは店長・本部・管理者、既存の表への取込は表の担当者と管理者)。");
    if (typeof body.link === "string") {
      let sheet: { text: string; label: string };
      try {
        sheet = await fetchSheetCsv(body.link.slice(0, 500));
      } catch (e) {
        return err(400, (e as Error).message);
      }
      const name = `${(sheet.label || "Google スプレッドシート").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.csv`;
      const { stage, grids } = await stageImport(user, name, Buffer.from(sheet.text, "utf8"), "google");
      const settings = cleanSettings({}, jstYear());
      const { grid, plan } = buildPlan(db, grids, undefined, settings, tableId);
      return NextResponse.json({ ok: true, preview: previewOf(db, stage, grids, grid, plan) }, { headers: NO_STORE });
    }
    if (typeof body.stageId !== "string") return err(400, "ファイルを選んでください。");
    const { stage, grids } = await loadStage(user, body.stageId);
    const settings = cleanSettings(body.settings, jstYear());
    const { grid, plan } = buildPlan(db, grids, typeof body.sheet === "string" ? body.sheet : undefined, settings, tableId);
    return NextResponse.json({ ok: true, preview: previewOf(db, stage, grids, grid, plan) }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof SheetReadError) return err(400, e.message);
    console.error("[shared-tables] import preview failed:", e);
    return err(500, "ファイルを読めませんでした。形式を確かめて、もう一度お試しください。");
  }
}

function err(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status, headers: NO_STORE });
}
