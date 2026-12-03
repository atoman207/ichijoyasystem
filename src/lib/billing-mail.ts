import type { Database, Invoice } from "@/lib/db/types";

/** 請求書をまとめてメールで送るときの件名・本文のひな形 (settings の id = billing_mail。src/lib/actions/billing-today.ts) */
export const BILLING_MAIL_ID = "billing_mail";

export interface BillingMail {
  subject: string;
  body: string;
}

export const DEFAULT_BILLING_MAIL: BillingMail = {
  subject: "ご請求書 {請求番号} 株式会社一畳屋",
  body: "{お客様} 様\n\nいつもお世話になっております。株式会社一畳屋です。\nご請求書 ({請求番号} / ご請求額 {金額}) をお送りいたします。\nお支払期限: {期限}\n\nご不明な点がございましたら、お気軽にお問い合わせください。\n今後ともよろしくお願いいたします。\n\n株式会社一畳屋",
};

export function billingMail(settings: Database["settings"] | undefined): BillingMail {
  const v = (settings ?? []).find((s) => s.id === BILLING_MAIL_ID)?.value as Partial<BillingMail> | undefined;
  return { subject: typeof v?.subject === "string" && v.subject.trim() ? v.subject : DEFAULT_BILLING_MAIL.subject, body: typeof v?.body === "string" && v.body.trim() ? v.body : DEFAULT_BILLING_MAIL.body };
}

export function fillBillingMail(t: string, inv: Pick<Invoice, "number" | "total" | "dueDate" | "title">, customer: string): string {
  const d = inv.dueDate.split("-").map(Number);
  const map: Record<string, string> = { お客様: customer, 請求番号: inv.number, 金額: `¥${inv.total.toLocaleString("ja-JP")}`, 期限: `${d[0]}年${d[1]}月${d[2]}日`, 件名: inv.title ?? "" };
  return t.replace(/\{(お客様|請求番号|金額|期限|件名)\}/g, (_, k: string) => map[k]);
}
