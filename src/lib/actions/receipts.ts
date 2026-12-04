"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import type { Database, Receipt } from "@/lib/db/types";
import { canAccessStore, canEditCaseStore, canVoidReceipt } from "@/lib/auth/permissions";
import { isDateKey } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";
import { RECEIPT_TO_PAYMENT, cleanParts, partLabel, pendingReceiptCash, pendingReceiptVoucher, unrecordedByMethod } from "@/lib/receipts";
import { msgWithLink } from "@/lib/msg-link";
import { makeReceipt, reviseReceipt as reviseReceiptIn } from "@/lib/receipt-issue";
import { applyPayment } from "@/lib/payments";
import { applyOrderHolds } from "@/lib/cashless/ops";
import { invoiceOrderIds } from "@/lib/billing";
import { BACKEND } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 領収書の発行・取り消し・入金の記録 (お客様のご要望 2026-11-25「⑦」「⑧」。計算と確かめは src/lib/receipts.ts)
 * 現金は領収書を発行しても入金にしない (入金予定)。現金出納帳に記帳したときに入金が確定する (お客様のご要望 2026-12-02「■2」)
 * 商品券も同じ (2026-12-03): 領収書の画面で記録すると、販売した額・プレミアム分のない入金になり、現金出納帳で入れられなくなっていた
 * 発行は請求書を見られる社員 (canIssueReceipt。現場で集金した社員が発行する)、取り消しは請求書の店舗の社員と発行した本人 (canVoidReceipt)、
 * 入金の記録は請求書の店舗の社員 (請求書の画面の「入金を登録」と同じ)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

async function assertTable(back: string) {
  if (BACKEND !== "supabase" || !missingTables().includes("receipts")) return;
  if ((await recheckMissingTables()).includes("receipts")) fail(back, "領収書の台帳のテーブル (receipts) がまだデータベースにありません。システムの更新のあとに発行できるようになります。");
}

/**
 * 領収書の内訳で、まだ記録していない分の入金を記録する (mutate の中)。領収書の取り消し・再発行では入金を記録し直さないので二重にならない:
 * 支払方法ごとに 記録する額 = この領収書のその方法の額・(有効な領収書のその方法の合計 − その方法の入金の記録)・請求の残り のいちばん小さい額。
 * 現金は記録しない (お客様のご要望 2026-12-02「■2」: 現金は現金出納帳に記帳したときに入金が確定する。領収書の発行の時点では入金予定 =
 * 現金出納帳の画面の「現金の入金予定」に出る)。商品券も記録しない (現金と一緒に現金出納帳で記帳する)。返す cash・voucher = 入金予定のままの現金・商品券
 */
function recordForReceipt(db: Database, userId: string, r: Receipt, date: string, back: string): { total: number; cash: number; voucher: number } {
  const inv = db.invoices.find((x) => x.id === r.invoiceId);
  if (!inv) fail(back, "請求書が見つかりません。");
  let total = 0;
  for (const p of r.parts) {
    const method = RECEIPT_TO_PAYMENT[p.method];
    if (method === "cash" || method === "voucher") continue;
    const amount = Math.min(p.amount, unrecordedByMethod(db, inv.id).get(method) ?? 0, inv.total - inv.paidAmount);
    if (amount <= 0) continue;
    const err = applyPayment(db, userId, inv, { date, amount, method, memo: `領収書 ${r.number} (${partLabel(p)})` });
    if (err) fail(back, err);
    total += amount;
  }
  // 請求書の発行の前に予約した PayPay の決済・カードの控え: いま記録した同じ額の入金とひも付ける
  if (total > 0) applyOrderHolds(db, nowIso(), invoiceOrderIds(inv));
  return { total, cash: pendingReceiptCash(db, inv), voucher: pendingReceiptVoucher(db, inv) };
}

/** 現金・商品券の入金予定の知らせ (領収書を発行した現金・商品券は、現金出納帳に記帳すると入金が確定する) */
const cashNote = (cash: number, voucher: number, storeId: string) => {
  const what = [cash > 0 ? `現金 ${yen(cash)}` : "", voucher > 0 ? `商品券 ${yen(voucher)}` : ""].filter(Boolean).join("・");
  return {
    text: what ? ` ${what} は入金予定です。${voucher > 0 ? (cash > 0 ? "現金と商品券をまとめて" : "商品券を") : "お預かりした現金を"}現金出納帳に記帳すると、入金が確定して売掛金が消し込まれます。` : "",
    link: what ? { href: `/cashbook?store=${storeId}#cash-expected`, label: "現金出納帳で記帳" } : undefined,
  };
};

/** 領収書の発行 (請求書の画面・受注の画面・予定表の小さな画面)。発行のあとは同じ画面に戻り、「印刷」を押す */
export async function issueReceipt(formData: FormData) {
  const user = await requireActionUser();
  const invoiceId = str(formData, "invoiceId");
  const back = safeReturn(str(formData, "returnTo"), `/invoices/${invoiceId}`);
  await assertTable(back);
  let parts: Receipt["parts"] = [];
  try {
    parts = cleanParts(JSON.parse(str(formData, "parts") || "[]"));
  } catch {
    fail(back, "支払方法の内訳を読めませんでした。もう一度入力してください。");
  }
  const amount = Math.round(Number(str(formData, "amount").normalize("NFKC").replace(/[,，円¥\s]/g, "")));
  const issueDate = str(formData, "issueDate") || toDateKey(new Date());
  if (!isDateKey(issueDate)) fail(back, "領収日を正しく入力してください。");
  const honorific = str(formData, "honorific");
  let number = "";
  // 「カード・電子決済・振込などの入金も記録する」。現金・商品券は現金出納帳への記帳で確定する
  const alsoRecord = str(formData, "alsoRecord") === "1" || formData.get("alsoRecord") === "on";
  let recorded = { total: 0, cash: 0, voucher: 0 };
  let storeId = "";
  await mutate((db) => {
    const res = makeReceipt(db, user, { invoiceId, amount, parts, issueDate, addressee: str(formData, "addressee"), honorific: honorific === "様" || honorific === "御中" ? honorific : undefined, purpose: str(formData, "purpose"), note: str(formData, "note") });
    if (res.error) fail(back, res.error);
    number = res.receipt!.number;
    const inv = db.invoices.find((x) => x.id === invoiceId);
    storeId = inv?.storeId ?? "";
    if (alsoRecord) {
      if (inv && !canAccessStore(user, inv.storeId)) fail(back, "入金の記録は請求書の店舗の社員・本部・管理者が行えます (領収書だけを発行するときはチェックを外してください)。");
      recorded = recordForReceipt(db, user.id, res.receipt!, issueDate, back);
    } else if (inv) recorded = { total: 0, cash: pendingReceiptCash(db, inv), voucher: pendingReceiptVoucher(db, inv) };
  });
  revalidatePath(`/invoices/${invoiceId}`);
  revalidatePath("/cashbook");
  const recNote = recorded.total > 0 ? ` カード・電子決済・振込などの入金 ${yen(recorded.total)} も記録しました。` : "";
  const cash = cashNote(recorded.cash, recorded.voucher, storeId);
  redirect(withMsg(back, msgWithLink(`領収書 ${number} を発行しました。${recNote}${cash.text}「印刷」を押して PDF を出してください。`, cash.link)));
}

/** 領収書の取り消し (書き損じ・金額や内訳の誤り。理由は必須。取り消した領収書は残り、印刷できなくなる) */
export async function voidReceipt(id: string, formData: FormData) {
  const user = await requireActionUser();
  const reason = str(formData, "reason").slice(0, 200);
  const db0 = getDb();
  const r0 = (db0.receipts ?? []).find((x) => x.id === id);
  const back = safeReturn(str(formData, "returnTo"), r0 ? `/invoices/${r0.invoiceId}` : "/invoices");
  if (!r0) fail(back, "領収書が見つかりません。");
  if (!canVoidReceipt(user, r0)) fail(back, "この領収書を取り消せるのは、請求書の店舗の社員・本部・管理者と発行した本人です。");
  if (!reason) fail(back, "取り消しの理由を入力してください (例: 内訳の誤り・宛名の書き直し)。");
  await mutate((db) => {
    const r = db.receipts.find((x) => x.id === id);
    if (!r) fail(back, "領収書が見つかりません。");
    if (r.status === "void") fail(back, "この領収書はすでに取り消してあります。");
    const now = nowIso();
    r.status = "void";
    r.voidReason = reason;
    r.voidedAt = now;
    r.voidedBy = user.id;
    r.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "receipt", entityId: r.id, entityLabel: r.number, summary: `領収書を取り消し (${yen(r.amount)} · 理由: ${reason})`, storeId: r.storeId, changes: [{ field: "状態", before: "発行済み", after: "取り消し" }] });
  });
  revalidatePath(`/invoices/${r0.invoiceId}`);
  redirect(withMsg(back, `領収書 ${r0.number} を取り消しました。お客様にお渡しした領収書は回収してください。`));
}

/** 領収書の内訳で入金を記録する (領収書を発行したが入金が未記録のとき。支払方法ごとに 1 件。請求書の店舗の社員) */
export async function recordReceiptPayments(id: string, formData: FormData) {
  const user = await requireActionUser();
  const db0 = getDb();
  const r0 = (db0.receipts ?? []).find((x) => x.id === id);
  const back = safeReturn(str(formData, "returnTo"), r0 ? `/invoices/${r0.invoiceId}` : "/invoices");
  if (!r0 || r0.status !== "issued") fail(back, "有効な領収書が見つかりません。");
  if (!canAccessStore(user, r0.storeId)) fail(back, "入金の記録は請求書の店舗の社員・本部・管理者が行えます。");
  const date = str(formData, "date") || r0.issueDate;
  if (!isDateKey(date)) fail(back, "入金日を正しく入力してください。");
  let done = { total: 0, cash: 0, voucher: 0 };
  await mutate((db) => {
    const r = db.receipts.find((x) => x.id === id)!;
    done = recordForReceipt(db, user.id, r, date, back);
    if (done.total <= 0 && done.cash <= 0 && done.voucher <= 0) fail(back, "この領収書の分の入金はすでに記録されています。");
  });
  revalidatePath(`/invoices/${r0.invoiceId}`);
  revalidatePath("/cashbook");
  const cash = cashNote(done.cash, done.voucher, r0.storeId);
  redirect(withMsg(back, msgWithLink(`${done.total > 0 ? `領収書 ${r0.number} の内訳で入金 ${yen(done.total)} を記録しました。` : `領収書 ${r0.number} のカード・電子決済・振込などの入金は記録済みです。`}${cash.text}`.trim(), cash.link)));
}

/**
 * 発行した領収書の修正 (お客様のご要望 2026-11-30「宛名が名字のみ・支払いの内訳の誤り → 発行後も宛名・支払い内訳等を編集」。
 * 2026-11-29 の「宛名・但し書きを直して再発行」を広げた)。宛名・敬称・但し書き・領収日・領収金額・お支払の内訳・備考を直す。
 * まだ印刷していない領収書は同じ番号のまま、印刷した領収書は取り消して新しい番号で発行し直す (src/lib/receipt-issue.ts の reviseReceipt)。
 * fixPayments = 1 なら領収書の内訳で記録した入金も直す (権限は canFixReceiptPayments)
 */
export async function reviseReceipt(id: string, formData: FormData) {
  const user = await requireActionUser();
  const db0 = getDb();
  const r0 = (db0.receipts ?? []).find((x) => x.id === id);
  const back = safeReturn(str(formData, "returnTo"), r0 ? `/invoices/${r0.invoiceId}` : "/invoices");
  if (!r0 || r0.status !== "issued") fail(back, "有効な領収書が見つかりません (取り消し済みの可能性があります)。");
  if (!canVoidReceipt(user, r0)) fail(back, "この領収書を直せるのは、請求書の店舗の社員・本部・管理者と発行した本人です。");
  await assertTable(back);
  let parts: Receipt["parts"] = r0.parts;
  if (formData.has("parts")) {
    try {
      parts = cleanParts(JSON.parse(str(formData, "parts") || "[]"));
    } catch {
      fail(back, "支払方法の内訳を読めませんでした。もう一度入力してください。");
    }
  }
  const amountRaw = str(formData, "amount");
  const amount = amountRaw ? Math.round(Number(amountRaw.normalize("NFKC").replace(/[,，円¥\s]/g, ""))) : r0.amount;
  const issueDate = str(formData, "issueDate") || r0.issueDate;
  if (!isDateKey(issueDate)) fail(back, "領収日を正しく入力してください。");
  const h = str(formData, "honorific");
  const honorific = h === "様" || h === "御中" ? h : r0.honorific;
  const fixPayments = str(formData, "fixPayments") === "1" || formData.get("fixPayments") === "on";
  const today = toDateKey(new Date());
  let res: ReturnType<typeof reviseReceiptIn> | undefined;
  await mutate((db) => {
    res = reviseReceiptIn(db, user, id, { addressee: formData.has("addressee") ? str(formData, "addressee") : r0.addressee, honorific, purpose: formData.has("purpose") ? str(formData, "purpose") : r0.purpose, issueDate, amount, parts, note: formData.has("note") ? str(formData, "note") : r0.note }, { fixPayments, today });
    if (res.error) fail(back, res.error);
  });
  const out = res!;
  revalidatePath(`/invoices/${r0.invoiceId}`);
  if (out.payments) revalidatePath("/cashbook");
  const what = out.changes!.map((c) => c.field).join("・");
  const head = out.mode === "edit" ? `領収書 ${out.receipt!.number} の${what}を直しました (まだ印刷していないため同じ番号のままです)。` : `${what}を直した領収書 ${out.receipt!.number} を発行しました。前の領収書 ${out.previous} は取り消しました。お客様にお渡しした前の領収書は回収してください。`;
  const pay = out.payments ? ` 入金の記録も直しました (取り消し ${yen(out.payments.voided)} → 新しい内訳で ${yen(out.payments.recorded)})。` : out.paymentsLeft ? ` この領収書の内訳で記録した入金 ${yen(out.paymentsLeft)} はそのままです (入金の記録の訂正は請求書の画面の入金履歴で)。` : "";
  // 直したあとの内訳で、まだ入金にしていない分の案内 (現金・商品券 = 現金出納帳への記帳で確定 / カードなど = 「カード・電子決済・振込などの入金を記録」)
  const dbNow = getDb();
  const invNow = dbNow.invoices.find((x) => x.id === r0.invoiceId);
  const cash = cashNote(invNow ? pendingReceiptCash(dbNow, invNow) : 0, invNow ? pendingReceiptVoucher(dbNow, invNow) : 0, r0.storeId);
  const others = invNow && invNow.paidAmount < invNow.total ? [...unrecordedByMethod(dbNow, invNow.id)].filter(([m]) => m !== "cash" && m !== "voucher").reduce((a, [, v]) => a + v, 0) : 0;
  const otherNote = others > 0 ? ` カード・電子決済・振込などの ${yen(others)} は、領収書の欄の「カード・電子決済・振込などの入金を記録」で記録してください。` : "";
  redirect(withMsg(back, msgWithLink(`${head}${pay}${otherNote}${cash.text}「印刷」を押して PDF を出してください。`, cash.link)));
}

/** 領収書を発行する・しない (案件ごと。空 = 入金の予定方法から自動)。お客様のご要望 2026-11-25「⑦」 */
export async function setReceiptWanted(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/orders/${orderId}`);
  const v = str(formData, "wanted");
  const next = v === "1" ? true : v === "0" ? false : undefined;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail(back, "受注が見つかりません。");
    if (!canEditCaseStore(user, o.storeId) && !canAccessStore(user, o.storeId)) fail(back, "この案件の領収書の設定は変えられません。");
    const label = (x: boolean | undefined) => (x === undefined ? "自動 (入金の予定方法から)" : x ? "発行する" : "発行しない");
    if (o.receiptWanted === next) return;
    const before = o.receiptWanted;
    o.receiptWanted = next;
    o.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `領収書を${label(next)}に設定`, storeId: o.storeId, changes: [{ field: "receiptWanted", before: label(before), after: label(next) }] });
  });
  revalidatePath(back.split("?")[0]);
  redirect(withMsg(back, next === undefined ? "領収書の発行を自動 (入金の予定方法から) にしました。" : `この案件の領収書を「${next ? "発行する" : "発行しない"}」にしました。`));
}
