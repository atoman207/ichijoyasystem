import type { FinanceMailJob, FinanceMailLike } from "@/lib/finance-mail";
import type { Supplier } from "@/lib/db/types";

/**
 * 仕入先・業者からの請求書のメールと、Web で受け取る請求書 (ZAC・Bill One・Web 帳票など) の発行のお知らせ
 * (経理の第 3 段階。お客様のご要望 2026-12-01「■7」「■8」・2026-12-02「■7」)
 * (このファイルは取り込みの入口。中身は第 3 段階の請求書の受信箱で作る)
 */

/** 請求書のメール (bill) か、Web の請求書の発行のお知らせ (bill_notice) か。どちらでもなければ undefined */
export function billMailKind(m: FinanceMailLike, suppliers: Pick<Supplier, "email">[]): "bill" | "bill_notice" | undefined {
  void m;
  void suppliers;
  return undefined;
}

/** PDF の文字に請求書の言葉があるか (件名・ファイル名に言葉のないメールの PDF を確かめる) */
export function hasBillWords(text: string): boolean {
  void text;
  return false;
}

/** 取り込む (サーバーで呼ぶ) */
export async function intakeBillMail(job: FinanceMailJob): Promise<void> {
  void job;
}
