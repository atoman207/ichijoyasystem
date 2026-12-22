"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { Channel, SiteInfo } from "@/lib/db/types";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { syncHandoverMemo } from "@/lib/db/schedule";
import { canConfirmSales } from "@/lib/auth/permissions";
import { buildOrderInvoice } from "@/lib/invoice-issue";
import { CHANNEL_OF_SEND_BY, sendByOf } from "@/lib/invoice-send";
import { docSendHref } from "@/lib/doc-send";
import { isPrepayOrder, orderPaymentMethods, prepayIssueBlock, withPrepayMethod } from "@/lib/prepay";
import { isDateKey } from "@/lib/calendar";
import { daysBetween, fmtDate, toDateKey } from "@/lib/format";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { laterDeliveryBlock } from "@/lib/later-delivery";

/**
 * 前払いの請求書を発行する (お客様のご要望 2026-12-14「■10」: 作業・納品の前に請求書を発行してから送るまでを分かりやすく)。
 * 売上確定ではないので、作業の担当・ポスティング・畳の材料は聞かない (売上確定のときに決める)。受注の状態も変えない。
 * 案件の支払い方法に「前払い」がなければ足す (= 前払いの案件の一覧・次にやることに出る)。発行したら、そのまま送る画面 (/docs/send) へ進める。
 * できる人 = この案件の売上確定・請求書の発行ができる人 (担当店舗の社員・本部・管理者)
 */
export async function issuePrepayInvoice(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/orders/${orderId}`).replace(/#.*$/, "");
  const back = `${ret}#prepay`;
  const then = str(formData, "then");
  let invoiceId = "";
  let msg = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "受注が見つかりません。");
    if (!canConfirmSales(user, o.storeId)) fail(back, "この案件の請求書の発行は、担当店舗の社員・本部・管理者が行えます。");
    const block = prepayIssueBlock(db, o);
    if (block) fail(back, block);
    const issueDate = str(formData, "issueDate") || toDateKey(new Date());
    if (!isDateKey(issueDate)) fail(back, "請求書の発行日を正しく入れてください。");
    const later = laterDeliveryBlock(o, issueDate, str(formData, "confirmLaterDelivery"));
    if (later) fail(back, later);
    const dueDate = str(formData, "dueDate");
    if (!isDateKey(dueDate)) fail(back, "お支払期限を入れてください。");
    if (dueDate < issueDate) fail(back, "お支払期限は、請求書の発行日以降の日付にしてください。");
    const customer = db.customers.find((c) => c.id === o.customerId);
    const now = nowIso();
    if (!isPrepayOrder(db, o)) {
      const before = orderPaymentMethods(db, o);
      const next = withPrepayMethod(before);
      const base: SiteInfo = { ...(o.siteInfo ?? (o.quoteId ? db.quotes.find((q) => q.id === o.quoteId)?.siteInfo : undefined) ?? {}) };
      delete base.paymentMethod;
      o.siteInfo = { ...base, paymentMethods: next, updatedBy: user.id, updatedAt: now };
      syncHandoverMemo(db, o);
      addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: "支払い方法に「前払い」を追加 (前払いの請求書の発行)", storeId: o.storeId, changes: [{ field: "支払い方法", before: before.join("・"), after: next.join("・") }] });
    }
    const via: Channel = CHANNEL_OF_SEND_BY[sendByOf(customer).by];
    invoiceId = buildOrderInvoice(db, user, o, { issueDate, dueDays: daysBetween(issueDate, dueDate), sentVia: via, notes: str(formData, "notes").slice(0, 200) || undefined, title: str(formData, "title") || undefined, note: "前払いの請求書", prepay: true });
    const inv = db.invoices.find((i) => i.id === invoiceId)!;
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "note", body: `前払いの請求書 ${inv.number} を発行 (支払期限 ${fmtDate(dueDate)})` });
    msg = `前払いの請求書 ${inv.number} を発行しました (支払期限 ${fmtDate(dueDate)})。`;
  });
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/invoices");
  revalidatePath("/invoices/today");
  revalidatePath("/cases");
  redirect(withMsg(then === "send" ? docSendHref({ kind: "invoice", id: invoiceId }, undefined, back) : back, then === "send" ? `${msg}送る方法を選んで、内容を確かめてから送ってください。` : msg));
}
