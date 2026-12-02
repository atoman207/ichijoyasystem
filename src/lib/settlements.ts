import type { Database, Payment, StoreId } from "@/lib/db/types";
import { type UncollectedKind, uncollectedAmount, uncollectedKind } from "@/lib/payment-status";

/**
 * 未収入金の入金 (決済会社からの振込・商品券の換金・プレミアム分の入金) の記録 (お客様のご要望 2026-12-02「■6」「■7」)
 * ------------------------------------------------------------
 * 税理士事務所の確認: カード・PayPay の決済のときに 売掛金 → 未収入金 に振り替え、銀行口座に実際に振り込まれたときに入金にする。
 * そのとき分かるようにすること = 入金の対象額 (手数料を引く前)・支払手数料・実際の銀行入金額・手数料などの差額。
 * 1 回の振込 = SettlementBatch 1 件 (settings の id = payment_settlements。表は増やさない)。入金の記録には settleId と settledOn を残す。
 * import は型と payment-status だけ (画面・サーバー・テストで共通)
 */

export const SETTLEMENTS_ID = "payment_settlements";

export interface SettlementBatch {
  id: string;
  /** 銀行口座に入金された日 */
  date: string;
  /** 対象の種類 (混ざっていれば複数) */
  kinds: UncollectedKind[];
  /** 入金の対象額 (手数料を引く前。選んだ未収入金の合計) */
  gross: number;
  /** 実際の銀行入金額 (入れなかったときは undefined = 対象額と同じとして扱う) */
  deposit?: number;
  /** 支払手数料など (対象額 − 銀行入金額) */
  fee: number;
  paymentIds: string[];
  storeIds: StoreId[];
  note?: string;
  by: string;
  at: string;
}

export function settlementsOf(settings: Database["settings"] | undefined): SettlementBatch[] {
  const v = (settings ?? []).find((s) => s.id === SETTLEMENTS_ID)?.value as { list?: unknown } | undefined;
  if (!Array.isArray(v?.list)) return [];
  return (v.list as SettlementBatch[]).filter((b) => b && typeof b.id === "string" && typeof b.date === "string" && Array.isArray(b.paymentIds));
}

export const batchDeposit = (b: Pick<SettlementBatch, "gross" | "deposit">): number => b.deposit ?? b.gross;

export interface UncollectedItem {
  payment: Payment;
  kind: UncollectedKind;
  /** 未収入金の額 (自社の商品券はプレミアム分だけ) */
  amount: number;
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  storeId: StoreId;
}

/** 未収入金になる入金のすべて (決済・換金の済んだものも含む) */
export function uncollectedItems(db: Pick<Database, "payments" | "invoices">, inScope: (storeId: StoreId) => boolean = () => true): UncollectedItem[] {
  const inv = new Map(db.invoices.map((i) => [i.id, i]));
  const out: UncollectedItem[] = [];
  for (const p of db.payments) {
    const kind = uncollectedKind(p);
    const i = inv.get(p.invoiceId);
    if (!kind || !i || !inScope(i.storeId)) continue;
    out.push({ payment: p, kind, amount: uncollectedAmount(p), invoiceId: i.id, invoiceNumber: i.number, customerId: i.customerId, storeId: i.storeId });
  }
  return out.sort((a, b) => a.payment.date.localeCompare(b.payment.date) || a.payment.createdAt.localeCompare(b.payment.createdAt));
}

/** 基準日の未収入金の残高 (基準日までに発生し、基準日までに銀行に入金されていないもの) */
export function uncollectedAsOf(db: Pick<Database, "payments" | "invoices">, asOf: string, inScope?: (storeId: StoreId) => boolean): { items: UncollectedItem[]; total: number; byKind: Record<UncollectedKind, { count: number; amount: number }> } {
  const items = uncollectedItems(db, inScope).filter((x) => x.payment.date <= asOf && (!x.payment.settledOn || x.payment.settledOn > asOf));
  const byKind: Record<UncollectedKind, { count: number; amount: number }> = { card: { count: 0, amount: 0 }, paypay: { count: 0, amount: 0 }, voucher: { count: 0, amount: 0 }, premium: { count: 0, amount: 0 } };
  for (const x of items) {
    byKind[x.kind].count += 1;
    byKind[x.kind].amount += x.amount;
  }
  return { items, total: items.reduce((a, x) => a + x.amount, 0), byKind };
}
