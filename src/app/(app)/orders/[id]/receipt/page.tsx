import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ClipboardCheck, FileText, Receipt } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canConfirmSales, canOutputDocument } from "@/lib/auth/permissions";
import { invoiceAccessInfo, orderAccessInfo } from "@/lib/case-access";
import { liveInvoicesOfOrder, usesBatchBilling } from "@/lib/billing";
import { salesConfirmed } from "@/lib/sales-lines";
import { ORDER_STATUS } from "@/lib/constants";
import { yen } from "@/lib/format";
import { Card, Note, PageHeader, StatusBadge, buttonClass } from "@/components/ui";
import { PdfLink } from "@/components/features/PdfLink";
import { ReceiptsCard } from "@/components/finance/ReceiptsCard";

export const metadata: Metadata = { title: "領収書" };

/**
 * 領収書 (お客様のご要望 2026-11-30「予定表の帳票に領収書のボタンも (売上確定・請求書発行と同じように)」「発行時や発行後に宛名・支払い内訳等を編集」)。
 * 予定表の小さな画面の帳票・売上確定・請求書発行の画面の「領収書」から開く。案件の請求書の領収書の発行・印刷・修正・取り消しを 1 画面で
 * (請求書の画面の領収書の欄 ReceiptsCard と同じ)。請求書がまだなければ売上確定・請求書発行へ (確定のあとこの画面に戻る)。?edit=<領収書の ID> = 修正の欄を開いておく
 */
export default async function OrderReceiptPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ returnTo?: string; edit?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const o = db.orders.find((x) => x.id === id);
  if (!o) notFound();
  if (orderAccessInfo(db, user, o).access === "none") redirect(`/orders?err=${encodeURIComponent("この案件を見る権限がありません。")}`);
  const returnTo = sp.returnTo && sp.returnTo.startsWith("/") && !sp.returnTo.startsWith("//") ? sp.returnTo : undefined;
  const back = returnTo ?? `/orders/${o.id}`;
  const self = `/orders/${o.id}/receipt${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`;
  const customer = db.customers.find((c) => c.id === o.customerId);
  const inv = liveInvoicesOfOrder(db.invoices, o)[0];
  const confirmed = salesConfirmed(o);
  const open = ["confirmed", "scheduled", "in_progress"].includes(o.status);
  const canSales = canConfirmSales(user, o.storeId) && (open || confirmed);
  const batch = usesBatchBilling(customer);
  const canPrintInvoice = inv ? canOutputDocument(user, invoiceAccessInfo(db, user, inv).access) : false;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader
        title="領収書"
        icon={<Receipt />}
        badge={<StatusBadge value={o.status} map={ORDER_STATUS} />}
        description={`${o.number} · ${customer?.name ?? "-"} 様 · ${o.title}`}
        back={{ href: back, label: returnTo?.startsWith("/schedule") ? "予定表に戻る" : returnTo?.includes("/sales") ? "売上確定の画面に戻る" : "受注の画面に戻る" }}
      />

      {!inv ? (
        <Card data-testid="receipt-page-noinvoice">
          <p className="text-sm text-ink">この案件の請求書がまだありません。領収書は請求書の金額から作ります。</p>
          {batch ? (
            <p className="mt-2 text-xs text-ink-2">まとめ請求のお客様のため、請求書は締め日にまとめて発行します。まとめた請求書の画面から領収書を発行してください。</p>
          ) : canSales && !confirmed ? (
            <>
              <p className="mt-1 text-xs text-ink-2">先に売上確定・請求書発行をしてください。確定のあと、この画面に戻ります。</p>
              <Link href={`/orders/${o.id}/sales?returnTo=${encodeURIComponent(self)}`} className={buttonClass("primary", "md", "mt-3 justify-center")} data-testid="receipt-page-sales">
                <ClipboardCheck />
                売上確定・請求書発行 ({yen(o.total)})
              </Link>
            </>
          ) : canSales ? (
            <Link href={`/orders/${o.id}/sales?returnTo=${encodeURIComponent(self)}`} className={buttonClass("primary", "md", "mt-3 justify-center")}>
              <FileText />
              請求書を発行する
            </Link>
          ) : (
            <p className="mt-2 text-xs text-ink-3">売上確定・請求書の発行は、担当店舗の社員・本部・管理者が行えます。</p>
          )}
        </Card>
      ) : (
        <>
          <Card className="border-accent/30">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <span className="font-mono font-medium text-ink">{inv.number}</span>
              <span className="text-ink-2">
                請求 <span className="font-semibold text-ink tnum">{yen(inv.total)}</span> · 入金の記録 <span className="tnum">{yen(inv.paidAmount)}</span>
              </span>
              {canPrintInvoice && (
                <PdfLink href={`/api/pdf/invoices/${inv.id}`} returnTo={self} className={buttonClass("secondary", "sm", "ml-auto")}>
                  <FileText />
                  請求書
                </PdfLink>
              )}
            </div>
          </Card>
          {inv.orderLines?.length ? <Note tone="accent">まとめ請求の請求書です (この案件を含む {inv.orderLines.length} 件)。領収書はまとめた請求書の金額で発行します。</Note> : null}
          <ReceiptsCard db={db} user={user} inv={inv} returnTo={self} editId={sp.edit} />
        </>
      )}
    </div>
  );
}
