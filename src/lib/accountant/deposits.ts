import type { Database, Payment, StoreId } from "@/lib/db/types";
import { isDeduction } from "@/lib/payment-deduction";
import { arOpeningOf, openingLabel } from "@/lib/ar-opening";
import { openAdvanceHolds } from "@/lib/advance-holds";
import { invoiceOrderIds } from "@/lib/billing";
import { bankOfEntry } from "@/lib/cash-bank";
import { bookStartOf, inBook } from "@/lib/cashbook";
import { CASH_OUT_ACCOUNTS, PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { UNCOLLECTED_LABEL, uncollectedAmount, uncollectedKind } from "@/lib/payment-status";
import { batchDeposit, batchGrossAll, settlementsOf } from "@/lib/settlements";

/**
 * 銀行への入金の内訳 (通帳の入金ごとに、どのお客様・どの案件か、手数料。経理の提案 2026-12-01「■9」の月次の資料)
 * ------------------------------------------------------------
 * 1 件 = 通帳の入金 1 行にあたるもの。
 * - 振込: 入金の記録 1 件ごと (同じ日に複数の請求書をまとめて振り込まれた場合は、通帳 1 行に対して複数の行になる。お客様ごとに続けて並べる)
 * - カード・PayPay・商品券などの入金: 銀行への振込 1 回 (settlements.ts の記録) ごとに、対象額・手数料・実際の入金額と、対象になった入金の内訳
 * - 以前の売掛残高 (コンパス) の振込の回収・店舗の現金の預け入れ
 * 合計は 月次の売掛・未収入金 (ar-monthly.ts) の 振込・決済会社などからの入金 と同じ
 */

export type DepositKind = "transfer" | "settle" | "opening" | "cash";
export const DEPOSIT_KIND_LABEL: Record<DepositKind, string> = { transfer: "振込", settle: "カード・PayPay・商品券などの入金", opening: "以前の売掛残高の入金", cash: "現金の預け入れ" };

export interface DepositDetail {
  /** お客様の支払いの日 (決済の日) */
  date: string;
  customerId?: string;
  customer: string;
  invoiceId?: string;
  invoiceNumber: string;
  /** 案件 (受注番号・件名。まとめ請求は件数) */
  orderId?: string;
  orders: string;
  storeId?: StoreId;
  kind: string;
  amount: number;
  memo: string;
}

export interface Deposit {
  id: string;
  kind: DepositKind;
  /** 銀行口座に入金された日 */
  date: string;
  /** 種類の言葉 (振込・カード・電子決済 など) */
  label: string;
  /** 対象額 (手数料を引く前) */
  gross: number;
  fee: number;
  /** 実際の銀行入金額 */
  deposit: number;
  note: string;
  details: DepositDetail[];
}

export interface DepositReport {
  month: string;
  list: Deposit[];
  byKind: Record<DepositKind, { count: number; gross: number; fee: number; deposit: number }>;
  total: { count: number; gross: number; fee: number; deposit: number };
  /** 支払方法が「その他」の入金 (銀行への入金かどうか分からないもの) */
  other: { count: number; amount: number };
}

const DEPOSIT_OUT = CASH_OUT_ACCOUNTS[0];

export function depositReport(db: Database, month: string, inScope: (storeId: StoreId) => boolean): DepositReport {
  const invoices = new Map(db.invoices.map((i) => [i.id, i]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const names = new Map(db.customers.map((c) => [c.id, c.name]));
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.name]));
  const inMonth = (d?: string) => Boolean(d && d.startsWith(month));
  const detailOf = (p: Payment, amount: number, kind: string): DepositDetail | undefined => {
    const inv = invoices.get(p.invoiceId);
    if (!inv || inv.status === "void" || !inScope(inv.storeId)) return undefined;
    const ids = invoiceOrderIds(inv);
    const first = ids.length ? orders.get(ids[0]) : undefined;
    return {
      date: p.date,
      customerId: inv.customerId,
      customer: names.get(inv.customerId) ?? "",
      invoiceId: inv.id,
      invoiceNumber: inv.number,
      orderId: ids.length === 1 ? ids[0] : undefined,
      orders: ids.length > 1 ? `まとめ請求 ${ids.length} 件 (${ids.map((id) => orders.get(id)?.number ?? "").filter(Boolean).slice(0, 4).join("・")}${ids.length > 4 ? " ほか" : ""})` : first ? `${first.number} ${first.title}`.trim() : inv.title ?? "",
      storeId: inv.storeId,
      kind,
      amount,
      memo: p.memo ?? "",
    };
  };
  const list: Deposit[] = [];

  // 振込
  for (const p of db.payments) {
    if (p.method !== "transfer" || !inMonth(p.date)) continue;
    const d = detailOf(p, p.amount, PAYMENT_METHOD_LABEL.transfer);
    if (d) list.push({ id: p.id, kind: "transfer", date: p.date, label: PAYMENT_METHOD_LABEL.transfer, gross: p.amount, fee: 0, deposit: p.amount, note: "", details: [d] });
  }
  // 請求書の発行前の前受金 (src/lib/advance-holds.ts。入金として記録したら上の振込で数える)
  for (const h of openAdvanceHolds(db.settings)) {
    if (!inMonth(h.date) || !inScope(h.storeId)) continue;
    list.push({ id: h.id, kind: "transfer", date: h.date, label: PAYMENT_METHOD_LABEL.transfer, gross: h.amount, fee: 0, deposit: h.amount, note: "前受金 (請求書の発行前)", details: [{ date: h.date, ...(h.customerId ? { customerId: h.customerId } : {}), customer: h.customerName, invoiceNumber: "", orders: `案件 ${h.caseNumber} (請求書の発行前)`, storeId: h.storeId, kind: `${PAYMENT_METHOD_LABEL.transfer} (前受金)`, amount: h.amount, memo: h.memo ?? h.payer ?? "" }] });
  }

  // 決済会社・商品券など (振込 1 回ごと)
  const batches = settlementsOf(db.settings).filter((b) => inMonth(b.date) && b.storeIds.some((id) => inScope(id)));
  const inBatch = new Set<string>();
  const byId = new Map(db.payments.map((p) => [p.id, p]));
  for (const b of batches) {
    const details: DepositDetail[] = [];
    for (const id of b.paymentIds) {
      const p = byId.get(id);
      const k = p && uncollectedKind(p);
      if (!p || !k || p.settleId !== b.id) continue;
      inBatch.add(id);
      const d = detailOf(p, uncollectedAmount(p), UNCOLLECTED_LABEL[k]);
      if (d) details.push(d);
    }
    // 以前の売上 (このシステムを使い始める前のカード・PayPay の決済。以前のシステムで計上済み) は店舗・種類ごとに 1 行
    for (const x of b.legacy?.parts ?? []) details.push({ date: b.date, customer: `以前の売上 ${x.count} 件`, invoiceNumber: "", orders: "", ...(x.storeId ? { storeId: x.storeId } : {}), kind: `${UNCOLLECTED_LABEL[x.kind]} (12/1 より前の決済)`, amount: x.amount, memo: "以前のシステムで計上した売上" });
    details.sort((x, y) => x.date.localeCompare(y.date) || x.invoiceNumber.localeCompare(y.invoiceNumber));
    list.push({ id: b.id, kind: "settle", date: b.date, label: b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・"), gross: batchGrossAll(b), fee: b.fee, deposit: batchDeposit(b), note: b.note ?? "", details });
  }
  // まとめての記録のない入金の確認 (対象額 = 入金額)
  for (const p of db.payments) {
    const k = uncollectedKind(p);
    if (!k || !inMonth(p.settledOn) || inBatch.has(p.id)) continue;
    const amount = uncollectedAmount(p);
    const d = detailOf(p, amount, UNCOLLECTED_LABEL[k]);
    if (d) list.push({ id: `s:${p.id}`, kind: "settle", date: p.settledOn!, label: UNCOLLECTED_LABEL[k], gross: amount, fee: 0, deposit: amount, note: p.settleNote ?? "", details: [d] });
  }

  // 以前の売掛残高 (コンパス) の振込の回収
  for (const r of arOpeningOf(db.settings)?.rows ?? []) {
    if (!inScope(r.storeId ?? "hq")) continue;
    for (const x of r.receipts) {
      // 振込の回収と、入金待ち (未収入金) として引き継いだカード・PayPay などの入金 (決済会社からの入金の消込で自動で回収にした分は、消込の振込で数える)
      if (x.settleId || !inMonth(x.date) || !(x.method === "transfer" || (r.waiting && x.method !== "cash" && x.method !== "writeoff"))) continue;
      list.push({
        id: `o:${x.id}`,
        kind: "opening",
        date: x.date,
        label: r.waiting ? `${UNCOLLECTED_LABEL[r.waiting]} (以前の残高)` : "振込 (以前の売掛残高)",
        gross: x.amount,
        fee: 0,
        deposit: x.amount,
        note: "",
        details: [{ date: x.date, customerId: r.customerId, customer: openingLabel(r), invoiceNumber: "", orders: "以前のシステムの売掛金", storeId: r.storeId, kind: r.waiting ? UNCOLLECTED_LABEL[r.waiting] : PAYMENT_METHOD_LABEL.transfer, amount: x.amount, memo: x.memo ?? "" }],
      });
    }
  }

  // 店舗の現金の預け入れ (現金出納帳)
  for (const s of db.stores) {
    if (!inScope(s.id)) continue;
    const start = bookStartOf(db.cashEntries, s.id);
    for (const c of db.cashEntries) {
      if (c.storeId !== s.id || c.direction !== "out" || c.account !== DEPOSIT_OUT || c.source !== "manual" || !inMonth(c.date) || !inBook(c, start)) continue;
      const bank = bankOfEntry(c);
      list.push({ id: c.id, kind: "cash", date: c.date, label: `${storeName.get(s.id) ?? s.id}の現金の預け入れ`, gross: c.amount, fee: 0, deposit: c.amount, note: [bank.bank, bank.rest].filter(Boolean).join(" "), details: [] });
    }
  }

  const order: DepositKind[] = ["transfer", "opening", "settle", "cash"];
  const who = (d: Deposit) => d.details[0]?.customer ?? "";
  list.sort((a, b) => a.date.localeCompare(b.date) || order.indexOf(a.kind) - order.indexOf(b.kind) || who(a).localeCompare(who(b), "ja") || a.id.localeCompare(b.id));
  const sum = (rows: Deposit[]) => rows.reduce((t, d) => ({ count: t.count + 1, gross: t.gross + d.gross, fee: t.fee + d.fee, deposit: t.deposit + d.deposit }), { count: 0, gross: 0, fee: 0, deposit: 0 });
  const byKind = Object.fromEntries(order.map((k) => [k, sum(list.filter((d) => d.kind === k))])) as DepositReport["byKind"];
  const others = db.payments.filter((p) => p.method === "other" && !isDeduction(p) && inMonth(p.date) && inScope(invoices.get(p.invoiceId)?.storeId ?? "") && invoices.get(p.invoiceId)?.status !== "void");
  return { month, list, byKind, total: sum(list), other: { count: others.length, amount: others.reduce((a, p) => a + p.amount, 0) } };
}
