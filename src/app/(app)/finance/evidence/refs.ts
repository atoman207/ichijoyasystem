import type { Database } from "@/lib/db/types";
import type { EvidenceRef } from "@/lib/evidence/evidence";

/** 証憑のひも付け先の画面と名前 */
export function evidenceRefLink(db: Pick<Database, "payments" | "invoices" | "purchases" | "expenses" | "documents" | "orders">, r: EvidenceRef): { href?: string; label: string } {
  switch (r.type) {
    case "payment": {
      const p = db.payments.find((x) => x.id === r.id);
      const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
      return inv ? { href: `/invoices/${inv.id}`, label: r.label ?? `入金 (${inv.number})` } : { label: r.label ?? "入金 (取り消し済み)" };
    }
    case "invoice": {
      const inv = db.invoices.find((i) => i.id === r.id);
      return { href: inv ? `/invoices/${inv.id}` : undefined, label: r.label ?? (inv ? `請求書 ${inv.number}` : "請求書") };
    }
    case "purchase": {
      const p = db.purchases.find((x) => x.id === r.id);
      return { href: p ? `/purchases/${p.id}` : undefined, label: r.label ?? (p ? `仕入請求書 ${p.number}` : "仕入請求書") };
    }
    case "expense": {
      const e = db.expenses.find((x) => x.id === r.id);
      return { href: e ? `/expenses/${e.id}` : undefined, label: r.label ?? (e ? `経費 ${e.number}` : "経費 (削除済み)") };
    }
    case "order": {
      const o = db.orders.find((x) => x.id === r.id);
      return { href: o ? `/orders/${o.id}` : undefined, label: r.label ?? (o ? `受注 ${o.number}` : "受注") };
    }
    case "document":
      return { href: db.documents.some((d) => d.id === r.id) ? `/capture?doc=${r.id}` : undefined, label: r.label ?? "取込書類" };
    case "card_line":
      return { href: "/expenses/card?tab=done", label: r.label ?? "会社のカードの利用明細の行" };
    case "settlement":
      return { href: "/finance?tab=settlement", label: r.label ?? "決済会社からの入金の消込" };
    case "bank_line":
      return { href: "/finance/bank", label: r.label ?? "銀行の入出金明細の行" };
    case "bank_import":
      return { href: "/finance/bank?tab=import", label: `銀行の入出金明細の取込${r.label ? ` (${r.label})` : ""}` };
    case "bill_notice":
      return { href: "/payables/inbox?tab=notices", label: `Web で受け取る請求書のお知らせ${r.label ? ` (${r.label})` : ""}` };
    default:
      return { label: r.label ?? r.type };
  }
}
