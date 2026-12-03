"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { canManageFinance, canPay, canRegisterPurchase } from "@/lib/auth/permissions";
import { PURCHASE_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { toDateKey, yen } from "@/lib/format";
import { ARRIVAL_PREFIX, arrivalMarks, type ArrivalMark } from "@/lib/payables/arrival";
import { RECURRING_ID, recurringOf, type RecurringBook, type RecurringPayment } from "@/lib/payables/recurring";
import { PAY_ADJUST_PREFIX, payMonthSettings, type PayAdjust, type PayMonthSettings } from "@/lib/payables/schedule";
import { choice, fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 支払の管理 (経理の第 1 段階 2026-12-03): 請求書の到着チェックの印・定期の支払・支払予定表の相殺と手数料。
 * どれも settings の行 (表は増やさない)。登録・変更は本部スタッフ・管理者 (到着チェックの印は仕入を登録できる人)
 */

const isMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

function saveSetting(db: Database, id: string, value: unknown, userId: string) {
  const now = nowIso();
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: value as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

/** 請求書の到着チェック: 取引なし / 確認済み / 印を外す */
export async function markArrival(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/payables?tab=arrival&month=${month}`);
  if (!canRegisterPurchase(user)) fail(back, "請求書の到着チェックは店長・本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const supplierId = str(formData, "supplierId");
  const status = str(formData, "status");
  await mutate((db) => {
    const s = db.suppliers.find((x) => x.id === supplierId);
    if (!s) fail(back, "仕入先が見つかりません。");
    const marks: Record<string, ArrivalMark> = { ...arrivalMarks(db.settings, month) };
    const before = marks[supplierId]?.status;
    if (status === "none" || status === "confirmed") marks[supplierId] = { status, note: str(formData, "note").slice(0, 200) || undefined, by: user.id, at: nowIso() };
    else delete marks[supplierId];
    saveSetting(db, `${ARRIVAL_PREFIX}${month}`, { marks }, user.id);
    const label = (x?: string) => (x === "none" ? "取引なし" : x === "confirmed" ? "確認済み" : "(印なし)");
    addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `請求書の到着チェック (${month}): ${label(before)} → ${label(marks[supplierId]?.status)}${marks[supplierId]?.note ? ` / ${marks[supplierId].note}` : ""}`, storeId: "hq" });
  });
  revalidatePath("/payables");
  redirect(withMsg(back, "請求書の到着チェックを更新しました。"));
}

/** 定期の支払の登録・変更 */
export async function saveRecurring(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=recurring");
  if (!canManageFinance(user)) fail(back, "定期の支払の登録・変更は本部スタッフ・管理者が行います。");
  const id = str(formData, "id");
  const name = str(formData, "name").slice(0, 80);
  if (!name) fail(back, "支払の名前を入力してください (例: 複合機リース)。");
  const day = Math.round(numField(formData, "day"));
  if (day < 1 || day > 31) fail(back, "引落・支払の日は 1〜31 (31 = 末日) で入力してください。");
  const every = [1, 2, 3, 6, 12].includes(Number(str(formData, "every"))) ? Number(str(formData, "every")) : 1;
  const from = str(formData, "from");
  if (!isMonth(from)) fail(back, "始まりの月を入力してください。");
  const to = str(formData, "to");
  if (to && (!isMonth(to) || to < from)) fail(back, "終わりの月は、始まりの月より後にしてください。");
  const amount = Math.round(numField(formData, "amount"));
  if (amount < 0) fail(back, "金額は 0 円以上で入力してください (毎回変わるものは 0)。");
  const account = str(formData, "account").slice(0, 40);
  await mutate((db) => {
    const storeId = str(formData, "storeId") as StoreId;
    if (!db.stores.some((s) => s.id === storeId)) fail(back, "店舗を選んでください。");
    const supplierId = str(formData, "supplierId") || undefined;
    if (supplierId && !db.suppliers.some((s) => s.id === supplierId)) fail(back, "仕入先が見つかりません。");
    const book = recurringOf(db.settings);
    const prev = id ? book.items.find((x) => x.id === id) : undefined;
    if (id && !prev) fail(back, "定期の支払が見つかりません。");
    const item: RecurringPayment = { id: prev?.id ?? newId("rec"), name, supplierId, storeId, account: account || (PURCHASE_ACCOUNTS[0] as string), amount, method: choice(formData, "method", PURCHASE_PAY_METHOD_LABEL, "debit") as PurchasePayMethod, day, every, from, to: to || undefined, note: str(formData, "note").slice(0, 200) || undefined, active: prev ? formData.getAll("active").map(String).includes("on") : true };
    const next: RecurringBook = { ...book, items: prev ? book.items.map((x) => (x.id === prev.id ? item : x)) : [...book.items, item] };
    saveSetting(db, RECURRING_ID, next, user.id);
    addAudit(db, { userId: user.id, action: prev ? "update" : "create", entity: "settings", entityId: RECURRING_ID, entityLabel: item.name, summary: `定期の支払を${prev ? "変更" : "登録"} (${item.name} / ${PURCHASE_PAY_METHOD_LABEL[item.method]} / ${item.day >= 31 ? "末日" : `${item.day}日`} / ${item.amount ? yen(item.amount) : "金額は毎回"}${item.active ? "" : " / 停止"})` });
  });
  revalidatePath("/payables");
  redirect(withMsg(back, id ? "定期の支払を変更しました。" : "定期の支払を登録しました。これからの引落の予定に並びます。"));
}

/** 定期の支払の記録: 支払済み (日付・金額) / その月は取引なし / 記録を取り消す */
export async function markRecurring(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=recurring");
  if (!canPay(user)) fail(back, "支払の記録は本部スタッフ・管理者が行います。");
  const key = str(formData, "key");
  const status = str(formData, "status");
  const [id, month] = key.split(":");
  if (!id || !isMonth(month ?? "")) fail(back, "支払の予定が見つかりません。");
  const date = str(formData, "date");
  const amount = Math.round(numField(formData, "amount"));
  if (status === "paid") {
    if (!isDate(date)) fail(back, "引き落とされた日を入力してください。");
    if (date > toDateKey(new Date())) fail(back, "支払済みにする日は今日までの日付にしてください。");
    if (amount <= 0) fail(back, "引き落とされた金額を入力してください。");
  }
  await mutate((db) => {
    const book = recurringOf(db.settings);
    const item = book.items.find((x) => x.id === id);
    if (!item) fail(back, "定期の支払が見つかりません。");
    const done = { ...book.done };
    if (status === "paid") done[key] = { status: "paid", date, amount, note: str(formData, "note").slice(0, 100) || undefined, by: user.id, at: nowIso() };
    else if (status === "skip") done[key] = { status: "skip", note: str(formData, "note").slice(0, 100) || undefined, by: user.id, at: nowIso() };
    else delete done[key];
    saveSetting(db, RECURRING_ID, { ...book, done }, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: RECURRING_ID, entityLabel: item.name, summary: `定期の支払 (${item.name} ${month}): ${status === "paid" ? `支払済み ${date} ${yen(amount)}` : status === "skip" ? "この月は取引なし" : "記録を取り消し"}` });
  });
  revalidatePath("/payables");
  redirect(withMsg(back, status === "paid" ? "支払済みにしました。" : status === "skip" ? "この月は取引なしにしました。" : "記録を取り消しました。"));
}

/** 支払予定表の相殺・調整 (追加・削除) */
export async function savePayAdjust(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/payables?tab=schedule&month=${month}`);
  if (!canPay(user)) fail(back, "相殺・調整の登録は本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const remove = str(formData, "remove");
  let msg = "";
  await mutate((db) => {
    const cur = payMonthSettings(db.settings, month);
    let next: PayMonthSettings;
    if (remove) {
      const a = cur.adjusts.find((x) => x.id === remove);
      if (!a) fail(back, "相殺・調整が見つかりません。");
      next = { ...cur, adjusts: cur.adjusts.filter((x) => x.id !== remove) };
      msg = "相殺・調整を取り消しました。";
      addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: a.supplierId, entityLabel: db.suppliers.find((s) => s.id === a.supplierId)?.name ?? "", summary: `支払予定表 (${month}) の${a.kind === "offset" ? "相殺" : "調整 (加算)"} ${yen(a.amount)} を取り消し (${a.memo})`, storeId: "hq" });
    } else {
      const supplierId = str(formData, "supplierId");
      const s = db.suppliers.find((x) => x.id === supplierId);
      if (!s) fail(back, "仕入先を選んでください。");
      const amount = Math.round(numField(formData, "amount"));
      if (amount <= 0) fail(back, "金額を入力してください。");
      const memo = str(formData, "memo").slice(0, 200);
      if (!memo) fail(back, "理由 (メモ) を入力してください (例: 売掛金と相殺・値引き・前回の過払いの調整)。");
      const a: PayAdjust = { id: newId("adj"), supplierId, method: choice(formData, "method", PURCHASE_PAY_METHOD_LABEL, s.payMethod ?? "bulk_transfer") as PurchasePayMethod, kind: str(formData, "kind") === "add" ? "add" : "offset", amount, memo, by: user.id, at: nowIso() };
      next = { ...cur, adjusts: [...cur.adjusts, a] };
      msg = "相殺・調整を登録しました。";
      addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `支払予定表 (${month}) に${a.kind === "offset" ? "相殺" : "調整 (加算)"} ${yen(amount)} を登録 (${memo})`, storeId: "hq" });
    }
    saveSetting(db, `${PAY_ADJUST_PREFIX}${month}`, next, user.id);
  });
  revalidatePath("/payables");
  redirect(withMsg(back, msg));
}

/** 支払予定表の振込手数料の手直し (その月・仕入先だけ。空欄で仕入先の設定に戻す) */
export async function savePayFee(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/payables?tab=schedule&month=${month}`);
  if (!canPay(user)) fail(back, "手数料の手直しは本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const supplierId = str(formData, "supplierId");
  const raw = str(formData, "fee");
  const fee = raw === "" ? undefined : Math.round(numField(formData, "fee"));
  if (fee !== undefined && (fee < 0 || fee > 10000)) fail(back, "手数料は 0〜10,000 円で入力してください。");
  await mutate((db) => {
    const s = db.suppliers.find((x) => x.id === supplierId);
    if (!s) fail(back, "仕入先が見つかりません。");
    const cur = payMonthSettings(db.settings, month);
    const fees = { ...cur.fees };
    if (fee === undefined) delete fees[supplierId];
    else fees[supplierId] = fee;
    saveSetting(db, `${PAY_ADJUST_PREFIX}${month}`, { ...cur, fees }, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `支払予定表 (${month}) の振込手数料を${fee === undefined ? "仕入先の設定に戻した" : `${yen(fee)} に変更`}`, storeId: "hq" });
  });
  revalidatePath("/payables");
  redirect(withMsg(back, "振込手数料を変更しました。"));
}
