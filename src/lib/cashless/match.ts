import type { Database, Invoice, Payment, ScheduleKind, StoreId } from "@/lib/db/types";
import { invoiceOrderIds, liveInvoicesOfOrder } from "@/lib/billing";
import { awaitsSettlement, uncollectedAmount } from "@/lib/payment-status";
import { paymentMethodsOf } from "@/lib/site-info";
import { settlementsOf, type SettlementLegacy } from "@/lib/settlements";
import { dayDiff } from "@/lib/statements/read";
import { CASHLESS_START, cashlessImports, cashlessPayouts, cashlessSettings, cashlessSlipHolds, cashlessSlips, cashlessTxns, effectiveAmounts, expectedFeeOf, feeRateOf, feeTaxOf, isUnsureTxn, type CashlessMethod, type CashlessPayout, type CashlessProvider, type CashlessSettings, type CashlessSlip, type CashlessTxn, txnStore } from "./model";

/**
 * PayPay・カードの取引と入金の記録の照合 (経理の第 2 段階)
 * ------------------------------------------------------------
 * 1. 取引 ↔ 入金の記録 (支払方法 カード / 電子決済): 金額が同じ・日付が ±2 日・店舗が同じ (店舗の対応を決めていない取引は同じ日) で、
 *    取引から見ても入金から見ても相手が 1 つだけなら自動でひも付ける。カードの控えから記録した入金は、カードの下 4 桁・承認番号が合う取引を先に
 * 2. 入金の記録のない取引: 請求の残りが同じ金額の未入金の請求書を候補にする。案件の支払予定方法がカード・PayPay・その日に納品・施工・現見の予定 (同じ店舗) で点を足す
 *    候補が 1 つ (か、ほかより明らかに上) なら「候補どおりにまとめて記録」の対象
 * 3. 合わない取引: 入金の記録のない取引・明細に決済のない入金の記録 (取り込んだ明細の期間の中)・返金の元が分からない・取り消した決済に入金が残っている など
 * 4. 自動の記録 (PayPay。お客様へのご提案「その日の予定のうち、金額が同じ案件が 1 件に決まれば自動でひも付けて入金を記録」): 入金の記録がなく、
 *    その日に納品・施工・現見の予定がある案件で請求の残りが同じ金額の請求書が 1 件だけ (ほかに同じ日・同じ金額の案件がない・支払予定方法がほかの方法でない)
 * 5. 自動の予約 (PayPay): 請求書のまだない受注で同じ条件のものが 1 件だけ → 受注の入金として予約し、請求書を発行したときに記録する (ops.ts の applyOrderHolds)
 *    自動の記録・予約は 1 つの取引に 1 回だけ (autoDone)。転送されたメール・日時の読めないメール (isUnsureTxn) はしない
 * 6. 以前の売上 (legacy): このシステムを使い始める前 (CASHLESS_START より前) の取引で、入金の記録も候補もないもの。以前のシステム (コンパス) で
 *    計上した売上なので問題にしない。移行した受注 (source = import) のうち 売上計上日・金額 (と店舗) が同じものを参考に出す。
 *    銀行への入金 (振込) の消込に入れられる (payoutLines・legacyTxns → settlePayments の legacy = 売掛金 (以前の分) を減らす)
 * 計算だけで、何も書き換えない (自動のひも付けは ops.ts の applyAutoLinks が書く)
 */

type MatchDb = Pick<Database, "payments" | "invoices" | "orders" | "quotes" | "schedule" | "settings">;

export type TxnState = "linked" | "held" | "candidate" | "none" | "legacy" | "cancelled" | "refund" | "ignored";

export interface PaymentCandidate {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string;
  date: string;
  amount: number;
  slip?: boolean;
  /** ほかの店舗の請求書の入金 (同じ日だけ。端末をほかの店舗で使った決済。自動ではひも付けない) */
  otherStore?: boolean;
  /**
   * 決済の 3〜7 日後の日付で記録した入金 (同じ店舗。決済の日ではなく、入金を登録した日を入れていた。2026-12-07: 12/1 の決済を 12/5 に記録)。
   * 12/1 からの決済だけ。人が確かめてひも付ける (自動ではひも付けない)
   */
  late?: number;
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
  /** 決済の日に、この案件の納品・施工・現見の予定がある */
  event: boolean;
  /** 案件の支払予定方法 (same = この支払方法 / other = ほかのカード・PayPay) */
  plan?: "same" | "other";
}

export interface OrderCandidate {
  orderId: string;
  number: string;
  customerId: string;
  storeId: StoreId;
  total: number;
  event: boolean;
  plan?: "same" | "other";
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
  /** 入金として予約した受注 (請求書の発行のときに記録する) */
  holdOrder?: { id: string; number: string; customerId: string; storeId: StoreId };
  /** 以前の売上: 売上計上日・金額が同じ移行した受注 (同じ店舗を先に。参考) */
  legacyOrders?: { id: string; number: string; customerId: string; storeId: StoreId }[];
  /** 以前の売上を入れた銀行への入金の消込 */
  legacySettle?: { id: string; date: string };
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
  /** 自動で入金を記録してよい組 (PayPay・その日の予定の案件が 1 件だけ) */
  autoRecords: { txnId: string; invoiceId: string }[];
  /** 自動で受注の入金として予約してよい組 (請求書のまだない受注が 1 件だけ) */
  autoHolds: { txnId: string; orderId: string }[];
  /** 確かめた (明細・メールの取引とひも付いた) 入金の記録 */
  confirmed: Set<string>;
}

/** 案件の予定のうち、その日にお客様のところで支払いを受けそうな予定 (納品・施工・現見) */
export const PAY_EVENT_KINDS: ScheduleKind[] = ["delivery", "install", "onsite_quote", "reform", "pickup", "site"];

const OPEN_INVOICE = new Set(["issued", "partially_paid", "overdue"]);
/** 決済の何日後の日付の入金の記録まで、人が確かめてひも付ける候補にするか (入金を登録した日を入れていた記録) */
const LATE_RECORD_DAYS = 7;
/** 予約できる受注 (契約の承認のあと・取消でない) */
export const HOLDABLE_ORDER = new Set(["confirmed", "scheduled", "in_progress", "completed", "invoiced"]);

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

type LegacyOrder = { id: string; number: string; customerId: string; storeId: StoreId };

/** 移行した受注 (以前のシステムの売上) の索引: 売上計上日 (なければ契約日)|金額 */
function legacyOrderIndex(orders: MatchDb["orders"]): Map<string, LegacyOrder[]> {
  const out = new Map<string, LegacyOrder[]>();
  for (const o of orders) {
    if (o.source !== "import" || o.deleted) continue;
    const date = o.salesDate ?? o.contractDate;
    if (!date || date >= CASHLESS_START) continue;
    const k = `${date}|${o.total}`;
    const list = out.get(k) ?? [];
    list.push({ id: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId });
    out.set(k, list);
  }
  return out;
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
  const eventOrdersOf = new Map<string, OrderCandidate[]>();
  let legacyIndex: Map<string, LegacyOrder[]> | undefined;
  const batchById = new Map(settlementsOf(db.settings).map((b) => [b.id, b]));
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
    // 受注の入金として予約した取引 (請求書を発行したときに入金を記録する)
    if (t.holdOrderId) {
      const o = orderById.get(t.holdOrderId);
      v.state = "held";
      if (o) v.holdOrder = { id: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId };
      if (effective <= 0) v.issues.push("全額を返金・取消した決済です。予約を外してください");
      else if (!o || o.deleted || !HOLDABLE_ORDER.has(o.status)) v.issues.push(`予約した受注${o ? ` ${o.number}` : ""}が取り消されています。予約を外してください`);
      else {
        const live = liveInvoicesOfOrder(db.invoices, o);
        const same = live.find((i) => cardPayments.some((q) => q.invoiceId === i.id && q.method === t.method && q.amount === effective && !linkedPay.has(q.id)));
        const open = live.find((i) => OPEN_INVOICE.has(i.status) && i.total - i.paidAmount >= effective);
        if (same) v.issues.push(`請求書 ${same.number} に同じ額の入金の記録があります。「照合し直す」でひも付けます`);
        else if (open) v.issues.push(`請求書 ${open.number} が発行されています。「照合し直す」で入金として記録します`);
        else if (live.length) v.issues.push(`受注の請求書 ${live[0].number} の残りが決済の額より少ないため、記録していません。予約を外して、記録する請求書を選び直してください`);
      }
      continue;
    }
    if (effective <= 0) {
      v.state = "cancelled";
      continue;
    }
    // 12/1 より前の決済で、人が以前の売上と決めた取引・以前の売上として銀行の入金に消し込んだ取引は、あとから同じ額の請求書・受注ができても候補にしない
    // (候補から入金を記録すると、消し込んだ売上と二重になる)
    if (t.date < CASHLESS_START && (t.legacyBy || (t.legacySettleId && batchById.has(t.legacySettleId)))) {
      v.state = "legacy";
      const orders = (legacyIndex ??= legacyOrderIndex(db.orders)).get(`${t.date}|${effective}`) ?? [];
      v.legacyOrders = [...orders].sort((x, y) => Number(y.storeId === storeId) - Number(x.storeId === storeId)).slice(0, 3);
      const b = t.legacySettleId ? batchById.get(t.legacySettleId) : undefined;
      if (b) v.legacySettle = { id: b.id, date: b.date };
      continue;
    }
    // 入金の記録の候補
    for (const q of cardPayments) {
      if (q.method !== t.method || linkedPay.has(q.id) || q.amount !== effective) continue;
      const inv = invById.get(q.invoiceId)!;
      const dd = Math.abs(dayDiff(t.date, q.date));
      // 決済の 3〜7 日後の日付の入金の記録 (同じ店舗・12/1 からの決済) は、人が確かめてひも付ける候補
      const lateDays = dayDiff(t.date, q.date);
      const late = dd > 2 && lateDays <= LATE_RECORD_DAYS && lateDays > 0 && t.date >= CASHLESS_START && Boolean(storeId) && inv.storeId === storeId;
      if (dd > 2 && !late) continue;
      // 店舗の対応が決まっていれば同じ店舗 (2 日以内)。ほかの店舗の請求書は同じ日だけ (店舗の端末をほかの店舗のお客様に使った決済)
      const other = Boolean(storeId && inv.storeId !== storeId);
      if (storeId ? other && dd !== 0 : dd !== 0 && !late) continue;
      const c = cardOk(t, q);
      if (!c.ok) continue;
      v.paymentCands.push({ paymentId: q.id, invoiceId: inv.id, invoiceNumber: inv.number, date: q.date, amount: q.amount, ...(c.strong ? { slip: true } : {}), ...(other ? { otherStore: true } : {}), ...(late ? { late: lateDays } : {}) });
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
      const event = hasEvent(t.date, orderIds, inv.customerId);
      if (event) {
        score += 30;
        reasons.push("その日に納品・施工・現見の予定");
      }
      if (Math.abs(lag) <= 3) {
        score += 5;
        reasons.push("請求書の発行日が近い");
      }
      if (!storeId) score -= 10;
      v.invoiceCands.push({ invoiceId: inv.id, number: inv.number, customerId: inv.customerId, storeId: inv.storeId, ...(order ? { orderId: order.id } : {}), remaining, score, reasons, event, ...(plan ? { plan } : {}) });
    }
    v.invoiceCands.sort((a, b) => b.score - a.score || a.number.localeCompare(b.number));
    // 請求書のまだない受注で、その日に予定のあるもの (自動の記録・予約が 1 件に決まるかを確かめる)
    const evOrders: OrderCandidate[] = [];
    for (const o of db.orders) {
      if (o.deleted || o.total !== effective || !HOLDABLE_ORDER.has(o.status)) continue;
      if (storeId && o.storeId !== storeId) continue;
      if (liveInvoicesOfOrder(db.invoices, o).length || !hasEvent(t.date, [o.id], o.customerId)) continue;
      const plan = plannedMethod(db, o, t.method);
      evOrders.push({ orderId: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId, total: o.total, event: true, ...(plan ? { plan } : {}) });
    }
    eventOrdersOf.set(t.id, evOrders);
    // 請求書のまだない受注 (売上確定・請求書の発行が先)
    if (!v.invoiceCands.length && !v.paymentCands.length) {
      for (const o of db.orders) {
        if (o.deleted || o.total !== effective || !["confirmed", "scheduled", "in_progress", "completed"].includes(o.status)) continue;
        if (storeId && o.storeId !== storeId) continue;
        if (liveInvoicesOfOrder(db.invoices, o).length) continue;
        const ev = hasEvent(t.date, [o.id], o.customerId);
        if (!ev && !storeId) continue;
        const plan = plannedMethod(db, o, t.method);
        v.orderCands.push({ orderId: o.id, number: o.number, customerId: o.customerId, storeId: o.storeId, total: o.total, event: ev, ...(plan ? { plan } : {}) });
      }
      v.orderCands.sort((a, b) => Number(b.event) - Number(a.event));
      v.orderCands = v.orderCands.slice(0, 5);
    }
    v.state = v.paymentCands.length || v.invoiceCands.length || v.orderCands.length ? "candidate" : "none";
    // 以前の売上 (このシステムを使い始める前の決済で、入金の記録も候補もない)
    if (v.state === "none" && t.date < CASHLESS_START) {
      v.state = "legacy";
      const orders = (legacyIndex ??= legacyOrderIndex(db.orders)).get(`${t.date}|${effective}`) ?? [];
      v.legacyOrders = [...orders].sort((x, y) => Number(y.storeId === storeId) - Number(x.storeId === storeId)).slice(0, 3);
      const b = t.legacySettleId ? batchById.get(t.legacySettleId) : undefined;
      if (b) v.legacySettle = { id: b.id, date: b.date };
    }
    const [a, b] = v.invoiceCands;
    if (!v.paymentCands.length && a && storeId && (!b || a.score - b.score >= 25) && a.score >= 10) v.best = a;
  }

  // 同じ請求書が 2 件以上の取引の候補になったときは、まとめて記録しない (どれか分からない)
  const bestCount = new Map<string, number>();
  for (const v of views) if (v.best) bestCount.set(v.best.invoiceId, (bestCount.get(v.best.invoiceId) ?? 0) + 1);
  for (const v of views) if (v.best && (bestCount.get(v.best.invoiceId) ?? 0) > 1) v.best = undefined;

  // 自動のひも付け: 取引から見ても入金から見ても相手が 1 つ (カードの控えの下 4 桁・承認番号が合う入金があればそれ)
  const back = new Map<string, string[]>();
  // 決済の数日後の日付の入金の記録 (late) は人が選ぶ: 自動のひも付けでは数えない
  const nearCands = (v: TxnView) => v.paymentCands.filter((c) => !c.late);
  for (const v of views) for (const c of nearCands(v)) back.set(c.paymentId, [...(back.get(c.paymentId) ?? []), v.txn.id]);
  const autoLinks: MatchResult["autoLinks"] = [];
  for (const v of views) {
    const near = nearCands(v);
    if (v.state !== "candidate" || !near.length) continue;
    // メールだけで受け取った要確認の取引 (転送されたメール・読めなかった項目) は人が選ぶ
    if (v.txn.needsCheck && !v.txn.sources.includes("statement")) continue;
    // ほかの店舗の請求書の入金は人が選ぶ (同じ店舗の候補があれば、そちらだけで決める)
    const own = near.filter((c) => !c.otherStore);
    if (!own.length) continue;
    const strong = own.filter((c) => c.slip);
    const pick = strong.length === 1 ? strong[0] : own.length === 1 && near.length === 1 ? own[0] : undefined;
    if (!pick) continue;
    const others = (back.get(pick.paymentId) ?? []).filter((id) => id !== v.txn.id);
    // ほかの取引も同じ入金の候補: カードの控えで強く合うのがこの取引だけならこれ
    if (others.length && !(pick.slip && !others.some((id) => views.find((x) => x.txn.id === id) && nearCands(views.find((x) => x.txn.id === id)!).some((c) => c.paymentId === pick.paymentId && c.slip)))) continue;
    autoLinks.push({ txnId: v.txn.id, paymentId: pick.paymentId, ...(pick.slip ? { slip: true } : {}) });
  }

  // 自動の記録・予約 (PayPay): その日に予定のある同じ金額の案件が 1 件だけ (請求書があれば入金を記録・なければ受注の入金として予約)
  const autoRecords: MatchResult["autoRecords"] = [];
  const autoHolds: MatchResult["autoHolds"] = [];
  const invUse = new Map<string, number>();
  const orderUse = new Map<string, number>();
  for (const v of views) {
    for (const c of v.invoiceCands) if (c.event) invUse.set(c.invoiceId, (invUse.get(c.invoiceId) ?? 0) + 1);
    for (const o of eventOrdersOf.get(v.txn.id) ?? []) orderUse.set(o.orderId, (orderUse.get(o.orderId) ?? 0) + 1);
  }
  const heldOrders = new Set(txns.filter((t) => t.holdOrderId && !liveLink(t, payById)).map((t) => t.holdOrderId!));
  const linkedAuto = new Set(autoLinks.map((l) => l.txnId));
  for (const v of views) {
    const t = v.txn;
    if (t.provider !== "paypay" || t.kind !== "sale" || (v.state !== "candidate" && v.state !== "none") || linkedAuto.has(t.id)) continue;
    // 店舗の対応が決まった決済だけ (決まっていない端末の決済を、ほかの店舗の案件に自動で記録しない)
    // このシステムを使い始める前 (CASHLESS_START より前) の決済は入金を自動で作らない (以前のシステムで計上した売上。ひも付けは人が選ぶ)
    if (!v.storeId || t.ignored || t.autoDone || t.paymentId || t.holdOrderId || isUnsureTxn(t) || v.effective <= 0 || v.paymentCands.length || t.date < CASHLESS_START) continue;
    const ev = v.invoiceCands.filter((c) => c.event);
    const evOrders = eventOrdersOf.get(t.id) ?? [];
    if (ev.length === 1 && !evOrders.length && ev[0].plan !== "other" && invUse.get(ev[0].invoiceId) === 1) autoRecords.push({ txnId: t.id, invoiceId: ev[0].invoiceId });
    else if (!v.invoiceCands.length && evOrders.length === 1 && evOrders[0].plan !== "other" && orderUse.get(evOrders[0].orderId) === 1 && !heldOrders.has(evOrders[0].orderId)) autoHolds.push({ txnId: t.id, orderId: evOrders[0].orderId });
  }

  // 理由 (合わない取引)
  for (const v of views) {
    if (v.state === "none") v.issues.push("入金の記録も、同じ金額の未入金の請求書も見つかりません");
    else if (v.state === "candidate" && !autoLinks.some((l) => l.txnId === v.txn.id)) {
      if (v.paymentCands.length && v.paymentCands.every((c) => c.otherStore)) v.issues.push(`ほかの店舗の請求書に同じ日・同じ金額の入金の記録があります (${v.paymentCands.map((c) => c.invoiceNumber).join("・")})。この店舗の端末で決済したか確かめて選んでください`);
      else if (v.paymentCands.length > 1) v.issues.push(`同じ金額の入金の記録が ${v.paymentCands.length} 件あります。どれか選んでください`);
      else if (v.paymentCands.length === 1 && v.paymentCands[0].late) v.issues.push(`入金の記録 (${v.paymentCands[0].invoiceNumber}) の日付が決済の ${v.paymentCands[0].late} 日後のため、自動ではひも付けていません。同じお支払いなら「この入金とひも付ける」を押してください`);
      else if (!v.paymentCands.length && !v.best) v.issues.push(v.invoiceCands.length ? `入金の記録がありません (候補の請求書 ${v.invoiceCands.length} 件。選んで記録してください)` : "請求書がまだありません (受注の入金として予約すると、請求書を発行したときに記録します)");
    }
  }

  // 明細に決済のない入金の記録 (取り込んだ明細の期間の中のカード・PayPay の入金)
  const periods: { provider: CashlessProvider; from: string; to: string }[] = [];
  for (const imp of cashlessImports(db)) for (const f of imp.files) if (f.provider && f.period && (f.kind === "paypay_txn" || f.kind === "card_txn")) periods.push({ provider: f.provider, from: f.period.from, to: f.period.to });
  const providerOfMethod = (m: CashlessMethod): CashlessProvider => (m === "card" ? "card" : "paypay");
  const unmatchedPayments: UnmatchedPayment[] = [];
  const candOf = new Map<string, number>();
  const lateOf = new Map<string, number>();
  for (const v of views)
    for (const c of v.paymentCands) {
      candOf.set(c.paymentId, (candOf.get(c.paymentId) ?? 0) + 1);
      if (c.late) lateOf.set(c.paymentId, c.late);
    }
  const auto = new Set(autoLinks.map((l) => l.paymentId));
  for (const p of cardPayments) {
    if (linkedPay.has(p.id) || auto.has(p.id) || p.settledOn) continue;
    const provider = providerOfMethod(p.method as CashlessMethod);
    if (!periods.some((x) => x.provider === provider && p.date >= x.from && p.date <= x.to)) continue;
    const inv = invById.get(p.invoiceId)!;
    const n = candOf.get(p.id) ?? 0;
    unmatchedPayments.push({ payment: p, invoice: inv, provider, reason: n > 1 ? `候補の取引が ${n} 件あります。取引の照合のタブで選んでください` : n === 1 && lateOf.has(p.id) ? `候補の取引はありますが、入金の記録の日付が決済の ${lateOf.get(p.id)} 日後のため自動でひも付けていません。取引の照合のタブで確かめてひも付けてください` : n === 1 ? "候補の取引はありますが、ほかの入金の記録とも合うため自動でひも付けていません" : `取り込んだ${provider === "paypay" ? " PayPay の" : "カードの"}明細の期間の中ですが、同じ金額の決済が見つかりません (支払方法・金額・日付の誤りか、別の決済会社の決済)` });
  }
  unmatchedPayments.sort((a, b) => a.payment.date.localeCompare(b.payment.date));
  views.sort((a, b) => b.txn.date.localeCompare(a.txn.date) || (b.txn.time ?? "").localeCompare(a.txn.time ?? ""));
  return { views, unmatchedPayments, autoLinks, autoRecords, autoHolds, confirmed };
}

/* ---------------- 入金 (振込) と手数料 ---------------- */

export interface PayoutLine {
  txn: CashlessTxn;
  /** 入金の記録 (以前の売上 legacy の行にはない) */
  payment?: Payment;
  invoice?: Invoice;
  amount: number;
  /** 初期値で選ぶ */
  picked: boolean;
  /** 以前の売上 (このシステムを使い始める前の決済。以前のシステムで売上・売掛金を計上済み) */
  legacy?: boolean;
  /** 店舗 (以前の売上は決済会社の店舗の対応から) */
  storeId?: StoreId;
}

/**
 * 入金 (振込) にまとめる取引の候補: その会社の、入金の記録とひも付いていて、まだ銀行への入金を消し込んでいない取引。
 * 以前の売上 (cashlessMatch の state = legacy。このシステムを使い始める前の決済) も、まだ消し込んでいなければ入れる
 */
export function payoutLines(db: MatchDb, payout: CashlessPayout): PayoutLine[] {
  const set = cashlessSettings(db);
  const txns = cashlessTxns(db);
  const eff = effectiveAmounts(txns);
  const payById = new Map(db.payments.map((p) => [p.id, p]));
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  const settled = new Set(cashlessPayouts(db).filter((p) => p.id !== payout.id && payoutSettled(db, p)).map((p) => p.id));
  const batches = new Set(settlementsOf(db.settings).map((b) => b.id));
  let legacy: Set<string> | undefined;
  const out: PayoutLine[] = [];
  for (const t of txns) {
    if (t.provider !== payout.provider || t.kind !== "sale" || t.ignored || (eff.get(t.id) ?? 0) <= 0) continue;
    if (t.payoutId && settled.has(t.payoutId)) continue;
    const inPeriod = payout.periodFrom || payout.periodTo ? (!payout.periodFrom || t.date >= payout.periodFrom) && (!payout.periodTo || t.date <= payout.periodTo) : t.date < payout.date;
    const picked = t.payoutDate ? t.payoutDate === payout.date : inPeriod;
    const p = t.paymentId ? payById.get(t.paymentId) : undefined;
    if (!p) {
      // 以前の売上
      if (t.date >= CASHLESS_START || t.holdOrderId || (t.legacySettleId && batches.has(t.legacySettleId))) continue;
      legacy ??= new Set(cashlessMatch(db).views.filter((v) => v.state === "legacy").map((v) => v.txn.id));
      if (!legacy.has(t.id)) continue;
      const storeId = txnStore(set, t);
      out.push({ txn: t, amount: eff.get(t.id) ?? t.amount, picked, legacy: true, ...(storeId ? { storeId } : {}) });
      continue;
    }
    if (!awaitsSettlement(p)) continue;
    const inv = invById.get(p.invoiceId);
    if (!inv) continue;
    out.push({ txn: t, payment: p, invoice: inv, amount: uncollectedAmount(p), picked, storeId: inv.storeId });
  }
  return out.sort((a, b) => a.txn.date.localeCompare(b.txn.date) || (a.txn.time ?? "").localeCompare(b.txn.time ?? ""));
}

/** まだ銀行への入金を消し込んでいない以前の売上 (このシステムを使い始める前のカード・PayPay の決済)。銀行の明細の照合の候補 */
export function openLegacyLines(db: MatchDb): (PayoutLine & { legacy: true })[] {
  return cashlessMatch(db)
    .views.filter((v) => v.state === "legacy" && v.txn.kind === "sale" && v.effective > 0 && !v.legacySettle)
    .map((v) => ({ txn: v.txn, amount: v.effective, picked: false, legacy: true as const, ...(v.storeId ? { storeId: v.storeId } : {}) }))
    .sort((a, b) => a.txn.date.localeCompare(b.txn.date) || (a.txn.time ?? "").localeCompare(b.txn.time ?? ""));
}

/** 以前の売上の行から、消込の記録に残す内訳 (settlePayments の legacy) を作る */
export function legacyOfLines(lines: Pick<PayoutLine, "txn" | "amount" | "legacy" | "storeId">[]): SettlementLegacy | undefined {
  const old = lines.filter((l) => l.legacy && l.amount > 0);
  if (!old.length) return undefined;
  const parts = new Map<string, SettlementLegacy["parts"][number]>();
  for (const l of old) {
    const kind = l.txn.method === "card" ? "card" : "paypay";
    const k = `${l.storeId ?? ""}|${kind}`;
    const cur = parts.get(k) ?? { ...(l.storeId ? { storeId: l.storeId } : {}), kind, amount: 0, count: 0 };
    cur.amount += l.amount;
    cur.count += 1;
    parts.set(k, cur);
  }
  return { gross: old.reduce((s, l) => s + l.amount, 0), count: old.length, parts: [...parts.values()], txnIds: old.map((l) => l.txn.id) };
}

export interface PayoutSummary {
  gross: number;
  /** 手数料率から計算した手数料 (税抜の率は消費税を足す。率がなければ undefined) */
  expectedFee?: number;
  /** 実際の差額 (対象の合計 − 振込金額) */
  actualFee: number;
  /** 実際の差額 − 計算した手数料 */
  diff?: number;
  /** 明細の売上金額と、選んだ取引の合計の差 */
  grossDiff?: number;
  rate?: number;
  /** 手数料率は税抜 (消費税を足した) */
  tax: boolean;
}

export function payoutSummary(set: CashlessSettings, payout: Pick<CashlessPayout, "provider" | "deposit" | "gross">, gross: number): PayoutSummary {
  const rate = feeRateOf(set, payout.provider);
  const tax = feeTaxOf(set, payout.provider);
  const expectedFee = expectedFeeOf(rate, tax, gross);
  const actualFee = gross - payout.deposit;
  return { gross, rate, tax, expectedFee, actualFee, ...(expectedFee !== undefined ? { diff: actualFee - expectedFee } : {}), ...(payout.gross !== undefined ? { grossDiff: payout.gross - gross } : {}) };
}

/* ---------------- 案件の決済の確認 (予定表) ---------------- */

export type CaseCashless = { state: "confirmed" | "unconfirmed"; label: string; methods: CashlessMethod[]; detail: string };

const mdOf = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const yenOf = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const methodWord = (m: CashlessMethod) => (m === "card" ? "カード" : "PayPay");

/**
 * 受注のカード・PayPay の決済の確認の状況 (予定表の小さな画面・チップ)。明細・メールの取引とひも付いた入金か、銀行への入金を消し込んだ入金は「確認」。
 * 請求書の発行の前に予約した PayPay の決済 (お知らせ・明細で確かめた決済) も「確認」、撮影したカードの控え (請求書の発行の前) は「未確認」で、
 * どちらも請求書を発行したときに入金として記録する。決済が 1 件なら日時と金額を添える (例: PayPay の決済を確認しました (12/3 14:32 ¥33,000))。
 * カード・PayPay の入金も予約もなければ undefined
 */
export function caseCashlessIndex(db: MatchDb, confirmed?: Set<string>) {
  const conf = confirmed ?? confirmedPayments(db);
  const txns = cashlessTxns(db);
  const eff = effectiveAmounts(txns);
  const txnOfPayment = new Map<string, CashlessTxn>();
  const holdsByOrder = new Map<string, CashlessTxn[]>();
  for (const t of txns) {
    if (t.kind !== "sale" || t.ignored) continue;
    if (t.paymentId) txnOfPayment.set(t.paymentId, t);
    else if (t.holdOrderId && (eff.get(t.id) ?? 0) > 0) holdsByOrder.set(t.holdOrderId, [...(holdsByOrder.get(t.holdOrderId) ?? []), t]);
  }
  const slipHolds = new Map<string, { amount: number; date: string; time?: string }[]>();
  for (const h of cashlessSlipHolds(db)) if (!h.paymentId && !h.cancelled) slipHolds.set(h.orderId, [...(slipHolds.get(h.orderId) ?? []), h]);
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
    if (!orderId) return undefined;
    const pays = byOrder.get(orderId) ?? [];
    const held = holdsByOrder.get(orderId) ?? [];
    const slips = slipHolds.get(orderId) ?? [];
    if (!pays.length && !held.length && !slips.length) return undefined;
    // 決済 1 件ごと: 確認したか・日時・金額・方法
    type Item = { ok: boolean; method: CashlessMethod; date: string; time?: string; amount: number };
    const items: Item[] = [
      ...pays.map((p): Item => {
        const t = txnOfPayment.get(p.id);
        return { ok: conf.has(p.id) || Boolean(p.settledOn), method: p.method as CashlessMethod, date: t?.date ?? p.date, ...(t?.time ? { time: t.time } : {}), amount: t ? (eff.get(t.id) ?? p.amount) : p.amount };
      }),
      ...held.map((t): Item => ({ ok: true, method: t.method, date: t.date, ...(t.time ? { time: t.time } : {}), amount: eff.get(t.id) ?? t.amount })),
      ...slips.map((h): Item => ({ ok: false, method: "card", date: h.date, ...(h.time ? { time: h.time } : {}), amount: h.amount })),
    ];
    const methods = [...new Set(items.map((x) => x.method))];
    const what = methods.map(methodWord).join("・");
    const one = items.length === 1 ? ` (${mdOf(items[0].date)}${items[0].time ? ` ${items[0].time}` : ""} ${yenOf(items[0].amount)})` : "";
    const waiting = held.length + slips.length;
    const later = waiting ? `。請求書を発行すると、${waiting === items.length ? "" : "予約した決済を "}入金として記録します` : "";
    if (items.every((x) => x.ok)) return { state: "confirmed", label: `${what}の決済を確認しました${one}`, methods, detail: `${what}の決済を明細・お知らせで確認しました${later}` };
    if (slips.length && !pays.length && !held.length) return { state: "unconfirmed", label: `カードの控えを撮影しました${one}`, methods, detail: `請求書を発行すると、カードの入金 (決済会社からの入金待ち) として記録します` };
    return { state: "unconfirmed", label: `${what}決済 (未確認)${one}`, methods, detail: `${pays.length ? `${what}の入金の記録はありますが、` : ""}決済会社の明細・お知らせではまだ確認していません${later}` };
  };
}

export type { CashlessTxn };
