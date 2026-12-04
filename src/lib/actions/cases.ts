"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { Order, PaymentMethod, Quote, SiteInfo } from "@/lib/db/types";
import { syncHandoverMemo } from "@/lib/db/schedule";
import { approverRole, canManageFinance, canSettlePayments, isManagerOrAbove } from "@/lib/auth/permissions";
import { applyCaseDelete, caseChangeRule, caseDeletePlan, pendingCaseDelete } from "@/lib/case-delete";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { settlePayments } from "@/lib/payments";
import { toDateKey } from "@/lib/format";
import { netAmount } from "@/lib/quote-calc";
import { SITE_FIELDS, SITE_PANEL_KEYS, siteInfoFromForm, siteInfoLines, toSiteInfo } from "@/lib/site-info";
import { caseSiteInfo, caseSiteRecords, siteTarget } from "@/lib/case-panel";
import { PLANNED_PAYMENT_LABEL, caseIndex, orderCase } from "@/lib/case-status";
import { postCash } from "@/lib/cashbook";
import { awaitsSettlement } from "@/lib/payment-status";
import { completedCaseLock, completedLockMessage, quoteCompletedLock } from "@/lib/case-access";
import { assertCaseStore, assertStore, choice, fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { isBatchInvoice } from "@/lib/billing";
import { invoiceTitleOf } from "@/lib/doc-title-sync";
import { applyOrderHolds } from "@/lib/cashless/ops";

/* ------------------------------------------------------------------ */
/* 現場情報・引継ぎ事項 (見積・受注)                                     */
/* ------------------------------------------------------------------ */

export async function updateSiteInfo(target: "quote" | "order", id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/${target === "quote" ? "quotes" : "orders"}/${id}`);
  const next = siteInfoFromForm(formData);
  await mutate((db) => {
    const rec = target === "quote" ? db.quotes.find((x) => x.id === id) : db.orders.find((x) => x.id === id);
    if (!rec) fail(back, "記録が見つかりません。");
    // 店長はほかの店舗の見積・受注も変更できる (permissions.ts の canEditCaseStore)
    assertCaseStore(user, rec.storeId, back);
    const lock = target === "quote" ? quoteCompletedLock(db, user, rec as Quote) : completedCaseLock(db, user, rec as Order);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    const before = new Map(siteInfoLines(rec.siteInfo));
    const after = new Map(siteInfoLines(next));
    const labels = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k));
    if (!labels.length) fail(back, "変更はありませんでした。");
    const now = nowIso();
    rec.siteInfo = next ? ({ ...next, updatedBy: user.id, updatedAt: now } satisfies SiteInfo) : undefined;
    rec.updatedAt = now;
    const changes = labels.map((k) => ({ field: k, before: before.get(k) ?? "", after: after.get(k) ?? "" }));
    if (target === "order") {
      const o = rec as Order;
      o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `現場情報・引継ぎ事項を変更 (${labels.join("・")})` });
      syncHandoverMemo(db, o);
    } else {
      // 受注済みの見積なら、受注の現場情報も合わせる (受注側で書き換えていない項目)
      const o = db.orders.find((x) => x.quoteId === id && x.status !== "cancelled");
      if (o && !o.siteInfo) {
        o.siteInfo = rec.siteInfo;
        syncHandoverMemo(db, o);
      }
    }
    addAudit(db, { userId: user.id, action: "update", entity: target, entityId: id, entityLabel: rec.number, summary: `現場情報・引継ぎ事項を変更 (${labels.join("・")})`, storeId: rec.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/cases");
  redirect(withMsg(back, "現場情報・引継ぎ事項を保存しました。変更は履歴に残り、施工の予定のメモにも反映されます。"));
}

/**
 * 予定表の小さな画面の「現場情報」を直す (お客様のご要望 2026-11-28「■4」: 手書き見積書の読み取りを手で修正・追記)。
 * recordId = 案件のどの記録でも。案件の現場情報 (受注 > 見積 > 問い合わせ。src/lib/case-panel.ts) を初期値に、画面の項目 (SITE_PANEL_KEYS) だけを置き換えて、
 * 一番進んだ記録 (受注 → 見積 → 問い合わせ) に保存する。サイズ・襖紙・媒体・引取 / 納品日時はそのまま残す
 */
export async function saveCaseSiteInfo(recordId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/schedule");
  let msg = "";
  await mutate((db) => {
    const r = caseSiteRecords(db, recordId);
    const target = siteTarget(r);
    if (!target) fail(back, "案件が見つかりません。");
    assertCaseStore(user, target.rec.storeId, back);
    if (target.type === "order") {
      const lock = completedCaseLock(db, user, target.rec as Order);
      if (lock.locked) fail(back, completedLockMessage(lock.reason));
    }
    const merged = caseSiteInfo(r);
    const raw: Record<string, unknown> = { ...(merged ?? {}) };
    delete raw.paymentMethod;
    for (const f of SITE_FIELDS) {
      if (!(SITE_PANEL_KEYS as readonly string[]).includes(f.key)) continue;
      raw[f.key] = f.type === "multi" ? formData.getAll(`si_${f.key}`).map(String) : String(formData.get(`si_${f.key}`) ?? "");
    }
    const next = toSiteInfo(raw);
    const before = new Map(siteInfoLines(target.rec.siteInfo ?? merged));
    const after = new Map(siteInfoLines(next));
    const labels = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k));
    if (!labels.length) fail(back, "変更はありませんでした。");
    const now = nowIso();
    target.rec.siteInfo = next ? ({ ...next, updatedBy: user.id, updatedAt: now } satisfies SiteInfo) : undefined;
    target.rec.updatedAt = now;
    if (target.type === "order") {
      const o = target.rec as Order;
      o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `現場情報を変更 (${labels.join("・")})` });
      syncHandoverMemo(db, o);
    }
    addAudit(db, { userId: user.id, action: "update", entity: target.type, entityId: target.rec.id, entityLabel: target.rec.number, summary: `現場情報を変更 (${labels.join("・")})`, storeId: target.rec.storeId, changes: labels.map((k) => ({ field: k, before: before.get(k) ?? "", after: after.get(k) ?? "" })) });
    msg = `現場情報を保存しました (${labels.join("・")})。`;
  });
  revalidatePath("/schedule");
  revalidatePath("/cases");
  redirect(withMsg(back, msg));
}

/**
 * 案件の削除 (お客様のご要望 2026-11-28「■1」。src/lib/case-delete.ts)。案件の画面の「この案件を削除」から (確認と理由つき)。
 * 見積・受注のある案件は管理者の承認、問い合わせだけの案件は店長 (本部・管理者) はすぐに・一般社員は店長の承認。記録は残し、一覧・集計に出さない
 */
export async function deleteCase(recordId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/cases/${recordId}`);
  const reason = [str(formData, "reasonChoice"), str(formData, "reason")].filter(Boolean).join(" / ").slice(0, 200);
  if (!reason) fail(ret, "削除の理由を選んでください (例: 誤って登録)。");
  let msg = "";
  let approvalId = "";
  let after = ret;
  await mutate((db) => {
    const plan = caseDeletePlan(db, recordId);
    if (!plan) fail(ret, "案件が見つかりません。");
    if (plan.blocker) fail(ret, plan.blocker);
    const sales = plan.quotes.length + plan.orders.length > 0;
    const rule = caseChangeRule(user, plan.storeId, sales);
    if (rule.mode === "denied") fail(ret, rule.reason);
    const now = nowIso();
    const what = [plan.inquiries.length && `問い合わせ ${plan.inquiries.length} 件`, plan.quotes.length && `見積 ${plan.quotes.length} 件`, plan.orders.length && `受注 ${plan.orders.length} 件`, plan.events && `予定 ${plan.events} 件`].filter(Boolean).join("・");
    if (rule.mode === "direct") {
      applyCaseDelete(db, plan, { by: user.id, at: now, reason, actor: user.id }, (x) =>
        addAudit(db, { userId: user.id, action: "delete", entity: x.entity, entityId: x.id, entityLabel: x.label, summary: `${x.summary} (理由: ${reason})`, storeId: x.storeId, changes: [{ field: "status", before: x.before, after: "削除済み" }] }),
      );
      msg = `案件 ${plan.number} を削除しました (${what})。一覧・集計には出ません。変更履歴に残ります。`;
      after = plan.customerId ? `/customers/${plan.customerId}` : "/cases";
      return;
    }
    if (pendingCaseDelete(db, plan.caseId)) fail(ret, "この案件はすでに削除を申請しています (承認待ち)。");
    const role = rule.role === "admin" ? "admin" : approverRole(db.users, plan.storeId, false, user.id);
    approvalId = newId("ap");
    db.approvals.push({ id: approvalId, type: "case_delete", targetId: plan.caseId, title: `案件 ${plan.number} の削除 (${what})`, amount: 0, storeId: plan.storeId, requestedBy: user.id, requiredRole: role, status: "pending", requestComment: reason, createdAt: now });
    addAudit(db, { userId: user.id, action: "submit", entity: plan.orders[0] ? "order" : plan.quotes[0] ? "quote" : "inquiry", entityId: plan.caseId, entityLabel: plan.number, summary: `案件 ${plan.number} の削除を申請 (${what} · 理由: ${reason})`, storeId: plan.storeId });
    msg = `案件 ${plan.number} の削除を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると削除されます。`;
  });
  if (approvalId) await notifyNewApprovals([approvalId], user.id);
  revalidatePath("/", "layout");
  redirect(withMsg(after, msg));
}

/* ------------------------------------------------------------------ */
/* 案件の状態 (仕様・日程・請求の要否・入金の予定方法)                     */
/* ------------------------------------------------------------------ */

const PLANNED = Object.keys(PLANNED_PAYMENT_LABEL);

export async function updateCaseStatus(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${orderId}`;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "案件が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    const before = { spec: o.specStatus ?? "fixed", specNote: o.specNote ?? "", schedule: o.scheduleStatus ?? "", billing: o.billing ?? "auto", planned: o.plannedPayment ?? "" };
    const spec = str(formData, "specStatus") === "pending" ? "pending" : "fixed";
    o.specStatus = spec;
    o.specNote = spec === "pending" ? str(formData, "specNote") || undefined : undefined;
    if (spec === "pending" && !o.specNote) fail(back, "未確定の仕様の内容を入力してください (例: 襖紙の柄をお客様が検討中)。");
    o.scheduleStatus = str(formData, "scheduleStatus") === "adjusting" && !o.scheduledStart ? "adjusting" : undefined;
    const billing = str(formData, "billing");
    o.billing = billing === "required" || billing === "not_required" ? billing : undefined;
    const planned = str(formData, "plannedPayment");
    o.plannedPayment = PLANNED.includes(planned) ? planned : undefined;
    const after = { spec: o.specStatus ?? "fixed", specNote: o.specNote ?? "", schedule: o.scheduleStatus ?? "", billing: o.billing ?? "auto", planned: o.plannedPayment ?? "" };
    const LABEL: Record<string, string> = { spec: "仕様", specNote: "未確定の仕様", schedule: "工事日程", billing: "請求書の要否", planned: "入金の予定方法" };
    const changes = (Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]).map((k) => ({ field: LABEL[k], before: before[k], after: after[k] }));
    if (!changes.length) fail(back, "変更はありませんでした。");
    const now = nowIso();
    o.updatedAt = now;
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `案件の状態を変更 (${changes.map((c) => c.field).join("・")})${o.specNote ? `\n未確定の仕様: ${o.specNote}` : ""}` });
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `案件の状態を変更 (${changes.map((c) => c.field).join("・")})`, storeId: o.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/cases");
  redirect(withMsg(back, "案件の状態を保存しました。"));
}

/** 全処理完了 (請求・入金・その他の事務処理まで済んだ)。残っている処理があるときは理由が必要 */
export async function closeCase(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${orderId}`;
  if (!canManageFinance(user) && !isManagerOrAbove(user)) fail(back, "全処理完了の登録は店長・本部スタッフ・管理者が行います。");
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "案件が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (!["completed", "invoiced", "paid"].includes(o.status)) fail(back, "工事完了後に登録できます。");
    if (o.closedAt) fail(back, "すでに全処理完了になっています。");
    const row = orderCase(o, caseIndex(db), toDateKey(new Date()));
    const left = row.tasks.filter((t) => t !== "全処理完了の登録");
    const reason = str(formData, "reason");
    if (left.length && !reason) fail(back, `残っている処理があります (${left.join("・")})。このまま完了にする場合は理由を入力してください。`);
    const now = nowIso();
    o.closedAt = now;
    o.closedBy = user.id;
    o.updatedAt = now;
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "complete", body: `案件の全処理を完了${reason ? ` (${reason})` : ""}` });
    addAudit(db, { userId: user.id, action: "status", entity: "order", entityId: o.id, entityLabel: o.number, summary: `案件の全処理を完了${left.length ? ` (残っていた処理: ${left.join("・")} / 理由: ${reason})` : ""}`, storeId: o.storeId });
  });
  revalidatePath(back);
  revalidatePath("/cases");
  redirect(withMsg(back, "案件を全処理完了にしました。"));
}

export async function reopenCase(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${orderId}`;
  if (!canManageFinance(user) && !isManagerOrAbove(user)) fail(back, "店長・本部スタッフ・管理者が行います。");
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "案件が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (!o.closedAt) fail(back, "全処理完了になっていません。");
    o.closedAt = undefined;
    o.closedBy = undefined;
    o.updatedAt = nowIso();
    o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "change", body: `全処理完了を取り消し (${str(formData, "reason") || "理由未記入"})` });
    addAudit(db, { userId: user.id, action: "status", entity: "order", entityId: o.id, entityLabel: o.number, summary: `全処理完了を取り消し (${str(formData, "reason") || "理由未記入"})`, storeId: o.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, "全処理完了を取り消しました。"));
}

/**
 * 納品時の集金・決済を記録 (請求書の送付が不要な案件)。
 * 入金の記録は請求書に付けるため、請求書がなければ社内用に発行してから入金を登録する
 */
export async function recordCollection(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${orderId}`;
  const amount = numField(formData, "amount");
  const method = choice(formData, "method", PAYMENT_METHOD_LABEL, "cash") as PaymentMethod;
  const date = str(formData, "date") || toDateKey(new Date());
  if (amount <= 0) fail(back, "金額を入力してください。");
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail("/orders", "案件が見つかりません。");
    // 集金・入金の記録 (請求書を作る) はその店舗の社員 (canAccessStore。店長もほかの店舗の入金は記録しない)
    assertStore(user, o.storeId, back);
    if (!["completed", "invoiced", "paid"].includes(o.status)) fail(back, "施工完了を登録してから集金を記録してください。");
    const now = nowIso();
    let inv = db.invoices.find((i) => i.id === o.invoiceId && i.status !== "void");
    if (inv && isBatchInvoice(inv)) fail(back, `この案件はまとめ請求書 ${inv.number} で請求しています。入金は請求書の画面で登録してください。`);
    if (!inv) {
      const q = db.quotes.find((x) => x.id === o.quoteId);
      const net = q && q.total === o.total ? netAmount(q) : Math.round(o.total / 1.1);
      const id = newId("inv");
      db.invoices.push({
        id,
        number: nextNumber(db, "INV", db.invoices, date),
        orderId: o.id,
        customerId: o.customerId,
        storeId: o.storeId,
        issueDate: date,
        dueDate: date,
        subtotal: net,
        tax: o.total - net,
        total: o.total,
        paidAmount: 0,
        status: "issued",
        sentVia: "visit",
        title: invoiceTitleOf(db, o),
        items: q && q.total === o.total ? q.items.map((i) => ({ ...i })) : [{ id: newId("qi"), name: invoiceTitleOf(db, o), qty: 1, unit: "式", unitPrice: net, amount: net }],
        taxIncluded: q && q.total === o.total ? q.taxIncluded : undefined,
        taxExempt: q && q.total === o.total ? q.taxExempt : undefined,
        notes: "納品時に集金 (請求書の送付なし)",
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      });
      inv = db.invoices[db.invoices.length - 1];
      o.invoiceId = id;
      if (o.billing === undefined) o.billing = "not_required";
      addAudit(db, { userId: user.id, action: "create", entity: "invoice", entityId: id, entityLabel: inv.number, summary: "納品時の集金のため請求書 (社内用) を発行", storeId: o.storeId });
    }
    const remaining = inv.total - inv.paidAmount;
    if (amount > remaining) fail(back, `金額が残高 (¥${remaining.toLocaleString("ja-JP")}) を超えています。`);
    const paymentId = newId("pay");
    db.payments.push({ id: paymentId, invoiceId: inv.id, date, amount, method, memo: str(formData, "memo") || "納品時に集金・決済", recordedBy: user.id, createdAt: now });
    // 現金の集金は店舗の現金出納帳に記帳する
    if (method === "cash") {
      postCash(db, { storeId: o.storeId, date, direction: "in", amount, account: "売掛金回収 (現金入金)", counterparty: db.customers.find((c) => c.id === o.customerId)?.name, description: `${inv.number} 納品時の集金`, source: "payment", sourceId: paymentId, userId: user.id });
    }
    inv.paidAmount += amount;
    inv.status = inv.paidAmount >= inv.total ? "paid" : "partially_paid";
    inv.updatedAt = now;
    o.status = inv.status === "paid" ? "paid" : "invoiced";
    o.updatedAt = now;
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "note", body: `納品時に ${PAYMENT_METHOD_LABEL[method]} で ¥${amount.toLocaleString("ja-JP")} を受領${method === "card" || method === "paypay" ? " (決済会社からの入金待ち)" : ""}` });
    addAudit(db, { userId: user.id, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `納品時の集金を記録 (¥${amount.toLocaleString("ja-JP")} / ${PAYMENT_METHOD_LABEL[method]})`, storeId: o.storeId });
    // 請求書の発行の前に予約した PayPay の決済・カードの控え: 同じ額の入金の記録 (いま記録した集金) とひも付け、ほかは残りの範囲で入金として記録する
    applyOrderHolds(db, now, [o.id]);
  });
  revalidatePath(back);
  revalidatePath("/cases");
  revalidatePath("/invoices");
  redirect(withMsg(back, method === "card" || method === "paypay" ? "受領を記録しました。決済会社からの入金を確認したら、請求の画面で「入金を確認」を押してください。" : "集金を記録しました。"));
}

/** カード・電子決済の入金 (決済会社からの振込) を確認 */
export async function settlePayment(paymentId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/invoices");
  let voucher = false;
  await mutate((db) => {
    const p = db.payments.find((x) => x.id === paymentId);
    if (!p) fail(back, "入金の記録が見つかりません。");
    const inv = db.invoices.find((i) => i.id === p.invoiceId);
    if (!inv) fail(back, "請求書が見つかりません。");
    assertStore(user, inv.storeId, back);
    // まとめての消込 (finance の settlePaymentsBulk) と同じ: 決済会社・商品券の入金の確認は店長・本部・管理者
    if (!canSettlePayments(user, inv.storeId)) fail(back, "決済会社からの入金・商品券の換金の確認は、店長・本部・管理者が行います。");
    if (p.settledOn) fail(back, "すでに入金を確認しています。");
    if (!awaitsSettlement(p)) fail(back, "この入金は、決済会社からの入金・換金を待つ入金ではありません。");
    const on = str(formData, "settledOn");
    if (on && !/^\d{4}-\d{2}-\d{2}$/.test(on)) fail(back, "入金を確認した日を正しく入れてください。");
    voucher = p.method === "voucher";
    // 1 件ずつの確認も、まとめての消込と同じ記録にする (入金の対象額・通帳の入金額・手数料。src/lib/settlements.ts)
    const depRaw = str(formData, "deposit").normalize("NFKC").replace(/[,，円¥\s]/g, "");
    const r = settlePayments(db, user.id, [p.id], on || toDateKey(new Date()), depRaw ? Math.round(Number(depRaw)) : undefined);
    if (r.error) fail(back, r.error);
  });
  revalidatePath(back);
  revalidatePath("/cases");
  redirect(withMsg(back, voucher ? "商品券の換金を確認しました。" : "決済会社からの入金を確認しました。"));
}

/** 見積: お客様と打合せ中 (仕様・金額を調整中) の切り替え */
export async function setQuoteDiscussing(quoteId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/${quoteId}`;
  const on = str(formData, "discussing") === "1";
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === quoteId);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    q.specStatus = on ? "discussing" : undefined;
    q.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: q.id, entityLabel: q.number, summary: on ? "お客様と打合せ中にしました" : "打合せ中を解除しました", storeId: q.storeId });
  });
  revalidatePath(back);
  revalidatePath("/cases");
  redirect(withMsg(back, on ? "「打合せ中」にしました。" : "「打合せ中」を解除しました。"));
}
