import type { AppSetting, StoreId } from "@/lib/db/types";

/**
 * 金種表 (お客様のご要望 2026-11-29「■1 現金の入金処理と金種管理」: 金種も現金出納帳の画面で管理)
 * ------------------------------------------------------------
 * 店舗の手元の現金を金種ごとに数えた記録 (settings の id = cash_counts。店舗 → 日付 → 記録)。
 * 数えた合計と、その日の現金出納帳の残高 (帳簿) を比べ、差を出す。帳簿は変えない (差があれば理由を確かめて出納帳を直す)
 * import は型だけ (画面・サーバー・テストで共通)
 */

export const CASH_COUNT_ID = "cash_counts";

/** 金種 (円) */
export const DENOMINATIONS = [10000, 5000, 2000, 1000, 500, 100, 50, 10, 5, 1] as const;
export type Denomination = (typeof DENOMINATIONS)[number];

export const denominationLabel = (d: number) => (d >= 1000 ? `${d.toLocaleString("ja-JP")}円札` : `${d}円玉`);

/**
 * 金種表の入力欄の並び (お客様のご要望 2026-12-01「■2」: 2,000円札はほとんど使わないので一番右下 = 最後)。
 * 5 列 (広い画面) でも 2 列 (狭い画面) でも最後の欄が右下になる。Enter キーで次の欄へ移る順番もこの並び
 */
export const DENOMINATION_INPUT_ORDER: readonly Denomination[] = [10000, 5000, 1000, 500, 100, 50, 10, 5, 1, 2000];

/** 入力欄の文字 (全角数字・「枚」・カンマも可) から枚数。読めない・負の値は 0 */
export function countOf(text: string | undefined | null): number {
  const n = Math.floor(Number(String(text ?? "").normalize("NFKC").replace(/[,，枚\s]/g, "") || "0"));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 1_000_000) : 0;
}

/** 数えた現金と帳簿の残高の比べ方 (diff = 数えた現金 − 帳簿。+ = 現金が多い / − = 現金が少ない) */
export function countVerdict(total: number, book: number): { state: "match" | "over" | "short"; diff: number } {
  const diff = total - book;
  return { state: diff === 0 ? "match" : diff > 0 ? "over" : "short", diff };
}

/** 日ごとの出納の増減 ([日付, その日の入金 − 出金]、日付順) から、その日までの帳簿の残高 */
export function bookOn(deltas: readonly (readonly [string, number])[], date: string): number {
  let sum = 0;
  for (const [d, v] of deltas) if (d <= date) sum += v;
  return sum;
}

export interface CashCount {
  date: string;
  /** 金種 → 枚数 */
  counts: Partial<Record<Denomination, number>>;
  total: number;
  /** 数えたときの帳簿の残高 (その日までの現金出納帳) */
  book: number;
  note?: string;
  by: string;
  at: string;
}

export type CashCountStore = Partial<Record<StoreId, Record<string, CashCount>>>;

/** 枚数から合計 */
export function countTotal(counts: Partial<Record<Denomination, number>>): number {
  return DENOMINATIONS.reduce((a, d) => a + d * Math.max(0, Math.floor(counts[d] ?? 0)), 0);
}

/** フォームの値 (枚数の文字) から枚数。数字でない・負の値は 0 */
export function parseCounts(get: (name: string) => string): Partial<Record<Denomination, number>> {
  const out: Partial<Record<Denomination, number>> = {};
  for (const d of DENOMINATIONS) {
    const n = countOf(get(`d${d}`));
    if (n > 0) out[d] = n;
  }
  return out;
}

export function cashCountsOf(settings: AppSetting[] | undefined): CashCountStore {
  const v = (settings ?? []).find((s) => s.id === CASH_COUNT_ID)?.value;
  return v && typeof v === "object" ? (v as CashCountStore) : {};
}

/** 店舗のいちばん新しい記録 (until の日まで) */
export function latestCount(store: CashCountStore, storeId: StoreId, until: string): CashCount | undefined {
  const list = Object.values(store[storeId] ?? {}).filter((c) => c.date <= until);
  return list.sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at))[0];
}

/** 新しい記録を入れた保存の値 (1 店舗 1 日 1 件。古い記録は 400 日を過ぎたら消す) */
export function withCount(store: CashCountStore, storeId: StoreId, c: CashCount, today: string): CashCountStore {
  const keep = (d: string) => d >= addDaysKey(today, -400);
  const mine = Object.fromEntries(Object.entries(store[storeId] ?? {}).filter(([d]) => keep(d)));
  return { ...store, [storeId]: { ...mine, [c.date]: c } };
}

function addDaysKey(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
