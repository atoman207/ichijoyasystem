import type { CashEntry, CashSource, Database, StoreId } from "@/lib/db/types";
import { newId, nextNumber, nowIso } from "@/lib/db/store";

/**
 * 現金出納帳 (店舗ごとの手元現金)
 * ------------------------------------------------------------
 * - 手入力の入出金 (銀行預入・小口現金の補充など) と、次の操作からの自動の記帳を 1 つの帳簿にまとめる
 *   ・入金の登録で「現金」を選んだとき (請求・入金の画面、受注の画面の集金) → 入金
 *   ・経費の精算で、支払方法が「現金」の経費を精算済みにしたとき → 出金
 *   ・仕入請求書の支払完了で「現金」を選んだとき → 出金
 * - 残高は「繰越 (期首の残高)」を含む入金の合計 − 出金の合計。日付順 (同じ日は繰越 → 登録順) に積み上げる
 * - 繰越 (source = opening) は帳簿の起点: その日の始まりの手元現金。繰越の日より前の記帳 (帳簿を始める前に記録した現金の入金など) は
 *   繰越の額に含まれているので残高に数えない (お客様のご連絡 2026-12-01「■1」: 合志店で 11/28 の現金の入金が「前月からの繰越」に入り、
 *   スプレッドシートの繰越を登録すると二重になっていた)。繰越のない店舗はすべての記帳を数える
 * - 自動で記帳した行は元の記録 (sourceId) と結び付け、同じ記録から 2 回記帳しない
 */

/** 自動の記帳 (元の記録 1 件につき 1 行。すでにあれば何もしない) */
export function postCash(
  db: Database,
  e: { storeId: StoreId; date: string; direction: "in" | "out"; amount: number; account: string; counterparty?: string; description: string; source: Exclude<CashSource, "manual" | "opening">; sourceId: string; userId: string },
): CashEntry | undefined {
  if (!(e.amount > 0)) return undefined;
  if (db.cashEntries.some((c) => c.source === e.source && c.sourceId === e.sourceId)) return undefined;
  const now = nowIso();
  const entry: CashEntry = {
    id: newId("cash"),
    number: nextNumber(db, "CASH", db.cashEntries, e.date),
    storeId: e.storeId,
    date: e.date,
    direction: e.direction,
    amount: Math.round(e.amount),
    account: e.account,
    counterparty: e.counterparty || undefined,
    description: e.description,
    source: e.source,
    sourceId: e.sourceId,
    recordedBy: e.userId,
    createdAt: now,
    updatedAt: now,
  };
  db.cashEntries.push(entry);
  return entry;
}

export const signed = (c: Pick<CashEntry, "direction" | "amount">) => (c.direction === "in" ? c.amount : -c.amount);

/** 日付順 (同じ日は繰越 → 登録順。繰越はその日の始まりの手元現金のため) */
export function sortCash(rows: CashEntry[]): CashEntry[] {
  const first = (c: CashEntry) => (c.source === "opening" ? 0 : 1);
  return [...rows].sort((a, b) => a.date.localeCompare(b.date) || first(a) - first(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** 店舗の帳簿の起点 (繰越の日)。繰越がなければ undefined (すべての記帳を数える) */
export function bookStartOf(entries: Pick<CashEntry, "storeId" | "source" | "date">[], storeId: StoreId): string | undefined {
  let start: string | undefined;
  for (const c of entries) if (c.storeId === storeId && c.source === "opening" && (!start || c.date < start)) start = c.date;
  return start;
}

/** 残高に数える記帳か (繰越の日より前の記帳は繰越の額に含まれているので数えない) */
export const inBook = (c: Pick<CashEntry, "date">, start: string | undefined): boolean => !start || c.date >= start;

export interface CashMonth {
  /** 前月からの繰越 (月初の残高) */
  opening: number;
  totalIn: number;
  totalOut: number;
  closing: number;
  /** 帳簿の起点 (繰越の日)。なければ undefined */
  start?: string;
  /** 月内の行と、その行の後の残高 (beforeStart = 繰越の日より前の記帳。残高・合計に数えない) */
  rows: { entry: CashEntry; balance: number; beforeStart?: boolean }[];
  /** 科目別の合計 (入金・出金) */
  byAccount: { account: string; in: number; out: number }[];
}

/** 店舗の 1 か月分の現金出納帳 (month = YYYY-MM) */
export function cashMonth(entries: CashEntry[], storeId: StoreId, month: string): CashMonth {
  const mine = sortCash(entries.filter((c) => c.storeId === storeId));
  const start = bookStartOf(mine, storeId);
  const opening = mine.filter((c) => c.date < `${month}-01` && inBook(c, start)).reduce((a, c) => a + signed(c), 0);
  let balance = opening;
  const rows: CashMonth["rows"] = [];
  const acc = new Map<string, { in: number; out: number }>();
  for (const c of mine) {
    if (!c.date.startsWith(month)) continue;
    if (!inBook(c, start)) {
      rows.push({ entry: c, balance, beforeStart: true });
      continue;
    }
    balance += signed(c);
    rows.push({ entry: c, balance });
    const a = acc.get(c.account) ?? { in: 0, out: 0 };
    if (c.direction === "in") a.in += c.amount;
    else a.out += c.amount;
    acc.set(c.account, a);
  }
  const counted = rows.filter((r) => !r.beforeStart);
  const totalIn = counted.filter((r) => r.entry.direction === "in").reduce((a, r) => a + r.entry.amount, 0);
  const totalOut = counted.filter((r) => r.entry.direction === "out").reduce((a, r) => a + r.entry.amount, 0);
  return {
    opening,
    totalIn,
    totalOut,
    closing: opening + totalIn - totalOut,
    start,
    rows,
    byAccount: [...acc.entries()].map(([account, v]) => ({ account, ...v })).sort((a, b) => b.in + b.out - (a.in + a.out)),
  };
}

/** 店舗の現在の残高 (今日までの記帳。繰越の日より前の記帳は数えない) */
export function cashBalance(entries: CashEntry[], storeId: StoreId, until: string): number {
  const start = bookStartOf(entries, storeId);
  return entries.filter((c) => c.storeId === storeId && c.date <= until && inBook(c, start)).reduce((a, c) => a + signed(c), 0);
}
