import { notFound, redirect } from "next/navigation";
import { storePhone } from "@/lib/store-contact";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canOutputDocument } from "@/lib/auth/permissions";
import { quoteAccessInfo } from "@/lib/case-access";
import { recordOutputs } from "@/lib/doc-print";
import { fmtDate, yen } from "@/lib/format";
import { PrintToolbar } from "@/components/features/PrintToolbar";
import { addresseeName } from "@/lib/person-name";
import { customerNameIndex, docAddresses } from "@/lib/pdf/data";
import { IchijoyaLogo } from "@/components/brand/Logo";
import { caseBrandOf } from "@/lib/customer-brands";
import { approxMeasure, honorificSize, layoutAddress, windowReach, windowSafe } from "@/lib/pdf/window-envelope";

export const dynamic = "force-dynamic";

/** 社内所定書式の見積書 (印刷 / PDF 保存用) */
export default async function QuotePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const db = await syncDb();
  const q = db.quotes.find((x) => x.id === id);
  if (!q) notFound();
  // 見積を見られる社員は出力できる (お客様のご要望 2026-11-25「⑥」)。出力の記録を残す
  if (!canOutputDocument(user, quoteAccessInfo(db, user, q).access)) redirect("/quotes");
  const customer = db.customers.find((c) => c.id === q.customerId);
  const store = db.stores.find((s) => s.id === q.storeId)!;
  const creator = db.users.find((u) => u.id === q.createdBy);
  // 施工場所 (お客様の住所と違うときだけ載せる): 見積の施工場所 → 受注の現場住所
  const order = db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled");
  const site = [q.siteAddress, order?.siteAddress].find((a) => a && a !== customer?.address);
  // 住所は市・郡から (県外は県名から)・郵便番号つき (src/lib/pdf/data.ts の docAddresses)
  const addr = docAddresses(db, customer, site, caseBrandOf(db, q.id, customer).brand);
  // 宛名 (窓付き封筒の窓に収まる大きさ・行の分け方。見積書も郵送するため請求書と同じ位置。お客様のご要望 2026-12-07「■4」)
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
  await recordOutputs(user, [{ kind: "quote", refId: q.id, number: q.number, version: q.version, storeId: q.storeId, customerId: q.customerId, orderId: order?.id, via: "view" }]);

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <PrintToolbar backHref={`/quotes/${q.id}`} />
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
          <h1 className="text-center text-2xl font-semibold tracking-[0.4em]">御見積書</h1>
          <p className="mt-3 text-[11px] text-ink-2">見積番号: {q.number}{q.version > 1 ? ` (第${q.version}版)` : ""}</p>
          <p className="text-[11px] text-ink-2">発行日: {fmtDate(q.issuedAt ?? q.createdAt)}</p>
          <p className="text-[11px] text-ink-2">有効期限: {fmtDate(q.validUntil)}</p>
          <div className="mt-4 text-[11px] leading-relaxed">
            <IchijoyaLogo title="株式会社一畳屋" className="mb-2 h-8 w-auto" />
            <div className="text-base font-semibold">株式会社一畳屋</div>
            <div>{store.name}</div>
            <div>〒{store.postalCode} {store.address}</div>
            <div>{storePhone(store) ? `TEL ${storePhone(store)} / ` : ""}フリーダイヤル 0120-158-108</div>
            <div>担当: {creator?.name}</div>
          </div>
        </div>

        <p className="mt-6">下記のとおりお見積り申し上げます。</p>
        <div className="mt-3 flex items-center gap-6">
          <div className="text-sm">件名: {q.title}</div>
        </div>
        {addr.siteAddress && <div className="mt-1 text-[11px] text-ink-2">施工場所: {addr.siteAddress}</div>}
        <div className="mt-3 inline-block border-b-2 border-ink px-2 pb-1 text-xl font-semibold tnum">
          御見積金額 {yen(q.total)} <span className="text-xs font-normal">(税込)</span>
        </div>

        <table className="mt-6 w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-y border-ink bg-subtle">
              <th className="px-2 py-1.5 text-left font-medium">品名</th>
              <th className="px-2 py-1.5 text-left font-medium">仕様</th>
              <th className="px-2 py-1.5 text-right font-medium">数量</th>
              <th className="px-2 py-1.5 text-left font-medium">単位</th>
              <th className="px-2 py-1.5 text-right font-medium">単価</th>
              <th className="px-2 py-1.5 text-right font-medium">金額</th>
            </tr>
          </thead>
          <tbody>
            {q.items.map((i) => (
              <tr key={i.id} className="border-b border-line">
                <td className="px-2 py-1.5">{i.name}</td>
                <td className="px-2 py-1.5 text-ink-2">{i.spec ?? ""}</td>
                <td className="px-2 py-1.5 text-right tnum">{i.qty}</td>
                <td className="px-2 py-1.5">{i.unit}</td>
                <td className="px-2 py-1.5 text-right tnum">{yen(i.unitPrice)}</td>
                <td className="px-2 py-1.5 text-right tnum">{yen(i.amount)}</td>
              </tr>
            ))}
            {Array.from({ length: Math.max(0, 8 - q.items.length) }).map((_, i) => (
              <tr key={`e${i}`} className="border-b border-line"><td className="px-2 py-1.5">&nbsp;</td><td /><td /><td /><td /><td /></tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={5} className="px-2 py-1 text-right">小計 (税抜)</td><td className="px-2 py-1 text-right tnum">{yen(q.subtotal)}</td></tr>
            {q.discount > 0 && <tr><td colSpan={5} className="px-2 py-1 text-right">値引き</td><td className="px-2 py-1 text-right tnum">-{yen(q.discount)}</td></tr>}
            <tr><td colSpan={5} className="px-2 py-1 text-right">消費税 (10%)</td><td className="px-2 py-1 text-right tnum">{yen(q.tax)}</td></tr>
            <tr className="border-t border-ink font-semibold"><td colSpan={5} className="px-2 py-1.5 text-right">合計 (税込)</td><td className="px-2 py-1.5 text-right tnum">{yen(q.total)}</td></tr>
          </tfoot>
        </table>

        <div className="mt-6 grid grid-cols-[1fr_auto] gap-6">
          <div className="text-[11px] leading-relaxed text-ink-2">
            {q.workDetails && (
              <>
                <div className="font-medium text-ink">施工内容</div>
                <p className="mb-2 whitespace-pre-wrap">{q.workDetails}</p>
              </>
            )}
            <div className="font-medium text-ink">備考</div>
            <p className="whitespace-pre-wrap">{q.notes ?? "工賃・配送・消費税込みの価格です。規格外サイズや特殊品は別途お見積りいたします。土・祝日の工事もご予約にて承ります。"}</p>
          </div>
          <div className="flex gap-2">
            {["承認", "担当"].map((l) => (
              <div key={l} className="flex h-16 w-16 flex-col items-center justify-start rounded border border-ink-3 text-[10px] text-ink-3"><span className="w-full border-b border-ink-3 py-0.5 text-center">{l}</span><span className="mt-2 text-ink">{l === "担当" ? creator?.name?.split(" ")[0] : q.approvedBy ? db.users.find((u) => u.id === q.approvedBy)?.name.split(" ")[0] : ""}</span></div>
            ))}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
