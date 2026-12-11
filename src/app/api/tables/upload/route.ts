import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth/session";
import { mutate, syncDb } from "@/lib/db/store";
import { canEditSharedRow } from "@/lib/auth/permissions";
import { UserError, type IncomingFile } from "@/lib/attachments";
import type { SharedFile } from "@/lib/db/types-shared";
import { addCellFiles, SharedTableError, tableOf } from "@/lib/shared-tables/ops";
import { discardSharedFiles, storeSharedFile } from "@/lib/shared-tables/files";
import { sharedTablesMissing } from "@/lib/shared-tables/tables";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 共有の表の写真・ファイルの登録 (1 回の送信で 1 件。画面の部品は添付ファイルと同じ AttachmentUploader)
 * multipart/form-data: parentType (<表の ID>:<列の ID>), parentId (行の ID), file, thumb (縮小画像・任意)
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return json(403, "この操作は受け付けられません。");
  const user = await getSessionUser();
  if (!user) return json(401, "ログインし直してください。");
  const missing = await sharedTablesMissing();
  if (missing) return json(503, missing);
  const db = await syncDb();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, "ファイルを受け取れませんでした。ファイルが大きすぎる可能性があります (1 件 4 MB まで)。");
  }
  const [tableId, colId] = String(form.get("parentType") ?? "").split(":");
  const rowId = String(form.get("parentId") ?? "");
  const t = tableOf(db, tableId ?? "");
  const row = (db.sharedRows ?? []).find((r) => r.id === rowId && r.tableId === tableId && !r.deletedAt);
  if (!t || !row || !colId) return json(404, "行が見つかりません。表示を新しくしてください。");
  if (!canEditSharedRow(user, t, row)) return json(403, "この行を編集する権限がありません。");
  if (!t.columns.some((c) => c.id === colId && c.type === "file")) return json(404, "写真・ファイルの列が見つかりません。");
  const file = await incoming(form.get("file"));
  if (!file) return json(400, "ファイルを選んでください。");
  let stored: SharedFile;
  try {
    stored = await storeSharedFile({ user, tableId: t.id, file, thumb: await incoming(form.get("thumb")) });
  } catch (err) {
    if (err instanceof UserError) return json(400, err.message);
    console.error("[shared-tables] file store failed:", err);
    return json(500, "ファイルの保存に失敗しました。時間をおいて再度お試しください。");
  }
  try {
    await mutate((d) => addCellFiles(d, user, t.id, rowId, colId, [stored]));
  } catch (err) {
    await discardSharedFiles([stored]);
    if (err instanceof SharedTableError) return json(409, err.message);
    console.error("[shared-tables] file save failed:", err);
    return json(500, "ファイルの登録に失敗しました。時間をおいて再度お試しください。");
  }
  revalidatePath(`/tables/${t.id}`);
  return NextResponse.json({ ok: true, id: stored.id });
}

async function incoming(v: FormDataEntryValue | null): Promise<IncomingFile | null> {
  if (!(v instanceof File) || v.size === 0) return null;
  return { name: v.name || "file", type: v.type, bytes: Buffer.from(await v.arrayBuffer()) };
}

function json(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}
