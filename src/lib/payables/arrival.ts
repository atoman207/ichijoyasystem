import type { Database, PurchaseInvoice, Supplier } from "@/lib/db/types";
import { isActiveSupplier } from "@/lib/suppliers";
import { addMonths } from "@/lib/payables/recurring";
import { arrivedBills, type ArrivedBill } from "@/lib/bills/inbox";

/**
 * 請求書の到着チェック (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 毎月 (2 か月ごと) 請求書が届く仕入先を、対象の月 (取引の月) ごとに並べ、登録済み / 未着 / まだ届く前 / 取引なし / 確認済み を付ける。
 * - 登録済み = 対象の月の仕入請求書がある (請求日が翌月の 1〜10 日の請求書は前の月の分。billMonth)
 * - 未着 = いつもの到着の日 (翌月の arriveDay 日。既定 10 日) を過ぎても登録がない
 * - 届いた (未登録) = 請求書の受信箱に届いて、まだ仕入請求書に登録していない (Web の請求書のお知らせで取得が必要なものも。src/lib/bills/inbox.ts)
 * - 人が「取引なし」「確認済み (請求書は届かない・別の形で確認した)」を付けられる (settings の id = bill_arrival:<YYYY-MM>)
 */

export const ARRIVAL_PREFIX = "bill_arrival:";
export const DEFAULT_ARRIVE_DAY = 10;

export interface ArrivalMark {
  status: "none" | "confirmed";
  note?: string;
  by: string;
  at: string;
}

export function arrivalMarks(settings: Database["settings"] | undefined, month: string): Record<string, ArrivalMark> {
  const v = (settings ?? []).find((s) => s.id === `${ARRIVAL_PREFIX}${month}`)?.value as { marks?: Record<string, ArrivalMark> } | undefined;
  return v?.marks && typeof v.marks === "object" ? v.marks : {};
}

export type ArrivalState = "registered" | "arrived" | "missing" | "waiting" | "none" | "confirmed";
export const ARRIVAL_STATE: Record<ArrivalState, { label: string; tone: "good" | "critical" | "neutral" | "info" }> = {
  registered: { label: "登録済み", tone: "good" },
  arrived: { label: "届いた (未登録)", tone: "info" },
  missing: { label: "未着", tone: "critical" },
  waiting: { label: "到着前", tone: "neutral" },
  none: { label: "取引なし", tone: "neutral" },
  confirmed: { label: "確認済み", tone: "info" },
};

export interface ArrivalRow {
  supplier: Supplier;
  state: ArrivalState;
  /** 届くはずの日 */
  expected: string;
  purchases: PurchaseInvoice[];
  mark?: ArrivalMark;
  /** 受信箱に届いて未登録の請求書・取得が必要な Web の請求書 */
  arrived?: ArrivedBill[];
  /** 前の月の金額 (比べる目安) */
  lastAmount?: number;
}

/** その月に請求書が届くはずの仕入先か */
export function expectsBill(s: Supplier, month: string): boolean {
  if (!isActiveSupplier(s)) return false;
  const c = s.payProfile?.cycle;
  if (c === "monthly") return true;
  if (c === "bimonthly") return (Number(month.slice(5, 7)) - (s.payProfile?.baseMonth ?? 1) + 12) % 2 === 0;
  return false;
}

/** 請求書の対象の月: 請求日が 1〜10 日のものは前の月の分 (月末締めの請求書が翌月の初めの日付で届くため)、ほかは請求日の月 */
export function billMonth(p: Pick<PurchaseInvoice, "invoiceDate">): string {
  const m = p.invoiceDate.slice(0, 7);
  return Number(p.invoiceDate.slice(8, 10)) <= 10 ? addMonths(m, -1) : m;
}

/** 対象の月の仕入請求書 (1 枚の請求書は 1 つの月にだけ数える) */
export function billsOfMonth(purchases: PurchaseInvoice[], supplierId: string, month: string): PurchaseInvoice[] {
  return purchases.filter((p) => p.supplierId === supplierId && p.status !== "rejected" && billMonth(p) === month);
}

export function arrivalRows(db: Pick<Database, "suppliers" | "purchases" | "settings"> & Partial<Pick<Database, "documents">>, month: string, today: string): ArrivalRow[] {
  const marks = arrivalMarks(db.settings, month);
  const prev = addMonths(month, -1);
  const out: ArrivalRow[] = [];
  for (const s of db.suppliers) {
    const mark = marks[s.id];
    if (!expectsBill(s, month) && !mark) continue;
    const purchases = billsOfMonth(db.purchases, s.id, month);
    const day = Math.min(31, s.payProfile?.arriveDay ?? DEFAULT_ARRIVE_DAY);
    const next = addMonths(month, 1);
    const last = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5, 7)), 0)).getUTCDate();
    const expected = `${next}-${String(Math.min(day, last)).padStart(2, "0")}`;
    const arrived = arrivedBills({ documents: db.documents ?? [], settings: db.settings }, s.id).filter((a) => billMonth({ invoiceDate: a.date }) === month);
    const state: ArrivalState = purchases.length ? "registered" : arrived.length ? "arrived" : mark ? mark.status : today > expected ? "missing" : "waiting";
    const before = billsOfMonth(db.purchases, s.id, prev);
    out.push({ supplier: s, state, expected, purchases, mark, ...(arrived.length ? { arrived } : {}), lastAmount: before.length ? before.reduce((a, p) => a + p.amount, 0) : undefined });
  }
  const rank: Record<ArrivalState, number> = { missing: 0, arrived: 1, waiting: 2, registered: 3, confirmed: 4, none: 5 };
  return out.sort((a, b) => rank[a.state] - rank[b.state] || a.expected.localeCompare(b.expected) || a.supplier.name.localeCompare(b.supplier.name, "ja"));
}

/** お知らせ・月末の確認に出す未着 (先月と先々月) */
export function missingBills(db: Pick<Database, "suppliers" | "purchases" | "settings"> & Partial<Pick<Database, "documents">>, today: string): { month: string; row: ArrivalRow }[] {
  const m = today.slice(0, 7);
  return [addMonths(m, -2), addMonths(m, -1)].flatMap((month) => arrivalRows(db, month, today).filter((r) => r.state === "missing").map((row) => ({ month, row })));
}

/** 仕入先の「いつもの請求の時期」の候補 (過去 6 か月のうち 4 か月以上に請求書がある仕入先 = 毎月) */
export function suggestMonthly(db: Pick<Database, "suppliers" | "purchases">, month: string): Supplier[] {
  const months = Array.from({ length: 6 }, (_, i) => addMonths(month, -1 - i));
  return db.suppliers.filter((s) => isActiveSupplier(s) && !s.payProfile?.cycle && months.filter((m) => db.purchases.some((p) => p.supplierId === s.id && p.status !== "rejected" && billMonth(p) === m)).length >= 4);
}
