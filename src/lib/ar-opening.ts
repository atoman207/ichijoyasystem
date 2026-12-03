import type { Database, PaymentMethod, StoreId } from "@/lib/db/types";
import { UNCOLLECTED_LABEL, type UncollectedKind } from "@/lib/payment-status";

/**
 * 以前の売掛残高 (コンパスの売掛一覧の「当残」から引き継いだ分。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 移行した過去の受注は入金済みとして取り込んでいるため、コンパスに残っている売掛金 (請求書のない売掛金) はこのシステムの売掛に入っていない。
 * コンパスの売掛一覧の CSV を取り込み、お客様ごとの残高と、そのあとの回収 (現金・振込など) を残す。月の売掛一覧の前残に足す。
 * settings の id = ar_opening (表は増やさない)。ほかの計算 (請求書・入金・会計データ) は変えない。
 * コンパスはカード・PayPay などを銀行の入金日に減らしていたので、残高にはお客様の支払いが済んだ入金待ちも入っている。
 * その行は種類 (waiting) を選ぶと未収入金として扱い、売掛一覧 (決済の日の数え方) には入れず、未収入金の明細に出す (税理士事務所の回答 2026-12-03「■2」)
 */

export const AR_OPENING_ID = "ar_opening";

export interface ArOpeningReceipt {
  id: string;
  date: string;
  amount: number;
  method: PaymentMethod | "writeoff";
  memo?: string;
  by: string;
  at: string;
}

export interface ArOpeningRow {
  id: string;
  /** コンパスの得意先コード・名前 */
  code: string;
  name: string;
  kana?: string;
  segment?: string;
  customerId?: string;
  storeId?: StoreId;
  amount: number;
  /** お客様の支払いは済み、銀行への入金待ち (= 売掛金ではなく未収入金)。空 = 売掛金 */
  waiting?: UncollectedKind;
  receipts: ArOpeningReceipt[];
}

export interface ArOpening {
  /** 残高の時点 (YYYY-MM の月末) */
  month: string;
  rows: ArOpeningRow[];
  by: string;
  at: string;
}

export function arOpeningOf(settings: Database["settings"] | undefined): ArOpening | undefined {
  const v = (settings ?? []).find((s) => s.id === AR_OPENING_ID)?.value as Partial<ArOpening> | undefined;
  if (!v || typeof v.month !== "string" || !Array.isArray(v.rows)) return undefined;
  return { month: v.month, rows: (v.rows as ArOpeningRow[]).filter((r) => r && typeof r.id === "string").map((r) => ({ ...r, receipts: Array.isArray(r.receipts) ? r.receipts : [] })), by: String(v.by ?? ""), at: String(v.at ?? "") };
}

export const openingLabel = (r: Pick<ArOpeningRow, "name" | "code">): string => r.name || `得意先 ${r.code}`;
export const openingBalance = (r: ArOpeningRow, asOf = "9999-12-31"): number => r.amount - r.receipts.filter((x) => x.date <= asOf).reduce((a, x) => a + x.amount, 0);

/** 月ごとの動き (引き継いだ月より後の月だけ)。店舗を決めていない残高は、本部を含む全店舗を見るときだけ数える */
export function openingInMonth(o: ArOpening | undefined, month: string, inScope: (storeId: StoreId) => boolean): { row: ArOpeningRow; opening: number; receipts: number; closing: number }[] {
  if (!o || month <= o.month) return [];
  return o.rows
    .filter((r) => inScope(r.storeId ?? "hq"))
    .map((row) => {
      const before = row.receipts.filter((x) => x.date < `${month}-01`).reduce((a, x) => a + x.amount, 0);
      const receipts = row.receipts.filter((x) => x.date.startsWith(month)).reduce((a, x) => a + x.amount, 0);
      const opening = row.amount - before;
      return { row, opening, receipts, closing: opening - receipts };
    })
    .filter((r) => r.opening || r.receipts);
}

export const isWaitingKind = (v: string): v is UncollectedKind => Object.prototype.hasOwnProperty.call(UNCOLLECTED_LABEL, v);

/** 月末の以前の残高のうち、銀行への入金待ち (未収入金の明細に出す) */
export function openingWaiting(o: ArOpening | undefined, month: string, inScope: (storeId: StoreId) => boolean): { row: ArOpeningRow; kind: UncollectedKind; amount: number }[] {
  return openingInMonth(o, month, inScope)
    .filter((x) => x.row.waiting && x.closing !== 0)
    .map((x) => ({ row: x.row, kind: x.row.waiting!, amount: x.closing }));
}

const num = (v: string | undefined): number => {
  const n = Number((v ?? "").normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : 0;
};

/** コンパスの売掛一覧の CSV を読む (見出しの名前で列を見分ける。合計の行・当残 0 の行は除く) */
export function parseCompassAr(rows: string[][]): { month?: string; rows: { code: string; name: string; kana: string; segment: string; amount: number }[]; total: number; fileTotal?: number; error?: string } {
  const head = rows.findIndex((r) => r.some((c) => c.includes("当残")) && r.some((c) => c.includes("得意先名")));
  if (head < 0) return { rows: [], total: 0, error: "売掛一覧の見出し (得意先名・当残) が見つかりません。コンパスの売掛一覧の CSV を選んでください。" };
  const col = (f: (c: string) => boolean) => rows[head].findIndex((c) => f(c.trim()));
  const iName = col((c) => c.includes("得意先名") && !c.includes("カナ"));
  const iKana = col((c) => c.includes("カナ"));
  const iCode = col((c) => c.includes("得意先コード"));
  const iSeg = col((c) => c.includes("得意先区分"));
  const iBal = col((c) => c.includes("当残"));
  const iYm = col((c) => c.includes("対象年月"));
  const out: { code: string; name: string; kana: string; segment: string; amount: number }[] = [];
  let month: string | undefined;
  let fileTotal: number | undefined;
  for (const r of rows.slice(head + 1)) {
    const name = (r[iName] ?? "").trim();
    const code = iCode >= 0 ? (r[iCode] ?? "").trim() : "";
    const amount = num(r[iBal]);
    if (!name && !code) continue;
    const ym = iYm >= 0 ? (r[iYm] ?? "").normalize("NFKC").match(/(\d{4})\D+(\d{1,2})/) : null;
    if (ym) month ??= `${ym[1]}-${ym[2].padStart(2, "0")}`;
    if (amount) out.push({ code, name, kana: iKana >= 0 ? (r[iKana] ?? "").normalize("NFKC").trim() : "", segment: iSeg >= 0 ? (r[iSeg] ?? "").trim() : "", amount });
  }
  const last = rows.at(-1);
  if (last && !last[iName]?.trim() && num(last[iBal])) fileTotal = num(last[iBal]);
  return { month, rows: out, total: out.reduce((a, r) => a + r.amount, 0), fileTotal };
}
