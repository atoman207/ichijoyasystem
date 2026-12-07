import type { Customer, Database, PaymentDeduction, PaymentMethod, StoreId } from "@/lib/db/types";
import { isDeduction } from "@/lib/payment-deduction";
import type { ArMonthly } from "@/lib/ar-monthly";
import { awaitsCompletion, invoiceOrderIds, isRecognizedSale } from "@/lib/billing";
import { openingInMonth, openingLabel, type ArOpening } from "@/lib/ar-opening";
import { batchDeposit, batchGrossAll, settlementsOf } from "@/lib/settlements";
import { uncollectedAmount, uncollectedKind } from "@/lib/payment-status";

/**
 * 月の売掛一覧 (コンパスの売掛一覧と同じ形) と、入金の種類ごとの集計 (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 列はコンパスの CSV と同じ 得意先区分・ID・得意先コード・得意先名（漢字）・得意先名（カナ）・前残・当月入金・当月売上・当残・対象年月。
 * - basis = settle (既定。税理士事務所の回答 2026-12-03「■2」): 決済の日に売掛金を消し込み、銀行に入金されるまでは未収入金として別に管理する
 * - basis = bank: カード・PayPay などは銀行に入金された日に減る (売掛金 + 未収入金。コンパスと同じ数え方。画面で選んだときだけ)
 * - 以前の売掛残高 (コンパスの残高から引き継いだ分。src/lib/ar-opening.ts) は、お客様ごとの行に足す。コンパスは銀行の入金日に減らす数え方だったので、
 *   そのうちカード・PayPay などの入金待ち (row.waiting) は、決済の日の数え方では売掛金に入れない (未収入金の明細に出す)
 * 計算は src/lib/ar-monthly.ts (残高の一致もそこで確かめる)
 */

export type ArBasis = "bank" | "settle";
/** 税理士に渡す売掛一覧の数え方 (税理士事務所の回答 2026-12-03「■2」) */
export const AR_BASIS: ArBasis = "settle";
/** 売掛一覧の数え方 (URL などの値。空・分からない値は既定) */
export const arBasisOf = (v: string | undefined): ArBasis => (v === "bank" || v === "settle" ? v : AR_BASIS);

export interface ArLedgerRow {
  customerId?: string;
  segment: string;
  code: string;
  name: string;
  kana: string;
  opening: number;
  receipts: number;
  sales: number;
  closing: number;
  /** うち以前の売掛残高 (引き継いだ分) の残り */
  carried: number;
}

/** 得意先区分 (コンパスの区分をタグなどで持っていればそれ、なければ 法人・個人) */
export const AR_SEGMENTS = ["建設", "不動産", "営業店", "官公庁", "寺院", "施設", "その他"] as const;
export function segmentOf(c: Pick<Customer, "type" | "tags"> | undefined): string {
  if (!c) return "その他";
  const tag = (c.tags ?? []).find((t) => (AR_SEGMENTS as readonly string[]).includes(t));
  return tag ?? (c.type === "corporate" ? "法人" : "個人");
}

export function arLedger(db: Pick<Database, "customers">, m: ArMonthly, basis: ArBasis, opening: ArOpening | undefined, inScope: (storeId: StoreId) => boolean): { rows: ArLedgerRow[]; totals: { opening: number; receipts: number; sales: number; closing: number; carried: number } } {
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const rows = new Map<string, ArLedgerRow>();
  for (const r of m.customers) {
    const c = customers.get(r.customerId);
    const b = basis === "bank" ? r.combined : r.receivable;
    rows.set(r.customerId, { customerId: r.customerId, segment: segmentOf(c), code: c?.code ?? "", name: c?.name ?? "(顧客不明)", kana: c?.kana ?? "", opening: b.opening, receipts: b.receipts, sales: r.sales, closing: b.closing, carried: 0 });
  }
  for (const o of openingInMonth(opening, m.month, inScope)) {
    if (basis === "settle" && o.row.waiting) continue;
    const c = o.row.customerId ? customers.get(o.row.customerId) : undefined;
    const key = c ? c.id : `opening:${o.row.id}`;
    const row = rows.get(key) ?? { customerId: c?.id, segment: o.row.segment || segmentOf(c), code: o.row.code || c?.code || "", name: c?.name ?? openingLabel(o.row), kana: c?.kana ?? o.row.kana ?? "", opening: 0, receipts: 0, sales: 0, closing: 0, carried: 0 };
    row.opening += o.opening;
    row.receipts += o.receipts;
    row.closing += o.closing;
    row.carried += o.closing;
    if (o.row.segment) row.segment = o.row.segment;
    rows.set(key, row);
  }
  const list = [...rows.values()].filter((r) => r.opening || r.receipts || r.sales || r.closing);
  list.sort((a, b) => Number(!a.code) - Number(!b.code) || a.code.localeCompare(b.code, "ja", { numeric: true }) || a.name.localeCompare(b.name, "ja"));
  const totals = list.reduce((t, r) => ({ opening: t.opening + r.opening, receipts: t.receipts + r.receipts, sales: t.sales + r.sales, closing: t.closing + r.closing, carried: t.carried + r.carried }), { opening: 0, receipts: 0, sales: 0, closing: 0, carried: 0 });
  return { rows: list, totals };
}

export const AR_LEDGER_HEADER = ["得意先区分", "ID", "得意先コード", "得意先名（漢字）", "得意先名（カナ）", "前残", "当月入金", "当月売上", "当残", "対象年月"];
/** 顧客コード (C-01234・S00599 など) の数字の部分 = コンパスの得意先コード */
export const compassCode = (code: string): string => code.replace(/^[A-Za-z]+-?/, "").replace(/^0+(?=\d)/, "");

export function arLedgerRows(rows: ArLedgerRow[], month: string): (string | number)[][] {
  const ym = `${month.slice(0, 4)} 年 ${month.slice(5, 7)} 月`;
  const sum = (k: "opening" | "receipts" | "sales" | "closing") => rows.reduce((a, r) => a + r[k], 0);
  return [AR_LEDGER_HEADER, ...rows.map((r) => [r.segment, "", r.code, r.name, r.kana, r.opening, r.receipts, r.sales, r.closing, ym]), ["", "", "", "合計", "", sum("opening"), sum("receipts"), sum("sales"), sum("closing"), ym]];
}

/* ---------------- 入金の種類ごとの集計 ---------------- */

export type ReceiptKindKey = "cash" | "transfer" | "card" | "paypay" | "voucher_own" | "voucher_external" | "other" | "collect_discount" | "dues";
export const RECEIPT_KIND_LABEL: Record<ReceiptKindKey, string> = { cash: "現金", transfer: "振込", card: "カード", paypay: "PayPay (電子決済)", voucher_own: "商品券 (自社)", voucher_external: "商品券 (自治体など)", other: "その他", collect_discount: "回収値引 (差し引かれた振込手数料)", dues: "会費 (差し引かれた安全協力会費など)" };

export interface ReceiptKindRow {
  kind: ReceiptKindKey;
  /** 店舗ごとの当月の入金 (お客様から受け取った額) */
  byStore: Record<string, number>;
  count: number;
  total: number;
  /** 当月に銀行へ入金された対象額・手数料・入金額 (カード・PayPay・商品券) */
  settledGross: number;
}

export function receiptKinds(db: Pick<Database, "payments" | "invoices" | "settings">, month: string, inScope: (storeId: StoreId) => boolean): { rows: ReceiptKindRow[]; total: number; deductions: ReceiptKindRow[]; deducted: number; fee: number; deposit: number; gross: number } {
  const inv = new Map(db.invoices.map((i) => [i.id, i]));
  const keyOf = (p: { method: PaymentMethod; voucher?: { kind: "own" | "external" }; deduction?: PaymentDeduction }): ReceiptKindKey => (p.method === "voucher" ? (p.voucher?.kind === "own" ? "voucher_own" : "voucher_external") : isDeduction(p) ? p.deduction! : p.method);
  const rows = new Map<ReceiptKindKey, ReceiptKindRow>((Object.keys(RECEIPT_KIND_LABEL) as ReceiptKindKey[]).map((kind) => [kind, { kind, byStore: {}, count: 0, total: 0, settledGross: 0 }]));
  for (const p of db.payments) {
    const i = inv.get(p.invoiceId);
    if (!i || i.status === "void" || !inScope(i.storeId)) continue;
    const r = rows.get(keyOf(p))!;
    if (p.date.startsWith(month)) {
      r.byStore[i.storeId] = (r.byStore[i.storeId] ?? 0) + p.amount;
      r.count += 1;
      r.total += p.amount;
    }
    if (uncollectedKind(p) && p.settledOn?.startsWith(month)) r.settledGross += uncollectedAmount(p);
  }
  const batches = settlementsOf(db.settings).filter((b) => b.date.startsWith(month) && b.storeIds.some((id) => inScope(id)));
  // 以前の売上 (このシステムを使い始める前の決済) の銀行への入金も、種類ごとの対象額に入れる (対象額 − 手数料 = 入金額 がそろうように)
  for (const b of batches) for (const x of b.legacy?.parts ?? []) if (inScope(x.storeId ?? "hq")) rows.get(x.kind)!.settledGross += x.amount;
  const list = [...rows.values()];
  // お客様から受け取った額 (差し引かれた額 = 回収値引・会費 はお金を受け取っていないので別に数える)
  const isDed = (k: ReceiptKindKey) => k === "collect_discount" || k === "dues";
  const money = list.filter((r) => !isDed(r.kind));
  const deductions = list.filter((r) => isDed(r.kind));
  return { rows: money, total: money.reduce((a, r) => a + r.total, 0), deductions, deducted: deductions.reduce((a, r) => a + r.total, 0), fee: batches.reduce((a, b) => a + b.fee, 0), deposit: batches.reduce((a, b) => a + batchDeposit(b), 0), gross: batches.reduce((a, b) => a + batchGrossAll(b), 0) };
}

/** 売上の照合: 売上計上の対象 (売掛一覧・月別売上集計表で共通) の月の売上 */
export function recognizedSales(db: Pick<Database, "orders" | "invoices">, month: string, inScope: (storeId: StoreId) => boolean) {
  const recognized = new Set(db.orders.filter(isRecognizedSale).map((o) => o.id));
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  const orders = db.orders.filter((o) => recognized.has(o.id) && o.salesDate!.startsWith(month) && inScope(o.storeId));
  const invoices = db.invoices.filter((i) => i.status !== "void" && i.total > 0 && i.issueDate.startsWith(month) && inScope(i.storeId) && !invoiceOrderIds(i).some((id) => recognized.has(id)) && !awaitsCompletion(i, (id) => orderMap.get(id)));
  return { orders, invoices };
}
