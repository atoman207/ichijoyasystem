import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canManageStocktake, canViewStocktake } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { isGoneLine, isStocktakeDate, qtyText } from "@/lib/inventory/model";
import { dateSummary, goneCount, priceSourceText } from "@/lib/inventory/report";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

const yen = (n: number | undefined) => (n === undefined ? "" : n.toLocaleString("ja-JP", { maximumFractionDigits: 1 }));

/**
 * 棚卸の表紙 (分類 × 店舗の金額・店舗の合計・総合計) と明細 (棚卸入力と同じ列) の印刷 (A4 横)。
 * 全店舗は本部スタッフ・管理者、店舗の社員は自店舗だけ (?store=)。?details=0 = 表紙だけ。在庫なし (0) の行は載せない (?zero=1 = 載せる)
 */
export default async function StocktakeSummaryPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const date = sp.date ?? "";
  const store = sp.store ?? "";
  if (!isStocktakeDate(date) || (store ? !canViewStocktake(user, store) : !canManageStocktake(user))) redirect("/inventory");
  const db = await syncDb();
  const sum = dateSummary(db, date, store ? [store] : undefined);
  if (!sum.stores.length) redirect("/inventory");
  const ymd = date.replaceAll("-", "/");
  const unconfirmed = sum.stores.filter((s) => s.status !== "confirmed");
  const details = sp.details !== "0";
  const zero = sp.zero === "1";
  const gone = goneCount(sum.views);
  const backHref = store ? `/inventory/sheet?date=${date}&store=${encodeURIComponent(store)}` : `/inventory?date=${date}`;

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 8mm; } @media print { .st-break { break-before: page; } }"}</style>
      <PrintToolbar backHref={backHref} />
      <div className="mx-auto w-[287mm] max-w-full bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none" data-testid="stocktake-summary-print">
        <div className="mb-3 flex items-end justify-between gap-3 border-b-2 border-ink pb-1">
          <h1 className="text-lg font-bold tracking-wide">棚卸集計 {ymd}</h1>
          <p className="text-[10px] text-ink-2">金額は税抜 (今回数量 × 単価) · 出力 {toDateKey(new Date()).replaceAll("-", "/")}</p>
        </div>
        {unconfirmed.length > 0 && <p className="mb-2 text-[11px] font-semibold text-critical-ink">確定していない店舗があります ({unconfirmed.map((s) => `${s.label} ${s.statusLabel}`).join("・")})。その店舗の金額は確定の前の目安です。</p>}
        <h2 className="mb-1 text-[12px] font-semibold">品目別集計</h2>
        <table className="mb-4 w-full border-collapse text-[11px] tnum">
          <thead>
            <tr className="bg-subtle">
              <th className="border border-ink/50 px-2 py-1 text-left">品目</th>
              {sum.stores.map((s) => <th key={s.storeId} className="border border-ink/50 px-2 py-1 text-right">{s.label}</th>)}
              <th className="border border-ink/50 px-2 py-1 text-right">品目合計</th>
            </tr>
          </thead>
          <tbody>
            {sum.categories.map((c) => (
              <tr key={c.category}>
                <td className="border border-ink/50 px-2 py-0.5">{c.category}</td>
                {sum.stores.map((s) => <td key={s.storeId} className="border border-ink/50 px-2 py-0.5 text-right">{yen(c.byStore[s.storeId] ?? 0)}</td>)}
                <td className="border border-ink/50 px-2 py-0.5 text-right font-semibold">{yen(c.total)}</td>
              </tr>
            ))}
            <tr className="bg-subtle font-semibold">
              <td className="border border-ink/50 px-2 py-0.5">店舗合計</td>
              {sum.stores.map((s) => <td key={s.storeId} className="border border-ink/50 px-2 py-0.5 text-right">{yen(s.amount)}</td>)}
              <td className="border border-ink/50 px-2 py-0.5 text-right text-[13px]">{yen(sum.total)}</td>
            </tr>
          </tbody>
        </table>
        <p className="mb-2 text-right text-[14px] font-bold">総合計 {yen(sum.total)} 円</p>
        {details && !zero && gone > 0 && <p className="mb-2 text-[10px] text-ink-2">在庫なし (数量 0・二重線) の {gone} 行は、明細に載せていません。</p>}
        {details &&
          sum.views.map((v) => ({ ...v, lines: zero ? v.lines : v.lines.filter((l) => !isGoneLine(l)) })).map((v) => (
            <div key={v.st.storeId} className="st-break">
              <h2 className="mb-1 mt-3 text-[12px] font-semibold">
                明細 {v.storeName} ({v.lines.length} 行・合計 {yen(v.total)} 円・{v.st.status === "confirmed" ? "確定" : "確定の前"})
              </h2>
              <table className="w-full border-collapse text-[9.5px] tnum">
                <thead>
                  <tr className="bg-subtle">
                    {["行番号", "分類", "商品名", "今回数量", "単価区分", "単価", "金額", "前回数量", "数量増減", "備考", "単価の出どころ"].map((h) => (
                      <th key={h} className="border border-ink/50 px-1 py-0.5 text-left">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {v.lines.map((l) => (
                    <tr key={l.id}>
                      <td className="border border-ink/50 px-1 font-mono">{l.code}</td>
                      <td className="border border-ink/50 px-1">{l.category}</td>
                      <td className="border border-ink/50 px-1">{l.name}{l.supplier ? ` / ${l.supplier}` : ""}{l.unit ? ` (${l.unit})` : ""}</td>
                      <td className="border border-ink/50 px-1 text-right">{qtyText(l.qty)}</td>
                      <td className="border border-ink/50 px-1">{l.priceClass ?? (l.lot && !l.lot.last ? "旧" : "現行")}</td>
                      <td className="border border-ink/50 px-1 text-right">{yen(l.effPrice)}</td>
                      <td className="border border-ink/50 px-1 text-right">{yen(l.amount)}</td>
                      <td className="border border-ink/50 px-1 text-right">{qtyText(l.prevQty)}</td>
                      <td className="border border-ink/50 px-1 text-right">{qtyText(l.diff)}</td>
                      <td className="border border-ink/50 px-1">{l.note}</td>
                      <td className="border border-ink/50 px-1 text-[8.5px] text-ink-2">{priceSourceText(l.effSource)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </div>
    </div>
  );
}
