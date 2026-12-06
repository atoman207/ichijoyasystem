import "server-only";
import type { Database, Invoice, Payment } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { isDateKey } from "@/lib/calendar";
import { closedReason } from "@/lib/mgmt/close";
import { applyPayment } from "@/lib/payments";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { buildCaseMap } from "@/lib/case-group";
import { findBankLine, touchLine } from "@/lib/bank/lines";
import { ADVANCE_HOLDS_ID, advanceHoldLabel, advanceHolds, isOpenHold, type AdvanceHold } from "@/lib/advance-holds";

/**
 * 案件の前受金の書き込み (mutate の中で呼ぶ。src/lib/advance-holds.ts)
 * - planAdvanceHold / addAdvanceHold: 案件 (問い合わせ・見積・受注の番号か ID) に前受金を預ける。銀行の明細の行があれば結び付ける
 * - applyAdvanceHolds: 案件の受注の請求書が発行されたら、受け取った日のままの入金として記録する (請求書を作るところが呼ぶ cashless/ops.ts の applyOrderHolds から)
 * - cancelAdvanceHold: 誤りの取り消し (入金として記録する前だけ)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const OPEN_INVOICE = new Set<Invoice["status"]>(["issued", "partially_paid", "overdue"]);

export interface AdvanceHoldInput {
  /** 案件の記録 (問い合わせ・見積・受注) の番号か ID */
  record: string;
  date: string;
  amount: number;
  /** 銀行の明細の行の ID (結び付ける。日付・金額が同じ入金の行だけ) */
  bankLine?: string;
  payer?: string;
  memo?: string;
}

export interface AdvanceHoldPlan {
  hold?: Omit<AdvanceHold, "by" | "at">;
  /** もう登録済み (何もしない) */
  exists?: AdvanceHold;
  problems: string[];
  /** 案件の受注・請求書の状況 (確認用) */
  caseInfo?: { caseId: string; inquiries: string[]; quotes: string[]; orders: string[]; invoices: string[] };
}

function recordOf(db: Database, key: string) {
  const k = key.trim();
  const inq = db.inquiries.find((i) => (i.id === k || i.number === k) && !i.deleted);
  if (inq) return { id: inq.id, number: inq.number, customerId: inq.customerId, storeId: inq.storeId, name: inq.contactName };
  const q = db.quotes.find((x) => (x.id === k || x.number === k) && !x.deleted);
  if (q) return { id: q.id, number: q.number, customerId: q.customerId, storeId: q.storeId, name: undefined };
  const o = db.orders.find((x) => (x.id === k || x.number === k) && !x.deleted);
  if (o) return { id: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId, name: undefined };
  return undefined;
}

export function planAdvanceHold(db: Database, input: AdvanceHoldInput): AdvanceHoldPlan {
  const problems: string[] = [];
  const rec = input.record ? recordOf(db, String(input.record)) : undefined;
  if (!rec) return { problems: [`案件の記録 ${input.record} が見つかりません (問い合わせ・見積・受注の番号か ID)`] };
  if (!isDateKey(input.date)) problems.push(`受け取った日 ${input.date} が日付ではありません`);
  if (!(Number.isInteger(input.amount) && input.amount > 0)) problems.push("金額を円の整数で入れてください");
  const closed = closedReason(db, input.date, "前受金の登録");
  if (closed) problems.push(closed);
  const map = buildCaseMap(db);
  const caseId = map.caseOf(rec.id) ?? rec.id;
  const m = map.members(caseId);
  const caseRecords = [...(m?.inquiries.map((i) => i.id) ?? []), ...(m?.quotes.map((q) => q.id) ?? []), ...(m?.orders.map((o) => o.id) ?? [])];
  const caseInfo = {
    caseId,
    inquiries: m?.inquiries.map((i) => i.number) ?? [],
    quotes: m?.quotes.map((q) => q.number) ?? [],
    orders: m?.orders.map((o) => `${o.number} (${o.status})`) ?? [],
    invoices: (m?.orders ?? []).flatMap((o) => liveInvoicesOfOrder(db.invoices, o).map((i) => `${i.number} ${i.status} 残り ${i.total - i.paidAmount}`)),
  };
  const exists = advanceHolds(db.settings).find((h) => !h.cancelledAt && (caseRecords.includes(h.recordId) || h.recordId === rec.id) && h.date === input.date && h.amount === input.amount);
  if (exists) return { exists, problems: [], caseInfo };
  let payer = input.payer?.trim() || undefined;
  if (input.bankLine) {
    const line = findBankLine(db.settings, input.bankLine);
    if (!line) problems.push(`銀行の明細の行 ${input.bankLine} が見つかりません`);
    else {
      if (line.dir !== "in" || line.amount !== input.amount || line.date !== input.date) problems.push(`銀行の明細の行 (${line.date} ${line.dir === "in" ? "入金" : "出金"} ${yen(line.amount)}) と日付・金額が違います`);
      if (line.match) problems.push(`銀行の明細の行 (${line.date} ${yen(line.amount)}) はもう照合済みです。先に銀行の明細の画面で照合を取り消してください`);
      payer = payer ?? line.payer ?? undefined;
    }
  }
  const customerName = (rec.customerId ? db.customers.find((c) => c.id === rec.customerId)?.name : undefined) ?? rec.name ?? "";
  // 取り消した前受金と同じ内容で登録し直すときは別の ID
  const baseId = `adv_${rec.id}_${String(input.date).replaceAll("-", "")}_${input.amount}`;
  const taken = new Set(advanceHolds(db.settings).map((h) => h.id));
  let holdId = baseId;
  for (let n = 2; taken.has(holdId); n++) holdId = `${baseId}_${n}`;
  const hold: Omit<AdvanceHold, "by" | "at"> = {
    id: holdId,
    recordId: rec.id,
    caseNumber: rec.number,
    ...(rec.customerId ? { customerId: rec.customerId } : {}),
    customerName,
    storeId: rec.storeId,
    date: input.date,
    amount: input.amount,
    method: "transfer",
    ...(payer ? { payer: payer.slice(0, 60) } : {}),
    ...(input.bankLine ? { bankLineId: input.bankLine } : {}),
    ...(input.memo?.trim() ? { memo: input.memo.trim().slice(0, 200) } : {}),
  };
  return { hold, problems, caseInfo };
}

function writeHolds(db: Database, list: AdvanceHold[], userId: string, now: string) {
  const row = db.settings.find((s) => s.id === ADVANCE_HOLDS_ID);
  const value = { list };
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: ADVANCE_HOLDS_ID, value, updatedBy: userId, updatedAt: now });
}

/** 前受金を預ける (案件の受注に請求書があれば、そのまま入金として記録する)。問題があれば理由を返し、何も書かない */
export function addAdvanceHold(db: Database, userId: string, input: AdvanceHoldInput, now: string): { error?: string; hold?: AdvanceHold; applied?: number; existed?: boolean } {
  const plan = planAdvanceHold(db, input);
  if (plan.problems.length) return { error: plan.problems.join(" / ") };
  if (plan.exists) return { hold: plan.exists, existed: true };
  const hold: AdvanceHold = { ...plan.hold!, by: userId, at: now };
  const list = advanceHolds(db.settings);
  list.push(hold);
  writeHolds(db, list, userId, now);
  if (hold.bankLineId) {
    const line = findBankLine(db.settings, hold.bankLineId)!;
    line.match = { kind: "payment", refs: [{ type: "advance_hold", id: hold.id, label: advanceHoldLabel(hold), amount: hold.amount }], created: false, note: `前受金 (請求書の発行前。案件 ${hold.caseNumber})`, by: userId, at: now };
    touchLine(db, line, userId, now);
  }
  addAudit(db, { userId, action: "create", entity: "advance_hold", entityId: hold.id, entityLabel: hold.caseNumber, summary: `案件 ${hold.caseNumber} の前受金を登録: ${advanceHoldLabel(hold)}${hold.memo ? ` (${hold.memo})` : ""}`, storeId: hold.storeId });
  const applied = applyAdvanceHolds(db, now).recorded;
  return { hold, applied };
}

/** 前受金の取り消し (誤り。入金として記録する前だけ。銀行の明細の結び付けも外す) */
export function cancelAdvanceHold(db: Database, userId: string, id: string, reason: string, now: string): { error?: string } {
  if (!reason.trim()) return { error: "取り消す理由を入れてください。" };
  const list = advanceHolds(db.settings);
  const h = list.find((x) => x.id === id);
  if (!h) return { error: "前受金が見つかりません。" };
  if (h.cancelledAt) return {};
  if (h.paymentId) return { error: "もう入金として記録しています。請求書の入金履歴で取り消してください。" };
  h.cancelledAt = now;
  h.cancelledBy = userId;
  h.cancelReason = reason.trim().slice(0, 200);
  writeHolds(db, list, userId, now);
  const line = h.bankLineId ? findBankLine(db.settings, h.bankLineId) : undefined;
  if (line?.match?.refs.some((r) => r.type === "advance_hold" && r.id === h.id)) {
    delete line.match;
    touchLine(db, line, userId, now);
  }
  addAudit(db, { userId, action: "delete", entity: "advance_hold", entityId: h.id, entityLabel: h.caseNumber, summary: `案件 ${h.caseNumber} の前受金を取り消し: ${advanceHoldLabel(h)} · 理由: ${h.cancelReason}`, storeId: h.storeId });
  return {};
}

/**
 * 案件の前受金を、案件の受注の請求書の入金として記録する (mutate の中で呼ぶ)。orderIds を渡せばその受注の案件だけ。
 * 同じ請求書に同じ日・同じ金額の振込の入金がもうあれば (人が先に記録した) ひも付けるだけ。残りが前受金より少ない請求書には記録しない
 */
export function applyAdvanceHolds(db: Database, now: string, orderIds?: string[]): { recorded: number; linked: number } {
  const out = { recorded: 0, linked: 0 };
  const list = advanceHolds(db.settings);
  const open = list.filter(isOpenHold);
  if (!open.length) return out;
  const only = orderIds ? new Set(orderIds) : undefined;
  const map = buildCaseMap(db);
  const used = new Set(list.map((h) => h.paymentId).filter(Boolean) as string[]);
  let changed = false;
  for (const h of open) {
    const caseId = map.caseOf(h.recordId);
    const m = caseId ? map.members(caseId) : undefined;
    if (!m) continue;
    const orders = m.orders.filter((o) => o.status !== "cancelled" && (!only || only.has(o.id)));
    let target: { invoice: Invoice; existing?: Payment } | undefined;
    for (const o of orders) {
      const invs = liveInvoicesOfOrder(db.invoices, o);
      const existing = invs.flatMap((inv) => db.payments.filter((p) => p.invoiceId === inv.id && p.method === h.method && p.amount === h.amount && p.date === h.date && !used.has(p.id)).map((p) => ({ invoice: inv, existing: p })))[0];
      if (existing) {
        target = existing;
        break;
      }
      const inv = invs.find((i) => OPEN_INVOICE.has(i.status) && i.total - i.paidAmount >= h.amount);
      if (inv && !target) target = { invoice: inv };
    }
    if (!target) continue;
    let payment = target.existing;
    if (!payment) {
      const before = db.payments.length;
      const err = applyPayment(db, h.by, target.invoice, { date: h.date, amount: h.amount, method: h.method, memo: `前受金 (請求書の発行前に受領${h.payer ? `・振込 ${h.payer}` : ""})${h.memo ? ` ${h.memo}` : ""}`.slice(0, 200) });
      if (err || db.payments.length === before) continue;
      payment = db.payments[db.payments.length - 1];
      out.recorded += 1;
    } else out.linked += 1;
    used.add(payment.id);
    h.paymentId = payment.id;
    h.invoiceId = target.invoice.id;
    h.appliedAt = now;
    changed = true;
    const line = h.bankLineId ? findBankLine(db.settings, h.bankLineId) : undefined;
    if (line?.match) {
      const name = db.customers.find((c) => c.id === target.invoice.customerId)?.name ?? h.customerName;
      line.match.refs = line.match.refs.map((r) => (r.type === "advance_hold" && r.id === h.id ? { type: "payment", id: payment!.id, label: `${target!.invoice.number} ${name} 様への入金 (前受金)`, amount: h.amount } : r));
      touchLine(db, line, h.by, now);
    }
    addAudit(db, { userId: h.by, action: target.existing ? "update" : "create", entity: "payment", entityId: target.invoice.id, entityLabel: target.invoice.number, summary: `案件 ${h.caseNumber} の前受金 (${yen(h.amount)} / ${h.date} 振込) を${target.existing ? "記録済みの入金とひも付け" : "入金として記録"}`, storeId: target.invoice.storeId });
  }
  if (changed) writeHolds(db, list, "system", now);
  return out;
}
