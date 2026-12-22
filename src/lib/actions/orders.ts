"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Approval, StoreId } from "@/lib/db/types";
import { AUTO_APPROVAL_NOTE, settleOwnApproval } from "@/lib/approval-decide";
import { toDateKey } from "@/lib/format";
import { CATEGORY_LABEL, CHANNEL_LABEL, PROGRESS_KIND_LABEL } from "@/lib/constants";
import { approverRole, canEditCaseStore, canIssueInvoice, canSeeAllStores, isManagerOrAbove, skipsApproval } from "@/lib/auth/permissions";
import { buildOrderInvoice } from "@/lib/invoice-issue";
import { isBatchInvoice, liveInvoicesOfOrder, settleInvoiceOrders } from "@/lib/billing";
import { quoteNeedsAdmin } from "@/lib/approval-rules";
import { fieldLabel, fieldValue } from "@/lib/field-labels";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { findConflicts, isDateKey, normTime, shortDate, timeLabel, toMinutes } from "@/lib/calendar";
import { orderEditable, removeUpcomingOrderEvents, syncHandoverMemo, syncOrderEvent } from "@/lib/db/schedule";
import { assertCaseStore, assertStore, choice, fail, requireActionUser, str, withMsg } from "./guards";
import { caseSiteEvents, propagateOrderSite, refreshSiteEvents } from "@/lib/maps/store";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { closedReason } from "@/lib/mgmt/close";
import { usesBatchBilling } from "@/lib/billing";
import type { OrderPosting } from "@/lib/db/types";
import { sameWorkStaff, workStaffFromForm } from "@/lib/work-staff";
import { safeReturn } from "./guards";
import { laterDeliveryBlock } from "@/lib/later-delivery";
import { postingFromForm, postingNeeded, roleLabels, salesReadinessOf, undecidedRoles, workStaffNoneFromForm } from "@/lib/sales-ready";
import { applyPosting, applyStaffAndPosting, applyWorkStaff, staffIdsForOrder } from "@/lib/order-staff-save";
import { applyTatamiChoices } from "@/lib/mgmt/tatami-save";
import { amendBlockedByInvoice } from "@/lib/invoice-sync";
import { placeTextOrEmpty } from "@/lib/maps/address";
import { followTitle } from "@/lib/doc-title-sync";
import { titleFromItems } from "@/lib/doc-title";

/** 作業の担当 (現地見積・引取・納品・施工。複数可) を変える (受注の画面の「作業の担当」。お客様のご要望 2026-11-25「④」) */
export async function saveWorkStaff(id: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/orders/${id}#work-staff`);
  let changed = 0;
  let confirm = false;
  let gapsText = "";
  let postingOk = false;
  let withPosting = true;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, ret);
    if (o.status === "cancelled") fail(ret, "キャンセルした受注の担当は変えられません。");
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(ret, completedLockMessage(lock.reason));
    const active = staffIdsForOrder(db, o);
    const base = workStaffFromForm(formData, active);
    const next = { ...base, none: workStaffNoneFromForm(formData).filter((r) => !base[r].length) };
    const gaps = undecidedRoles(next);
    // 作業ごとに担当者か「なし」を決めたら確定 (売上登録・請求書の発行の条件。お客様のご要望 2026-11-27「■3」)
    confirm = !gaps.length;
    const sameStaff = Boolean(o.workStaff && sameWorkStaff(o.workStaff, next) && [...(o.workStaff.none ?? [])].sort().join() === [...next.none].sort().join() && Boolean(o.workStaff.confirmedAt) === confirm);
    const strip = (p?: OrderPosting) => (p ? JSON.stringify({ ...p, updatedAt: "", updatedBy: "" }) : "");
    const prevPosting = strip(o.posting);
    if (!sameStaff) changed = applyWorkStaff(db, user, o, next, { confirm });
    // ポスティングは個人のお客様の案件だけ (お客様のご連絡 2026-11-27)
    const pr = postingNeeded(db, o) ? postingFromForm(formData, active, user.id, nowIso()) : {};
    if (pr.error) fail(ret, pr.error);
    if (pr.posting) applyPosting(db, user, o, pr.posting);
    const postingChanged = Boolean(pr.posting) && strip(pr.posting) !== prevPosting;
    if (sameStaff && !postingChanged) fail(ret, "変更はありませんでした。");
    gapsText = gaps.length ? roleLabels(gaps) : "";
    const ready = salesReadinessOf(db, o);
    postingOk = ready.posting;
    withPosting = ready.postingNeeded;
  });
  revalidatePath(`/orders/${id}`);
  revalidatePath("/kpi");
  revalidatePath("/work-reports");
  const rest = [gapsText ? `${gapsText}の担当者 (いなければ「なし」)` : "", !postingOk ? "ポスティング" : ""].filter(Boolean);
  redirect(withMsg(ret, `作業の担当${withPosting ? "・ポスティング" : ""}を保存しました${changed ? ` (${changed} 件の作業の担当を変更)` : ""}。${confirm ? "作業の担当を確定しました (インセンティブ・経営の集計・作業日報に使います)。" : ""}${rest.length ? `売上登録 (施工完了・請求書の発行) の前に、${rest.join("と")}を登録してください。` : "売上登録・請求書の発行ができます。"}`));
}

/** 施工予定 (施工期間・時間帯・施工担当・現場住所) を設定し、予定表の「施工」の予定と連動させる */
export async function updateOrderSchedule(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  const start = str(formData, "scheduledStart");
  const end = str(formData, "scheduledEnd") || start;
  if (start && !isDateKey(start)) fail(back, "施工開始日を正しく入力してください。");
  if (end && (!isDateKey(end) || end < start)) fail(back, "施工終了日は施工開始日以降の日付にしてください。");
  const allDay = str(formData, "allDay") === "1";
  const startTime = allDay ? undefined : normTime(str(formData, "startTime"));
  const endTime = startTime ? normTime(str(formData, "endTime")) : undefined;
  if (startTime && endTime && toMinutes(endTime) <= toMinutes(startTime)) fail(back, "終了時刻は開始時刻より後にしてください。");
  const workerIds = [...new Set(formData.getAll("workerIds").map(String).filter(Boolean))];

  // 施工担当の予定の重複 (同じ案件の予定は対象外)
  const db0 = getDb();
  const o0 = db0.orders.find((x) => x.id === id);
  if (!o0) fail("/orders", "受注が見つかりません。");
  // 店長はほかの店舗の受注も変更できる (permissions.ts の canEditCaseStore)
  assertCaseStore(user, o0.storeId, back);
  if (!orderEditable(o0)) fail(back, "完了済みの案件は変更できません。");
  if (o0.handovers?.length) fail(back, "この受注は品目ごとの引取・納品の日程で予定表に載せています。「引取・納品の日程」で変更してください。");
  const lock0 = completedCaseLock(db0, user, o0);
  if (lock0.locked) fail(back, completedLockMessage(lock0.reason));
  if (start) {
    const quote = db0.quotes.find((q) => q.id === o0.quoteId);
    const hits = findConflicts(
      { date: start, endDate: end > start ? end : undefined, startTime, endTime, assigneeIds: workerIds.length ? workerIds : o0.workerIds, orderId: o0.id, quoteId: o0.quoteId, inquiryId: quote?.inquiryId },
      db0.schedule,
    );
    if (hits.length && str(formData, "allowOverlap") !== "1") {
      const list = hits.slice(0, 3).map((h) => `${db0.users.find((u) => u.id === h.userId)?.name} さん ${shortDate(h.day)} ${timeLabel(h.event)}「${h.event.title}」`).join("、");
      fail(back, `施工担当の予定が重複しています: ${list}${hits.length > 3 ? ` ほか ${hits.length - 3} 件` : ""}。日程・担当を見直すか「重複を承知で保存する」にチェックしてください。`);
    }
  }

  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    const before = { start: o.scheduledStart, end: o.scheduledEnd, workers: [...o.workerIds] };
    o.scheduledStart = start || undefined;
    o.scheduledEnd = start ? end || start : undefined;
    if (workerIds.length) o.workerIds = workerIds;
    const siteBefore = o.siteAddress;
    const siteEvents = caseSiteEvents(db, [o.quoteId, db.quotes.find((q) => q.id === o.quoteId)?.inquiryId]);
    o.siteAddress = placeTextOrEmpty(str(formData, "siteAddress")) || o.siteAddress;
    if (siteBefore !== o.siteAddress) propagateOrderSite(db, user, o, siteBefore);
    if (siteBefore !== o.siteAddress) refreshSiteEvents(db, user, siteEvents);
    if (o.status === "confirmed" && start) o.status = "scheduled";
    if (o.status === "scheduled" && !start) o.status = "confirmed";
    o.updatedAt = nowIso();
    // 予定表 (施工の予定) と連動
    syncOrderEvent(db, o, user.id, { startTime, endTime });
    const period = start ? `${start}${o.scheduledEnd && o.scheduledEnd !== start ? `〜${o.scheduledEnd}` : ""}${startTime ? ` ${startTime}${endTime ? `–${endTime}` : ""}` : " 終日"}` : "未定";
    o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "production", body: `施工予定を ${period} に設定 (担当: ${o.workerIds.map((w) => db.users.find((u) => u.id === w)?.name).join("・")})` });
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: id, entityLabel: o.number, summary: `施工予定を更新 (${period})`, storeId: o.storeId, changes: [{ field: "scheduledStart", before: before.start, after: o.scheduledStart }, { field: "scheduledEnd", before: before.end, after: o.scheduledEnd }, { field: "workerIds", before: before.workers, after: o.workerIds }] });
  });
  revalidatePath(back);
  revalidatePath("/schedule");
  redirect(withMsg(back, start ? "施工予定を更新しました。担当者とともに予定表 (店舗のカレンダー) に反映されています。" : "施工予定を未定に戻しました。予定表からも外しました。"));
}

export async function addProgress(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  const body = str(formData, "body");
  const kind = choice(formData, "kind", PROGRESS_KIND_LABEL, "note");
  if (!body) fail(back, "進捗内容を入力してください。");
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind, body });
    if (kind === "install" && (o.status === "scheduled" || o.status === "confirmed")) o.status = "in_progress";
    o.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: id, entityLabel: o.number, summary: `進捗を記録 (${PROGRESS_KIND_LABEL[kind]}: ${body.slice(0, 30)})`, storeId: o.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, "進捗を記録しました。"));
}

/** 施工完了 → 売上計上 (売上計上日 = 施工完了日。個人・法人とも。請求書の発行日とは別に持つ) */
export async function completeOrder(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  let batch = false;
  let issued = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (!["confirmed", "scheduled", "in_progress"].includes(o.status)) fail(back, "この状態の案件は完了にできません。");
    const date = str(formData, "completedAt") || toDateKey(new Date());
    if (!isDateKey(date)) fail(back, "施工完了日を正しく入力してください。");
    // 管理会計で月次確定した月には売上を入れない (src/lib/mgmt/close.ts)
    const closed = closedReason(db, date, "施工完了 (売上計上)");
    if (closed) fail(back, closed);
    batch = usesBatchBilling(db.customers.find((c) => c.id === o.customerId));
    // 施工完了の前に請求書を発行した案件 (納品・施工の日にお渡し) は、施工完了で請求済に
    const live = liveInvoicesOfOrder(db.invoices, o);
    if (live.length) {
      batch = false;
      issued = live[0].number;
    }
    o.status = live.length ? "invoiced" : "completed";
    // 前払いの案件 (施工完了の前に入金が済んだ請求書) は「入金済」に (お客様のご要望 2026-12-14「■10」)
    for (const inv of live) settleInvoiceOrders(db, inv, nowIso());
    o.completedAt = date;
    o.salesDate = date;
    o.updatedAt = nowIso();
    // 作業の担当 (現地見積・引取・納品・施工) を確かめて残す (お客様のご要望 2026-11-25「④ 施工完了・売上確定時の担当者を正しいデータとして」)。
    // 担当者とポスティングがそろわなければ売上に計上しない (お客様のご要望 2026-11-27「■3」)
    applyStaffAndPosting(db, user, o, formData, back, { require: true, confirm: true, note: "(施工完了の登録)" });
    // 畳の材料 (縁の品番・畳床) がそろわなければ売上に計上しない (お客様のご要望 2026-12-06。登録は売上確定・請求書発行の画面。src/lib/mgmt/tatami-save.ts)
    applyTatamiChoices(db, user, o, undefined, back, { require: true, date, note: "(施工完了の登録)" });
    o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "complete", body: str(formData, "body") || "施工完了。お客様確認済み。" });
    addAudit(db, { userId: user.id, action: "status", entity: "order", entityId: id, entityLabel: o.number, summary: `施工完了を登録 (売上計上日 ${date} / ¥${o.total.toLocaleString("ja-JP")})`, storeId: o.storeId });
  });
  revalidatePath(back);
  revalidatePath("/");
  redirect(withMsg(back, batch ? "施工完了を登録し、売上に計上しました (売上計上日 = 施工完了日)。このお客様はまとめ請求のため、請求書は締め日にまとめて発行します。" : issued ? `施工完了を登録し、売上に計上しました (売上計上日 = 施工完了日)。請求書 ${issued} は発行済みです。` : "施工完了を登録し、売上に計上しました (売上計上日 = 施工完了日)。続けて請求書を発行できます。"));
}

export async function createInvoiceFromOrder(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  if (!canIssueInvoice(user)) fail(back, "請求書の発行は店長・本部・管理者が行えます。");
  let invoiceId = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    // 請求書の発行はその店舗の社員 (店長もほかの店舗の請求書は発行しない。canAccessStore)
    assertStore(user, o.storeId, back);
    if (o.status !== "completed") fail(back, "施工完了後に請求書を発行できます (納品・施工の日にお渡しする請求書は、予定表の「帳票をまとめて印刷」で発行できます)。");
    if (o.invoiceId) fail(back, "すでに請求書が発行されています。");
    // 担当者とポスティングを同じ画面で確定してから発行する (お客様のご要望 2026-11-27「■3」)
    applyStaffAndPosting(db, user, o, formData, `${back}#invoice`, { require: true, confirm: true, note: "(請求書の発行)" });
    const customer = db.customers.find((c) => c.id === o.customerId);
    // 請求書の発行日は売上日 (売上計上日) とは別に選べる (お客様のご要望 2026-12-02。空なら今日)
    const issueDate = str(formData, "issueDate") || toDateKey(new Date());
    if (!isDateKey(issueDate)) fail(back, "請求書の発行日を正しく入力してください。");
    const later = laterDeliveryBlock(o, issueDate, str(formData, "confirmLaterDelivery"));
    if (later) fail(back, later);
    const dueDays = Number(str(formData, "dueDays")) || (customer?.type === "corporate" ? 30 : 14);
    const sentVia = choice(formData, "sentVia", CHANNEL_LABEL, "mail");
    invoiceId = buildOrderInvoice(db, user, o, { issueDate, dueDays, sentVia, notes: str(formData, "notes") || undefined, title: str(formData, "title") || undefined });
  });
  revalidatePath("/invoices");
  redirect(withMsg(`/invoices/${invoiceId}`, "請求書を発行しました。"));
}

export async function cancelOrder(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  if (!isManagerOrAbove(user)) fail(back, "キャンセルは店長・管理者のみ行えます。");
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (["invoiced", "paid", "cancelled"].includes(o.status)) fail(back, "請求済み・入金済みの案件はキャンセルできません。");
    // 前払いで入金済みの案件: 受け取ったお金の扱い (返金・ほかの案件への振り替え) を先に決める
    const paidInvoice = liveInvoicesOfOrder(db.invoices, o).find((i) => i.paidAmount > 0);
    if (paidInvoice) fail(back, `請求書 ${paidInvoice.number} に入金の記録があるためキャンセルできません。ご返金などのあとに請求書の画面で入金を取り消し、請求書を無効化してからキャンセルしてください。`);
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    o.status = "cancelled";
    o.updatedAt = nowIso();
    o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "change", body: `キャンセル: ${str(formData, "reason") || "理由未記入"}` });
    removeUpcomingOrderEvents(db, o.id);
    // 納品・施工の前に発行した入金前の請求書 (前払いなど) は、請求が残らないように無効にする
    for (const inv of liveInvoicesOfOrder(db.invoices, o)) {
      if (isBatchInvoice(inv)) continue;
      inv.status = "void";
      inv.updatedAt = nowIso();
      if (o.invoiceId === inv.id) o.invoiceId = undefined;
      addAudit(db, { userId: user.id, action: "status", entity: "invoice", entityId: inv.id, entityLabel: inv.number, summary: `請求書を無効化 (受注 ${o.number} のキャンセル)`, storeId: inv.storeId });
    }
    addAudit(db, { userId: user.id, action: "status", entity: "order", entityId: id, entityLabel: o.number, summary: `受注をキャンセル (${str(formData, "reason") || "理由未記入"})`, storeId: o.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, "受注をキャンセルしました。"));
}

/** 契約承認の差戻しの後、内容を見直して再申請する */
export async function resubmitOrder(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  let approvalId = "";
  let role = "";
  let auto = false;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (o.status !== "returned") fail(back, "差し戻された受注のみ再申請できます。");
    if (db.approvals.some((a) => a.targetId === o.id && a.type === "order" && a.status === "pending")) fail(back, "すでに承認待ちの申請があります。");
    const now = nowIso();
    const r = approverRole(db.users, o.storeId, quoteNeedsAdmin(db, o.total), user.id);
    role = r;
    approvalId = newId("ap");
    const comment = str(formData, "comment");
    const approval: Approval = { id: approvalId, type: "order", targetId: o.id, title: `${o.number} ${o.title}`, amount: o.total, storeId: o.storeId, requestedBy: user.id, requiredRole: r, status: "pending", requestComment: comment ? `再申請: ${comment}` : "再申請", createdAt: now };
    db.approvals.push(approval);
    o.status = "pending_approval";
    o.updatedAt = now;
    // 受注の登録は誰でも承認不要 (お客様の決定 2026-12-01「■4」。permissions.ts の NO_APPROVAL_TYPES): 差し戻されていた受注は見直してそのまま確定する
    const own = skipsApproval(user, "order");
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "note", body: own ? `内容を見直して契約を確定しました${comment ? ` (${comment})` : ""}` : `契約承認を再申請しました${comment ? ` (${comment})` : ""}` });
    addAudit(db, { userId: user.id, action: "submit", entity: "order", entityId: o.id, entityLabel: o.number, summary: own ? `差戻しのあとに内容を見直して契約を確定 (承認不要)${comment ? ` ${comment}` : ""}` : `契約承認を再申請 (${r === "admin" ? "管理者" : "店長"}承認)${comment ? ` ${comment}` : ""}`, storeId: o.storeId });
    auto = settleOwnApproval(db, approval, user, back);
  });
  await notifyNewApprovals([approvalId], user.id);
  revalidatePath(back);
  revalidatePath("/orders");
  redirect(withMsg(back, auto ? "契約を確定しました (承認は不要です)。" : `${role === "admin" ? "管理者" : "店長"}へ契約承認を再申請しました。`));
}

/**
 * 契約内容 (重要な情報) の変更を申請する: 契約日・契約金額 (見積から作っていない受注のみ。見積からの受注は見積の金額変更で直す)。
 * 承認されると受注に反映し、変更前後を履歴に残す
 */
export async function requestOrderChange(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  const reason = str(formData, "reason");
  if (!reason) fail(back, "変更の理由を入力してください。");
  let approvalId = "";
  let role = "";
  let auto = false;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    if (o.status === "cancelled") fail(back, "キャンセルした受注は変更できません。");
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    if (db.approvals.some((a) => a.targetId === o.id && a.type === "order_change" && a.status === "pending")) fail(back, "承認待ちの契約内容の変更があります。承認・差戻しの後にもう一度申請してください。");
    const changes: { field: string; before: unknown; after: unknown }[] = [];
    const contractDate = str(formData, "contractDate");
    if (contractDate && contractDate !== o.contractDate) {
      if (!isDateKey(contractDate)) fail(back, "契約日を正しく入力してください。");
      changes.push({ field: "contractDate", before: o.contractDate, after: contractDate });
    }
    // 売上日 (売上計上日) はここでは直さない: 「売上・請求書の修正」の画面で、承認なしでその場で反映する (お客様のご指示 2026-12-02 夜。src/lib/sales-date.ts)
    const salesDateRaw = str(formData, "salesDate");
    if (salesDateRaw && salesDateRaw !== o.salesDate) fail(back, "売上日 (売上計上日) は「売上・請求書の修正」の画面で直してください (承認はいりません。その場で反映します)。");
    // 施工完了日の訂正 (例: 完了日の入力の誤り)。売上日・請求書の発行日は変えない
    const completedAt = str(formData, "completedAt");
    if (completedAt && completedAt !== o.completedAt) {
      if (!o.completedAt || !["completed", "invoiced", "paid"].includes(o.status)) fail(back, "施工完了日は、施工完了を登録した案件で直せます。");
      if (!isDateKey(completedAt)) fail(back, "施工完了日を正しく入力してください。");
      changes.push({ field: "completedAt", before: o.completedAt, after: completedAt });
    }
    const totalRaw = str(formData, "total").replace(/[,¥\s]/g, "");
    if (totalRaw) {
      const total = Number(totalRaw);
      if (!Number.isFinite(total) || total <= 0) fail(back, "契約金額を正しく入力してください。");
      if (Math.round(total) !== o.total) {
        if (o.quoteId) fail(back, "見積から作った受注の金額は、見積の画面で「金額・内容の変更を申請」から直してください (版として残ります)。");
        // 入金の記録がある・まとめ請求の請求書は直さない。受注 1 件の入金前の請求書は承認のときに同じ金額に直す (src/lib/invoice-sync.ts)
        const blocked = amendBlockedByInvoice(db, { orderId: o.id });
        if (blocked) fail(back, blocked);
        changes.push({ field: "total", before: o.total, after: Math.round(total) });
      }
    }
    if (!changes.length) fail(back, "変更する項目がありません。");
    const newTotal = (changes.find((c) => c.field === "total")?.after as number | undefined) ?? o.total;
    // 売上確定のあとの金額だけの修正は店長の承認 (金額の基準で管理者に回さない。お客様のご要望 2026-11-27「■1」)
    const salesFix = ["completed", "invoiced", "paid"].includes(o.status) && changes.every((c) => c.field === "total");
    const r = approverRole(db.users, o.storeId, !salesFix && quoteNeedsAdmin(db, Math.max(o.total, newTotal)), user.id);
    role = r;
    approvalId = newId("ap");
    const now = nowIso();
    const approval: Approval = { id: approvalId, type: "order_change", targetId: o.id, title: `${o.number} ${o.title}`, amount: newTotal, storeId: o.storeId, requestedBy: user.id, requiredRole: r, status: "pending", requestComment: reason, changes, createdAt: now };
    db.approvals.push(approval);
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `契約内容の変更を申請 (${changes.map((c) => `${fieldLabel("order", c.field)} ${fieldValue(c.field, c.before)} → ${fieldValue(c.field, c.after)}`).join("、")} / 理由: ${reason})` });
    o.updatedAt = now;
    addAudit(db, { userId: user.id, action: "submit", entity: "order", entityId: o.id, entityLabel: o.number, summary: `契約内容の変更を申請 (${changes.map((c) => fieldLabel("order", c.field)).join("・")} / 理由: ${reason})`, storeId: o.storeId, changes });
    auto = settleOwnApproval(db, approval, user, back);
  });
  await notifyNewApprovals([approvalId], user.id);
  revalidatePath(back);
  redirect(withMsg(back, auto ? `${AUTO_APPROVAL_NOTE}し、契約内容の変更を反映しました。` : `契約内容の変更を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認後に反映されます。`));
}

/**
 * 案件情報 (件名・種別・現場住所・担当店舗) の変更
 * - 担当店舗の変更は本部スタッフ・管理者のみ。案件の予定 (施工・訪問など) と承認待ちの申請も新しい店舗へ移す
 * - 請求済み・入金済み・キャンセルの案件は担当店舗を変えない (売上・請求の店舗が食い違わないように)
 */
export async function updateOrderInfo(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  let moved = false;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    const before = { ...o };
    const siteEvents = caseSiteEvents(db, [o.quoteId, db.quotes.find((q) => q.id === o.quoteId)?.inquiryId]);
    // 件名: 空欄なら見積の明細から (お客様のご要望 2026-11-30)
    o.title = (str(formData, "title") || titleFromItems(db.quotes.find((q) => q.id === o.quoteId)?.items) || o.title).slice(0, 120);
    o.category = choice(formData, "category", CATEGORY_LABEL, o.category);
    o.siteAddress = placeTextOrEmpty(str(formData, "siteAddress")) || o.siteAddress;
    if (formData.has("receiptName")) o.receiptName = str(formData, "receiptName").slice(0, 100) || undefined;
    if (formData.has("workDetails")) o.workDetails = str(formData, "workDetails") || undefined;
    const storeId = str(formData, "storeId");
    if (storeId && storeId !== o.storeId) {
      if (!canSeeAllStores(user)) fail(back, "担当店舗の変更は本部スタッフ・管理者が行います。");
      if (!db.stores.some((s) => s.id === storeId)) fail(back, "担当店舗が正しくありません。");
      if (["invoiced", "paid", "cancelled"].includes(o.status)) fail(back, "請求済み・入金済み・キャンセルの案件は、担当店舗を変更できません。");
      o.storeId = storeId as StoreId;
      for (const e of db.schedule) if (e.orderId === o.id) e.storeId = o.storeId;
      for (const a of db.approvals) if (a.status === "pending" && a.targetId === o.id) a.storeId = o.storeId;
      moved = !canEditCaseStore(user, o.storeId);
    }
    const changes = diffChanges(before, o, ["title", "category", "siteAddress", "receiptName", "storeId", "workDetails"]);
    if (changes.length === 0) fail(back, "変更はありませんでした。");
    o.updatedAt = nowIso();
    // 連動している施工の予定があれば、場所・店舗を合わせる (予定がない案件に新しく作ることはしない)
    if (db.schedule.some((e) => e.orderId === o.id && e.source === "order")) syncOrderEvent(db, o, user.id);
    // 案件の場所に合わせている今後の予定 (納品・訪問など) の場所も合わせる
    if (before.siteAddress !== o.siteAddress) propagateOrderSite(db, user, o, before.siteAddress);
    if (before.siteAddress !== o.siteAddress) refreshSiteEvents(db, user, siteEvents);
    const storeName = db.stores.find((s) => s.id === o.storeId)?.name ?? o.storeId;
    const LABEL: Record<string, string> = { title: "件名", category: "種別", siteAddress: "施工場所", receiptName: "領収書の宛名", storeId: `担当店舗 (${storeName})`, workDetails: "施工内容" };
    // 件名: 同じ件名のままの請求書 (受注 1 件・入金前) もそろえる (お客様のご要望 2026-11-30)
    if (before.title !== o.title) followTitle(db, { orderId: o.id }, before.title, o.title, o.updatedAt);
    if (changes.some((c) => c.field === "workDetails")) syncHandoverMemo(db, o);
    if (changes.some((c) => c.field === "workDetails")) o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "change", body: `施工内容を変更: ${o.workDetails ?? "(なし)"}` });
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: id, entityLabel: o.number, summary: `案件情報を変更 (${changes.map((c) => LABEL[c.field] ?? c.field).join("・")})`, storeId: o.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/orders");
  revalidatePath("/schedule");
  if (moved) redirect(withMsg("/orders", "案件の担当店舗を変更しました。"));
  redirect(withMsg(back, "案件情報を変更しました。予定表・関連する画面にも反映されます。"));
}
