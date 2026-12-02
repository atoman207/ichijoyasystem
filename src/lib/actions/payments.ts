"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getDb, mutate } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { canConfirmCashDeposit, canCorrectPayment, canSettlePayments } from "@/lib/auth/permissions";
import { depositCash, postExpectedCash, settlePayments, voidPayment } from "@/lib/payments";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 入金の取消し・現場で受け取った現金の店舗での確認・決済会社からの入金のまとめての消込
 * (お客様のご要望 2026-11-29「■1 支払方法・入金管理・領収書発行」「■3 入金登録の訂正」。計算は src/lib/payments.ts)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

/** 入金の取消し (訂正は取り消してから正しい内容で登録し直す)。理由は必須 */
export async function cancelPayment(paymentId: string, formData: FormData) {
  const user = await requireActionUser();
  const db0 = getDb();
  const p0 = db0.payments.find((x) => x.id === paymentId);
  const inv0 = p0 ? db0.invoices.find((i) => i.id === p0.invoiceId) : undefined;
  const back = safeReturn(str(formData, "returnTo"), inv0 ? `/invoices/${inv0.id}` : "/invoices");
  if (!p0 || !inv0) fail(back, "入金の記録が見つかりません (すでに取り消された可能性があります)。");
  if (!canCorrectPayment(user, inv0.storeId)) fail(back, "入金の取消し・訂正は、管理者・本部とその店舗の店長が行えます。店長・本部に依頼してください。");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入力してください (例: 金額の誤り・支払方法の誤り・二重登録)。");
  const today = toDateKey(new Date());
  let cashNote = "";
  await mutate((db) => {
    const before = db.cashEntries.length;
    const r = voidPayment(db, user.id, paymentId, reason, today);
    if (r.error) fail(back, r.error);
    if (db.cashEntries.length > before) cashNote = " 現金出納帳には打ち消しの行 (出金「入金の取消し」) を入れました。";
  });
  revalidatePath(`/invoices/${inv0.id}`);
  revalidatePath("/invoices");
  revalidatePath("/cashbook");
  revalidatePath("/finance");
  redirect(withMsg(back, `入金 ${yen(p0.amount)} (${p0.date}) を取り消しました。${cashNote}正しい内容は「入金を登録」で登録し直してください。`));
}

/** 現場で受け取った現金を店舗で確認する (選んだ入金をまとめて。現金出納帳に記帳) */
export async function confirmCashDeposits(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  const ids = [...new Set(formData.getAll("paymentId").map(String))].filter(Boolean);
  if (!ids.length) fail(back, "確認する現金を選んでください。");
  const date = str(formData, "date") || toDateKey(new Date());
  if (!isDate(date)) fail(back, "確認した日を正しく入力してください。");
  let done = { count: 0, amount: 0 };
  await mutate((db) => {
    for (const id of ids) {
      const p = db.payments.find((x) => x.id === id);
      const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
      if (inv && !canConfirmCashDeposit(user, inv.storeId)) fail(back, "ほかの店舗の現金は確認できません (その店舗の社員・本部・管理者が確認します)。");
    }
    const r = depositCash(db, user.id, ids, date);
    if (r.error) fail(back, r.error);
    done = r;
  });
  revalidatePath("/cashbook");
  revalidatePath("/finance");
  redirect(withMsg(back, `現場で受け取った現金 ${done.count} 件 ${yen(done.amount)} を店舗で確認し、現金出納帳に記帳しました (${date})。`));
}

/**
 * 現金の入金予定を現金出納帳に記帳して入金を確定する (現金出納帳の画面の「現金の入金予定」。お客様のご要望 2026-12-02「■2」)。
 * フォーム: invoiceId (選んだ請求書。複数)・amount:<請求書 ID> (受け取った額)・date (記帳の日 = 店舗で現金を受け取った日)
 */
export async function postCashReceipts(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  const ids = [...new Set(formData.getAll("invoiceId").map(String))].filter(Boolean);
  if (!ids.length) fail(back, "記帳する現金 (受け取った請求書) を選んでください。");
  const date = str(formData, "date") || toDateKey(new Date());
  if (!isDate(date)) fail(back, "記帳の日を正しく入力してください。");
  if (date > toDateKey(new Date())) fail(back, "記帳の日に先の日付は入れられません (現金を受け取ってから記帳します)。");
  const items = ids.map((invoiceId) => ({ invoiceId, amount: Math.round(Number(str(formData, `amount:${invoiceId}`).normalize("NFKC").replace(/[,，円¥\s]/g, ""))) }));
  let done = { count: 0, amount: 0, paid: 0 };
  await mutate((db) => {
    for (const it of items) {
      const inv = db.invoices.find((i) => i.id === it.invoiceId);
      if (inv && !canConfirmCashDeposit(user, inv.storeId)) fail(back, "ほかの店舗の現金は記帳できません (その店舗の社員・本部・管理者が記帳します)。");
    }
    const r = postExpectedCash(db, user.id, items, date);
    if (r.error) fail(back, r.error);
    done = r;
  });
  revalidatePath("/cashbook");
  revalidatePath("/invoices");
  revalidatePath("/finance");
  revalidatePath("/");
  redirect(withMsg(back, `現金 ${done.count} 件 ${yen(done.amount)} を現金出納帳に記帳し、入金を確定しました (${date})。売掛金を消し込みました${done.paid < done.count ? ` (一部入金 ${done.count - done.paid} 件は残りが入金予定のままです)` : ""}。`));
}

/** 決済会社からの入金・商品券の換金をまとめて消し込む */
export async function settlePaymentsBulk(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/finance?tab=settle");
  const ids = [...new Set(formData.getAll("paymentId").map(String))].filter(Boolean);
  if (!ids.length) fail(back, "消し込む入金を選んでください。");
  const settledOn = str(formData, "settledOn") || toDateKey(new Date());
  if (!isDate(settledOn)) fail(back, "入金の日を正しく入力してください。");
  const depRaw = str(formData, "deposit").normalize("NFKC").replace(/[,，円¥\s]/g, "");
  const deposit = depRaw ? Math.round(Number(depRaw)) : undefined;
  if (deposit !== undefined && !(deposit >= 0)) fail(back, "通帳に入った金額を正しく入力してください (空欄でも消し込めます)。");
  let note = "";
  await mutate((db) => {
    for (const id of ids) {
      const p = db.payments.find((x) => x.id === id);
      const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
      if (inv && !canSettlePayments(user, inv.storeId)) fail(back, "この入金を消し込む権限がありません (本部・管理者と、その店舗の店長が消し込めます)。");
    }
    const r = settlePayments(db, user.id, ids, settledOn, deposit);
    if (r.error) fail(back, r.error);
    note = r.note;
  });
  revalidatePath("/finance");
  revalidatePath("/invoices");
  redirect(withMsg(back, `${note}。案件の入金の状況を「入金完了」にしました。`));
}
