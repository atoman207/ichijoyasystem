import type { CapturedDocument, Database, PurchaseAccountSplit, PurchaseInvoice, PurchaseItem, StoreId, User } from "@/lib/db/types";
import { addAudit, newId, nextNumber } from "@/lib/db/store";
import { relinkDocumentAttachments } from "@/lib/attachments";
import { applyDecision } from "@/lib/approval-decide";
import { duplicatePurchase } from "@/lib/mgmt/purchase-lines";
import { similarPurchases } from "@/lib/payables/match";
import { carryoverCheck, isCarryLine, type CarryCheck } from "@/lib/payables/carryover";
import { requestPurchaseApproval } from "@/lib/payables/purchase-request";
import { billDueDate, supplierTermsOrDefault } from "@/lib/suppliers";
import { billDuplicates, billFields, billMeta, normRegistration } from "./inbox";
import { allocateBill, type BillAllocation } from "./allocate";
import { onBillRegistered } from "./register";

/**
 * 請求書の受信箱の自動登録・まとめての登録 (お客様のご要望 2026-12-17「■1」: 問題のない請求書は自動で、確認が必要なものだけ人が対応する)
 * ------------------------------------------------------------
 * 次の条件をすべて満たす請求書は、読み取ったときに仕入請求書として登録し、管理者へ支払依頼を出す (`checkBillAuto`):
 *   - 登録済みの仕入先 (名前だけで照合した仕入先は、請求書の登録番号が仕入先と同じときだけ)・使っている仕入先
 *   - 請求日・請求金額が読めて、明細の合計 (+ 消費税) が請求金額 (繰越のある請求書は当月分) と合う。読み取りに自信のない明細がない
 *   - 前回の繰越を含む請求書は、繰越がすべて支払済み・システムの未払いで説明できる (当月分だけを登録する)
 *   - 二重の可能性がない (同じ請求書番号・同じ金額で請求日の近い請求書・仕入請求書がない)
 *   - 明細ごとの店舗・科目がすべて決まる (src/lib/bills/allocate.ts。年間チラシ計画の部数で分けた推定は人が確かめる)
 *   - AI が金額・日付などの読み取りに自信がないとした点がない (振込先・住所・電話など、登録に使わない項目の注意は除く)
 *   - 送信元の確認に失敗したメール (なりすましの可能性)・分け方の確認が必要な PDF でない
 * 支払の承認は設定 (settings の id = `bill_auto`) で、auto = 条件を満たす請求書は承認も自動 (既定。お客様のご指示 2026-12-18「■1」B) / bulk = 管理者が一覧で確かめてまとめて承認
 * 登録した人は system (自動) か、まとめての登録を押した人。登録のやり方は画面の登録 (src/lib/actions/purchases.ts の createPurchase) と同じ
 */

export const BILL_AUTO_ID = "bill_auto";

export interface BillAutoSettings {
  /** 読み取ったときに自動で登録する */
  enabled: boolean;
  /** auto = 承認も自動 (既定) / bulk = 管理者がまとめて承認 */
  approve: "bulk" | "auto";
  by?: string;
  at?: string;
}

export function billAutoSettings(db: Pick<Database, "settings">): BillAutoSettings {
  const v = db.settings.find((s) => s.id === BILL_AUTO_ID)?.value as Partial<BillAutoSettings> | undefined;
  return { enabled: v?.enabled !== false, approve: v?.approve === "bulk" ? "bulk" : "auto", ...(v?.by ? { by: v.by } : {}), ...(v?.at ? { at: v.at } : {}) };
}

export function saveBillAutoSettings(db: Pick<Database, "settings">, s: Pick<BillAutoSettings, "enabled" | "approve">, by: string, now: string): void {
  const value = { enabled: s.enabled, approve: s.approve, by, at: now };
  const row = db.settings.find((x) => x.id === BILL_AUTO_ID);
  if (row) Object.assign(row, { value, updatedBy: by, updatedAt: now });
  else db.settings.push({ id: BILL_AUTO_ID, value, updatedBy: by, updatedAt: now });
}

/** 自動の登録・承認をした人 (変更履歴の「システム」) */
export const SYSTEM_ACTOR: Pick<User, "id" | "role"> = { id: "system", role: "store_staff" };

/** 受信箱で人が選んだ明細の店舗・科目 (明細の番号 → 値) */
export function billOverrides(d: Pick<CapturedDocument, "extracted">): Record<string, { storeId?: string; account?: string }> {
  const v = d.extracted?._lineAlloc as { lines?: Record<string, { storeId?: string; account?: string }> } | undefined;
  return v?.lines && typeof v.lines === "object" ? v.lines : {};
}

/** 受信箱の請求書の明細の振り分け (仕入先・明細・人が選んだ店舗と科目から) */
export function allocationOfDoc(db: Database, d: CapturedDocument, supplierId = billMeta(d)?.supplierId): BillAllocation {
  const f = billFields(d);
  const items = f.items.filter((i) => !(f.carry && isCarryLine(i.name)));
  return allocateBill(db, { supplierId, items, amount: f.carry ? f.carry.current : f.amount, addressee: f.addressee, invoiceDate: f.invoiceDate, overrides: billOverrides(d) });
}

/** AI の注意のうち、登録の内容 (金額・日付・明細) の読み取りに自信がないことを示すもの */
const DOUBT_RE = /要確認|判読|不確か|不鮮明|読み取れ|読めな|かすれ|薄い|重な|相反|不明瞭|推測|推定/;
/** 登録に使わない項目 (振込先・住所・電話など) だけの注意は除く */
const MASTER_RE = /振込|口座|名義|銀行|支払期限|支払期日|住所|FAX|ＦＡＸ|電話|TEL|郵便|登録番号|社印|印影|担当者|宛名欄/;
const SYSTEM_TOTAL_RE = /計算が合いません|一致しません/;

export function blockingWarnings(warnings: string[]): string[] {
  return warnings.filter((w) => DOUBT_RE.test(w) && !(MASTER_RE.test(w) && !/金額|単価|数量|合計|消費税|請求額|品名|明細/.test(w)));
}

export interface BillDraft {
  supplierId: string;
  storeId: StoreId;
  account: string;
  splits?: PurchaseAccountSplit[];
  amount: number;
  taxAmount: number;
  invoiceDate: string;
  dueDate: string;
  supplierInvoiceNo?: string;
  description?: string;
  items?: PurchaseItem[];
}

export interface AutoCheck {
  ok: boolean;
  /** 自動で登録できない理由 (画面の「要確認」に出す) */
  reasons: string[];
  alloc?: BillAllocation;
  draft?: BillDraft;
  carry?: CarryCheck;
}

const yenText = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/** 自動で登録できるか (理由つき)。何も書かない */
export function checkBillAuto(db: Database, d: CapturedDocument, today: string): AutoCheck {
  const reasons: string[] = [];
  const m = billMeta(d);
  if (!m) return { ok: false, reasons: ["請求書の受信箱の請求書ではありません"] };
  if (d.linkedId || d.status === "confirmed") return { ok: false, reasons: ["登録済みです"] };
  if (d.status === "discarded") return { ok: false, reasons: ["破棄した請求書です"] };
  if (d.status !== "extracted") return { ok: false, reasons: [d.status === "failed" ? "読み取れませんでした" : "まだ読み取っていません"] };
  if (m.spoofed) reasons.push("差出人のメールアドレスを確かめられませんでした (なりすましの可能性)");
  if (m.split === "unclear") reasons.push("ページの分け方の確認が必要です");
  const f = billFields(d);
  const supplier = m.supplierId ? db.suppliers.find((s) => s.id === m.supplierId) : undefined;
  if (!supplier) reasons.push(f.supplierName ? `仕入先「${f.supplierName}」が決まっていません (仕入先マスタにないか、照合できません)` : "仕入先が決まっていません");
  else {
    if (supplier.active === false) reasons.push(`仕入先「${supplier.name}」は使っていない仕入先です`);
    const regOk = f.registration && normRegistration(supplier.registrationNumber) === f.registration;
    if (m.supplierBy === "name" && !regOk) reasons.push(`仕入先を会社名だけで照合しています (${supplier.name})`);
    if (f.registration && normRegistration(supplier.registrationNumber) && normRegistration(supplier.registrationNumber) !== f.registration) reasons.push(`請求書の登録番号 (${f.registration}) が仕入先の登録番号と違います`);
  }
  if (!f.invoiceDate) reasons.push("請求日を読み取れていません");
  const carry = f.carry;
  const target = carry ? carry.current : f.amount;
  if (target === undefined || !(target > 0)) reasons.push(carry && carry.current <= 0 ? "前回の繰越だけの請求書です (「繰越だけの請求書として処理する」で処理してください)" : "請求金額を読み取れていません");
  if ((d.confidence ?? 1) < 0.85) reasons.push(`読み取りの確かさが低めです (${Math.round((d.confidence ?? 0) * 100)}%)`);
  const items = f.items.filter((i) => !(carry && isCarryLine(i.name)));
  if (items.some((i) => i.uncertain)) reasons.push(`読み取りに自信のない明細があります (${items.filter((i) => i.uncertain).map((i) => i.name).slice(0, 3).join("・")})`);
  // 明細の合計と請求金額
  if (target !== undefined && target > 0 && items.length) {
    const amounts = items.map((i) => i.amount ?? (i.qty !== undefined && i.unitPrice !== undefined ? Math.round(i.qty * i.unitPrice) : undefined));
    if (amounts.some((a) => a === undefined)) reasons.push("金額を読み取れていない明細があります");
    else {
      const sum = (amounts as number[]).reduce((a, x) => a + x, 0);
      const tol = Math.max(2, items.length);
      const tax = carry ? carry.currentTax : f.taxAmount;
      const ok = Math.abs(sum - target) <= tol || (tax !== undefined && Math.abs(sum + tax - target) <= tol);
      if (!ok) reasons.push(`明細の合計 (${yenText(sum)}) と請求金額 (${yenText(target)}) が合いません`);
    }
  }
  const warnings = (Array.isArray(d.extracted?._warnings) ? (d.extracted!._warnings as unknown[]) : []).filter((w): w is string => typeof w === "string").filter((w) => !SYSTEM_TOTAL_RE.test(w));
  const doubts = blockingWarnings(warnings);
  if (doubts.length) reasons.push(`読み取りの注意: ${doubts.slice(0, 2).join(" / ")}`);
  if (carry?.warnings.length) reasons.push(`繰越の読み取りの注意: ${carry.warnings[0]}`);
  // 二重の可能性
  const dups = billDuplicates(db, d);
  if (dups.length) reasons.push(`二重の可能性があります (${dups[0].label})`);
  if (supplier && f.invoiceNo && duplicatePurchase(db, supplier.id, f.invoiceNo, undefined, [target, f.amount])) reasons.push(`同じ請求書番号 (${f.invoiceNo}) の仕入請求書が登録済みです`);
  if (supplier && target && f.invoiceDate && similarPurchases(db, { supplierId: supplier.id, amount: target, invoiceDate: f.invoiceDate, invoiceNo: f.invoiceNo }).some((x) => x.level === "same")) reasons.push("同じ金額・同じ請求日の仕入請求書が登録済みです");
  // 前回の繰越
  let carryCheck: CarryCheck | undefined;
  if (carry && supplier && f.invoiceDate && carry.current > 0) {
    carryCheck = carryoverCheck(db, { supplierId: supplier.id, closeDate: f.invoiceDate, carryover: carry.carryover, today, documentId: d.id });
    if (!carryCheck.existing && carryCheck.unregistered > 0) reasons.push(`前回の繰越 ${yenText(carry.carryover)} のうち ${yenText(carryCheck.unregistered)} が支払の記録と合いません`);
    if (carryCheck.unknownBulk.length) reasons.push("繰越の照合: 内訳の分からない総合振込の出金があります");
  }
  // 明細ごとの店舗・科目
  const alloc = supplier ? allocationOfDoc(db, d, supplier.id) : undefined;
  if (alloc && !alloc.complete) reasons.push(alloc.problem ?? `店舗・科目の決まらない明細が ${alloc.undecided.length} 行あります`);
  if (reasons.length || !supplier || !alloc?.complete || !f.invoiceDate || !target) return { ok: false, reasons, ...(alloc ? { alloc } : {}), ...(carryCheck ? { carry: carryCheck } : {}) };
  const dueDate = f.dueDate && f.dueDate >= f.invoiceDate ? f.dueDate : billDueDate(f.invoiceDate, supplierTermsOrDefault(supplier));
  const taxRaw = carry ? carry.currentTax : f.taxAmount;
  const taxAmount = taxRaw !== undefined && taxRaw >= 0 && taxRaw <= target ? Math.round(taxRaw) : Math.floor(target - target / 1.1);
  const purchaseItems: PurchaseItem[] = items.slice(0, 100).map((i) => {
    const qty = i.qty && i.qty > 0 ? i.qty : 1;
    const unitPrice = i.unitPrice ?? (i.amount !== undefined ? Math.round(i.amount / qty) : 0);
    return { id: newId("pi"), name: i.name.slice(0, 100), ...(i.spec ? { spec: i.spec.slice(0, 100) } : {}), qty, unit: (i.unit ?? "式").slice(0, 10), unitPrice, amount: Math.round(qty * unitPrice) };
  });
  const head = alloc.splits[0];
  const draft: BillDraft = {
    supplierId: supplier.id,
    storeId: head.storeId,
    account: head.account,
    ...(alloc.splits.length > 1 ? { splits: alloc.splits } : {}),
    amount: target,
    taxAmount,
    invoiceDate: f.invoiceDate,
    dueDate,
    ...(f.invoiceNo ? { supplierInvoiceNo: f.invoiceNo.slice(0, 40) } : {}),
    ...(carry ? { description: `今回御請求額 ${yenText(carry.total)} (繰越 ${yenText(carry.carryover)} + 当月分 ${yenText(carry.current)}) の当月分`.slice(0, 400) } : {}),
    ...(purchaseItems.length ? { items: purchaseItems } : {}),
  };
  return { ok: true, reasons: [], alloc, draft, ...(carryCheck ? { carry: carryCheck } : {}) };
}

/**
 * 条件を満たした請求書を仕入請求書に登録し、支払依頼を出す (mutate の中で呼ぶ)。
 * approve = auto なら、支払の承認もその場で済ませる (承認の記録は「条件を満たす請求書のため自動で承認」)
 */
export function registerCheckedBill(db: Database, d: CapturedDocument, check: AutoCheck, actor: Pick<User, "id" | "role">, now: string, opts: { approve: "bulk" | "auto"; via: "auto" | "bulk" }): { purchase: PurchaseInvoice; approvalId: string; approved: boolean } | undefined {
  const draft = check.draft;
  if (!check.ok || !draft || d.linkedId) return undefined;
  const id = newId("ap_inv");
  const p: PurchaseInvoice = {
    id,
    number: nextNumber(db, "AP", db.purchases, draft.invoiceDate),
    supplierId: draft.supplierId,
    storeId: draft.storeId,
    invoiceDate: draft.invoiceDate,
    dueDate: draft.dueDate,
    ...(billMeta(d)?.payDate ? { scheduledPayDate: billMeta(d)!.payDate } : {}),
    amount: draft.amount,
    taxAmount: draft.taxAmount,
    items: draft.items,
    account: draft.account,
    supplierInvoiceNo: draft.supplierInvoiceNo,
    description: draft.description ?? "",
    splits: draft.splits,
    status: "received",
    source: "ocr",
    documentId: d.id,
    registeredBy: actor.id,
    createdAt: now,
    updatedAt: now,
  };
  db.purchases.push(p);
  const supplierName = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "";
  const how = opts.via === "auto" ? "請求書の受信箱から自動で登録" : "請求書の受信箱からまとめて登録";
  addAudit(db, { userId: actor.id, action: "create", entity: "purchase", entityId: id, entityLabel: p.number, summary: `仕入請求書を登録 (${how} / ${supplierName} ${yenText(p.amount)} / ${check.alloc?.reason ?? p.account})`, storeId: p.storeId });
  d.status = "confirmed";
  d.linkedType = "purchase";
  d.linkedId = id;
  d.extracted = { ...(d.extracted ?? {}), _autoRegistered: { at: now, by: actor.id, via: opts.via } };
  relinkDocumentAttachments(db, d.id, { type: "purchase", id, storeId: p.storeId });
  onBillRegistered(db, d, p, actor.id, now);
  const { approvalId, auto } = requestPurchaseApproval(db, p, actor, how);
  let approved = auto;
  if (!auto && opts.approve === "auto") {
    const a = db.approvals.find((x) => x.id === approvalId);
    if (a && a.status === "pending") {
      const note = "条件を満たす請求書のため自動で承認 (請求書の受信箱の設定)";
      a.status = "approved";
      a.decidedBy = SYSTEM_ACTOR.id;
      a.decidedAt = now;
      a.decisionComment = note;
      applyDecision(db, a, "approved", SYSTEM_ACTOR.id, note, `/purchases/${id}`);
      addAudit(db, { userId: SYSTEM_ACTOR.id, action: "approve", entity: "approval", entityId: a.id, entityLabel: a.title, summary: `仕入請求書の支払を承認 (${note})`, storeId: a.storeId });
      approved = true;
    }
  }
  return { purchase: p, approvalId, approved };
}

/** 受信箱の請求書のうち、条件を満たすものをまとめて登録する (mutate の中で呼ぶ。登録した数と、登録しなかった請求書の理由) */
export function registerReadyBills(db: Database, ids: string[], actor: Pick<User, "id" | "role">, now: string, today: string, opts: { approve: "bulk" | "auto"; via: "auto" | "bulk" }): { registered: { docId: string; purchase: PurchaseInvoice; approvalId: string; approved: boolean }[]; skipped: { docId: string; reasons: string[] }[] } {
  const registered: { docId: string; purchase: PurchaseInvoice; approvalId: string; approved: boolean }[] = [];
  const skipped: { docId: string; reasons: string[] }[] = [];
  for (const id of ids) {
    const d = db.documents.find((x) => x.id === id);
    if (!d) continue;
    const check = checkBillAuto(db, d, today);
    if (!check.ok) {
      skipped.push({ docId: id, reasons: check.reasons });
      continue;
    }
    const r = registerCheckedBill(db, d, check, actor, now, opts);
    if (r) registered.push({ docId: id, ...r });
  }
  return { registered, skipped };
}
