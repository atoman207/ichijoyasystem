import type { Database, StoreId } from "@/lib/db/types";
import type { AccountingSettings, JournalRow, JournalSide } from "@/lib/accounting";

/**
 * 手で登録する振替伝票 (お客様のご依頼 2026-12-05「■5」)
 * ------------------------------------------------------------
 * このシステムを使い始める前 (コンパス・従来の現金出納帳) に入金処理した商品券の使用 (11 月分) は、このシステムに入金の記録がないため、
 * 従来の現金出納帳の商品券の行から 1 件ずつ登録する。仕訳 (accounting.ts の buildJournal) と振替伝票 (transfer-slips.ts) に入る。
 * 振替伝票の残高の確認 (accountMoves) には入れない (販売・換金の記録がこのシステムにないため)。
 * settings の id = manual_slips:<YYYY-MM> (表は増やさない)
 */

export const MANUAL_SLIP_PREFIX = "manual_slips:";

export interface ManualSlip {
  id: string;
  date: string;
  storeId: StoreId;
  /** own = 自社の商品券 / external = 自治体などの商品券 (発行元に換金) */
  voucher: "own" | "external";
  /** 額面 (使用した額) */
  face: number;
  /** 自社の商品券の販売した額 (空 = 額面と同じ = プレミアム分なし) */
  sold?: number;
  /** プレミアム分 (額面 − 販売した額) をあとで銀行に入金してもらう (未収入金)。false = 自社の負担 (売上値引高) */
  premiumWait?: boolean;
  customer: string;
  customerId?: string;
  memo?: string;
  by: string;
  at: string;
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

export function manualSlipsOf(settings: Database["settings"] | undefined, month: string): ManualSlip[] {
  const v = (settings ?? []).find((s) => s.id === `${MANUAL_SLIP_PREFIX}${month}`)?.value as { list?: unknown } | undefined;
  if (!Array.isArray(v?.list)) return [];
  return (v.list as ManualSlip[]).filter((x) => x && typeof x.id === "string" && isDate(x.date) && x.face > 0 && typeof x.storeId === "string");
}

/** 期間のすべて (月の行をまたいで) */
export function manualSlipsIn(settings: Database["settings"] | undefined, from: string, to: string): ManualSlip[] {
  const out: ManualSlip[] = [];
  for (const s of settings ?? []) {
    if (!s.id.startsWith(MANUAL_SLIP_PREFIX)) continue;
    const m = s.id.slice(MANUAL_SLIP_PREFIX.length);
    if (m < from.slice(0, 7) || m > to.slice(0, 7)) continue;
    for (const x of manualSlipsOf(settings, m)) if (x.date >= from && x.date <= to) out.push(x);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** 入力の確かめ (誤りの文。なければ undefined) */
export function manualSlipError(x: Pick<ManualSlip, "date" | "storeId" | "voucher" | "face" | "sold" | "customer">, stores: { id: string }[], today: string): string | undefined {
  if (!isDate(x.date) || x.date > today) return "日付を今日までの日付で入力してください。";
  if (!stores.some((s) => s.id === x.storeId)) return "店舗を選んでください。";
  if (!(x.face > 0) || !Number.isInteger(x.face)) return "額面 (使用した額) を円の整数で入力してください。";
  if (x.voucher === "own" && x.sold !== undefined && (!Number.isInteger(x.sold) || x.sold <= 0 || x.sold > x.face)) return "販売した額は 1 円以上・額面までで入力してください。";
  if (!x.customer.trim()) return "お客様のお名前を入力してください。";
  return undefined;
}

/** 仕訳の行 (振替伝票)。商品券 (額面) / 売掛金。自社の商品券でプレミアム分を自社の負担にするときは 販売した額 + プレミアム分 (売上値引高) の 2 行 */
export function manualSlipRows(m: ManualSlip, s: AccountingSettings, side: (account: string, tax: string, amount: number, storeId: StoreId) => JournalSide): JournalRow[] {
  const base = { date: m.date, kind: "receipt" as const, ref: "手入力", partner: m.customer, slip: "voucher" as const, manual: true as const };
  const memo = `${m.customer} 様 商品券 ${m.face.toLocaleString("ja-JP")}円を使用 (${m.voucher === "own" ? "自社" : "自治体など"}・以前のシステムで入金処理)${m.memo ? ` ${m.memo}` : ""}`;
  if (m.voucher === "external") return [{ ...base, memo, key: `ms:${m.id}`, debit: side(s.voucherReceivable, s.taxNone, m.face, m.storeId), credit: side(s.receivable, s.taxNone, m.face, m.storeId) }];
  const sold = m.sold ?? m.face;
  const premium = m.face - sold;
  const premiumAccount = m.premiumWait ? s.voucherReceivable : s.voucherPremium;
  if (premium <= 0 || premiumAccount === s.voucherOwn) return [{ ...base, memo, key: `ms:${m.id}`, debit: side(s.voucherOwn, s.taxNone, m.face, m.storeId), credit: side(s.receivable, s.taxNone, m.face, m.storeId) }];
  return [
    { ...base, memo, key: `ms:${m.id}`, debit: side(s.voucherOwn, s.taxNone, sold, m.storeId), credit: side(s.receivable, s.taxNone, sold, m.storeId) },
    { ...base, memo: `${m.customer} 様 商品券のプレミアム分${m.premiumWait ? " (入金待ち)" : " (自社の負担)"}`, key: `ms:${m.id}:premium`, debit: side(premiumAccount, s.taxNone, premium, m.storeId), credit: side(s.receivable, s.taxNone, premium, m.storeId) },
  ];
}
