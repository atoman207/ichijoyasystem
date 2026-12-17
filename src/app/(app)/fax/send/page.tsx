import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canOutputDocument, canSeeAllStores, canSendFax } from "@/lib/auth/permissions";
import { invoiceAccess, orderAccess, quoteAccess } from "@/lib/case-access";
import { faxConnection } from "@/lib/fax/adapter";
import { fmtFax } from "@/lib/fax/numbers";
import { MAX_FAX_PAGES } from "@/lib/fax/general";
import { isSitePath } from "@/lib/site-path";
import { Card, CardHeader, Flash, Note, PageHeader } from "@/components/ui";
import { FaxConnectionNote } from "@/components/fax/FaxParts";
import { FaxSendForm, type FaxSendDoc } from "@/components/fax/FaxSendForm";
import { customerFaxOf } from "@/lib/customer-fax";
import { coverDefaults } from "@/lib/doc-send-text";
import { supplierFormalName } from "@/lib/supplier-name";

export const metadata: Metadata = { title: "FAX を送る" };

type SP = Record<string, string | undefined>;

/**
 * 発注書以外の FAX を送る (お客様のご要望 2026-12-08「■9」): 任意の PDF・写真と、見積書・請求書・納品書・領収書を 1 つにまとめて送る。
 * ?quote=<見積> / ?invoice=<請求書> / ?delivery=<受注 = 納品書> / ?supplier=<仕入先・協力業者> / ?customer=<顧客> / ?order=<案件 (受注)> で初期値。
 * 発注書は発注書の画面から送る (送信の記録が発注書にひも付き、材料が「発注済み」になるため)
 */
export default async function FaxSendPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canSendFax(user)) redirect("/fax?err=" + encodeURIComponent("FAX を送る権限がありません。"));
  const db = getDb();
  const docs: FaxSendDoc[] = [];
  let customerId = sp.customer && db.customers.some((c) => c.id === sp.customer) ? sp.customer : undefined;
  let orderId = sp.order && db.orders.some((o) => o.id === sp.order) ? sp.order : undefined;
  let storeId = user.storeId;
  const q = sp.quote ? db.quotes.find((x) => x.id === sp.quote && !x.deleted) : undefined;
  if (q && canOutputDocument(user, quoteAccess(db, user, q))) {
    docs.push({ ref: `q:${q.id}`, label: `御見積書 ${q.number}${q.title ? ` (${q.title})` : ""}` });
    customerId ??= q.customerId;
    if (canSeeAllStores(user)) storeId = q.storeId;
  }
  const inv = sp.invoice ? db.invoices.find((x) => x.id === sp.invoice) : undefined;
  if (inv && canOutputDocument(user, invoiceAccess(db, user, inv))) {
    docs.push({ ref: `i:${inv.id}`, label: `請求書 ${inv.number}${inv.title ? ` (${inv.title})` : ""}` });
    customerId ??= inv.customerId;
    orderId ??= inv.orderId;
    if (canSeeAllStores(user)) storeId = inv.storeId;
  }
  const del = sp.delivery ? db.orders.find((x) => x.id === sp.delivery && x.status !== "cancelled") : undefined;
  if (del && canOutputDocument(user, orderAccess(db, user, del))) {
    docs.push({ ref: `d:${del.id}`, label: `納品書 ${del.number}` });
    customerId ??= del.customerId;
    orderId ??= del.id;
    if (canSeeAllStores(user)) storeId = del.storeId;
  }
  const supplier = sp.supplier ? db.suppliers.find((s) => s.id === sp.supplier) : undefined;
  const customer = customerId ? db.customers.find((c) => c.id === customerId) : undefined;
  // 宛先の初期値: 仕入先の FAX 番号 / お客様の FAX 番号 (顧客情報の FAX 番号 → FAX 番号の台帳)
  const customerFax = customer ? customerFaxOf(customer)?.fax ?? db.faxNumbers.find((n) => n.kind === "customer" && n.customerId === customer.id)?.number : undefined;
  const to = supplier?.fax ? fmtFax(supplier.fax) : customerFax ? fmtFax(customerFax) : "";
  const toName = supplier ? `${supplierFormalName(supplier)} 御中` : customer ? `${customer.name} ${customer.type === "corporate" ? "御中" : "様"}` : "";
  const suppliers = db.suppliers
    .filter((s) => s.active !== false && s.fax)
    .sort((a, b) => a.name.localeCompare(b.name, "ja"))
    .map((s) => ({ id: s.id, name: s.name, formalName: supplierFormalName(s), fax: fmtFax(s.fax) }));
  const conn = faxConnection();
  const back = (isSitePath(sp.back) ? sp.back : undefined) ?? (q ? `/quotes/${q.id}` : inv ? `/invoices/${inv.id}` : del ? `/orders/${del.id}` : supplier ? `/suppliers/${supplier.id}` : "/fax");
  const order = orderId ? db.orders.find((o) => o.id === orderId) : undefined;

  return (
    <div>
      <Flash err={sp.err} />
      <PageHeader
        title="FAX を送る (資料・写真・帳票)"
        description="PDF・写真と、見積書・請求書・納品書を 1 つにまとめて FAX で送ります。発注書は発注書の画面から送ってください (送信の記録が発注書と材料に残ります)"
        back={{ href: back, label: "戻る" }}
      />
      <div className="mb-4"><FaxConnectionNote /></div>
      {conn.mode !== "mock" && conn.mode !== "live" && (
        <div className="mb-4">
          <Note tone="warn">FAX サービスにつながるまでは、このシステムからは送信しません。「FAX 機で送る」を選ぶと、まとめた PDF と送信の記録を残します。PDF を印刷して FAX 機で送ってください。</Note>
        </div>
      )}
      <Card>
        <CardHeader title="送る内容" description={`宛先・件名を入れ、送る資料を選びます。1 回 ${MAX_FAX_PAGES} ページまで。送る前に「送る内容を確かめる」で FAX の内容 (1 つの PDF) を確かめられます`} />
        <FaxSendForm
          sendKey={randomUUID()}
          live={conn.mode === "mock" || conn.mode === "live"}
          back={`/fax/send?${new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "err" && k !== "msg") as [string, string][]).toString()}`}
          docs={docs}
          suppliers={suppliers}
          initial={{ to, toName, supplierId: supplier?.id ?? "", customerId: customer?.id ?? "", orderId: order?.id ?? "", storeId, subject: "" }}
          customerLabel={customer ? `${customer.code} ${customer.name}` : undefined}
          orderLabel={order?.number}
          stores={canSeeAllStores(user) ? db.stores.map((s) => ({ id: s.id, name: s.name })) : undefined}
          cover={{ on: docs.length > 0, ...coverDefaults(docs.map((d) => (d.ref.startsWith("q:") ? "quote" : d.ref.startsWith("i:") ? "invoice" : d.ref.startsWith("d:") ? "delivery" : "receipt"))) }}
        />
      </Card>
    </div>
  );
}
