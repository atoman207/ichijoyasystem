/**
 * 会社のメールに届いた経理のメール (経理の第 2・第 3 段階) の受け渡し
 * ------------------------------------------------------------
 * src/lib/inbound/mail.ts がメールを読み、ここで見分けて、それぞれの取り込みに渡す:
 * - paypay = PayPay の決済完了・入金のお知らせ (src/lib/cashless/mail.ts)
 * - bill = 仕入先・業者からの請求書 (PDF・写真の添付。src/lib/bills/mail.ts)
 * - bill_notice = Web で受け取る請求書 (ZAC・Bill One・Web 帳票など) の発行のお知らせ (添付なし。リンクだけ。src/lib/bills/mail.ts)
 * 見分け方の関数は import のないモジュールに置く (テストで使う)
 */

export type FinanceMailKind = "paypay" | "bill" | "bill_notice";

export interface FinanceMailLike {
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  text?: string;
  /** 添付ファイルの名前 */
  fileNames: string[];
  /** 自動送信・メールマガジン (src/lib/inbound/mail-record.ts の isBulkMail) */
  bulk: boolean;
}

export interface FinanceMailJob {
  kind: FinanceMailKind;
  /** メールの印 (mail_<UIDVALIDITY>_<UID>。同じメールを 2 回取り込まない) */
  sourceKey: string;
  receivedAt: string;
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  /** 本文 (文字) */
  text: string;
  /** 本文 (HTML) のリンク (Web で受け取る請求書のお知らせ) */
  links: string[];
  /** 添付ファイル (請求書のメールだけ。1 通まるごと読み直す) */
  files: { name: string; bytes: Buffer }[];
  /** 差出人のアドレスが仕入先に登録されていれば、その仕入先 */
  supplierId?: string;
}

/** HTML の本文からリンク (http・https) を取り出す (20 個まで) */
export function htmlLinks(html: string | undefined): string[] {
  if (!html) return [];
  const out: string[] = [];
  for (const m of html.matchAll(/href\s*=\s*["']?(https?:\/\/[^"'\s>]+)/gi)) {
    const u = m[1].replace(/&amp;/g, "&");
    if (!out.includes(u)) out.push(u);
    if (out.length >= 20) break;
  }
  return out;
}
