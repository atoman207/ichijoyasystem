"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { BACKEND, addAudit, mutate, nowIso } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import type { AuditChange, CustomerBillingTerms, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { canExportAccounting, canIssueInvoices } from "@/lib/auth/permissions";
import { CHANNEL_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { isDateKey } from "@/lib/calendar";
import { ACCOUNTING_SCOPE_ID, accountingScope } from "@/lib/accounting";
import { normalizeTerms, termsText } from "@/lib/billing";
import { duesRateOf } from "@/lib/payment-deduction";
import { createBatchInvoice } from "@/lib/billing-issue";
import { yen } from "@/lib/format";
import { isEmail } from "@/lib/notify/channels";
import { assertStore, choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 締め日のまとめ請求 (法人のお客様)・お客様の請求の締め・会計データに出す支払方法
 * (お客様のご指示 2026-11-23「■4. 売上計上日と法人のまとめ請求」「■5. 売掛・買掛管理」。計算は src/lib/billing.ts・src/lib/ar-ap.ts)
 */

/** 締め日のまとめ請求: 選んだ完了済みの案件を 1 枚の請求書にする (案件ごとに 1 行・税込。消費税は請求書で 1 回だけ計算) */
export async function issueBatchInvoice(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/invoices/batch");
  if (!canIssueInvoices(user)) fail(back, "請求書の発行は店長・本部スタッフ・管理者が行えます。");
  const customerId = str(formData, "customerId");
  const storeId = str(formData, "storeId") as StoreId;
  const periodFrom = str(formData, "periodFrom");
  const periodTo = str(formData, "periodTo");
  const issueDate = str(formData, "issueDate");
  const dueDate = str(formData, "dueDate");
  const orderIds = [...new Set(formData.getAll("orderIds").map(String).filter(Boolean))];
  if (!orderIds.length) fail(back, "請求する案件を選んでください。");
  if (![periodFrom, periodTo, issueDate, dueDate].every(isDateKey) || periodFrom > periodTo) fail(back, "締めの期間・発行日・支払期限を正しく入力してください。");
  if (dueDate < issueDate) fail(back, "支払期限は発行日以降の日付にしてください。");
  const sentVia = choice(formData, "sentVia", CHANNEL_LABEL, "mail");
  let invoiceId = "";
  let number = "";
  let count = 0;
  let total = 0;
  await mutate((db) => {
    assertStore(user, storeId, back);
    const r = createBatchInvoice(db, user, { customerId, storeId, periodFrom, periodTo, issueDate, dueDate, orderIds, sentVia, title: str(formData, "title"), notes: str(formData, "notes") });
    if ("error" in r) fail(back, r.error);
    ({ invoiceId, number, count, total } = r);
  });
  revalidatePath("/invoices");
  revalidatePath("/invoices/batch");
  revalidatePath("/finance");
  redirect(withMsg(`/invoices/${invoiceId}`, `まとめ請求書 ${number} を発行しました (${count} 件 · ${yen(total)})。各案件は「請求済」になりました。`));
}

/** お客様の請求の締め (まとめ請求の有無・締め日・支払期限)。変更は変更履歴に残る */
export async function updateBillingTerms(customerId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/customers/${customerId}`;
  if (!canIssueInvoices(user)) fail(back, "請求の締めの設定は店長・本部スタッフ・管理者が行います。");
  const batch = formData.get("batch") === "on";
  const next = normalizeTerms({ batch, closingDay: Number(str(formData, "closingDay")), payMonthOffset: Number(str(formData, "payMonthOffset")), payDay: Number(str(formData, "payDay")), note: str(formData, "note"), every5: formData.get("every5") === "on", prepay: formData.get("prepay") === "on", sendBy: (str(formData, "sendBy") || undefined) as CustomerBillingTerms["sendBy"], sendTo: str(formData, "sendTo"), sendMemo: str(formData, "sendMemo"), duesRate: duesRateOf(str(formData, "duesRate")) });
  if (str(formData, "duesRate") && next.duesRate === undefined) fail(back, "差し引かれる会費の率は、請求額の % を 0 より大きく 10 以下で入れてください (例: 0.5)。");
  // メールで送るお客様の送り先はメールアドレス (まとめての送信で使う。空のときはお客様のメール)
  if (next.sendBy === "email" && next.sendTo && !isEmail(next.sendTo)) fail(back, "メールで送るときの送り先は、メールアドレスを正しく入力してください (空のときは、お客様のメールへ送ります)。");
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail("/customers", "顧客が見つかりません。");
    assertStore(user, c.storeId, back);
    const before = c.billingTerms ? normalizeTerms(c.billingTerms) : undefined;
    const keys = ["batch", "every5", "closingDay", "payMonthOffset", "payDay", "sendBy", "sendTo", "sendMemo", "duesRate", "prepay", "note"] as const;
    const changes: AuditChange[] = keys
      .filter((k) => (before?.[k] ?? (k === "batch" ? false : undefined)) !== next[k])
      .map((k) => ({ field: `billingTerms.${k}`, before: before?.[k], after: next[k] }));
    if (!changes.length) fail(back, "変更はありませんでした。");
    c.billingTerms = next;
    c.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: c.id, entityLabel: c.name, summary: next.batch ? `請求の締めを設定 (まとめ請求: ${termsText(next)})` : before?.batch ? "まとめ請求をやめて案件ごとの請求に戻した" : "請求の方法を設定 (案件ごとの請求)", storeId: c.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/invoices/batch");
  redirect(withMsg(back, batch ? "請求の締めを保存しました。完了した案件は「締め日のまとめ請求」の画面からまとめて請求します。" : "請求の方法を保存しました。このお客様は案件ごとに請求書を発行します。"));
}

async function assertSettingsTable(back: string) {
  if (BACKEND === "supabase" && missingTables().includes("settings") && (await recheckMissingTables()).includes("settings")) fail(back, "データベースに設定の表がまだありません。");
}

/** 会計データに出す仕入の支払 (方法) と、ほかの方法で払う仕入の計上を出すか */
export async function updateAccountingScope(formData: FormData) {
  const back = "/accounting?tab=settings";
  const user = await requireActionUser();
  if (!canExportAccounting(user)) fail(back, "会計の設定は本部スタッフ・管理者が変更します。");
  await assertSettingsTable(back);
  const all = Object.keys(PURCHASE_PAY_METHOD_LABEL) as PurchasePayMethod[];
  const paymentMethods = all.filter((m) => formData.getAll("paymentMethods").map(String).includes(m));
  const nonBulkPurchases = str(formData, "nonBulkPurchases") === "exclude" ? "exclude" : "include";
  await mutate((db) => {
    const before = accountingScope(db);
    const value = { paymentMethods, nonBulkPurchases };
    const changes: AuditChange[] = [];
    if (before.paymentMethods.join(",") !== paymentMethods.join(",")) changes.push({ field: "paymentMethods", before: before.paymentMethods.map((m) => PURCHASE_PAY_METHOD_LABEL[m]).join("・") || "(なし)", after: paymentMethods.map((m) => PURCHASE_PAY_METHOD_LABEL[m]).join("・") || "(なし)" });
    if (before.nonBulkPurchases !== nonBulkPurchases) changes.push({ field: "nonBulkPurchases", before: before.nonBulkPurchases === "exclude" ? "出さない" : "出す", after: nonBulkPurchases === "exclude" ? "出さない" : "出す" });
    if (!changes.length) fail(back, "変更はありませんでした。");
    const now = new Date().toISOString();
    const row = db.settings.find((s) => s.id === ACCOUNTING_SCOPE_ID);
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: ACCOUNTING_SCOPE_ID, value, updatedBy: user.id, updatedAt: now });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: ACCOUNTING_SCOPE_ID, entityLabel: "会計データに出す支払", summary: `会計データに出す仕入の支払を変更 (${paymentMethods.map((m) => PURCHASE_PAY_METHOD_LABEL[m]).join("・") || "なし"} / ほかの方法の仕入の計上: ${nonBulkPurchases === "exclude" ? "出さない" : "出す"})`, changes });
  });
  revalidatePath("/accounting");
  redirect(withMsg(back, "会計データに出す支払の設定を保存しました。次に出力するデータから使われます。"));
}
