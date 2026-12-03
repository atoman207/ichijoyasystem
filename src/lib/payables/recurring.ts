import type { Database, PurchaseInvoice, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { payDateOf } from "@/lib/suppliers";

/**
 * 定期の支払 (口座振替など毎月決まった支払: リース・複合機・水道光熱・電話など。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 登録した支払から、月ごとの引落・支払の予定を作る。引き落とされたら金額と日付を入れて「支払済み」、その月に取引がなければ「なし」にする。
 * settings の id = recurring_payments (表は増やさない)。会計データ・買掛一覧には入れない (口座振替などは通帳から仕訳しているため)。
 * 同じ仕入先の仕入請求書 (口座振替・カード) をその月に登録していれば、予定はその請求書に置き換える (二重に並べない)
 */

export const RECURRING_ID = "recurring_payments";

export interface RecurringPayment {
  id: string;
  name: string;
  supplierId?: string;
  storeId: StoreId;
  account: string;
  /** 毎回の金額 (目安。変わるものは 0 = 未定) */
  amount: number;
  method: PurchasePayMethod;
  /** 引落・支払の日 (31 = 末日) */
  day: number;
  /** 何か月ごと (1 = 毎月・2・3・6・12) */
  every: number;
  /** 始まりの月・終わりの月 (YYYY-MM) */
  from: string;
  to?: string;
  note?: string;
  active: boolean;
}

export interface RecurringDone {
  status: "paid" | "skip";
  date?: string;
  amount?: number;
  note?: string;
  by: string;
  at: string;
}

export interface RecurringBook {
  items: RecurringPayment[];
  /** "<ID>:<YYYY-MM>" → 支払済み・なし */
  done: Record<string, RecurringDone>;
}

export const EVERY_LABEL: Record<number, string> = { 1: "毎月", 2: "2 か月ごと", 3: "3 か月ごと", 6: "半年ごと", 12: "1 年ごと" };

export function recurringOf(settings: Database["settings"] | undefined): RecurringBook {
  const v = (settings ?? []).find((s) => s.id === RECURRING_ID)?.value as Partial<RecurringBook> | undefined;
  return { items: Array.isArray(v?.items) ? v!.items.filter((x) => x && typeof x.id === "string") : [], done: v?.done && typeof v.done === "object" ? v.done : {} };
}

const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
export const dayInMonth = (month: string, day: number) => `${month}-${String(Math.min(day, lastDay(month))).padStart(2, "0")}`;
const monthNo = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
export const addMonths = (m: string, n: number) => {
  const k = monthNo(m) + n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
};

export interface RecurringRow {
  key: string;
  item: RecurringPayment;
  month: string;
  date: string;
  amount: number;
  status: "planned" | "paid" | "skip";
  done?: RecurringDone;
  /** その月に登録した同じ仕入先の仕入請求書 (あれば、そちらが正) */
  purchase?: PurchaseInvoice;
}

/** 期間 (月) の定期の支払 */
export function recurringRows(db: Pick<Database, "settings" | "purchases">, fromMonth: string, toMonth: string, inScope: (storeId: StoreId) => boolean = () => true): RecurringRow[] {
  const book = recurringOf(db.settings);
  const out: RecurringRow[] = [];
  for (const it of book.items) {
    if (!inScope(it.storeId)) continue;
    for (let m = fromMonth; m <= toMonth; m = addMonths(m, 1)) {
      if (m < it.from || (it.to && m > it.to) || (monthNo(m) - monthNo(it.from)) % Math.max(1, it.every) !== 0) continue;
      const key = `${it.id}:${m}`;
      const done = book.done[key];
      // 停止した支払は、記録した月だけ残す
      if (!it.active && !done) continue;
      const purchase = it.supplierId ? db.purchases.find((p) => p.supplierId === it.supplierId && p.status !== "rejected" && (p.paidAt ?? payDateOf(p)).startsWith(m) && (p.payMethod ? p.payMethod === it.method : true)) : undefined;
      out.push({ key, item: it, month: m, date: done?.date ?? dayInMonth(m, it.day), amount: done?.amount ?? it.amount, status: done?.status ?? "planned", done, purchase });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.item.name.localeCompare(b.item.name, "ja"));
}
