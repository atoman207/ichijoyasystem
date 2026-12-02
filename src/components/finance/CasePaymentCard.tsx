import Link from "@/components/ui/Link";
import { Wallet } from "lucide-react";
import type { Database, Order } from "@/lib/db/types";
import { Card, CardHeader } from "@/components/ui";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { paymentMethodsOf } from "@/lib/site-info";
import { PLANNED_PAYMENT_LABEL } from "@/lib/case-status";
import { PAYMENT_STATE, casePayments } from "@/lib/payment-status";
import { pendingReceiptCash } from "@/lib/receipts";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { fmtDate, yen } from "@/lib/format";

const TONE: Record<string, string> = {
  good: "bg-good-soft text-good-ink",
  warn: "bg-warn-soft text-warn-ink",
  critical: "bg-critical-soft text-critical-ink",
  info: "bg-info-soft text-info-ink",
  accent: "bg-accent-soft text-accent-ink",
  neutral: "bg-subtle text-ink-2",
};

/** 受注の支払予定方法 (手書き見積書・現場の情報の「支払い方法」→ 受注の入金の予定方法) */
export function plannedMethodsOf(db: Database, o: Order): string[] {
  const quote = o.quoteId ? db.quotes.find((q) => q.id === o.quoteId) : undefined;
  const fromSite = paymentMethodsOf(o.siteInfo).length ? paymentMethodsOf(o.siteInfo) : paymentMethodsOf(quote?.siteInfo);
  if (fromSite.length) return fromSite;
  return o.plannedPayment ? [PLANNED_PAYMENT_LABEL[o.plannedPayment] ?? o.plannedPayment] : [];
}

/**
 * 案件の入金の状況 (お客様のご要望 2026-11-29「■1 支払方法の管理」): 施工完了前の支払予定方法・実際の支払方法・方法ごとの金額・入金状況。
 * 受注の画面・案件の画面に出す。支払予定方法は予定表の予定の「現場の情報」の「支払い方法」でも納品の直前まで変えられる
 */
export function CasePaymentCard({ db, order, editHref }: { db: Database; order: Order; editHref?: string }) {
  const invoices = liveInvoicesOfOrder(db.invoices, order);
  const ids = new Set(invoices.map((i) => i.id));
  const s = casePayments(order, invoices, db.payments.filter((p) => ids.has(p.invoiceId)), plannedMethodsOf(db, order), invoices.reduce((a, i) => a + pendingReceiptCash(db, i), 0));
  const name = (id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  return (
    <Card id="payment-status">
      <CardHeader
        title="支払方法・入金の状況"
        icon={<Wallet />}
        description="施工完了前の支払予定方法と、実際の支払方法・方法ごとの金額・入金の状況"
        action={<span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${TONE[s.overall.tone] ?? TONE.neutral}`} data-testid="payment-overall">{s.overall.label}</span>}
      />
      <dl className="grid grid-cols-1 gap-2 text-sm @xl:grid-cols-3">
        <div>
          <dt className="text-[11px] text-ink-3">支払予定方法 (施工完了前)</dt>
          <dd className="font-medium text-ink">
            {s.planned.length ? s.planned.join("・") : <span className="text-ink-3">未登録</span>}
            {editHref && (
              <Link href={editHref} className="ml-2 text-[11px] font-normal text-accent hover:underline">
                変える
              </Link>
            )}
          </dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">実際の支払方法と金額</dt>
          <dd className="font-medium text-ink">{s.byMethod.length ? s.byMethod.map((m) => `${m.label} ${yen(m.amount)}`).join(" ・ ") : <span className="text-ink-3">まだ入金がありません</span>}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">請求 / 入金 / 残り</dt>
          <dd className="font-medium text-ink tnum">
            {yen(s.billed)} / {yen(s.paid)} / <span className={s.remaining > 0 ? "text-critical-ink" : ""}>{yen(s.remaining)}</span>
          </dd>
        </div>
      </dl>
      {s.lines.length > 0 && (
        <ul className="mt-3 divide-y divide-line rounded-lg border border-line text-xs">
          {s.lines.map((l) => (
            <li key={l.payment.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
              <span className="tnum text-ink-2">{fmtDate(l.payment.date)}</span>
              <span className="font-medium text-ink">{PAYMENT_METHOD_LABEL[l.payment.method]}</span>
              <span className={`rounded px-1.5 py-0.5 ${TONE[PAYMENT_STATE[l.state].tone]}`}>{l.label}</span>
              {l.advance === "advance" && <span className="rounded bg-info-soft px-1.5 py-0.5 text-info-ink">前受金 (施工完了で売上に充当)</span>}
              {l.advance === "applied" && <span className="rounded bg-subtle px-1.5 py-0.5 text-ink-2">前受金 → 売上に充当済み</span>}
              {l.payment.method === "voucher" && l.payment.voucher?.kind === "own" && l.bookAmount !== l.payment.amount && <span className="text-ink-3">会計上 {yen(l.bookAmount)} (プレミアム分 {yen(l.payment.amount - l.bookAmount)})</span>}
              {l.payment.heldBy && <span className="text-ink-3">受領 {name(l.payment.heldBy)}</span>}
              <span className="ml-auto font-semibold tnum">{yen(l.payment.amount)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-3 text-xs">
        {invoices.map((i) => (
          <Link key={i.id} href={`/invoices/${i.id}#payment`} className="text-accent hover:underline">
            請求書 {i.number} で入金を登録・確認
          </Link>
        ))}
        {!invoices.length && <span className="text-ink-3">請求書を発行すると入金を登録できます。</span>}
      </div>
    </Card>
  );
}
