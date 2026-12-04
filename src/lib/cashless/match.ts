import type { Database, Invoice, Payment, ScheduleKind, StoreId } from "@/lib/db/types";
import { invoiceOrderIds, liveInvoicesOfOrder } from "@/lib/billing";
import { awaitsSettlement, uncollectedAmount } from "@/lib/payment-status";
import { paymentMethodsOf } from "@/lib/site-info";
import { settlementsOf } from "@/lib/settlements";
import { dayDiff } from "@/lib/statements/read";
import { cashlessImports, cashlessPayouts, cashlessSettings, cashlessSlips, cashlessTxns, effectiveAmounts, feeRateOf, txnStore, type CashlessMethod, type CashlessPayout, type CashlessProvider, type CashlessSettings, type CashlessSlip, type CashlessTxn } from "./model";

/**
 * PayPay・カードの取引と入金の記録の照合 (経理の第 2 段階)
 * ------------------------------------------------------------
 * 1. 取引 ↔ 入金の記録 (支払方法 カード / 電子決済): 金額が同じ・日付が ±2 日・店舗が同じ (店舗の対応を決めていない取引は同じ日) で、
 *    取引から見ても入金から見ても相手が 1 つだけなら自動でひも付ける。カードの控えから記録した入金は、カードの下 4 桁・承認番号が合う取引を先に
 * 2. 入金の記録のない取引: 請求の残りが同じ金額の未入金の請求書を候補にする。案件の支払予定方法がカード・PayPay・その日に納品・施工・現見の予定 (同じ店舗) で点を足す
 *    候補が 1 つ (か、ほかより明らかに上) なら「候補どおりにまとめて記録」の対象
 * 3. 合わない取引: 入金の記録のない取引・明細に決済のない入金の記録 (取り込んだ明細の期間の中)・返金の元が分からない・取り消した決済に入金が残っている など
 * 計算だけで、何も書き換えない (自動のひも付けは actions/cashless.ts が書く)
 */

type MatchDb = Pick<Database, "payments" | "invoices" | "orders" | "quotes" | "schedule" | "settings">;

export type TxnState = "linked" | "candidate" | "none" | "cancelled" | "refund" | "ignored";

export interface PaymentCandidate {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string;
  date: string;
  amount: number;
  slip?: boolean;
}

export interface InvoiceCandidate {
  invoiceId: string;
  number: string;
  customerId: string;
  storeId: StoreId;
  orderId?: string;
  remaining: number;
  score: number;
  reasons: string[];
}

export interface OrderCandidate {
  orderId: string;
  number: string;
  customerId: string;
  storeId: StoreId;
  total: number;
  event: boolean;
}

export interface TxnView {
  txn: CashlessTxn;
  /** 返金・取消を差し引いた額 */
  effective: number;
  storeId?: StoreId;
  state: TxnState;
  payment?: Payment;
  invoice?: Invoice;
  paymentCands: PaymentCandidate[];
  invoiceCands: InvoiceCandidate[];
  orderCands: OrderCandidate[];
  /** 「候補どおりにまとめて記録」で記録する請求書 */
  best?: InvoiceCandidate;
  /** 合わない理由 (なければ空) */
  issues: string[];
}

export interface UnmatchedPayment {
  payment: Payment;
  invoice: Invoice;
  provider: CashlessProvider;
  reason: string;
}

export interface MatchResult {
  views: TxnView[];
  unmatchedPayments: UnmatchedPayment[];
  /** 自動でひも付けてよい組 */
  autoLinks: { txnId: string; paymentId: string; slip?: boolean }[];
  /** 確かめた (明細・メールの取引とひも付いた) 入金の記録 */
  confirmed: Set<string>;
}

/** 案件の予定のうち、その日にお客様のところで支払いを受けそうな予定 (納品・施工・現見) */
export const PAY_EVENT_KINDS: ScheduleKind[] = ["delivery", "install", "onsite_quote", "reform", "pickup", "site"];

const OPEN_INVOICE = new Set(["issued", "partially_paid", "overdue"]);

/** 案件の支払予定方法がこの支払方法か (現場の情報の支払い方法 → 受注の入金の予定方法) */
export function plannedMethod(db: Pick<Database, "quotes">, o: { siteInfo?: Parameters<typeof paymentMethodsOf>[0]; quoteId?: string; plannedPayment?: string } | undefined, method: CashlessMethod): "same" | "other" | undefined {
  if (!o) return undefined;
  const quote = o.quoteId ? db.quotes.find((q) => q.id === o.quoteId) : undefined;
  const site = paymentMethodsOf(o.siteInfo).length ? paymentMethodsOf(o.siteInfo) : paymentMethodsOf(quote?.siteInfo);
  const card = site.some((m) => m === "カード") || o.plannedPayment === "card";
  const pay = site.some((m) => m.startsWith("PayPay")) || o.plannedPayment === "epay";
  if (method === "card" ? card : pay) return "same";
  if (card || pay) return "other";
  return undefined;
}

/** 有効なひも付け (入金の記録が残っている) */
function liveLink(t: CashlessTxn, payById: Map<string, Payment>): Payment | undefined {
  return t.paymentId ? payById.get(t.paymentId) : undefined;
}

/** 消し込んだ入金 (振込) が有効か (財務の画面の取消しで消込の記録が消えていれば無効) */
export function payoutSettled(db: Pick<Database, "settings">, p: Pick<CashlessPayout, "settleId">): boolean {
  return Boolean(p.settleId && settlementsOf(db.settings).some((b) => b.id === p.settleId));
}

/** ひも付け済みの入金 (入金の ID → 決済の ID) と、取消し・返金で 0 円になっていない = 決済を確認した入金 */
function linkedPayments(txns: CashlessTxn[], eff: Map<string, number>, payById: Map<string, Payment>) {
  const linkedPay = new Map<string, string>();
  for (const t of txns) {
    const p = liveLink(t, payById);
    if (p && t.kind === "sale" && !t.ignored) linkedPay.set(p.id, t.id);
  }
  const confirmed = new Set<string>();
  for (const [pid, tid] of linkedPay) if ((eff.get(tid) ?? 0) > 0) confirmed.add(pid);
  return { linkedPay, confirmed };
}

/** 決済会社の明細・お知らせで確かめた入金の ID (予定表など、照合の全体を作らずに印だけ出すところ) */
export function confirmedPayments(db: Pick<Database, "settings" | "payments">): Set<string> {
  const txns = cashlessTxns(db);
  return linkedPayments(txns, effectiveAmounts(txns), new Map(db.payments.map((p) => [p.id, p]))).confirmed;
}

export function cashlessMatch(db: MatchDb): MatchResult {
  const set = cashlessSettings(db);
  const txns = cashlessTxns(db);
  const eff = effectiveAmounts(txns);
  const payById = new Map(db.payments.map((p) => [p.id, p]));
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  const orderById = new Map(db.orders.map((o) => [o.id, o]));
  const slips = new Map<string, CashlessSlip>(cashlessSlips(db).map((s) => [s.paymentId, s]));

  // ひも付け済みの入金
  const { linkedPay, confirmed } = linkedPayments(txns, eff, payById);

  // 支払いを受けそうな予定 (日 → 受注 / お客様)
  const eventsByDay = new Map<string, { orderIds: Set<string>; customerIds: Set<string> }>();
  for (const e of db.schedule) {
    if (!PAY_EVENT_KINDS.includes(e.kind) || e.id.startsWith("hold:")) continue;
    const days = [e.date];
    if (e.endDate && e.endDate > e.date) days.push(e.endDate);
    for (const d of days) {
      const hit = eventsByDay.get(d) ?? { orderIds: new Set(), customerIds: new Set() };
      if (e.orderId) hit.orderIds.add(e.orderId);
      if (e.customerId) hit.customerIds.add(e.customerId);
      eventsByDay.set(d, hit);
    }
  }
  const hasEvent = (date: string, orderIds: string[], customerId: string) => {
    const hit = eventsByDay.get(date);
    return Boolean(hit && (orderIds.some((id) => hit.orderIds.has(id)) || hit.customerIds.has(customerId)));
  };

  const cardOk = (t: CashlessTxn, p: Payment) => {
    const s = slips.get(p.id);
    if (!s) return { ok: true, strong: false };
    if (s.cardLast4 && t.cardLast4 && s.cardLast4 !== t.cardLast4) return { ok: false, strong: false };
    if (s.approvalNo && t.approvalNo && s.approvalNo !== t.approvalNo) return { ok: false, strong: false };
    return { ok: true, strong: Boolean((s.cardLast4 && s.cardLast4 === t.cardLast4) || (s.approvalNo && s.approvalNo === t.approvalNo)) };
  };

  const cardPayments = db.payments.filter((p) => (p.method === "card" || p.method === "paypay") && invById.get(p.invoiceId) && invById.get(p.invoiceId)!.status !== "void");

  const views: TxnView[] = [];
  for (const t of txns) {
    const storeId = txnStore(set, t);
    const effective = t.kind === "sale" ? (eff.get(t.id) ?? t.amount) : t.amount;
    const v: TxnView = { txn: t, effective, storeId, state: "none", paymentCands: [], invoiceCands: [], orderCands: [], issues: [] };
    views.push(v);
    if (t.needsCheck) v.issues.push(t.needsCheck);
    if (t.ignored) {
      v.state = "ignored";
      continue;
    }
    if (t.kind !== "sale") {
      v.state = "refund";
      if (!t.refOf || !txns.some((x) => x.id === t.refOf)) v.issues.push("返金・取消の元の取引が見つかりません (元の取引が別の期間の明細にあれば、その明細も取り込んでください)");
      continue;
    }
    if (!storeId) v.issues.push(`店舗の対応が決まっていません (${t.storeName ?? t.storeKey})。設定のタブで店舗を選んでください`);
    const p = liveLink(t, payById);
    if (p) {
      v.payment = p;
      v.invoice = invById.get(p.invoiceId);
      if (effective <= 0) {
        v.state = "cancelled";
        v.issues.push("決済は取り消されていますが、入金の記録が残っています (請求書の入金履歴から入金を取り消してください)");
      } else {
        v.state = "linked";
        if (p.amount !== effective) v.issues.push(`入金の記録 (¥${p.amount.toLocaleString("ja-JP")}) と決済の額 (¥${effective.toLocaleString("ja-JP")}) が違います${effective < t.amount ? " (一部返金)" : ""}`);
      }
      continue;
    }
    if (t.paymentId) v.issues.push("ひも付けていた入金の記録が取り消されました");
    if (effective <= 0) {
      v.state = "cancelled";
      continue;
    }
    // 入金の記録の候補
    for (const q of cardPayments) {
      if (q.method !== t.method || linkedPay.has(q.id) || q.amount !== effective) continue;
      const inv = invById.get(q.invoiceId)!;
      const dd = Math.abs(dayDiff(t.date, q.date));
      if (dd > 2) continue;
      if (storeId ? inv.storeId !== storeId : dd !== 0) continue;
      const c = cardOk(t, q);
      if (!c.ok) continue;
      v.paymentCands.push({ paymentId: q.id, invoiceId: inv.id, invoiceNumber: inv.number, date: q.date, amount: q.amount, ...(c.strong ? { slip: true } : {}) });
    }
    // 未入金の請求書の候補
    for (const inv of db.invoices) {
      if (!OPEN_INVOICE.has(inv.status)) continue;
      const remaining = inv.total - inv.paidAmount;
      if (remaining !== effective) continue;
      if (storeId && inv.storeId !== storeId) continue;
      const lag = dayDiff(t.date, inv.issueDate);
      if (lag > 31 || lag < -180) continue;
      const orderIds = invoiceOrderIds(inv);
      const order = orderIds.length === 1 ? orderById.get(orderIds[0]) : undefined;
      const reasons: string[] = ["請求の残りが同じ金額"];
      let score = 10;
      const plan = plannedMethod(db, order, t.method);
      if (plan === "same") {
        score += 20;
        reasons.push(`支払予定方法が${t.method === "card" ? "カード" : "PayPay"}`);
      } else if (plan === "other") score -= 5;
      if (hasEvent(t.date, orderIds, inv.customerId)) {
        score += 30;
        reasons.push("その日に納品・施工・現見の予定");
      }
      if (Math.abs(lag) <= 3) {
        score += 5;
        reasons.push("請求書の発行日が近い");
      }
      if (!storeId) score -= 10;
      v.invoiceCands.push({ invoiceId: inv.id, number: inv.number, customerId: inv.customerId, storeId: inv.storeId, ...(order ? { orderId: order.id } : {}), remaining, score, reasons });
    }
    v.invoiceCands.sort((a, b) => b.score - a.score || a.number.localeCompare(b.number));
    // 請求書のまだない受注 (売上確定・請求書の発行が先)
    if (!v.invoiceCands.length && !v.paymentCands.length) {
      for (const o of db.orders) {
        if (o.deleted || o.total !== effective || !["confirmed", "scheduled", "in_progress", "completed"].includes(o.status)) continue;
        if (storeId && o.storeId !== storeId) continue;
        if (liveInvoicesOfOrder(db.invoices, o).length) continue;
        const ev = hasEvent(t.date, [o.id], o.customerId);
        if (!ev && !storeId) continue;
        v.orderCands.push({ orderId: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId, total: o.total, event: ev });
      }
      v.orderCands.sort((a, b) => Number(b.event) - Number(a.event));
      v.orderCands = v.orderCands.slice(0, 5);
    }
    v.state = v.paymentCands.length || v.invoiceCands.length || v.orderCands.length ? "candidate" : "none";
    const [a, b] = v.invoiceCands;
    if (!v.paymentCands.length && a && storeId && (!b || a.score - b.score >= 25) && a.score >= 10) v.best = a;
  }

  // 同じ請求書が 2 件以上の取引の候補になったときは、まとめて記録しない (どれか分からない)
  const bestCount = new Map<string, number>();
  for (const v of views) if (v.best) bestCount.set(v.best.invoiceId, (bestCount.get(v.best.invoiceId) ?? 0) + 1);
  for (const v of views) if (v.best && (bestCount.get(v.best.invoiceId) ?? 0) > 1) v.best = undefined;

  // 自動のひも付け: 取引から見ても入金から見ても相手が 1 つ (カードの控えの下 4 桁・承認番号が合う入金があればそれ)
  const back = new Map<string, string[]>();
  for (const v of views) for (const c of v.paymentCands) back.set(c.paymentId, [...(back.get(c.paymentId) ?? []), v.txn.id]);
  const autoLinks: MatchResult["autoLinks"] = [];
  for (const v of views) {
    if (v.state !== "candidate" || !v.paymentCands.length) continue;
    // メールだけで受け取った要確認の取引 (転送されたメール・読めなかった項目) は人が選ぶ
    if (v.txn.needsCheck && !v.txn.sources.includes("statement")) continue;
    const strong = v.paymentCands.filter((c) => c.slip);
    const pick = strong.length === 1 ? strong[0] : v.paymentCands.length === 1 ? v.paymentCands[0] : undefined;
    if (!pick) continue;
    const others = (back.get(pick.paymentId) ?? []).filter((id) => id !== v.txn.id);
    // ほかの取引も同じ入金の候補: カードの控えで強く合うのがこの取引だけならこれ
    if (others.length && !(pick.slip && !others.some((id) => views.find((x) => x.txn.id === id)?.paymentCands.some((c) => c.paymentId === pick.paymentId && c.slip)))) continue;
    autoLinks.push({ txnId: v.txn.id, paymentId: pick.paymentId, ...(pick.slip ? { slip: true } : {}) });
  }

  // 理由 (合わない取引)
  for (const v of views) {
    if (v.state === "none") v.issues.push("入金の記録も、同じ金額の未入金の請求書も見つかりません");
    else if (v.state === "candidate" && !autoLinks.some((l) => l.txnId === v.txn.id)) {
      if (v.paymentCands.length > 1) v.issues.push(`同じ金額の入金の記録が ${v.paymentCands.length} 件あります。どれか選んでください`);
      else if (!v.paymentCands.length && !v.best) v.issues.push(v.invoiceCands.length ? `入金の記録がありません (候補の請求書 ${v.invoiceCands.length} 件。選んで記録してください)` : "請求書がまだありません (売上確定・請求書の発行のあとに記録してください)");
    }
  }

  // 明細に決済のない入金の記録 (取り込んだ明細の期間の中のカード・PayPay の入金)
  const periods: { provider: CashlessProvider; from: string; to: string }[] = [];
  for (const imp of cashlessImports(db)) for (const f of imp.files) if (f.provider && f.period && (f.kind === "paypay_txn" || f.kind === "card_txn")) periods.push({ provider: f.provider, from: f.period.from, to: f.period.to });
  const providerOfMethod = (m: CashlessMethod): CashlessProvider => (m === "card" ? "card" : "paypay");
  const unmatchedPayments: UnmatchedPayment[] = [];
  const candOf = new Map<string, number>();
  for (const v of views) for (const c of v.paymentCands) candOf.set(c.paymentId, (candOf.get(c.paymentId) ?? 0) + 1);
  const auto = new Set(autoLinks.map((l) => l.paymentId));
  for (const p of cardPayments) {
    if (linkedPay.has(p.id) || auto.has(p.id) || p.settledOn) continue;
    const provider = providerOfMethod(p.method as CashlessMethod);
    if (!periods.some((x) => x.provider === provider && p.date >= x.from && p.date <= x.to)) continue;
    const inv = invById.get(p.invoiceId)!;
    const n = candOf.get(p.id) ?? 0;
    unmatchedPayments.push({ payment: p, invoice: inv, provider, reason: n > 1 ? `候補の取引が ${n} 件あります。取引の照合のタブで選んでください` : n === 1 ? "候補の取引はありますが、ほかの入金の記録とも合うため自動でひも付けていません" : `取り込んだ${provider === "paypay" ? " PayPay の" : "カードの"}明細の期間の中ですが、同じ金額の決済が見つかりません (支払方法・金額・日付の誤りか、別の決済会社の決済)` });
  }
  unmatchedPayments.sort((a, b) => a.payment.date.localeCompare(b.payment.date));
  views.sort((a, b) => b.txn.date.localeCompare(a.txn.date) || (b.txn.time ?? "").localeCompare(a.txn.time ?? ""));
  return { views, unmatchedPayments, autoLinks, confirmed };
}

/* ---------------- 入金 (振込) と手数料 ---------------- */

export interface PayoutLine {
  txn: CashlessTxn;
  payment: Payment;
  invoice: Invoice;
  amount: number;
  /** 初期値で選ぶ */
  picked: boolean;
}

/** 入金 (振込) にまとめる取引の候補: その会社の、入金の記録とひも付いていて、まだ銀行への入金を消し込んでいない取引 */
export function payoutLines(db: MatchDb, payout: CashlessPayout): PayoutLine[] {
  const txns = cashlessTxns(db);
  const eff = effectiveAmounts(txns);
  const payById = new Map(db.payments.map((p) => [p.id, p]));
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  const settled = new Set(cashlessPayouts(db).filter((p) => p.id !== payout.id && payoutSettled(db, p)).map((p) => p.id));
  const out: PayoutLine[] = [];
  for (const t of txns) {
    if (t.provider !== payout.provider || t.kind !== "sale" || t.ignored || (eff.get(t.id) ?? 0) <= 0) continue;
    if (t.payoutId && settled.has(t.payoutId)) continue;
    const p = t.paymentId ? payById.get(t.paymentId) : undefined;
    if (!p || !awaitsSettlement(p)) continue;
    const inv = invById.get(p.invoiceId);
    if (!inv) continue;
    const inPeriod = payout.periodFrom || payout.periodTo ? (!payout.periodFrom || t.date >= payout.periodFrom) && (!payout.periodTo || t.date <= payout.periodTo) : t.date < payout.date;
    const picked = t.payoutDate ? t.payoutDate === payout.date : inPeriod;
    out.push({ txn: t, payment: p, invoice: inv, amount: uncollectedAmount(p), picked });
  }
  return out.sort((a, b) => a.txn.date.localeCompare(b.txn.date) || (a.txn.time ?? "").localeCompare(b.txn.time ?? ""));
}

export interface PayoutSummary {
  gross: number;
  /** 手数料率から計算した手数料 (率がなければ undefined) */
  expectedFee?: number;
  /** 実際の差額 (対象の合計 − 振込金額) */
  actualFee: number;
  /** 実際の差額 − 計算した手数料 */
  diff?: number;
  /** 明細の売上金額と、選んだ取引の合計の差 */
  grossDiff?: number;
  rate?: number;
}

export function payoutSummary(set: CashlessSettings, payout: Pick<CashlessPayout, "provider" | "deposit" | "gross">, gross: number): PayoutSummary {
  const rate = feeRateOf(set, payout.provider);
  const expectedFee = rate !== undefined ? Math.round((gross * rate) / 100) : undefined;
  const actualFee = gross - payout.deposit;
  return { gross, rate, expectedFee, actualFee, ...(expectedFee !== undefined ? { diff: actualFee - expectedFee } : {}), ...(payout.gross !== undefined ? { grossDiff: payout.gross - gross } : {}) };
}

/* ---------------- 案件の決済の確認 (予定表) ---------------- */

export type CaseCashless = { state: "confirmed" | "unconfirmed"; label: string; methods: CashlessMethod[]; detail: string };

/**
 * 受注のカード・PayPay の入金の確認の状況 (予定表の小さな画面・チップ)。明細・メールの取引とひも付いた入金か、銀行への入金を消し込んだ入金は「確認」。
 * カード・PayPay の入金がなければ undefined
 */
export function caseCashlessIndex(db: MatchDb, confirmed?: Set<string>) {
  const conf = confirmed ?? confirmedPayments(db);
  const byInvoice = new Map<string, Payment[]>();
  for (const p of db.payments) if (p.method === "card" || p.method === "paypay") byInvoice.set(p.invoiceId, [...(byInvoice.get(p.invoiceId) ?? []), p]);
  const byOrder = new Map<string, Payment[]>();
  for (const inv of db.invoices) {
    if (inv.status === "void") continue;
    const pays = byInvoice.get(inv.id);
    if (!pays?.length) continue;
    for (const oid of invoiceOrderIds(inv)) byOrder.set(oid, [...(byOrder.get(oid) ?? []), ...pays]);
  }
  return (orderId: string | undefined): CaseCashless | undefined => {
    const pays = orderId ? byOrder.get(orderId) : undefined;
    if (!pays?.length) return undefined;
    const methods = [...new Set(pays.map((p) => p.method as CashlessMethod))];
    const what = methods.map((m) => (m === "card" ? "カード" : "PayPay")).join("・");
    const ok = pays.filter((p) => conf.has(p.id) || p.settledOn);
    if (ok.length === pays.length) return { state: "confirmed", label: "決済を確認しました", methods, detail: `${what}の決済を明細・お知らせで確認しました` };
    return { state: "unconfirmed", label: `${what}決済 (未確認)`, methods, detail: `${what}の入金の記録はありますが、決済会社の明細・お知らせではまだ確認していません` };
  };
}

export type { CashlessTxn };
