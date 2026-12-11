"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getDb, mutate } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import type { SharedView } from "@/lib/db/types-shared";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { requireActionUser, safeReturn, withErr, withMsg } from "./guards";
import { addRows, applyImport, createTable, deleteRows, deleteTable, deleteView, jstYear, restoreColumn, restoreRows, restoreTable, saveCells, saveColumns, savePermissions, saveReminder, saveView, SharedConflictError, SharedTableError, tableOf, undoImport, updateTableInfo, type CellEdit, type ViewInput } from "@/lib/shared-tables/ops";
import { clientRow, labelsFor, type ClientRow } from "@/lib/shared-tables/view";
import { buildPlan, cleanSettings, loadStage } from "@/lib/shared-tables/import-stage";
import { SheetReadError } from "@/lib/shared-tables/read-sheet";
import { sharedTablesMissing } from "@/lib/shared-tables/tables";

/**
 * 共有の表の操作 (/tables)
 * ------------------------------------------------------------
 * セルの編集・行の追加と削除・表示・列・取込は画面から直接呼び、{ ok, error, … } を返す (画面を移らない)。
 * 表の作成・設定 (名前・担当者・見られる人・期限のお知らせ)・削除・取込の取り消しはフォームから呼び、結果の知らせつきで戻る。
 * 順序: requireActionUser → テーブルの有無 → mutate (src/lib/shared-tables/ops.ts が権限・入力のきまり・版を確かめ、変更履歴を残す) → revalidatePath
 */

export interface SharedResult<T = undefined> {
  ok: boolean;
  error?: string;
  data?: T;
  /** 先に別の人が変えた行 (今の内容) */
  conflict?: { rowId: string; row?: ClientRow };
}

const errorOf = (e: unknown): string => {
  if (e instanceof SharedTableError) return e.message;
  console.error("[shared-tables] action failed:", e);
  return "保存できませんでした。時間をおいて再度お試しください。";
};

function rowsFor(user: User, tableId: string, ids: string[]): ClientRow[] {
  const db = getDb();
  const t = tableOf(db, tableId);
  if (!t) return [];
  const labels = labelsFor(db, user);
  const names = new Map(db.users.map((u) => [u.id, u.name]));
  const set = new Set(ids);
  return (db.sharedRows ?? []).filter((r) => set.has(r.id)).map((r) => clientRow(t, r, user, labels, names));
}

async function run<T>(user: User, tableId: string | undefined, fn: () => Promise<T>): Promise<SharedResult<T>> {
  const missing = await sharedTablesMissing();
  if (missing) return { ok: false, error: missing };
  try {
    const data = await fn();
    if (tableId) revalidatePath(`/tables/${tableId}`);
    revalidatePath("/tables");
    return { ok: true, data };
  } catch (e) {
    if (e instanceof SharedConflictError && tableId) return { ok: false, error: e.message, conflict: { rowId: e.rowId, row: rowsFor(user, tableId, [e.rowId])[0] } };
    return { ok: false, error: errorOf(e) };
  }
}

/** セルを変える (行ごとに編集を始めたときの版を送る) */
export async function saveSharedCells(tableId: string, edits: CellEdit[]): Promise<SharedResult<ClientRow[]>> {
  const user = await requireActionUser();
  return run(user, tableId, async () => {
    const rows = await mutate((db) => saveCells(db, user, tableId, Array.isArray(edits) ? edits.slice(0, 500) : []));
    return rowsFor(user, tableId, rows.map((r) => r.id));
  });
}

/** 行を足す (貼り付けの複数行も) */
export async function addSharedRows(tableId: string, inputs: Record<string, unknown>[]): Promise<SharedResult<ClientRow[]>> {
  const user = await requireActionUser();
  return run(user, tableId, async () => {
    const rows = await mutate((db) => addRows(db, user, tableId, Array.isArray(inputs) ? inputs.slice(0, 1000) : []));
    return rowsFor(user, tableId, rows.map((r) => r.id));
  });
}

export async function deleteSharedRows(tableId: string, rowIds: string[]): Promise<SharedResult<number>> {
  const user = await requireActionUser();
  return run(user, tableId, async () => (await mutate((db) => deleteRows(db, user, tableId, Array.isArray(rowIds) ? rowIds.map(String) : []))).length);
}

export async function restoreSharedRows(tableId: string, rowIds: string[]): Promise<SharedResult<number>> {
  const user = await requireActionUser();
  return run(user, tableId, async () => (await mutate((db) => restoreRows(db, user, tableId, Array.isArray(rowIds) ? rowIds.map(String) : []))).length);
}

export async function saveSharedView(tableId: string, view: ViewInput): Promise<SharedResult<SharedView>> {
  const user = await requireActionUser();
  return run(user, tableId, () => mutate((db) => saveView(db, user, tableId, view ?? { name: "" })));
}

export async function deleteSharedView(tableId: string, viewId: string): Promise<SharedResult> {
  const user = await requireActionUser();
  return run(user, tableId, async () => {
    await mutate((db) => deleteView(db, user, tableId, String(viewId)));
    return undefined;
  });
}

/** 列 (追加・名前・並び・削除・種類・入力のきまり) */
export async function saveSharedColumns(tableId: string, columns: unknown): Promise<SharedResult> {
  const user = await requireActionUser();
  return run(user, tableId, async () => {
    await mutate((db) => saveColumns(db, user, tableId, columns));
    revalidatePath(`/tables/${tableId}/settings`);
    return undefined;
  });
}

export interface ApplyImportRequest {
  stageId: string;
  sheet?: string;
  settings?: unknown;
  tableId?: string;
  name?: string;
  description?: string;
}

/** 取込 (確認の画面と同じ指定で、控えたファイルから計画を作り直して取り込む) */
export async function applySharedImport(req: ApplyImportRequest): Promise<SharedResult<{ tableId: string; rows: number }>> {
  const user = await requireActionUser();
  const tableId = typeof req?.tableId === "string" && req.tableId ? req.tableId : undefined;
  return run(user, tableId, async () => {
    let staged;
    try {
      staged = await loadStage(user, String(req?.stageId ?? ""));
    } catch (e) {
      if (e instanceof SheetReadError) throw new SharedTableError(e.message);
      throw e;
    }
    const { stage, grids } = staged;
    const settings = cleanSettings(req?.settings, jstYear());
    const r = await mutate((db) => {
      const { plan } = buildPlan(db, grids, typeof req?.sheet === "string" ? req.sheet : undefined, settings, tableId);
      return applyImport(db, user, { plan, tableId, name: req?.name, description: req?.description, file: { name: stage.fileName, key: stage.key, source: stage.source } });
    });
    revalidatePath(`/tables/${r.table.id}`);
    return { tableId: r.table.id, rows: r.rows };
  });
}

/* ---------------- フォーム (結果の知らせつきで戻る) ---------------- */

async function formRun(back: string, okPath: (id: string) => string, msg: string, fn: (user: User) => (db: Database) => { id: string } | void, tableId?: string): Promise<never> {
  const user = await requireActionUser();
  const missing = await sharedTablesMissing();
  if (missing) redirect(withErr(back, missing));
  let id: string | undefined = tableId;
  try {
    const r = await mutate(fn(user));
    if (r && typeof r === "object" && "id" in r) id = r.id;
  } catch (e) {
    redirect(withErr(back, errorOf(e)));
  }
  revalidatePath("/tables");
  if (id) revalidatePath(`/tables/${id}`);
  redirect(withMsg(okPath(id ?? ""), msg));
}

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "");

export async function createSharedTable(fd: FormData): Promise<void> {
  await formRun("/tables/new", (id) => `/tables/${id}/settings`, "表を作りました。列を足して、見られる人・編集できる人を決めてください。", (user) => (db) =>
    createTable(db, user, {
      name: s(fd, "name"),
      description: s(fd, "description"),
      ownerId: s(fd, "ownerId"),
      columns: s(fd, "columns")
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((name) => ({ name, type: "text" })),
      viewLevel: s(fd, "viewLevel"),
      viewStores: fd.getAll("viewStores").map(String),
      editLevel: s(fd, "editLevel"),
      editStores: fd.getAll("editStores").map(String),
    }),
  );
}

export async function updateSharedTableInfo(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun(`/tables/${id}/settings`, () => `/tables/${id}/settings`, "表の名前・説明・担当者を保存しました。", (user) => (db) => updateTableInfo(db, user, id, { name: s(fd, "name"), description: s(fd, "description"), ownerId: s(fd, "ownerId") }), id);
}

export async function saveSharedPermissions(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun(`/tables/${id}/settings#access`, () => `/tables/${id}/settings#access`, "見られる人・編集できる人を保存しました。", (user) => (db) =>
    savePermissions(db, user, id, { viewLevel: s(fd, "viewLevel"), viewStores: fd.getAll("viewStores").map(String), editLevel: s(fd, "editLevel"), editStores: fd.getAll("editStores").map(String), ownStoreRows: s(fd, "ownStoreRows"), storeCol: s(fd, "storeCol") }),
  id);
}

export async function saveSharedReminder(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun(`/tables/${id}/settings#reminder`, () => `/tables/${id}/settings#reminder`, "期限のお知らせを保存しました。", (user) => (db) => saveReminder(db, user, id, { enabled: s(fd, "enabled"), dateCol: s(fd, "dateCol"), personCol: s(fd, "personCol"), dayBefore: s(fd, "dayBefore"), doneCol: s(fd, "doneCol") }), id);
}

export async function restoreSharedColumn(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun(`/tables/${id}/settings#columns`, () => `/tables/${id}/settings#columns`, "削除した列を元に戻しました。", (user) => (db) => restoreColumn(db, user, id, s(fd, "colId")), id);
}

export async function deleteSharedTable(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun(`/tables/${id}/settings`, () => "/tables", "表を削除しました (管理者が元に戻せます)。", (user) => (db) => {
    deleteTable(db, user, id);
  });
}

export async function restoreSharedTable(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  await formRun("/tables?deleted=1", () => `/tables/${id}`, "表を元に戻しました。", (user) => (db) => restoreTable(db, user, id), id);
}

export async function undoSharedImport(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  const back = safeReturn(s(fd, "returnTo"), `/tables/${id}/history`);
  const user = await requireActionUser();
  const missing = await sharedTablesMissing();
  if (missing) redirect(withErr(back, missing));
  let r: { removed: number; deleted: number } | undefined;
  try {
    r = await mutate((db) => undoImport(db, user, id, s(fd, "importId")));
  } catch (e) {
    redirect(withErr(back, errorOf(e)));
  }
  revalidatePath(`/tables/${id}`);
  redirect(withMsg(back, `取込を取り消しました (消した行 ${r!.removed} 行${r!.deleted ? `・取込のあとに変えていたため削除にした行 ${r!.deleted} 行 (元に戻せます)` : ""})。`));
}

/** 削除した行を元に戻す (変更の記録の画面のフォーム) */
export async function restoreSharedRowForm(fd: FormData): Promise<void> {
  const id = s(fd, "tableId");
  const back = safeReturn(s(fd, "returnTo"), `/tables/${id}/history`);
  const user = await requireActionUser();
  const missing = await sharedTablesMissing();
  if (missing) redirect(withErr(back, missing));
  try {
    const db = getDb();
    const t = tableOf(db, id);
    if (!t || !canViewSharedTable(user, t)) throw new SharedTableError("表が見つかりません。");
    await mutate((d) => restoreRows(d, user, id, [s(fd, "rowId")]));
  } catch (e) {
    redirect(withErr(back, errorOf(e)));
  }
  revalidatePath(`/tables/${id}`);
  redirect(withMsg(back, "行を元に戻しました。"));
}
