"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { Inquiry, Order, Quote, ScheduleEvent, ScheduleKind, StoreId } from "@/lib/db/types";
import { CATEGORY_LABEL, CHANNEL_LABEL, QUICK_MAX_ASSIGNEES, SCHEDULE_KIND, SCHEDULE_KINDS } from "@/lib/constants";
import { canEditCaseStore, canViewCompanySchedule, canViewThread } from "@/lib/auth/permissions";
import { caseValue, createCaseResolver } from "@/lib/db/schedule";
import { CASE_REQUEST_KIND, createCaseRequest, isCaseRequestKind } from "@/lib/case-requests";
import { requestTargets } from "@/lib/inquiry-requests";
import { dueAtFrom } from "@/lib/inquiry-flow";
import { taskNotices } from "@/lib/notify/events";
import { sendAndRecord } from "@/lib/notify/send";
import { caseChainOf } from "@/lib/case-store";
import { approverRole } from "@/lib/auth/permissions";
import { canLinkToCustomer, isPlaceholderCustomer, moveWholeCaseToCustomer, wholeCaseOf, wholeCaseRelinkBlocker } from "@/lib/customer-link";
import { caseChangeRule } from "@/lib/case-delete";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { addChangeNotice, caseTarget } from "@/lib/change-notices";
import { syncOrderEvent } from "@/lib/db/schedule";
import { caseSiteEvents, mapTablesReady, propagateOrderSite, refreshSiteEvents, saveEventLocationMode } from "@/lib/maps/store";
import { registeredSiteOf } from "@/lib/maps/case-site";
import { buildCaseMap } from "@/lib/case-group";
import { placeForSave } from "@/lib/address-save";
import { findConflicts, isDateKey, normTime, periodLabel, toMinutes } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";
import { isMediaKey, MEDIA_LABEL } from "@/lib/media";
import { newCaseStore } from "@/lib/store-area";
import { updateQuote } from "./quotes";
import { createScheduleEvent, quickUpdateScheduleEvent } from "./schedule";
import { choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { isPlaceText, placeTextOrEmpty, sameAddressText, sameFullAddress } from "@/lib/maps/address";

/**
 * 予定表の小さな画面から案件を直す・足す (お客様のご要望 2026-11-25「予定表を起点に、案件の確認・変更・追加をその画面で」)
 * ------------------------------------------------------------
 * - relinkCase: 紐付け間違いの修正。問い合わせ・見積・受注・予定などの情報はそのままに、お客様だけを付け替える (「⑤」)。
 *   案件のすべての記録 (追加の問い合わせ・受注にならなかった見積・追加工事の受注も) をまとめて (お客様のご連絡 2026-11-27)
 * - setCaseSite: 施工現場の住所 (依頼主の住所と別) を案件に登録する。予定表の町名・地図はこの住所を使う (「⑨」)
 * - quickAmendLines: 明細 (品名・仕様・枚数・単価) の修正・追加・部分キャンセル。見積の変更 (版として残る) と同じ処理 (「③」)
 * - quickNewCase: 同じお客様 (取引先) の新しい案件 (問い合わせ) と、必要なら最初の予定を登録する (「⑩」)
 * どれも担当店舗・本部・管理者に変更をお知らせする (src/lib/change-notices.ts)
 */

const back = (fd: FormData, fallback: string) => safeReturn(str(fd, "returnTo"), fallback);

/** 案件のお客様を付け替える (caseId = 案件のどの記録の ID でも。案件のすべての記録をまとめて) */
export async function relinkCase(caseId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = back(formData, "/schedule");
  const customerId = str(formData, "customerId");
  if (!customerId) fail(ret, "付け替える先のお客様を選んでください。");
  let message = "";
  let approvalId = "";
  await mutate((db) => {
    const w = wholeCaseOf(db, caseId);
    if (!w) fail(ret, "案件が見つかりません。");
    const recs = [...w.inquiries, ...w.quotes, ...w.orders];
    if (recs.some((r) => !canEditCaseStore(user, r.storeId))) fail(ret, "この案件を変更する権限がありません。");
    for (const o of w.orders) {
      const lock = completedCaseLock(db, user, o);
      if (lock.locked) fail(ret, `${o.number}: ${completedLockMessage(lock.reason)}`);
    }
    const blocker = wholeCaseRelinkBlocker(db, w);
    if (blocker) fail(ret, blocker);
    const to = db.customers.find((c) => c.id === customerId);
    if (!to) fail(ret, "お客様が見つかりません。");
    if (!canLinkToCustomer(db, user, to)) fail(ret, "このお客様は閲覧の範囲の外のため付け替えられません。店舗または本部に依頼してください。");
    if (w.fromId === to.id) fail(ret, `すでに ${to.name} 様の案件です。`);
    const from = w.fromId ? db.customers.find((c) => c.id === w.fromId) : undefined;
    const fromText = from ? `${from.name} 様 (${from.code})` : "(未登録)";
    // 付け替えの決まり (お客様のご要望 2026-11-28「■1」。src/lib/case-delete.ts の caseChangeRule): 見積・受注のある案件は管理者の承認、
    // 問い合わせだけの案件は店長は承認なし・一般社員は店長の承認。予定表から仮に登録したお客様からの紐付けは紐付け間違いの修正ではないので承認なし
    const rule = !from || isPlaceholderCustomer(from) ? ({ mode: "direct" } as const) : caseChangeRule(user, w.storeId, w.quotes.length + w.orders.length > 0);
    if (rule.mode === "denied") fail(ret, rule.reason);
    if (rule.mode === "approval") {
      if (db.approvals.some((a) => a.type === "case_relink" && a.targetId === w.caseId && a.status === "pending")) fail(ret, "この案件はすでにお客様の付け替えを申請しています (承認待ち)。");
      const role = rule.role === "admin" ? "admin" : approverRole(db.users, w.storeId, false, user.id);
      approvalId = newId("ap");
      db.approvals.push({ id: approvalId, type: "case_relink", targetId: w.caseId, title: `案件 ${w.number} のお客様: ${from?.name ?? "-"} 様 → ${to.name} 様`, amount: 0, storeId: w.storeId as StoreId, requestedBy: user.id, requiredRole: role, status: "pending", requestComment: str(formData, "reason") || undefined, createdAt: nowIso(), changes: [{ field: "customerId", before: w.fromId ?? null, after: to.id }, { field: "scope", before: null, after: "case" }] });
      addAudit(db, { userId: user.id, action: "submit", entity: w.orders[0] ? "order" : w.quotes[0] ? "quote" : "inquiry", entityId: w.caseId, entityLabel: w.number, summary: `案件 ${w.number} のお客様の付け替えを申請 (${fromText} → ${to.name} 様 (${to.code}))`, storeId: w.storeId });
      message = `案件 ${w.number} のお客様の付け替え (${fromText} → ${to.name} 様) を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると付け替わります。`;
      return;
    }
    const r = moveWholeCaseToCustomer(db, w, to, user.id);
    for (const o of w.orders) o.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "change", body: `お客様を付け替え: ${fromText} → ${to.name} 様 (${to.code})` });
    addChangeNotice(db, user.id, caseTarget(db, w.caseId), "お客様の付け替え", [{ label: "お客様", before: fromText, after: `${to.name} 様 (${to.code})` }]);
    const parts = [w.inquiries.length && `問い合わせ ${w.inquiries.length} 件`, w.quotes.length && `見積 ${w.quotes.length} 件`, w.orders.length && `受注 ${w.orders.length} 件`, r.events && `予定 ${r.events} 件`].filter(Boolean).join("・");
    message = `案件 ${w.number} を ${to.name} 様に付け替えました (${parts})。問い合わせ・見積・受注・予定の内容はそのままです。${r.removed ? `仮の顧客 (${r.removed.code}) は記録がなくなったため削除しました。` : ""}`;
  });
  if (approvalId) await notifyNewApprovals([approvalId], user.id);
  revalidatePath("/", "layout");
  redirect(withMsg(ret, message));
}

/**
 * 現場住所 (顧客住所と違うとき) の登録・変更 (お客様のご要望 2026-11-25「⑨」・2026-12-01「■1」)。案件・問い合わせ・見積・受注・予定・依頼の画面と、予定表の小さな画面から。
 * 案件のつながり (受注・見積・問い合わせ) にそろえて入れ、同じ案件のほかの記録も、同じ現場のものはそろえる (終わった受注・別の現場の記録は変えない)。
 * 空にすると登録を外す (顧客住所を使う)。案件の場所に合わせている予定の場所もそろえる (この予定だけの場所は変えない)
 */
export async function setCaseSite(caseId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = back(formData, "/schedule");
  const typed = str(formData, "clear") === "1" ? "" : str(formData, "siteAddress");
  if (typed && !placeTextOrEmpty(typed)) fail(ret, "現場住所を確かめてください (記号だけの住所は登録できません)。");
  let message = "";
  await mutate((db) => {
    const chain = caseChainOf(db, caseId);
    if (!chain) fail(ret, "案件が見つかりません。");
    if (!canEditCaseStore(user, chain.head.storeId)) fail(ret, "この案件を変更する権限がありません。");
    if (chain.order) {
      const lock = completedCaseLock(db, user, chain.order);
      if (lock.locked) fail(ret, completedLockMessage(lock.reason));
    }
    const customer = db.customers.find((c) => c.id === (chain.order?.customerId ?? chain.quote?.customerId ?? chain.inquiry?.customerId));
    const own = customer?.address ?? "";
    const now = nowIso();
    // 書かれた住所は市・郡からの書き方にそろえる (今の登録と同じ文字ならそのまま)
    const current = registeredSiteOf(db, chain, own);
    const address = typed && typed === current ? current : placeForSave(db, typed, { storeId: chain.head.storeId });
    // 顧客住所と同じ文字なら「登録なし」と同じ
    const next = address && own && sameFullAddress(address, own) ? "" : address;
    const shown = (v: string) => v || (own ? `顧客住所 (${own})` : "(未登録)");
    const reg = (t?: string) => (isPlaceText(t) && !(own && sameFullAddress(t, own)) ? t!.trim() : "");
    const map = buildCaseMap(db);
    const members = map.members(map.caseOf(chain.head.id) ?? chain.head.id);
    const inquiries = [...new Map([chain.inquiry, ...(members?.inquiries ?? [])].filter((x): x is Inquiry => Boolean(x && !x.deleted)).map((x) => [x.id, x])).values()];
    const quotes = [...new Map([chain.quote, ...(members?.quotes ?? [])].filter((x): x is Quote => Boolean(x && !x.deleted)).map((x) => [x.id, x])).values()];
    const orders = [...new Map([chain.order, ...(members?.orders ?? [])].filter((x): x is Order => Boolean(x && !x.deleted)).map((x) => [x.id, x])).values()];
    const follow = caseSiteEvents(db, [...inquiries, ...quotes, ...orders].map((x) => x.id));
    const sameAsCurrent = (t?: string) => (reg(t) ? Boolean(current) && sameAddressText(t, current) : !current);
    // ほかの記録の受注が終わっている (施工完了・請求済・入金済・キャンセル・入金完了のロック) ときは、その問い合わせ・見積も変えない
    // (追加の問い合わせから直したとき、終わった元の案件の見積の施工場所が受注と食い違っていた)
    const finished = (id: string) => {
      const o = caseChainOf(db, id)?.order;
      return Boolean(o && o !== chain.order && (["completed", "invoiced", "paid", "cancelled"].includes(o.status) || completedCaseLock(db, user, o).locked));
    };
    let changed = 0;
    // 顧客住所がそのまま書いてある記録は「登録なし」と同じなので、外すときは変えない
    const asCustomer = (t?: string) => !next && isPlaceText(t) && !reg(t);
    for (const inq of inquiries) {
      // ほかの問い合わせ・見積は、書かれた現場が同じときだけ (空のものは案件の現場住所を使うので、そのまま)
      if (inq !== chain.inquiry && (!(reg(inq.siteAddress) && sameAsCurrent(inq.siteAddress)) || finished(inq.id))) continue;
      if ((inq.siteAddress ?? "") === next || asCustomer(inq.siteAddress) || !canEditCaseStore(user, inq.storeId)) continue;
      const b = inq.siteAddress;
      inq.siteAddress = next || undefined;
      inq.updatedAt = now;
      changed += 1;
      addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: "現場住所を変更", storeId: inq.storeId, changes: [{ field: "siteAddress", before: b ?? null, after: next || null }] });
    }
    for (const q of quotes) {
      if (q !== chain.quote && (["rejected", "expired"].includes(q.status) || !(reg(q.siteAddress) && sameAsCurrent(q.siteAddress)) || finished(q.id))) continue;
      if ((q.siteAddress ?? "") === next || asCustomer(q.siteAddress) || !canEditCaseStore(user, q.storeId)) continue;
      const b = q.siteAddress;
      q.siteAddress = next || undefined;
      q.updatedAt = now;
      changed += 1;
      addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: q.id, entityLabel: q.number, summary: "施工場所を変更", storeId: q.storeId, changes: [{ field: "siteAddress", before: b ?? null, after: next || null }] });
    }
    for (const o of orders) {
      // ほかの受注は、まだ終わっていない同じ現場 (登録なしどうしを含む) だけ
      if (o.status === "cancelled") continue;
      if (o !== chain.order && (["completed", "invoiced", "paid"].includes(o.status) || !sameAsCurrent(o.siteAddress) || !canEditCaseStore(user, o.storeId) || completedCaseLock(db, user, o).locked)) continue;
      const b = o.siteAddress;
      const after = next || own;
      if ((b ?? "") === after) continue;
      o.siteAddress = after;
      o.updatedAt = now;
      changed += 1;
      o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `現場住所を変更: ${shown(reg(b))} → ${shown(next)}` });
      if (db.schedule.some((e) => e.orderId === o.id && e.source === "order")) syncOrderEvent(db, o, user.id);
      propagateOrderSite(db, user, o, b);
      addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: "施工場所 (現場住所) を変更", storeId: o.storeId, changes: [{ field: "siteAddress", before: b ?? null, after: after || null }] });
    }
    // 登録を外しても、追加した先の案件 (終わった受注など) の現場住所を引き継ぐ記録: その案件の記録は変えず、この記録に「顧客住所を使う」と書いて外す
    // (お客様のご連絡 2026-12-03: 終わった案件に追加した問い合わせでは、何も変わらず「変更はありませんでした」になり外せなかった)
    const heir = next ? undefined : (chain.quote ?? chain.inquiry);
    if (heir && registeredSiteOf(db, chain, own)) {
      if (!isPlaceText(own)) fail(ret, "この案件は、追加した先の案件の現場住所を使っています。外して顧客住所を使うには、先にお客様の情報に住所を登録してください。");
      const b = heir.siteAddress;
      heir.siteAddress = own;
      heir.updatedAt = now;
      changed += 1;
      addAudit(db, { userId: user.id, action: "update", entity: heir === chain.quote ? "quote" : "inquiry", entityId: heir.id, entityLabel: heir.number, summary: "現場住所の登録を外した (追加した先の案件の現場住所を引き継がず、顧客住所を使う)", storeId: heir.storeId, changes: [{ field: "siteAddress", before: b ?? null, after: own }] });
    }
    if (!changed) fail(ret, "変更はありませんでした。");
    refreshSiteEvents(db, user, follow);
    addChangeNotice(db, user.id, caseTarget(db, chain.head.id), "施工現場の住所の変更", [{ label: "施工現場の住所", before: shown(current), after: shown(next) }]);
    message = next ? `現場住所を「${next}」にしました。予定表の町名・場所と地図 (Google マップ・住宅地図) はこの住所になります。顧客住所はお客様の情報のままです。` : `現場住所の登録を外しました (顧客住所を使います${own ? `: ${own}` : ""})。`;
  });
  revalidatePath("/", "layout");
  redirect(withMsg(ret, message));
}

/**
 * 明細 (品名・仕様・枚数・単価) の修正・追加・部分キャンセル (行の削除)。見積の画面の変更と同じ処理 (updateQuote) を呼ぶ:
 * 下書きはそのまま保存、確定した見積は変更 (版として残す)。差額が設定の金額 (既定 1 万円) 以下なら承認なしで反映、超えれば店長・管理者の承認。
 * 画面にない項目 (件名・施工内容・備考・税・値引き・種別・有効期限・担当) は今の値のまま
 */
export async function quickAmendLines(quoteId: string, formData: FormData) {
  await requireActionUser();
  const ret = back(formData, `/quotes/${quoteId}`);
  const q = getDb().quotes.find((x) => x.id === quoteId);
  if (!q) fail(ret, "見積が見つかりません。");
  const fd = new FormData();
  fd.set("items", str(formData, "items"));
  fd.set("title", q.title);
  fd.set("category", q.category);
  fd.set("validUntil", q.validUntil ?? "");
  fd.set("notes", q.notes ?? "");
  fd.set("workDetails", q.workDetails ?? "");
  if (q.estimatorId) fd.set("estimatorId", q.estimatorId);
  fd.set("taxMode", q.taxExempt ? "exempt" : q.taxIncluded ? "included" : "excluded");
  fd.set("discount", String(q.discount ?? 0));
  fd.set("reason", str(formData, "reason").slice(0, 300));
  fd.set("intent", q.status === "draft" ? "draft" : "amend");
  fd.set("returnTo", ret);
  return updateQuote(quoteId, fd);
}

/**
 * 同じお客様 (取引先) の新しい案件 (お客様のご要望 2026-11-25「⑩」: 業者から複数の現場を受けるとき、予定表から新しい案件を追加)。
 * 問い合わせを登録し、日付を入れたときは最初の予定 (見積り・現地調査・引取など) も登録する
 */
export async function quickNewCase(formData: FormData) {
  const user = await requireActionUser();
  const ret = back(formData, "/schedule");
  const summary = str(formData, "summary").slice(0, 200);
  if (!summary) fail(ret, "新しい案件の内容 (要件) を入力してください。");
  const media = str(formData, "media");
  if (!isMediaKey(media)) fail(ret, "媒体 (当社を知ったきっかけ) を選んでください。");
  const siteAddress = placeForSave(getDb(), str(formData, "siteAddress"), { storeId: str(formData, "storeId") || user.storeId });
  const date = str(formData, "date");
  const kindRaw = str(formData, "kind");
  const kind: ScheduleKind = SCHEDULE_KINDS.includes(kindRaw as ScheduleKind) && SCHEDULE_KIND[kindRaw as ScheduleKind].group === "case" ? (kindRaw as ScheduleKind) : "survey";
  const mode = str(formData, "timeMode");
  const startTime = date && mode === "time" ? normTime(str(formData, "startTime")) : undefined;
  if (date && mode === "time" && !startTime) fail(ret, "時刻を正しく入れてください。");
  const endTime = startTime ? normTime(str(formData, "endTime")) : undefined;
  if (startTime && endTime && toMinutes(endTime) <= toMinutes(startTime)) fail(ret, "終了時刻は開始時刻より後にしてください。");
  const slot: "am" | "pm" | undefined = date && !startTime && (mode === "am" || mode === "pm") ? mode : undefined;
  if (date && !isDateKey(date)) fail(ret, "日付を正しく入れてください。");
  const db0 = getDb();
  const active = new Set(db0.users.filter((u) => u.active).map((u) => u.id));
  const assigneeIds = [...new Set(formData.getAll("assigneeIds").map(String))].filter((a) => active.has(a)).slice(0, QUICK_MAX_ASSIGNEES);
  const customer = db0.customers.find((c) => c.id === str(formData, "customerId"));
  if (!customer) fail(ret, "お客様が見つかりません。");
  if (!canLinkToCustomer(db0, user, customer)) fail(ret, "このお客様は閲覧の範囲の外のため、案件を登録できません。");
  if (date && assigneeIds.length && str(formData, "allowOverlap") !== "1") {
    const hits = findConflicts({ date, startTime, endTime, slot, assigneeIds }, db0.schedule);
    if (hits.length) fail(ret, `担当者の予定が重複しています: ${[...new Set(hits.map((h) => `${db0.users.find((u) => u.id === h.userId)?.name ?? "-"} さん「${h.event.title}」`))].slice(0, 3).join("・")}。日時・担当者を見直すか、「重複を承知で登録する」にチェックしてください。`);
  }
  const id = newId("inq");
  let eventId = "";
  let storeName = "";
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customer.id)!;
    // 担当店舗: 手で選んだ店舗 > 現場の住所 (なければお客様の住所) の担当エリア > お客様の店舗 > 自店舗 (src/lib/store-area.ts)
    const pick = newCaseStore(db, user, { requested: str(formData, "storeId"), auto: !str(formData, "storeId"), address: siteAddress || c.address, customer: c });
    const storeId: StoreId = pick.storeId;
    if (!canEditCaseStore(user, storeId)) fail(ret, "この店舗の案件を登録する権限がありません。");
    storeName = db.stores.find((s) => s.id === storeId)?.name ?? storeId;
    const now = nowIso();
    const inq: Inquiry = {
      id,
      number: nextNumber(db, "INQ", db.inquiries, toDateKey(new Date())),
      customerId: c.id,
      contactName: c.name,
      contactPhone: c.phone || undefined,
      channel: choice(formData, "channel", CHANNEL_LABEL, "phone"),
      storeId,
      category: choice(formData, "category", CATEGORY_LABEL, "tatami"),
      summary,
      detail: str(formData, "detail").slice(0, 4000),
      status: date ? "in_progress" : "new",
      assignedUserId: assigneeIds[0] ?? user.id,
      receivedAt: now,
      createdBy: user.id,
      updatedAt: now,
      media,
      siteAddress: siteAddress && siteAddress !== c.address ? siteAddress : undefined,
    };
    db.inquiries.push(inq);
    addAudit(db, { userId: user.id, action: "create", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: `予定表から同じお客様の新しい案件を登録 (${c.name} / ${summary} / 媒体: ${MEDIA_LABEL[media]}${inq.siteAddress ? ` / 現場: ${inq.siteAddress}` : ""})`, storeId });
    db.commLogs.push({ id: newId("cl"), customerId: c.id, storeId, channel: inq.channel, direction: "inbound", subject: summary, body: inq.detail || summary, at: now, userId: user.id, relatedType: "inquiry", relatedId: id });
    c.updatedAt = now;
    if (date) {
      eventId = newId("ev");
      const ev: ScheduleEvent = {
        id: eventId,
        title: `${c.name} ${SCHEDULE_KIND[kind].short ?? SCHEDULE_KIND[kind].label}`.trim(),
        kind,
        date,
        startTime,
        endTime: startTime ? endTime : undefined,
        slot,
        storeId,
        assigneeIds,
        customerId: c.id,
        inquiryId: id,
        location: inq.siteAddress,
        memo: str(formData, "memo").slice(0, 2000) || undefined,
        source: "manual",
        createdBy: user.id,
        createdAt: now,
        updatedBy: user.id,
        updatedAt: now,
      };
      db.schedule.push(ev);
      if (mapTablesReady()) saveEventLocationMode(db, user, ev, "follow");
      addAudit(db, { userId: user.id, action: "create", entity: "schedule", entityId: eventId, entityLabel: ev.title, summary: `予定を登録 (${periodLabel(ev)} ${SCHEDULE_KIND[kind].label} / 案件 ${inq.number})`, storeId });
    }
    addChangeNotice(db, user.id, caseTarget(db, id), "新しい案件の登録", [
      { label: "案件", before: "(なし)", after: `${inq.number} ${summary}` },
      ...(inq.siteAddress ? [{ label: "施工現場の住所", before: "", after: inq.siteAddress }] : []),
      ...(date ? [{ label: `${SCHEDULE_KIND[kind].label}の予定`, before: "(なし)", after: `${periodLabel({ date, startTime, endTime, slot })} (担当: ${assigneeIds.map((a) => db.users.find((u) => u.id === a)?.name ?? "-").join("・")})` }] : []),
    ]);
  });
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  revalidatePath(`/customers/${customer.id}`);
  redirect(withMsg(ret, `${customer.name} 様の新しい案件を登録しました (${storeName})。${eventId ? "予定表に予定も登録しました。" : "日程が決まったら、問い合わせの画面か予定表から予定を登録してください。"}`));
}

/**
 * 案件への依頼 (メンション) を送る (お客様のご要望 2026-11-25「⑪」。src/lib/case-requests.ts)。
 * eventId (予定表の小さな画面から) か caseId (案件の画面から)。宛先は target = store (店舗の店長・スタッフ全員) / users (担当者を選ぶ)。
 * 種類 kind・内容 note (「その他」は必須)・期限 due (なし・本日12時まで・本日中・明日中)・至急 urgent
 */
export async function sendCaseRequest(formData: FormData) {
  const user = await requireActionUser();
  const ret = back(formData, "/schedule");
  if (!canViewCompanySchedule(user)) fail(ret, "依頼を送る権限がありません。");
  const kind = str(formData, "kind");
  if (!isCaseRequestKind(kind)) fail(ret, "依頼の種類 (日程変更依頼・仕様変更依頼・クレーム・手直し・その他) を選んでください。");
  const note = str(formData, "note").slice(0, 2000);
  if (kind === "other" && !note) fail(ret, "「その他」の依頼は、内容を書いてください。");
  const db0 = getDb();
  const eventId = str(formData, "eventId");
  const ev = eventId ? db0.schedule.find((x) => x.id === eventId) : undefined;
  if (eventId && !ev) fail(ret, "予定が見つかりません (削除された可能性があります)。");
  const ref = ev ? createCaseResolver(db0).ofEvent(ev) : undefined;
  const chain = caseChainOf(db0, str(formData, "caseId") || ref?.id);
  const customerId = chain ? undefined : ev?.customerId;
  if (!chain && !customerId) fail(ret, "依頼を送る案件が見つかりません (案件・お客様にひも付いた予定から送れます)。");
  const active = db0.users.filter((u) => u.active && !u.id.startsWith("u_review"));
  const byUsers = str(formData, "target") === "users";
  const assignees = byUsers ? [...new Set(formData.getAll("assigneeIds").map(String))].map((id) => active.find((u) => u.id === id)).filter((u): u is NonNullable<typeof u> => Boolean(u)).slice(0, 10) : [];
  if (byUsers && !assignees.filter((u) => u.id !== user.id).length) fail(ret, "依頼する担当者を選んでください (自分のほかに 1 人以上)。");
  const storeRaw = str(formData, "storeId");
  const storeId = (db0.stores.some((s) => s.id === storeRaw) ? storeRaw : chain?.head.storeId ?? ev?.storeId ?? user.storeId) as StoreId;
  if (!byUsers && !requestTargets(db0, storeId).filter((u) => u.id !== user.id).length) fail(ret, "この店舗には依頼を受ける社員 (店長・スタッフ) がいません。担当者を選んで送ってください。");
  const dueChoice = str(formData, "due");
  const due = dueChoice === "noon" || dueChoice === "today" || dueChoice === "tomorrow" ? dueAtFrom(dueChoice, undefined, new Date()) : {};
  if (due.error) fail(ret, due.error);
  const urgent = str(formData, "urgent") === "1";
  let tid = "";
  await mutate((db) => {
    const c = chain ? caseChainOf(db, chain.head.id) : undefined;
    const e = ev ? db.schedule.find((x) => x.id === ev.id) : undefined;
    const t = createCaseRequest(db, { actor: user, chain: c, customerId, event: e, kind, note: note || `${CASE_REQUEST_KIND[kind].label}をお願いします。`, storeId, assignees: byUsers ? assignees : undefined, dueAt: due.dueAt, urgent });
    tid = t.id;
  });
  const db1 = getDb();
  const t = db1.threads.find((x) => x.id === tid);
  if (t) await sendAndRecord(taskNotices(db1, t, user.id, "request", note), user.id).catch((err) => console.warn("[case-request] notice failed:", (err as Error).message));
  revalidatePath("/", "layout");
  const to = byUsers ? assignees.filter((u) => u.id !== user.id).map((u) => u.name).join("・") : `${db1.stores.find((s) => s.id === storeId)?.name ?? storeId}の店長・スタッフ`;
  redirect(withMsg(ret, `${CASE_REQUEST_KIND[kind].label}を ${to} に送りました。受けた人はお知らせ (ベル) から依頼の画面を開き、お客様の電話・住所・内容を見ながら、その場で日程を登録できます (登録すると依頼は対応完了)。送った内容は案件の「この案件への依頼」に残ります。`));
}

/** Next.js の redirect() が投げるもの (digest = NEXT_REDIRECT;<種類>;<URL>;<状態>;) の URL */
function redirectUrl(err: unknown): string | null {
  const digest = (err as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT;")) return null;
  return digest.split(";").slice(2, -2).join(";");
}

/**
 * 依頼 (メンション) の画面から日程を登録する (お客様のご要望 2026-11-25「メンションからの日程調整・予定登録」)。
 * mode = new (案件の予定を登録 = createScheduleEvent) / move (依頼を送った予定の日時・担当を変える = quickUpdateScheduleEvent)。
 * 予定の登録・変更は今までの処理 (権限・重複の確認・受注の日程との連動・お知らせ) のまま。登録できたら、close = 1 なら依頼を「報告・完了」にして依頼した人に知らせる
 */
export async function scheduleFromRequest(threadId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = `/messages/${threadId}`;
  const db0 = getDb();
  const t0 = db0.threads.find((x) => x.id === threadId);
  if (!t0 || !t0.taskStatus) fail("/messages", "依頼が見つかりません。");
  if (!canViewThread(user, t0)) fail("/messages", "この依頼を見る権限がありません。");
  const chain = caseChainOf(db0, t0.relatedId);
  if (!chain) fail(ret, "依頼の案件が見つかりません。");
  const mode = str(formData, "mode") === "move" && t0.eventId ? "move" : "new";
  const fd = new FormData();
  for (const k of ["date", "timeMode", "startTime", "endTime", "memo", "allowOverlap", "caseDuplicate"]) if (formData.has(k)) fd.set(k, str(formData, k));
  const assignees = [...new Set(formData.getAll("assigneeIds").map(String))];
  for (const a of assignees) fd.append("assigneeIds", a);
  fd.set("returnTo", ret);
  fd.set("back", ret);
  let run: () => Promise<unknown>;
  if (mode === "move") {
    fd.set("assigneesSent", "1");
    // 予定のメモは変えない (依頼の画面のメモ欄は新しい予定のときだけ)
    fd.delete("memo");
    run = () => quickUpdateScheduleEvent(t0.eventId!, fd);
  } else {
    const kind = str(formData, "kind");
    if (!SCHEDULE_KINDS.includes(kind as ScheduleKind) || SCHEDULE_KIND[kind as ScheduleKind].group !== "case") fail(ret, "予定の種類を選んでください。");
    fd.set("kind", kind);
    fd.set("caseRef", caseValue({ type: chain.head.type, id: chain.head.id }));
    fd.set("storeId", chain.head.storeId);
    fd.set("locationMode", "follow");
    const mode2 = str(formData, "timeMode");
    if (mode2 === "am" || mode2 === "pm") fd.set("slot", mode2);
    else if (mode2 !== "time") fd.set("allDay", "1");
    run = () => createScheduleEvent(fd);
  }
  // 予定の処理は最後に redirect する (成功は ?msg=、失敗は ?err=)。失敗はそのまま依頼の画面に戻す
  let message = "";
  try {
    await run();
  } catch (err) {
    const url = redirectUrl(err);
    if (!url) throw err;
    const u = new URL(url, "http://local");
    if (u.searchParams.get("err")) throw err;
    message = u.searchParams.get("msg") ?? "予定を登録しました。";
  }
  const close = str(formData, "close") === "1";
  let closed = false;
  const db1 = getDb();
  const ev = mode === "move" ? db1.schedule.find((x) => x.id === t0.eventId) : db1.schedule.filter((x) => x.createdBy === user.id && ((chain.order && x.orderId === chain.order.id) || (chain.quote && x.quoteId === chain.quote.id) || (chain.inquiry && x.inquiryId === chain.inquiry.id))).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
  const text = ev ? `日程を${mode === "move" ? "変更" : "登録"}しました: ${periodLabel(ev)} ${SCHEDULE_KIND[ev.kind].label} (担当: ${ev.assigneeIds.map((a) => db1.users.find((u) => u.id === a)?.name ?? "-").join("・")})` : "日程を登録しました。";
  if (!close) {
    // 完了にしないと選んだ: 依頼は対応中のまま。この予定で自動の完了 (request-autoclose.ts) が依頼を閉じないよう、印 (event keep) を残す
    await mutate((db) => {
      const t = db.threads.find((x) => x.id === threadId);
      if (!t || !t.taskStatus || t.taskStatus === "confirmed") return;
      const now = nowIso();
      t.updatedAt = now;
      t.participants = [...new Set([...t.participants, user.id])];
      db.messages.push({ id: newId("msg"), threadId, userId: user.id, body: `${text}\n(依頼は対応中のままにしました)`, at: now, mentions: [], event: "keep" });
    });
  }
  if (close) {
    await mutate((db) => {
      const t = db.threads.find((x) => x.id === threadId);
      if (!t || !t.taskStatus || t.taskStatus === "confirmed") return;
      const now = nowIso();
      const before = t.taskStatus;
      t.taskStatus = "confirmed";
      t.status = "done";
      t.acknowledgedAt ??= now;
      t.reportedAt ??= now;
      t.confirmedAt = now;
      t.confirmedBy = user.id;
      t.updatedAt = now;
      t.participants = [...new Set([...t.participants, user.id])];
      db.messages.push({ id: newId("msg"), threadId, userId: user.id, body: `${text}\n(予定の登録で、この依頼を対応完了にしました)`, at: now, mentions: t.createdBy !== user.id ? [t.createdBy] : [], event: "report" });
      addAudit(db, { userId: user.id, action: "status", entity: "thread", entityId: threadId, entityLabel: t.title, summary: `依頼を対応完了 (${text})`, storeId: t.storeId, changes: [{ field: "taskStatus", before, after: "confirmed" }] });
      closed = true;
    });
    if (closed) {
      const db2 = getDb();
      const t = db2.threads.find((x) => x.id === threadId);
      if (t) await sendAndRecord(taskNotices(db2, t, user.id, "report", text), user.id).catch((err) => console.warn("[case-request] report notice failed:", (err as Error).message));
    }
  }
  revalidatePath("/", "layout");
  redirect(withMsg(ret, `${message}${closed ? " 依頼を報告・対応完了にしました (依頼した人に知らせました)。" : ""}`));
}
