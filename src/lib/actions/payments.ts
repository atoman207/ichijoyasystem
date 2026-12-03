"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getDb, mutate } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { canConfirmCashDeposit, canCorrectPayment, canSettlePayments } from "@/lib/auth/permissions";
import { depositCash, postExpectedCash, settlePayments, unsettleBatch, voidPayment, type PostPart } from "@/lib/payments";
import { settlementsOf } from "@/lib/settlements";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import type { PaymentMethod, PaymentVoucher } from "@/lib/db/types";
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
  redirect(withMsg(back, `入金 ${yen(p0.amount)} (${p0.date}) を取り消しました。売掛金の消込も戻しました。${cashNote}${back.startsWith("/cashbook") ? "正しい内容は「現金の入金予定」から記帳し直してください。" : "正しい内容は「入金を登録」で登録し直してください。"}`));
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
  const num = (k: string) => {
    const raw = str(formData, k).normalize("NFKC").replace(/[,，円¥\s]/g, "");
    return raw ? Math.round(Number(raw)) : 0;
  };
  // 内訳 (お客様のご要望 2026-12-02「■4」「■5」): 現金 + ほかの支払方法 2 つまで。商品券は 自社 (販売した額・その場で販売・プレミアム分は後日入金) / 自治体など
  const items = ids.map((invoiceId) => {
    const others: PostPart[] = [];
    for (const n of ["1", "2"]) {
      const method = str(formData, `om${n}:${invoiceId}`) as PaymentMethod;
      const amount = num(`oa${n}:${invoiceId}`);
      if (!amount) continue;
      if (!(method in PAYMENT_METHOD_LABEL) || method === "cash") fail(back, "ほかの支払方法を選んでください (カード・電子決済・商品券・振込・その他)。");
      const own = str(formData, `vk:${invoiceId}`) !== "external";
      const bookRaw = str(formData, `vb:${invoiceId}`);
      const voucher: PaymentVoucher | undefined =
        method === "voucher"
          ? own
            ? { kind: "own", ...(bookRaw ? { bookAmount: num(`vb:${invoiceId}`) } : {}), ...(str(formData, `vs:${invoiceId}`) === "1" ? { soldCash: true } : {}), ...(str(formData, `vp:${invoiceId}`) === "1" ? { premiumWait: true } : {}) }
            : { kind: "external", ...(str(formData, `vi:${invoiceId}`) ? { issuer: str(formData, `vi:${invoiceId}`) } : {}) }
          : undefined;
      others.push({ method, amount, voucher });
    }
    return { invoiceId, amount: num(`amount:${invoiceId}`), others };
  });
  if (items.some((it) => !Number.isFinite(it.amount) || it.others.some((o) => !Number.isFinite(o.amount)))) fail(back, "金額は数字で入れてください。");
  let done = { count: 0, amount: 0, other: 0, paid: 0, sale: 0 };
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
  // その場で販売した商品券の代金も現金出納帳に記帳している (知らせの金額と帳簿が合うように)
  const booked = [done.amount > 0 ? `現金 ${yen(done.amount)}` : "", done.sale > 0 ? `商品券の代金 ${yen(done.sale)}` : ""].filter(Boolean).join(" と ");
  const cashPart = booked ? `${booked}${done.amount > 0 && done.sale > 0 ? ` (合計 ${yen(done.amount + done.sale)})` : ""} を現金出納帳に記帳し、入金を確定しました (${date})。` : "";
  const otherPart = done.other > 0 ? `${done.sale > 0 && done.other > 0 ? "商品券などの" : "現金以外の"} ${yen(done.other)} も支払いとして登録しました (カード・電子決済・商品券の換金やプレミアム分は、銀行に入るまで入金待ち = 未収入金)。` : "";
  redirect(withMsg(back, `${done.count} 件: ${cashPart}${otherPart}売掛金を消し込みました${done.paid < done.count ? ` (一部入金 ${done.count - done.paid} 件は残りが未入金のままです)` : ""}。`));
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
    const r = settlePayments(db, user.id, ids, settledOn, deposit, str(formData, "memo"));
    if (r.error) fail(back, r.error);
    note = r.note;
  });
  revalidatePath("/finance");
  revalidatePath("/invoices");
  redirect(withMsg(back, `${note}。案件の入金の状況を「入金完了」にしました。`));
}

/** まとめて消し込んだ入金の取消し (日付・金額・選んだ入金の間違い)。入金待ちに戻る。理由は必須 */
export async function cancelSettlement(batchId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/finance?tab=settlement");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入力してください (例: 通帳の金額の入力の誤り・選んだ入金の誤り)。");
  let count = 0;
  await mutate((db) => {
    const b = settlementsOf(db.settings).find((x) => x.id === batchId);
    if (!b) fail(back, "消込の記録が見つかりません (すでに取り消された可能性があります)。");
    if (!b.storeIds.every((id) => canSettlePayments(user, id)) || !canSettlePayments(user)) fail(back, "この消込を取り消す権限がありません (本部・管理者と、その店舗の店長)。");
    const r = unsettleBatch(db, user.id, batchId, reason);
    if (r.error) fail(back, r.error);
    count = r.count;
  });
  revalidatePath("/finance");
  revalidatePath("/invoices");
  redirect(withMsg(back, `消込を取り消しました。${count} 件の入金を「入金待ち」に戻しました。正しい内容で消し込み直してください。`));
}
