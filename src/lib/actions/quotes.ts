"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import { categoryName, isItemCategory, syncInvoiceLineCategories } from "@/lib/mgmt/categories";
import { closedReason } from "@/lib/mgmt/close";
import type { Approval, Database, OrderHandover, Quote, QuoteItem, ScheduleEvent, StoreId, User } from "@/lib/db/types";
import { AUTO_APPROVAL_NOTE, settleOwnApproval } from "@/lib/approval-decide";
import { addDays, toDateKey } from "@/lib/format";
import { CATEGORY_LABEL, CHANNEL_LABEL, SCHEDULE_KIND } from "@/lib/constants";
import { approvalSettings, manYen, quoteNeedsAdmin } from "@/lib/approval-rules";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { syncOrderEvent } from "@/lib/db/schedule";
import { cleanHandovers, handoverSpan, hasHandoverItems, suggestHandovers } from "@/lib/handover";
import { quoteHandoverLines } from "@/lib/handover-save";
import { approverLabel, approverRole, canSeeAllStores, skipsApproval } from "@/lib/auth/permissions";
import { relinkDocumentAttachments } from "@/lib/attachments";
import { documentSettings } from "@/lib/doc-settings";
import { parseTaxMode, quoteTotals, taxFields, taxModeOf, type TaxMode } from "@/lib/quote-calc";
import { siteInfoFromForm } from "@/lib/site-info";
import { plannedFromSiteInfo } from "@/lib/case-status";
import { syncHandoverMemo } from "@/lib/db/schedule";
import { isAdoptedVisit } from "@/lib/visit-adopt";
import { assertCaseStore, choice, fail, requireActionUser, resolveStoreId, safeReturn, str, withMsg } from "./guards";
import { caseSiteEvents, propagateOrderSite, refreshSiteEvents } from "@/lib/maps/store";
import { quoteCompletedLock, completedLockMessage } from "@/lib/case-access";
import { autoUnit } from "@/lib/line-kind";
import { buildCaseMap, caseHref, caseIdOf, quoteLinkForCase } from "@/lib/case-group";
import { scheduleCheckLink } from "@/lib/msg-link";
import { clearQuoteNext, markQuoteNext } from "@/lib/quote-next";
import { applyCustomerBasics, customerBasicsView, type CustomerBasicsResult, type CustomerBasicsView } from "@/lib/customer-basics-update";
import { canLinkToCustomer } from "@/lib/customer-link";
import { mentionNotices } from "@/lib/notify/events";
import { sendAndRecord } from "@/lib/notify/send";
import { adoptPlaceholderCase, resolvePlaceholderCustomer } from "@/lib/placeholder-customer";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { amendBlockedByInvoice } from "@/lib/invoice-sync";
import { placeTextOrEmpty, sameAddressText } from "@/lib/maps/address";
import { duplicateDeliveries, duplicateDeliveryMessage } from "@/lib/delivery-dup";
import { aggregatePosting } from "@/lib/posting-stages";
import { applyPendingInternalOrder } from "@/lib/internal-order-store";
import { registeredSiteOf } from "@/lib/maps/case-site";
import { titleFromItems } from "@/lib/doc-title";
import { followTitle, quoteHasInquiryTitle } from "@/lib/doc-title-sync";
import { linkCostingQuote } from "@/lib/costing/store";
import { casePersonOf, personFromForm } from "@/lib/case-person";
import { contactLine, personName } from "@/lib/customer-contacts";
import { applyQuoteSplit } from "@/lib/quote-split";

/**
 * 案件に見積を足すときのつながり (お客様のご要望 2026-11-26「■4」「■6」: 1 つの案件に見積を複数)。
 * 案件のどの記録の ID でも受け取り、案件の最初の記録にそろえてから src/lib/case-group.ts の quoteLinkForCase で決める
 * (問い合わせのある案件 → その問い合わせ (inquiryId)、ない案件 → 案件の ID (Quote.caseId))
 */
function caseQuoteLink(db: Database, id: string) {
  const map = buildCaseMap(db);
  const root = map.caseOf(id);
  return root ? quoteLinkForCase(db, root, map) : undefined;
}

function parseItems(formData: FormData, back: string): QuoteItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(str(formData, "items") || "[]");
  } catch {
    fail(back, "明細の形式が不正です。");
  }
  if (!Array.isArray(raw) || raw.length === 0) fail(back, "明細を 1 行以上入力してください。");
  const items: QuoteItem[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const qty = Number(r.qty);
    const unitPrice = Number(r.unitPrice);
    const name = String(r.name ?? "").trim();
    if (!name) continue;
    if (!Number.isFinite(qty) || qty <= 0) fail(back, `「${name}」の数量が不正です。`);
    // 値引きの行は単価がマイナス
    if (!Number.isFinite(unitPrice)) fail(back, `「${name}」の単価が不正です。`);
    items.push({
      id: newId("qi"),
      productId: r.productId ? String(r.productId) : undefined,
      name,
      spec: r.spec ? String(r.spec) : undefined,
      qty,
      // 単位が空なら品名・仕様から (src/lib/line-kind.ts。なければ「式」)。画面 (QuoteEditor) は入力のたびに自動で選ぶ
      unit: String(r.unit ?? "").trim().slice(0, 10) || autoUnit(name, r.spec ? String(r.spec) : undefined, r.productId ? getDb().products.find((p) => p.id === String(r.productId))?.category : undefined) || "式",
      unitPrice,
      amount: Math.round(qty * unitPrice),
      // 管理会計の品目 (明細で選んだときだけ。空なら商品の品目 → 見積の種別から決める)
      itemCategory: isItemCategory(getDb(), String(r.itemCategory ?? "")) ? String(r.itemCategory) : undefined,
      // 畳床 (管理会計の材料マスタの畳床。選んだときだけ)
      dokoMaterialId: r.dokoMaterialId && getDb().materials.some((m) => m.id === String(r.dokoMaterialId) && m.kind === "doko") ? String(r.dokoMaterialId) : undefined,
    });
  }
  if (items.length === 0) fail(back, "明細を 1 行以上入力してください。");
  return items;
}

/** 明細の管理会計の項目 (品目・畳床) だけの違い (金額・品名・数量などは同じ前提) */
function categoryChanges(before: QuoteItem[], after: QuoteItem[]): { line: number; name: string; field: "itemCategory" | "dokoMaterialId"; before?: string; after?: string }[] {
  if (before.length !== after.length) return [];
  return after.flatMap((it, k) =>
    (["itemCategory", "dokoMaterialId"] as const).flatMap((f) => ((it[f] ?? "") !== (before[k][f] ?? "") ? [{ line: k + 1, name: it.name, field: f, before: before[k][f], after: it[f] }] : [])),
  );
}

/** 施工場所 (お客様の住所と違うとき) と領収書の宛名。フォームに欄がないときは undefined (変更しない) */
function siteFieldsOf(formData: FormData): { siteAddress?: string; receiptName?: string } | undefined {
  if (!formData.has("siteAddress") && !formData.has("receiptName")) return undefined;
  // 印・記号だけ (手書き見積書の「㋜」など) は施工場所にしない (maps/address.ts の isPlaceText。2026-11-27)
  return { siteAddress: placeTextOrEmpty(str(formData, "siteAddress")) || undefined, receiptName: str(formData, "receiptName").slice(0, 100) || undefined };
}

/**
 * 施工場所・領収書の宛名を見積に反映する (金額に関わらないので承認は不要)。受注済みなら受注にも反映する。
 * 変更があった項目の監査ログを書き、変更の一覧を返す
 */
function applySiteFields(db: Database, q: Quote, next: { siteAddress?: string; receiptName?: string }, user: User): string[] {
  const before = { siteAddress: q.siteAddress, receiptName: q.receiptName };
  const changes = (["siteAddress", "receiptName"] as const).filter((f) => (before[f] ?? "") !== (next[f] ?? "")).map((f) => ({ field: f, before: before[f], after: next[f] }));
  if (!changes.length) return [];
  const follow = changes.some((c) => c.field === "siteAddress") ? caseSiteEvents(db, [q.id, q.inquiryId, q.orderId]) : [];
  q.siteAddress = next.siteAddress;
  q.receiptName = next.receiptName;
  addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: q.id, entityLabel: q.number, summary: `${changes.map((c) => (c.field === "siteAddress" ? "施工場所" : "領収書の宛名")).join("・")}を変更`, storeId: q.storeId, changes });
  // 問い合わせに同じ現場住所があれば、案件の現場住所としてそろえる (見積だけ直して、問い合わせに前の現場が残らないように)
  const inq = q.inquiryId && changes.some((c) => c.field === "siteAddress") ? db.inquiries.find((i) => i.id === q.inquiryId && !i.deleted) : undefined;
  if (inq?.siteAddress && (!before.siteAddress || sameAddressText(inq.siteAddress, before.siteAddress))) {
    const b = inq.siteAddress;
    inq.siteAddress = next.siteAddress;
    inq.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `見積 ${q.number} の変更に合わせて現場住所を変更`, storeId: inq.storeId, changes: [{ field: "siteAddress", before: b, after: next.siteAddress ?? null }] });
  }
  const o = q.orderId ? db.orders.find((x) => x.id === q.orderId && x.status !== "cancelled") : undefined;
  if (o) {
    const customer = db.customers.find((c) => c.id === q.customerId);
    const ob = { siteAddress: o.siteAddress, receiptName: o.receiptName };
    if (changes.some((c) => c.field === "siteAddress")) o.siteAddress = next.siteAddress || customer?.address || o.siteAddress;
    if (changes.some((c) => c.field === "receiptName")) o.receiptName = next.receiptName;
    const oc = (["siteAddress", "receiptName"] as const).filter((f) => (ob[f] ?? "") !== (o[f] ?? "")).map((f) => ({ field: f, before: ob[f], after: o[f] }));
    if (oc.length) {
      o.updatedAt = nowIso();
      if (oc.some((c) => c.field === "siteAddress") && db.schedule.some((e) => e.orderId === o.id && e.source === "order")) syncOrderEvent(db, o, user.id);
      if (oc.some((c) => c.field === "siteAddress")) propagateOrderSite(db, user, o, ob.siteAddress);
      addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `見積 ${q.number} の変更に合わせて${oc.map((c) => (c.field === "siteAddress" ? "施工場所" : "領収書の宛名")).join("・")}を変更`, storeId: o.storeId, changes: oc });
    }
  }
  refreshSiteEvents(db, user, follow);
  return changes.map((c) => c.field);
}

function calc(items: QuoteItem[], discount: number, mode: TaxMode = "excluded") {
  return quoteTotals(items, discount, mode);
}

/** フォームの税の書き方 (内税・外税・非課税。src/lib/quote-calc.ts) */
const taxModeIn = (fd: FormData): TaxMode => parseTaxMode({ taxMode: str(fd, "taxMode"), taxIncluded: str(fd, "taxIncluded") });

/** 見積・受注の承認者: 担当店舗の店長 (金額にかかわらず。お客様の決定 2026-11-29)。本部の案件・承認できる店長がいない店舗・基準額を決めたときの基準額以上は管理者 */
function requiredRole(db: Database, storeId: StoreId, amount: number, requesterId: string): "store_manager" | "admin" {
  return approverRole(db.users, storeId, quoteNeedsAdmin(db, amount), requesterId);
}

/**
 * 見積の確定 (承認の申請)。見積の登録は誰でも承認不要 (お客様の決定 2026-12-01「■4」。permissions.ts の NO_APPROVAL_TYPES) なので、
 * 申請と同時に承認済みにする (auto = true。承認の記録は「承認不要のため承認を省略」として残す)
 */
function requestApproval(db: Database, q: Quote, user: User, comment?: string): { role: "store_manager" | "admin"; auto: boolean } {
  const role = requiredRole(db, q.storeId, q.total, user.id);
  const own = skipsApproval(user, "quote");
  const approval: Approval = {
    id: newId("ap"),
    type: "quote",
    targetId: q.id,
    title: `${q.number} ${q.title}`,
    amount: q.total,
    storeId: q.storeId,
    requestedBy: user.id,
    requiredRole: role,
    status: "pending",
    requestComment: comment || undefined,
    createdAt: nowIso(),
  };
  db.approvals.push(approval);
  q.status = "pending_approval";
  addAudit(db, { userId: user.id, action: "submit", entity: "quote", entityId: q.id, entityLabel: q.number, summary: own ? `見積を確定 (承認不要 · 合計 ${q.total.toLocaleString("ja-JP")}円)` : `見積の承認を申請 (${approverLabel(role, quoteNeedsAdmin(db, q.total), manYen(approvalSettings(db).quoteAdminThreshold))})`, storeId: q.storeId });
  return { role, auto: settleOwnApproval(db, approval, user, `/quotes/${q.id}`) };
}

/** 申請のあとの案内 (管理者の申請は承認を省略して承認済み) */
const submittedText = (r: { role: string; auto: boolean }) => (r.auto ? "確定しました (承認は不要です)。" : `${r.role === "admin" ? "管理者" : "店長"}へ承認を申請しました。`);

/**
 * 見積の作成の画面へ戻る先。取込書類・問い合わせ・お客様を付けて戻す
 * (付けないと、入力の誤りで戻ったときに手書き見積書の読取結果が消えて、空の画面になる)
 */
function newQuoteBack(formData: FormData): string {
  const qs = new URLSearchParams();
  for (const k of ["documentId", "pattern", "inquiryId", "caseId", "customerId", "copyFrom", "returnTo"]) {
    const v = str(formData, k);
    if (v) qs.set(k, v);
  }
  const s = qs.toString();
  return s ? `/quotes/new?${s}` : "/quotes/new";
}

/** 取込書類から見積を作れるか (見積・受注などの登録先がまだない。顧客・問い合わせに添付しただけのものは作れる) */
const docBlocksQuote = (doc: { linkedType?: string; linkedId?: string; status: string }) =>
  doc.status === "discarded" || Boolean(doc.linkedId && doc.linkedType !== "customer" && doc.linkedType !== "inquiry");

export async function createQuote(formData: FormData) {
  const user = await requireActionUser();
  const back = newQuoteBack(formData);
  let customerId = str(formData, "customerId");
  if (!customerId) fail(back, "お客様を選択してください。");
  const items = parseItems(formData, back);
  // 件名: 空欄なら明細から作る (問い合わせの言葉は使わない。お客様のご要望 2026-11-30。src/lib/doc-title.ts)
  const title = (str(formData, "title") || titleFromItems(items) || "工事一式").slice(0, 120);
  const intent = str(formData, "intent");
  const id = newId("q");
  let submitted = "";
  let customerNote = "";
  const approvalIds: string[] = [];
  // 見積の登録の画面で直したお客様の情報 (お客様のご要望 2026-12-02「■3」。src/lib/customer-basics-update.ts)
  let basics = undefined as CustomerBasicsResult | undefined;
  // 1 枚に 2 パターン以上の見積が書かれた手書き見積書をパターンごとに登録する (お客様のご要望 2026-12-09「⑤」。src/lib/quote-patterns.ts)
  const patternNo = Math.trunc(Number(str(formData, "pattern")) || 0);
  const patternCount = Math.trunc(Number(str(formData, "patternCount")) || 0);
  const byPattern = patternNo >= 1 && patternCount >= 2 && patternNo <= patternCount;
  let nextPattern = 0;
  await mutate((db) => {
    const documentId = str(formData, "documentId");
    const doc = documentId ? db.documents.find((d) => d.id === documentId) : undefined;
    const patternQuotes = { ...((doc?.extracted?._patternQuotes ?? {}) as Record<string, string>) };
    const livePattern = (k: number) => {
      const qid = patternQuotes[String(k)];
      return qid ? db.quotes.find((x) => x.id === qid && !x.deleted) : undefined;
    };
    // 同じ用紙の別パターン: 最初のパターンの見積にした取込書類からも作れる (同じパターンを 2 回は作らない)
    const sheetSibling = Boolean(doc && byPattern && doc.status !== "discarded" && doc.linkedType === "quote" && Object.keys(patternQuotes).some((k) => livePattern(Number(k))));
    if (doc && byPattern && livePattern(patternNo)) fail(`/quotes/${livePattern(patternNo)!.id}`, `この見積書のパターン${patternNo} は、見積 ${livePattern(patternNo)!.number} として登録済みです。`);
    if (doc && docBlocksQuote(doc) && !sheetSibling) fail("/capture?doc=" + doc.id, "この取込書類はすでに登録済み (または破棄済み) です。");
    // 予定表から取り込んだ案件の仮のお客様: 既存のお客様に紐付ける / 読み取った内容で正式に登録する (src/lib/placeholder-customer.ts)
    const placeholderId = str(formData, "placeholderId");
    if (placeholderId) {
      const r = resolvePlaceholderCustomer(db, user, {
        placeholderId,
        action: str(formData, "placeholderAction"),
        customerId,
        caseRecordId: str(formData, "inquiryId") || (str(formData, "caseId") === "new" ? "" : str(formData, "caseId")) || undefined,
        name: str(formData, "promoteName"),
        kana: str(formData, "promoteKana"),
        phone: str(formData, "promotePhone"),
        address: str(formData, "promoteAddress"),
      });
      if (r.error) fail(back, r.error);
      customerId = r.customerId;
      customerNote = r.note ?? "";
    }
    const customer = db.customers.find((c) => c.id === customerId);
    if (!customer) fail(back, "お客様が見つかりません。");
    // 店舗のロールは自店舗のお客様だけ (一覧で見えないお客様の見積を作らない)。店長は全店舗のお客様 (permissions.ts の canEditCaseStore)
    assertCaseStore(user, customer.storeId, back);
    // お客様の情報の確認・更新の欄 (選んだお客様の欄のときだけ。仮のお客様は上の紐付け・登録で済んでいる)
    if (!placeholderId && str(formData, "custFor") === customer.id) {
      const r = applyCustomerBasics(db, user, customer, { name: str(formData, "custName"), kana: str(formData, "custKana"), address: str(formData, "custAddress"), addPhone: str(formData, "custAddPhone") }, { reason: "見積の登録のときに見積書の内容に合わせて更新" });
      if (r.error) fail(back, r.error);
      basics = r;
      if (r.note) customerNote = [customerNote, r.note].filter(Boolean).join(" ");
      if (r.approvalId) approvalIds.push(r.approvalId);
    }
    // 案件から作る見積 (caseId): 問い合わせのある案件はその問い合わせ、ない案件は案件の ID でつなぐ
    // "new" = お客様の画面・見積の一覧などから開いて「新しい案件として作成」を選んだ (src/components/features/QuoteCaseChoice.tsx)
    const caseIdIn = str(formData, "caseId") === "new" ? "" : str(formData, "caseId");
    const caseLink = caseIdIn ? caseQuoteLink(db, caseIdIn) : undefined;
    if (caseIdIn && !caseLink) fail(back, "見積を足す案件が見つかりません。案件の画面から開き直してください。");
    if (caseLink?.customerId && caseLink.customerId !== customerId) {
      // 予定表 (スプレッドシート) から移行した仮のお客様の案件 (同じお客様らしい案件を選んだとき): 案件と予定をこのお客様の案件にする (お客様のご連絡 2026-11-27)
      const owner = caseLink.customerId;
      const adopt = isPlaceholderCustomer(db.customers.find((c) => c.id === owner)) ? adoptPlaceholderCase(db, user, caseIdIn, customer) : undefined;
      if (!adopt?.adopted) fail(back, adopt?.error ?? "案件のお客様と違うお客様が選ばれています。案件のお客様を選ぶか、お客様の画面から見積を作成してください。");
      if (adopt.note) customerNote = [customerNote, adopt.note].filter(Boolean).join(" ");
    }
    const inquiryId = str(formData, "inquiryId") || caseLink?.inquiryId || "";
    // 店舗のロールの見積は自店舗。ただし、ほかの店舗の問い合わせ・案件から作る見積 (店長) は、その問い合わせ・案件の店舗の見積にする
    const fromInquiry = inquiryId ? db.inquiries.find((i) => i.id === inquiryId) : undefined;
    if (fromInquiry) assertCaseStore(user, fromInquiry.storeId, back);
    const caseStore = !fromInquiry && caseLink?.storeId ? caseLink.storeId : undefined;
    if (caseStore) assertCaseStore(user, caseStore, back);
    const contextStore = fromInquiry?.storeId ?? caseStore;
    // 全店舗のロール: 選んだ店舗 (画面は問い合わせ・案件の店舗を初めから選んでいる。「お客様の担当店舗」= 空ならお客様の店舗)。店舗の欄がない呼び出しは問い合わせ・案件の店舗
    const storeId = contextStore && !canSeeAllStores(user) ? contextStore : resolveStoreId(user, str(formData, "storeId"), formData.has("storeId") ? customer.storeId : (contextStore ?? customer.storeId));
    assertCaseStore(user, storeId, back);
    const today = toDateKey(new Date());
    const now = nowIso();
    // 既存の見積を複製して作った見積 (お客様のご要望 2026-12-11「■11」): 複製元は読むだけで変えない。変更履歴に複製元の番号を残す
    const copySrc = str(formData, "copyFrom") ? db.quotes.find((x) => x.id === str(formData, "copyFrom")) : undefined;
    const taxMode = taxModeIn(formData);
    const t = calc(items, Number(str(formData, "discount")) || 0, taxMode);
    if (t.total <= 0) fail(back, "合計が 0 円以下です。明細を確認してください。");
    const estimator = str(formData, "estimatorId");
    const quoteDate = str(formData, "quoteDate");
    const handedOver = formData.get("handedOver") === "on";
    const q: Quote = {
      id,
      number: nextNumber(db, "Q", db.quotes, today),
      version: 1,
      customerId,
      inquiryId: inquiryId || undefined,
      // 問い合わせのない案件 (見積・受注から始まった案件) に足した見積は、その案件の ID (src/lib/case-group.ts)
      ...(!inquiryId && caseLink?.caseId ? { caseId: caseLink.caseId } : {}),
      storeId,
      title,
      category: choice(formData, "category", CATEGORY_LABEL, "tatami"),
      items,
      ...t,
      status: "draft",
      validUntil: str(formData, "validUntil") || addDays(today, documentSettings(db).quoteValidDays),
      createdBy: user.id,
      notes: str(formData, "notes") || undefined,
      workDetails: str(formData, "workDetails") || undefined,
      source: choice(formData, "source", ["manual", "ocr", "ai_phone"] as const, "manual"),
      documentId: str(formData, "documentId") || undefined,
      ...taxFields(taxMode),
      siteInfo: siteInfoFromForm(formData),
      ...(fromInquiry?.postingStages ? { postingStages: fromInquiry.postingStages } : {}),
      ...(fromInquiry?.internalReceivedStoreId ? { internalReceivedStoreId: fromInquiry.internalReceivedStoreId } : {}),
      paperNo: str(formData, "paperNo") || undefined,
      // 「なし」(none) = 見積担当を決めない (経営ダッシュボード・インセンティブの営業担当は作成者)
      estimatorId: estimator === "none" ? undefined : estimator && db.users.some((u) => u.id === estimator) ? estimator : user.id,
      ...(siteFieldsOf(formData) ?? {}),
      handedOver: handedOver || undefined,
      issuedAt: handedOver && /^\d{4}-\d{2}-\d{2}$/.test(quoteDate) ? quoteDate : undefined,
      createdAt: now,
      updatedAt: now,
    };
    // 先方の担当者 (法人・施設。お客様のご要望 2026-12-03)
    const person = personFromForm(customer, (n) => str(formData, n), () => newId("cc"));
    if (person.error) fail(back, person.error);
    if (person.personId) q.customerPersonId = person.personId;
    if (person.added) addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: customer.id, entityLabel: `${customer.code} ${customer.name}`, summary: `先方の担当者を登録: ${personName(person.added)} (見積 ${q.number} から)`, storeId: customer.storeId, changes: [{ field: "persons", before: null, after: contactLine(person.added) }] });
    const siteEvents = caseSiteEvents(db, [inquiryId]);
    db.quotes.push(q);
    if (doc && byPattern) {
      patternQuotes[String(patternNo)] = id;
      doc.extracted = { ...(doc.extracted ?? {}), _patternQuotes: patternQuotes };
      for (let k = 1; k <= patternCount; k++) if (!livePattern(k)) { nextPattern = k; break; }
    }
    // 登録した人が「受注登録する / 見積のみ」を選ぶまで、見積の画面に選択の画面を出す (お客様のご要望 2026-12-02「■1」。src/lib/quote-next.ts)。
    // 同じ用紙の別パターンを続けて作るときは、最後のパターンの見積で選ぶ
    if (!nextPattern) markQuoteNext(db, id, user.id, now);
    // 登録した内容も変更履歴に残す (お客様のご要望 2026-12-01「■4」: いつ・誰が・何を登録したか)
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "quote",
      entityId: id,
      entityLabel: q.number,
      summary: `見積を作成 (${customer.name} 様 / ${title} / ${t.total.toLocaleString("ja-JP")}円${byPattern ? ` / 手書き見積書のパターン${patternNo} (${patternCount} パターン中)` : ""}${copySrc ? ` / 見積 ${copySrc.number} を複製` : ""})`,
      storeId,
      changes: [
        ...(copySrc ? [{ field: "copiedFrom", before: null, after: copySrc.number }] : []),
        { field: "title", before: null, after: title },
        { field: "total", before: null, after: t.total },
        { field: "items", before: null, after: items.map((i) => `${i.name}${i.spec ? ` ${i.spec}` : ""} ${i.qty}${i.unit} × ${i.unitPrice.toLocaleString("ja-JP")}円`).join(" / ").slice(0, 500) },
        ...(q.siteAddress ? [{ field: "siteAddress", before: null, after: q.siteAddress }] : []),
      ],
    });
    // 原価・粗利の計算から作った見積 (src/lib/costing/。計画の粗利率を計算の記録に残す)
    const costingId = str(formData, "costingId");
    if (costingId) linkCostingQuote(db, costingId, q, user.id, now, "見積書を作成");
    const inq = db.inquiries.find((i) => i.id === q.inquiryId);
    if (inq) {
      inq.quoteId = id;
      if (inq.status === "new" || inq.status === "in_progress") inq.status = "quoted";
      inq.updatedAt = now;
    }
    // 見積で現場住所が決まったら、案件の場所に合わせている予定の場所も現場にする (お客様のご要望 2026-12-01「■1」)
    refreshSiteEvents(db, user, siteEvents);
    if (doc) {
      doc.status = "confirmed";
      doc.linkedType = "quote";
      // 別パターンの見積は、取込書類のつながりを最初のパターンの見積のままにする (元の写真も最初のパターンの見積に付く)
      if (!doc.linkedId || !sheetSibling) doc.linkedId = id;
      relinkDocumentAttachments(db, doc.id, { type: "quote", id, customerId: q.customerId, storeId });
    }
    if (intent === "submit") {
      submitted = submittedText(requestApproval(db, q, user));
      approvalIds.push(db.approvals[db.approvals.length - 1].id);
    }
  });
  await notifyNewApprovals(approvalIds, user.id);
  const sent = basics?.notice;
  if (sent) {
    // お客様の重要な情報の変更のお知らせ (顧客の変更の画面と同じ。社内連絡のメンション)
    const db = getDb();
    const t = db.threads.find((x) => x.id === sent.thread.id);
    if (t) await sendAndRecord(mentionNotices(db, t, sent.message, `${user.name} さんが顧客情報を変更しました (お知らせ)。`), user.id);
    revalidatePath(`/customers/${customerId}`);
  }
  revalidatePath("/quotes");
  // 予定表の小さな画面などから作った見積の戻り先 (returnTo) は、「受注登録する / 見積のみ」を選んだあとに戻る
  const ret = safeReturn(str(formData, "returnTo"), "");
  // 見積の画面で「受注登録する」「見積のみ」のどちらかを必ず選ぶ (?next=1。お客様のご要望 2026-11-26「②」・2026-12-02「■1」受注登録のし忘れを防ぐ)
  const lead = customerNote ? `${customerNote} ` : "";
  if (nextPattern) {
    // 同じ用紙の次のパターンを、同じお客様・同じ案件の見積として続けて作る
    const q = getDb().quotes.find((x) => x.id === id);
    const next = new URLSearchParams({ documentId: str(formData, "documentId"), pattern: String(nextPattern), caseId: id, customerId: q?.customerId ?? customerId, ...(ret ? { returnTo: ret } : {}) });
    redirect(withMsg(`/quotes/new?${next.toString()}`, `${lead}パターン${patternNo} を見積 ${q?.number ?? ""} として登録しました。続けてパターン${nextPattern} を確かめて登録してください。`));
  }
  redirect(withMsg(`/quotes/${id}?next=1${ret ? `&returnTo=${encodeURIComponent(ret)}` : ""}`, lead + (intent === "submit" ? `見積を作成し、${submitted}` : "見積を下書き保存しました。") + "「受注登録する」か「見積のみ」を選んでください。"));
}

/**
 * 見積を登録したあとの「見積のみ」(受注はまだ。お客様のご要望 2026-12-02「■1」)。選んだことを変更履歴に残し、元の画面 (returnTo)・案件の画面へ戻る。
 * あとで受注になったら、見積の画面・案件の画面・TEL待ち一覧の「受注にする」から
 */
export async function finishQuoteOnly(id: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "");
  let number = "";
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    number = q.number;
    assertCaseStore(user, q.storeId, `/quotes/${id}`);
    if (clearQuoteNext(db, id, user.id, nowIso())) addAudit(db, { userId: user.id, action: "status", entity: "quote", entityId: id, entityLabel: q.number, summary: "見積の登録のあと「見積のみ」を選択 (受注はまだ)", storeId: q.storeId });
  });
  revalidatePath(`/quotes/${id}`);
  const db = getDb();
  const root = caseIdOf(db, id);
  redirect(withMsg(ret || (root ? caseHref(root) : `/quotes/${id}`), `見積 ${number} を「見積のみ」で登録しました (受注はまだです)。受注が決まったら、見積・案件の画面の「受注にする」から登録できます。`));
}

/** 見積の登録の画面の「お客様の情報の確認」に出す、選んだお客様の登録内容 (紐付けできるお客様だけ。src/components/features/QuoteCustomerCheck.tsx) */
export async function loadCustomerBasics(customerId: string): Promise<CustomerBasicsView | null> {
  const user = await requireActionUser();
  const db = getDb();
  const c = db.customers.find((x) => x.id === customerId);
  if (!c || !canLinkToCustomer(db, user, c)) return null;
  return customerBasicsView(c);
}

export async function updateQuote(id: string, formData: FormData) {
  const user = await requireActionUser();
  // 予定表の小さな画面から明細を直したときは、その画面に戻る (returnTo。お客様のご要望 2026-11-25「③」)
  const ret = safeReturn(str(formData, "returnTo"), "");
  // 見積の編集の画面を「見積書を修正」から開いたとき: 入力の誤りは編集の画面に戻し (errorTo)、保存したら元の画面 (returnTo) へ (お客様のご要望 2026-12-11「■10」)
  const back = safeReturn(str(formData, "errorTo"), "") || ret || `/quotes/${id}/edit`;
  const items = parseItems(formData, back);
  const intent = str(formData, "intent");
  let message = "見積を更新しました。";
  const approvalIds: string[] = [];
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    const lock = quoteCompletedLock(db, user, q);
    if (lock.locked) fail(`/quotes/${id}`, completedLockMessage(lock.reason));
    const taxMode = taxModeIn(formData);
    const taxIncluded = taxMode === "included";
    const taxExempt = taxMode === "exempt";
    const t = calc(items, Number(str(formData, "discount")) || 0, taxMode);
    if (t.total <= 0) fail(back, "合計が 0 円以下です。明細を確認してください。");
    const now = nowIso();
    const site = siteFieldsOf(formData);
    if (q.status === "draft") {
      if (site) applySiteFields(db, q, site, user);
      q.taxIncluded = taxIncluded || undefined;
      q.taxExempt = taxExempt || undefined;
      const est = str(formData, "estimatorId");
      if (est === "none") delete q.estimatorId;
      else if (est && db.users.some((u) => u.id === est)) q.estimatorId = est;
      const titleBefore = q.title;
      q.title = (str(formData, "title") || titleFromItems(items) || q.title).slice(0, 120);
      if (q.title !== titleBefore) followTitle(db, { quoteId: q.id }, titleBefore, q.title, now);
      q.category = choice(formData, "category", CATEGORY_LABEL, q.category);
      q.validUntil = str(formData, "validUntil") || q.validUntil;
      q.notes = str(formData, "notes") || undefined;
      q.workDetails = str(formData, "workDetails") || undefined;
      q.items = items;
      Object.assign(q, t);
      q.updatedAt = now;
      addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: id, entityLabel: q.number, summary: `見積 (下書き) を更新 (合計 ${t.total.toLocaleString("ja-JP")}円)`, storeId: q.storeId });
      if (str(formData, "costingId")) linkCostingQuote(db, str(formData, "costingId"), q, user.id, now, "見積書 (下書き) に反映");
      if (intent === "submit") {
        const r = requestApproval(db, q, user);
        approvalIds.push(db.approvals[db.approvals.length - 1].id);
        message = `見積を更新し、${submittedText(r)}`;
      }
    } else if (q.status === "approved" || q.status === "sent" || q.status === "accepted") {
      if (q.pendingChange) fail(`/quotes/${id}`, "すでに承認待ちの変更があります。");
      const title = (str(formData, "title") || titleFromItems(items) || q.title).slice(0, 120);
      const workDetails = str(formData, "workDetails");
      const notes = str(formData, "notes");
      const sameItems = JSON.stringify(items.map((i) => [i.name, i.spec ?? "", i.qty, i.unit, i.unitPrice])) === JSON.stringify(q.items.map((i) => [i.name, i.spec ?? "", i.qty, i.unit, i.unitPrice]));
      const sameExceptTitle = sameItems && t.discount === q.discount && taxMode === taxModeOf(q) && workDetails === (q.workDetails ?? "") && notes === (q.notes ?? "");
      const titleChanged = title !== q.title;
      const sameContent = sameExceptTitle && !titleChanged;
      const siteChanged = Boolean(site) && ((site!.siteAddress ?? "") !== (q.siteAddress ?? "") || (site!.receiptName ?? "") !== (q.receiptName ?? ""));
      const cats = sameItems ? categoryChanges(q.items, items) : [];
      // 件名・施工場所・領収書の宛名・明細の品目 (管理会計の分類) だけの変更は、承認・変更理由なしで反映する (金額・契約内容に関わらない。
      // 件名はお客様のご要望 2026-11-30「件名を任意に変更できるように」。版は増やさない)
      if (sameExceptTitle && (titleChanged || siteChanged || cats.length)) {
        const done: string[] = [];
        if (titleChanged) {
          const before = q.title;
          q.title = title;
          const followed = followTitle(db, { quoteId: q.id }, before, title, now);
          addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: id, entityLabel: q.number, summary: `件名を変更: ${before} → ${title}${followed.length ? ` (${followed.join("・")}にも反映)` : ""}`, storeId: q.storeId, changes: [{ field: "title", before, after: title }] });
          done.push(followed.length ? `件名 (${followed.join("・")}にも反映)` : "件名");
        }
        if (siteChanged) done.push(...applySiteFields(db, q, site!, user).map((f) => (f === "siteAddress" ? "施工場所" : "領収書の宛名")));
        if (cats.length) {
          const ord = q.orderId ? db.orders.find((o) => o.id === q.orderId) : undefined;
          const closedCat = ord?.salesDate ? closedReason(db, ord.salesDate, "明細の品目・畳床の変更") : null;
          if (closedCat) fail(back, closedCat);
          cats.forEach((c) => (q.items[c.line - 1][c.field] = c.after));
          syncInvoiceLineCategories(db, q.orderId, q.items, now);
          const show = (c: (typeof cats)[number], v?: string) => (!v ? "自動" : c.field === "itemCategory" ? categoryName(db, v) : (db.materials.find((m) => m.id === v)?.name ?? v));
          addAudit(db, { userId: user.id, action: "update", entity: "quote", entityId: id, entityLabel: q.number, summary: `明細の${cats.some((c) => c.field === "dokoMaterialId") ? "品目・畳床" : "品目"} (管理会計) を変更: ${cats.map((c) => `${c.line} 行目 ${c.name} ${c.field === "dokoMaterialId" ? "畳床 " : ""}${show(c, c.before)} → ${show(c, c.after)}`).join(" / ")}`, storeId: q.storeId, changes: cats.map((c) => ({ field: `items.${c.line}.${c.field}`, before: c.before ?? null, after: c.after ?? null })) });
          done.push(cats.some((c) => c.field === "dokoMaterialId") ? "明細の品目・畳床" : "明細の品目");
        }
        q.updatedAt = now;
        message = `${done.join("・")}を変更しました${siteChanged && q.orderId ? " (受注にも反映しました)" : ""}。`;
        return;
      }
      if (sameContent) fail(back, "変更された内容がありません。");
      // 入金の記録がある・まとめ請求の請求書は直さない。受注 1 件の入金前の請求書は反映のときに同じ明細・金額に直す (src/lib/invoice-sync.ts。お客様のご要望 2026-11-27「■1」)
      const invoiceBlock = amendBlockedByInvoice(db, { quoteId: q.id });
      if (invoiceBlock) fail(ret || `/quotes/${id}`, invoiceBlock);
      // 差額が少ない変更 (仕様・品名・数量だけで金額が同じものを含む) は承認なし・理由は省略可 (お客様のご要望 2026-11-25「⑥」。approval-decide.ts の smallAmountChange)
      const limit = approvalSettings(db).smallChangeLimit;
      const small = limit > 0 && Math.abs(t.total - q.total) <= limit;
      const reason = str(formData, "reason") || (small ? (t.total === q.total ? "仕様・内容の変更" : `金額の変更 (差額 ¥${Math.abs(t.total - q.total).toLocaleString("ja-JP")})`) : "");
      if (!reason) fail(back, `確定済みの見積の変更で、差額が${manYen(limit)}を超えるときは変更理由が必要です (承認者と変更履歴に記録されます)。`);
      if (siteChanged) applySiteFields(db, q, site!, user);
      q.pendingChange = { items, ...t, taxIncluded, taxExempt, title, workDetails, notes, reason, requestedBy: user.id, requestedAt: now };
      q.updatedAt = now;
      // 売上確定のあと (施工完了・請求済・入金済) の修正は店長の承認 (金額の基準で管理者に回さない)。店長・管理者は自分の権限で反映 (settleOwnApproval)
      const confirmedSales = db.orders.some((o) => o.quoteId === q.id && ["completed", "invoiced", "paid"].includes(o.status));
      const role = confirmedSales ? approverRole(db.users, q.storeId, false, user.id) : requiredRole(db, q.storeId, Math.max(t.total, q.total), user.id);
      const amend: Approval = {
        id: newId("ap"),
        type: "quote_amend",
        targetId: q.id,
        title: `${q.number} ${q.title} (${t.total !== q.total ? "金額変更" : "内容変更"} 第${q.version + 1}版)`,
        amount: t.total,
        storeId: q.storeId,
        requestedBy: user.id,
        requiredRole: role,
        status: "pending",
        requestComment: `${t.total !== q.total ? `変更前 ¥${q.total.toLocaleString("ja-JP")} → 変更後 ¥${t.total.toLocaleString("ja-JP")}` : `金額の変更なし (¥${q.total.toLocaleString("ja-JP")})`}${title !== q.title ? ` / 件名: ${title}` : ""}${workDetails !== (q.workDetails ?? "") ? " / 施工内容を変更" : ""} / 理由: ${reason}`,
        createdAt: now,
      };
      db.approvals.push(amend);
      approvalIds.push(amend.id);
      addAudit(db, { userId: user.id, action: "submit", entity: "quote", entityId: id, entityLabel: q.number, summary: `確定見積の金額変更を申請 (${q.total.toLocaleString("ja-JP")}円 → ${t.total.toLocaleString("ja-JP")}円)`, storeId: q.storeId, changes: [{ field: "total", before: q.total, after: t.total }] });
      if (str(formData, "costingId")) linkCostingQuote(db, str(formData, "costingId"), q, user.id, now, "見積書の変更を申請");
      message = settleOwnApproval(db, amend, user, `/quotes/${id}`)
        ? `${AUTO_APPROVAL_NOTE}し、変更を第${q.version}版として反映しました。`
        : `変更を申請しました。${role === "admin" ? "管理者" : "店長"}の承認後に第${q.version + 1}版として反映されます。`;
    } else {
      fail(`/quotes/${id}`, "この状態の見積は編集できません。");
    }
  });
  await notifyNewApprovals(approvalIds, user.id);
  revalidatePath("/quotes");
  if (ret) revalidatePath("/schedule");
  redirect(withMsg(ret || `/quotes/${id}`, message));
}

export async function submitQuote(id: string) {
  const user = await requireActionUser();
  const back = `/quotes/${id}`;
  let submitted = "";
  let approvalId = "";
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    if (q.status !== "draft") fail(back, "下書きの見積のみ確定できます。");
    const r = requestApproval(db, q, user);
    submitted = r.auto ? "見積を確定しました (承認は不要です)。" : submittedText(r);
    approvalId = db.approvals[db.approvals.length - 1].id;
  });
  await notifyNewApprovals([approvalId], user.id);
  revalidatePath(back);
  redirect(withMsg(back, submitted));
}

export async function sendQuote(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/${id}`;
  const channel = choice(formData, "channel", CHANNEL_LABEL, "email");
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    if (q.status !== "approved" && q.status !== "sent") fail(back, "承認済みの見積のみ送付できます。");
    const now = nowIso();
    q.status = "sent";
    q.issuedAt = q.issuedAt ?? toDateKey(new Date());
    q.sentVia = channel;
    q.updatedAt = now;
    db.commLogs.push({ id: newId("cl"), customerId: q.customerId, channel, direction: "outbound", subject: `お見積書 ${q.number} 送付`, body: `${q.title} のお見積書 (合計 ¥${q.total.toLocaleString("ja-JP")}) を${CHANNEL_LABEL[channel]}でお送りしました。`, at: now, userId: user.id, relatedType: "quote", relatedId: q.id });
    const inq = db.inquiries.find((i) => i.id === q.inquiryId);
    if (inq && inq.status !== "won") inq.status = "quoted";
    addAudit(db, { userId: user.id, action: "send", entity: "quote", entityId: id, entityLabel: q.number, summary: `見積書を送付 (${CHANNEL_LABEL[channel]})`, storeId: q.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, `見積書を${CHANNEL_LABEL[channel]}で送付した記録を残しました。`));
}

/** お客様の承諾 → 受注 (契約承認待ち) を作成 */
const monthDay = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 受注の予定が、登録済みの予定に紐付いたか・日程を移したか・新しく足したかの知らせ */
function scheduleNote(events: ScheduleEvent[], before: Map<string, { date: string; kind: ScheduleEvent["kind"] }>): string {
  const label = (e: ScheduleEvent) => `${monthDay(e.date)} ${SCHEDULE_KIND[e.kind].label}`;
  const old = events.filter((e) => before.has(e.id));
  const linked = old.filter((e) => before.get(e.id)!.date === e.date);
  const moved = old.filter((e) => before.get(e.id)!.date !== e.date);
  const added = events.filter((e) => !before.has(e.id));
  return [
    linked.length ? ` 登録済みの予定 (${linked.map(label).join("・")}) に紐付けました (新しい予定は足していません)。` : "",
    moved.length ? ` 登録済みの予定の日程を移しました (${moved.map((e) => `${monthDay(before.get(e.id)!.date)} → ${label(e)}`).join("・")})。` : "",
    added.length ? ` 予定表に ${added.map(label).join("・")} の予定を追加しました。` : "",
  ].join("");
}

/**
 * 見積から受注 (契約) を登録する。
 * onsite = 1 (予定表の小さな画面・見積の画面の「現場で受注」。お客様のご要望 2026-11-25「③」): 承認前 (下書き・承認待ち) の見積も受注にできる。
 *   下書きは見積の承認も申請し、受注 (契約) を承認すると見積も承認済みになる (approval-decide.ts)。店長・管理者は承認を省略。
 * handovers (JSON) があれば品目ごとの引取日・納品日 (施工日) をそのまま受注の日程にして予定表に載せる (「④」: 手書きの日時からの案を直したもの)。
 * returnTo があれば、登録のあとその画面 (予定表の小さな画面) に戻る
 */
export async function convertQuoteToOrder(id: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "");
  // 入力の誤りで戻る先 (見積の登録のあとの選択の画面から開いたときは、その画面に戻る = errorTo)
  const back = safeReturn(str(formData, "errorTo"), "") || ret || `/quotes/${id}`;
  const onsite = str(formData, "onsite") === "1";
  let orderId = "";
  let role = "";
  let auto = false;
  let approvalId = "";
  let quoteNote = "";
  let visitNote = "";
  let scheduleLink: ReturnType<typeof scheduleCheckLink>;
  const approvalIds: string[] = [];
  // 1 つの案件の見積が複数あるとき、どれか 1 つ・いくつかを受注にできる (お客様のご要望 2026-11-26「■6」)。
  // ほかの見積 (同じ問い合わせ・案件) は変えない (失注にも期限切れにもしない。受注にならなかった見積は履歴として残る)
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    if (!["approved", "sent"].includes(q.status) && !(onsite && ["draft", "pending_approval"].includes(q.status))) fail(back, "承認済み・送付済みの見積のみ受注にできます (現場で受注が決まったときは「現場で受注」から、見積の承認とあわせて申請できます)。");
    if (q.orderId) fail(back, "この見積はすでに受注登録されています。");
    if (q.pendingChange) fail(back, "見積の変更が承認待ちです。承認・差戻しのあとに受注にしてください。");
    // 現場で受注: 下書きの見積は見積の承認も申請する (店長・管理者は承認を省略してその場で承認済み)
    if (onsite && q.status === "draft") {
      const r = requestApproval(db, q, user, "現場で受注が決まったため、受注 (契約) とあわせて申請");
      approvalIds.push(db.approvals[db.approvals.length - 1].id);
      quoteNote = r.auto ? "" : ` 見積の承認も${r.role === "admin" ? "管理者" : "店長"}へ申請しました (受注を承認すると見積も承認済みになります)。`;
    } else if (onsite && q.status === "pending_approval") {
      quoteNote = " 見積は承認待ちのままです (受注を承認すると見積も承認済みになります)。";
    }
    const customer = db.customers.find((c) => c.id === q.customerId);
    const now = nowIso();
    const today = toDateKey(new Date());
    orderId = newId("o");
    // 品目ごとの日程 (受注登録と同時に入れたとき)
    let plan: OrderHandover[] | undefined;
    if (formData.has("handovers")) {
      let raw: unknown = [];
      try {
        raw = JSON.parse(str(formData, "handovers") || "[]");
      } catch {
        fail(back, "日程を読めませんでした。もう一度入力してください。");
      }
      const c = cleanHandovers(raw);
      if (c.error) fail(back, c.error);
      plan = c.rows;
      const dupMsg = duplicateDeliveryMessage(duplicateDeliveries(plan));
      if (dupMsg && str(formData, "duplicateDeliveryOk") !== "1") fail(back, dupMsg);
    }
    const span = plan ? handoverSpan(plan) : {};
    const scheduledStart = span.start ?? (str(formData, "scheduledStart") || undefined);
    const workerIds = formData.getAll("workerIds").map(String).filter(Boolean);
    const siteEvents = caseSiteEvents(db, [q.id, q.inquiryId]);
    db.orders.push({
      id: orderId,
      number: nextNumber(db, "O", db.orders, today),
      // 先方の担当者 (見積・問い合わせで選んだ担当者を引き継ぐ。お客様のご要望 2026-12-03)
      ...(casePersonOf(db, q.id).person ? { customerPersonId: casePersonOf(db, q.id).person!.id } : {}),
      quoteId: q.id,
      customerId: q.customerId,
      storeId: q.storeId,
      // 件名が問い合わせの言葉のまま (以前の見積の初期値) なら、受注の件名は明細から (お客様のご要望 2026-11-30)
      title: quoteHasInquiryTitle(db, q) ? titleFromItems(q.items) || q.title : q.title,
      category: q.category,
      contractDate: today,
      total: q.total,
      status: "pending_approval",
      scheduledStart,
      scheduledEnd: span.end ?? scheduledStart,
      workerIds,
      siteAddress: placeTextOrEmpty(str(formData, "siteAddress")) || placeTextOrEmpty(q.siteAddress) || registeredSiteOf(db, { quote: q, inquiry: db.inquiries.find((i) => i.id === q.inquiryId) }, customer?.address) || customer?.address || "",
      receiptName: q.receiptName,
      workDetails: q.workDetails,
      siteInfo: q.siteInfo,
      // 見積で入れた畳の仕様 (部屋ごと) を受注へ (なければ受注の画面・畳製造予定は見積の明細から自動で作る)
      ...(q.tatamiRooms?.length ? { tatamiRooms: q.tatamiRooms } : {}),
      plannedPayment: plannedFromSiteInfo(q.siteInfo?.paymentMethod),
      ...(q.postingStages ? { postingStages: q.postingStages } : {}),
      ...(q.internalReceivedStoreId ? { internalReceivedStoreId: q.internalReceivedStoreId } : {}),
      ...(q.postingStages ? { posting: aggregatePosting(q.postingStages) } : {}),
      progressNotes: [{ id: newId("pn"), at: now, userId: user.id, kind: "note", body: str(formData, "note") || (skipsApproval(user, "order") ? "お客様よりご承諾をいただきました。" : "お客様よりご承諾をいただきました。契約承認を申請します。") }],
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    });
    q.orderId = orderId;
    q.updatedAt = now;
    // 見積の登録のあとの「受注登録する / 見積のみ」は選び終わった (src/lib/quote-next.ts)
    clearQuoteNext(db, q.id, user.id, now);
    // 施工予定日を入れて受注登録した場合は、契約承認前でも予定表に施工予定を載せて日程を押さえる
    const created = db.orders[db.orders.length - 1];
    const internalErr = applyPendingInternalOrder(db, user.id, created);
    if (internalErr) fail(back, internalErr);
    // 畳・襖・障子・網戸の見積: 入れた日を引取日にして品目ごとの日程を作る (表替え・裏返しは当日納品、ほかの納品日は手書きの日時か後で入れる。src/lib/handover.ts)
    const hvLines = quoteHandoverLines(db, q.items);
    if (plan?.length) created.handovers = plan;
    else if (scheduledStart && hasHandoverItems(hvLines, q.category)) {
      created.handovers = suggestHandovers({ lines: hvLines, category: q.category, pickupText: q.siteInfo?.pickupAt, deliveryText: q.siteInfo?.deliveryAt, pickupDate: scheduledStart, ref: today });
    }
    // 同じ案件の登録済みの予定に紐付ける (二重にしない。違う日程なら新しい日程に移る)。「同じ日程に、追加の予定として登録する」のときだけ紐付けずに足す
    const eventsBefore = new Map(db.schedule.map((e) => [e.id, { date: e.date, kind: e.kind }]));
    if (created.scheduledStart) syncOrderEvent(db, created, user.id, undefined, { noAdopt: str(formData, "existingEvents") === "add" });
    syncHandoverMemo(db, created);
    refreshSiteEvents(db, user, siteEvents);
    // 引取・納品の日程を入れたときは「予定表で確認」のボタン (引き取りの日の週・受注の店舗。src/lib/msg-link.ts)
    const dates = (created.handovers ?? []).flatMap((h) => [{ date: h.pickupDate, pickup: true }, { date: h.deliveryDate }]);
    if (!dates.some((d) => d.date) && created.scheduledStart) dates.push({ date: created.scheduledStart, pickup: true });
    scheduleLink = scheduleCheckLink(dates, created.storeId);
    // 同じ日の訪問 (見積・現調・現見) の予定は、新しい予定を足さずに「現見」に切り替えた (src/lib/visit-adopt.ts)
    const switched = db.schedule.filter((e) => e.orderId === orderId && isAdoptedVisit(e));
    if (switched.length) visitNote = ` ${switched.map((e) => monthDay(e.date)).join("・")} の訪問の予定を「現見」に切り替えました (新しい予定は足していません)。`;
    visitNote += scheduleNote(
      db.schedule.filter((e) => e.orderId === orderId && e.source === "order" && !isAdoptedVisit(e)),
      eventsBefore,
    );
    const r = requiredRole(db, q.storeId, q.total, user.id);
    role = r;
    approvalId = newId("ap");
    const contract: Approval = { id: approvalId, type: "order", targetId: orderId, title: `${db.orders[db.orders.length - 1].number} ${q.title}`, amount: q.total, storeId: q.storeId, requestedBy: user.id, requiredRole: r, status: "pending", requestComment: str(formData, "note") || undefined, createdAt: now };
    db.approvals.push(contract);
    const created2 = db.orders[db.orders.length - 1];
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "order",
      entityId: orderId,
      entityLabel: created2.number,
      summary: `見積 ${q.number} から受注を登録${skipsApproval(user, "order") ? " (契約を確定・承認不要)" : "し契約承認を申請"}${onsite ? " (現場で受注)" : ""}${plan?.length ? ` · 日程 ${plan.length} 品目` : ""}`,
      storeId: q.storeId,
      // 登録した内容 (お客様のご要望 2026-12-01「■4」: いつ・誰が・何を登録したかを変更履歴で確かめられるように)
      changes: [
        { field: "total", before: null, after: created2.total },
        { field: "contractDate", before: null, after: created2.contractDate },
        ...(created2.siteAddress ? [{ field: "siteAddress", before: null, after: created2.siteAddress }] : []),
        ...(created2.scheduledStart ? [{ field: "scheduledStart", before: null, after: created2.scheduledStart }] : []),
      ],
    });
    auto = settleOwnApproval(db, contract, user, ret || `/quotes/${id}`);
  });
  await notifyNewApprovals([...approvalIds, approvalId], user.id);
  revalidatePath("/orders");
  revalidatePath("/schedule");
  const msg = (auto ? "受注を登録し、契約を確定しました (承認は不要です)。施工手配へ進めます。" : `受注を登録しました。${role === "admin" ? "管理者" : "店長"}の契約承認後に施工手配へ進めます。`) + quoteNote + visitNote;
  redirect(withMsg(ret || `/orders/${orderId}`, msg, scheduleLink));
}

export async function markQuoteLost(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/${id}`;
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    if (!["approved", "sent", "draft"].includes(q.status)) fail(back, "この状態の見積は失注にできません。");
    q.status = "rejected";
    q.updatedAt = nowIso();
    const inq = db.inquiries.find((i) => i.id === q.inquiryId);
    // 同じ問い合わせのほかの見積が受注・進行中なら、問い合わせ (案件) は失注にしない (1 つの案件に見積が複数。お客様のご要望 2026-11-26「■6」)
    const siblingAlive = Boolean(inq) && db.quotes.some((x) => x.id !== q.id && x.inquiryId === inq!.id && (Boolean(x.orderId) || !["rejected", "expired"].includes(x.status)));
    if (inq && !siblingAlive) inq.status = "lost";
    addAudit(db, { userId: user.id, action: "status", entity: "quote", entityId: id, entityLabel: q.number, summary: `失注として登録${str(formData, "reason") ? ` (${str(formData, "reason")})` : ""}`, storeId: q.storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, "失注として登録しました。"));
}

export async function deleteQuote(id: string) {
  const user = await requireActionUser();
  await mutate((db) => {
    const idx = db.quotes.findIndex((x) => x.id === id);
    if (idx < 0) fail("/quotes", "見積が見つかりません。");
    const q = db.quotes[idx];
    assertCaseStore(user, q.storeId, `/quotes/${id}`);
    if (q.status !== "draft") fail(`/quotes/${id}`, "下書きの見積のみ削除できます。");
    db.quotes.splice(idx, 1);
    // 取込書類から作った見積なら、書類を確認待ちに戻し、元の画像も書類に戻す
    const doc = q.documentId ? db.documents.find((d) => d.id === q.documentId && d.linkedType === "quote" && d.linkedId === id) : undefined;
    if (doc) {
      doc.status = "extracted";
      doc.linkedType = undefined;
      doc.linkedId = undefined;
      for (const a of db.attachments) {
        if (a.parentType === "quote" && a.parentId === id && a.fileName === doc.fileName.slice(0, 200)) {
          a.parentType = "document";
          a.parentId = doc.id;
          a.storeId = doc.storeId;
        }
      }
    }
    const inq = db.inquiries.find((i) => i.quoteId === id);
    if (inq) {
      // 同じ問い合わせのほかの見積が残っていれば、いちばん新しい見積を問い合わせの見積にする (1 つの案件に見積が複数)
      const rest = db.quotes.filter((x) => x.inquiryId === inq.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      inq.quoteId = rest?.id;
      if (!rest && inq.status === "quoted") inq.status = "in_progress";
    }
    addAudit(db, { userId: user.id, action: "delete", entity: "quote", entityId: id, entityLabel: q.number, summary: `見積 (下書き) を削除`, storeId: q.storeId });
  });
  revalidatePath("/quotes");
  redirect(withMsg("/quotes", "下書きの見積を削除しました。"));
}

/**
 * 登録済みの見積を、手書き見積書のパターンごとの見積に分ける (お客様のご要望 2026-12-09「⑤」。src/lib/quote-split.ts)。
 * 見積の登録と同じく承認なし (見積の画面を開ける社員 = canEditCaseStore)。分けた記録は変更履歴に残す
 */
export async function splitQuotePatterns(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/quotes/${id}`);
  let note = "";
  await mutate((db) => {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    assertCaseStore(user, q.storeId, back);
    const r = applyQuoteSplit(db, user, q);
    if (r.error) fail(back, r.error);
    note = `見積 ${q.number} (${q.total.toLocaleString("ja-JP")}円) と ${r.created.map((x) => `${x.number} (${x.total.toLocaleString("ja-JP")}円)`).join("・")} の ${r.created.length + 1} 件に分けました。お客様が選んだパターンの見積を「受注にする」で受注にしてください。`;
  });
  revalidatePath("/quotes");
  revalidatePath(`/quotes/${id}`);
  redirect(withMsg(back, note));
}
