import type { Payment, PaymentDeduction } from "@/lib/db/types";

/**
 * お客様が振込のときに請求額から差し引いた額の消込 (お客様のご指示 2026-12-07)
 * ------------------------------------------------------------
 * - 振込手数料を差し引いて振り込まれた分 = 「回収値引」(collect_discount)
 * - 振込手数料を超えて差し引かれた分 (安全協力会費として請求額の数 % など) = 「会費」(dues)
 * どちらも入金の記録 (payments) の method = other + deduction の印。お金は受け取っていないので、現金出納帳・通帳・領収書・銀行への入金には数えず、
 * 売掛金だけを減らす (会計データは 借方 回収値引の科目 / 会費の科目・貸方 売掛金 = 振替伝票。科目は 設定 → 会計)。
 * 会費の率はお客様ごとの請求の条件 (CustomerBillingTerms.duesRate = 請求額の %) に入れておくと、銀行の明細の照合で候補を出す。
 * import は型だけ (画面・サーバー・テストで共通)
 */

export const DEDUCTIONS: PaymentDeduction[] = ["collect_discount", "dues"];

export const DEDUCTION_LABEL: Record<PaymentDeduction, string> = { collect_discount: "回収値引", dues: "会費" };
export const DEDUCTION_NOTE: Record<PaymentDeduction, string> = {
  collect_discount: "振込手数料 (お客様が差し引いて振り込んだ分)",
  dues: "安全協力会費など (振込手数料を超えて差し引かれた分)",
};

export const isDeductionKind = (v: unknown): v is PaymentDeduction => v === "collect_discount" || v === "dues";

/** 差し引かれた額の消込 (お金を受け取った入金ではない) */
export const isDeduction = (p: Pick<Payment, "deduction" | "method">): boolean => p.method === "other" && isDeductionKind(p.deduction);

/** 入金の支払方法の表示 (差し引かれた額は 回収値引・会費) */
export function paymentKindLabel(p: Pick<Payment, "deduction" | "method">, methodLabel: Record<Payment["method"], string>): string {
  return isDeduction(p) ? DEDUCTION_LABEL[p.deduction!] : methodLabel[p.method];
}

/** 請求書の差し引かれた額の合計 (領収書・受け取った額の計算で除く) */
export function deductedTotal(payments: Pick<Payment, "invoiceId" | "amount" | "deduction" | "method">[], invoiceId: string): number {
  let n = 0;
  for (const p of payments) if (p.invoiceId === invoiceId && isDeduction(p)) n += p.amount;
  return n;
}

/** 会費の率 (請求額の %)。0 より大きく 10 以下、小数 2 桁まで。それ以外は undefined */
export function duesRateOf(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.normalize("NFKC").replace(/[%％\s]/g, "")) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 10) return undefined;
  return Math.round(n * 100) / 100;
}

/** 会費の額の候補 (請求額 × 率。端数の扱いが分からないので 切り捨て・四捨五入・切り上げ の 3 つ。同じ額は 1 つ) */
export function duesCandidates(total: number, rate: number): number[] {
  const x = (total * rate) / 100;
  return [...new Set([Math.floor(x), Math.round(x), Math.ceil(x)])].filter((v) => v > 0);
}

export interface DeductionAlloc {
  invoiceId: string;
  kind: PaymentDeduction;
  amount: number;
}

/**
 * 差し引かれた額を請求書に割り当てる: 請求書の並びの順に、(請求の残り − 振込の割り当て) の空きへ 回収値引 → 会費 の順に入れる。
 * 入りきらなければ undefined (請求の残りより多い)
 */
export function assignDeductions(rows: { invoiceId: string; remaining: number; alloc: number }[], amounts: Partial<Record<PaymentDeduction, number>>): DeductionAlloc[] | undefined {
  const room = rows.map((r) => ({ id: r.invoiceId, left: Math.max(0, r.remaining - r.alloc) }));
  const out: DeductionAlloc[] = [];
  for (const kind of DEDUCTIONS) {
    let need = Math.max(0, Math.round(amounts[kind] ?? 0));
    for (const r of room) {
      if (!need) break;
      const a = Math.min(r.left, need);
      if (a <= 0) continue;
      r.left -= a;
      need -= a;
      const same = out.find((x) => x.invoiceId === r.id && x.kind === kind);
      if (same) same.amount += a;
      else out.push({ invoiceId: r.id, kind, amount: a });
    }
    if (need > 0) return undefined;
  }
  return out;
}
