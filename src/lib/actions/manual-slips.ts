"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canManageFinance } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import { MANUAL_SLIP_PREFIX, manualSlipError, manualSlipsOf, type ManualSlip } from "@/lib/manual-slips";
import { fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/** 手で登録する振替伝票 (以前のシステムで入金処理した商品券の使用。src/lib/manual-slips.ts) */

function saveList(db: Parameters<Parameters<typeof mutate>[0]>[0], month: string, list: ManualSlip[], userId: string) {
  const id = `${MANUAL_SLIP_PREFIX}${month}`;
  const now = nowIso();
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value: { list }, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: { list } as unknown as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

export async function addManualSlip(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/accounting?tab=slips");
  if (!canManageFinance(user)) fail(back, "振替伝票の登録は本部スタッフ・管理者が行います。");
  const voucher = str(formData, "voucher") === "external" ? "external" : "own";
  const soldRaw = str(formData, "sold").normalize("NFKC").replace(/[,，円¥\s]/g, "");
  const x = {
    date: str(formData, "date"),
    storeId: str(formData, "storeId") as StoreId,
    voucher,
    face: Math.round(numField(formData, "face")),
    ...(voucher === "own" && soldRaw ? { sold: Number(soldRaw) } : {}),
    customer: str(formData, "customer").slice(0, 60),
  } as const;
  let msg = "";
  await mutate((db) => {
    const err = manualSlipError(x, db.stores, toDateKey(new Date()));
    if (err) fail(back, err);
    const month = x.date.slice(0, 7);
    const premiumWait = voucher === "own" && str(formData, "premiumWait") === "1";
    const slip: ManualSlip = { id: newId("msl"), ...x, ...(premiumWait ? { premiumWait } : {}), memo: str(formData, "memo").slice(0, 60) || undefined, by: user.id, at: nowIso() };
    saveList(db, month, [...manualSlipsOf(db.settings, month), slip], user.id);
    msg = `振替伝票 (商品券の使用 ${x.customer} 様 ${yen(x.face)}) を登録しました。`;
    addAudit(db, { userId: user.id, action: "create", entity: "accounting", entityId: `${MANUAL_SLIP_PREFIX}${month}`, entityLabel: "振替伝票 (手で登録)", storeId: x.storeId, summary: msg, changes: [{ field: "manualSlip", before: "", after: `${x.date} ${x.customer} ${x.face}${slip.sold !== undefined ? ` (販売 ${slip.sold})` : ""}` }] });
  });
  revalidatePath("/accounting");
  redirect(withMsg(back, msg));
}

export async function deleteManualSlip(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/accounting?tab=slips");
  if (!canManageFinance(user)) fail(back, "振替伝票の削除は本部スタッフ・管理者が行います。");
  const month = str(formData, "month");
  const id = str(formData, "id");
  if (!/^\d{4}-\d{2}$/.test(month)) fail(back, "月が正しくありません。");
  let msg = "";
  await mutate((db) => {
    const list = manualSlipsOf(db.settings, month);
    const x = list.find((s) => s.id === id);
    if (!x) fail(back, "振替伝票が見つかりません。");
    saveList(db, month, list.filter((s) => s.id !== id), user.id);
    msg = `振替伝票 (商品券の使用 ${x.customer} 様 ${yen(x.face)}) を削除しました。`;
    addAudit(db, { userId: user.id, action: "delete", entity: "accounting", entityId: `${MANUAL_SLIP_PREFIX}${month}`, entityLabel: "振替伝票 (手で登録)", storeId: x.storeId, summary: msg, changes: [{ field: "manualSlip", before: `${x.date} ${x.customer} ${x.face}`, after: "" }] });
  });
  revalidatePath("/accounting");
  redirect(withMsg(back, msg));
}
