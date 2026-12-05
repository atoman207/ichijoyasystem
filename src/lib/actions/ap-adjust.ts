"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { mutate } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { canPay } from "@/lib/auth/permissions";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { payPurchase } from "@/lib/payables/pay";
import { applyPrepaid, recordPrepaid, splitPurchase, unapplyPrepaid, undoPartialPay, voidPrepaid } from "@/lib/payables/ap-ops";
import { partialIndex } from "@/lib/payables/partial";
import { prepaidUseIndex, type PrepaidKind } from "@/lib/payables/prepaid";
import { linkedRefs } from "@/lib/bank/lines";
import { choice, fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 仕入の一部支払・前払金 (本部・管理者 = canPay)。決まりは src/lib/payables/ap-ops.ts (銀行の明細の照合と共通)
 */

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

function refresh() {
  revalidatePath("/purchases");
  revalidatePath("/suppliers");
  revalidatePath("/payables");
  revalidatePath("/finance");
  revalidatePath("/cashbook");
}

/** 一部支払: 請求書を「支払う分」と「残り」に分け、支払う分をいま支払完了にする (payNow = 1。分けるだけもできる) */
export async function payPurchasePart(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払の処理は本部・管理者が行います。");
  const part = Math.round(numField(formData, "partAmount"));
  const reason = str(formData, "reason");
  if (!reason) fail(back, "一部支払の理由を入れてください。");
  const payNow = str(formData, "payNow") === "1";
  const paidAt = str(formData, "paidAt") || toDateKey(new Date());
  if (payNow && !isDate(paidAt)) fail(back, "支払日を正しく入力してください。");
  const method = choice(formData, "payMethod", PURCHASE_PAY_METHOD_LABEL, "transfer");
  let msg = "";
  await mutate((db) => {
    const sp = splitPurchase(db, user.id, id, part, { reason, source: "form" });
    if (sp.error) fail(back, sp.error);
    if (payNow) {
      const r = payPurchase(db, user.id, id, { paidAt, method, reference: str(formData, "payReference") || `一部支払 (${reason})` });
      if (r.error) fail(back, r.error);
      msg = `${yen(part)} を支払完了にしました。残り ${yen(sp.remainder!.amount)} は ${sp.remainder!.number} (支払待ち) です。${r.cash ? "現金出納帳に出金として記帳しました。" : ""}`;
    } else msg = `請求書を分けました。この請求書は ${yen(part)}、残り ${yen(sp.remainder!.amount)} は ${sp.remainder!.number} (どちらも支払待ち) です。`;
  });
  refresh();
  redirect(withMsg(back, msg));
}

/** 一部支払の取り消し (支払完了を取り消し、残りがまだ支払待ちなら 1 枚に戻す) */
export async function undoPurchasePart(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払の処理は本部・管理者が行います。");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入れてください。");
  let msg = "";
  await mutate((db) => {
    if (!partialIndex(db.settings).splitOf.has(id)) fail(back, "この請求書は一部支払で分けていません。");
    const p = db.purchases.find((x) => x.id === id);
    if (p?.status === "paid" && linkedRefs(db.settings).has(`purchase:${id}`)) fail(back, "この支払は銀行の明細の照合で記録しました。「銀行の明細」でその行の照合を取り消してください (一部支払も一緒に元に戻ります)。");
    if (p?.status === "paid" && prepaidUseIndex(db.settings).has(id)) fail(back, "この請求書は前払金の充当で支払完了にしています。仕入先の画面の「前払金」で充当を取り消してください。");
    const u = undoPartialPay(db, user.id, id, `一部支払の取り消し: ${reason}`);
    if (u.error) fail(back, u.error);
    msg = u.merged ? `一部支払を取り消し、${u.number} を 1 枚に戻しました (支払待ち)。` : `支払完了を取り消しました。${u.note ?? ""}`;
  });
  refresh();
  redirect(withMsg(back, msg));
}

/** 前払金を記録する (仕入先の画面。現金は店舗の現金出納帳に記帳) */
export async function recordSupplierPrepaid(supplierId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/suppliers/${supplierId}#prepaid`);
  if (!canPay(user)) fail(back, "前払金の記録は本部・管理者が行います。");
  const kind: PrepaidKind = str(formData, "kind") === "over" ? "over" : "prepaid";
  let msg = "";
  await mutate((db) => {
    const r = recordPrepaid(db, user.id, {
      supplierId,
      storeId: str(formData, "storeId") as StoreId,
      date: str(formData, "date") || toDateKey(new Date()),
      amount: Math.round(numField(formData, "amount")),
      method: choice(formData, "method", PURCHASE_PAY_METHOD_LABEL, "transfer"),
      kind,
      memo: str(formData, "memo"),
      source: "form",
    });
    if (r.error) fail(back, r.error);
    msg = `前払金 ${r.pp!.number} (${yen(r.pp!.amount)}) を記録しました。${r.cash ? "現金出納帳に出金として記帳しました。" : ""}請求書が届いたら「充当する」で請求書にあてます。`;
  });
  refresh();
  redirect(withMsg(back, msg));
}

/** 前払金の記録の取り消し (充当していないものだけ) */
export async function voidSupplierPrepaid(ppId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/suppliers");
  if (!canPay(user)) fail(back, "前払金の記録は本部・管理者が行います。");
  let msg = "";
  await mutate((db) => {
    const v = voidPrepaid(db, user.id, ppId, str(formData, "reason"), "form");
    if (v.error) fail(back, v.error);
    msg = `前払金 ${v.pp!.number} の記録を取り消しました。`;
  });
  refresh();
  redirect(withMsg(back, msg));
}

/** 前払金を仕入請求書に充当する (全額・一部。仕入先の画面・仕入請求書の画面) */
export async function applySupplierPrepaid(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables");
  if (!canPay(user)) fail(back, "前払金の充当は本部・管理者が行います。");
  const ppId = str(formData, "prepaid");
  const purchaseId = str(formData, "purchase");
  const amountRaw = str(formData, "amount");
  const amount = amountRaw ? Math.round(numField(formData, "amount")) : undefined;
  const date = str(formData, "date") || toDateKey(new Date());
  if (!ppId || !purchaseId) fail(back, "前払金と請求書を選んでください。");
  let msg = "";
  await mutate((db) => {
    const r = applyPrepaid(db, user.id, ppId, purchaseId, { date, amount });
    if (r.error) fail(back, r.error);
    const p = db.purchases.find((x) => x.id === purchaseId);
    msg = `${p?.number ?? ""} に前払金 ${yen(r.use!.amount)} を充当し、支払完了にしました。${r.remainder ? `残り ${yen(r.remainder.amount)} は ${r.remainder.number} (支払待ち) です。` : ""}`;
  });
  refresh();
  redirect(withMsg(back, msg));
}

/** 充当の取り消し */
export async function unapplySupplierPrepaid(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables");
  if (!canPay(user)) fail(back, "前払金の充当は本部・管理者が行います。");
  let msg = "";
  await mutate((db) => {
    const r = unapplyPrepaid(db, user.id, str(formData, "prepaid"), str(formData, "use"), str(formData, "reason"));
    if (r.error) fail(back, r.error);
    msg = `充当を取り消し、請求書を支払待ちに戻しました。${r.merged ? "一部を充当して分けた請求書も 1 枚に戻しました。" : r.note ? r.note : ""}`;
  });
  refresh();
  redirect(withMsg(back, msg));
}
