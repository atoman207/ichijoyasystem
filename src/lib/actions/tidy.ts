"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database, StoreId, TidyCheck, TidyPhoto, User } from "@/lib/db/types";
import { canDeleteTidyCheck, canEditTidyCheck, canEditTidyStoreSheet, canManageTidyItems, canRecordTidyCheck, canViewTidyCheck } from "@/lib/auth/permissions";
import { TIDY_ITEMS_SETTING_ID, TIDY_MAX_PHOTOS, buildTidyItems, nextTidyNumber, parseTidyItemsText, tidyChanges, tidyScore, tidySettings, type TidyInputItem } from "@/lib/tidy";
import { TIDY_SHEET_SETTING_ID, parseTidySheetText, readTidyStoreSheet, tidySheetSettings, type TidySheetAssignee, type TidyStoreSheet } from "@/lib/tidy-sheet";
import { discardTidyPhotos, storeTidyPhoto } from "@/lib/tidy-photos";
import { findLinePhoto, linePhotoBytes, linePhotoFileName } from "@/lib/line-photos";
import { markLineMessageHandled, touchLineGroups } from "@/lib/line-groups";
import { UserError } from "@/lib/attachments";
import { removeObjects } from "@/lib/storage";
import { postTablesMissing } from "@/lib/posts-tables";
import { toDateKey } from "@/lib/format";
import { fail, requireActionUser, str, withMsg } from "./guards";

/**
 * 整理整頓チェック (KPI → 整理整頓。src/lib/tidy.ts)
 * 記録 (店舗・日・項目ごとの 良い / 要改善 / 対象外・写真) → 要改善の対応 (期限・直した) / チェック項目の差し替え (管理者)
 */

const LIST = "/kpi/tidy";
const page = (id: string) => `${LIST}/${id}`;

async function assertTable(back: string) {
  const missing = await postTablesMissing(["tidy_checks"]);
  if (missing) fail(back, missing);
}

function findCheck(db: Database, user: User, id: string): TidyCheck {
  const c = (db.tidyChecks ?? []).find((x) => x.id === id);
  if (!c) fail(LIST, "整理整頓チェックが見つかりません。");
  if (!canViewTidyCheck(user, c)) fail(LIST, "このチェックを見る権限がありません。");
  return c;
}

const refresh = (id?: string) => {
  revalidatePath(LIST);
  if (id) revalidatePath(page(id));
};

/** 画面の入力 (項目ごとの r_<キー>・n_<キー>・d_<キー>) */
function readItems(formData: FormData, keys: string[]): TidyInputItem[] {
  return keys.map((key) => ({ key, result: str(formData, `r_${key}`), note: str(formData, `n_${key}`), dueDate: str(formData, `d_${key}`) }));
}

function readHeader(db: Database, user: User, formData: FormData, back: string, fallback?: TidyCheck) {
  const storeId = str(formData, "storeId") || fallback?.storeId || user.storeId;
  if (!db.stores.some((s) => s.id === storeId)) fail(back, "店舗を選んでください。");
  if (!canRecordTidyCheck(user, storeId as StoreId)) fail(back, "この店舗のチェックを記録する権限がありません (所属店舗のメンバー・本部・管理者)。");
  const date = str(formData, "date") || toDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(back, "チェックした日を入れてください。");
  if (date > toDateKey(new Date())) fail(back, "チェックした日に未来の日付は入れられません。");
  const checkedBy = str(formData, "checkedBy") || fallback?.checkedBy || user.id;
  if (!db.users.some((u) => u.id === checkedBy)) fail(back, "チェックした人を選んでください。");
  return { storeId: storeId as StoreId, date, checkedBy, place: str(formData, "place").slice(0, 60) || undefined, comment: str(formData, "comment").slice(0, 2000) || undefined };
}

/** LINE の「整理整頓の確認」グループの写真をチェックの写真として写す (保存した写真と、付けられなかった理由) */
async function copyLinePhotos(user: User, refs: string[], room: number): Promise<{ photos: { photo: TidyPhoto; ref: string; fileKey?: string }[]; errors: string[] }> {
  const db0 = getDb();
  const out: { photo: TidyPhoto; ref: string; fileKey?: string }[] = [];
  const errors: string[] = [];
  for (const ref of refs.slice(0, Math.max(0, room))) {
    const f = findLinePhoto(db0, user, ref, "tidy");
    if (!f.photo) {
      errors.push(f.error!);
      continue;
    }
    const got = await linePhotoBytes(f.photo.message);
    if ("error" in got) {
      errors.push(got.error);
      continue;
    }
    try {
      const photo = await storeTidyPhoto({ user, file: { name: linePhotoFileName(f.photo.message), type: got.contentType, bytes: got.bytes }, takenAt: f.photo.message.at, caption: `LINE「${f.photo.groupName}」`, lineRef: ref });
      out.push({ photo, ref, fileKey: f.photo.message.fileKey });
    } catch (err) {
      errors.push(err instanceof UserError ? err.message : "写真の保存に失敗しました。");
    }
  }
  return { photos: out, errors };
}

/* ================================================================== */
/* 記録・修正・削除                                                        */
/* ================================================================== */

export async function createTidyCheck(formData: FormData) {
  const user = await requireActionUser();
  const back = "/kpi/tidy/new";
  await assertTable(back);
  const db0 = getDb();
  const head = readHeader(db0, user, formData, back);
  const settings = tidySettings(db0);
  const items = buildTidyItems(settings.items, readItems(formData, settings.items.map((i) => i.key)));
  if (!items.some((i) => i.result !== "na")) fail(back, "項目ごとに「良い」「要改善」を選んでください (すべて対象外になっています)。");
  const refs = [...new Set(formData.getAll("lineRefs").map(String))];
  const copied = await copyLinePhotos(user, refs, TIDY_MAX_PHOTOS);
  let id = "";
  try {
    id = await mutate((db) => {
      const now = nowIso();
      const c: TidyCheck = {
        id: newId("tc"),
        number: nextTidyNumber(db.tidyChecks, head.date),
        ...head,
        items,
        ...tidyScore(items),
        photos: copied.photos.map((p) => p.photo),
        provisional: settings.provisional || undefined,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      };
      db.tidyChecks.push(c);
      for (const p of copied.photos) markLineMessageHandled(db, p.ref, user.id, `tidy:${c.id}`);
      if (copied.photos.length) touchLineGroups(db, user.id);
      const store = db.stores.find((s) => s.id === c.storeId)?.name ?? c.storeId;
      addAudit(db, { userId: user.id, action: "create", entity: "tidy_check", entityId: c.id, entityLabel: `${c.number} ${store} ${c.date}`, summary: `整理整頓チェックを記録 (${store} ${c.date} · ${c.score === undefined ? "点数なし" : `${c.score} 点`} · 要改善 ${c.ngCount} 件${c.photos.length ? ` · 写真 ${c.photos.length} 枚` : ""})`, storeId: c.storeId });
      return c.id;
    });
  } catch (err) {
    await discardTidyPhotos(copied.photos.map((p) => p.photo));
    throw err;
  }
  await removeObjects(copied.photos.map((p) => p.fileKey ?? "")).catch(() => undefined);
  refresh(id);
  revalidatePath("/materials");
  redirect(withMsg(page(id), `記録しました。${copied.errors.length ? `LINE の写真 ${copied.errors.length} 枚は付けられませんでした (${copied.errors[0]})。` : ""}写真はこの画面の「写真」から追加できます。`));
}

export async function updateTidyCheck(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `${page(id)}?edit=1`;
  await assertTable(back);
  const db0 = getDb();
  const c0 = findCheck(db0, user, id);
  if (!canEditTidyCheck(user, c0)) fail(page(id), "このチェックを直す権限がありません。");
  const head = readHeader(db0, user, formData, back, c0);
  const settings = tidySettings(db0);
  const keys = [...new Set([...settings.items.map((i) => i.key), ...c0.items.map((i) => i.key)])];
  const r = await mutate((db) => {
    const c = findCheck(db, user, id);
    const items = buildTidyItems(settings.items, readItems(formData, keys), c.items);
    const changes = tidyChanges(c, { ...head, items });
    if (!changes.length) return { changed: false };
    Object.assign(c, head, { items, ...tidyScore(items), updatedBy: user.id, updatedAt: nowIso() });
    addAudit(db, { userId: user.id, action: "update", entity: "tidy_check", entityId: c.id, entityLabel: `${c.number} ${c.date}`, summary: `整理整頓チェックを修正 (${c.score === undefined ? "点数なし" : `${c.score} 点`} · 要改善 ${c.ngCount} 件)`, storeId: c.storeId, changes });
    return { changed: true };
  });
  refresh(id);
  redirect(withMsg(page(id), r.changed ? "保存しました。" : "変更はありませんでした。"));
}

export async function deleteTidyCheck(id: string) {
  const user = await requireActionUser();
  await assertTable(page(id));
  const removed = await mutate((db) => {
    const c = findCheck(db, user, id);
    if (!canDeleteTidyCheck(user, c)) fail(page(id), "このチェックを削除できるのは、チェックした人・その店舗の店長・本部・管理者です。");
    db.tidyChecks = db.tidyChecks.filter((x) => x.id !== id);
    addAudit(db, { userId: user.id, action: "delete", entity: "tidy_check", entityId: c.id, entityLabel: `${c.number} ${c.date}`, summary: `整理整頓チェックを削除 (${c.number} ${c.date}${c.photos.length ? ` · 写真 ${c.photos.length} 枚` : ""})`, storeId: c.storeId });
    return c.photos;
  });
  await discardTidyPhotos(removed);
  refresh();
  redirect(withMsg(LIST, "削除しました。"));
}

/* ================================================================== */
/* 要改善の対応                                                          */
/* ================================================================== */

/** 要改善の項目を「直した」/ 未対応に戻す / 期限を変える */
export async function setTidyFollowUp(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `${page(id)}#followups`;
  await assertTable(back);
  const key = str(formData, "key");
  const op = str(formData, "op");
  const r = await mutate((db) => {
    const c = findCheck(db, user, id);
    if (!canEditTidyCheck(user, c)) fail(back, "このチェックの対応を記録する権限がありません。");
    const it = c.items.find((x) => x.key === key && x.result === "ng");
    if (!it) fail(back, "要改善の項目が見つかりません。");
    const before = { fixStatus: it.fixStatus ?? "open", dueDate: it.dueDate ?? "" };
    if (op === "fix") Object.assign(it, { fixStatus: "fixed", fixedAt: nowIso(), fixedBy: user.id, fixNote: str(formData, "fixNote").slice(0, 300) || undefined });
    else if (op === "reopen") Object.assign(it, { fixStatus: "open", fixedAt: undefined, fixedBy: undefined });
    else if (op === "due") {
      const due = str(formData, "dueDate");
      if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) fail(back, "期限の日付が正しくありません。");
      it.dueDate = due || undefined;
    } else fail(back, "操作が分かりません。");
    c.updatedBy = user.id;
    c.updatedAt = nowIso();
    const label = op === "fix" ? "直した" : op === "reopen" ? "未対応に戻す" : `期限 ${it.dueDate ?? "なし"}`;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "tidy_check",
      entityId: c.id,
      entityLabel: `${c.number} ${c.date}`,
      summary: `整理整頓チェックの要改善「${it.label}」: ${label}`,
      storeId: c.storeId,
      changes: op === "due" ? [{ field: "dueDate", before: before.dueDate, after: it.dueDate ?? "" }] : [{ field: "fixStatus", before: before.fixStatus === "fixed" ? "直した" : "未対応", after: it.fixStatus === "fixed" ? "直した" : "未対応" }],
    });
    return label;
  });
  refresh(id);
  redirect(withMsg(back, `「${r}」を記録しました。`));
}

/* ================================================================== */
/* 写真                                                                 */
/* ================================================================== */

export async function deleteTidyPhoto(id: string, photoId: string) {
  const user = await requireActionUser();
  const back = `${page(id)}#photos`;
  await assertTable(back);
  const removed = await mutate((db) => {
    const c = findCheck(db, user, id);
    const p = c.photos.find((x) => x.id === photoId);
    if (!p) fail(back, "写真が見つかりません。");
    if (!(p.uploadedBy === user.id || canDeleteTidyCheck(user, c))) fail(back, "写真を削除できるのは、登録した本人・その店舗の店長・本部・管理者です。");
    c.photos = c.photos.filter((x) => x.id !== photoId);
    c.updatedBy = user.id;
    c.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "tidy_check", entityId: c.id, entityLabel: `${c.number} ${c.date}`, summary: `整理整頓チェックの写真を削除 (${p.fileName})`, storeId: c.storeId, changes: [{ field: "photos", before: `${c.photos.length + 1} 枚`, after: `${c.photos.length} 枚` }] });
    return p;
  });
  await discardTidyPhotos([removed]);
  refresh(id);
  redirect(withMsg(back, "写真を削除しました。"));
}

/** LINE の「整理整頓の確認」グループの写真をこのチェックに付ける */
export async function addLinePhotosToTidy(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `${page(id)}#photos`;
  await assertTable(back);
  const db0 = getDb();
  const c0 = findCheck(db0, user, id);
  if (!canEditTidyCheck(user, c0)) fail(back, "このチェックに写真を付ける権限がありません。");
  const refs = [...new Set(formData.getAll("lineRefs").map(String))];
  if (!refs.length) fail(back, "付ける写真を選んでください。");
  const copied = await copyLinePhotos(user, refs, TIDY_MAX_PHOTOS - c0.photos.length);
  if (!copied.photos.length) fail(back, copied.errors[0] ?? `写真は 1 つのチェックに ${TIDY_MAX_PHOTOS} 枚までです。`);
  try {
    await mutate((db) => {
      const c = findCheck(db, user, id);
      c.photos = [...c.photos, ...copied.photos.map((p) => p.photo)];
      for (const p of copied.photos) markLineMessageHandled(db, p.ref, user.id, `tidy:${c.id}`);
      touchLineGroups(db, user.id);
      c.updatedBy = user.id;
      c.updatedAt = nowIso();
      addAudit(db, { userId: user.id, action: "update", entity: "tidy_check", entityId: c.id, entityLabel: `${c.number} ${c.date}`, summary: `LINE の写真 ${copied.photos.length} 枚を整理整頓チェックに追加`, storeId: c.storeId, changes: [{ field: "photos", before: `${c.photos.length - copied.photos.length} 枚`, after: `${c.photos.length} 枚` }] });
    });
  } catch (err) {
    await discardTidyPhotos(copied.photos.map((p) => p.photo));
    throw err;
  }
  await removeObjects(copied.photos.map((p) => p.fileKey ?? "")).catch(() => undefined);
  refresh(id);
  redirect(withMsg(back, `LINE の写真 ${copied.photos.length} 枚を付けました。${copied.errors.length ? ` 付けられなかった写真: ${copied.errors.length} 枚 (${copied.errors[0]})` : ""}`));
}

/* ================================================================== */
/* チェック項目 (管理者)                                                   */
/* ================================================================== */

/** チェック項目をまとめて差し替える (1 行 1 項目。■ で始まる行は見出し)。過去のチェックは項目の写しを持つので変わらない */
export async function saveTidyItems(formData: FormData) {
  const user = await requireActionUser();
  const back = "/kpi/tidy/items";
  if (!canManageTidyItems(user)) fail(back, "チェック項目を変えられるのは管理者です。");
  const parsed = parseTidyItemsText(str(formData, "text"));
  if (!parsed.items.length) fail(back, "項目が 1 つもありません。1 行に 1 項目ずつ入れてください。");
  const provisional = formData.get("provisional") === "on";
  const r = await mutate((db) => {
    const before = tidySettings(db);
    const now = nowIso();
    const value = { items: parsed.items, provisional };
    const row = db.settings.find((s) => s.id === TIDY_ITEMS_SETTING_ID);
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: TIDY_ITEMS_SETTING_ID, value, updatedBy: user.id, updatedAt: now });
    const keep = new Set(before.items.map((i) => i.key));
    const added = parsed.items.filter((i) => !keep.has(i.key)).length;
    const removed = before.items.filter((i) => !parsed.items.some((x) => x.key === i.key)).length;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: TIDY_ITEMS_SETTING_ID,
      entityLabel: "整理整頓チェックの項目",
      summary: `整理整頓チェックの項目を更新 (${parsed.items.length} 項目 · 追加 ${added} · 外した ${removed}${provisional ? " · 暫定" : ""})`,
      storeId: "hq",
      changes: [
        { field: "tidyItems", before: `${before.items.length} 項目${before.provisional ? " (暫定)" : ""}`, after: `${parsed.items.length} 項目${provisional ? " (暫定)" : ""}` },
      ],
    });
    return { added, removed };
  });
  revalidatePath(LIST);
  revalidatePath(back);
  redirect(withMsg(back, `チェック項目を保存しました (${parsed.items.length} 項目 · 追加 ${r.added} · 外した ${r.removed}${parsed.skipped.length ? ` · 重複 ${parsed.skipped.length} 行は 1 つにしました` : ""})。これからのチェックはこの項目で記録します (過去の記録は変わりません)。`));
}

/* ================================================================== */
/* 店舗ごとの印刷用チェックシート (項目・担当の割り振り)                      */
/* ================================================================== */

/** 店舗のチェックシート項目を保存 (貼り付け文 + 担当者枠の社員)。翌月以降も同じ内容を引き継ぐ */
export async function saveTidyStoreSheet(formData: FormData) {
  const user = await requireActionUser();
  const storeId = str(formData, "storeId") as StoreId;
  const back = `/kpi/tidy/sheet?store=${encodeURIComponent(storeId || "")}`;
  if (!storeId || !getDb().stores.some((s) => s.id === storeId)) fail("/kpi/tidy/sheet", "店舗を選んでください。");
  if (!canEditTidyStoreSheet(user, storeId)) fail(back, "この店舗のチェックシートを変えられるのは、管理者・本部・その店舗の店長です。");
  // 画面の編集欄 (1 行ずつの項目と担当者) から送られたとき
  const json = str(formData, "sheet");
  if (json) {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      fail(back, "送られた内容を読めませんでした。画面を開き直してください。");
    }
    const read = readTidyStoreSheet(raw);
    if (!read) fail(back, "項目が 1 つもありません。「項目を追加」で入れてください。");
    const users = getDb().users;
    const assigneesIn = read.assignees.map((a) => (a.userId && !users.some((u) => u.id === a.userId) ? { key: a.key, label: a.label } : a));
    const keys = new Set(assigneesIn.map((a) => a.key));
    const itemsIn = read.items.map((i) => (i.assigneeKey && !keys.has(i.assigneeKey) ? { ...i, assigneeKey: undefined } : i));
    await writeTidyStoreSheet(user.id, storeId, { items: itemsIn, assignees: assigneesIn, ...(read.areas ? { areas: read.areas } : {}), ...(read.rotationFrom ? { rotationFrom: read.rotationFrom } : {}) });
    revalidatePath(LIST);
    revalidatePath("/kpi/tidy/sheet");
    revalidatePath("/print/tidy");
    redirect(withMsg(back, `チェックシートを保存しました (${itemsIn.length} 項目${assigneesIn.length ? ` · 担当 ${assigneesIn.length} 名` : ""})。翌月以降の印刷にも使います。`));
  }
  const parsed = parseTidySheetText(str(formData, "text"));
  if (!parsed.items.length) fail(back, "項目が 1 つもありません。1 行に 1 項目、「担当: 名前」で分担を分けられます。");
  // 画面の担当枠 (key / label / userId)。貼り付けで作った枠とマージ (社員の紐付けは画面側が正)
  const keys = formData.getAll("assigneeKey").map(String);
  const labels = formData.getAll("assigneeLabel").map(String);
  const userIds = formData.getAll("assigneeUserId").map(String);
  const fromForm: TidySheetAssignee[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = (keys[i] ?? "").trim().slice(0, 40);
    const label = (labels[i] ?? "").trim().slice(0, 40);
    if (!key || !label) continue;
    const userId = (userIds[i] ?? "").trim();
    fromForm.push({ key, label, ...(userId && getDb().users.some((u) => u.id === userId) ? { userId } : {}) });
  }
  const byKey = new Map(fromForm.map((a) => [a.key, a]));
  for (const a of parsed.assignees) if (!byKey.has(a.key)) byKey.set(a.key, a);
  // 貼り付けの呼び名が画面の枠の呼び名と同じなら、画面の枠 (社員の紐付け) に寄せる
  const toFormKey = new Map<string, string>();
  for (const a of parsed.assignees) {
    const f = fromForm.find((x) => x.label === a.label);
    if (f && f.key !== a.key) toFormKey.set(a.key, f.key);
  }
  const remap = (k?: string) => (k ? toFormKey.get(k) ?? k : k);
  const items = parsed.items.map((i) => (i.assigneeKey ? { ...i, assigneeKey: remap(i.assigneeKey) } : i));
  const areas = parsed.areas.map((a) => ({ ...a, rotation: a.rotation.map((k) => remap(k)!) }));
  for (const k of toFormKey.keys()) byKey.delete(k);
  // 項目・当番が参照する担当だけ残す + 画面で足した枠
  const used = new Set([...items.map((i) => i.assigneeKey), ...areas.flatMap((a) => a.rotation)].filter(Boolean) as string[]);
  const assignees = [...byKey.values()].filter((a) => used.has(a.key) || fromForm.some((f) => f.key === a.key)).slice(0, 12);
  const rotationFrom = str(formData, "rotationFrom") || tidySheetSettings(getDb()).byStore[storeId]?.rotationFrom;
  const sheet = readTidyStoreSheet({ items, assignees, areas, rotationFrom }) as TidyStoreSheet;
  await writeTidyStoreSheet(user.id, storeId, sheet);
  revalidatePath(LIST);
  revalidatePath("/kpi/tidy/sheet");
  revalidatePath("/print/tidy");
  redirect(withMsg(back, `チェックシートを保存しました (${sheet.items.length} 項目${sheet.assignees.length ? ` · 担当 ${sheet.assignees.length} 名` : ""})。翌月以降の印刷にも使います。`));
}

/** 店舗のシートを保存して変更履歴 (項目の前後) を残す */
async function writeTidyStoreSheet(userId: string, storeId: StoreId, sheet: TidyStoreSheet): Promise<void> {
  const lineOf = (sh: TidyStoreSheet | undefined) => {
    if (!sh) return "";
    const name = (k: string) => sh.assignees.find((a) => a.key === k)?.label ?? "担当";
    const rot = (sh.areas ?? []).map((a) => `当番 ${a.name}: ${a.rotation.map(name).join(" → ")}`);
    return [...sh.items.map((i) => `${i.area ? `${i.area} / ` : ""}${i.group ? `${i.group} / ` : ""}${i.label}${i.assigneeKey ? ` (${name(i.assigneeKey)})` : ""}`), ...rot].join("\n");
  };
  await mutate((db) => {
    const before = tidySheetSettings(db);
    const now = nowIso();
    const byStore = { ...before.byStore, [storeId]: { ...sheet, updatedAt: now, updatedBy: userId } };
    const value = { byStore, provisional: false };
    const row = db.settings.find((s) => s.id === TIDY_SHEET_SETTING_ID);
    if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
    else db.settings.push({ id: TIDY_SHEET_SETTING_ID, value, updatedBy: userId, updatedAt: now });
    const storeName = db.stores.find((s) => s.id === storeId)?.name ?? storeId;
    addAudit(db, {
      userId,
      action: "update",
      entity: "settings",
      entityId: TIDY_SHEET_SETTING_ID,
      entityLabel: "整理整頓チェックシート",
      summary: `${storeName}の整理整頓チェックシートを更新 (${sheet.items.length} 項目 · 担当 ${sheet.assignees.length} 名)`,
      storeId,
      changes: [{ field: "tidySheet", before: lineOf(before.byStore[storeId]) || "(見本の項目)", after: lineOf(sheet) }],
    });
  });
}
