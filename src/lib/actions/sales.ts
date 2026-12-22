"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { canConfirmSales } from "@/lib/auth/permissions";
import { CHANNEL_LABEL } from "@/lib/constants";
import { isDateKey } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";
import { closedReason } from "@/lib/mgmt/close";
import { isBatchInvoice, liveInvoicesOfOrder, settleInvoiceOrders, usesBatchBilling } from "@/lib/billing";
import { titleFromItems } from "@/lib/doc-title";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { buildOrderInvoice } from "@/lib/invoice-issue";
import { documentSettings } from "@/lib/doc-settings";
import { applyStaffAndPosting } from "@/lib/order-staff-save";
import { applyTatamiChoices } from "@/lib/mgmt/tatami-save";
import { postingNeeded } from "@/lib/sales-ready";
import { amendMessage, amendOrderQuote, parseSalesItems, salesConfirmed } from "@/lib/sales-lines";
import { changeSalesDate, salesDateMessage } from "@/lib/sales-date";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { caseBrandOf, NO_BRAND, setCaseBrand } from "@/lib/customer-brands";
import { laterDeliveryBlock } from "@/lib/later-delivery";

/** 知らせの文の日付: 今年は 12/03、ほかの年は 2027/01/05 (年の選び間違いに気づけるように) */
const md = (d: string) => (d.slice(0, 4) === toDateKey(new Date()).slice(0, 4) ? d.slice(5).replace("-", "/") : d.replaceAll("-", "/"));

/**
 * 売上確定・請求書発行 (お客様のご要望 2026-11-27「■1」。画面は /orders/<ID>/sales。予定表の小さな画面・受注の画面の帳票のボタンから)
 * ------------------------------------------------------------
 * 1 回の送信で: 施工内容 → 明細・金額 (見積の新しい版。src/lib/sales-lines.ts) → 作業の担当・ポスティング (src/lib/order-staff-save.ts) を保存し、
 * intent = confirm なら売上確定 (施工完了 = 売上計上日) と請求書の発行 (まとめ請求のお客様は締め日にまとめるので発行しない) をする。
 * intent = save は確定せずに保存 (確定のあとの修正もこれ)。確定のあとの明細・金額の修正は、一般社員は店長の承認、店長・管理者は承認なし
 * (承認されると受注・請求書 (入金前・案件ごと)・経営の集計に反映。作業の担当・ポスティングは作業日報・インセンティブに反映)
 *
 * 売上日と請求書の発行日 (お客様のご要望 2026-12-02「売上日は任意の日付・請求書の作成日と売上日を別々に・売上確定のあとも売上日を修正」):
 * - 売上確定: salesDate = 売上日 (売上計上日。今日より先・前の日付も可。施工完了日も同じ日)、issueDate = 請求書の発行日 (どちらも空なら今日。互いに関係なく決められる)
 * - 売上確定のあと: salesDate が今の売上日と違えば売上日の変更 (src/lib/sales-date.ts の changeSalesDate)。
 *   お客様のご指示 2026-12-02 夜: 管理者・店長・一般社員とも承認なしでその場で反映・変更履歴に残すだけ (通知なし)・月次確定した月は直せない。
 *   画面の「売上日」の欄は別のフォーム (changeOrderSalesDate。「売上日を保存」) で、この関数を通らない: この関数は入金済みの案件と、
 *   作業の担当が未確定の以前の受注の保存を断るため。ここの salesDate の処理は、開いたままの以前の画面からの送信のために残す
 */
export async function saveSales(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "");
  const page = `/orders/${orderId}/sales`;
  // 入れた売上日・請求書の発行日は、断られて戻ったとき (担当者・ポスティングの未入力など) も画面に残す。
  // 今日の日付に戻ると、気づかずに今日の売上として確定してしまう (売上確定の前の画面だけが読む)
  const qs = new URLSearchParams();
  if (ret) qs.set("returnTo", ret);
  for (const k of ["salesDate", "issueDate"]) if (isDateKey(str(formData, k))) qs.set(k, str(formData, k));
  const query = qs.toString();
  const back = query ? `${page}?${query}` : page;
  // confirm = 売上確定 (と請求書の発行) / invoice = 売上確定済みで請求書がない受注の請求書の発行 / save = 確定せずに保存・確定のあとの修正
  const intentRaw = str(formData, "intent");
  const intent = intentRaw === "confirm" ? "confirm" : intentRaw === "invoice" ? "invoice" : "save";
  const approvalIds: string[] = [];
  let msg = "";
  let confirmedNow = false;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "受注が見つかりません。");
    if (!canConfirmSales(user, o.storeId)) fail(back, "この案件の売上確定・請求書の発行は、担当店舗の社員・本部・管理者が行えます。");
    if (o.status === "cancelled") fail(back, "キャンセルした受注は売上にできません。");
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    const wasConfirmed = salesConfirmed(o);
    if (intent === "confirm") {
      if (wasConfirmed) fail(back, "すでに売上確定済みです。直すときは内容を変えて「修正を保存」を押してください。");
      if (!["confirmed", "scheduled", "in_progress"].includes(o.status)) fail(back, o.status === "pending_approval" || o.status === "returned" ? "契約の承認のあとに売上確定できます。" : "この状態の案件は売上確定できません。");
    }
    const now = nowIso();
    const done: string[] = [];

    // 施工内容
    if (formData.has("workDetails")) {
      const next = str(formData, "workDetails").slice(0, 2000);
      const before = o.workDetails ?? "";
      if (next !== before) {
        o.workDetails = next || undefined;
        o.updatedAt = now;
        addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `施工内容を${wasConfirmed ? "修正 (売上確定のあと)" : "変更"} (売上確定・請求書発行の画面)`, storeId: o.storeId, changes: [{ field: "workDetails", before: before || null, after: next || null }] });
        done.push("施工内容");
      }
    }

    // 件名 (受注と請求書に印字する件名。空欄なら見積の明細から。お客様のご要望 2026-11-30「件名を任意に変更できるように」)
    if (formData.has("title")) {
      const quote = o.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
      const next = (str(formData, "title") || titleFromItems(quote?.items) || o.title).slice(0, 120);
      let changed = false;
      if (next !== o.title) {
        addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `件名を変更: ${o.title} → ${next} (売上確定・請求書発行の画面)`, storeId: o.storeId, changes: [{ field: "title", before: o.title, after: next }] });
        o.title = next;
        o.updatedAt = now;
        changed = true;
      }
      for (const inv of liveInvoicesOfOrder(db.invoices, o)) {
        if (inv.status === "paid" || isBatchInvoice(inv) || (inv.title ?? "") === next) continue;
        addAudit(db, { userId: user.id, action: "update", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `件名を変更: ${inv.title ?? "-"} → ${next} (売上確定・請求書発行の画面)`, storeId: inv.storeId, changes: [{ field: "title", before: inv.title ?? null, after: next }] });
        inv.title = next;
        inv.updatedAt = now;
        changed = true;
      }
      if (changed) done.push("件名");
    }

    // 請求書に明記する事業名 (事業名を登録した会社の案件だけ。お客様のご要望 2026-12-03「■1」。src/lib/customer-brands.ts)
    if (formData.has("caseBrand")) {
      const info = caseBrandOf(db, o.id);
      const raw = str(formData, "caseBrand");
      const value = raw === "auto" ? "" : raw;
      const now0 = info.source === "chosen" ? (info.brand ?? NO_BRAND) : "";
      if (info.brands.length && value !== now0 && (!value || value === NO_BRAND || info.brands.some((b) => b.name === value))) {
        const r = setCaseBrand(db, o.id, value, { by: user.id, at: now });
        addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `請求書などに明記する事業名: ${r.before ?? "なし"} → ${r.after ?? "なし"} (売上確定・請求書発行の画面)`, storeId: o.storeId, changes: [{ field: "brand", before: r.before ?? null, after: r.after ?? null }] });
        done.push("事業名");
      }
    }

    // 明細・金額 (見積から作った受注。見積の新しい版として残す)
    let pending = false;
    const q = o.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
    if (q && str(formData, "linesSent") === "1") {
      const items = parseSalesItems(db, str(formData, "items"), q, back);
      const discountRaw = str(formData, "discount").replace(/[,¥\s]/g, "");
      const discount = discountRaw ? Number(discountRaw) : q.discount;
      if (!Number.isFinite(discount) || discount < 0) fail(back, "値引きの金額を正しく入れてください。");
      const r = amendOrderQuote(db, user, o, q, { items, discount }, str(formData, "reason").slice(0, 200), back);
      if (r.state !== "same") {
        approvalIds.push(r.approvalId);
        if (r.state === "pending") pending = true;
        done.push(amendMessage(r));
      }
    }

    // 作業の担当・ポスティング (売上確定のときと、確定のあとの修正はそろっていなければ断る)
    applyStaffAndPosting(db, user, o, formData, back, { require: intent === "confirm" || wasConfirmed, confirm: true, note: "(売上確定・請求書発行の画面)" });
    // ポスティングは個人のお客様の案件だけ (お客様のご連絡 2026-11-27)
    const staffWord = postingNeeded(db, o) ? "担当者・ポスティング" : "担当者";

    // 畳の材料 (縁の品番・畳床。お客様のご要望 2026-12-06): 売上確定のときは欄がそろうまで断る。
    // 原価表にない縁・畳床・明細の銘柄は「原価未設定」として本部・管理者に知らせる (src/lib/mgmt/tatami-save.ts)
    const typedDate = [str(formData, "salesDate"), str(formData, "completedAt")].find(isDateKey);
    const tmDate = intent === "confirm" ? (typedDate ?? toDateKey(new Date())) : (o.salesDate ?? toDateKey(new Date()));
    const tm = applyTatamiChoices(db, user, o, formData, back, { require: intent === "confirm" && !pending, date: tmDate, note: "(売上確定・請求書発行の画面)" });
    if (tm.changed) done.push("畳の材料 (縁の品番・畳床) を保存しました。");
    if (tm.added) done.push("原価表にない材料は、本部・管理者に原価の設定を依頼しました。");

    // 売上日 (売上計上日) の修正: 売上確定のあとだけ (確定のときは下で決める)。売上の集計・月次の集計は売上日で数えるので、反映と同時に変わる
    if (wasConfirmed && str(formData, "salesDate")) {
      const r = changeSalesDate(db, user, o, str(formData, "salesDate"), str(formData, "salesDateReason").slice(0, 200), back);
      if (r.state !== "same") done.push(salesDateMessage(r));
    }

    // 請求書の発行日 (請求書に印字する日付。売上日とは別に決められる。空なら今日)
    const issueDate = str(formData, "issueDate") || toDateKey(new Date());
    if (intent !== "save" && !isDateKey(issueDate)) fail(back, "請求書の発行日を正しく入れてください。");

    if (intent === "invoice") {
      const later = laterDeliveryBlock(o, issueDate, str(formData, "confirmLaterDelivery"));
      if (later) fail(back, later);
      if (o.status !== "completed") fail(back, "売上確定済みで請求書のない案件の請求書を発行します。");
      if (liveInvoicesOfOrder(db.invoices, o).length) fail(back, "すでに請求書が発行されています。");
      if (pending) fail(back, "明細・金額の修正が承認待ちです。承認のあとに請求書を発行してください。");
      const customer = db.customers.find((c) => c.id === o.customerId);
      if (usesBatchBilling(customer)) fail(back, "まとめ請求のお客様です。この案件だけ請求書を発行するときは、受注の画面の「この案件だけ請求書を発行する」から発行してください。");
      const settings = documentSettings(db);
      const id = buildOrderInvoice(db, user, o, { issueDate, dueDays: customer?.type === "corporate" ? Math.max(settings.paymentDays, 30) : 14, sentVia: choice(formData, "sentVia", CHANNEL_LABEL, "visit"), note: "売上確定・請求書発行の画面" });
      msg = `${done.length ? `${done.join(" ")} ` : ""}請求書 ${db.invoices.find((i) => i.id === id)?.number ?? ""} を発行しました (発行日 ${md(issueDate)})。「請求書」から確認・印刷できます。`;
      confirmedNow = true;
      return;
    }

    if (intent === "confirm") {
      if (pending) {
        msg = `${done.join(" ")} 承認されたら、もう一度「売上確定・請求書発行」を押してください (${staffWord}・施工内容は保存しました)。`;
        return;
      }
      // 売上日 (売上計上日)。以前の項目名 completedAt (施工完了日 = 売上計上日) も受ける
      const date = str(formData, "salesDate") || str(formData, "completedAt") || toDateKey(new Date());
      if (!isDateKey(date)) fail(back, "売上日を正しく入れてください。");
      const closed = closedReason(db, date, "売上確定 (施工完了)");
      if (closed) fail(back, closed);
      const live = liveInvoicesOfOrder(db.invoices, o);
      const customerForIssue = db.customers.find((c) => c.id === o.customerId);
      if (!live.length && !usesBatchBilling(customerForIssue)) {
        const later = laterDeliveryBlock(o, issueDate, str(formData, "confirmLaterDelivery"));
        if (later) fail(back, later);
      }
      o.status = live.length ? "invoiced" : "completed";
      // 前払いの案件 (売上確定の前に入金が済んだ請求書): ここで「入金済」にする (お客様のご要望 2026-12-14「■10」)
      for (const inv of live) settleInvoiceOrders(db, inv, now);
      o.completedAt = date;
      o.salesDate = date;
      o.updatedAt = now;
      o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "complete", body: str(formData, "body") || "施工完了。売上確定・請求書発行の画面で確定。" });
      addAudit(db, { userId: user.id, action: "status", entity: "order", entityId: o.id, entityLabel: o.number, summary: `売上確定 (施工完了。売上日 ${date} / ¥${o.total.toLocaleString("ja-JP")})`, storeId: o.storeId });
      confirmedNow = true;
      const customer = db.customers.find((c) => c.id === o.customerId);
      if (usesBatchBilling(customer) && !live.length) {
        msg = `売上を確定しました (売上日 ${md(date)})。このお客様はまとめ請求のため、請求書は締め日にまとめて発行します。`;
      } else if (live.length) {
        msg = `売上を確定しました (売上日 ${md(date)})。請求書 ${live[0].number} (発行日 ${md(live[0].issueDate)}) は発行済みです${live[0].status === "paid" ? " (ご入金済み)" : ""}。「請求書」から確認・印刷できます。`;
      } else {
        const settings = documentSettings(db);
        const dueRaw = Number(str(formData, "dueDays"));
        const dueDays = Number.isFinite(dueRaw) && dueRaw > 0 && dueRaw <= 180 ? Math.round(dueRaw) : customer?.type === "corporate" ? Math.max(settings.paymentDays, 30) : 14;
        const sentVia = choice(formData, "sentVia", CHANNEL_LABEL, "visit");
        const id = buildOrderInvoice(db, user, o, { issueDate, dueDays, sentVia, notes: str(formData, "notes").slice(0, 200) || undefined, note: "売上確定・請求書発行の画面" });
        const number = db.invoices.find((i) => i.id === id)?.number ?? "";
        msg = `売上を確定し、請求書 ${number} を発行しました (売上日 ${md(date)}・請求書の発行日 ${md(issueDate)})。「請求書」から確認・印刷できます。`;
      }
      if (done.length) msg = `${done.join(" ")} ${msg}`;
      return;
    }
    msg = [...done.map((d) => (d === "施工内容" ? "施工内容を保存しました。" : d)), `作業の${staffWord === "担当者" ? "担当" : "担当・ポスティング"}を保存しました。`].join(" ");
  });
  await notifyNewApprovals(approvalIds, user.id);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(page);
  revalidatePath("/invoices");
  revalidatePath("/work-reports");
  revalidatePath("/kpi");
  revalidatePath("/schedule");
  // 予定表の小さな画面から開いたときは、確定のあとその画面に戻る (ボタンが「請求書」に変わる)
  redirect(withMsg(confirmedNow && ret ? ret : back, msg));
}

/**
 * 売上日 (売上計上日) だけを直す (お客様のご指示 2026-12-02 夜「入金済みの案件も含め、その場で修正内容が反映されるように」)。
 * 入金済み・全処理完了の案件は、ほかの内容 (明細・担当者など) は管理者だけが変えられる (completedCaseLock) ので、売上日だけをこの操作で直す。
 * できる人 = この案件の売上確定ができる人 (担当店舗の社員・本部・管理者)。承認なし・通知なし・変更履歴に残す。月次確定した月は直せない (src/lib/sales-date.ts)
 */
export async function changeOrderSalesDate(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "");
  const page = `/orders/${orderId}/sales`;
  const back = ret ? `${page}?returnTo=${encodeURIComponent(ret)}` : page;
  let msg = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "受注が見つかりません。");
    if (!canConfirmSales(user, o.storeId)) fail(back, "この案件の売上日の修正は、担当店舗の社員・本部・管理者が行えます。");
    if (o.status === "cancelled") fail(back, "キャンセルした受注は売上日を直せません。");
    if (!salesConfirmed(o)) fail(back, "売上確定のあとに売上日を直せます。");
    const r = changeSalesDate(db, user, o, str(formData, "salesDate"), str(formData, "salesDateReason").slice(0, 200), back);
    msg = r.state === "same" ? "売上日は変わっていません。" : salesDateMessage(r);
  });
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(page);
  revalidatePath("/invoices");
  revalidatePath("/kpi");
  redirect(withMsg(back, msg));
}
