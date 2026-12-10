import type { Database, Expense, StoreId } from "@/lib/db/types";

/**
 * 経費の現金精算と現金出納帳 (お客様のご要望 2026-12-10「経費精算と現金出納帳の連携」)
 * ------------------------------------------------------------
 * - 支払方法が現金の経費は、精算したときに「現金で精算する店舗」(Expense.cashStoreId。空 = 経費の店舗) の現金出納帳に出金として記帳する
 *   (src/lib/payables/pay.ts の payExpense)。法人カード・振込の経費は現金出納帳に記帳しない
 * - 精算は、承認のあと、現金で精算する店舗の現金出納帳の画面 (「現金で精算する経費」) か経費の画面で行う。
 *   記帳する店舗の社員・本部・管理者ができる (permissions.ts の canSettleExpense)。現金出納帳に手で同じ出金を書かなくてよい (二重の記帳をなくす)
 * - 店番 (費用を負担する店舗) は経費の店舗のまま (cash-marks.ts)。現金が出た店舗だけが精算する店舗になる
 * import は型だけ (画面・サーバー・テストで共通)
 */

/** 現金で精算する店舗 (現金の経費だけ。カード・振込は undefined) */
export function expenseCashStore(e: Pick<Expense, "paymentMethod" | "storeId" | "cashStoreId">): StoreId | undefined {
  if (e.paymentMethod !== "cash") return undefined;
  return e.cashStoreId || e.storeId;
}

/** 現金で精算する経費のうち、経費の店舗と別の店舗で精算するもの */
export function settlesElsewhere(e: Pick<Expense, "paymentMethod" | "storeId" | "cashStoreId">): boolean {
  const s = expenseCashStore(e);
  return Boolean(s && s !== e.storeId);
}

export interface CashExpenseRows {
  /** 承認済み・精算待ち (この店舗の現金で精算する経費) */
  ready: Expense[];
  /** 承認待ち (承認されたら精算できる。現金出納帳に手で記帳しないための案内) */
  waiting: Expense[];
}

/** 店舗の現金出納帳に出す、現金で精算する経費 (精算済み・下書き・差戻し・却下は出さない) */
export function cashExpensesFor(db: Pick<Database, "expenses">, storeId: StoreId): CashExpenseRows {
  const mine = db.expenses.filter((e) => expenseCashStore(e) === storeId);
  const byDate = (a: Expense, b: Expense) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number);
  return {
    ready: mine.filter((e) => e.status === "approved").sort(byDate),
    waiting: mine.filter((e) => e.status === "pending_approval").sort(byDate),
  };
}

/** フォームの「現金で精算する店舗」の値 (現金のときだけ。使える店舗でなければ undefined = 経費の店舗) */
export function cashStoreFromForm(method: string, value: string, stores: { id: string; closedOn?: string }[]): StoreId | undefined {
  if (method !== "cash" || !value) return undefined;
  return stores.some((s) => s.id === value && !s.closedOn) ? (value as StoreId) : undefined;
}
