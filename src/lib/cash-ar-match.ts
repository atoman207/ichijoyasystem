import type { CashEntry, Database, StoreId } from "@/lib/db/types";
import { bookStartOf, inBook } from "@/lib/cashbook";

/**
 * 現金出納帳の入金と売掛金の突き合わせ (お客様のご要望 2026-12-02「■3」: 現金出納帳に入金の記載があるのに売掛金が消し込まれていない、を防ぐ)
 * ------------------------------------------------------------
 * - arCandidates: 現金出納帳に入金を手で記帳するとき、相手先・金額から、その店舗の未入金の請求書の候補を出す (「この顧客の入金消込を行いますか？」)
 * - unlinkedCashReceipts: 手で記帳した「売掛金回収」の入金のうち、請求書の入金になっていない行 (売掛金に反映されていない入金)。
 *   請求書のない売掛金 (以前のシステムの分など) の回収は「請求書なし」と確かめた印 (settings の id = cash_ar_checked) を付けると出なくなる
 * import は型と cashbook の関数だけ
 */

export const AR_ACCOUNT = "売掛金回収 (現金入金)";
export const CASH_AR_CHECKED_ID = "cash_ar_checked";

const norm = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/(様|さま|御中|殿)$/, "").toLowerCase();

export interface ArCandidate {
  invoiceId: string;
  number: string;
  customerId: string;
  customer: string;
  title: string;
  issueDate: string;
  total: number;
  remaining: number;
  /** 名前が合う / 金額が残りと同じ */
  nameMatch: boolean;
  amountMatch: boolean;
}

/** 相手先 (名前の一部) と金額から、店舗の未入金の請求書の候補 (名前も金額も合うもの → 名前 → 金額。最大 limit 件) */
export function arCandidates(db: Pick<Database, "invoices" | "customers">, storeId: StoreId, q: { name?: string; amount?: number }, limit = 8): ArCandidate[] {
  const name = norm(q.name ?? "");
  const amount = q.amount && q.amount > 0 ? Math.round(q.amount) : undefined;
  if (name.length < 1 && !amount) return [];
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const out: ArCandidate[] = [];
  for (const inv of db.invoices) {
    if (inv.storeId !== storeId || inv.status === "void" || inv.status === "draft") continue;
    const remaining = inv.total - inv.paidAmount;
    if (remaining <= 0) continue;
    const c = customers.get(inv.customerId);
    const cn = norm(c?.name ?? "");
    const kana = norm(c?.kana ?? "");
    // 名字だけ・名前の一部でも当てる (2 文字以上。1 文字は先頭が同じときだけ)
    const nameMatch = Boolean(name) && Boolean(cn) && (name.length >= 2 ? cn.includes(name) || name.includes(cn) || (Boolean(kana) && (kana.includes(name) || name.includes(kana))) : cn.startsWith(name));
    const amountMatch = amount !== undefined && amount === remaining;
    if (!nameMatch && !amountMatch) continue;
    out.push({ invoiceId: inv.id, number: inv.number, customerId: inv.customerId, customer: c?.name ?? "(顧客不明)", title: inv.title ?? "", issueDate: inv.issueDate, total: inv.total, remaining, nameMatch, amountMatch });
  }
  const rank = (x: ArCandidate) => (x.nameMatch && x.amountMatch ? 0 : x.nameMatch ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.issueDate.localeCompare(b.issueDate)).slice(0, limit);
}

/** 「請求書なし」と確かめた現金出納帳の行の ID */
export function arCheckedIds(settings: Database["settings"] | undefined): Set<string> {
  const v = (settings ?? []).find((s) => s.id === CASH_AR_CHECKED_ID)?.value as { ids?: unknown } | undefined;
  return new Set(Array.isArray(v?.ids) ? (v.ids as unknown[]).filter((x): x is string => typeof x === "string") : []);
}

/** 売掛金に反映されていない入金: 手で記帳した「売掛金回収」の入金で、請求書の入金になっていない行 (帳簿の起点より前・確かめた行は除く) */
export function unlinkedCashReceipts(db: Pick<Database, "cashEntries" | "settings">, storeId: StoreId): CashEntry[] {
  const checked = arCheckedIds(db.settings);
  const start = bookStartOf(db.cashEntries, storeId);
  return db.cashEntries.filter((c) => c.storeId === storeId && c.source === "manual" && c.direction === "in" && c.account === AR_ACCOUNT && inBook(c, start) && !checked.has(c.id)).sort((a, b) => a.date.localeCompare(b.date));
}
