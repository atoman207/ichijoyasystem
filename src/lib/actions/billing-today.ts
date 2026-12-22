"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canAccessStore, canIssueInvoices, canManageFinance } from "@/lib/auth/permissions";
import { CHANNEL_LABEL } from "@/lib/constants";
import { toDateKey, yen } from "@/lib/format";
import { createBatchInvoice } from "@/lib/billing-issue";
import { BILLING_MAIL_ID, DEFAULT_BILLING_MAIL, billingMail, fillBillingMail } from "@/lib/billing-mail";
import { todayBilling } from "@/lib/billing-today";
import { buildOrderInvoice, canIssueFor } from "@/lib/invoice-issue";
import { CHANNEL_OF_SEND_BY, billingEmailOf, markSent, sendByOf } from "@/lib/invoice-send";
import { documentSettings } from "@/lib/doc-settings";
import { mailConfig } from "@/lib/notify/config";
import { invoicePdfData } from "@/lib/pdf/data";
import { renderInvoicePdf } from "@/lib/pdf/render";
import { sendAndRecord } from "@/lib/notify/send";
import { assertStore, fail, requireActionUser, safeReturn, str, withErr, withMsg } from "./guards";
import { laterDeliveryBlock } from "@/lib/later-delivery";

/**
 * 今日の請求・送付 (経理の第 1 段階 2026-12-03): まとめての発行・まとめてのメール送信。
 * 一覧は src/lib/billing-today.ts、送付の状況は src/lib/invoice-send.ts。まとめての印刷は /api/pdf/batch (1 つの PDF)
 */

const BACK = "/invoices/today";
/** 1 回にメールで送る枚数 (PDF を作って送るため) */
const MAIL_MAX = 20;

/** ① 締め日を過ぎたまとめ請求を、選んだ取引先の分だけまとめて発行する (発行日 = 締め日、支払期限 = 請求の締めの条件) */
export async function issueClosings(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canIssueInvoices(user)) fail(back, "請求書の発行は店長・本部スタッフ・管理者が行えます。");
  const keys = new Set(formData.getAll("keys").map(String).filter(Boolean));
  if (!keys.size) fail(back, "発行する取引先を選んでください。");
  const issued: string[] = [];
  const errors: string[] = [];
  await mutate((db) => {
    const list = todayBilling(db, toDateKey(new Date()), (id) => canAccessStore(user, id)).closings.filter((g) => keys.has(g.key));
    if (!list.length) fail(back, "発行する締めが見つかりません (ほかの人が発行した可能性があります)。画面を開き直してください。");
    for (const g of list) {
      assertStore(user, g.storeId as StoreId, back);
      const by = sendByOf(g.customer);
      // 発行日 = 締め日 (締めのあとに売上日が変わった案件があるときは一番遅い売上日)
      const last = g.orders.at(-1)!.order.salesDate!;
      const issueDate = last > g.closingDate ? last : g.closingDate;
      const r = createBatchInvoice(db, user, { customerId: g.customer.id, storeId: g.storeId, periodFrom: g.from, periodTo: g.closingDate, issueDate, dueDate: g.dueDate < issueDate ? issueDate : g.dueDate, orderIds: g.orders.map((x) => x.order.id), sentVia: CHANNEL_OF_SEND_BY[by.by] });
      if ("error" in r) errors.push(`${g.customer.name}: ${r.error}`);
      else issued.push(r.number);
    }
  });
  revalidatePath("/invoices");
  revalidatePath(BACK);
  const msg = issued.length ? `まとめ請求書を ${issued.length} 枚発行しました (${issued.slice(0, 5).join("・")}${issued.length > 5 ? " ほか" : ""})。下の「未送付」から印刷・送付してください。` : "";
  if (errors.length) redirect(withErr(msg ? withMsg(back, msg) : back, `発行できなかったもの: ${errors.slice(0, 4).join(" / ")}`));
  redirect(withMsg(back, msg));
}

/** ② 施工完了・請求書なしの案件の請求書をまとめて発行する (作業の担当・ポスティングが未確定の案件は発行しない) */
export async function issueUninvoiced(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canIssueInvoices(user)) fail(back, "請求書の発行は店長・本部スタッフ・管理者が行えます。");
  const ids = [...new Set(formData.getAll("orderIds").map(String).filter(Boolean))].slice(0, 100);
  if (!ids.length) fail(back, "発行する案件を選んでください。");
  const issued: string[] = [];
  const errors: string[] = [];
  await mutate((db) => {
    const settings = documentSettings(db);
    for (const id of ids) {
      const o = db.orders.find((x) => x.id === id);
      if (!o) fail(back, "受注が見つかりません。画面を開き直してください。");
      assertStore(user, o.storeId, back);
      const can = canIssueFor(db, o);
      if (o.status !== "completed" || !can.ok) {
        errors.push(`${o.number}: ${can.ok ? "施工完了の案件ではありません" : can.reason}`);
        continue;
      }
      const later = laterDeliveryBlock(o, toDateKey(new Date()), str(formData, "confirmLaterDelivery"));
      if (later) {
        errors.push(`${o.number}: ${later}`);
        continue;
      }
      const customer = db.customers.find((c) => c.id === o.customerId);
      const by = sendByOf(customer);
      const invoiceId = buildOrderInvoice(db, user, o, { issueDate: toDateKey(new Date()), dueDays: customer?.type === "corporate" ? Math.max(settings.paymentDays, 30) : 14, sentVia: CHANNEL_OF_SEND_BY[by.by], note: "今日の請求・送付" });
      issued.push(db.invoices.find((i) => i.id === invoiceId)?.number ?? "");
    }
  });
  revalidatePath("/invoices");
  revalidatePath(BACK);
  const msg = issued.length ? `請求書を ${issued.length} 枚発行しました。下の「未送付」から印刷・送付してください。` : "";
  if (errors.length) redirect(withErr(msg ? withMsg(back, msg) : back, `発行できなかった案件: ${errors.slice(0, 4).join(" / ")}${errors.length > 4 ? ` ほか ${errors.length - 4} 件` : ""}`));
  redirect(withMsg(back, msg));
}

/** ③ 未送付の請求書をまとめてメールで送る (PDF を添付。送れたものだけ送付済みになる) */
export async function mailInvoices(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!mailConfig()) fail(back, "メールの送信設定がありません (設定 → 外部連携・AI)。");
  const ids = [...new Set(formData.getAll("ids").map(String).filter(Boolean))];
  if (!ids.length) fail(back, "メールで送る請求書を選んでください。");
  if (ids.length > MAIL_MAX) fail(back, `メールで一度に送れるのは ${MAIL_MAX} 枚までです。分けて送ってください。`);
  const db = getDb();
  const tpl = billingMail(db.settings);
  const targets = ids.map((id) => {
    const inv = db.invoices.find((x) => x.id === id);
    if (!inv) fail(back, "請求書が見つかりません。画面を開き直してください。");
    if (!canAccessStore(user, inv.storeId)) fail(back, `${inv.number} を送る権限がありません。`);
    if (inv.status === "void" || inv.status === "draft") fail(back, `${inv.number} は無効・下書きの請求書です。`);
    const customer = db.customers.find((c) => c.id === inv.customerId);
    const to = billingEmailOf(customer);
    if (!to) fail(back, `${customer?.name ?? ""} 様のメールアドレスがありません (お客様の画面の「請求の締め・請求の方法」かメールの欄に登録してください)。`);
    return { inv, customer, to };
  });
  let sent = 0;
  const failed: string[] = [];
  for (const t of targets) {
    const name = t.customer?.name ?? "";
    let pdf: Uint8Array;
    try {
      pdf = await renderInvoicePdf(invoicePdfData(db, t.inv));
    } catch (err) {
      console.error("[billing] pdf failed:", err);
      failed.push(`${t.inv.number}: PDF を作れませんでした`);
      continue;
    }
    const [d] = await sendAndRecord(
      [{ channel: "email", to: t.to, toLabel: name, subject: fillBillingMail(tpl.subject, t.inv, name).slice(0, 150), body: fillBillingMail(tpl.body, t.inv, name).slice(0, 3000), attachments: [{ filename: `御請求書_${t.inv.number}.pdf`, contentType: "application/pdf", base64: Buffer.from(pdf).toString("base64") }], purpose: "document", relatedType: "invoice", relatedId: t.inv.id }],
      user.id,
      (d2, deliveries) => {
        const dl = deliveries[0];
        if (dl.status !== "sent") return;
        const cur = d2.invoices.find((x) => x.id === t.inv.id);
        if (!cur) return;
        const now = nowIso();
        markSent(cur, "email", user.id, now);
        d2.commLogs.push({ id: newId("cl"), customerId: cur.customerId, storeId: cur.storeId, channel: "email", direction: "outbound", subject: `ご請求書 ${cur.number} 送付`, body: `ご請求書 (合計 ${yen(cur.total)}) を${CHANNEL_LABEL.email}で送信しました (宛先: ${t.to})。`, at: now, userId: user.id, relatedType: "invoice", relatedId: cur.id, deliveryId: dl.id });
        addAudit(d2, { userId: user.id, action: "send", entity: "invoice", entityId: cur.id, entityLabel: cur.number, summary: `ご請求書をメールで送信 (宛先: ${t.to} / PDF 添付 / まとめて送信)`, storeId: cur.storeId });
      },
    );
    if (d?.status === "sent") sent += 1;
    else failed.push(`${t.inv.number}: ${d?.status === "skipped" ? "送信の設定がありません" : (d?.error ?? "送信できませんでした")}`);
  }
  revalidatePath("/invoices");
  revalidatePath(BACK);
  const msg = sent ? `請求書を ${sent} 枚メールで送りました (送付済みになりました)。` : "";
  if (failed.length) redirect(withErr(msg ? withMsg(back, msg) : back, `送れなかったもの: ${failed.slice(0, 4).join(" / ")}`));
  redirect(withMsg(back, msg));
}

/** まとめてのメールの件名・本文のひな形 (本部・管理者・店長) */
export async function saveBillingMail(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageFinance(user) && !canIssueInvoices(user)) fail(back, "ひな形の変更は店長・本部スタッフ・管理者が行います。");
  const subject = str(formData, "subject").slice(0, 150) || DEFAULT_BILLING_MAIL.subject;
  const body = str(formData, "body").slice(0, 3000) || DEFAULT_BILLING_MAIL.body;
  await mutate((db) => {
    const now = nowIso();
    const value = { subject, body };
    const row = db.settings.find((s) => s.id === BILLING_MAIL_ID);
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: BILLING_MAIL_ID, value, updatedBy: user.id, updatedAt: now });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: BILLING_MAIL_ID, entityLabel: "請求書のメールのひな形", summary: "請求書をまとめてメールで送るときの件名・本文を変更" });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "メールの件名・本文を保存しました。"));
}
