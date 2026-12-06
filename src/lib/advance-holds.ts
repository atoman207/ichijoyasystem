import type { Database, StoreId } from "@/lib/db/types";

/**
 * 案件の前受金 (請求書の発行の前に受け取った入金。お客様のご依頼 2026-12-06「前受金」)
 * ------------------------------------------------------------
 * 入金の記録 (payments) は請求書が要る。見積・受注・請求書のまだない案件に先に振り込まれたお金は、案件 (問い合わせ・見積・受注の ID) に
 * 「前受金」として預けておき、その案件の受注の請求書を発行したときに、受け取った日のままの入金として記録する (advance-holds-apply.ts)。
 * 入金の日が売上計上日の前の月なので、記録したあとは今までどおり 前受金 → 売上計上日に売掛金へ振替 (accounting.ts)。
 * 請求書を発行するまでも、仕訳 (普通預金 / 前受金)・振替伝票の画面の「まだ売上になっていない前受金」・売掛金の月次の表・入金の内訳に入る
 * (記録したら入金の記録のほうで数え、二重にしない)。
 * settings の id = advance_holds (表は増やさない)。振込 (transfer) だけ (現金は現金出納帳で記帳するため)
 */

export const ADVANCE_HOLDS_ID = "advance_holds";

export interface AdvanceHold {
  id: string;
  /** 案件の記録 (問い合わせ inq_ / 見積 q_ / 受注 o_) の ID。案件のどの記録でもよい */
  recordId: string;
  /** 案件の番号 (画面・仕訳の摘要に出す) */
  caseNumber: string;
  customerId?: string;
  /** お客様の名前 (仮のお客様・あとで付け替えたときも仕訳の摘要が分かるように) */
  customerName: string;
  storeId: StoreId;
  /** 受け取った日 (通帳の日) */
  date: string;
  amount: number;
  method: "transfer";
  /** 通帳の振込依頼人名 */
  payer?: string;
  /** 銀行の明細の行 (結び付けた行。入金として記録したら入金の記録に結び付け直す) */
  bankLineId?: string;
  memo?: string;
  by: string;
  at: string;
  /** 入金として記録した (請求書の発行のとき) */
  paymentId?: string;
  invoiceId?: string;
  appliedAt?: string;
  /** 取り消した (誤り) */
  cancelledAt?: string;
  cancelledBy?: string;
  cancelReason?: string;
}

type Settings = Database["settings"] | undefined;
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

export function advanceHolds(settings: Settings): AdvanceHold[] {
  const v = (settings ?? []).find((s) => s.id === ADVANCE_HOLDS_ID)?.value as { list?: unknown } | undefined;
  if (!Array.isArray(v?.list)) return [];
  return (v.list as AdvanceHold[]).filter((h) => h && typeof h.id === "string" && typeof h.recordId === "string" && isDate(h.date) && h.amount > 0 && typeof h.storeId === "string");
}

/** まだ入金として記録していない・取り消していない前受金 */
export const isOpenHold = (h: Pick<AdvanceHold, "paymentId" | "cancelledAt">): boolean => !h.paymentId && !h.cancelledAt;

/** asOf の日までに受け取った、まだ入金として記録していない前受金 (店舗で絞れる) */
export function openAdvanceHolds(settings: Settings, opts: { asOf?: string; from?: string; storeId?: StoreId } = {}): AdvanceHold[] {
  return advanceHolds(settings)
    .filter((h) => isOpenHold(h) && (!opts.asOf || h.date <= opts.asOf) && (!opts.from || h.date >= opts.from) && (!opts.storeId || h.storeId === opts.storeId))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** 案件の前受金 (記録の ID の一覧 = 案件のすべての問い合わせ・見積・受注) */
export function advanceHoldsOf(settings: Settings, recordIds: string[]): AdvanceHold[] {
  const ids = new Set(recordIds);
  return advanceHolds(settings).filter((h) => ids.has(h.recordId) && !h.cancelledAt);
}

export const advanceHoldLabel = (h: Pick<AdvanceHold, "date" | "amount" | "caseNumber" | "customerName">): string =>
  `${h.customerName} 様 前受金 ${h.amount.toLocaleString("ja-JP")}円 (${h.date} 振込・案件 ${h.caseNumber})`;
