"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canEditEvidence } from "@/lib/auth/permissions";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { EVIDENCE_KIND_LABEL, addEvidence, deleteEvidence, findEvidence, monthOf, restoreEvidence, updateEvidence, type EvidenceKind, type EvidencePatch } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { parseDate, parseYen } from "@/lib/statements/read";

/**
 * 証憑 (電子取引のデータ。src/lib/evidence/evidence.ts) の登録・訂正・削除。どれも本部スタッフ・管理者 (canEditEvidence)。
 * 訂正・削除は理由が必須で、変える前の値を履歴に残す。ファイルは消さない
 */

const BACK = "/finance/evidence";

function kindOf(v: string): EvidenceKind {
  return (Object.keys(EVIDENCE_KIND_LABEL) as EvidenceKind[]).includes(v as EvidenceKind) ? (v as EvidenceKind) : "other";
}

/** ほかで受け取った電子のデータ (Web からダウンロードした請求書・領収書など) を証憑として登録する */
export async function registerEvidence(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canEditEvidence(user)) fail(back, "証憑を登録できるのは本部スタッフ・管理者です。");
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) fail(back, "ファイルを選んでください。");
  const date = parseDate(str(formData, "date"));
  if (!date) fail(back, "取引の年月日を入れてください。");
  const amount = parseYen(str(formData, "amount"));
  if (amount === undefined) fail(back, "取引の金額を入れてください。");
  const counterparty = str(formData, "counterparty").slice(0, 120);
  if (!counterparty) fail(back, "取引先を入れてください。");
  const kind = kindOf(str(formData, "kind"));
  const now = nowIso();
  const month = monthOf(now);
  const id = newId("evd");
  const put = await putEvidenceFiles(id, month, await Promise.all(files.map(async (f) => ({ name: f.name || "file", bytes: Buffer.from(await f.arrayBuffer()) }))));
  if (!put.files.length) fail(back, put.skipped[0] ?? "ファイルを保存できませんでした。");
  let created = true;
  let docId = id;
  await mutate((db) => {
    const storeId = str(formData, "storeId");
    const r = addEvidence(
      db,
      { id, month, kind, title: str(formData, "title").slice(0, 200) || `${EVIDENCE_KIND_LABEL[kind]} (${counterparty})`, date, amount, counterparty, source: "upload", receivedAt: now, files: put.files, note: str(formData, "note"), ...(storeId && db.stores.some((s) => s.id === storeId) ? { storeId: storeId as StoreId } : {}) },
      user.id,
      now,
    );
    created = r.created;
    docId = r.doc.id;
    if (created) addAudit(db, { userId: user.id, action: "create", entity: "evidence", entityId: r.doc.id, entityLabel: r.doc.title, summary: `証憑を登録 (${EVIDENCE_KIND_LABEL[kind]} · ${date} · ${counterparty} · ¥${amount.toLocaleString("ja-JP")} · ${put.files.length} ファイル)` });
  });
  revalidatePath(BACK);
  redirect(withMsg(`${BACK}/${docId}`, created ? `証憑を登録しました。${put.skipped.length ? ` (${put.skipped.join(" ")})` : ""}` : "同じファイルの証憑がすでにあります。"));
}

/** 項目の訂正 (取引の年月日・金額・取引先・件名・メモ・種類・店舗。理由は必須) */
export async function correctEvidence(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BACK}/${id}`);
  if (!canEditEvidence(user)) fail(back, "証憑を訂正できるのは本部スタッフ・管理者です。");
  const date = str(formData, "date") ? parseDate(str(formData, "date")) : undefined;
  if (str(formData, "date") && !date) fail(back, "取引の年月日を正しく入れてください。");
  const amountText = str(formData, "amount");
  const amount = amountText ? parseYen(amountText) : undefined;
  if (amountText && amount === undefined) fail(back, "取引の金額を正しく入れてください。");
  const storeId = str(formData, "storeId");
  const patch: EvidencePatch = {
    // 件名は空にしない (空欄なら今のまま)
    ...(str(formData, "title") ? { title: str(formData, "title").slice(0, 200) } : {}),
    date,
    amount,
    counterparty: str(formData, "counterparty").slice(0, 120) || undefined,
    note: str(formData, "note").slice(0, 1000) || undefined,
    kind: kindOf(str(formData, "kind")),
    storeId: (storeId || undefined) as StoreId | undefined,
  };
  const reason = str(formData, "reason");
  await mutate((db) => {
    const before = findEvidence(db, id);
    const err = updateEvidence(db, id, patch, user.id, reason, nowIso());
    if (err) fail(back, err);
    const last = findEvidence(db, id)?.history.at(-1);
    addAudit(db, { userId: user.id, action: "update", entity: "evidence", entityId: id, entityLabel: before?.title ?? id, summary: `証憑を訂正 · 理由: ${reason}`, changes: last?.changes });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "訂正しました (変える前の値は履歴に残ります)。"));
}

/** 削除 (印だけ。理由は必須。ファイルと記録は残す) */
export async function removeEvidence(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BACK}/${id}`);
  if (!canEditEvidence(user)) fail(back, "証憑を削除できるのは本部スタッフ・管理者です。");
  const reason = str(formData, "reason");
  await mutate((db) => {
    const d = findEvidence(db, id);
    const err = deleteEvidence(db, id, user.id, reason, nowIso());
    if (err) fail(back, err);
    addAudit(db, { userId: user.id, action: "delete", entity: "evidence", entityId: id, entityLabel: d?.title ?? id, summary: `証憑を削除の扱いに (ファイルと記録は残します) · 理由: ${reason}` });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "削除の扱いにしました (ファイルと記録・履歴は残ります)。"));
}

export async function restoreEvidenceDoc(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BACK}/${id}`);
  if (!canEditEvidence(user)) fail(back, "証憑を元に戻せるのは本部スタッフ・管理者です。");
  const reason = str(formData, "reason");
  await mutate((db) => {
    const d = findEvidence(db, id);
    const err = restoreEvidence(db, id, user.id, reason, nowIso());
    if (err) fail(back, err);
    addAudit(db, { userId: user.id, action: "update", entity: "evidence", entityId: id, entityLabel: d?.title ?? id, summary: `削除の扱いにした証憑を元に戻しました${reason ? ` · 理由: ${reason}` : ""}` });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "元に戻しました。"));
}
