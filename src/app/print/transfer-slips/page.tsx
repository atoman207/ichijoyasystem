import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canExportAccounting } from "@/lib/auth/permissions";
import { documentSettings } from "@/lib/doc-settings";
import { SLIP_KIND_LABEL } from "@/lib/accounting";
import { slipMonth, slipTotals, transferSlips } from "@/lib/transfer-slips";
import { fmtMonth, toDateKey, yen } from "@/lib/format";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

/** 振替伝票の一覧の印刷 (A4 横)。?month=YYYY-MM &store=。会計データ → 振替伝票 から開く (src/lib/transfer-slips.ts) */
export default async function TransferSlipsPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canExportAccounting(user)) redirect("/?err=" + encodeURIComponent("会計データの出力は本部スタッフ・管理者が行います。"));
  const db = await syncDb();
  const today = toDateKey(new Date());
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month! : today.slice(0, 7);
  const store = db.stores.find((s) => s.id === sp.store);
  const slips = transferSlips(db, { ...slipMonth(month), storeId: store?.id });
  const total = slips.reduce((a, x) => a + x.amount, 0);
  const cell = "border border-line px-1.5 py-1 align-top";
  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 10mm; } * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } thead { display: table-header-group; } tr { break-inside: avoid; }"}</style>
      <PrintToolbar backHref={`/accounting?tab=slips&month=${month}${store ? `&store=${store.id}` : ""}`} />
      <section className="mx-auto w-[297mm] max-w-full bg-white px-[10mm] py-[8mm] text-[11px] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        <div className="mb-3 flex items-end justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold">振替伝票 {fmtMonth(month)}分</h1>
            <p className="text-ink-2">{store?.name ?? "全店舗"} · {slips.length} 件 {yen(total)} ({slipTotals(slips).filter((t) => t.count > 0).map((t) => `${t.label} ${t.count} 件 ${yen(t.amount)}`).join(" / ") || "なし"})</p>
          </div>
          <p className="text-ink-3">{documentSettings(db).companyName} · 出力 {today.replaceAll("-", "/")}</p>
        </div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-subtle">
              {["No.", "日付", "借方科目", "借方金額", "貸方科目", "貸方金額", "摘要", "店舗", "区分"].map((h) => <th key={h} className={`${cell} text-left font-medium`}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {slips.length === 0 && <tr><td colSpan={9} className={`${cell} py-6 text-center text-ink-3`}>この月の振替伝票はありません</td></tr>}
            {slips.map((x) => (
              <tr key={x.key}>
                <td className={`${cell} text-center tnum`}>{x.no}</td>
                <td className={`${cell} whitespace-nowrap tnum`}>{x.date.replaceAll("-", "/")}</td>
                <td className={`${cell} whitespace-nowrap`}>{x.debit}</td>
                <td className={`${cell} text-right tnum`}>{x.amount.toLocaleString("ja-JP")}</td>
                <td className={`${cell} whitespace-nowrap`}>{x.credit}</td>
                <td className={`${cell} text-right tnum`}>{x.amount.toLocaleString("ja-JP")}</td>
                <td className={cell}>{x.memo}</td>
                <td className={`${cell} whitespace-nowrap`}>{x.dept ?? ""}</td>
                <td className={`${cell} whitespace-nowrap`}>{SLIP_KIND_LABEL[x.kind]}</td>
              </tr>
            ))}
          </tbody>
          {slips.length > 0 && (
            <tfoot>
              <tr className="font-semibold">
                <td className={cell} colSpan={3}>合計</td>
                <td className={`${cell} text-right tnum`}>{total.toLocaleString("ja-JP")}</td>
                <td className={cell} />
                <td className={`${cell} text-right tnum`}>{total.toLocaleString("ja-JP")}</td>
                <td className={cell} colSpan={3} />
              </tr>
            </tfoot>
          )}
        </table>
        <p className="mt-2 text-[10px] text-ink-3">現金出納帳・預金通帳に出る取引 (前受金の受け取り・商品券の販売の代金・プレミアム分や換金の入金・カードの振込) は、ここには入れていません。</p>
      </section>
    </div>
  );
}
