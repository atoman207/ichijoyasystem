"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { mutate, nowIso } from "@/lib/db/store";
import { canPay } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { markPaidByEarlierBatch, pickPayThisMonth, prepareMonthEnd, type PrepareResult } from "@/lib/payables/month-end-prepare";
import { fail, requireActionUser, str, withMsg } from "./guards";

/** 今月末の支払一覧 (src/lib/payables/month-end.ts) の操作。本部スタッフ・管理者 */

const monthOf = (v: string) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : toDateKey(new Date()).slice(0, 7));

/** 一覧に入っている請求書を、支払える状態 (仕入請求書の登録・支払の承認・支払予定日) にする */
export async function prepareMonthEndPayments(formData: FormData) {
  const user = await requireActionUser();
  const month = monthOf(str(formData, "month"));
  const back = `/payables?tab=monthend&month=${month}`;
  if (!canPay(user)) fail(back, "支払の準備は本部スタッフ・管理者が行います。");
  if (str(formData, "confirm") !== "1") fail(back, "「内容を確かめました」にチェックを入れてから押してください。");
  let r: PrepareResult | undefined;
  await mutate((db) => {
    r = prepareMonthEnd(db, user, month, toDateKey(new Date()), nowIso());
  });
  const res = r!;
  if (res.requestedIds.length) await notifyNewApprovals(res.requestedIds, user.id);
  const parts = [
    res.registered.length ? `受信箱の請求書 ${res.registered.length} 通を仕入請求書に登録${res.registered.some((x) => x.pending) ? ` (うち ${res.registered.filter((x) => x.pending).length} 通は店舗・科目の振り分けがまだです。あとで直せます)` : ""}` : "",
    res.carries.length ? `前月までの繰越の未払い分 ${res.carries.length} 件を登録` : "",
    res.fixed.length ? `毎月定額の支払 ${res.fixed.length} 件を登録` : "",
    res.approved.length ? `${res.approved.length} 件の支払を承認済みに` : "",
    res.requested.length ? `${res.requested.length} 件の支払依頼を管理者へ申請 (承認を待っています)` : "",
    res.dueFixed.length ? `支払予定日を直した請求書 ${res.dueFixed.length} 件` : "",
  ].filter(Boolean);
  const skipped = res.skipped.length ? ` 登録できなかった請求書: ${res.skipped.map((x) => `${x.label} (${x.reason})`).join("・")}` : "";
  revalidatePath("/payables");
  revalidatePath("/purchases");
  redirect(withMsg(back, parts.length ? `${parts.join("・")}しました。「総合振込」のタブでファイルを作れます。${skipped}` : `準備することはありませんでした。${skipped}`));
}

/** 支払日が来月以降の請求書を「今月末に支払う」にする (on = 1)・取り消す */
export async function setPayThisMonth(formData: FormData) {
  const user = await requireActionUser();
  const month = monthOf(str(formData, "month"));
  const back = `/payables?tab=monthend&month=${month}`;
  if (!canPay(user)) fail(back, "支払日の変更は本部スタッフ・管理者が行います。");
  let text = "";
  await mutate((db) => {
    const r = pickPayThisMonth(db, user.id, str(formData, "key"), month, str(formData, "on") === "1", toDateKey(new Date()), nowIso());
    if (r.error) fail(back, r.error);
    text = r.text!;
  });
  revalidatePath("/payables");
  revalidatePath("/payables/inbox");
  redirect(withMsg(back, text));
}

/** 締め日のあとの総合振込 (12/1 など) で払った分を、その仕入請求書の支払完了にする */
export async function markPaidByEarlierTransfer(formData: FormData) {
  const user = await requireActionUser();
  const month = monthOf(str(formData, "month"));
  const back = `/payables?tab=monthend&month=${month}`;
  if (!canPay(user)) fail(back, "支払完了の記録は本部スタッフ・管理者が行います。");
  const id = str(formData, "purchaseId");
  let text = "";
  await mutate((db) => {
    const r = markPaidByEarlierBatch(db, user.id, id, toDateKey(new Date()), nowIso());
    if (r.error) fail(back, r.error);
    text = `${r.number} を総合振込 ${r.batchNo} で支払済みにしました (今月末の支払から外れます)。`;
  });
  revalidatePath("/payables");
  revalidatePath(`/purchases/${id}`);
  redirect(withMsg(back, text));
}
