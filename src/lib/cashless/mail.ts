import type { FinanceMailJob, FinanceMailLike } from "@/lib/finance-mail";

/**
 * PayPay の決済完了・入金のお知らせのメール (経理の第 2 段階。お客様のご要望 2026-12-01「■3」)
 * (このファイルは取り込みの入口。中身は第 2 段階の PayPay・カードの照合で作る)
 */

/** PayPay の決済・入金のメールか */
export function isPayPayMail(m: FinanceMailLike): boolean {
  void m;
  return false;
}

/** 取り込む (サーバーで呼ぶ) */
export async function intakePayPayMail(job: FinanceMailJob): Promise<void> {
  void job;
}
