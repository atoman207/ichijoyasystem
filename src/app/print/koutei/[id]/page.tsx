import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { documentSettings } from "@/lib/doc-settings";
import { ganttPages } from "@/lib/costing/koutei";
import { closedOf, kouteiOf, planOf } from "@/lib/costing/koutei-store";
import { safeReturn } from "@/lib/actions/guards";
import { KouteiChart } from "@/components/costing/KouteiChart";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "工程表" };

/** 工程表の印刷 (A4 横・お客様の「工事予定日・工程表」の工程表の書式。1 枚 18 日)。保存した内容で出す */
export default async function KouteiPrintPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ returnTo?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = await syncDb();
  const sheet = kouteiOf(db, id);
  if (!sheet) notFound();
  if (!canUseCosting(user, sheet.storeId)) redirect("/quotes/costing");
  const plan = planOf(db, sheet);
  const pages = ganttPages(sheet.state, plan, closedOf(db));
  const customer = db.customers.find((c) => c.id === sheet.customerId);
  const order = sheet.confirmed ? db.orders.find((o) => o.id === sheet.confirmed!.orderId) : sheet.quoteId ? db.orders.find((o) => o.quoteId === sheet.quoteId && o.status !== "cancelled") : undefined;
  const ds = documentSettings(db);
  const name = customer?.type === "corporate" ? customer.name : (customer?.name ?? "").split(/[\s　]+/)[0];
  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{`@page { size: A4 landscape; margin: 8mm; } @media print { .koutei-page { break-after: page; } .koutei-page:last-child { break-after: auto; } }`}</style>
      <PrintToolbar backHref={safeReturn(sp.returnTo ?? "", `/quotes/koutei/${sheet.id}`)} />
      <div className="mx-auto w-[297mm] max-w-full space-y-4 print:space-y-0">
        <KouteiChart print pages={pages} meta={{ customer: name, site: sheet.site, orderNumber: order?.number, staff: sheet.staffName, remarks: sheet.state.remarks, company: ds.companyName.replace(/^株式会社\s*/, "株式会社　") }} />
      </div>
    </div>
  );
}
