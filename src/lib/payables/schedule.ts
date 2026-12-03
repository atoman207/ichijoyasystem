import type { BookAs, Database, PurchaseInvoice, PurchasePayMethod, StoreId, Supplier } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { bookAsOf } from "@/lib/payables/book";
import { recurringRows } from "@/lib/payables/recurring";
import { payDateOf } from "@/lib/suppliers";
import { inBook, bookStartOf } from "@/lib/cashbook";

/**
 * 支払予定表 (月・支払方法別。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * いまの「支払予定表」と同じ考え方: 仕入先ごとに 前月残・今月の仕入 (先月までの請求)・今月の支払 と、振込手数料・相殺・調整。
 * - 支払う請求書 = 支払予定日 (支払済みは支払日) がその月の仕入請求書
 * - 振込手数料: 先方負担 → 振込額から差し引く (買掛金の消込額 = 請求額) / 当方負担 → 振込額は請求額のまま、手数料を別に払う
 * - 相殺・調整: その月・仕入先ごとに入れる (settings の id = pay_adjust:<YYYY-MM>)。相殺 = 振込額を減らす (買掛金は消える)、
 *   調整 (加算) = 振込額を増やす。どちらも買掛金の消込額 (請求額) は変えず、実際の支払額との差として示す
 * 口座から出る額 = 振込額 + 手数料。消込額 = 振込額 + 先方負担の手数料 + 相殺 − 加算
 */

export const PAY_ADJUST_PREFIX = "pay_adjust:";

export interface PayAdjust {
  id: string;
  supplierId: string;
  method: PurchasePayMethod;
  kind: "offset" | "add";
  amount: number;
  memo: string;
  by: string;
  at: string;
}

export interface PayMonthSettings {
  adjusts: PayAdjust[];
  /** 仕入先ごとの手数料の手直し (円。0 = 手数料なし) */
  fees: Record<string, number>;
}

export function payMonthSettings(settings: Database["settings"] | undefined, month: string): PayMonthSettings {
  const v = (settings ?? []).find((s) => s.id === `${PAY_ADJUST_PREFIX}${month}`)?.value as Partial<PayMonthSettings> | undefined;
  return { adjusts: Array.isArray(v?.adjusts) ? v!.adjusts : [], fees: v?.fees && typeof v.fees === "object" ? v.fees : {} };
}

export interface PayPlanRow {
  supplierId: string;
  name: string;
  nonInvoice: boolean;
  method?: PurchasePayMethod;
  feeBearer?: "ours" | "theirs";
  /** 月の始めの残 (前月までの請求の未払い) と、うち当月に支払わない残 */
  opening: number;
  /** 当月に支払う請求の額 (買掛金などの消込額) */
  invoiced: number;
  offset: number;
  add: number;
  fee: number;
  /** 振込額 (実際に相手に払う額) */
  transfer: number;
  /** 当方が払う額の合計 (口座から出る額 = 振込額 + 手数料) */
  outflow: number;
  paid: number;
  purchases: PurchaseInvoice[];
  adjusts: PayAdjust[];
  /** 計上の区分 (この月に支払う請求書にあるもの) */
  books: BookAs[];
}

export interface PayPlanGroup {
  method: PurchasePayMethod | "unset";
  rows: PayPlanRow[];
  invoiced: number;
  offset: number;
  add: number;
  fee: number;
  transfer: number;
  outflow: number;
  paid: number;
}

/** 振込手数料がかかる支払方法 */
const FEE_METHODS: PurchasePayMethod[] = ["bulk_transfer", "transfer"];

export interface PayPlan {
  month: string;
  groups: PayPlanGroup[];
  recurring: ReturnType<typeof recurringRows>;
  /** 店舗の現金の支払 (現金出納帳の手入力の出金。銀行への預け入れ・小口現金の戻しを除く) */
  cash: { storeId: StoreId; amount: number; count: number }[];
  totals: { invoiced: number; offset: number; add: number; fee: number; transfer: number; outflow: number; paid: number; recurring: number; cash: number };
}

export function payPlan(db: Pick<Database, "purchases" | "suppliers" | "settings" | "cashEntries" | "stores">, month: string, opts: { storeId?: StoreId; canView?: (p: PurchaseInvoice) => boolean; inScope?: (id: StoreId) => boolean } = {}): PayPlan {
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const st = payMonthSettings(db.settings, month);
  const rows = new Map<string, PayPlanRow>();
  const rowOf = (s: Supplier | undefined, supplierId: string, method: PurchasePayMethod | undefined): PayPlanRow => {
    const key = `${method ?? "unset"}|${supplierId}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { supplierId, name: s?.name ?? "(仕入先不明)", nonInvoice: Boolean(s?.payProfile?.nonInvoice), method, feeBearer: s?.payProfile?.feeBearer, opening: 0, invoiced: 0, offset: 0, add: 0, fee: 0, transfer: 0, outflow: 0, paid: 0, purchases: [], adjusts: [], books: [] }));
    return r;
  };
  for (const p of db.purchases) {
    if (p.status === "rejected") continue;
    if (opts.canView && !opts.canView(p)) continue;
    if (opts.storeId && p.storeId !== opts.storeId) continue;
    const s = suppliers.get(p.supplierId);
    const method = purchaseMethodOf(p, s);
    const when = p.status === "paid" ? (p.paidAt ?? payDateOf(p)) : payDateOf(p);
    const unpaidAtStart = p.invoiceDate < `${month}-01` && !(p.status === "paid" && p.paidAt && p.paidAt < `${month}-01`);
    if (!when.startsWith(month) && !unpaidAtStart) continue;
    const r = rowOf(s, p.supplierId, method);
    if (unpaidAtStart) r.opening += p.amount;
    if (!when.startsWith(month)) continue;
    r.invoiced += p.amount;
    if (p.status === "paid") r.paid += p.amount;
    const book = bookAsOf(p, s);
    if (!r.books.includes(book)) r.books.push(book);
    r.purchases.push(p);
  }
  for (const a of st.adjusts) {
    if (opts.storeId) continue;
    const r = rowOf(suppliers.get(a.supplierId), a.supplierId, a.method);
    r.adjusts.push(a);
    if (a.kind === "offset") r.offset += a.amount;
    else r.add += a.amount;
  }
  const groups = new Map<string, PayPlanGroup>();
  for (const r of rows.values()) {
    if (!r.purchases.length && !r.adjusts.length && !r.opening) continue;
    const s = suppliers.get(r.supplierId);
    const before = r.invoiced - r.offset + r.add;
    const feeBase = r.method && FEE_METHODS.includes(r.method) && before > 0 ? (st.fees[r.supplierId] ?? s?.payProfile?.fee ?? 0) : 0;
    r.fee = Math.max(0, feeBase);
    r.transfer = Math.max(0, r.feeBearer === "theirs" ? before - r.fee : before);
    r.outflow = before > 0 ? r.transfer + r.fee : 0;
    const key = r.method ?? "unset";
    const g = groups.get(key) ?? { method: key as PayPlanGroup["method"], rows: [], invoiced: 0, offset: 0, add: 0, fee: 0, transfer: 0, outflow: 0, paid: 0 };
    g.rows.push(r);
    for (const k of ["invoiced", "offset", "add", "fee", "transfer", "outflow", "paid"] as const) g[k] += r[k];
    groups.set(key, g);
  }
  const order = ["bulk_transfer", "transfer", "debit", "card", "cash", "other", "unset"];
  const list = [...groups.values()].sort((a, b) => order.indexOf(a.method) - order.indexOf(b.method));
  for (const g of list) g.rows.sort((a, b) => Number(!a.purchases.length) - Number(!b.purchases.length) || a.name.localeCompare(b.name, "ja"));
  const scope = opts.inScope ?? (() => true);
  const recurring = recurringRows(db, month, month, (id) => scope(id) && (!opts.storeId || id === opts.storeId)).filter((r) => !r.purchase);
  const cash: PayPlan["cash"] = [];
  for (const s of db.stores) {
    if (!scope(s.id) || (opts.storeId && s.id !== opts.storeId)) continue;
    const start = bookStartOf(db.cashEntries, s.id);
    const mine = db.cashEntries.filter((c) => c.storeId === s.id && c.direction === "out" && c.source === "manual" && c.date.startsWith(month) && inBook(c, start) && !/銀行預入|小口現金|入金の取消し/.test(c.account));
    if (mine.length) cash.push({ storeId: s.id, amount: mine.reduce((a, c) => a + c.amount, 0), count: mine.length });
  }
  const totals = list.reduce((t, g) => ({ ...t, invoiced: t.invoiced + g.invoiced, offset: t.offset + g.offset, add: t.add + g.add, fee: t.fee + g.fee, transfer: t.transfer + g.transfer, outflow: t.outflow + g.outflow, paid: t.paid + g.paid }), { invoiced: 0, offset: 0, add: 0, fee: 0, transfer: 0, outflow: 0, paid: 0, recurring: 0, cash: 0 });
  totals.recurring = recurring.filter((r) => r.status !== "skip").reduce((a, r) => a + r.amount, 0);
  totals.cash = cash.reduce((a, c) => a + c.amount, 0);
  return { month, groups: list, recurring, cash, totals };
}

/** 買掛金の消込額 = 振込額 + 先方負担の手数料 + 相殺 − 加算 (= 請求額。説明の列) */
export const clearedOf = (r: Pick<PayPlanRow, "transfer" | "fee" | "feeBearer" | "offset" | "add">): number => r.transfer + (r.feeBearer === "theirs" ? r.fee : 0) + r.offset - r.add;
