"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { AuditChange, Database, StoreId } from "@/lib/db/types";
import { canEditMaterialSheet, canManageFinance } from "@/lib/auth/permissions";
import { MATERIAL_ITEMS_ID, MATERIAL_SHEET_PREFIX, materialAmount, materialItems, materialOtherRows, materialTatamiManual, parseMaterialItems, type MaterialOtherRow } from "@/lib/accountant/material-sheet";
import { isDateKey } from "@/lib/calendar";
import { fmtMonth, yen } from "@/lib/format";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/** 月次の資料「材料移動」: その他 (ほかの店舗が仕入れた材料をこの店舗で使ったもの)・畳原価・品目と単価の一覧 */

const isMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const MAX_ROWS = 300;

function saveMonth(db: Database, month: string, value: { rows: MaterialOtherRow[]; tatami: Partial<Record<StoreId, number>> }, userId: string) {
  const id = `${MATERIAL_SHEET_PREFIX}${month}`;
  const now = nowIso();
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: value as unknown as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

/** 全角・カンマ・円記号つきの数 (空 = undefined・読めない = null) */
function num(v: string): number | undefined | null {
  const t = v.normalize("NFKC").replace(/[,¥円\s]/g, "").replace(/^[▲△−ー–]/, "-");
  if (!t) return undefined;
  return /^-?\d+(\.\d{1,4})?$/.test(t) ? Number(t) : null;
}

function parts(formData: FormData) {
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/finance/month?view=materials&month=${month}`);
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  return { month, back, storeId: str(formData, "storeId") as StoreId };
}

/** その他の行を足す (1 回に何行でも。品目のない行は読み飛ばす) */
export async function addMaterialOther(formData: FormData) {
  const user = await requireActionUser();
  const { month, back, storeId } = parts(formData);
  const all = (k: string) => formData.getAll(k).map((v) => String(v).trim());
  const [dates, names, qtys, prices, amounts, notes] = ["date", "name", "qty", "unitPrice", "amount", "note"].map(all);
  const added: MaterialOtherRow[] = [];
  await mutate((db) => {
    const store = db.stores.find((s) => s.id === storeId);
    if (!store) fail(back, "店舗を選んでください。");
    if (!canEditMaterialSheet(user, storeId)) fail(back, "材料移動のその他の入力は、その店舗の店長・本部スタッフ・管理者が行います。");
    added.length = 0;
    names.forEach((name, i) => {
      if (!name && !qtys[i] && !amounts[i]) return;
      if (!name) fail(back, `${i + 1} 行目の品目を入力してください。`);
      const date = dates[i] || `${month}-01`;
      if (!isDateKey(date) || !date.startsWith(month)) fail(back, `${i + 1} 行目の日付は ${fmtMonth(month)} の日付にしてください。`);
      const [qty, unitPrice, given] = [num(qtys[i] ?? ""), num(prices[i] ?? ""), num(amounts[i] ?? "")];
      if (qty === null || unitPrice === null || given === null) fail(back, `「${name}」の数量・単価・合計は数字で入力してください。`);
      const amount = qty !== undefined && unitPrice !== undefined ? materialAmount(qty, unitPrice) : given;
      if (amount === undefined) fail(back, `「${name}」の数量と単価 (または合計) を入力してください。`);
      if (Math.abs(amount) > 99_999_999) fail(back, `「${name}」の金額が大きすぎます。`);
      added.push({ id: newId("mso"), storeId, date, name: name.slice(0, 60), ...(qty !== undefined ? { qty } : {}), ...(unitPrice !== undefined ? { unitPrice } : {}), amount, ...(notes[i] ? { note: notes[i].slice(0, 100) } : {}), by: user.id, at: nowIso() });
    });
    if (!added.length) fail(back, "品目を入力してください。");
    const rows = [...materialOtherRows(db.settings, month), ...added];
    if (rows.length > MAX_ROWS) fail(back, `1 か月に入力できるのは ${MAX_ROWS} 行までです。`);
    saveMonth(db, month, { rows, tatami: materialTatamiManual(db.settings, month) }, user.id);
    addAudit(db, { userId: user.id, action: "create", entity: "accounting", entityId: `${MATERIAL_SHEET_PREFIX}${month}`, entityLabel: `材料移動 ${month}`, summary: `材料移動 (${month}) のその他に入力 (${store.name}): ${added.map((x) => `${x.name} ${yen(x.amount)}`).join("・").slice(0, 300)}`, storeId });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, `${added.length} 行を入力しました。`));
}

export async function removeMaterialOther(formData: FormData) {
  const user = await requireActionUser();
  const { month, back } = parts(formData);
  const id = str(formData, "id");
  await mutate((db) => {
    const rows = materialOtherRows(db.settings, month);
    const row = rows.find((x) => x.id === id);
    if (!row) fail(back, "その行は見つかりません (すでに消されています)。");
    if (!canEditMaterialSheet(user, row.storeId)) fail(back, "材料移動のその他の入力は、その店舗の店長・本部スタッフ・管理者が行います。");
    saveMonth(db, month, { rows: rows.filter((x) => x.id !== id), tatami: materialTatamiManual(db.settings, month) }, user.id);
    addAudit(db, { userId: user.id, action: "delete", entity: "accounting", entityId: `${MATERIAL_SHEET_PREFIX}${month}`, entityLabel: `材料移動 ${month}`, summary: `材料移動 (${month}) のその他の行を削除: ${row.date} ${row.name} ${row.qty !== undefined ? `× ${row.qty} ` : ""}${yen(row.amount)}`, storeId: row.storeId });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, "行を削除しました。"));
}

/** 畳原価を手で入れる (空欄で自動の額に戻す) */
export async function saveMaterialTatami(formData: FormData) {
  const user = await requireActionUser();
  const { month, back, storeId } = parts(formData);
  const v = num(str(formData, "tatami"));
  if (v === null || (v !== undefined && (v < 0 || v > 99_999_999))) fail(back, "畳原価は 0 以上の数字で入力してください。");
  await mutate((db) => {
    const store = db.stores.find((s) => s.id === storeId);
    if (!store) fail(back, "店舗を選んでください。");
    if (!canEditMaterialSheet(user, storeId)) fail(back, "畳原価の入力は、その店舗の店長・本部スタッフ・管理者が行います。");
    const tatami = { ...materialTatamiManual(db.settings, month) };
    const before = tatami[storeId];
    if (before === (v === undefined ? undefined : Math.round(v))) fail(back, "変更はありませんでした。");
    if (v === undefined) delete tatami[storeId];
    else tatami[storeId] = Math.round(v);
    saveMonth(db, month, { rows: materialOtherRows(db.settings, month), tatami }, user.id);
    const changes: AuditChange[] = [{ field: "materialTatami", before: before ?? "(自動)", after: tatami[storeId] ?? "(自動)" }];
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: `${MATERIAL_SHEET_PREFIX}${month}`, entityLabel: `材料移動 ${month}`, summary: `材料移動 (${month}) の畳原価 (${store.name}) を${v === undefined ? "自動の額に戻した" : `${yen(Math.round(v))} に変更`}`, storeId, changes });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, v === undefined ? "畳原価を自動の額に戻しました。" : "畳原価を保存しました。"));
}

/** 品目と単価の一覧 (貼り付け。全体を置き換える) */
export async function saveMaterialItems(formData: FormData) {
  const user = await requireActionUser();
  const { back } = parts(formData);
  if (!canManageFinance(user)) fail(back, "品目と単価の一覧の変更は本部スタッフ・管理者が行います。");
  const { items, bad } = parseMaterialItems(String(formData.get("items") ?? "").slice(0, 20_000));
  if (bad.length) fail(back, `読み取れない行があります: ${bad.slice(0, 3).join(" / ")}`);
  if (items.length > 100) fail(back, "品目は 100 行までです。");
  let count = 0;
  await mutate((db) => {
    const before = materialItems(db.settings);
    if (JSON.stringify(before) === JSON.stringify(items)) fail(back, "変更はありませんでした。");
    const now = nowIso();
    const row = db.settings.find((s) => s.id === MATERIAL_ITEMS_ID);
    if (row) Object.assign(row, { value: { items }, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: MATERIAL_ITEMS_ID, value: { items }, updatedBy: user.id, updatedAt: now });
    count = items.length;
    const text = (l: typeof items) => l.map((x) => `${x.name} ${x.price}`.trim()).join("・").slice(0, 1500) || "(なし)";
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: MATERIAL_ITEMS_ID, entityLabel: "材料移動の品目と単価", summary: `材料移動の品目と単価の一覧を変更 (${before.length} → ${items.length} 品目)`, changes: [{ field: "materialItems", before: text(before), after: text(items) }] });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, `品目と単価の一覧を保存しました (${count} 品目)。`));
}
