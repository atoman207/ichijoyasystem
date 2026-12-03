import type { CashEntry, Database, StoreId } from "@/lib/db/types";
import { CASH_OUT_ACCOUNTS } from "@/lib/constants";
import { DEFAULT_DEPARTMENT_CODES } from "@/lib/accounting-epson";
import { splitsOf } from "@/lib/payables/book";

/**
 * 現金出納帳の 店番・税率・インボイス (税理士事務所に渡している出納帳の欄。お客様の「本部・店舗出納帳」)
 * ------------------------------------------------------------
 * - 店番 = 経費を負担する店舗の番号 (合志 1・中央 2・玉名 3・西 4・本部 5)。経費の出金だけに書く (売掛金・商品券・小口現金・銀行への預け入れ・給与には書かない)
 * - 税率 = 軽減税率 8% のときだけ「8%」/ インボイス = 登録のない相手への支払だけ「非」
 * 手で記帳した出金は記帳の欄で選んだ値、経費の精算・仕入の現金払いから自動で記帳した出金は元の経費・仕入請求書から決める (行で選び直したらその値)
 */

/** 店舗ごとの店番。既定の 5 店舗のほかに足した店舗は 6 から順に */
export function storeNumbers(db: Pick<Database, "stores">): Map<StoreId, number> {
  const out = new Map<StoreId, number>();
  let next = Math.max(...Object.values(DEFAULT_DEPARTMENT_CODES).map(Number)) + 1;
  for (const s of db.stores) out.set(s.id, DEFAULT_DEPARTMENT_CODES[s.id] ? Number(DEFAULT_DEPARTMENT_CODES[s.id]) : next++);
  return out;
}

/** 消費税の額から軽減税率 8% か (税込の金額と消費税額) */
export function isReducedTax(amount: number, tax: number): boolean {
  const base = amount - tax;
  return tax > 0 && base > 0 && Math.abs(tax / base - 0.08) < Math.abs(tax / base - 0.1);
}

/** 軽減税率 8% の支払 (税込) の消費税額 (円未満切り捨て) */
export const reducedTaxOf = (amount: number): number => Math.floor((amount * 8) / 108);

/** 経費でない出金の科目 (店番・税率・インボイスを書かない): 銀行への預け入れ・小口現金 */
const NOT_EXPENSE: readonly string[] = [CASH_OUT_ACCOUNTS[0], CASH_OUT_ACCOUNTS[1]];
export const isMarkAccount = (account: string): boolean => !NOT_EXPENSE.includes(account);

/** 店番・税率・インボイスを書く行か (経費の出金。入金の取消しの打ち消しの行は書かない) */
export const isMarkEntry = (c: Pick<CashEntry, "direction" | "source" | "account">): boolean =>
  c.direction === "out" && (c.source === "manual" || c.source === "expense" || c.source === "purchase") && isMarkAccount(c.account);

export interface CashMarks {
  /** 店番の店舗 (仕入の内訳が 2 店舗以上のときは複数) */
  burden: StoreId[];
  reduced: boolean;
  nonInvoice: boolean;
}

const NONE: CashMarks = { burden: [], reduced: false, nonInvoice: false };

export function cashMarksOf(db: Pick<Database, "expenses" | "purchases" | "suppliers">): (c: CashEntry) => CashMarks {
  const expenses = new Map(db.expenses.map((x) => [x.id, x]));
  const purchases = new Map(db.purchases.map((x) => [x.id, x]));
  const suppliers = new Map(db.suppliers.map((x) => [x.id, x]));
  return (c) => {
    if (!isMarkEntry(c)) return NONE;
    let auto: CashMarks = NONE;
    if (c.source === "expense") {
      const e = c.sourceId ? expenses.get(c.sourceId) : undefined;
      if (e) auto = { burden: [e.storeId], reduced: isReducedTax(e.amount, e.taxAmount), nonInvoice: false };
    } else if (c.source === "purchase") {
      const p = c.sourceId ? purchases.get(c.sourceId) : undefined;
      if (p) auto = { burden: [...new Set(splitsOf(p).map((x) => x.storeId))], reduced: isReducedTax(p.amount, p.taxAmount), nonInvoice: Boolean(suppliers.get(p.supplierId)?.payProfile?.nonInvoice) };
    }
    return { burden: c.burdenStoreId ? [c.burdenStoreId] : auto.burden, reduced: c.reducedTax ?? auto.reduced, nonInvoice: c.nonInvoice ?? auto.nonInvoice };
  };
}

/** 給与・仮払金など、店番を書かない科目の言葉 (お客様の出納帳では空欄) */
const NO_BURDEN = /給与|賞与|インセンティブ|仮払|立替|小口現金|預入|預金|売掛|買掛|未払|預り/;

/** 記帳の欄の店番の初期値: 同じ科目でこの店舗が前に選んだ店番 → 店番を書かない科目は空 → この店舗 */
export function burdenDefaults(entries: CashEntry[], storeId: StoreId, accounts: string[]): Record<string, StoreId | ""> {
  const last = new Map<string, CashEntry>();
  for (const c of entries) {
    if (c.storeId !== storeId || c.direction !== "out" || c.source !== "manual" || !c.burdenStoreId) continue;
    const prev = last.get(c.account);
    if (!prev || prev.createdAt < c.createdAt) last.set(c.account, c);
  }
  return Object.fromEntries(accounts.map((a) => [a, last.get(a)?.burdenStoreId ?? (NO_BURDEN.test(a) ? "" : storeId)]));
}
