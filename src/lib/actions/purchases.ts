"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import { duplicatePurchase } from "@/lib/mgmt/purchase-lines";
import type { Approval, BookAs, Database, PurchaseInvoice, PurchaseItem, PurchaseAccountSplit, StoreId, User } from "@/lib/db/types";
import { AUTO_APPROVAL_NOTE, settleOwnApproval } from "@/lib/approval-decide";
import { toDateKey } from "@/lib/format";
import { cleanSplits } from "@/lib/payables/book";
import { similarPurchases } from "@/lib/payables/match";
import { liveTransferOf } from "@/lib/payables/transfer";
import { payPurchase } from "@/lib/payables/pay";
import { BOOK_AS_LABEL, PURCHASE_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { canEditSuppliers, canPay, canRegisterPurchase, canSeeAllStores, canViewPurchase } from "@/lib/auth/permissions";
import { relinkDocumentAttachments } from "@/lib/attachments";
import { onBillRegistered } from "@/lib/bills/register";
import { billFields, findNotice, isBillInboxDoc, setNoticeStatus } from "@/lib/bills/inbox";
import { linkEvidence } from "@/lib/evidence/evidence";
import { dueDateFor, supplierTermsOrDefault } from "@/lib/suppliers";
import { carryoverCheck, carryPurchaseId, carrySettledText, supplierOfBillDoc, type CarryCheck } from "@/lib/payables/carryover";
import { planWithdraw, settleCarryOnlyDoc, withdrawCarryPurchase } from "@/lib/payables/carry-only";
import { storeOfAddressee } from "@/lib/bills/learn";
import { fieldLabel } from "@/lib/field-labels";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { assertStore, choice, fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

/** 支払依頼 (支払承認の申請)。仕入の支払は金額にかかわらず管理者が承認する。管理者の依頼は承認を省略して、その場で承認済みにする (auto = true) */
function request(db: Database, p: PurchaseInvoice, user: User, comment?: string): { approvalId: string; auto: boolean } {
  const approvalId = newId("ap");
  const supplier = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "";
  const approval: Approval = {
    id: approvalId,
    type: "purchase",
    targetId: p.id,
    title: `${p.number} ${supplier}`,
    amount: p.amount,
    storeId: p.storeId,
    requestedBy: user.id,
    requiredRole: "admin",
    status: "pending",
    requestComment: [`支払予定日 ${p.scheduledPayDate ?? p.dueDate}`, p.description, comment].filter(Boolean).join(" · "),
    createdAt: nowIso(),
  };
  db.approvals.push(approval);
  p.status = "pending_approval";
  addAudit(db, { userId: user.id, action: "submit", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払依頼を申請 (管理者承認 / ¥${p.amount.toLocaleString("ja-JP")} / 支払予定日 ${p.scheduledPayDate ?? p.dueDate})`, storeId: p.storeId });
  return { approvalId, auto: settleOwnApproval(db, approval, user, `/purchases/${p.id}`) };
}

/** 支払依頼のあとの案内 (管理者の依頼は承認を省略して支払承認済み) */
const requestedText = (auto: boolean) => (auto ? `${AUTO_APPROVAL_NOTE}し、支払を承認済みにしました。` : "管理者へ支払依頼を申請しました。");

/** 仕入内容 (明細)。JSON の配列 [{name, spec, qty, unit, unitPrice}] */
function parseItems(raw: string, back: string): PurchaseItem[] {
  if (!raw.trim()) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    fail(back, "仕入内容の形式が正しくありません。");
  }
  if (!Array.isArray(rows)) fail(back, "仕入内容の形式が正しくありません。");
  const items: PurchaseItem[] = [];
  for (const r of (rows as Record<string, unknown>[]).slice(0, 100)) {
    const name = String(r?.name ?? "").trim().slice(0, 100);
    if (!name) continue;
    const qty = Number(r.qty);
    const unitPrice = Number(r.unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) fail(back, `「${name}」の数量が正しくありません。`);
    if (!Number.isFinite(unitPrice)) fail(back, `「${name}」の単価が正しくありません。`);
    items.push({ id: newId("pi"), name, spec: String(r.spec ?? "").trim().slice(0, 100) || undefined, qty, unit: String(r.unit ?? "").trim().slice(0, 10) || "式", unitPrice, amount: Math.round(qty * unitPrice) });
  }
  return items;
}

interface Fields {
  supplierId: string;
  newSupplier?: string;
  storeId: StoreId;
  invoiceDate: string;
  dueDate: string;
  scheduledPayDate?: string;
  amount: number;
  taxAmount: number;
  items?: PurchaseItem[];
  account: string;
  orderId?: string;
  supplierInvoiceNo?: string;
  description: string;
  bookAs?: BookAs;
  splits?: PurchaseAccountSplit[];
}

/** 店舗 × 科目の内訳 (JSON の配列 [{storeId, account, amount}]) */
function parseSplits(db: Database, raw: string, total: number, back: string): PurchaseAccountSplit[] | undefined {
  if (!raw.trim()) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    fail(back, "店舗・科目の内訳の形式が正しくありません。");
  }
  if (!Array.isArray(rows)) fail(back, "店舗・科目の内訳の形式が正しくありません。");
  const r = cleanSplits((rows as Record<string, unknown>[]).slice(0, 40).map((x) => ({ storeId: String(x?.storeId ?? ""), account: String(x?.account ?? ""), amount: Number(x?.amount) })), total, db.stores.map((s) => s.id), PURCHASE_ACCOUNTS);
  if (r.error) fail(back, r.error);
  return r.splits;
}

/** 二重登録の疑い (同じ仕入先・同じ金額・同じ請求日) は、確かめるまで登録しない (請求書番号がなくても。経理の第 1 段階) */
function assertNotDuplicate(db: Database, f: Fields, formData: FormData, back: string, exceptId?: string) {
  if (!f.supplierId || str(formData, "confirmSame") === "1") return;
  const same = similarPurchases(db, { supplierId: f.supplierId, amount: f.amount, invoiceDate: f.invoiceDate, invoiceNo: f.supplierInvoiceNo, exceptId }).find((x) => x.level === "same");
  if (same) fail(back, `同じ仕入先・同じ金額・同じ請求日の仕入が登録済みです (${same.purchase.number})。二重の登録でなければ「別の請求書です」にチェックを入れて登録してください。`);
}

/** 登録・修正のフォームを読む (仕入先は db で確かめる) */
function readFields(db: Database, user: User, formData: FormData, back: string, current?: PurchaseInvoice): Fields {
  const selected = str(formData, "supplierId");
  const newName = str(formData, "newSupplierName");
  if (!selected && !newName) fail(back, "仕入先を選ぶか、新しい仕入先の名前を入力してください。");
  if (selected && !db.suppliers.some((s) => s.id === selected)) fail(back, "仕入先が見つかりません。");
  if (!selected && !canEditSuppliers(user) && !db.suppliers.some((s) => s.name === newName)) fail(back, "新しい仕入先の登録は本部が行います。一覧から選ぶか、本部に仕入先の登録を依頼してください。");
  const supplier = selected ? db.suppliers.find((s) => s.id === selected) : db.suppliers.find((s) => s.name === newName);
  // 店舗: 本部・管理者は選べる (既定は本部)。店長は自店舗
  const reqStore = str(formData, "storeId");
  const storeId: StoreId = canSeeAllStores(user) ? (db.stores.some((s) => s.id === reqStore) ? (reqStore as StoreId) : (current?.storeId ?? "hq")) : user.storeId;
  assertStore(user, storeId, back);
  const invoiceDate = str(formData, "invoiceDate") || toDateKey(new Date());
  if (!isDate(invoiceDate)) fail(back, "請求日を正しく入力してください。");
  const dueRaw = str(formData, "dueDate");
  const dueDate = dueRaw || dueDateFor(invoiceDate, supplierTermsOrDefault(supplier));
  if (!isDate(dueDate)) fail(back, "支払期限を正しく入力してください。");
  if (dueDate < invoiceDate) fail(back, "支払期限は請求日以降の日付にしてください。");
  const payRaw = str(formData, "scheduledPayDate");
  if (payRaw && !isDate(payRaw)) fail(back, "支払予定日を正しく入力してください。");
  const items = parseItems(str(formData, "items"), back);
  const sum = items.reduce((a, i) => a + i.amount, 0);
  const amountRaw = Math.round(numField(formData, "amount"));
  const amount = amountRaw > 0 ? amountRaw : sum;
  if (amount <= 0) fail(back, "金額 (税込) を入力するか、仕入内容を入力してください。");
  const taxRaw = str(formData, "taxAmount");
  const taxAmount = taxRaw === "" ? Math.floor(amount - amount / 1.1) : Math.round(numField(formData, "taxAmount"));
  if (taxAmount < 0 || taxAmount > amount) fail(back, "消費税は 0 円以上、金額以下にしてください。");
  // 案件 (受注番号)
  let orderId: string | undefined;
  const orderRef = str(formData, "orderRef").normalize("NFKC").trim().toUpperCase();
  if (orderRef) {
    const o = db.orders.find((x) => x.number.toUpperCase() === orderRef || x.id === orderRef.toLowerCase());
    if (!o) fail(back, `受注番号「${orderRef}」が見つかりません。`);
    if (!canSeeAllStores(user) && o.storeId !== user.storeId) fail(back, "他店舗の案件は指定できません。");
    orderId = o.id;
  }
  const account = str(formData, "account");
  return {
    supplierId: supplier?.id ?? "",
    newSupplier: supplier ? undefined : newName,
    storeId,
    invoiceDate,
    dueDate,
    scheduledPayDate: payRaw || undefined,
    amount,
    taxAmount,
    items: items.length ? items : undefined,
    account: (PURCHASE_ACCOUNTS as readonly string[]).includes(account) ? account : "仕入高",
    orderId,
    supplierInvoiceNo: str(formData, "supplierInvoiceNo").slice(0, 40) || undefined,
    description: str(formData, "description"),
    bookAs: (Object.prototype.hasOwnProperty.call(BOOK_AS_LABEL, str(formData, "bookAs")) ? str(formData, "bookAs") : undefined) as BookAs | undefined,
    splits: parseSplits(db, str(formData, "splits"), amount, back),
  };
}

/** 繰越のうち、まだ払っていない残りを「前月までの繰越」の仕入請求書にする (以前の買掛残高と同じ扱い = 仕入の計上には数えない) */
function addCarryPurchase(db: Database, user: User, check: CarryCheck, from: { storeId: StoreId; account?: string; bookAs?: BookAs; invoiceNo?: string; refText: string; documentId?: string }, now: string): PurchaseInvoice {
  const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
  const cf: PurchaseInvoice = {
    id: carryPurchaseId(check.supplierId, check.closeDate),
    number: nextNumber(db, "AP", db.purchases, check.closeDate),
    supplierId: check.supplierId,
    storeId: from.storeId,
    invoiceDate: check.closeDate,
    dueDate: check.dueDate,
    scheduledPayDate: check.dueDate,
    amount: check.unregistered,
    taxAmount: 0,
    account: from.account,
    supplierInvoiceNo: from.invoiceNo ? `${from.invoiceNo}-繰越`.slice(0, 40) : `繰越-${check.closeDate.slice(0, 7).replace("-", "")}`,
    description: `前月までの繰越 (未払い分) / ${from.refText} の繰越 ${yen(check.own)}${check.siblings.length ? ` + 同じ締めのほかの ${check.siblings.length} 通の繰越 ${yen(check.carryover - check.own)}` : ""} − システムの未払い ${yen(check.openTotal)} − 締め日のあとの支払 ${yen(check.paidAfterTotal)}`.slice(0, 300),
    bookAs: from.bookAs,
    status: "received",
    source: "manual",
    documentId: from.documentId,
    registeredBy: user.id,
    createdAt: now,
    updatedAt: now,
  };
  db.purchases.push(cf);
  const name = db.suppliers.find((s) => s.id === check.supplierId)?.name ?? "";
  addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: cf.id, entityLabel: cf.number, summary: `前月までの繰越 (未払い分) を登録 (${name} ${yen(cf.amount)} / 支払日 ${cf.dueDate} / ${from.refText} の繰越から。仕入の計上には数えない)`, storeId: cf.storeId });
  return cf;
}

/**
 * 当月の御買上がなく前回の繰越だけの請求書の処理 (お客様のご連絡 2026-12-14「■1」)。
 * 繰越がすべて支払済み・システムの未払いで管理済みなら、仕入請求書を作らずに請求書を処理済みにする。未払いの残りがあれば「前月までの繰越」だけを登録する
 */
export async function settleCarryOnlyBill(formData: FormData) {
  const user = await requireActionUser();
  const documentId = str(formData, "documentId");
  const back = `/purchases/new?documentId=${documentId}`;
  if (!canRegisterPurchase(user)) fail("/purchases", "仕入請求書の処理は店長・本部・管理者が行います。");
  let text = "";
  let inbox = false;
  let made = "";
  await mutate((db) => {
    const doc = db.documents.find((d) => d.id === documentId);
    if (!doc || doc.kind !== "supplier_invoice") fail("/purchases", "請求書が見つかりません。");
    assertStore(user, doc.storeId, "/purchases");
    if (doc.linkedId || doc.status === "discarded") fail("/capture?doc=" + doc.id, "この請求書はすでに登録済み (または処理済み) です。");
    const f = billFields(doc);
    if (!f.carry || f.carry.current > 0) fail(back, "当月分のある請求書です。当月分の金額で登録してください。");
    const supplierId = str(formData, "supplierId") || supplierOfBillDoc(db, doc);
    if (!supplierId || !db.suppliers.some((s) => s.id === supplierId)) fail(back, "仕入先を選んでください。");
    const invoiceDate = str(formData, "invoiceDate") || f.invoiceDate || "";
    if (!isDate(invoiceDate)) fail(back, "請求日を入力してください。");
    const check = carryoverCheck(db, { supplierId, closeDate: invoiceDate, carryover: f.carry.carryover, today: toDateKey(new Date()), documentId: doc.id });
    const now = nowIso();
    inbox = isBillInboxDoc(doc);
    if (check.existing || check.unregistered <= 0) {
      settleCarryOnlyDoc(db, user.id, doc, check, now);
      text = `繰越だけの請求書として処理しました。仕入請求書は作っていません (支払予定には入りません)。${carrySettledText(check)}。`;
      return;
    }
    if (str(formData, "carryReg") !== "1") fail(back, `繰越のうち ¥${check.unregistered.toLocaleString("ja-JP")} は、まだ払っていない可能性があります。支払予定に入れるチェックを確かめてください。`);
    const store = storeOfAddressee(db.stores, f.addressee) ?? doc.storeId;
    const cf = addCarryPurchase(db, user, check, { storeId: store, account: str(formData, "account") || "仕入高", invoiceNo: f.invoiceNo, refText: `請求書 ${f.invoiceNo ?? doc.fileName}`, documentId: doc.id }, now);
    made = cf.id;
    doc.status = "confirmed";
    doc.linkedType = "purchase";
    doc.linkedId = cf.id;
    relinkDocumentAttachments(db, doc.id, { type: "purchase", id: cf.id, storeId: cf.storeId });
    if (isBillInboxDoc(doc)) onBillRegistered(db, doc, cf, user.id, now);
    text = `未払いの繰越 ¥${cf.amount.toLocaleString("ja-JP")} を「前月までの繰越」(${cf.number}) として登録しました。内容を確認して支払依頼を申請してください。`;
  });
  revalidatePath("/purchases");
  revalidatePath("/payables");
  redirect(withMsg(made ? `/purchases/${made}` : inbox ? "/payables/inbox" : "/purchases", text));
}

/** 繰越だけの請求書を登録してしまった仕入請求書の取り下げ (支払却下にして支払予定・総合振込から外す。記録は残す。本部・管理者) */
export async function withdrawCarryOnly(id: string) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払の取り下げは本部・管理者が行います。");
  let text = "";
  await mutate((db) => {
    const today = toDateKey(new Date());
    const plan = planWithdraw(db, id, today);
    if (plan.purchase && !canViewPurchase(user, plan.purchase)) fail("/purchases", "この仕入請求書を閲覧する権限がありません。");
    if (plan.problem) fail(back, `${plan.problem}。`);
    text = withdrawCarryPurchase(db, user.id, id, today, nowIso()).reason;
  });
  revalidatePath("/purchases");
  revalidatePath("/payables");
  revalidatePath(back);
  redirect(withMsg(back, `取り下げました。支払予定・総合振込の対象から外れます (${text})。`));
}

export async function createPurchase(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "back"), "/purchases/new");
  if (!canRegisterPurchase(user)) fail("/purchases", "仕入請求書の登録は店長・本部・管理者が行います。");
  const intent = str(formData, "intent");
  const id = newId("ap_inv");
  let approvalId = "";
  let auto = false;
  let fromInbox = false;
  let carryNote = "";
  const extraApprovals: string[] = [];
  await mutate((db) => {
    const f = readFields(db, user, formData, back);
    const now = nowIso();
    let supplierId = f.supplierId;
    if (!supplierId && f.newSupplier) {
      supplierId = newId("sup");
      db.suppliers.push({ id: supplierId, name: f.newSupplier, kind: "supplier", category: "未分類", paymentTerms: "", closingDay: 31, active: true, createdAt: now, updatedAt: now });
      addAudit(db, { userId: user.id, action: "create", entity: "supplier", entityId: supplierId, entityLabel: f.newSupplier, summary: `仕入先を登録 (${f.newSupplier} / 仕入請求書の登録から)`, storeId: "hq" });
    }
    const documentId = str(formData, "documentId");
    const doc = documentId ? db.documents.find((d) => d.id === documentId) : undefined;
    if (doc && (doc.linkedId || doc.status === "discarded")) fail("/capture?doc=" + doc.id, "この取込書類はすでに登録済み (または破棄済み) です。");
    // 二重登録の防止: 同じ仕入先・同じ請求書番号の仕入 (却下を除く) があれば断る (同じ請求書の再取込で仕入・原価が重複しない)
    // 前回の繰越を含む今回御請求額のままでは登録しない (繰越は支払済みのことが多く、二重払いになる。お客様のご連絡 2026-12-14「■1」)
    const carry = doc && doc.kind === "supplier_invoice" ? billFields(doc).carry : undefined;
    if (carry && carry.current < carry.total && Math.abs(f.amount - carry.total) <= 1 && str(formData, "carryIgnore") !== "1") {
      fail(back, carry.current <= 0 ? `前回の繰越 ¥${carry.carryover.toLocaleString("ja-JP")} だけの請求書です。仕入請求書には登録せず、「繰越だけの請求書として処理する」を押してください。` : `今回御請求額 ¥${carry.total.toLocaleString("ja-JP")} には前回の繰越 ¥${carry.carryover.toLocaleString("ja-JP")} が入っています。当月分 ¥${carry.current.toLocaleString("ja-JP")} で登録してください。`);
    }
    const dup = supplierId ? duplicatePurchase(db, supplierId, f.supplierInvoiceNo) : undefined;
    if (dup) fail(back, `同じ仕入先・同じ請求書番号 (${f.supplierInvoiceNo}) の仕入が登録済みです (${dup.number})。二重に登録しないよう確かめてください。`);
    assertNotDuplicate(db, f, formData, back);
    const p: PurchaseInvoice = {
      id,
      number: nextNumber(db, "AP", db.purchases, f.invoiceDate),
      supplierId,
      storeId: f.storeId,
      invoiceDate: f.invoiceDate,
      dueDate: f.dueDate,
      scheduledPayDate: f.scheduledPayDate,
      amount: f.amount,
      taxAmount: f.taxAmount,
      items: f.items,
      account: f.account,
      orderId: f.orderId,
      supplierInvoiceNo: f.supplierInvoiceNo,
      description: f.description,
      bookAs: f.bookAs,
      splits: f.splits,
      status: "received",
      source: doc ? "ocr" : "manual",
      documentId: doc?.id,
      registeredBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    db.purchases.push(p);
    const supplierName = db.suppliers.find((s) => s.id === supplierId)?.name;
    addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: id, entityLabel: p.number, summary: `仕入請求書を登録 (${supplierName} ¥${p.amount.toLocaleString("ja-JP")} / ${p.account}${p.items ? ` / 明細 ${p.items.length} 行` : ""})`, storeId: p.storeId });
    if (doc) {
      doc.status = "confirmed";
      doc.linkedType = "purchase";
      doc.linkedId = id;
      if (str(formData, "carryIgnore") === "1") doc.extracted = { ...(doc.extracted ?? {}), _carryIgnored: { at: now, by: user.id } };
      relinkDocumentAttachments(db, doc.id, { type: "purchase", id, storeId: p.storeId });
      // 請求書の受信箱から: 証憑を仕入請求書にもひも付け、差出人 → 仕入先を覚える (src/lib/bills/register.ts)
      if (isBillInboxDoc(doc)) {
        onBillRegistered(db, doc, p, user.id, now);
        fromInbox = true;
      }
    }
    // 請求額のお知らせ (メールの本文の請求額) から登録したとき: お知らせを「取得済み」にし、証憑 (お知らせのメール) を仕入請求書にひも付ける
    const notice = str(formData, "noticeId") ? findNotice(db, str(formData, "noticeId")) : undefined;
    if (notice && notice.status === "open") {
      setNoticeStatus(db, notice.id, "done", user.id, now, { note: `お知らせの請求額から仕入請求書 ${p.number} を登録` });
      notice.purchaseId = id;
      if (notice.evidenceId) linkEvidence(db, notice.evidenceId, { type: "purchase", id, label: p.number }, user.id, now);
    }
    if (f.orderId) {
      const o = db.orders.find((x) => x.id === f.orderId);
      if (o) {
        o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "production", body: `仕入を登録: ${supplierName} ¥${p.amount.toLocaleString("ja-JP")} (${p.number})${p.description ? ` ${p.description}` : ""}` });
        o.updatedAt = now;
      }
    }
    if (intent === "submit") ({ approvalId, auto } = request(db, p, user));
    // 前回の繰越を含む請求書 (お客様のご要望 2026-12-13「■2」): 繰越のうち、システムの未払い・締め日のあとの支払で説明できない残りだけを
    // 「前月までの繰越」(以前の買掛残高と同じ扱い = 仕入の計上には数えない) として支払予定に入れる。金額はサーバーで照合し直す (画面の値を信じない)
    const carryover = Math.round(Number(str(formData, "carryover")) || 0);
    if (str(formData, "carryReg") === "1" && carryover > 0 && supplierId) {
      const check = carryoverCheck(db, { supplierId, closeDate: p.invoiceDate, carryover, today: toDateKey(new Date()), documentId: doc?.id });
      if (!check.existing && check.unregistered > 0) {
        const cf = addCarryPurchase(db, user, check, { storeId: p.storeId, account: p.account, bookAs: p.bookAs, invoiceNo: p.supplierInvoiceNo, refText: `請求書 ${p.number}`, documentId: doc?.id }, now);
        carryNote = `繰越のうち未払いの ¥${cf.amount.toLocaleString("ja-JP")} を「前月までの繰越」(${cf.number}) として支払予定に入れました。`;
        if (intent === "submit") {
          const r = request(db, cf, user, `請求書 ${p.number} の繰越`);
          extraApprovals.push(r.approvalId);
        }
      }
    }
  });
  await notifyNewApprovals([approvalId, ...extraApprovals].filter(Boolean), user.id);
  revalidatePath("/purchases");
  redirect(withMsg(`/purchases/${id}`, (intent === "submit" ? `仕入請求書を登録し、${requestedText(auto)}` : "仕入請求書を登録しました。内容を確認して支払依頼を申請してください。") + carryNote, fromInbox ? { href: "/payables/inbox", label: "請求書の受信箱に戻る" } : undefined));
}

/** 受領・照会中 (差戻し) の仕入請求書を修正する (修正してそのまま支払依頼もできる) */
export async function updatePurchase(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}/edit`;
  const intent = str(formData, "intent");
  let approvalId = "";
  let auto = false;
  await mutate((db) => {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) fail("/purchases", "仕入請求書が見つかりません。");
    if (!canViewPurchase(user, p) || !canRegisterPurchase(user)) fail("/purchases", "この仕入請求書を修正する権限がありません。");
    if (p.status !== "received" && p.status !== "disputed") fail(`/purchases/${id}`, "支払依頼の前 (受領) と差戻し (照会中) の請求書のみ修正できます。");
    const f = readFields(db, user, formData, back, p);
    if (!f.supplierId) fail(back, "仕入先は一覧から選んでください。");
    const dup = duplicatePurchase(db, f.supplierId, f.supplierInvoiceNo, p.id);
    if (dup) fail(back, `同じ仕入先・同じ請求書番号 (${f.supplierInvoiceNo}) の仕入が登録済みです (${dup.number})。`);
    assertNotDuplicate(db, f, formData, back, p.id);
    const before = { ...p };
    Object.assign(p, {
      supplierId: f.supplierId,
      storeId: f.storeId,
      invoiceDate: f.invoiceDate,
      dueDate: f.dueDate,
      scheduledPayDate: f.scheduledPayDate,
      amount: f.amount,
      taxAmount: f.taxAmount,
      items: f.items,
      account: f.account,
      orderId: f.orderId,
      supplierInvoiceNo: f.supplierInvoiceNo,
      description: f.description,
      bookAs: f.bookAs,
      splits: f.splits,
    });
    const changes = diffChanges(before, p, ["supplierId", "storeId", "invoiceDate", "dueDate", "scheduledPayDate", "amount", "taxAmount", "account", "orderId", "supplierInvoiceNo", "description", "bookAs"]);
    const splitText = (x: PurchaseInvoice) => (x.splits ?? []).map((y) => `${db.stores.find((z) => z.id === y.storeId)?.name ?? y.storeId} ${y.account} ¥${y.amount.toLocaleString("ja-JP")}`).join(" / ");
    if (splitText(before) !== splitText(p)) changes.push({ field: "splits", before: splitText(before) || "(なし)", after: splitText(p) || "(なし)" });
    if (JSON.stringify((before.items ?? []).map((i) => [i.name, i.qty, i.unitPrice])) !== JSON.stringify((p.items ?? []).map((i) => [i.name, i.qty, i.unitPrice]))) changes.push({ field: "items", before: `${before.items?.length ?? 0} 行`, after: `${p.items?.length ?? 0} 行` });
    if (changes.length) {
      p.updatedAt = nowIso();
      addAudit(db, { userId: user.id, action: "update", entity: "purchase", entityId: id, entityLabel: p.number, summary: `仕入請求書を修正 (${changes.map((c) => fieldLabel("purchase", c.field)).join("・")})`, storeId: p.storeId, changes });
    } else if (intent !== "submit") fail(back, "変更はありませんでした。");
    if (intent === "submit") ({ approvalId, auto } = request(db, p, user, p.status === "disputed" ? "照会後に再申請" : undefined));
  });
  await notifyNewApprovals(approvalId ? [approvalId] : [], user.id);
  revalidatePath("/purchases");
  redirect(withMsg(`/purchases/${id}`, intent === "submit" ? auto ? `仕入請求書を修正し、${requestedText(auto)}` : "修正して管理者へ支払依頼を申請しました。" : "仕入請求書を修正しました。"));
}

export async function submitPurchase(id: string, formData?: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  let approvalId = "";
  let auto = false;
  await mutate((db) => {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) fail("/purchases", "仕入請求書が見つかりません。");
    if (!canViewPurchase(user, p) || !canRegisterPurchase(user)) fail("/purchases", "この仕入請求書を申請する権限がありません。");
    if (p.status !== "received" && p.status !== "disputed") fail(back, "受領・照会中の請求書のみ支払依頼できます。");
    ({ approvalId, auto } = request(db, p, user, formData ? str(formData, "comment") : undefined));
    p.updatedAt = nowIso();
  });
  await notifyNewApprovals([approvalId], user.id);
  revalidatePath(back);
  redirect(withMsg(back, requestedText(auto)));
}

/** 支払待ち (承認済み) の支払予定日を変える (資金繰りに合わせて) */
export async function reschedulePurchase(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払予定日の変更は本部・管理者が行います。");
  const date = str(formData, "scheduledPayDate");
  if (!isDate(date)) fail(back, "支払予定日を入力してください。");
  await mutate((db) => {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) fail("/purchases", "仕入請求書が見つかりません。");
    if (p.status === "paid" || p.status === "rejected") fail(back, "支払完了・却下の請求書は変更できません。");
    const before = p.scheduledPayDate ?? p.dueDate;
    if (before === date) fail(back, "変更はありませんでした。");
    p.scheduledPayDate = date;
    p.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "purchase", entityId: id, entityLabel: p.number, summary: `支払予定日を変更 (${before} → ${date})`, storeId: p.storeId, changes: [{ field: "scheduledPayDate", before, after: date }] });
  });
  revalidatePath(back);
  revalidatePath("/purchases");
  redirect(withMsg(back, "支払予定日を変更しました。"));
}

/**
 * 支払待ち (承認済み) の請求書を、金額・内容を訂正するために「差戻し (照会中)」に戻す (お客様のご連絡 2026-12-04「■4」:
 * 訂正の請求書が届いた・仕入先と話して請求額と違う額を払うことになった、など)。本部・管理者だけ・理由は必須・変更履歴に残す。
 * 戻したあとは「修正する」で直して、もう一度支払依頼 (承認) を通す。総合振込に入っている請求書は、先にその振込を取り消す。
 */
export async function reopenPurchase(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払承認済みの請求書の訂正は本部・管理者が行います。");
  const reason = str(formData, "reason").slice(0, 300);
  if (!reason) fail(back, "訂正する理由を入力してください (例: 訂正の請求書が届いた)。");
  await mutate((db) => {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) fail("/purchases", "仕入請求書が見つかりません。");
    if (!canViewPurchase(user, p)) fail("/purchases", "この仕入請求書を閲覧する権限がありません。");
    if (p.status !== "approved") fail(back, "支払承認済み (支払待ち) の請求書だけを訂正に戻せます。");
    const bt = liveTransferOf(db.settings).get(p.id);
    if (bt) fail(back, `この請求書は総合振込 ${bt.no} に入っています。先に「支払の管理」→「総合振込」でその振込を取り消してください。`);
    p.status = "disputed";
    p.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "status", entity: "purchase", entityId: id, entityLabel: p.number, summary: `金額・内容の訂正のため差戻し (照会中) に戻す: ${reason}`, storeId: p.storeId, changes: [{ field: "status", before: "approved", after: "disputed" }] });
  });
  revalidatePath("/purchases");
  revalidatePath("/payables");
  revalidatePath(back);
  redirect(withMsg(back, "差戻し (照会中) に戻しました。「修正する」で金額・内容を直してから、もう一度支払依頼をしてください。"));
}

/** 支払完了 (支払日・方法・振込の記録)。現金で払ったときは店舗の現金出納帳に出金として記帳する */
export async function markPurchasePaid(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "支払の処理は本部・管理者が行います。");
  const paidAt = str(formData, "paidAt") || toDateKey(new Date());
  if (!isDate(paidAt)) fail(back, "支払日を正しく入力してください。");
  const method = choice(formData, "payMethod", PURCHASE_PAY_METHOD_LABEL, "transfer");
  let cash = false;
  await mutate((db) => {
    if (!db.purchases.some((x) => x.id === id)) fail("/purchases", "仕入請求書が見つかりません。");
    // 決まり (支払承認済みだけ・総合振込に入っている請求書は払わない) は銀行の明細の照合と共通 (src/lib/payables/pay.ts)
    const r = payPurchase(db, user.id, id, { paidAt, method, reference: str(formData, "payReference") });
    if (r.error) fail(back, r.error);
    cash = Boolean(r.cash);
  });
  revalidatePath("/purchases");
  revalidatePath("/finance");
  revalidatePath("/cashbook");
  redirect(withMsg(back, cash ? "支払完了にしました。現金出納帳に出金として記帳しました。" : "支払完了にしました。買掛金の残高に反映されます。"));
}

/** 受領・照会中・支払却下の請求書の削除 (登録した本人・本部・管理者) */
export async function deletePurchase(id: string) {
  const user = await requireActionUser();
  await mutate((db) => {
    const idx = db.purchases.findIndex((x) => x.id === id);
    if (idx < 0) fail("/purchases", "仕入請求書が見つかりません。");
    const p = db.purchases[idx];
    if (!canViewPurchase(user, p) || (p.registeredBy !== user.id && !canPay(user))) fail(`/purchases/${id}`, "登録した本人・本部・管理者のみ削除できます。");
    if (!["received", "disputed", "rejected"].includes(p.status)) fail(`/purchases/${id}`, "支払依頼中・支払待ち・支払完了の請求書は削除できません。");
    db.purchases.splice(idx, 1);
    const doc = p.documentId ? db.documents.find((d) => d.id === p.documentId && d.linkedType === "purchase" && d.linkedId === id) : undefined;
    if (doc) {
      doc.status = "extracted";
      doc.linkedType = undefined;
      doc.linkedId = undefined;
      for (const a of db.attachments) {
        if (a.parentType === "purchase" && a.parentId === id && a.fileName === doc.fileName.slice(0, 200)) {
          a.parentType = "document";
          a.parentId = doc.id;
          a.storeId = doc.storeId;
        }
      }
    }
    addAudit(db, { userId: user.id, action: "delete", entity: "purchase", entityId: id, entityLabel: p.number, summary: `仕入請求書を削除 (¥${p.amount.toLocaleString("ja-JP")})`, storeId: p.storeId });
  });
  revalidatePath("/purchases");
  redirect(withMsg("/purchases", "仕入請求書を削除しました。"));
}

/** 計上の区分・店舗 × 科目の内訳の変更 (支払のあとでも直せる。金額・仕入先は変えない。本部スタッフ・管理者。経理の第 1 段階 2026-12-03) */
export async function updatePurchaseAllocation(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/purchases/${id}`;
  if (!canPay(user)) fail(back, "店舗・科目の内訳の変更は本部スタッフ・管理者が行います。");
  await mutate((db) => {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) fail("/purchases", "仕入請求書が見つかりません。");
    const account = str(formData, "account");
    const before = { account: p.account, bookAs: p.bookAs, splits: JSON.stringify(p.splits ?? []) };
    const splits = parseSplits(db, str(formData, "splits"), p.amount, back);
    p.bookAs = (Object.prototype.hasOwnProperty.call(BOOK_AS_LABEL, str(formData, "bookAs")) ? str(formData, "bookAs") : undefined) as BookAs | undefined;
    if ((PURCHASE_ACCOUNTS as readonly string[]).includes(account)) p.account = account;
    p.splits = splits;
    const text = (json: string) => (JSON.parse(json) as PurchaseAccountSplit[]).map((y) => `${db.stores.find((z) => z.id === y.storeId)?.name ?? y.storeId} ${y.account} ¥${y.amount.toLocaleString("ja-JP")}`).join(" / ") || "(なし)";
    const changes = [];
    if (before.account !== p.account) changes.push({ field: "account", before: before.account, after: p.account });
    if (before.bookAs !== p.bookAs) changes.push({ field: "bookAs", before: before.bookAs, after: p.bookAs });
    if (before.splits !== JSON.stringify(p.splits ?? [])) changes.push({ field: "splits", before: text(before.splits), after: text(JSON.stringify(p.splits ?? [])) });
    if (!changes.length) fail(back, "変更はありませんでした。");
    p.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "purchase", entityId: id, entityLabel: p.number, summary: `計上の区分・店舗と科目の内訳を変更 (${changes.map((c) => fieldLabel("purchase", c.field)).join("・")})`, storeId: p.storeId, changes });
  });
  revalidatePath(back);
  revalidatePath("/payables");
  redirect(withMsg(back, "計上の区分・店舗と科目の内訳を変更しました。"));
}
