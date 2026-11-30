import type { Database, Order, Quote } from "@/lib/db/types";
import { isBatchInvoice, liveInvoicesOfOrder } from "@/lib/billing";
import { isInquiryTitle, titleFromItems } from "@/lib/doc-title";

/**
 * 見積・受注・請求書の件名をそろえる (お客様のご要望 2026-11-30。件名の決め方は src/lib/doc-title.ts)
 * ------------------------------------------------------------
 * - 請求書の件名の初期値 = 受注の件名。受注の件名が問い合わせの要約のまま (以前の見積の初期値) なら見積の明細から作る (invoiceTitleOf)
 * - 見積の件名を変えたら、同じ件名のままの受注と、その受注 1 件の入金前の請求書の件名も変える (followTitle)。
 *   受注・請求書で別の件名にしていれば変えない (請求書の画面・売上確定の画面で直せる)
 */

/** 案件の問い合わせ (見積 → 受注の順) */
function inquiryOf(db: Pick<Database, "inquiries" | "quotes">, rec: { inquiryId?: string; quoteId?: string }) {
  const q = rec.quoteId ? db.quotes.find((x) => x.id === rec.quoteId) : undefined;
  const id = rec.inquiryId ?? q?.inquiryId;
  return id ? db.inquiries.find((i) => i.id === id) : undefined;
}

/** 見積の件名が問い合わせの要約のまま (以前の初期値) か */
export function quoteHasInquiryTitle(db: Pick<Database, "inquiries" | "quotes">, q: Quote): boolean {
  return isInquiryTitle(q.title, inquiryOf(db, q));
}

/** 請求書の件名の初期値 (受注の件名。問い合わせの要約のままなら見積の明細から) */
export function invoiceTitleOf(db: Pick<Database, "inquiries" | "quotes">, o: Order): string {
  const q = o.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
  if (o.title && !isInquiryTitle(o.title, inquiryOf(db, o))) return o.title;
  return titleFromItems(q?.items) || o.title || "工事代金";
}

/**
 * 件名を before → after に変えたとき、before のままの受注・請求書 (受注 1 件・入金前) も after にする (mutate の中で呼ぶ)。
 * 変えたものの言葉 (「受注」「請求書 INV-…」) を返す
 */
export function followTitle(db: Database, from: { quoteId?: string; orderId?: string }, before: string, after: string, now: string): string[] {
  if (!after || before === after) return [];
  const done: string[] = [];
  const orders = from.orderId ? db.orders.filter((o) => o.id === from.orderId) : db.orders.filter((o) => o.quoteId === from.quoteId && !o.deleted);
  for (const o of orders) {
    if (from.quoteId) {
      if (o.title !== before) continue;
      o.title = after;
      o.updatedAt = now;
      done.push(`受注 ${o.number}`);
    }
    for (const inv of liveInvoicesOfOrder(db.invoices, o)) {
      if (inv.status === "paid" || isBatchInvoice(inv)) continue;
      if ((inv.title ?? before) !== before) continue;
      inv.title = after;
      inv.updatedAt = now;
      done.push(`請求書 ${inv.number}`);
    }
  }
  return done;
}
