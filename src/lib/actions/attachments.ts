"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate } from "@/lib/db/store";
import { canEditAttachmentInfo, canRemoveAttachment, discardStored, resolveParent, PARENT_LABEL } from "@/lib/attachments";
import { cleanAttachmentCaption, cleanAttachmentName } from "@/lib/attachment-name";
import type { Attachment } from "@/lib/db/types";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/** 添付ファイルの削除 (登録した本人・管理者・店長 = attachments.ts の canRemoveAttachment)。変更履歴に残す */
export async function deleteAttachment(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/");
  let removed: Attachment | undefined;
  let href = back;
  await mutate((db) => {
    const a = db.attachments.find((x) => x.id === id);
    if (!a) fail(back, "ファイルが見つかりません (すでに削除されています)。");
    const p = resolveParent(db, a.parentType, a.parentId);
    if (!canRemoveAttachment(user, db, a, p)) fail(back, "このファイルを削除できるのは、登録した本人・店長・管理者です。");
    db.attachments = db.attachments.filter((x) => x.id !== id);
    removed = a;
    href = p?.href ?? back;
    addAudit(db, {
      userId: user.id,
      action: "delete",
      entity: p?.entity ?? a.parentType,
      entityId: a.parentId,
      entityLabel: p?.label ?? PARENT_LABEL[a.parentType],
      summary: `${a.kind === "photo" ? "写真" : "資料"}を削除 (${a.fileName})`,
      storeId: a.storeId,
      changes: [{ field: "attachment", before: a.fileName, after: null }],
    });
  });
  if (removed) await discardStored(removed);
  revalidatePath(href.split("?")[0]);
  if (removed?.customerId) revalidatePath(`/customers/${removed.customerId}`);
  redirect(withMsg(back, `「${removed?.fileName}」を削除しました。`));
}

class InfoError extends Error {}

/**
 * 添付ファイルのファイル名・メモの変更 (お客様のご要望 2026-11-30「取り込み後にファイル名の変更」)。
 * 画面の部品から直接呼ぶ ({ ok, error } を返す。予定表の小さな画面でも画面を移らない)。拡張子は元のまま。変更履歴に残す
 */
export async function updateAttachmentInfo(id: string, input: { fileName: string; caption?: string }): Promise<{ ok: boolean; error?: string; fileName?: string }> {
  const user = await requireActionUser();
  let href = "";
  let customerId: string | undefined;
  let saved = "";
  let changed = false;
  try {
    await mutate((db) => {
      const a = db.attachments.find((x) => x.id === id);
      if (!a) throw new InfoError("ファイルが見つかりません (削除された可能性があります)。画面を読み込み直してください。");
      const p = resolveParent(db, a.parentType, a.parentId);
      if (!canEditAttachmentInfo(user, db, a, p)) throw new InfoError("このファイルの名前を変更できるのは、登録した本人と、この記録を変更できる社員です。");
      const name = cleanAttachmentName(String(input.fileName ?? ""), a.fileName);
      if (!name) throw new InfoError("ファイル名を入力してください。");
      const caption = input.caption === undefined ? a.caption : cleanAttachmentCaption(String(input.caption));
      const changes: { field: string; before: string | null; after: string | null }[] = [];
      if (name !== a.fileName) changes.push({ field: "fileName", before: a.fileName, after: name });
      if ((caption ?? "") !== (a.caption ?? "")) changes.push({ field: "caption", before: a.caption ?? null, after: caption ?? null });
      saved = name;
      href = p?.href ?? "";
      customerId = a.customerId;
      if (!changes.length) return;
      const before = a.fileName;
      a.fileName = name;
      if (caption) a.caption = caption;
      else delete a.caption;
      changed = true;
      addAudit(db, {
        userId: user.id,
        action: "update",
        entity: p?.entity ?? a.parentType,
        entityId: a.parentId,
        entityLabel: p?.label ?? PARENT_LABEL[a.parentType],
        summary: name !== before ? `${a.kind === "photo" ? "写真" : "資料"}の名前を変更 (${before} → ${name})` : `${a.kind === "photo" ? "写真" : "資料"}のメモを変更 (${name})`,
        storeId: a.storeId,
        changes,
      });
    });
  } catch (err) {
    if (err instanceof InfoError) return { ok: false, error: err.message };
    throw err;
  }
  if (changed) {
    if (href) revalidatePath(href.split("?")[0]);
    if (customerId) revalidatePath(`/customers/${customerId}`);
  }
  return { ok: true, fileName: saved };
}
