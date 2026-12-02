import type { Invoice, Order, Payment, PaymentMethod } from "@/lib/db/types";

/**
 * 入金の状況 (お客様のご要望 2026-11-29「■1 支払方法・入金管理・領収書発行」)
 * ------------------------------------------------------------
 * 入金の記録 (payments) 1 件ごとの状況と、案件 (受注) の支払予定・実際の支払方法・方法ごとの金額・入金状況のまとめ。
 * 人が入れるのは 入金の記録 (方法・金額)・決済会社からの入金の確認 (settledOn)・商品券の換金 (settledOn)・現金の店舗での確認 (depositedAt) だけで、
 * 前受金と充当は売上計上日 (= 施工完了日) から自動で決まる (受注の売上計上日より前の入金 = 前受金、売上計上日に充当)
 * import は型だけ (画面・サーバー・テストで共通)
 */

export type PaymentStateKey =
  | "unpaid"
  | "cash_held"
  | "cash_in"
  | "bank"
  | "settle_wait"
  | "settled"
  | "voucher_wait"
  | "voucher_redeemed"
  | "voucher_own"
  | "premium_wait"
  | "premium_in"
  | "other";

export const PAYMENT_STATE: Record<PaymentStateKey, { label: string; tone: "neutral" | "info" | "accent" | "warn" | "good" | "critical"; done: boolean }> = {
  unpaid: { label: "お客様からの支払いがまだ", tone: "critical", done: false },
  cash_held: { label: "現金を受領 (店舗での確認待ち)", tone: "warn", done: false },
  cash_in: { label: "現金 入金済み (現金出納帳に記帳)", tone: "good", done: true },
  bank: { label: "銀行振込 入金確認済み", tone: "good", done: true },
  settle_wait: { label: "決済完了・決済会社からの入金待ち", tone: "warn", done: false },
  settled: { label: "決済会社からの入金も完了", tone: "good", done: true },
  voucher_wait: { label: "商品券を受領・換金待ち", tone: "warn", done: false },
  voucher_redeemed: { label: "商品券の換金も完了", tone: "good", done: true },
  voucher_own: { label: "自社の商品券を受領 (換金なし)", tone: "good", done: true },
  premium_wait: { label: "自社の商品券を受領・プレミアム分の入金待ち", tone: "warn", done: false },
  premium_in: { label: "自社の商品券・プレミアム分の入金も完了", tone: "good", done: true },
  other: { label: "その他の方法で入金", tone: "neutral", done: true },
};

/** 会計上の金額 (自社の商品券は販売した額。ほかは入金額) */
export const bookAmountOf = (p: Pick<Payment, "amount" | "method" | "voucher">): number =>
  p.method === "voucher" && p.voucher?.kind === "own" && typeof p.voucher.bookAmount === "number" && p.voucher.bookAmount >= 0 && p.voucher.bookAmount <= p.amount ? p.voucher.bookAmount : p.amount;

/** 自社の商品券のプレミアム分 (額面 − 販売した額) が後日、銀行口座に入金される額 (お客様のご説明 2026-12-02「■5」)。なければ 0 */
export const premiumWaitOf = (p: Pick<Payment, "amount" | "method" | "voucher">): number => (p.method === "voucher" && p.voucher?.kind === "own" && p.voucher.premiumWait ? Math.max(0, p.amount - bookAmountOf(p)) : 0);

/**
 * 未収入金の種類 (お客様からの支払いは済み、お金があとで銀行口座に入るもの。お客様のご要望 2026-12-02「■6」「■7」):
 * card = カード (決済会社) / paypay = 電子決済 / voucher = 自治体などの商品券 (換金) / premium = 自社の商品券のプレミアム分。なければ undefined
 */
export type UncollectedKind = "card" | "paypay" | "voucher" | "premium";
export const UNCOLLECTED_LABEL: Record<UncollectedKind, string> = { card: "カード", paypay: "電子決済 (PayPay など)", voucher: "商品券 (換金)", premium: "商品券のプレミアム分" };
export function uncollectedKind(p: Pick<Payment, "amount" | "method" | "voucher">): UncollectedKind | undefined {
  if (p.method === "card") return "card";
  if (p.method === "paypay") return "paypay";
  if (p.method === "voucher") return p.voucher?.kind === "own" ? (premiumWaitOf(p) > 0 ? "premium" : undefined) : "voucher";
  return undefined;
}
/** 未収入金として待つ額 (カード・電子決済・自治体などの商品券は入金額。自社の商品券はプレミアム分だけ) */
export const uncollectedAmount = (p: Pick<Payment, "amount" | "method" | "voucher">): number => (uncollectedKind(p) === "premium" ? premiumWaitOf(p) : uncollectedKind(p) ? p.amount : 0);

/** カード・電子決済・自治体などの商品券・自社の商品券のプレミアム分 = あとで決済会社・発行元からの入金 (換金) を確かめる */
export const isDeferredPayment = (p: Pick<Payment, "amount" | "method" | "voucher">): boolean => Boolean(uncollectedKind(p));

/** 決済会社からの入金・商品券の換金を待っている */
export const awaitsSettlement = (p: Pick<Payment, "amount" | "method" | "voucher" | "settledOn">): boolean => isDeferredPayment(p) && !p.settledOn;

/** 現場で受け取り、まだ店舗で確認していない現金 */
export const awaitsDeposit = (p: Pick<Payment, "method" | "heldBy" | "depositedAt">): boolean => p.method === "cash" && Boolean(p.heldBy) && !p.depositedAt;

/**
 * お客様の支払いは済んだが、お金がまだ会社の口座・店舗の手元に届いていない入金のまとめ (請求書・受注の状態の表示)。
 * 請求書・受注の状態「入金済」は「お客様からの支払いが済んだ」(売掛金がなくなった) という意味のため、カード・電子決済の決済会社からの入金・
 * 自治体などの商品券の換金・現場で受け取った現金の店舗での確認が済むまでは「カード決済済・入金待ち」などと出す
 * (お客様のご連絡 2026-12-01「■2」: カード払いの案件が入金管理の画面で「入金済み」と出ていた)。待っている入金がなければ undefined
 */
export function receiptWait(payments: Pick<Payment, "amount" | "method" | "voucher" | "settledOn" | "heldBy" | "depositedAt">[]): { label: string; tone: "warn" } | undefined {
  const p = payments.find((x) => awaitsSettlement(x) || awaitsDeposit(x));
  if (!p) return undefined;
  const label = p.method === "card" ? "カード決済済・入金待ち" : p.method === "paypay" ? "電子決済済・入金待ち" : p.method === "voucher" ? (p.voucher?.kind === "own" ? "商品券受領・プレミアム分の入金待ち" : "商品券受領・換金待ち") : "現金受領・店舗確認待ち";
  return { label, tone: "warn" };
}

export function paymentState(p: Pick<Payment, "amount" | "method" | "voucher" | "settledOn" | "heldBy" | "depositedAt">): PaymentStateKey {
  switch (p.method) {
    case "cash":
      return awaitsDeposit(p) ? "cash_held" : "cash_in";
    case "transfer":
      return "bank";
    case "card":
    case "paypay":
      return p.settledOn ? "settled" : "settle_wait";
    case "voucher":
      if (p.voucher?.kind === "own") return premiumWaitOf(p) > 0 ? (p.settledOn ? "premium_in" : "premium_wait") : "voucher_own";
      return p.settledOn ? "voucher_redeemed" : "voucher_wait";
    default:
      return "other";
  }
}

/**
 * 前受金: 売上計上日 (施工完了日) より前の入金 (まだ売上計上していない案件への入金を含む)。
 * 売上計上日に売上 (売掛金) へ充当する (会計データの振替。src/lib/accounting.ts)
 */
export function advanceState(p: Pick<Payment, "date">, salesDate: string | undefined): "none" | "advance" | "applied" {
  if (!salesDate) return "advance";
  return p.date < salesDate ? "applied" : "none";
}

export const PAYMENT_METHOD_SHORT: Record<PaymentMethod, string> = { cash: "現金", transfer: "振込", card: "カード", paypay: "電子決済", voucher: "商品券", other: "その他" };

export interface PaymentLine {
  payment: Payment;
  state: PaymentStateKey;
  label: string;
  /** 前受金 (売上計上の前の入金) */
  advance: "none" | "advance" | "applied";
  /** 会計上の金額 (自社の商品券のプレミアム分を除く) */
  bookAmount: number;
}

export interface CasePayments {
  /** 施工完了前の支払予定方法 (手書き見積書・現場の情報の「支払い方法」、なければ受注の入金の予定方法) */
  planned: string[];
  /** 請求額 (有効な請求書の合計。請求書がなければ受注の金額) */
  billed: number;
  paid: number;
  remaining: number;
  /** 実際の支払方法ごとの金額 */
  byMethod: { method: PaymentMethod; label: string; amount: number }[];
  lines: PaymentLine[];
  /** 案件の入金の状況 (いちばん手前の段階。全部済めば「入金完了」) */
  overall: { label: string; tone: (typeof PAYMENT_STATE)[PaymentStateKey]["tone"] };
}

/** 案件 (受注) の入金のまとめ。invoices = その受注の有効な請求書、payments = その請求書の入金、receiptCash = 領収書を発行したがまだ記帳していない現金 (receipts.ts の pendingReceiptCash の合計) */
export function casePayments(o: Pick<Order, "total" | "salesDate" | "plannedPayment" | "status">, invoices: Pick<Invoice, "id" | "total" | "status">[], payments: Payment[], planned: string[], receiptCash = 0): CasePayments {
  const live = invoices.filter((i) => i.status !== "void");
  const billed = live.length ? live.reduce((a, i) => a + i.total, 0) : o.total;
  const ids = new Set(live.map((i) => i.id));
  const mine = payments.filter((p) => ids.has(p.invoiceId)).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
  const paid = mine.reduce((a, p) => a + p.amount, 0);
  const remaining = Math.max(0, billed - paid);
  const by = new Map<PaymentMethod, number>();
  for (const p of mine) by.set(p.method, (by.get(p.method) ?? 0) + p.amount);
  const lines: PaymentLine[] = mine.map((p) => {
    const state = paymentState(p);
    const advance = advanceState(p, o.salesDate);
    return { payment: p, state, label: PAYMENT_STATE[state].label, advance, bookAmount: bookAmountOf(p) };
  });
  const pending = lines.find((l) => !PAYMENT_STATE[l.state].done);
  const advanceOpen = lines.some((l) => l.advance === "advance");
  // 領収書を発行した現金でまだ現金出納帳に記帳していない額 (receiptCash)。現金は記帳で入金が確定する (お客様のご要望 2026-12-02「■2」)
  const cashWait = !pending && remaining > 0 && receiptCash > 0 ? { label: `現金 ¥${Math.min(receiptCash, remaining).toLocaleString("ja-JP")} は入金予定 (領収書を発行済み・現金出納帳への記帳待ち)`, tone: "warn" as const } : undefined;
  const overall =
    o.status === "cancelled"
      ? { label: "キャンセル", tone: "neutral" as const }
      : cashWait
        ? cashWait
      : !mine.length
        ? remaining > 0
          ? { label: PAYMENT_STATE.unpaid.label, tone: PAYMENT_STATE.unpaid.tone }
          : { label: "請求なし", tone: "neutral" as const }
        : pending
          ? { label: pending.label, tone: PAYMENT_STATE[pending.state].tone }
          : remaining > 0
            ? { label: `一部入金 (残り ¥${remaining.toLocaleString("ja-JP")})`, tone: "warn" as const }
            : advanceOpen
              ? { label: "前受金を受領・売上への充当待ち (施工完了で充当)", tone: "info" as const }
              : { label: lines.some((l) => l.advance === "applied") ? "入金完了 (前受金は売上に充当済み)" : "入金完了", tone: "good" as const };
  return {
    planned,
    billed,
    paid,
    remaining,
    byMethod: [...by.entries()].map(([method, amount]) => ({ method, label: PAYMENT_METHOD_SHORT[method], amount })),
    lines,
    overall,
  };
}
