import type { BookAs, Expense, PurchaseInvoice, PurchasePayMethod, PurchaseAccountSplit, StoreId, Supplier } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";

/**
 * 計上の区分 (買掛金 / 未払金 / 支払時に計上) と 店舗 × 科目の内訳 (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 決め方: 仕入請求書で選んだ区分 → 仕入先の設定 → 支払方法から自動
 *   総合振込・支払方法が未設定 = 買掛金 (未設定は漏れないように買掛金に入れて「未設定」と出す。未払金の仕入先は仕入先の画面で選ぶ)
 *   都度振込・口座振替・カード・現金・その他 = 支払時に計上 (支払の内容の科目で直接仕訳する。買掛一覧に載せない)
 * (お客様のご回答 2026-12-03「■6」: 総合振込は買掛一覧で店舗・費用を把握しているため、通帳の仕訳では買掛金・未払金。都度振込は支払内容に応じて個別に仕訳)
 * 税理士に渡す買掛一覧 (月) は総合振込の買掛金と未払金。会計データの仕訳もこの区分で作る (src/lib/accounting.ts)
 */

export function bookAsExplicit(p: Pick<PurchaseInvoice, "bookAs">, s: Pick<Supplier, "payProfile"> | undefined): BookAs | undefined {
  return p.bookAs ?? s?.payProfile?.bookAs;
}

export function bookAsOfMethod(m: PurchasePayMethod | undefined): BookAs {
  return !m || m === "bulk_transfer" ? "payable" : "expense";
}

export function bookAsOf(p: Pick<PurchaseInvoice, "bookAs" | "payMethod" | "status"> & Partial<Pick<PurchaseInvoice, "invoiceDate" | "paidAt">>, s: Pick<Supplier, "payProfile" | "payMethod"> | undefined): BookAs {
  const explicit = bookAsExplicit(p, s);
  if (explicit) return explicit;
  const auto = bookAsOfMethod(purchaseMethodOf(p, s));
  // 総合振込 (か未設定) の仕入先の請求書を、計上した月より後に別の方法で払ったとき: 計上した月の買掛金を消さない (買掛金のまま支払で消し込む)
  if (auto === "expense" && p.status === "paid" && p.paidAt && p.invoiceDate && p.paidAt.slice(0, 7) > p.invoiceDate.slice(0, 7) && bookAsOfMethod(s?.payMethod) === "payable") return "payable";
  return auto;
}

/** 経費精算の区分: 精算済みの現金・振込 = 支払時に計上 / 法人カード・精算待ち = 未払金 */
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
