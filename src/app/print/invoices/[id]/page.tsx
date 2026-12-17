import { notFound, redirect } from "next/navigation";
import { storePhone } from "@/lib/store-contact";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canOutputDocument } from "@/lib/auth/permissions";
import { invoiceAccessInfo } from "@/lib/case-access";
import { recordOutputs } from "@/lib/doc-print";
import { fmtDate, yen } from "@/lib/format";
import { PrintToolbar } from "@/components/features/PrintToolbar";
import { IchijoyaLogo } from "@/components/brand/Logo";
import { documentSettings } from "@/lib/doc-settings";
import { tatamiCareNotes } from "@/lib/tatami-care";
import { addresseeName } from "@/lib/person-name";
import { customerNameIndex, docAddresses, lineSite } from "@/lib/pdf/data";
import { approxMeasure, honorificSize, layoutAddress, windowReach, windowSafe } from "@/lib/pdf/window-envelope";
import { caseBrandOf } from "@/lib/customer-brands";

export const dynamic = "force-dynamic";

export default async function InvoicePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const db = await syncDb();
  const inv = db.invoices.find((x) => x.id === id);
  if (!inv) notFound();
  // 請求書を見られる社員は出力できる (お客様のご要望 2026-11-25「⑥」)。出力の記録を残す
  if (!canOutputDocument(user, invoiceAccessInfo(db, user, inv).access)) redirect("/invoices");
  await recordOutputs(user, [{ kind: "invoice", refId: inv.id, number: inv.number, storeId: inv.storeId, customerId: inv.customerId, orderId: inv.orderId, via: "view" }]);
  const customer = db.customers.find((c) => c.id === inv.customerId);
  const order = db.orders.find((o) => o.id === inv.orderId);
  const quote = order ? db.quotes.find((q) => q.id === order.quoteId) : undefined;
  const store = db.stores.find((s) => s.id === inv.storeId)!;
  const settings = documentSettings(db);
  // まとめ請求 (src/lib/billing.ts): 案件ごとに 1 行 (税込)
  const batchItems = inv.orderLines?.map((l) => ({ id: l.orderId, name: `${l.number} ${l.title}`, spec: [lineSite(db, l) ? `現場: ${lineSite(db, l)}` : "", `施工完了 ${fmtDate(l.salesDate ?? l.completedAt)}`].filter(Boolean).join(" / "), qty: 1, unit: "式", unitPrice: l.amount, amount: l.amount }));
  const items = batchItems?.length ? batchItems : inv.items?.length ? inv.items : quote && quote.total === inv.total ? quote.items : [{ id: "x", name: inv.title ?? order?.title ?? "工事一式", spec: undefined, qty: 1, unit: "式", unitPrice: inv.subtotal, amount: inv.subtotal }];
  // 住所は市・郡から (県外は県名から)・郵便番号つき (src/lib/pdf/data.ts の docAddresses)
  const addr = docAddresses(db, customer, batchItems?.length ? undefined : order?.siteAddress, batchItems?.length ? undefined : caseBrandOf(db, order?.id, customer).brand);
  // 宛名 (窓付き封筒の窓に収まる大きさ・行の分け方)
  const honorific = customer?.type === "corporate" ? "御中" : "様";
  const addressee = layoutAddress(
    {
      zip: addr.customerAddress && addr.customerPostal ? `〒${addr.customerPostal}` : undefined,
      address: addr.customerAddress,
      name: customer ? (customer.type === "corporate" ? customer.name : addresseeName(customer.name, "様", customerNameIndex(db))) : "",
      honorific,
    },
    { width: ((windowSafe.right - windowSafe.left) * 72) / 25.4, height: ((windowSafe.bottom - windowSafe.top) * 72) / 25.4 },
    approxMeasure,
  );
  const itemsSum = items.reduce((a, i) => a + i.amount, 0);
  // 畳のお手入れ方法 (PDF と同じ。まとめ請求・無効の請求書には載せない)
  const careNotes = batchItems?.length || inv.status === "void" ? [] : tatamiCareNotes(inv.items?.length ? inv.items : quote?.items?.length ? quote.items : items, settings.tatamiCare);
  // 税込の明細 (内税) は合計と比べる。税抜の明細は税抜の小計と比べる (差 = 値引き)
  const taxIncluded = Boolean(batchItems?.length || inv.taxIncluded);
  const discount = Math.max(0, itemsSum - (taxIncluded ? inv.total : inv.subtotal));

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <PrintToolbar backHref={`/invoices/${inv.id}`} />
      {/* 1 ページ目は用紙の端から (窓付き封筒の窓に宛名を合わせる)。2 ページ目からは上下に余白 */}
      <style>{"@page { size: A4 portrait; margin: 14mm 0; } @page :first { margin-top: 0; }"}</style>
      <div className="overflow-x-auto print:overflow-visible">
      <div className="relative mx-auto w-[210mm] bg-white px-[18mm] pb-[16mm] pt-[12mm] text-[12px] text-ink shadow print:pb-0 print:shadow-none">
        {/* 宛名: 封筒の中で紙がどこに寄っても窓から見えるところ (src/lib/pdf/window-envelope.ts) */}
        <div data-testid="window-address" className="absolute flex flex-col justify-center overflow-hidden whitespace-nowrap" style={{ left: `${windowSafe.left}mm`, top: `${windowSafe.top}mm`, width: `${windowSafe.right - windowSafe.left}mm`, height: `${windowSafe.bottom - windowSafe.top}mm` }}>
          {addressee.zip && <div style={{ fontSize: `${addressee.preset.zip}pt`, lineHeight: 1.2 }}>{addressee.zip}</div>}
          {addressee.address.map((line, i) => <div key={i} style={{ fontSize: `${addressee.preset.address}pt`, lineHeight: `${addressee.preset.addressLine}pt` }}>{line}</div>)}
          {addressee.name.map((line, i) => (
            <div key={i} className="font-semibold" style={{ fontSize: `${addressee.preset.name}pt`, lineHeight: `${addressee.preset.nameLine}pt`, marginTop: i === 0 && (addressee.zip || addressee.address.length) ? `${addressee.preset.gap}pt` : undefined }}>
              {line}
              {i === addressee.name.length - 1 && <span className="font-normal" style={{ fontSize: `${honorificSize(addressee.preset)}pt`, marginLeft: `${addressee.preset.name * 0.6}pt` }}>{honorific}</span>}
            </div>
          ))}
        </div>
        {/* 窓から見えうるところには、宛名のほかは書かない */}
        <div className="ml-auto" style={{ width: `${192 - windowReach.right - 2}mm`, minHeight: `${windowReach.bottom + 3 - 12}mm` }}>
          <h1 className="text-center text-2xl font-semibold tracking-[0.4em]">御請求書</h1>
          <p className="mt-3 text-[11px] text-ink-2">請求番号: {inv.number}</p>
          <p className="text-[11px] text-ink-2">発行日: {fmtDate(inv.issueDate)}</p>
          <p className="text-[11px] text-ink-2">お支払期限: {fmtDate(inv.dueDate)}</p>
          {inv.periodTo && <p className="text-[11px] text-ink-2">締め日: {fmtDate(inv.periodTo)}</p>}
          {inv.periodTo && inv.periodFrom && <p className="text-[11px] text-ink-2">取引期間: {fmtDate(inv.periodFrom)}〜{fmtDate(inv.periodTo)}</p>}
          <div className="mt-4 text-[11px] leading-relaxed">
            <IchijoyaLogo title={settings.companyName} className="mb-2 h-8 w-auto" />
            <div className="text-base font-semibold">{settings.companyName}</div>
            {settings.address && <div>〒{settings.postalCode} {settings.address}</div>}
            {settings.tel && <div>TEL {settings.tel}{settings.fax ? ` / FAX ${settings.fax}` : ""}</div>}
            {settings.showStore && store.kind !== "hq" && <div className="mt-1">{store.name} 〒{store.postalCode} {store.address}{storePhone(store) && ` TEL ${storePhone(store)}`}</div>}
            {settings.registrationNumber && <div className="mt-1">登録番号: {settings.registrationNumber}</div>}
          </div>
        </div>
        <p className="mt-6">下記のとおりご請求申し上げます。</p>
        <div className="mt-3 text-sm">件名: {inv.title ?? order?.title}</div>
        {addr.siteAddress && <div className="mt-1 text-[11px] text-ink-2">施工場所: {addr.siteAddress}</div>}
        <div className="mt-3 inline-block border-b-2 border-ink px-2 pb-1 text-xl font-semibold tnum">御請求金額 {yen(inv.total)} <span className="text-xs font-normal">(税込)</span></div>
        <table className="mt-6 w-full border-collapse text-[12px]">
          <thead><tr className="border-y border-ink bg-subtle"><th className="px-2 py-1.5 text-left font-medium">品名</th><th className="px-2 py-1.5 text-right font-medium">数量</th><th className="px-2 py-1.5 text-right font-medium">単価</th><th className="px-2 py-1.5 text-right font-medium">金額</th></tr></thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="border-b border-line"><td className="px-2 py-1.5">{i.name}{"spec" in i && i.spec ? <span className="ml-1 text-ink-2">({i.spec})</span> : null}</td><td className="px-2 py-1.5 text-right tnum">{i.qty} {i.unit}</td><td className="px-2 py-1.5 text-right tnum">{yen(i.unitPrice)}</td><td className="px-2 py-1.5 text-right tnum">{yen(i.amount)}</td></tr>
            ))}
          </tbody>
          <tfoot>
            {discount > 0 && <tr><td colSpan={3} className="px-2 py-1 text-right">値引き</td><td className="px-2 py-1 text-right tnum">-{yen(discount)}</td></tr>}
            <tr><td colSpan={3} className="px-2 py-1 text-right">小計 (税抜・10%対象)</td><td className="px-2 py-1 text-right tnum">{yen(inv.subtotal)}</td></tr>
            <tr><td colSpan={3} className="px-2 py-1 text-right">{inv.taxExempt ? "消費税" : `消費税 (10%)${taxIncluded ? " (内税)" : ""}`}</td><td className="px-2 py-1 text-right tnum">{inv.taxExempt ? "非課税" : yen(inv.tax)}</td></tr>
            <tr className="border-t border-ink font-semibold"><td colSpan={3} className="px-2 py-1.5 text-right">合計 (税込)</td><td className="px-2 py-1.5 text-right tnum">{yen(inv.total)}</td></tr>
          </tfoot>
        </table>
        <div className="mt-6 rounded border border-line p-3 text-[11px] leading-relaxed">
          <div className="font-medium">お振込先</div>
          {settings.bankAccounts.length ? settings.bankAccounts.map((b, i) => <div key={i}>{b.bank} {b.branch} {b.type} {b.number} {b.holder}{b.holderKana ? ` (${b.holderKana})` : ""}</div>) : <div>お振込先は別途ご案内いたします。</div>}
          {(inv.notes || settings.invoiceNote) && <div className="mt-1 whitespace-pre-wrap text-ink-3">{[inv.notes, settings.invoiceNote].filter(Boolean).join("\n")}</div>}
        </div>
        {careNotes.map((n) => (
          <div key={n.label} className="mt-3 rounded border border-line p-3 text-[11px] leading-relaxed" data-testid="invoice-care">
            <div className="font-medium">畳のお手入れ方法 ({n.label})</div>
            <div className="mt-1 whitespace-pre-wrap">{n.body}</div>
          </div>
        ))}
      </div>
      </div>
    </div>
  );
}
