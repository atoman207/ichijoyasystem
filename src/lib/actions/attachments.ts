"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate } from "@/lib/db/store";
import { canEditAttachmentInfo, canRemoveAttachment, canRotateAttachment, discardStored, resolveParent, PARENT_LABEL } from "@/lib/attachments";
import { cleanAttachmentCaption, cleanAttachmentName } from "@/lib/attachment-name";
import { randomBytes } from "node:crypto";
import { ROTATABLE_TYPES, isRotatedKey, rotateImage, rotatedKeys, rotationCount } from "@/lib/attachment-rotate";
import { putObject, readObject, removeObjects } from "@/lib/storage";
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

const TURN_LABEL: Record<number, string> = { 1: "右に 90 度", 2: "180 度", 3: "左に 90 度" };

/**
 * 写真の向きを 90 度単位で回して保存する (お客様のご要望 2026-12-11「■9」)。
 * turns = 右回りに 90 度を何回 (1 = 右に 90 度・2 = 180 度・3 = 左に 90 度)。rev = 画面に出していた写真の版 (ほかの人が先に回していたら断る =
 * 回した向きを重ねない)。回せる人は src/lib/attachments.ts の canRotateAttachment。
 * 回した画像と縮小画像を保存ごとに違うキーで保存してから台帳を書き換える。登録したときの写真は消さずに残し、途中の向きのファイルだけ消す。変更履歴に残す
 */
export async function rotateAttachment(id: string, turns: number, rev?: number): Promise<{ ok: boolean; error?: string; rev?: number }> {
  const user = await requireActionUser();
  const t = (((Math.round(Number(turns) || 0) % 4) + 4) % 4);
  if (!t) return { ok: false, error: "向きが変わっていません。" };
  const stale = "ほかの人がこの写真の向きを変更しました。画面を読み込み直してから、もう一度回してください。";
  const db0 = getDb();
  const a0 = db0.attachments.find((x) => x.id === id);
  if (!a0) return { ok: false, error: "写真が見つかりません (削除された可能性があります)。画面を読み込み直してください。" };
  if (a0.kind !== "photo" || !ROTATABLE_TYPES.has(a0.contentType)) return { ok: false, error: "この形式の写真は回転できません (JPEG・PNG・WebP の写真だけ)。" };
  if (a0.parentType === "expense" || a0.parentType === "purchase") return { ok: false, error: "経費・仕入請求書の写真 (領収書・請求書) は、受け取ったままにするため回転できません。" };
  if (!canRotateAttachment(user, db0, a0)) return { ok: false, error: "この写真の向きを変更できるのは、登録した本人と、この記録を変更できる社員です。" };
  if (rev !== undefined && Number.isFinite(Number(rev)) && rotationCount(a0.storageKey) !== Number(rev)) return { ok: false, error: stale };
  const fromKey = a0.storageKey;
  const fromThumb = a0.thumbKey;
  const body = await readObject(fromKey);
  if (!body) return { ok: false, error: "写真の本体が見つかりません。" };
  let img;
  try {
    img = await rotateImage(body, a0.contentType, t);
  } catch (err) {
    console.error("[attachments] rotate failed:", id, (err as Error).message);
    return { ok: false, error: "写真を回転できませんでした (画像を読み取れません)。" };
  }
  // 保存ごとに違うキー (同時に回しても、ほかの人のファイルを上書き・削除しない)
  const keys = rotatedKeys(fromKey, id, randomBytes(6).toString("hex"));
  const written: string[] = [];
  try {
    await putObject(keys.key, img.body);
    written.push(keys.key);
    await putObject(keys.thumbKey, img.thumb);
    written.push(keys.thumbKey);
  } catch (err) {
    await removeObjects(written).catch(() => undefined);
    console.error("[attachments] rotate save failed:", id, (err as Error).message);
    return { ok: false, error: "回転した写真を保存できませんでした。もう一度お試しください。" };
  }
  let href = "";
  let customerId: string | undefined;
  try {
    await mutate((db) => {
      const a = db.attachments.find((x) => x.id === id);
      if (!a) throw new InfoError("写真が見つかりません (削除された可能性があります)。画面を読み込み直してください。");
      if (a.storageKey !== fromKey) throw new InfoError(stale);
      const p = resolveParent(db, a.parentType, a.parentId);
      if (!canRotateAttachment(user, db, a, p)) throw new InfoError("この写真の向きを変更できるのは、登録した本人と、この記録を変更できる社員です。");
      const before = a.width && a.height ? `${a.width}×${a.height}` : null;
      a.storageKey = keys.key;
      a.thumbKey = keys.thumbKey;
      a.size = img.body.length;
      a.width = img.width;
      a.height = img.height;
      href = p?.href ?? "";
      customerId = a.customerId;
      addAudit(db, {
        userId: user.id,
        action: "update",
        entity: p?.entity ?? a.parentType,
        entityId: a.parentId,
        entityLabel: p?.label ?? PARENT_LABEL[a.parentType],
        summary: `写真の向きを変更 (${a.fileName}・${TURN_LABEL[t]})`,
        storeId: a.storeId,
        changes: [{ field: "rotation", before, after: `${img.width}×${img.height} (${TURN_LABEL[t]})` }],
      });
    });
  } catch (err) {
    await removeObjects(written).catch(() => undefined);
    if (err instanceof InfoError) return { ok: false, error: err.message };
    throw err;
  }
  // 途中の向きのファイルだけ消す (登録したときの写真は残す。写真を削除するときに一緒に消す = discardStored)
  const old = [fromKey, fromThumb ?? ""].filter((k) => isRotatedKey(k) || (k === fromThumb && isRotatedKey(fromKey)));
  if (old.length) await removeObjects(old).catch((err) => console.warn("[attachments] old file cleanup failed:", (err as Error).message));
  if (href) revalidatePath(href.split("?")[0]);
  if (customerId) revalidatePath(`/customers/${customerId}`);
  return { ok: true, rev: keys.rev };
}
