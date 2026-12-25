import type { CapturedDocument, Database, PurchaseAccountSplit, PurchaseInvoice, PurchaseItem, StoreId, User } from "@/lib/db/types";
import { addAudit, newId, nextNumber } from "@/lib/db/store";
import { relinkDocumentAttachments } from "@/lib/attachments";
import { applyDecision } from "@/lib/approval-decide";
import { requestPurchaseApproval } from "@/lib/payables/purchase-request";
import { addCarryPurchase } from "@/lib/payables/carry-purchase";
import { carryoverCheck, isCarryLine } from "@/lib/payables/carryover";
import { TRANSFER_PREFIX, transferBatches } from "@/lib/payables/transfer";
import { billDueDate, supplierTermsOrDefault } from "@/lib/suppliers";
import { billFields, billMeta } from "@/lib/bills/inbox";
import { allocationOfDoc } from "@/lib/bills/auto";
import { storeOfAddressee } from "@/lib/bills/learn";
import { onBillRegistered } from "@/lib/bills/register";
import { fixedDraft, fixedRef } from "@/lib/payables/fixed-lines";
import { coveredByPaidBatches, monthEndPlan, prepareTargets } from "./month-end";

/**
 * 今月末の支払の準備 (お客様のご連絡 2026-12-19「■1 支払処理と仕訳処理の切り分け」)
 * ------------------------------------------------------------
 * 「今月末の支払一覧」に入っている請求書を、支払に必要なこと (仕入先・金額・支払日) だけで支払える状態にする (mutate の中で呼ぶ):
 *   - 受信箱のまだ登録していない請求書 → 仕入請求書に登録 (当月分。繰越の未払いの残りは「前月までの繰越」)。
 *     明細の店舗・科目が決まらないものは、いちばん近い候補 (決まった明細の多い店舗・科目 → 仕入先の振り分けの行 → 宛名の店舗・本部) で仮に登録し、
 *     「振り分け未確定」の印 (settings の id = ap_alloc_pending) を付ける。仕入請求書の画面の「店舗・科目の内訳」で、支払のあとでも直せる (直すと印は消える)
 *   - 受領・承認待ちの仕入請求書 → 支払依頼と承認 (管理者が押したとき。承認の記録は「今月末の支払のため」)
 *   - 支払期限が 1 か月遅い登録 (前の月の締めの請求書) → 支払予定日を月末の銀行の営業日に
 * 金額・仕入先・支払日はサーバーで一覧を作り直して決める (画面の値を使わない)。総合振込のファイルは「総合振込」のタブで今までどおり作る
 */

export const ALLOC_PENDING_ID = "ap_alloc_pending";

export interface AllocPendingMark {
  at: string;
  by: string;
  reason: string;
}

export function allocPending(settings: Database["settings"] | undefined): Record<string, AllocPendingMark> {
  const v = (settings ?? []).find((s) => s.id === ALLOC_PENDING_ID)?.value as { list?: Record<string, AllocPendingMark> } | undefined;
  return v?.list && typeof v.list === "object" ? v.list : {};
}

function writeAllocPending(db: Pick<Database, "settings">, list: Record<string, AllocPendingMark>, by: string, now: string): void {
  const row = db.settings.find((s) => s.id === ALLOC_PENDING_ID);
  if (row) Object.assign(row, { value: { list }, updatedBy: by, updatedAt: now });
  else db.settings.push({ id: ALLOC_PENDING_ID, value: { list }, updatedBy: by, updatedAt: now });
}

/** 振り分けを直した仕入請求書の「振り分け未確定」の印を外す (仕入請求書の修正・内訳の修正から呼ぶ) */
export function clearAllocPending(db: Pick<Database, "settings">, purchaseId: string, by: string, now: string): boolean {
  const list = allocPending(db.settings);
  if (!list[purchaseId]) return false;
  delete list[purchaseId];
  writeAllocPending(db, list, by, now);
  return true;
}

export interface PrepareResult {
  registered: { docId: string; number: string; amount: number; pending: boolean }[];
  /** 毎月定額の支払 (請求書なし) の登録 */
  fixed: { number: string; amount: number }[];
  carries: { number: string; amount: number }[];
  approved: string[];
  requested: string[];
  /** 承認を待っている支払依頼 (管理者でない人が押したとき。お知らせを送る) */
  requestedIds: string[];
  dueFixed: string[];
  skipped: { label: string; reason: string }[];
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const NOTE = "今月末の支払のため登録 (店舗・科目の振り分けはあとで確定)";

/** 受信箱の請求書の仕入請求書 (当月分)。店舗・科目が決まらない明細は仮の内訳 */
function purchaseFromDoc(db: Database, d: CapturedDocument, user: Pick<User, "id">, now: string): { p: PurchaseInvoice; pending?: string } | { error: string } {
  const meta = billMeta(d);
  const s = meta?.supplierId ? db.suppliers.find((x) => x.id === meta.supplierId) : undefined;
  if (!s) return { error: "仕入先が決まっていません" };
  const f = billFields(d);
  const target = f.carry ? f.carry.current : f.amount;
  if (!f.invoiceDate || !target || target <= 0) return { error: "請求日・金額を読み取れていません" };
  const alloc = allocationOfDoc(db, d, s.id);
  let splits: PurchaseAccountSplit[];
  let pending: string | undefined;
  if (alloc.complete && alloc.splits.length && alloc.splits.reduce((a, x) => a + x.amount, 0) === target) splits = alloc.splits;
  else {
    const row = s.payProfile?.billRows?.[0];
    const storeId: StoreId = alloc.storeId ?? row?.storeId ?? storeOfAddressee(db.stores, f.addressee) ?? "hq";
    const account = alloc.account ?? row?.account ?? "仕入高";
    splits = [{ storeId, account, amount: target }];
    pending = alloc.problem ?? (alloc.undecided.length ? `店舗・科目の決まらない明細が ${alloc.undecided.length} 行` : "店舗・科目が決まっていません");
  }
  const items = f.items.filter((i) => !(f.carry && isCarryLine(i.name)));
  const purchaseItems: PurchaseItem[] = items.slice(0, 100).map((i) => {
    const qty = i.qty && i.qty > 0 ? i.qty : 1;
    const unitPrice = i.unitPrice ?? (i.amount !== undefined ? Math.round(i.amount / qty) : 0);
    return { id: newId("pi"), name: i.name.slice(0, 100), ...(i.spec ? { spec: i.spec.slice(0, 100) } : {}), qty, unit: (i.unit ?? "式").slice(0, 10), unitPrice, amount: Math.round(qty * unitPrice) };
  });
  const taxRaw = f.carry ? f.carry.currentTax : f.taxAmount;
  const taxAmount = taxRaw !== undefined && taxRaw >= 0 && taxRaw <= target ? Math.round(taxRaw) : Math.floor(target - target / 1.1);
  const head = [...splits].sort((a, b) => b.amount - a.amount)[0];
  const id = newId("ap_inv");
  const p: PurchaseInvoice = {
    id,
    number: nextNumber(db, "AP", db.purchases, f.invoiceDate),
    supplierId: s.id,
    storeId: head.storeId,
    invoiceDate: f.invoiceDate,
    dueDate: billDueDate(f.invoiceDate, supplierTermsOrDefault(s)),
    ...(meta?.payDate ? { scheduledPayDate: meta.payDate } : {}),
    amount: target,
    taxAmount,
    ...(purchaseItems.length ? { items: purchaseItems } : {}),
    account: head.account,
    ...(f.invoiceNo ? { supplierInvoiceNo: f.invoiceNo.slice(0, 40) } : {}),
    description: f.carry ? `今回御請求額 ${yen(f.carry.total)} (繰越 ${yen(f.carry.carryover)} + 当月分 ${yen(f.carry.current)}) の当月分`.slice(0, 400) : "",
    ...(splits.length > 1 ? { splits } : {}),
    status: "received",
    source: "ocr",
    documentId: d.id,
    registeredBy: user.id,
    createdAt: now,
    updatedAt: now,
  };
  return { p, ...(pending ? { pending } : {}) };
}

/** 支払依頼を出し、承認できる人 (管理者) が押したときはその場で承認済みにする */
function requestAndApprove(db: Database, p: PurchaseInvoice, user: Pick<User, "id" | "role">, now: string, result: PrepareResult): void {
  const { auto, approvalId } = requestPurchaseApproval(db, p, user, NOTE);
  (auto ? result.approved : result.requested).push(p.number);
  if (!auto) result.requestedIds.push(approvalId);
  void now;
}

export function prepareMonthEnd(db: Database, user: Pick<User, "id" | "role">, month: string, today: string, now: string): PrepareResult {
  const plan = monthEndPlan(db, month, today);
  const t = prepareTargets(plan);
  const result: PrepareResult = { registered: [], fixed: [], carries: [], approved: [], requested: [], requestedIds: [], dueFixed: [], skipped: [] };
  const pendingList = allocPending(db.settings);
  let pendingChanged = false;

  // 支払期限の手直し (承認の前に。支払依頼の文に正しい日を書く)
  for (const fx of t.dueFix) {
    const p = db.purchases.find((x) => x.id === fx.purchaseId);
    if (!p || p.scheduledPayDate) continue;
    p.scheduledPayDate = fx.date;
    p.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払予定日を ${fx.date} に (請求日 ${p.invoiceDate} は前の月の締めの請求書のため。今月末の支払の準備)`, storeId: p.storeId, changes: [{ field: "scheduledPayDate", before: "", after: fx.date }] });
    result.dueFixed.push(p.number);
  }

  // 受領・承認待ちの登録済みの仕入請求書
  for (const id of t.approve) {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) continue;
    if (p.status === "received") requestAndApprove(db, p, user, now, result);
    else if (p.status === "pending_approval" && user.role === "admin") {
      const a = db.approvals.find((x) => x.type === "purchase" && x.targetId === p.id && x.status === "pending");
      if (!a) continue;
      a.status = "approved";
      a.decidedBy = user.id;
      a.decidedAt = now;
      a.decisionComment = "今月末の支払のため承認";
      applyDecision(db, a, "approved", user.id, a.decisionComment, `/purchases/${p.id}`);
      addAudit(db, { userId: user.id, action: "approve", entity: "approval", entityId: a.id, entityLabel: a.title, summary: "仕入請求書の支払を承認 (今月末の支払のため)", storeId: a.storeId });
      result.approved.push(p.number);
    }
  }

  // 受信箱の請求書 (当月分 + 繰越の未払いの残り)
  const docIds = [...new Set([...t.bills, ...t.carries])];
  for (const docId of docIds) {
    const d = db.documents.find((x) => x.id === docId);
    if (!d || d.linkedId || d.status === "confirmed" || d.status === "discarded") continue;
    const f = billFields(d);
    const label = `${db.suppliers.find((s) => s.id === billMeta(d)?.supplierId)?.name ?? f.supplierName ?? ""} ${d.fileName}`;
    let linkTo: PurchaseInvoice | undefined;
    if (t.bills.includes(docId)) {
      const r = purchaseFromDoc(db, d, user, now);
      if ("error" in r) {
        result.skipped.push({ label, reason: r.error });
        continue;
      }
      db.purchases.push(r.p);
      linkTo = r.p;
      addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: r.p.id, entityLabel: r.p.number, summary: `仕入請求書を登録 (請求書の受信箱から・${NOTE} / ${label} ${yen(r.p.amount)}${r.pending ? ` / 振り分け未確定: ${r.pending}` : ""})`, storeId: r.p.storeId });
      if (r.pending) {
        pendingList[r.p.id] = { at: now, by: user.id, reason: r.pending };
        pendingChanged = true;
      }
      requestAndApprove(db, r.p, user, now, result);
      result.registered.push({ docId, number: r.p.number, amount: r.p.amount, pending: Boolean(r.pending) });
    }
    if (t.carries.includes(docId) && f.carry && f.invoiceDate) {
      const supplierId = billMeta(d)?.supplierId;
      const c = supplierId ? carryoverCheck(db, { supplierId, closeDate: f.invoiceDate, carryover: f.carry.carryover, today, documentId: d.id }) : undefined;
      if (c && !c.existing && c.unregistered > 0 && (c.status === "open" || c.status === "unknown")) {
        const store = linkTo?.storeId ?? storeOfAddressee(db.stores, f.addressee) ?? d.storeId;
        const cf = addCarryPurchase(db, user, c, { storeId: store, account: linkTo?.account ?? "仕入高", invoiceNo: f.invoiceNo, refText: `請求書 ${f.invoiceNo ?? d.fileName}`, documentId: d.id }, now);
        requestAndApprove(db, cf, user, now, result);
        result.carries.push({ number: cf.number, amount: cf.amount });
        linkTo ??= cf;
      }
    }
    if (linkTo) {
      d.status = "confirmed";
      d.linkedType = "purchase";
      d.linkedId = linkTo.id;
      d.extracted = { ...(d.extracted ?? {}), _monthEnd: { at: now, by: user.id, month } };
      relinkDocumentAttachments(db, d.id, { type: "purchase", id: linkTo.id, storeId: linkTo.storeId });
      onBillRegistered(db, d, linkTo, user.id, now);
    }
  }
  // 毎月定額の支払 (請求書なし): 請求書番号 定額-YYYY-MM の仕入請求書 (到着チェックの「定額分を登録」と同じ内容)
  for (const fx of t.fixed) {
    const s = db.suppliers.find((x) => x.id === fx.supplierId);
    if (!s || db.purchases.some((p) => p.supplierId === s.id && p.status !== "rejected" && p.supplierInvoiceNo === fixedRef(fx.month))) continue;
    const dr = fixedDraft(s, fx.month, "hq");
    if (!dr) continue;
    const p: PurchaseInvoice = {
      id: newId("ap_inv"),
      number: nextNumber(db, "AP", db.purchases, dr.invoiceDate),
      supplierId: s.id,
      storeId: dr.storeId,
      invoiceDate: dr.invoiceDate,
      dueDate: billDueDate(dr.invoiceDate, supplierTermsOrDefault(s)),
      amount: dr.amount,
      taxAmount: 0,
      items: dr.items.map((i) => ({ id: newId("pi"), ...i, amount: i.unitPrice * i.qty })),
      account: dr.account,
      supplierInvoiceNo: dr.supplierInvoiceNo,
      description: dr.description,
      ...(dr.splits ? { splits: dr.splits } : {}),
      status: "received",
      source: "manual",
      registeredBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    db.purchases.push(p);
    addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `仕入請求書を登録 (毎月定額・請求書なし / ${s.name} ${fx.month} 分 ${yen(p.amount)} / 今月末の支払のため)`, storeId: p.storeId });
    requestAndApprove(db, p, user, now, result);
    result.fixed.push({ number: p.number, amount: p.amount });
  }
  if (pendingChanged) writeAllocPending(db, pendingList, user.id, now);
  return result;
}

/**
 * 支払日が来月以降の請求書を「今月末に支払う」にする・取り消す (お客様のご連絡 2026-12-24)。key = d:<取込書類> (受信箱の未登録の請求書) / p:<仕入請求書>。
 * 受信箱の請求書は _inbox.payDate に残し、仕入請求書に登録すると支払予定日になる。支払期限そのものは変えない
 */
export function pickPayThisMonth(db: Database, userId: string, key: string, month: string, on: boolean, today: string, now: string): { error?: string; text?: string } {
  const plan = monthEndPlan(db, month, today);
  const items = [...plan.suppliers, ...plan.spot].flatMap((r) => r.items);
  const target = on ? plan.excluded.find((e) => e.pickKey === key) : (items.find((i) => i.key === key && i.pickedFrom) ?? plan.unregistered.find((u) => u.key === key && u.pickedFrom));
  if (!target) return { error: on ? "この請求書は、いまは今月末の支払に変えられません (支払済み・すでに一覧にあるなど)。画面を最新にして確かめてください。" : "「今月末に支払う」にした請求書ではありません。" };
  const next = on ? plan.payDate : undefined;
  const id = key.slice(2);
  if (key.startsWith("p:")) {
    const p = db.purchases.find((x) => x.id === id)!;
    if (!on && items.find((i) => i.key === key)?.batchNo) return { error: `${p.number} は総合振込に入っています。先に総合振込を取り消してください。` };
    const before = p.scheduledPayDate ?? "";
    p.scheduledPayDate = next;
    p.updatedAt = now;
    addAudit(db, { userId, action: "update", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: on ? `今月末に支払う (支払予定日 ${next}。支払期限 ${p.dueDate})` : "「今月末に支払う」を取り消し", storeId: p.storeId, changes: [{ field: "scheduledPayDate", before, after: next ?? "" }] });
    return { text: `${p.number} を${on ? "今月末の支払に入れました" : "今月末の支払から外しました"}。` };
  }
  const d = db.documents.find((x) => x.id === id)!;
  const meta = { ...billMeta(d)! };
  const before = meta.payDate ?? "";
  if (next) meta.payDate = next;
  else delete meta.payDate;
  d.extracted = { ...(d.extracted ?? {}), _inbox: meta };
  addAudit(db, { userId, action: "update", entity: "document", entityId: d.id, entityLabel: d.fileName, summary: on ? `請求書を今月末に支払う (支払日 ${next})` : "請求書の「今月末に支払う」を取り消し", storeId: d.storeId, changes: [{ field: "scheduledPayDate", before, after: next ?? "" }] });
  const name = db.suppliers.find((s) => s.id === meta.supplierId)?.name ?? billFields(d).supplierName ?? d.fileName;
  return { text: `${name} の請求書を${on ? "今月末の支払に入れました" : "今月末の支払から外しました"}。` };
}

/**
 * 締め日のあとの総合振込 (12/1 など) で払った分を、結び付いていない登録済みの仕入請求書の支払完了にする (二重払いを防ぐ)。
 * その振込の仕入先の行にも請求書を結び付ける (繰越の照合で同じ支払を二重に差し引かないため)
 */
export function markPaidByEarlierBatch(db: Database, userId: string, purchaseId: string, today: string, now: string): { error?: string; number?: string; batchNo?: string } {
  const cov = coveredByPaidBatches(db, today).get(purchaseId);
  if (!cov) return { error: "この請求書は、総合振込で支払った分として確かめられません。画面を開き直してください。" };
  const p = db.purchases.find((x) => x.id === purchaseId)!;
  const row = db.settings.find((s) => s.id === `${TRANSFER_PREFIX}${cov.batchId}`);
  const b = row ? transferBatches([row])[0] : undefined;
  if (!row || !b) return { error: "総合振込の記録が見つかりません。" };
  const rows = b.rows.map((r) => (r.supplierId === p.supplierId ? { ...r, purchaseIds: [...r.purchaseIds, p.id] } : r));
  Object.assign(row, { value: { ...b, rows }, updatedBy: userId, updatedAt: now });
  const before = p.status;
  p.status = "paid";
  p.paidAt = cov.date;
  p.payMethod = "bulk_transfer";
  p.payReference = `総合振込 ${cov.batchNo}`;
  p.paidBy = userId;
  p.updatedAt = now;
  for (const a of db.approvals) {
    if (a.type === "purchase" && a.targetId === p.id && a.status === "pending") {
      a.status = "approved";
      a.decidedBy = userId;
      a.decidedAt = now;
      a.decisionComment = `${cov.date} の総合振込 ${cov.batchNo} で支払済み`;
    }
  }
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払完了 (${yen(p.amount)} / ${cov.date} / 総合振込 ${cov.batchNo} で支払済みの分。二重払いを防ぐため結び付け)`, storeId: p.storeId, changes: [{ field: "status", before, after: "paid" }] });
  return { number: p.number, batchNo: cov.batchNo };
}
