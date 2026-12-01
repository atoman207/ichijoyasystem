"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { mutate, nowIso } from "@/lib/db/store";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { postingFromForm, postingLabel, postingNeeded } from "@/lib/sales-ready";
import { applyPosting } from "@/lib/order-staff-save";
import { assertCaseStore, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * ポスティングの枚数だけを保存する (お客様のご要望 2026-12-01「■2 ポスティング枚数の入力動線」)。
 * 実際に配った現場の担当者が、予定表の小さな画面 (この案件で) と案件の画面から入れる。保存先は受注の posting
 * (売上確定・請求書発行の画面の ④ ポスティング・受注の画面にそのまま出る = 二重に入れない)。
 * 売上登録の前に必要なこと (src/lib/sales-ready.ts) は変えない: 事前に入れていなければ売上登録のときに入れる。
 * 権限は案件の記録を変えられる人 (canEditCaseStore = 有効な社員)。入金完了などで管理者だけが変えられる案件・キャンセルの受注・法人の案件は断る
 */
export async function saveOrderPosting(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/orders/${orderId}#work-staff`);
  let label = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail(ret, "受注が見つかりません。");
    assertCaseStore(user, o.storeId, ret);
    if (o.status === "cancelled") fail(ret, "キャンセルした受注のポスティングは入力できません。");
    if (o.deleted) fail(ret, "削除した案件のポスティングは入力できません。");
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(ret, completedLockMessage(lock.reason));
    if (!postingNeeded(db, o)) fail(ret, "法人のお客様の案件はポスティングを入力しません。");
    const active = new Set(db.users.filter((u) => u.active).map((u) => u.id));
    const pr = postingFromForm(formData, active, user.id, nowIso());
    if (pr.error) fail(ret, pr.error);
    if (!pr.posting) fail(ret, "ポスティングの枚数を入力するか「配れてない」を選んでください。");
    const strip = (p?: typeof o.posting) => (p ? JSON.stringify({ ...p, updatedAt: "", updatedBy: "" }) : "");
    if (strip(o.posting) === strip(pr.posting)) fail(ret, "変更はありませんでした。");
    applyPosting(db, user, o, pr.posting, `(${str(formData, "via") === "schedule" ? "予定表" : "案件の画面"}から)`);
    label = postingLabel(o.posting, (id) => db.users.find((u) => u.id === id)?.name ?? "-");
  });
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/cases");
  revalidatePath("/schedule");
  revalidatePath("/work-reports");
  redirect(withMsg(ret, `ポスティングを保存しました: ${label}。売上確定・請求書発行の画面にこの内容が入ります。`));
}
