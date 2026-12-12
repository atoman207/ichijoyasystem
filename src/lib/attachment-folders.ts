import type { Attachment, AttachmentParent, Database } from "@/lib/db/types";
import { sameFolder, sortFolders } from "@/lib/attachment-folder-name";

/**
 * 資料・写真のフォルダ (お客様のご要望 2026-12-13「■6」: 資料の種類や用途ごとに、任意のフォルダを作って整理する)
 * ------------------------------------------------------------
 * - ファイルがどのフォルダに入っているかは添付ファイルの folder (フォルダの名前)。空 = 未分類
 * - 作ったフォルダ (まだファイルのないフォルダも残す) は記録ごとに settings の行 attachment_folders:<種類>:<ID> に名前を持つ
 *   (表は増やさない。AI の SQL では店舗のロールに settings を見せない)
 * - 画面の「資料・写真」は、その画面に出している記録 (案件の画面 = 案件の問い合わせ・見積・受注、顧客の画面 = 顧客と案件の記録) の
 *   フォルダを名前でまとめて 1 つにする。名前の変更・削除は、その画面に出している記録すべてに行う
 * - フォルダを削除しても、中のファイルは消さずに「未分類」に戻す
 * - フォルダを使えるのは 顧客・問い合わせ・見積・受注 (経費・仕入請求書の証憑は分けない)
 */

export const FOLDER_PARENTS: readonly AttachmentParent[] = ["customer", "inquiry", "quote", "order"];

export interface ParentRef {
  type: AttachmentParent;
  id: string;
}

export const folderSettingId = (p: ParentRef) => `attachment_folders:${p.type}:${p.id}`;
export const parentRefText = (p: ParentRef) => `${p.type}:${p.id}`;

export function parseParentRef(s: unknown): ParentRef | null {
  const m = String(s ?? "").match(/^(customer|inquiry|quote|order):([A-Za-z0-9_-]{1,80})$/);
  return m ? { type: m[1] as AttachmentParent, id: m[2] } : null;
}

export interface FolderEntry {
  name: string;
  by: string;
  at: string;
}

type FolderDb = Pick<Database, "settings" | "attachments">;

/** その記録に作ったフォルダ (ファイルのないフォルダを含む) */
export function registeredFolders(db: Pick<Database, "settings">, p: ParentRef): FolderEntry[] {
  const v = (db.settings ?? []).find((s) => s.id === folderSettingId(p))?.value as { folders?: unknown } | undefined;
  const list = Array.isArray(v?.folders) ? v.folders : [];
  return list.filter((x): x is FolderEntry => Boolean(x && typeof (x as FolderEntry).name === "string" && (x as FolderEntry).name));
}

function writeFolders(db: Pick<Database, "settings">, p: ParentRef, list: FolderEntry[], by: string, at: string): void {
  const id = folderSettingId(p);
  if (!list.length) {
    db.settings = db.settings.filter((s) => s.id !== id);
    return;
  }
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = { folders: list };
    row.updatedBy = by;
    row.updatedAt = at;
  } else db.settings.push({ id, value: { folders: list }, updatedBy: by, updatedAt: at });
}

const inScope = (parents: ParentRef[]) => {
  const keys = new Set(parents.map(parentRefText));
  return (a: Pick<Attachment, "parentType" | "parentId">) => keys.has(`${a.parentType}:${a.parentId}`);
};

export interface FolderSummary {
  name: string;
  /** そのフォルダのファイルの数 (画面に出しているファイル) */
  count: number;
}

/** 画面に出すフォルダ: 記録に作ったフォルダ + ファイルに付いているフォルダ (同じ名前は 1 つ。最初に見つけた書き方) */
export function folderSummary(db: Pick<Database, "settings">, parents: ParentRef[], items: Pick<Attachment, "folder">[]): FolderSummary[] {
  const names: string[] = [];
  const add = (n: string | undefined) => {
    if (n && !names.some((x) => sameFolder(x, n))) names.push(n);
  };
  for (const p of parents) for (const f of registeredFolders(db, p)) add(f.name);
  for (const a of items) add(a.folder);
  return sortFolders(names.map((name) => ({ name, count: items.filter((a) => sameFolder(a.folder, name)).length })));
}

/** フォルダを作る (mutate の中)。同じ名前があれば作らない */
export function addFolder(db: FolderDb, parent: ParentRef, name: string, by: string, at: string): { created: boolean; name: string } {
  const list = registeredFolders(db, parent);
  const same = list.find((f) => sameFolder(f.name, name));
  if (same) return { created: false, name: same.name };
  writeFolders(db, parent, [...list, { name, by, at }], by, at);
  return { created: true, name };
}

/** フォルダの名前を変える (mutate の中)。画面に出している記録すべて。変えたファイルの数を返す。新しい名前のフォルダがあればまとめる */
export function renameFolder(db: FolderDb, parents: ParentRef[], from: string, to: string, by: string, at: string): { files: number; merged: boolean } {
  let merged = false;
  for (const p of parents) {
    const list = registeredFolders(db, p);
    if (!list.some((f) => sameFolder(f.name, from))) continue;
    const hasTo = list.some((f) => sameFolder(f.name, to) && !sameFolder(f.name, from));
    if (hasTo) merged = true;
    const next = list.flatMap((f) => (sameFolder(f.name, from) ? (hasTo ? [] : [{ ...f, name: to }]) : [f]));
    writeFolders(db, p, next, by, at);
  }
  const ok = inScope(parents);
  let files = 0;
  for (const a of db.attachments) {
    if (!ok(a) || !sameFolder(a.folder, from)) continue;
    if (!merged && db.attachments.some((x) => ok(x) && x.folder && sameFolder(x.folder, to) && !sameFolder(x.folder, from))) merged = true;
    a.folder = to;
    files++;
  }
  return { files, merged };
}

/** フォルダを削除する (mutate の中)。中のファイルは消さずに未分類に戻す。戻したファイルの数を返す */
export function removeFolder(db: FolderDb, parents: ParentRef[], name: string, by: string, at: string): { files: number } {
  for (const p of parents) {
    const list = registeredFolders(db, p);
    if (list.some((f) => sameFolder(f.name, name))) writeFolders(db, p, list.filter((f) => !sameFolder(f.name, name)), by, at);
  }
  const ok = inScope(parents);
  let files = 0;
  for (const a of db.attachments) {
    if (!ok(a) || !sameFolder(a.folder, name)) continue;
    delete a.folder;
    files++;
  }
  return { files };
}

/** フォルダを使える記録か */
export const usesFolders = (type: string) => (FOLDER_PARENTS as readonly string[]).includes(type);
