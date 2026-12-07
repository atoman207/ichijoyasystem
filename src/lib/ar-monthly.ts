import type { Database, Invoice, StoreId } from "@/lib/db/types";
import { openAdvanceHolds } from "@/lib/advance-holds";
import { isDeduction } from "@/lib/payment-deduction";
import { awaitsCompletion, invoiceOrderIds, isRecognizedSale } from "@/lib/billing";
import { receivablesAsOf } from "@/lib/ar-ap";
import { UNCOLLECTED_LABEL, bookAmountOf, premiumWaitOf, uncollectedAmount, uncollectedKind, type UncollectedKind } from "@/lib/payment-status";
import { batchCount, batchDeposit, batchGrossAll, batchLegacyGross, settlementsOf, uncollectedAsOf, type SettlementBatch } from "@/lib/settlements";

/**
 * 月次の売掛金・未収入金 (税理士に提出する売掛一覧の月次の表。お客様のご要望 2026-12-02「■7」)
 * ------------------------------------------------------------
 * 前月残高 + 当月売上 − 当月入金 (実際の入金) − 調整 (決済手数料など) = 当月末残高 を、売掛金と未収入金 (カード・電子決済・商品券の換金・
 * 商品券のプレミアム分) を合わせて確かめる。売掛金から未収入金へ振り替えただけのものは入金に数えず、銀行に入金されたときに 1 回だけ入金に数える。
 *
 *   計算した月末残高 = 前月末 (売掛金 + 未収入金) + 当月売上 − 実際の入金 − 調整 + 前受金の増 − 前受金の充当
 *   一覧の月末残高   = 売掛一覧 (receivablesAsOf) の月末の残高 + 未収入金の月末の残高 (uncollectedAsOf)
 * 2 つは別々の作り方 (上 = 月の動きの積み上げ / 下 = 月末の時点の残りの一覧) で、一致しなければお客様ごとに差を出して原因を示す。
 * - 実際の入金: 現金・振込・その他の入金、その場で販売した商品券の現金、決済会社などから銀行口座に入った額 (手数料を引いたあと)
 * - 調整: 決済手数料など (対象額 − 銀行入金額)、販売済みの自社の商品券の充当 (販売したときに受け取り済み)、入金待ちにしないプレミアム分
 * - 前受金: 売上計上日 (施工完了日) より前の入金は売掛金を減らさない (前受金)。売上計上の月に充当する
 * import は型と billing・ar-ap・payment-status・settlements (画面・CSV・テストで共通)
 */

export interface ArMonthly {
  month: string;
  from: string;
  to: string;
  opening: { receivable: number; uncollected: number; total: number };
  sales: number;
  receipts: { cash: number; transfer: number; other: number; voucherCash: number; settled: number; total: number };
  /** legacy = 以前の売上 (このシステムを使い始める前のカード・PayPay の決済) の銀行への入金 (マイナス = 銀行入金・手数料に入っているが、このシステムの残高には入っていない分を戻す) */
  /** deduction = お客様が振込のときに差し引いた額 (回収値引・会費。お金は受け取っていない。src/lib/payment-deduction.ts) */
  adjust: { fee: number; voucherUsed: number; premium: number; legacy: number; deduction: number; total: number };
  advance: { received: number; applied: number };
  /** 売掛金 → 未収入金 に振り替えた額 (当月。入金には数えない) と、当月に銀行へ入金された対象額 */
  uncollected: { added: Record<UncollectedKind, number>; settledGross: Record<UncollectedKind, number>; closing: Record<UncollectedKind, number>; closingItems: ReturnType<typeof uncollectedAsOf>["items"] };
  closing: { receivable: number; uncollected: number; total: number };
  expected: number;
  diff: number;
  /** 当月の銀行への入金 (1 回の振込ごと。対象額・手数料・実際の入金額) */
  batches: SettlementBatch[];
  /** まとめての消込の記録のない入金の確認 (以前の 1 件ずつの確認など。対象額 = 入金額として数える) */
  looseSettled: number;
  /** 一致しないお客様 (計算した残高と一覧の残高の差) */
  mismatches: { customerId: string; name: string; expected: number; actual: number; diff: number }[];
  /** お客様ごとの 前残・当月売上・当月入金・当残 (コンパスの売掛一覧と同じ形。src/lib/ar-ledger.ts) */
  customers: ArMonthlyCustomer[];
}

/** 売掛金だけ (決済の日に減る = 税理士に渡す売掛一覧) と、売掛金 + 未収入金 (銀行に入金された日に減る = コンパスの数え方) の 2 通り */
export interface ArMonthlyCustomer {
  customerId: string;
  sales: number;
  combined: { opening: number; receipts: number; closing: number };
  receivable: { opening: number; receipts: number; closing: number };
}

const monthEnd = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const zero = (): Record<UncollectedKind, number> => ({ card: 0, paypay: 0, voucher: 0, premium: 0 });

export function arMonthly(db: Pick<Database, "orders" | "invoices" | "payments" | "customers" | "settings">, month: string, inScope: (storeId: StoreId) => boolean = () => true): ArMonthly {
  const from = `${month}-01`;
  const to = monthEnd(month);
  const prev = dayBefore(from);
  const inMonth = (d?: string) => Boolean(d && d >= from && d <= to);
  const recognized = new Set(db.orders.filter(isRecognizedSale).map((o) => o.id));
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  const orderOf = (id: string) => orderMap.get(id);
  // 請求書の売上計上日 (受注の売上計上日。まとめ請求は最後の案件の日。受注で計上できない請求書は発行日。まだ計上していなければ undefined)
  const saleDateOf = (inv: Invoice): string | undefined => {
    const ids = invoiceOrderIds(inv);
    if (!ids.some((id) => recognized.has(id))) return awaitsCompletion(inv, orderOf) ? undefined : inv.issueDate;
    const dates = ids.map((id) => (recognized.has(id) ? orderOf(id)?.salesDate : undefined));
    return dates.every(Boolean) ? (dates as string[]).sort().at(-1) : undefined;
  };
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  const byCustomer = new Map<string, { expected: number; sales: number; arIn: number; moved: number; settled: number }>();
  const cust = (id: string) => {
    let r = byCustomer.get(id);
    if (!r) byCustomer.set(id, (r = { expected: 0, sales: 0, arIn: 0, moved: 0, settled: 0 }));
    return r;
  };

  // 前月末・当月末の一覧
  const arPrev = receivablesAsOf(db, prev, inScope);
  const arEnd = receivablesAsOf(db, to, inScope);
  const ucPrev = uncollectedAsOf(db, prev, inScope);
  const ucEnd = uncollectedAsOf(db, to, inScope);
  for (const c of arPrev.customers) cust(c.customerId).expected += c.balance;
  for (const x of ucPrev.items) cust(x.customerId).expected += x.amount;

  // 当月売上 (売掛一覧・会計データと同じ範囲)
  let sales = 0;
  for (const o of db.orders) {
    if (!recognized.has(o.id) || !inMonth(o.salesDate) || !inScope(o.storeId)) continue;
    sales += o.total;
    cust(o.customerId).expected += o.total;
    cust(o.customerId).sales += o.total;
  }
  for (const i of db.invoices) {
    if (i.status === "void" || !(i.total > 0) || !inMonth(i.issueDate) || !inScope(i.storeId) || invoiceOrderIds(i).some((id) => recognized.has(id)) || awaitsCompletion(i, orderOf)) continue;
    sales += i.total;
    cust(i.customerId).expected += i.total;
    cust(i.customerId).sales += i.total;
  }

  const receipts = { cash: 0, transfer: 0, other: 0, voucherCash: 0, settled: 0, total: 0 };
  const adjust = { fee: 0, voucherUsed: 0, premium: 0, legacy: 0, deduction: 0, total: 0 };
  const advance = { received: 0, applied: 0 };
  const added = zero();
  const settledGross = zero();
  let looseSettled = 0;
  const batches = settlementsOf(db.settings);
  const batchIds = new Set(batches.map((b) => b.id));
  for (const p of db.payments) {
    const inv = invById.get(p.invoiceId);
    if (!inv || inv.status === "void" || !inScope(inv.storeId)) continue;
    const sale = saleDateOf(inv);
    const eff = sale ? (p.date > sale ? p.date : sale) : undefined;
    const c = cust(inv.customerId);
    // 売掛金の減 (入金の日と売上計上日の遅いほう)
    if (inMonth(eff)) {
      c.expected -= p.amount;
      c.arIn += p.amount;
    }
    const kind = uncollectedKind(p);
    const wait = uncollectedAmount(p);
    if (inMonth(p.date)) {
      if (!eff || eff > to) advance.received += p.amount;
      if (p.method === "cash") receipts.cash += p.amount;
      else if (p.method === "transfer") receipts.transfer += p.amount;
      else if (isDeduction(p)) adjust.deduction += p.amount;
      else if (p.method === "other") receipts.other += p.amount;
      else if (p.method === "voucher" && p.voucher?.kind === "own") {
        const book = bookAmountOf(p);
        if (p.voucher.soldCash) receipts.voucherCash += book;
        else adjust.voucherUsed += book;
        if (premiumWaitOf(p) === 0) adjust.premium += p.amount - book;
      }
      if (kind) {
        added[kind] += wait;
        c.expected += wait;
        c.moved += wait;
      }
    } else if (p.date < from && inMonth(eff)) advance.applied += p.amount;
    // 売上計上前の入金 (前受金) は売掛金を減らさないので、お客様ごとの計算でも当月の入金として引かない (上の eff の判定で引いていない)
    if (kind && inMonth(p.settledOn)) {
      settledGross[kind] += wait;
      c.expected -= wait;
      c.settled += wait;
      if (!p.settleId || !batchIds.has(p.settleId)) looseSettled += wait;
    }
  }
  // 請求書の発行前の前受金 (src/lib/advance-holds.ts。月末の時点でまだ入金として記録していないもの): 振込の入金 = 前受金の増 (売掛金は変わらない)
  for (const h of openAdvanceHolds(db.settings, { from, asOf: to })) {
    if (!inScope(h.storeId)) continue;
    receipts.transfer += h.amount;
    advance.received += h.amount;
  }
  const monthBatches = batches.filter((b) => inMonth(b.date) && b.storeIds.some((id) => inScope(id))).sort((a, b) => a.date.localeCompare(b.date));
  // 1 回の振込に複数の店舗の入金が入っているときも、手数料・入金額は 1 回分として数える (店舗で絞ったときの目安)
  for (const b of monthBatches) {
    receipts.settled += batchDeposit(b);
    adjust.fee += b.fee;
    // 以前の売上 (以前のシステムで計上した売上) は、このシステムの売掛金・未収入金に入っていないため戻す
    adjust.legacy -= batchLegacyGross(b);
  }
  receipts.settled += looseSettled;
  receipts.total = receipts.cash + receipts.transfer + receipts.other + receipts.voucherCash + receipts.settled;
  adjust.total = adjust.fee + adjust.voucherUsed + adjust.premium + adjust.legacy + adjust.deduction;

  const opening = { receivable: arPrev.totals.balance, uncollected: ucPrev.total, total: arPrev.totals.balance + ucPrev.total };
  const closing = { receivable: arEnd.totals.balance, uncollected: ucEnd.total, total: arEnd.totals.balance + ucEnd.total };
  const expected = opening.total + sales - receipts.total - adjust.total + advance.received - advance.applied;

  // お客様ごとの差 (原因の特定)
  const actual = new Map<string, number>();
  for (const c of arEnd.customers) actual.set(c.customerId, (actual.get(c.customerId) ?? 0) + c.balance);
  for (const x of ucEnd.items) actual.set(x.customerId, (actual.get(x.customerId) ?? 0) + x.amount);
  const names = new Map(db.customers.map((c) => [c.id, c.name]));
  const mismatches: ArMonthly["mismatches"] = [];
  for (const id of new Set([...byCustomer.keys(), ...actual.keys()])) {
    const e = byCustomer.get(id)?.expected ?? 0;
    const a = actual.get(id) ?? 0;
    if (e !== a) mismatches.push({ customerId: id, name: names.get(id) ?? "(顧客不明)", expected: e, actual: a, diff: a - e });
  }
  mismatches.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  // お客様ごとの 前残・当月売上・当月入金・当残 (入金 = 前残 + 売上 − 当残 ではなく、入金の記録から積み上げる。合わないお客様は mismatches に出る)
  const sum = (rows: { customerId: string; balance: number }[]) => rows.reduce((m, r) => m.set(r.customerId, (m.get(r.customerId) ?? 0) + r.balance), new Map<string, number>());
  const arP = sum(arPrev.customers);
  const arE = sum(arEnd.customers);
  const ucP = sum(ucPrev.items.map((x) => ({ customerId: x.customerId, balance: x.amount })));
  const ucE = sum(ucEnd.items.map((x) => ({ customerId: x.customerId, balance: x.amount })));
  const customers: ArMonthlyCustomer[] = [];
  for (const id of new Set([...byCustomer.keys(), ...actual.keys()])) {
    const r = byCustomer.get(id) ?? { sales: 0, arIn: 0, moved: 0, settled: 0 };
    const ro = arP.get(id) ?? 0;
    const rc = arE.get(id) ?? 0;
    const row: ArMonthlyCustomer = {
      customerId: id,
      sales: r.sales,
      combined: { opening: ro + (ucP.get(id) ?? 0), receipts: r.arIn - r.moved + r.settled, closing: rc + (ucE.get(id) ?? 0) },
      receivable: { opening: ro, receipts: r.arIn, closing: rc },
    };
    if (row.sales || row.combined.opening || row.combined.receipts || row.combined.closing || row.receivable.receipts) customers.push(row);
  }
  const closingKinds = zero();
  for (const k of Object.keys(closingKinds) as UncollectedKind[]) closingKinds[k] = ucEnd.byKind[k].amount;

  return { month, from, to, opening, sales, receipts, adjust, advance, uncollected: { added, settledGross, closing: closingKinds, closingItems: ucEnd.items }, closing, expected, diff: closing.total - expected, batches: monthBatches, looseSettled, mismatches, customers };
}

/** 月次の表の CSV (税理士に渡す。上から 残高の表 → 未収入金の種類別 → 銀行への入金 → 月末の未収入金の明細) */
export function arMonthlyCsv(r: ArMonthly, name: (customerId: string) => string): (string | number)[][] {
  const kinds = Object.keys(UNCOLLECTED_LABEL) as UncollectedKind[];
  return [
    ["売掛金・未収入金の月次の表", r.month, `${r.from} 〜 ${r.to}`],
    [],
    ["項目", "金額"],
    ["前月末の売掛金", r.opening.receivable],
    ["前月末の未収入金", r.opening.uncollected],
    ["当月売上", r.sales],
    ["当月入金: 現金", r.receipts.cash],
    ["当月入金: 振込", r.receipts.transfer],
    ["当月入金: その他", r.receipts.other],
    ["当月入金: 商品券の販売 (現金)", r.receipts.voucherCash],
    ["当月入金: 決済会社などからの銀行入金 (手数料を引いたあと)", r.receipts.settled],
    ["調整: 決済手数料など", r.adjust.fee],
    ["調整: 販売済みの自社の商品券の充当", r.adjust.voucherUsed],
    ["調整: 商品券のプレミアム分 (入金待ちにしないもの)", r.adjust.premium],
    ["調整: 以前の売上 (12/1 より前のカード・PayPay の決済) の入金", r.adjust.legacy],
    ["調整: 振込のときに差し引かれた額 (回収値引・会費)", r.adjust.deduction],
    ["前受金: 当月に受け取った売上計上前の入金", r.advance.received],
    ["前受金: 当月の売上に充当", r.advance.applied],
    ["計算した月末残高 (売掛金 + 未収入金)", r.expected],
    ["月末の売掛金 (売掛一覧)", r.closing.receivable],
    ["月末の未収入金", r.closing.uncollected],
    ["一覧の月末残高 (売掛金 + 未収入金)", r.closing.total],
    ["差 (一覧 − 計算)", r.diff],
    [],
    ["未収入金の種類", "当月に発生 (売掛金から振替)", "当月に銀行へ入金 (対象額)", "月末の残高"],
    ...kinds.map((k) => [UNCOLLECTED_LABEL[k], r.uncollected.added[k], r.uncollected.settledGross[k], r.uncollected.closing[k]]),
    [],
    ["銀行への入金日", "種類", "入金の対象額 (手数料を引く前)", "支払手数料など", "実際の銀行入金額", "件数", "メモ"],
    ...r.batches.map((b) => [b.date, b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・"), batchGrossAll(b), b.fee, batchDeposit(b), batchCount(b), `${b.legacy ? `うち以前の売上 ${b.legacy.count} 件 ${b.legacy.gross} 円 ` : ""}${b.note ?? ""}`.trim()]),
    [],
    ["月末の未収入金の明細: 受領日", "種類", "請求番号", "お客様", "金額"],
    ...r.uncollected.closingItems.map((x) => [x.payment.date, UNCOLLECTED_LABEL[x.kind], x.invoiceNumber, name(x.customerId), x.amount]),
    ...(r.mismatches.length ? [[], ["一致しないお客様", "計算した残高", "一覧の残高", "差"], ...r.mismatches.map((m) => [m.name, m.expected, m.actual, m.diff])] : []),
  ];
}
