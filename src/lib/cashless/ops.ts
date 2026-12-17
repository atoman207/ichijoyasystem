import "server-only";
import type { Database, Invoice, Payment } from "@/lib/db/types";
import { addAudit, newId } from "@/lib/db/store";
import { applyPayment, settlePayments, unsettleBatch } from "@/lib/payments";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { applyAdvanceHolds } from "@/lib/advance-holds-apply";
import { addEvidence, linkEvidence, type EvidenceFile } from "@/lib/evidence/evidence";
import { settlementsOf } from "@/lib/settlements";
import { isLinked, linkedRefs } from "@/lib/bank/lines";
import { dayDiff } from "@/lib/statements/read";
import { cashlessMatch, HOLDABLE_ORDER, legacyOfLines, payoutLines, payoutSettled } from "./match";
import { addSlip, addSlipHold, CASHLESS_START, cashlessPayouts, cashlessSlipHolds, cashlessSlips, cashlessTxns, effectiveAmounts, PROVIDER_LABEL, touchPayout, touchSlipHold, touchTxn, type CashlessPayout, type CashlessSlipHold, type CashlessTxn } from "./model";

/**
 * PayPay・カードの取引の書き込み (mutate の中で呼ぶ。問題があれば理由の文を返し、何も書かない)
 * - ひも付け (取引 ↔ 入金の記録)・取引から入金を記録 (applyPayment)・自動のひも付け・自動の記録 (PayPay・その日の予定の案件が 1 件だけ)
 * - 受注の入金として予約 (請求書の発行の前の決済・カードの控え) → 請求書を発行したときに記録 (applyOrderHolds。請求書を作るところが呼ぶ)
 * - 入金 (振込) の消込 (settlePayments = 未収入金の消込と手数料の記録) と取消し (unsettleBatch)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
/** 自動の記録・予約の記録の人 (変更履歴に「システム」) */
const SYSTEM = "system";
const OPEN_INVOICE = new Set<Invoice["status"]>(["issued", "partially_paid", "overdue"]);

export const txnLabel = (t: Pick<CashlessTxn, "provider" | "date" | "time" | "amount" | "txnNo" | "storeName">) =>
  `${PROVIDER_LABEL[t.provider]} ${t.date}${t.time ? ` ${t.time}` : ""} ${yen(t.amount)}${t.storeName ? ` (${t.storeName})` : ""}`;

export function findTxn(db: Pick<Database, "settings">, id: string): CashlessTxn | undefined {
  return cashlessTxns(db).find((t) => t.id === id);
}
export function findPayout(db: Pick<Database, "settings">, id: string): CashlessPayout | undefined {
  return cashlessPayouts(db).find((p) => p.id === id);
}

/** 取引の証憑 (明細・メール・控え) に入金の記録と請求書を結び付ける (証憑から入金をたどれるように) */
function linkTxnEvidence(db: Database, t: CashlessTxn, p: Payment, userId: string, now: string) {
  const inv = db.invoices.find((i) => i.id === p.invoiceId);
  for (const id of t.evidenceIds) {
    linkEvidence(db, id, { type: "payment", id: p.id, ...(inv ? { label: inv.number } : {}) }, userId, now);
    if (inv) linkEvidence(db, id, { type: "invoice", id: inv.id, label: inv.number }, userId, now);
  }
}

/** 取引と入金の記録をひも付ける */
export function linkTxnPayment(db: Database, userId: string, txnId: string, paymentId: string, by: NonNullable<CashlessTxn["linkedBy"]>, now: string): string | undefined {
  const all = cashlessTxns(db);
  const t = all.find((x) => x.id === txnId);
  if (!t) return "取引が見つかりません。";
  if (t.kind !== "sale") return "返金・取消の取引は入金の記録とひも付けません (元の取引から差し引きます)。";
  const p = db.payments.find((x) => x.id === paymentId);
  if (!p) return "入金の記録が見つかりません。";
  if (p.method !== t.method) return `入金の記録の支払方法 (${p.method === "card" ? "カード" : p.method === "paypay" ? "電子決済" : "カード・電子決済以外"}) が取引と違います。請求書の入金履歴で支払方法を直してください。`;
  const other = all.find((x) => x.id !== t.id && x.paymentId === p.id && x.kind === "sale" && !x.ignored);
  if (other) return `この入金の記録は、ほかの取引 (${txnLabel(other)}) とひも付いています。`;
  t.paymentId = p.id;
  t.linkedBy = by;
  t.linkedAt = now;
  // 受注の入金として予約していた取引は、入金の記録とひも付いた時点で予約を終える
  if (t.holdOrderId) {
    delete t.holdOrderId;
    if (t.hold) t.hold.appliedAt = now;
  }
  touchTxn(db, t, userId, now);
  linkTxnEvidence(db, t, p, userId, now);
  return undefined;
}

export function unlinkTxn(db: Database, userId: string, txnId: string, now: string): { txn?: CashlessTxn; error?: string } {
  const t = findTxn(db, txnId);
  if (!t) return { error: "取引が見つかりません。" };
  if (!t.paymentId) return { error: "この取引はまだ入金の記録とひも付いていません。" };
  const p = db.payments.find((x) => x.id === t.paymentId);
  if (p?.settleId && t.payoutId) return { error: "銀行への入金を消し込んだ取引です。先に「入金 (振込) と手数料」のタブで消込を取り消してください。" };
  delete t.paymentId;
  delete t.linkedBy;
  delete t.linkedAt;
  touchTxn(db, t, userId, now);
  return { txn: t };
}

/** 取引から入金を記録する (請求書の「入金を登録」と同じ applyPayment。日付 = 決済の日・額 = 返金を差し引いた額)。作った入金の記録を返す */
export function recordTxnPayment(db: Database, userId: string, txnId: string, invoiceId: string, now: string, opts: { by?: "record" | "auto_record" | "hold"; why?: string } = {}): { payment?: Payment; error?: string } {
  const all = cashlessTxns(db);
  const t = all.find((x) => x.id === txnId);
  if (!t) return { error: "取引が見つかりません。" };
  if (t.kind !== "sale" || t.ignored) return { error: "この取引からは入金を記録できません。" };
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return { error: "この取引はすでに入金の記録とひも付いています。" };
  if (t.holdOrderId && opts.by !== "hold") return { error: "この取引は受注の入金として予約しています (請求書を発行したときに記録します)。別の請求書に記録するときは、先に予約を外してください。" };
  const amount = effectiveAmounts(all).get(t.id) ?? t.amount;
  if (amount <= 0) return { error: "全額を返金・取消した取引です。入金の記録は要りません。" };
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const memo = [`${PROVIDER_LABEL[t.provider]}の決済`, t.time ? `${t.date} ${t.time}` : t.date, t.txnNo ? `取引番号 ${t.txnNo}` : "", t.approvalNo ? `承認番号 ${t.approvalNo}` : "", t.cardLast4 ? `カード下4桁 ${t.cardLast4}` : ""].filter(Boolean).join(" · ");
  const before = db.payments.length;
  const err = applyPayment(db, userId, inv, { date: t.date, amount, method: t.method, memo: memo.slice(0, 200) });
  if (err) return { error: `${inv.number}: ${err}` };
  const p = db.payments.length > before ? db.payments[db.payments.length - 1] : undefined;
  if (!p) return { error: "入金を記録できませんでした。" };
  const e = linkTxnPayment(db, userId, t.id, p.id, opts.by ?? "record", now);
  if (e) return { error: e };
  addAudit(db, { userId, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `${txnLabel({ ...t, amount })} の決済を入金として${opts.by === "auto_record" ? "自動で" : ""}記録 (${t.method === "card" ? "カード" : "電子決済"} · 決済会社からの入金待ち${opts.why ? ` · ${opts.why}` : ""})`, storeId: inv.storeId });
  return { payment: p };
}

export interface AutoResult {
  /** 入金の記録と自動でひも付けた */
  linked: number;
  /** その日の予定の案件に自動で入金を記録した */
  recorded: number;
  /** 請求書のまだない受注の入金として自動で予約した */
  held: number;
  /** 予約した決済・控えを、発行された請求書の入金として記録した */
  applied: number;
}
export const autoTotal = (r: AutoResult) => r.linked + r.recorded + r.held + r.applied;

/** 自動の処理の結果の文 (取込・照合し直す の知らせ) */
export function autoSummary(r: AutoResult): string {
  return [
    r.linked ? `入金の記録と自動でひも付け ${r.linked} 件` : "",
    r.recorded ? `その日の予定の案件に入金を自動で記録 ${r.recorded} 件` : "",
    r.held ? `請求書の発行の前の受注の入金として予約 ${r.held} 件` : "",
    r.applied ? `予約した決済を請求書の入金として記録 ${r.applied} 件` : "",
  ]
    .filter(Boolean)
    .join("・");
}

/**
 * 照合して、相手が 1 つに決まる取引を自動で処理する: ① 入金の記録とひも付け ② その日の予定の案件の請求書に入金を記録 (PayPay)
 * ③ 請求書のまだない受注の入金として予約 (PayPay) ④ 予約した決済・控えのうち請求書が発行されたものを記録。
 * ②③ は取引ごとに 1 回だけ (autoDone。人が入金を取り消した・予約を外した取引を自動で記録し直さない)
 */
export function applyAutoLinks(db: Database, userId: string, now: string): AutoResult {
  const r = cashlessMatch(db);
  const out: AutoResult = { linked: 0, recorded: 0, held: 0, applied: 0 };
  for (const l of r.autoLinks) if (!linkTxnPayment(db, userId, l.txnId, l.paymentId, l.slip ? "slip" : "auto", now)) out.linked += 1;
  for (const a of r.autoRecords) {
    const t = findTxn(db, a.txnId);
    if (!t || t.autoDone) continue;
    t.autoDone = now;
    touchTxn(db, t, SYSTEM, now);
    if (!recordTxnPayment(db, SYSTEM, a.txnId, a.invoiceId, now, { by: "auto_record", why: "その日に予定のある同じ金額の案件が 1 件だけ" }).error) out.recorded += 1;
  }
  for (const h of r.autoHolds) {
    const t = findTxn(db, h.txnId);
    if (!t || t.autoDone) continue;
    t.autoDone = now;
    touchTxn(db, t, SYSTEM, now);
    if (!holdTxn(db, SYSTEM, h.txnId, h.orderId, "auto", now)) out.held += 1;
  }
  out.applied = applyOrderHolds(db, now).recorded;
  return out;
}

/* ---------------- 受注の入金として予約 (請求書の発行の前) ---------------- */

/**
 * 取引を、請求書のまだない受注の入金として予約する (請求書を発行したときに applyOrderHolds が入金を記録する)。
 * 請求書がもうあれば断る (その請求書の入金として記録する)
 */
export function holdTxn(db: Database, userId: string, txnId: string, orderId: string, by: "auto" | "manual", now: string): string | undefined {
  const all = cashlessTxns(db);
  const t = all.find((x) => x.id === txnId);
  if (!t) return "取引が見つかりません。";
  if (t.kind !== "sale" || t.ignored) return "この取引は予約できません。";
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return "この取引はすでに入金の記録とひも付いています。";
  if (t.holdOrderId) return "この取引はもう受注の入金として予約しています。";
  const amount = effectiveAmounts(all).get(t.id) ?? t.amount;
  if (amount <= 0) return "全額を返金・取消した取引です。";
  const o = db.orders.find((x) => x.id === orderId);
  if (!o || o.deleted) return "受注が見つかりません。";
  if (!HOLDABLE_ORDER.has(o.status)) return `受注 ${o.number} は予約できる状態ではありません (契約の承認のあと・取消でない受注だけ)。`;
  if (liveInvoicesOfOrder(db.invoices, o).length) return `受注 ${o.number} には請求書があります。請求書の入金として記録してください。`;
  if (amount > o.total) return `決済の額 (${yen(amount)}) が受注の金額 (${yen(o.total)}) より多いため、予約できません。`;
  t.holdOrderId = o.id;
  t.hold = { orderId: o.id, by, userId, at: now };
  touchTxn(db, t, userId, now);
  for (const id of t.evidenceIds) linkEvidence(db, id, { type: "order", id: o.id, label: o.number }, userId, now);
  addAudit(db, { userId, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `${txnLabel({ ...t, amount })} の決済を受注の入金として${by === "auto" ? "自動で" : ""}予約 (請求書を発行したときに入金を記録${by === "auto" ? " · その日に予定のある同じ金額の受注が 1 件だけ" : ""})`, storeId: o.storeId });
  return undefined;
}

/** 予約を外す (自動ではもう予約・記録しない) */
export function releaseHold(db: Database, userId: string, txnId: string, now: string): { txn?: CashlessTxn; orderId?: string; error?: string } {
  const t = findTxn(db, txnId);
  if (!t) return { error: "取引が見つかりません。" };
  if (!t.holdOrderId) return { error: "この取引は予約していません。" };
  const orderId = t.holdOrderId;
  delete t.holdOrderId;
  delete t.hold;
  t.autoDone = now;
  touchTxn(db, t, userId, now);
  return { txn: t, orderId };
}

/**
 * 予約の入金を記録する請求書: 受注の有効な請求書に、同じ支払方法・同じ金額のまだ決済とひも付いていない入金の記録があればそれ (人が先に記録した。二重にしない)、
 * なければ残りが決済の額以上の未入金の請求書 (受注が指している請求書を先に)
 */
function holdTarget(db: Database, orderId: string, method: Payment["method"], amount: number, free: (p: Payment) => boolean): { invoice: Invoice; existing?: Payment } | undefined {
  const o = db.orders.find((x) => x.id === orderId);
  if (!o || o.deleted) return undefined;
  const invs = liveInvoicesOfOrder(db.invoices, o);
  for (const inv of invs) {
    const existing = db.payments.find((p) => p.invoiceId === inv.id && p.method === method && p.amount === amount && free(p));
    if (existing) return { invoice: inv, existing };
  }
  const open = invs.find((i) => OPEN_INVOICE.has(i.status) && i.total - i.paidAmount >= amount);
  return open ? { invoice: open } : undefined;
}

/**
 * 予約した決済 (PayPay・明細の取引) と請求書の発行の前に撮影したカードの控えを、発行された請求書の入金として記録する (mutate の中で呼ぶ)。
 * 請求書を作るところ (受注 1 件の請求書・締め日のまとめ請求・納品時の集金) と、照合 (applyAutoLinks) が呼ぶ。orderIds を渡せばその受注だけ。
 * 控えを先に記録し、決済の取引は同じ額の入金の記録があればひも付けるだけ (同じ決済を二重に記録しない)
 */
export function applyOrderHolds(db: Database, now: string, orderIds?: string[]): { recorded: number; linked: number } {
  const only = orderIds ? new Set(orderIds) : undefined;
  const out = { recorded: 0, linked: 0 };
  // 案件の前受金 (請求書の発行前に受け取った振込。src/lib/advance-holds.ts) を先に記録する (受け取った日のまま)
  const adv = applyAdvanceHolds(db, now, orderIds);
  out.recorded += adv.recorded;
  out.linked += adv.linked;
  // カードの控え
  const holds = cashlessSlipHolds(db).filter((h) => !h.paymentId && !h.cancelled && (!only || only.has(h.orderId)));
  if (holds.length) {
    const slipPays = new Set(cashlessSlips(db).map((x) => x.paymentId));
    for (const h of holds) {
      const target = holdTarget(db, h.orderId, "card", h.amount, (p) => !slipPays.has(p.id));
      if (!target) continue;
      const inv = target.invoice;
      const detail = [h.brand, h.cardLast4 ? `下4桁 ${h.cardLast4}` : "", h.approvalNo ? `承認番号 ${h.approvalNo}` : ""].filter(Boolean).join(" · ");
      let payment = target.existing;
      if (!payment) {
        const before = db.payments.length;
        const err = applyPayment(db, h.by, inv, { date: h.date, amount: h.amount, method: "card", memo: `カード (加盟店控え)${detail ? ` ${detail}` : ""}`.slice(0, 200) });
        if (err || db.payments.length === before) continue;
        payment = db.payments[db.payments.length - 1];
        out.recorded += 1;
      } else out.linked += 1;
      slipPays.add(payment.id);
      addSlip(db, { id: `cs_${payment.id}`, paymentId: payment.id, invoiceId: inv.id, storeId: inv.storeId, date: h.date, ...(h.time ? { time: h.time } : {}), amount: h.amount, ...(h.approvalNo ? { approvalNo: h.approvalNo } : {}), ...(h.cardLast4 ? { cardLast4: h.cardLast4 } : {}), ...(h.brand ? { brand: h.brand } : {}), ...(h.terminal ? { terminal: h.terminal } : {}), evidenceId: h.evidenceId, by: h.by, at: now }, h.by, now);
      h.paymentId = payment.id;
      h.invoiceId = inv.id;
      h.appliedAt = now;
      touchSlipHold(db, h, h.by, now);
      linkEvidence(db, h.evidenceId, { type: "invoice", id: inv.id, label: inv.number }, h.by, now);
      linkEvidence(db, h.evidenceId, { type: "payment", id: payment.id, label: inv.number }, h.by, now);
      addAudit(db, { userId: h.by, action: target.existing ? "update" : "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `請求書の発行の前に撮影したカードの控え (${yen(h.amount)} / ${h.date}${detail ? ` · ${detail}` : ""}) を${target.existing ? "記録済みのカードの入金とひも付け" : "入金として記録 (決済会社からの入金待ち)"}`, storeId: inv.storeId });
    }
  }
  // 予約した決済の取引
  const all = cashlessTxns(db);
  const held = all.filter((t) => t.holdOrderId && t.kind === "sale" && !t.ignored && !(t.paymentId && db.payments.some((p) => p.id === t.paymentId)) && (!only || only.has(t.holdOrderId)));
  if (!held.length) return out;
  const eff = effectiveAmounts(all);
  for (const t of held) {
    const amount = eff.get(t.id) ?? t.amount;
    if (amount <= 0) continue;
    const linked = new Set(cashlessTxns(db).filter((x) => x.paymentId && x.id !== t.id && x.kind === "sale" && !x.ignored).map((x) => x.paymentId!));
    const target = holdTarget(db, t.holdOrderId!, t.method, amount, (p) => !linked.has(p.id));
    if (!target) continue;
    const who = t.hold?.userId ?? SYSTEM;
    if (target.existing) {
      if (linkTxnPayment(db, who, t.id, target.existing.id, "hold", now)) continue;
      out.linked += 1;
      addAudit(db, { userId: who, action: "update", entity: "payment", entityId: target.invoice.id, entityLabel: target.invoice.number, summary: `予約した ${txnLabel({ ...t, amount })} の決済を、記録済みの入金とひも付け`, storeId: target.invoice.storeId });
    } else {
      if (recordTxnPayment(db, who, t.id, target.invoice.id, now, { by: "hold", why: "請求書の発行の前に予約した決済" }).error) continue;
      out.recorded += 1;
    }
    delete t.holdOrderId;
    if (t.hold) t.hold.appliedAt = now;
    touchTxn(db, t, who, now);
  }
  return out;
}

export interface SlipHoldInput {
  orderId: string;
  date: string;
  time?: string;
  amount: number;
  approvalNo?: string;
  cardLast4?: string;
  brand?: string;
  terminal?: string;
  merchant?: string;
  cancel?: boolean;
  evidence: { id: string; month: string; files: EvidenceFile[] };
}

/**
 * 請求書の発行の前に撮影したカードの加盟店控え: 控えの写真を証憑 (card_slip。受注とつなぐ) に保存し、予約 (CashlessSlipHold) を残す。
 * 請求書を発行したときに applyOrderHolds がカードの入金と控えの記録を作る。取消の控えは証憑だけ
 */
export function holdCardSlip(db: Database, userId: string, s: SlipHoldInput, now: string): { hold?: CashlessSlipHold; evidenceId?: string; error?: string } {
  const o = db.orders.find((x) => x.id === s.orderId);
  if (!o || o.deleted) return { error: "受注が見つかりません。" };
  if (!s.cancel && !HOLDABLE_ORDER.has(o.status)) return { error: `受注 ${o.number} は入金を記録できる状態ではありません。` };
  if (!s.cancel && s.amount > o.total) return { error: `控えの金額 (${yen(s.amount)}) が受注の金額 (${yen(o.total)}) より多くなっています。金額を確かめてください。` };
  const detail = [s.brand, s.cardLast4 ? `下4桁 ${s.cardLast4}` : "", s.approvalNo ? `承認番号 ${s.approvalNo}` : ""].filter(Boolean).join(" · ");
  const ev = addEvidence(
    db,
    {
      id: s.evidence.id,
      month: s.evidence.month,
      kind: "card_slip",
      title: `カードの加盟店控え${s.cancel ? " (取消)" : ""} ${o.number}${detail ? ` ${detail}` : ""}`.slice(0, 200),
      date: s.date,
      amount: s.cancel ? -s.amount : s.amount,
      ...(s.merchant || s.brand ? { counterparty: s.merchant || s.brand } : {}),
      source: "photo",
      receivedAt: now,
      storeId: o.storeId,
      files: s.evidence.files,
      refs: [{ type: "order", id: o.id, label: o.number }],
      note: s.cancel ? "取消・返品の控え (入金は記録していません)" : "請求書の発行の前に撮影 (請求書を発行したときに、カードの入金として記録します)",
    },
    userId,
    now,
  );
  if (s.cancel) {
    addAudit(db, { userId, action: "create", entity: "evidence", entityId: ev.doc.id, entityLabel: o.number, summary: `カードの取消の控えを保存 (${yen(s.amount)} / ${s.date}${detail ? ` · ${detail}` : ""})`, storeId: o.storeId });
    return { evidenceId: ev.doc.id };
  }
  const hold: CashlessSlipHold = { id: newId("csh"), orderId: o.id, storeId: o.storeId, date: s.date, ...(s.time ? { time: s.time } : {}), amount: s.amount, ...(s.approvalNo ? { approvalNo: s.approvalNo } : {}), ...(s.cardLast4 ? { cardLast4: s.cardLast4 } : {}), ...(s.brand ? { brand: s.brand } : {}), ...(s.terminal ? { terminal: s.terminal } : {}), ...(s.merchant ? { merchant: s.merchant } : {}), evidenceId: ev.doc.id, by: userId, at: now };
  addSlipHold(db, hold, userId, now);
  addAudit(db, { userId, action: "create", entity: "order", entityId: o.id, entityLabel: o.number, summary: `請求書の発行の前にカードの控えを撮影 (${yen(s.amount)} / ${s.date}${detail ? ` · ${detail}` : ""} · 請求書を発行したときにカードの入金として記録)`, storeId: o.storeId });
  // 撮影のあいだに請求書が発行されていれば、すぐに記録する
  applyOrderHolds(db, now, [o.id]);
  return { hold, evidenceId: ev.doc.id };
}

/** 撮影したカードの控え (請求書の発行の前) の予約を取り消す (控えの写真は証憑に残す) */
export function cancelSlipHold(db: Database, userId: string, holdId: string, reason: string, now: string): { hold?: CashlessSlipHold; error?: string } {
  const h = cashlessSlipHolds(db).find((x) => x.id === holdId);
  if (!h) return { error: "撮影した控えが見つかりません。" };
  if (h.paymentId) return { error: "この控えはもう入金として記録しました。取り消すときは、請求書の入金履歴から入金を取り消してください。" };
  if (h.cancelled) return { error: "この控えはもう取り消してあります。" };
  if (!reason.trim()) return { error: "取り消す理由を入れてください。" };
  h.cancelled = { by: userId, at: now, reason: reason.trim().slice(0, 200) };
  touchSlipHold(db, h, userId, now);
  const o = db.orders.find((x) => x.id === h.orderId);
  addAudit(db, { userId, action: "update", entity: "order", entityId: h.orderId, entityLabel: o?.number ?? h.orderId, summary: `撮影したカードの控え (${yen(h.amount)} / ${h.date}) の記録をやめました (理由: ${h.cancelled.reason})`, storeId: h.storeId });
  return { hold: h };
}

export function ignoreTxn(db: Database, userId: string, txnId: string, reason: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  if (!reason.trim()) return "対応不要にする理由を入れてください。";
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return "入金の記録とひも付いた取引です。先にひも付けを外してください。";
  if (t.holdOrderId) return "受注の入金として予約した取引です。先に予約を外してください。";
  t.ignored = { by: userId, at: now, reason: reason.trim().slice(0, 200) };
  touchTxn(db, t, userId, now);
  return undefined;
}

/** 12/1 より前の決済を「以前の売上」にする (同じ額の請求書・受注の候補があっても別の売上と人が決めたとき。理由が必要) */
export function markTxnLegacy(db: Database, userId: string, txnId: string, reason: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  if (t.date >= CASHLESS_START) return "以前の売上にできるのは 12 月 1 日より前の決済だけです。";
  if (t.kind !== "sale") return "返金・取消の取引は以前の売上にできません。";
  if (!reason.trim()) return "以前の売上にする理由を入れてください (例: 請求書は現金で入金済み・受注の契約より前の決済)。";
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return "入金の記録とひも付いた取引です。先にひも付けを外してください。";
  if (t.holdOrderId) return "受注の入金として予約した取引です。先に予約を外してください。";
  if (t.ignored) return "対応不要にした取引です。先に元に戻してください。";
  t.legacyBy = { by: userId, at: now, reason: reason.trim().slice(0, 200) };
  touchTxn(db, t, userId, now);
  return undefined;
}

/** 「以前の売上」にした取引を元に戻す (銀行の入金に消し込んだあとは、先に消込を取り消す) */
export function unmarkTxnLegacy(db: Database, userId: string, txnId: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  if (!t.legacyBy) return "以前の売上にした取引ではありません。";
  if (t.legacySettleId && settlementsOf(db.settings).some((b) => b.id === t.legacySettleId)) return "銀行への入金に消し込んだ取引です。先に入金 (振込) の消込を取り消してください。";
  delete t.legacyBy;
  touchTxn(db, t, userId, now);
  return undefined;
}

export function restoreTxn(db: Database, userId: string, txnId: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  delete t.ignored;
  touchTxn(db, t, userId, now);
  return undefined;
}

/**
 * 入金 (振込) を消し込む: 選んだ取引の入金の記録を、振込の日・実際の振込金額で settlePayments (対象額 − 振込金額 = 手数料として 1 回の振込の記録に残る。
 * 会計データは振込 1 回ごとに 普通預金・支払手数料 / 未収入金)
 */
export function settlePayout(db: Database, userId: string, payoutId: string, txnIds: string[], now: string): { count?: number; amount?: number; fee?: number; error?: string } {
  const payout = findPayout(db, payoutId);
  if (!payout) return { error: "入金 (振込) の記録が見つかりません。" };
  if (payoutSettled(db, payout)) return { error: "この入金はもう消し込んであります。" };
  const want = new Set(txnIds);
  const lines = payoutLines(db, payout).filter((l) => want.has(l.txn.id));
  if (!lines.length) return { error: "この入金にまとめる取引を選んでください (入金の記録とひも付いた、決済会社からの入金待ちの取引か、以前の売上の取引)。" };
  // 以前の売上 (このシステムを使い始める前の決済) は入金の記録がないため、消込の記録に内訳だけを残す
  const legacy = legacyOfLines(lines);
  const res = settlePayments(db, userId, lines.flatMap((l) => (l.payment ? [l.payment.id] : [])), payout.date, payout.deposit, `${PROVIDER_LABEL[payout.provider]}からの入金 ${payout.date}`, legacy);
  if (res.error) return { error: res.error };
  const batchId = res.batchId;
  payout.settleId = batchId;
  payout.settledAt = now;
  delete payout.needsCheck;
  touchPayout(db, payout, userId, now);
  for (const l of lines) {
    l.txn.payoutId = payout.id;
    if (l.legacy && batchId) l.txn.legacySettleId = batchId;
    touchTxn(db, l.txn, userId, now);
  }
  if (batchId) for (const id of payout.evidenceIds) linkEvidence(db, id, { type: "settlement", id: batchId, label: `${PROVIDER_LABEL[payout.provider]} ${payout.date}` }, userId, now);
  return { count: res.count, amount: res.amount + (legacy?.gross ?? 0), fee: res.fee };
}

/** 消込の取消し (入金待ちに戻す) */
export function cancelPayoutSettle(db: Database, userId: string, payoutId: string, reason: string, now: string): { count?: number; error?: string } {
  const payout = findPayout(db, payoutId);
  if (!payout) return { error: "入金 (振込) の記録が見つかりません。" };
  if (!reason.trim()) return { error: "取り消す理由を入れてください。" };
  let count = 0;
  // 銀行の明細と照合した消込は、銀行の明細の画面で照合を取り消す (ここで消すと、通帳の行が消えた消込を指したままになる)
  if (payout.settleId && payoutSettled(db, payout) && isLinked(linkedRefs(db.settings), "settlement", payout.settleId)) return { error: "銀行の明細と照合した入金です。先に「銀行の明細」の画面で、この入金の行の照合を取り消してください。" };
  if (payout.settleId && payoutSettled(db, payout)) {
    const r = unsettleBatch(db, userId, payout.settleId, reason.trim());
    if (r.error) return { error: r.error };
    count = r.count;
  }
  delete payout.settleId;
  delete payout.settledAt;
  touchPayout(db, payout, userId, now);
  for (const t of cashlessTxns(db)) {
    if (t.payoutId !== payout.id) continue;
    delete t.payoutId;
    delete t.legacySettleId;
    touchTxn(db, t, userId, now);
  }
  return { count };
}

/**
 * 銀行の明細の照合で決済会社からの入金を消し込んだとき (bank/apply.ts の settle)、同じ入金 (振込) の記録 (決済会社の明細・お知らせのメールから取り込んだ入金) があれば、
 * その記録も同じ消込にする (「入金 (振込) と手数料」のタブで消込済みとして出し、取引に振込の印を付ける。あとでもう一度消し込めないように)。
 * 対象: 消込に入れた取引 (以前の売上・入金の記録とひも付いた取引) の決済会社が 1 つで、その会社のまだ消し込んでいない入金のうち
 * 振込金額が通帳の入金額と同じで、入金日が通帳の日の前後 5 日以内のものが 1 件だけのとき。決まらなければ何もしない
 */
export function markPayoutSettledByBank(db: Database, userId: string, batchId: string, bank: { date: string; amount: number }, now: string): CashlessPayout | undefined {
  const batch = settlementsOf(db.settings).find((b) => b.id === batchId);
  if (!batch) return undefined;
  const legacyIds = new Set(batch.legacy?.txnIds ?? []);
  const payIds = new Set(batch.paymentIds);
  const txns = cashlessTxns(db).filter((t) => legacyIds.has(t.id) || (t.paymentId && payIds.has(t.paymentId)));
  const providers = new Set(txns.map((t) => t.provider));
  if (providers.size !== 1) return undefined;
  const provider = [...providers][0];
  const cands = cashlessPayouts(db).filter((p) => p.provider === provider && !payoutSettled(db, p) && p.deposit === bank.amount && Math.abs(dayDiff(p.date, bank.date)) <= 5);
  if (cands.length !== 1) return undefined;
  const payout = cands[0];
  payout.settleId = batch.id;
  payout.settledAt = now;
  delete payout.needsCheck;
  touchPayout(db, payout, userId, now);
  for (const t of txns) {
    t.payoutId = payout.id;
    touchTxn(db, t, userId, now);
  }
  for (const id of payout.evidenceIds) linkEvidence(db, id, { type: "settlement", id: batch.id, label: `${PROVIDER_LABEL[payout.provider]} ${payout.date}` }, userId, now);
  return payout;
}

/**
 * 銀行の明細の照合を取り消して消込 (batchId) を消したとき、その消込にした入金 (振込) の記録と取引の振込の印を外す (入金待ちに戻す)。
 * 以前の売上の取引の消込の印 (legacySettleId) も外す (消込の記録がなければ使われない印だが、PayPay・カードの画面の取消しと同じにそろえる)
 */
export function clearPayoutSettle(db: Database, userId: string, batchId: string, now: string): number {
  let n = 0;
  const payoutIds = new Set<string>();
  for (const p of cashlessPayouts(db)) {
    if (p.settleId !== batchId) continue;
    delete p.settleId;
    delete p.settledAt;
    touchPayout(db, p, userId, now);
    payoutIds.add(p.id);
    n += 1;
  }
  for (const t of cashlessTxns(db)) {
    const byPayout = !!t.payoutId && payoutIds.has(t.payoutId);
    const byBatch = t.legacySettleId === batchId;
    if (!byPayout && !byBatch) continue;
    if (byPayout) delete t.payoutId;
    if (byBatch) delete t.legacySettleId;
    touchTxn(db, t, userId, now);
  }
  return n;
}

export interface SlipInput {
  invoiceId: string;
  date: string;
  time?: string;
  amount: number;
  approvalNo?: string;
  cardLast4?: string;
  brand?: string;
  terminal?: string;
  merchant?: string;
  /** 取消・返品の控え (入金は記録せず、控えを証憑として残すだけ) */
  cancel?: boolean;
  /**
   * 記録済みのカードの入金 (控えの写真のないもの) に控えを付ける。入金は増やさない
   * (お客様のご連絡 2026-12-17 夜「■7」: 領収書から先にカードの入金を記録した案件で、控えを撮影できなかった)
   */
  attachPaymentId?: string;
  evidence: { id: string; month: string; files: EvidenceFile[] };
}

/**
 * カードの加盟店控えから入金を記録する: applyPayment (カード・決済会社からの入金待ち) → 控えの写真を証憑 (card_slip) に → 控えの記録 (承認番号・下 4 桁。
 * あとで取り込むカードの明細の取引と、承認番号・下 4 桁・金額・日付でひも付く)。取消の控えは証憑だけ
 */
export function recordCardSlip(db: Database, userId: string, s: SlipInput, now: string): { payment?: Payment; evidenceId?: string; error?: string } {
  const inv = db.invoices.find((i) => i.id === s.invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const detail = [s.brand, s.cardLast4 ? `下4桁 ${s.cardLast4}` : "", s.approvalNo ? `承認番号 ${s.approvalNo}` : ""].filter(Boolean).join(" · ");
  let payment: Payment | undefined;
  const attach = !s.cancel && s.attachPaymentId ? s.attachPaymentId : undefined;
  if (attach) {
    payment = db.payments.find((p) => p.id === attach && p.invoiceId === inv.id);
    if (!payment || payment.method !== "card") return { error: "控えを付けるカードの入金が見つかりません (取り消された可能性があります)。画面を開き直してください。" };
    if (cashlessSlips(db).some((x) => x.paymentId === payment!.id)) return { error: "このカードの入金には、もう控えが付いています。" };
    if (payment.amount !== s.amount) return { error: `控えの金額 (${yen(s.amount)}) が記録済みのカードの入金 (${yen(payment.amount)}) と違います。金額を確かめるか、「新しい入金として記録する」を選んでください。` };
  } else if (!s.cancel) {
    const before = db.payments.length;
    const err = applyPayment(db, userId, inv, { date: s.date, amount: s.amount, method: "card", memo: `カード (加盟店控え)${detail ? ` ${detail}` : ""}`.slice(0, 200) });
    if (err) return { error: `${inv.number}: ${err}` };
    payment = db.payments.length > before ? db.payments[db.payments.length - 1] : undefined;
    if (!payment) return { error: "入金を記録できませんでした。" };
  }
  const ev = addEvidence(
    db,
    {
      id: s.evidence.id,
      month: s.evidence.month,
      kind: "card_slip",
      title: `カードの加盟店控え${s.cancel ? " (取消)" : ""} ${inv.number}${detail ? ` ${detail}` : ""}`.slice(0, 200),
      date: s.date,
      amount: s.cancel ? -s.amount : s.amount,
      ...(s.merchant || s.brand ? { counterparty: s.merchant || s.brand } : {}),
      source: "photo",
      receivedAt: now,
      storeId: inv.storeId,
      files: s.evidence.files,
      refs: [{ type: "invoice", id: inv.id, label: inv.number }, ...(payment ? [{ type: "payment", id: payment.id, label: inv.number }] : [])],
      ...(s.cancel ? { note: "取消・返品の控え (入金は記録していません)" } : {}),
    },
    userId,
    now,
  );
  if (payment) {
    addSlip(db, { id: `cs_${payment.id}`, paymentId: payment.id, invoiceId: inv.id, storeId: inv.storeId, date: s.date, ...(s.time ? { time: s.time } : {}), amount: s.amount, ...(s.approvalNo ? { approvalNo: s.approvalNo } : {}), ...(s.cardLast4 ? { cardLast4: s.cardLast4 } : {}), ...(s.brand ? { brand: s.brand } : {}), ...(s.terminal ? { terminal: s.terminal } : {}), evidenceId: ev.doc.id, by: userId, at: now }, userId, now);
    if (attach) addAudit(db, { userId, action: "update", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `記録済みのカードの入金 (¥${s.amount.toLocaleString("ja-JP")} / ${payment.date}) に加盟店控えの写真を付けました (${s.date}${detail ? ` · ${detail}` : ""}。入金は増やしていません)`, storeId: inv.storeId });
    else addAudit(db, { userId, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `カードの加盟店控えから入金を記録 (¥${s.amount.toLocaleString("ja-JP")} / ${s.date}${detail ? ` · ${detail}` : ""} · 決済会社からの入金待ち)`, storeId: inv.storeId });
  } else addAudit(db, { userId, action: "create", entity: "evidence", entityId: ev.doc.id, entityLabel: inv.number, summary: `カードの取消の控えを保存 (¥${s.amount.toLocaleString("ja-JP")} / ${s.date}${detail ? ` · ${detail}` : ""})`, storeId: inv.storeId });
  applyAutoLinks(db, userId, now);
  return { payment, evidenceId: ev.doc.id };
}
