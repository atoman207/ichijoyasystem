"use server";

import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import { canAddToParent, canEditAttachmentInfo, canViewAttachment, PARENT_LABEL, resolveParent, type ParentInfo } from "@/lib/attachments";
import { cleanFolderName, sameFolder } from "@/lib/attachment-folder-name";
import { addFolder, parseParentRef, registeredFolders, removeFolder, renameFolder, usesFolders, type ParentRef } from "@/lib/attachment-folders";
import { requireActionUser } from "./guards";

/**
 * 資料・写真のフォルダの操作 (お客様のご要望 2026-12-13「■6」。src/lib/attachment-folders.ts)。
 * 画面の部品から直接呼ぶ ({ ok, error, message } を返す。予定表の小さな画面でも画面を移らない)。
 * フォルダを作る・名前を変える・削除する = その記録に写真・資料を足せる人 (顧客・問い合わせ・見積・受注 = 全社員)。
 * ファイルを移す = ファイル名を変更できる人。どれも変更履歴に残す。フォルダを削除しても中のファイルは消さない (未分類に戻す)
 */

export interface FolderResult {
  ok: boolean;
  error?: string;
  message?: string;
  /** 作った・変えたフォルダの名前 (画面でそのフォルダを開く) */
  name?: string;
}

class FolderError extends Error {}

/** 画面に出している記録 (scope) を確かめる: 顧客・問い合わせ・見積・受注で、見つかり、写真・資料を足せること */
function checkScope(db: Database, user: User, refs: unknown): { refs: ParentRef[]; infos: ParentInfo[] } {
  const list = Array.isArray(refs) ? refs.slice(0, 200) : [];
  const parsed = list.map(parseParentRef).filter((x): x is ParentRef => Boolean(x));
  if (!parsed.length) throw new FolderError("資料・写真の登録先が見つかりません。画面を読み込み直してください。");
  const infos: ParentInfo[] = [];
  for (const r of parsed) {
    const p = resolveParent(db, r.type, r.id);
    if (!p) continue;
    if (!usesFolders(p.type)) throw new FolderError("この資料・写真ではフォルダを使えません。");
    infos.push(p);
  }
  if (!infos.length) throw new FolderError("資料・写真の登録先が見つかりません (削除された可能性があります)。");
  return { refs: infos.map((p) => ({ type: p.type, id: p.id })), infos };
}

function revalidate(infos: ParentInfo[]) {
  const done = new Set<string>();
  for (const p of infos) {
    for (const h of [p.href.split("?")[0], p.customerId ? `/customers/${p.customerId}` : ""]) {
      if (h && !done.has(h)) {
        done.add(h);
        revalidatePath(h);
      }
    }
  }
}

async function run(fn: () => Promise<FolderResult>): Promise<FolderResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof FolderError) return { ok: false, error: err.message };
    throw err;
  }
}

/** フォルダを作る (parent = 画面の資料・写真の登録先の記録「種類:ID」) */
export async function createAttachmentFolder(input: { parent: string; name: string }): Promise<FolderResult> {
  return run(async () => {
    const user = await requireActionUser();
    const clean = cleanFolderName(input?.name);
    if (clean.error || !clean.name) throw new FolderError(clean.error ?? "フォルダの名前を入力してください。");
    let info: ParentInfo | undefined;
    let made = { created: false, name: clean.name };
    await mutate((db) => {
      const { infos, refs } = checkScope(db, user, [input?.parent]);
      info = infos[0];
      if (!canAddToParent(user, db, info)) throw new FolderError("この記録にフォルダを作る権限がありません。");
      made = addFolder(db, refs[0], clean.name!, user.id, nowIso());
      if (made.created) addAudit(db, { userId: user.id, action: "create", entity: info.entity, entityId: info.id, entityLabel: info.label, summary: `資料・写真のフォルダ「${made.name}」を作成`, storeId: info.storeId, changes: [{ field: "attachmentFolder", before: null, after: made.name }] });
    });
    if (info) revalidate([info]);
    return { ok: true, name: made.name, message: made.created ? `フォルダ「${made.name}」を作りました。` : `フォルダ「${made.name}」はすでにあります。` };
  });
}

/** フォルダの名前を変える (scope = 画面に出している記録すべて「種類:ID」) */
export async function renameAttachmentFolder(input: { scope: string[]; from: string; to: string }): Promise<FolderResult> {
  return run(async () => {
    const user = await requireActionUser();
    const from = String(input?.from ?? "").trim();
    const clean = cleanFolderName(input?.to);
    if (!from) throw new FolderError("名前を変えるフォルダを選んでください。");
    if (clean.error || !clean.name) throw new FolderError(clean.error ?? "新しい名前を入力してください。");
    if (clean.name === from) return { ok: true, name: from, message: "名前は変わっていません。" };
    let infos: ParentInfo[] = [];
    let result = { files: 0, merged: false };
    await mutate((db) => {
      const s = checkScope(db, user, input?.scope);
      infos = s.infos;
      const touched = s.infos.filter((p) => registeredFolders(db, p).some((f) => sameFolder(f.name, from)) || db.attachments.some((a) => a.parentType === p.type && a.parentId === p.id && sameFolder(a.folder, from)));
      if (!touched.length) throw new FolderError(`フォルダ「${from}」が見つかりません。画面を読み込み直してください。`);
      const denied = touched.find((p) => !canAddToParent(user, db, p));
      if (denied) throw new FolderError(`${denied.label} のフォルダを変更する権限がありません。`);
      result = renameFolder(db, touched.map((p) => ({ type: p.type, id: p.id })), from, clean.name!, user.id, nowIso());
      for (const p of touched) addAudit(db, { userId: user.id, action: "update", entity: p.entity, entityId: p.id, entityLabel: p.label, summary: `資料・写真のフォルダの名前を変更 (${from} → ${clean.name}${result.merged ? "。同じ名前のフォルダにまとめました" : ""})`, storeId: p.storeId, changes: [{ field: "attachmentFolder", before: from, after: clean.name }] });
    });
    revalidate(infos);
    return { ok: true, name: clean.name, message: result.merged ? `「${from}」を「${clean.name}」のフォルダにまとめました。` : `フォルダの名前を「${clean.name}」に変えました。` };
  });
}

/** フォルダを削除する (中のファイルは消さずに未分類に戻す) */
export async function deleteAttachmentFolder(input: { scope: string[]; name: string }): Promise<FolderResult> {
  return run(async () => {
    const user = await requireActionUser();
    const name = String(input?.name ?? "").trim();
    if (!name) throw new FolderError("削除するフォルダを選んでください。");
    let infos: ParentInfo[] = [];
    let files = 0;
    await mutate((db) => {
      const s = checkScope(db, user, input?.scope);
      infos = s.infos;
      const touched = s.infos.filter((p) => registeredFolders(db, p).some((f) => sameFolder(f.name, name)) || db.attachments.some((a) => a.parentType === p.type && a.parentId === p.id && sameFolder(a.folder, name)));
      if (!touched.length) throw new FolderError(`フォルダ「${name}」が見つかりません。画面を読み込み直してください。`);
      const denied = touched.find((p) => !canAddToParent(user, db, p));
      if (denied) throw new FolderError(`${denied.label} のフォルダを削除する権限がありません。`);
      files = removeFolder(db, touched.map((p) => ({ type: p.type, id: p.id })), name, user.id, nowIso()).files;
      for (const p of touched) addAudit(db, { userId: user.id, action: "delete", entity: p.entity, entityId: p.id, entityLabel: p.label, summary: `資料・写真のフォルダ「${name}」を削除 (中のファイルは未分類に戻しました)`, storeId: p.storeId, changes: [{ field: "attachmentFolder", before: name, after: null }] });
    });
    revalidate(infos);
    return { ok: true, message: files ? `フォルダ「${name}」を削除しました。中の ${files} 件は「未分類」に戻しました (ファイルは消していません)。` : `フォルダ「${name}」を削除しました。` };
  });
}

/**
 * ファイルをフォルダに移す (ids = 移すファイル。folder = 移す先のフォルダの名前 / "" = 未分類)。
 * parent = 画面の資料・写真の登録先 (新しい名前のフォルダを作るときの記録)。移せないファイルがあれば何も変えない
 */
export async function moveAttachmentsToFolder(input: { ids: string[]; folder: string; parent?: string }): Promise<FolderResult> {
  return run(async () => {
    const user = await requireActionUser();
    const ids = [...new Set((Array.isArray(input?.ids) ? input.ids : []).map(String))].slice(0, 300);
    if (!ids.length) throw new FolderError("移すファイルを選んでください。");
    const raw = String(input?.folder ?? "").trim();
    const clean = raw ? cleanFolderName(raw) : {};
    if ("error" in clean && clean.error) throw new FolderError(clean.error);
    const to = "name" in clean ? clean.name : undefined;
    let infos: ParentInfo[] = [];
    let moved = 0;
    await mutate((db) => {
      const now = nowIso();
      const list = ids.map((id) => db.attachments.find((a) => a.id === id));
      if (list.some((a) => !a)) throw new FolderError("見つからないファイルがあります (削除された可能性があります)。画面を読み込み直してください。");
      const byParent = new Map<string, { info: ParentInfo; names: string[] }>();
      for (const a of list as NonNullable<(typeof list)[number]>[]) {
        const p = resolveParent(db, a.parentType, a.parentId);
        if (!p || !usesFolders(p.type)) throw new FolderError(`「${a.fileName}」はフォルダに入れられません。`);
        if (!canViewAttachment(user, db, a) || !canEditAttachmentInfo(user, db, a, p)) throw new FolderError(`「${a.fileName}」を移す権限がありません (登録した本人と、この記録を変更できる社員が移せます)。`);
        if ((a.folder ?? "") === (to ?? "") || (to && sameFolder(a.folder, to))) continue;
        const key = `${p.type}:${p.id}`;
        const g = byParent.get(key) ?? { info: p, names: [] };
        g.names.push(a.fileName);
        byParent.set(key, g);
        if (to) a.folder = to;
        else delete a.folder;
        moved++;
      }
      // 新しい名前のフォルダは、画面の登録先の記録にも作っておく (中のファイルを全部移しても、フォルダが残るように)
      const home = parseParentRef(input?.parent);
      if (to && home) {
        const hp = resolveParent(db, home.type, home.id);
        if (hp && usesFolders(hp.type) && canAddToParent(user, db, hp)) addFolder(db, home, to, user.id, now);
      }
      for (const { info, names } of byParent.values()) {
        addAudit(db, { userId: user.id, action: "update", entity: info.entity, entityId: info.id, entityLabel: info.label ?? PARENT_LABEL[info.type], summary: `資料・写真を${to ? `フォルダ「${to}」` : "未分類"}に移動 (${names.length} 件: ${names.join("・").slice(0, 120)})`, storeId: info.storeId, changes: [{ field: "attachmentFolder", before: null, after: to ?? "未分類" }] });
      }
      infos = [...byParent.values()].map((g) => g.info);
    });
    revalidate(infos);
    return { ok: true, name: to, message: moved ? `${moved} 件を${to ? `「${to}」` : "「未分類」"}に移しました。` : "移すファイルはありませんでした (すでにそのフォルダに入っています)。" };
  });
}
