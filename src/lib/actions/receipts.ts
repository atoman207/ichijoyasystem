"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import type { Database, Receipt } from "@/lib/db/types";
import { paymentExtrasOf } from "@/lib/payment-form";
import { canAccessStore, canEditCaseStore, canVoidReceipt } from "@/lib/auth/permissions";
import { isDateKey } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";
import { RECEIPT_TO_PAYMENT, activeReceipts, cleanParts, partLabel } from "@/lib/receipts";
import { makeReceipt } from "@/lib/receipt-issue";
import { applyPayment } from "@/lib/payments";
import { BACKEND } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 領収書の発行・取り消し・入金の記録 (お客様のご要望 2026-11-25「⑦」「⑧」。計算と確かめは src/lib/receipts.ts)
 * 発行は請求書を見られる社員 (canIssueReceipt。現場で集金した社員が発行する)、取り消しは請求書の店舗の社員と発行した本人 (canVoidReceipt)、
 * 入金の記録は請求書の店舗の社員 (請求書の画面の「入金を登録」と同じ)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

async function assertTable(back: string) {
  if (BACKEND !== "supabase" || !missingTables().includes("receipts")) return;
  if ((await recheckMissingTables()).includes("receipts")) fail(back, "領収書の台帳のテーブル (receipts) がまだデータベースにありません。開発担当がデプロイ (npm run deploy) すると発行できるようになります。");
}

/**
 * 領収書の内訳で、まだ記録していない分の入金を記録する (mutate の中)。領収書の取り消し・再発行では入金を記録し直さないので二重にならない:
 * 記録する額 = この領収書の額・有効な領収書の合計 − 入金済み・請求の残り のいちばん小さい額。
 * extra = 現場で受け取った現金 (店舗で確認するまで現金出納帳に入れない)・商品券の種類 (src/lib/payment-form.ts)
 */
function recordForReceipt(db: Database, userId: string, r: Receipt, date: string, extra: ReturnType<typeof paymentExtrasOf> | undefined, back: string): number {
  const inv = db.invoices.find((x) => x.id === r.invoiceId);
  if (!inv) fail(back, "請求書が見つかりません。");
  const receipted = activeReceipts(db, inv.id).reduce((a, x) => a + x.amount, 0);
  let left = Math.min(r.amount, Math.max(0, receipted - inv.paidAmount), inv.total - inv.paidAmount);
  let total = 0;
  for (const p of r.parts) {
    const amount = Math.min(p.amount, left);
    if (amount <= 0) continue;
    const method = RECEIPT_TO_PAYMENT[p.method];
    const err = applyPayment(db, userId, inv, { date, amount, method, memo: `領収書 ${r.number} (${partLabel(p)})`, voucher: method === "voucher" ? extra?.voucher : undefined, heldBy: method === "cash" ? extra?.heldBy : undefined });
    if (err) fail(back, err);
    left -= amount;
    total += amount;
  }
  return total;
}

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
  // 「この内訳で入金も記録する」(現場で受け取ったその場で。お客様のご要望 2026-11-29「■1 現金の入金処理」の ③⑤)
  const alsoRecord = str(formData, "alsoRecord") === "1" || formData.get("alsoRecord") === "on";
  const extra = alsoRecord ? paymentExtrasOf(formData, user) : undefined;
  let recorded = 0;
  await mutate((db) => {
    const res = makeReceipt(db, user, { invoiceId, amount, parts, issueDate, addressee: str(formData, "addressee"), honorific: honorific === "様" || honorific === "御中" ? honorific : undefined, purpose: str(formData, "purpose"), note: str(formData, "note") });
    if (res.error) fail(back, res.error);
    number = res.receipt!.number;
    if (alsoRecord) {
      const inv = db.invoices.find((x) => x.id === invoiceId);
      if (inv && !canAccessStore(user, inv.storeId)) fail(back, "入金の記録は請求書の店舗の社員・本部・管理者が行えます (領収書だけを発行するときはチェックを外してください)。");
      recorded = recordForReceipt(db, user.id, res.receipt!, issueDate, extra, back);
    }
  });
  revalidatePath(`/invoices/${invoiceId}`);
  revalidatePath("/cashbook");
  const recNote = recorded > 0 ? ` 入金 ${yen(recorded)} も記録しました${extra?.heldBy && parts.some((p) => p.method === "cash") ? " (現金は「店舗での確認待ち」。店舗に持ち帰ったら現金出納帳の画面で確認してください)" : ""}。` : "";
  redirect(withMsg(back, `領収書 ${number} を発行しました。${recNote}「印刷」を押して PDF を出してください。`));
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
  let total = 0;
  const extra = paymentExtrasOf(formData, user);
  await mutate((db) => {
    const r = db.receipts.find((x) => x.id === id)!;
    total = recordForReceipt(db, user.id, r, date, extra, back);
    if (total <= 0) fail(back, "この領収書の分の入金はすでに記録されています。");
  });
  revalidatePath(`/invoices/${r0.invoiceId}`);
  revalidatePath("/cashbook");
  redirect(withMsg(back, `領収書 ${r0.number} の内訳で入金 ${yen(total)} を記録しました${extra.heldBy && r0.parts.some((p) => p.method === "cash") ? " (現金は「店舗での確認待ち」)" : " (現金は現金出納帳にも記帳しました)"}。`));
}

/**
 * 宛名・但し書きを直して再発行 (お客様のご要望 2026-11-29「■1 領収書の発行」: 現場で宛名・但し書きの変更を頼まれたとき)。
 * 前の領収書を取り消し (理由 = 宛名・但し書きの変更)、同じ金額・内訳で新しい領収書を作る。入金の記録は変えない (二重に計上しない)
 */
export async function reissueReceipt(id: string, formData: FormData) {
  const user = await requireActionUser();
  const db0 = getDb();
  const r0 = (db0.receipts ?? []).find((x) => x.id === id);
  const back = safeReturn(str(formData, "returnTo"), r0 ? `/invoices/${r0.invoiceId}` : "/invoices");
  if (!r0 || r0.status !== "issued") fail(back, "有効な領収書が見つかりません。");
  if (!canVoidReceipt(user, r0)) fail(back, "この領収書を作り直せるのは、請求書の店舗の社員・本部・管理者と発行した本人です。");
  const honorific = str(formData, "honorific");
  const addressee = str(formData, "addressee") || r0.addressee;
  const purpose = str(formData, "purpose") || r0.purpose;
  const nextHonorific = honorific === "様" || honorific === "御中" ? honorific : r0.honorific;
  if (addressee === r0.addressee && purpose === r0.purpose && nextHonorific === r0.honorific && (str(formData, "note") || r0.note || "") === (r0.note ?? "")) fail(back, "宛名・敬称・但し書き・備考が前の領収書と同じです。直す内容を入れてください。");
  let number = "";
  await mutate((db) => {
    const r = db.receipts.find((x) => x.id === id);
    if (!r || r.status !== "issued") fail(back, "有効な領収書が見つかりません。");
    const now = nowIso();
    r.status = "void";
    r.voidReason = "宛名・但し書きの変更 (再発行)";
    r.voidedAt = now;
    r.voidedBy = user.id;
    r.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "receipt", entityId: r.id, entityLabel: r.number, summary: `領収書を取り消し (宛名・但し書きの変更で再発行)`, storeId: r.storeId, changes: [{ field: "状態", before: "発行済み", after: "取り消し (再発行)" }] });
    const res = makeReceipt(db, user, { invoiceId: r.invoiceId, amount: r.amount, parts: r.parts, issueDate: r.issueDate, addressee, honorific: nextHonorific, purpose, note: str(formData, "note") || r.note, via: `${r.number} の再発行 (宛名・但し書きの変更)` });
    if (res.error) fail(back, res.error);
    number = res.receipt!.number;
  });
  revalidatePath(`/invoices/${r0.invoiceId}`);
  redirect(withMsg(back, `宛名・但し書きを直した領収書 ${number} を発行しました (前の領収書 ${r0.number} は取り消し。入金の記録はそのままです)。お客様にお渡しした前の領収書は回収してください。`));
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
