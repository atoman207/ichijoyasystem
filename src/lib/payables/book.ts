import type { BookAs, Expense, PurchaseInvoice, PurchasePayMethod, PurchaseAccountSplit, StoreId, Supplier } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";

/**
 * 計上の区分 (買掛金 / 未払金 / 支払済みの経費) と 店舗 × 科目の内訳 (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 決め方: 仕入請求書で選んだ区分 → 仕入先の設定 → 支払方法から自動
 *   総合振込・支払方法が未設定 = 買掛金 (いまの買掛一覧と同じ範囲。未設定は漏れないように買掛金に入れて「未設定」と出す)
 *   都度振込・口座振替・カード・その他 = 未払金 / 現金 = 支払済みの経費
 * 買掛一覧 (月) に載せるのは買掛金だけ。会計データの科目は、人が区分を選んだときだけ変える (src/lib/accounting.ts の bookAsExplicit)
 */

export function bookAsExplicit(p: Pick<PurchaseInvoice, "bookAs">, s: Pick<Supplier, "payProfile"> | undefined): BookAs | undefined {
  return p.bookAs ?? s?.payProfile?.bookAs;
}

export function bookAsOfMethod(m: PurchasePayMethod | undefined): BookAs {
  if (!m || m === "bulk_transfer") return "payable";
  return m === "cash" ? "expense" : "accrued";
}

export function bookAsOf(p: Pick<PurchaseInvoice, "bookAs" | "payMethod" | "status">, s: Pick<Supplier, "payProfile" | "payMethod"> | undefined): BookAs {
  return bookAsExplicit(p, s) ?? bookAsOfMethod(purchaseMethodOf(p, s));
}

/** 経費精算の区分: 精算済みの現金・振込 = 支払済みの経費 / 法人カード・精算待ち = 未払金 */
export function expenseBookAs(e: Pick<Expense, "paymentMethod" | "status">): BookAs {
  return e.status === "paid" && e.paymentMethod !== "card" ? "expense" : "accrued";
}

/** 店舗 × 科目の内訳 (なければ全額を storeId・account) */
export function splitsOf(p: Pick<PurchaseInvoice, "storeId" | "account" | "amount" | "splits">): PurchaseAccountSplit[] {
  if (p.splits?.length && p.splits.reduce((a, s) => a + s.amount, 0) === p.amount) return p.splits;
  return [{ storeId: p.storeId, account: p.account ?? "仕入高", amount: p.amount }];
}

/** 内訳の入力を確かめる (行がなければ undefined)。合計は請求書の金額と一致 */
export function cleanSplits(rows: { storeId: string; account: string; amount: number }[], total: number, stores: StoreId[], accounts: readonly string[]): { splits?: PurchaseAccountSplit[]; error?: string } {
  const list = rows.filter((r) => r.storeId || r.account || r.amount);
  if (!list.length) return {};
  const merged = new Map<string, PurchaseAccountSplit>();
  for (const r of list) {
    if (!stores.includes(r.storeId)) return { error: "店舗・科目の内訳の店舗を選んでください。" };
    if (!accounts.includes(r.account)) return { error: "店舗・科目の内訳の科目を選んでください。" };
    if (!Number.isFinite(r.amount) || !Number.isInteger(r.amount) || r.amount === 0) return { error: "店舗・科目の内訳の金額 (税込・円) を入れてください。" };
    const k = `${r.storeId}|${r.account}`;
    const x = merged.get(k);
    if (x) x.amount += r.amount;
    else merged.set(k, { storeId: r.storeId, account: r.account, amount: r.amount });
  }
  const splits = [...merged.values()];
  const sum = splits.reduce((a, s) => a + s.amount, 0);
  if (sum !== total) return { error: `店舗・科目の内訳の合計 (¥${sum.toLocaleString("ja-JP")}) が、請求書の金額 (¥${total.toLocaleString("ja-JP")}) と合いません (差 ¥${(sum - total).toLocaleString("ja-JP")})。` };
  return { splits };
}
