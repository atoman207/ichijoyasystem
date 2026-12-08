import type { FinanceMailJob, FinanceMailLike } from "@/lib/finance-mail";
import type { Supplier } from "@/lib/db/types";
import { billMailKind as kindOf, hasBillWords as billWords } from "./mail-kind";

/**
 * 仕入先・業者からの請求書のメールと、Web で受け取る請求書 (ZAC・Bill One・Web 帳票など) の発行のお知らせ
 * (経理の第 3 段階。お客様のご要望 2026-12-01「■7」「■8」・2026-12-02「■7」)
 * - 見分け方は mail-kind.ts (import のないモジュール。テストで使う)
 * - bill = 添付の PDF・写真を請求書の受信箱に取り込み (src/lib/bills/intake.ts の intakeBill)、AI のキーがあれば順に読み取る
 * - bill_notice = お知らせを「取得が必要な請求書」に記録する (リンク・差出人・件名。本文は証憑)
 */

/** 請求書のメール (bill) か、Web の請求書の発行のお知らせ (bill_notice) か。どちらでもなければ undefined */
export function billMailKind(m: FinanceMailLike, suppliers: (Pick<Supplier, "email"> & Partial<Pick<Supplier, "kind" | "active" | "id" | "payProfile">>)[]): "bill" | "bill_notice" | undefined {
  return kindOf(m, suppliers);
}

/** PDF の文字に請求書の言葉があるか (件名・ファイル名に言葉のないメールの PDF を確かめる) */
export function hasBillWords(text: string): boolean {
  return billWords(text);
}

/** 取り込む (サーバーで呼ぶ) */
export async function intakeBillMail(job: FinanceMailJob): Promise<void> {
  const { intakeBill, intakeBillNotice, readBillsLater, sniffBill } = await import("./intake");
  const files = job.files.filter((f) => sniffBill(f.bytes));
  // 差出人のドメインの DMARC の確認に失敗したメール (なりすましの強い印): 記録はするが、差出人のアドレスで仕入先を決めない・リンクを開けない
  // (DKIM・SPF のない小さな会社のメールは fail でも DMARC の失敗ではないので、今までどおり)
  const spoofed = job.auth?.result === "fail" && job.auth.dmarcFail ? job.auth.reason : undefined;
  const supplierId = spoofed ? undefined : job.supplierId;
  if (job.kind === "bill" && files.length) {
    const r = await intakeBill({ via: "mail", sourceKey: job.sourceKey, receivedAt: job.receivedAt, from: job.fromName || job.fromAddress, fromAddress: job.fromAddress, subject: job.subject, body: job.text.slice(0, 4000), links: job.links, supplierId, supplierBy: supplierId ? "email" : undefined, ...(spoofed ? { spoofed } : {}), files });
    if (r.skipped.length) console.warn("[bills] mail files skipped:", job.sourceKey, r.skipped.join(" / "));
    readBillsLater(r.ids);
    if (r.ids.length || r.existing.length) return;
  }
  // 添付のないお知らせ (と、添付を取り込めなかった請求書のメール: 取得が必要な一覧で確かめる)
  await intakeBillNotice({ sourceKey: job.sourceKey, receivedAt: job.receivedAt, fromAddress: job.fromAddress, fromName: job.fromName, subject: job.subject, text: job.text, links: job.links, supplierId, ...(spoofed ? { spoofed } : {}) });
}
