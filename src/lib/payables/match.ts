import type { Database, PurchaseInvoice, StoreId } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { splitsOf } from "@/lib/payables/book";
import { payDateOf } from "@/lib/suppliers";

/**
 * 店舗の現金の支払と未払いの請求書の突き合わせ・二重登録の注意 (経理の第 1 段階 2026-12-03)
 * import は型と ar-ap・book・suppliers だけ
 */

const norm = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/(株式会社|有限会社|合同会社|\(株\)|\(有\)|㈱|㈲|様|御中)/g, "").toLowerCase();

export interface PayCandidate {
  purchaseId: string;
  number: string;
  supplier: string;
  description: string;
  invoiceDate: string;
  payDate: string;
  amount: number;
  /** 支払の承認が済んでいる (現金で支払済みにできる) */
  payable: boolean;
  statusLabel: string;
  nameMatch: boolean;
  amountMatch: boolean;
}

const STATUS: Partial<Record<PurchaseInvoice["status"], string>> = { received: "支払依頼前", pending_approval: "承認待ち", approved: "支払待ち", disputed: "照会中" };

/** 相手先・金額から、店舗の未払いの仕入請求書の候補 (名前も金額も合うもの → 名前 → 金額) */
export function payCandidates(db: Pick<Database, "purchases" | "suppliers">, storeId: StoreId, q: { name?: string; amount?: number }, limit = 8): PayCandidate[] {
  const name = norm(q.name ?? "");
  const amount = q.amount && q.amount > 0 ? Math.round(q.amount) : undefined;
  if (!name && !amount) return [];
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const out: PayCandidate[] = [];
  for (const p of db.purchases) {
    if (p.status === "paid" || p.status === "rejected") continue;
    if (p.storeId !== storeId && !splitsOf(p).some((s) => s.storeId === storeId)) continue;
    const s = suppliers.get(p.supplierId);
    const method = purchaseMethodOf(p, s);
    const sn = norm(s?.name ?? "");
    const kana = norm(s?.kana ?? "");
    const nameMatch = name.length >= 2 && Boolean(sn) && (sn.includes(name) || name.includes(sn) || (Boolean(kana) && (kana.includes(name) || name.includes(kana))));
    const amountMatch = amount !== undefined && amount === p.amount;
    if (!nameMatch && !amountMatch) continue;
    // 金額だけの一致は、総合振込・口座振替の仕入先を出さない (たまたま同じ金額)
    if (!nameMatch && method && !["cash", "other"].includes(method)) continue;
    out.push({ purchaseId: p.id, number: p.number, supplier: s?.name ?? "(仕入先不明)", description: p.description, invoiceDate: p.invoiceDate, payDate: payDateOf(p), amount: p.amount, payable: p.status === "approved", statusLabel: STATUS[p.status] ?? p.status, nameMatch, amountMatch });
  }
  const rank = (x: PayCandidate) => (x.nameMatch && x.amountMatch ? 0 : x.nameMatch ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.payDate.localeCompare(b.payDate)).slice(0, limit);
}

export interface SimilarPurchase {
  purchase: PurchaseInvoice;
  /** same = 同じ仕入先・同じ金額・同じ請求日 (二重登録の疑い) / near = 同じ仕入先・同じ金額で 15 日以内 */
  level: "same" | "near";
}

const DAY = 86_400_000;
/** 二重登録の疑い: 同じ仕入先・同じ金額で、請求日が同じ (same) か 15 日以内 (near)。請求書番号が両方にあって違えば除く */
export function similarPurchases(db: Pick<Database, "purchases">, q: { supplierId: string; amount: number; invoiceDate: string; invoiceNo?: string; exceptId?: string }): SimilarPurchase[] {
  if (!q.supplierId || !(q.amount > 0)) return [];
  const no = norm(q.invoiceNo ?? "");
  const out: SimilarPurchase[] = [];
  for (const p of db.purchases) {
    if (p.id === q.exceptId || p.supplierId !== q.supplierId || p.status === "rejected" || p.amount !== q.amount) continue;
    const pn = norm(p.supplierInvoiceNo ?? "");
    if (no && pn && no !== pn) continue;
    const gap = Math.abs(Date.parse(`${p.invoiceDate}T00:00:00Z`) - Date.parse(`${q.invoiceDate}T00:00:00Z`)) / DAY;
    if (gap === 0) out.push({ purchase: p, level: "same" });
    else if (gap <= 15) out.push({ purchase: p, level: "near" });
  }
  return out.sort((a, b) => (a.level === b.level ? a.purchase.invoiceDate.localeCompare(b.purchase.invoiceDate) : a.level === "same" ? -1 : 1));
}

/** 支払予定日を過ぎた未払い (お知らせ・月末の確認)。支払依頼前・承認待ち・支払待ち・照会中 */
export function overduePurchases(db: Pick<Database, "purchases">, today: string): PurchaseInvoice[] {
  return db.purchases.filter((p) => p.status !== "paid" && p.status !== "rejected" && payDateOf(p) < today).sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)));
}
