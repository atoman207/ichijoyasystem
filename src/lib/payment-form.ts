import type { PaymentVoucher } from "@/lib/db/types";

/**
 * 入金の登録のフォームの追加の項目 (商品券の種類・会計上の金額・発行元)。
 * 請求書の画面の「入金を登録」と領収書の発行 (入金も記録) で共通 (お客様のご要望 2026-11-29「■1」「■3」)
 */
export function paymentExtrasOf(formData: FormData): { voucher: PaymentVoucher } {
  const get = (k: string) => String(formData.get(k) ?? "").trim();
  const kind = get("voucherKind") === "own" ? "own" : "external";
  const bookRaw = get("voucherBook").normalize("NFKC").replace(/[,，円¥\s]/g, "");
  const book = bookRaw ? Math.round(Number(bookRaw)) : undefined;
  const voucher: PaymentVoucher = { kind, ...(kind === "own" && book !== undefined && Number.isFinite(book) ? { bookAmount: book } : {}), ...(get("voucherIssuer") ? { issuer: get("voucherIssuer").slice(0, 60) } : {}) };
  // 「現場で受け取った現金 (店舗での確認待ち)」は 2026-12-02 にやめた: 現金は現金出納帳に記帳したときに入金が確定する (src/lib/cash-expected.ts)
  return { voucher };
}
