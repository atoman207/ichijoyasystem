"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { toDateKey, yen } from "@/lib/format";
import { CHANNEL_LABEL, PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { canManageFinance, isManagerOrAbove } from "@/lib/auth/permissions";
import { invoiceOrderIds } from "@/lib/billing";
import { markSent, markUnsent } from "@/lib/invoice-send";
import { assertStore, choice, fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { applyPayment } from "@/lib/payments";
import { applyOrderHolds } from "@/lib/cashless/ops";
import { paymentExtrasOf } from "@/lib/payment-form";
import { DEDUCTIONS, DEDUCTION_LABEL, DEDUCTION_NOTE } from "@/lib/payment-deduction";
import type { PaymentMethod } from "@/lib/db/types";

export async function recordPayment(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/invoices/${invoiceId}`;
  const amount = Math.max(0, Math.round(numField(formData, "amount")));
  // 振込のときに差し引かれた額 (回収値引 = 振込手数料・会費 = 安全協力会費など。お客様のご指示 2026-12-07。src/lib/payment-deduction.ts)
  const ded = { collect_discount: Math.max(0, Math.round(numField(formData, "dedFee"))), dues: Math.max(0, Math.round(numField(formData, "dedDues"))) };
  const dedTotal = ded.collect_discount + ded.dues;
  if (amount <= 0 && dedTotal <= 0) fail(back, "入金額を入力してください。");
  let method = "transfer" as PaymentMethod;
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    const date = str(formData, "date") || toDateKey(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(back, "入金日を正しく入力してください。");
    method = choice(formData, "method", PAYMENT_METHOD_LABEL, "transfer");
    // 商品券 (自社・自治体など)。src/lib/payment-form.ts。現金はここで現金出納帳に記帳する = 入金の確定 (お客様のご要望 2026-12-02「■2」)
    const extra = paymentExtrasOf(formData);
    // 自社の商品券は販売した額が要る (空欄だと額面で売れたことになり、現金・プレミアム分が合わない。2026-12-03)
    if (method === "voucher" && extra.voucher.kind === "own" && extra.voucher.bookAmount === undefined) fail(back, "商品券を販売した額 (お客様から受け取った額。例: 額面 6 万円を 5 万円で販売 → 50000) を入れてください。");
    if (dedTotal > 0 && amount > 0 && method !== "transfer") fail(back, "差し引かれた額 (回収値引・会費) は、振込の入金と一緒に登録してください (差し引かれた額だけのときは、入金額を 0 にしてください)。");
    const remaining = inv.total - inv.paidAmount;
    if (amount + dedTotal > remaining) fail(back, `入金額と差し引かれた額の合計 (${yen(amount + dedTotal)}) が残高 (${yen(remaining)}) を超えています。`);
    const memo = str(formData, "memo") || undefined;
    if (amount > 0) {
      const err = applyPayment(db, user.id, inv, { date, amount, method, memo, voucher: method === "voucher" ? extra.voucher : undefined });
      if (err) fail(back, err);
    }
    for (const kind of DEDUCTIONS) {
      if (!ded[kind]) continue;
      const err = applyPayment(db, user.id, inv, { date, amount: ded[kind], method: "other", deduction: kind, memo: `${DEDUCTION_LABEL[kind]} (${DEDUCTION_NOTE[kind]})${memo ? ` ${memo}` : ""}`.slice(0, 200) });
      if (err) fail(back, err);
    }
    // 請求書の発行の前に予約した PayPay の決済・カードの控え: いま記録した同じ額の入金とひも付ける
    if (method === "card" || method === "paypay") applyOrderHolds(db, nowIso(), invoiceOrderIds(inv));
  });
  revalidatePath("/invoices");
  revalidatePath("/cashbook");
  revalidatePath("/");
  const cashNote = method !== "cash" || amount <= 0 ? "" : " 現金は現金出納帳に記帳し、入金を確定しました。";
  const dedNote = dedTotal ? ` 差し引かれた額 ${[ded.collect_discount ? `回収値引 ${yen(ded.collect_discount)}` : "", ded.dues ? `会費 ${yen(ded.dues)}` : ""].filter(Boolean).join("・")} を消し込みました。` : "";
  redirect(withMsg(back, `${amount > 0 ? "入金を登録しました" : "差し引かれた額を登録しました"}。売掛残高と案件の状態に反映されています。${cashNote}${dedNote}`));
}

/** 送付・督促の記録 */
export async function logInvoiceContact(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/invoices/${invoiceId}`);
  const channel = choice(formData, "channel", CHANNEL_LABEL, "phone");
  const kind = str(formData, "kind") === "reminder" ? "督促" : "送付";
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    const now = nowIso();
    if (kind === "送付") markSent(inv, channel, user.id, now);
    inv.updatedAt = now;
    db.commLogs.push({ id: newId("cl"), customerId: inv.customerId, storeId: inv.storeId, channel, direction: "outbound", subject: `ご請求書 ${inv.number} ${kind}`, body: str(formData, "body") || (kind === "督促" ? `お支払期限 (${inv.dueDate}) を過ぎているため、${CHANNEL_LABEL[channel]}でご連絡しました。` : `ご請求書を${CHANNEL_LABEL[channel]}でお送りしました。`), at: now, userId: user.id, relatedType: "invoice", relatedId: inv.id });
    addAudit(db, { userId: user.id, action: "send", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `請求書の${kind}を記録 (${CHANNEL_LABEL[channel]})`, storeId: inv.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, `${kind}を記録しました。顧客のやりとり履歴にも残ります。`));
}

export async function voidInvoice(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/invoices/${invoiceId}`;
  if (!canManageFinance(user)) fail(back, "請求書の無効化は本部・管理者のみ行えます。");
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    if (inv.status === "void") fail(back, "この請求書はすでに無効化されています。");
    if (inv.paidAmount > 0) fail(back, "入金済みの請求書は無効化できません。");
    inv.status = "void";
    inv.updatedAt = nowIso();
    // 受注が再発行した別の請求書を指しているときは、受注の状態を変えない (まとめ請求は対象の受注すべて)
    const ids = new Set(invoiceOrderIds(inv));
    for (const o of db.orders) {
      if (!ids.has(o.id) || o.invoiceId !== inv.id) continue;
      o.invoiceId = undefined;
      if (o.status === "invoiced") o.status = "completed";
      o.updatedAt = nowIso();
    }
    addAudit(db, { userId: user.id, action: "status", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `請求書を無効化 (${str(formData, "reason") || "理由未記入"})`, storeId: inv.storeId });
  });
  revalidatePath("/invoices");
  revalidatePath("/invoices/batch");
  redirect(withMsg(back, "請求書を無効化しました。案件から再発行できます (まとめ請求は、締め日のまとめ請求の画面から発行し直せます)。"));
}

/** 請求書の記載 (件名・備考・支払期限) を直す。金額の訂正は「無効化 → 見積の変更申請 (承認) → 再発行」で行う */
export async function updateInvoiceInfo(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/invoices/${invoiceId}`;
  if (!canManageFinance(user) && !isManagerOrAbove(user)) fail(back, "請求書の修正は店長・本部スタッフ・管理者が行えます。");
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    if (inv.status === "void") fail(back, "無効化した請求書は修正できません。");
    if (inv.status === "paid") fail(back, "入金済みの請求書は修正できません。");
    const dueDate = str(formData, "dueDate");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) fail(back, "支払期限を入力してください。");
    if (dueDate < inv.issueDate) fail(back, "支払期限は発行日以降の日付にしてください。");
    const order = db.orders.find((o) => o.id === inv.orderId);
    const before = { title: inv.title ?? order?.title ?? "", notes: inv.notes ?? "", dueDate: inv.dueDate };
    const after = { title: str(formData, "title") || before.title, notes: str(formData, "notes"), dueDate };
    const LABEL: Record<string, string> = { title: "件名", notes: "備考", dueDate: "支払期限" };
    const changes = (Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]).map((k) => ({ field: k, before: before[k], after: after[k] }));
    if (!changes.length) fail(back, "変更はありませんでした。");
    inv.title = after.title;
    inv.notes = after.notes || undefined;
    inv.dueDate = after.dueDate;
    inv.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `請求書の記載を修正 (${changes.map((c) => LABEL[c.field]).join("・")})`, storeId: inv.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/invoices");
  redirect(withMsg(back, "請求書の記載を修正しました。PDF にも反映されます。"));
}

/** 入金予定 (お客様と約束した入金日・金額) の登録・変更・取消 */
export async function updateExpectedPayment(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/invoices/${invoiceId}`;
  const clear = str(formData, "intent") === "clear";
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    if (inv.status === "void" || inv.status === "paid") fail(back, "無効・入金済みの請求書には入金予定を登録できません。");
    const remaining = inv.total - inv.paidAmount;
    const before = { expectedDate: inv.expectedDate, expectedAmount: inv.expectedAmount, expectedNote: inv.expectedNote };
    if (clear) {
      inv.expectedDate = undefined;
      inv.expectedAmount = undefined;
      inv.expectedNote = undefined;
    } else {
      const date = str(formData, "expectedDate");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(back, "入金予定日を入力してください。");
      const amount = numField(formData, "expectedAmount");
      if (amount < 0 || amount > remaining) fail(back, `入金予定額は残高 (¥${remaining.toLocaleString("ja-JP")}) 以下にしてください。`);
      inv.expectedDate = date;
      inv.expectedAmount = amount > 0 && amount < remaining ? Math.round(amount) : undefined;
      inv.expectedNote = str(formData, "expectedNote") || undefined;
    }
    const after = { expectedDate: inv.expectedDate, expectedAmount: inv.expectedAmount, expectedNote: inv.expectedNote };
    const changes = (Object.keys(after) as (keyof typeof after)[]).filter((k) => (before[k] ?? "") !== (after[k] ?? "")).map((k) => ({ field: k, before: before[k], after: after[k] }));
    if (!changes.length) fail(back, "変更はありませんでした。");
    inv.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: clear ? "入金予定を取り消し" : `入金予定を登録 (${inv.expectedDate} / ${inv.expectedAmount ? `¥${inv.expectedAmount.toLocaleString("ja-JP")}` : "残高の全額"})`, storeId: inv.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/invoices");
  revalidatePath("/finance");
  redirect(withMsg(back, clear ? "入金予定を取り消しました。" : "入金予定を登録しました。入出金の予定・未入金の一覧に表示されます。"));
}

/** 送付の状況を変える: まとめて「送付済み」(郵送・専用の請求書・Web の受付・手渡し) / 1 枚を「未送付」に戻す (経理の第 1 段階 2026-12-03) */
export async function markInvoicesSent(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/invoices/today");
  const ids = [...new Set(formData.getAll("ids").map(String).filter(Boolean))].slice(0, 200);
  if (!ids.length) fail(back, "請求書を選んでください。");
  const channel = choice(formData, "channel", CHANNEL_LABEL, "mail");
  const how = str(formData, "how").slice(0, 60);
  const date = str(formData, "sentOn") || toDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > toDateKey(new Date())) fail(back, "送付した日を今日までの日付で入力してください。");
  let n = 0;
  await mutate((db) => {
    const now = nowIso();
    const at = date === toDateKey(new Date()) ? now : new Date(`${date}T12:00:00+09:00`).toISOString();
    for (const id of ids) {
      const inv = db.invoices.find((x) => x.id === id);
      if (!inv) fail(back, "請求書が見つかりません。画面を開き直してください。");
      assertStore(user, inv.storeId, back);
      if (inv.status === "void" || inv.status === "draft") fail(back, `${inv.number} は無効・下書きの請求書です。`);
      markSent(inv, channel, user.id, at);
      inv.updatedAt = now;
      const label = how || CHANNEL_LABEL[channel];
      db.commLogs.push({ id: newId("cl"), customerId: inv.customerId, storeId: inv.storeId, channel, direction: "outbound", subject: `ご請求書 ${inv.number} 送付`, body: `ご請求書を${label}でお送りしました。`, at, userId: user.id, relatedType: "invoice", relatedId: inv.id });
      addAudit(db, { userId: user.id, action: "send", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `請求書を送付済みにした (${label} / ${date})`, storeId: inv.storeId });
      n += 1;
    }
  });
  revalidatePath("/invoices");
  revalidatePath("/invoices/today");
  redirect(withMsg(back, `${n} 件の請求書を送付済みにしました。`));
}

export async function unmarkInvoiceSent(invoiceId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/invoices/${invoiceId}`);
  await mutate((db) => {
    const inv = db.invoices.find((x) => x.id === invoiceId);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    markUnsent(inv, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: "請求書の送付の状況を「未送付」に戻した", storeId: inv.storeId });
  });
  revalidatePath(back);
  revalidatePath("/invoices");
  redirect(withMsg(back, "送付の状況を「未送付」に戻しました。"));
}
