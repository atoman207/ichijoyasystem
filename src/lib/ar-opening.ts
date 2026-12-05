import type { Database, PaymentMethod, StoreId } from "@/lib/db/types";
import { UNCOLLECTED_LABEL, type UncollectedKind } from "@/lib/payment-status";
import { settlementsOf } from "@/lib/settlements";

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
  /** 決済会社からの入金の消込 (以前の売上の振込。src/lib/settlements.ts) から自動で作った回収。画面では消せない・入金の内訳は消込の側で数える */
  settleId?: string;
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
  /** 取込のときのコンパスの数字 (前残・当月入金・当月売上・当残)。1 つの得意先を売掛金と未収入金の行に分けたときは売掛金の行にだけ持つ */
  compass?: CompassFigures;
  /** コンパスの当残のうち、新システムの売上 (請求書・入金を新システムで管理している分) として差し引いた額 */
  systemShare?: number;
  /** 差し引いた新システムの売上の合計 (残高の時点まで) */
  systemSales?: number;
  /** 未収入金の行: コンパスの残高から分けたカード・PayPay の決済 (以前の売上。cashless_txns の ID・この行に入れた額)。決済会社からの入金の消込で自動で減る (arOpeningOf) */
  txns?: { id: string; date: string; amount: number }[];
  /** 売掛一覧の CSV の右の欄のメモ (焦げ付き・破産など) */
  note?: string;
}

export interface CompassFigures {
  prev: number;
  receipts: number;
  sales: number;
  balance: number;
}

export interface ArOpening {
  /** 残高の時点 (YYYY-MM の月末) */
  month: string;
  rows: ArOpeningRow[];
  by: string;
  at: string;
}

/**
 * 引き継いだ残高 (settings の ar_opening)。未収入金の行 (カード・PayPay の以前の売上) は、決済会社からの入金の消込 (settlements.ts の legacy) に
 * 入った取引の分を回収として足す (保存はしない = 消込を取り消せば戻る。保存されていた自動の回収は読み捨てる)
 */
export function arOpeningOf(settings: Database["settings"] | undefined): ArOpening | undefined {
  const v = (settings ?? []).find((s) => s.id === AR_OPENING_ID)?.value as Partial<ArOpening> | undefined;
  if (!v || typeof v.month !== "string" || !Array.isArray(v.rows)) return undefined;
  let settled: Map<string, { id: string; date: string; by: string; at: string }> | undefined;
  const rows = (v.rows as ArOpeningRow[])
    .filter((r) => r && typeof r.id === "string")
    .map((r) => {
      const receipts = (Array.isArray(r.receipts) ? r.receipts : []).filter((x) => x && !x.settleId);
      if (r.waiting && r.txns?.length) {
        settled ??= new Map(settlementsOf(settings).flatMap((b) => (b.legacy?.txnIds ?? []).map((t) => [t, { id: b.id, date: b.date, by: b.by, at: b.at }] as const)));
        for (const t of r.txns) {
          const b = settled.get(t.id);
          if (b) receipts.push({ id: `settle:${b.id}:${t.id}`, date: b.date, amount: t.amount, method: r.waiting === "paypay" ? "paypay" : "card", memo: "決済会社からの入金 (消込)", by: b.by, at: b.at, settleId: b.id });
        }
      }
      return { ...r, receipts };
    });
  return { month: v.month, rows, by: String(v.by ?? ""), at: String(v.at ?? "") };
}

/** 保存するときの形 (消込から自動で作った回収は入れない) */
export function arOpeningForSave(o: ArOpening): ArOpening {
  return { ...o, rows: o.rows.map((r) => ({ ...r, receipts: r.receipts.filter((x) => !x.settleId) })) };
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
export interface CompassArRow {
  code: string;
  name: string;
  kana: string;
  segment: string;
  /** 当残 */
  amount: number;
  /** 前残・当月入金・当月売上 (列があるときだけ) */
  prev?: number;
  receipts?: number;
  sales?: number;
  /** 見出しのない右の欄のメモ */
  note?: string;
}

export function parseCompassAr(rows: string[][]): { month?: string; rows: CompassArRow[]; total: number; fileTotal?: number; error?: string; settled?: CompassArRow[] } {
  const head = rows.findIndex((r) => r.some((c) => c.includes("当残")) && r.some((c) => c.includes("得意先名")));
  if (head < 0) return { rows: [], total: 0, error: "売掛一覧の見出し (得意先名・当残) が見つかりません。コンパスの売掛一覧の CSV を選んでください。" };
  const col = (f: (c: string) => boolean) => rows[head].findIndex((c) => f(c.trim()));
  const iName = col((c) => c.includes("得意先名") && !c.includes("カナ"));
  const iKana = col((c) => c.includes("カナ"));
  const iCode = col((c) => c.includes("得意先コード"));
  const iSeg = col((c) => c.includes("得意先区分"));
  const iBal = col((c) => c.includes("当残"));
  const iYm = col((c) => c.includes("対象年月"));
  const iPrev = col((c) => c.includes("前残"));
  const iRec = col((c) => c.includes("入金"));
  const iSales = col((c) => c.includes("売上") && !c.includes("区分"));
  const lastHead = rows[head].reduce((a, c, i) => (c.trim() ? i : a), -1);
  const out: CompassArRow[] = [];
  /** 当残 0 で、その月に売上・入金のあった得意先 (照合の確かめに使う。取り込まない) */
  const settled: CompassArRow[] = [];
  let month: string | undefined;
  let fileTotal: number | undefined;
  for (const r of rows.slice(head + 1)) {
    const name = (r[iName] ?? "").trim();
    const code = iCode >= 0 ? (r[iCode] ?? "").trim() : "";
    const amount = num(r[iBal]);
    if (!name && !code) continue;
    const ym = iYm >= 0 ? (r[iYm] ?? "").normalize("NFKC").match(/(\d{4})\D+(\d{1,2})/) : null;
    if (ym) month ??= `${ym[1]}-${ym[2].padStart(2, "0")}`;
    if (!amount) {
      const rec = iRec >= 0 ? num(r[iRec]) : 0;
      const sal = iSales >= 0 ? num(r[iSales]) : 0;
      if (rec || sal) settled.push({ code, name, kana: iKana >= 0 ? (r[iKana] ?? "").normalize("NFKC").trim() : "", segment: iSeg >= 0 ? (r[iSeg] ?? "").trim() : "", amount: 0, ...(iPrev >= 0 ? { prev: num(r[iPrev]) } : {}), receipts: rec, sales: sal });
      continue;
    }
    const note = r
      .slice(lastHead + 1)
      .map((c) => c.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 200);
    out.push({
      code,
      name,
      kana: iKana >= 0 ? (r[iKana] ?? "").normalize("NFKC").trim() : "",
      segment: iSeg >= 0 ? (r[iSeg] ?? "").trim() : "",
      amount,
      ...(iPrev >= 0 ? { prev: num(r[iPrev]) } : {}),
      ...(iRec >= 0 ? { receipts: num(r[iRec]) } : {}),
      ...(iSales >= 0 ? { sales: num(r[iSales]) } : {}),
      ...(note ? { note } : {}),
    });
  }
  const last = rows.at(-1);
  if (last && !last[iName]?.trim() && num(last[iBal])) fileTotal = num(last[iBal]);
  return { month, rows: out, total: out.reduce((a, r) => a + r.amount, 0), fileTotal, settled };
}
