import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewStocktake } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { isStocktakeDate, qtyText, readStocktake, storeLabel, type StocktakeLine } from "@/lib/inventory/model";
import { blankPages, EXTRA_SECTION, printPages, stocktakeView } from "@/lib/inventory/report";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

const num = (n: number | undefined) => (n === undefined ? "" : n.toLocaleString("ja-JP", { maximumFractionDigits: 2 }));
const yen = (n: number) => `${n.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} 円`;

/** 旧・新単価で分けた行の目印 (同じ品目が 2 行あるとき) */
function lotHint(l: StocktakeLine): string {
  if (!l.lot) return "";
  return l.lot.last ? `新しい単価の分 (前回 ${yen(l.lot.prevPrice)})` : `前回の単価 ${yen(l.lot.prevPrice)} の分`;
}

/**
 * 記入用の棚卸表 (A4 縦)。分類ごと・行番号 (AI の読み取りの目印)・商品名・単位・前回数量・今回数量の空欄・単価 (いまの単価を小さく印刷。違うときだけ書く)・仕入先 / 備考。
 * 分類の終わりと最後の「表にない品目」に手書き用の空の行。各ページの上に店舗・棚卸日・ページ番号。
 * ?filled=1 = 記入した数量を入れて印刷 (確かめ用) / ?blank=1 = 手書きで足す品目の用紙だけ (空の行 1 枚)
 */
export default async function StocktakePrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const date = sp.date ?? "";
  const storeId = sp.store ?? "";
  if (!isStocktakeDate(date) || !canViewStocktake(user, storeId)) redirect("/inventory");
  const db = await syncDb();
  const st = readStocktake(db, date, storeId);
  if (!st) redirect("/inventory");
  const filled = sp.filled === "1";
  const blank = sp.blank === "1";
  const pages = blank ? blankPages() : printPages(st);
  const prices = new Map(stocktakeView(db, st).lines.map((l) => [l.id, l.effPrice]));
  const store = storeLabel(db.stores, storeId);
  const ymd = date.replaceAll("-", "/");
  const today = toDateKey(new Date()).replaceAll("-", "/");

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 portrait; margin: 8mm 8mm 8mm 10mm; } @media print { .st-page + .st-page { break-before: page; } }"}</style>
      <PrintToolbar backHref={`/inventory/sheet?date=${date}&store=${encodeURIComponent(storeId)}`} />
      {pages.map((rows, pi) => (
        <div key={pi} className="st-page mx-auto mb-6 w-[210mm] max-w-full bg-white px-[8mm] py-[7mm] text-ink shadow print:mb-0 print:w-auto print:px-0 print:py-0 print:shadow-none" data-testid="stocktake-print-page">
          <div className="mb-2 flex items-end justify-between gap-3 border-b-2 border-ink pb-1">
            <div>
              <h1 className="text-[17px] font-bold tracking-wide">棚卸表 {filled ? "(記入した数量)" : blank ? "(追加の品目)" : "(記入用)"}</h1>
              <p className="text-[9.5px] text-ink-2">今回数量に数を書いてください (半分は「0.5」「1/2」)。在庫がなくなった品目は、行に二重線を引くか「0」と書いてください。表にない品目は、空いた行に 商品名・数量 (分かれば 単価・仕入先や農家の名前) を書き足してください。</p>
            </div>
            <div className="shrink-0 text-right text-[12px] leading-tight">
              <div className="text-[15px] font-bold">{store}</div>
              <div>棚卸日 {ymd}</div>
              <div className="font-semibold">{blank ? "追加の用紙" : `${pi + 1} / ${pages.length} ページ`}</div>
            </div>
          </div>
          <table className="w-full table-fixed border-collapse text-[11px]">
            <colgroup>
              <col className="w-[15mm]" />
              <col />
              <col className="w-[11mm]" />
              <col className="w-[15mm]" />
              <col className="w-[24mm]" />
              <col className="w-[23mm]" />
              <col className="w-[36mm]" />
            </colgroup>
            <thead>
              <tr className="bg-subtle text-[10px]">
                <th className="border border-ink/60 px-1 py-0.5">行番号</th>
                <th className="border border-ink/60 px-1 py-0.5 text-left">商品名</th>
                <th className="border border-ink/60 px-1 py-0.5">単位</th>
                <th className="border border-ink/60 px-1 py-0.5">前回数量</th>
                <th className="border-2 border-ink px-1 py-0.5">今回数量</th>
                <th className="border border-ink/60 px-1 py-0.5">単価 (税抜)</th>
                <th className="border border-ink/60 px-1 py-0.5 text-left">仕入先・備考</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) =>
                r.kind === "head" ? (
                  <tr key={i}>
                    <td colSpan={7} className="border border-ink/60 bg-subtle px-1.5 py-0.5 text-[11px] font-bold">{r.category}{r.category.startsWith(EXTRA_SECTION) ? <span className="ml-2 text-[9px] font-normal text-ink-2">分類 (畳小物・畳材料・襖材料 など) も商品名の前に書いてください</span> : null}</td>
                  </tr>
                ) : r.kind === "line" ? (
                  <tr key={i} className="h-[7.2mm]">
                    <td className="border border-ink/60 px-1 text-center font-mono text-[10.5px] font-semibold">{r.line.code}</td>
                    <td className="border border-ink/60 px-1.5 leading-tight">
                      <span className="block truncate">{r.line.name}{r.line.supplier ? ` (${r.line.supplier})` : ""}</span>
                      {r.line.lot && <span className="block truncate text-[8.5px] text-ink-2">{lotHint(r.line)}</span>}
                    </td>
                    <td className="border border-ink/60 px-1 text-center text-[10px]">{r.line.unit}</td>
                    <td className="border border-ink/60 px-1 text-right tnum">{qtyText(r.line.prevQty)}</td>
                    <td className="border-2 border-ink px-1 text-right text-[13px] font-semibold tnum">{filled ? qtyText(r.line.qty) : ""}</td>
                    <td className={`border border-ink/60 px-1 text-right tnum ${filled ? "text-[11px]" : "align-top text-[8px] text-ink-3"}`}>{num(prices.get(r.line.id))}</td>
                    <td className="border border-ink/60 px-1 text-[10px] leading-tight">{filled ? r.line.note : ""}</td>
                  </tr>
                ) : (
                  <tr key={i} className="h-[7.2mm]">
                    <td className="border border-ink/60 px-1 text-center text-[8px] text-ink-3">追加</td>
                    <td className="border border-ink/60" />
                    <td className="border border-ink/60" />
                    <td className="border border-ink/60 bg-subtle/60" />
                    <td className="border-2 border-ink" />
                    <td className="border border-ink/60" />
                    <td className="border border-ink/60" />
                  </tr>
                ),
              )}
            </tbody>
          </table>
          <div className="mt-1 flex justify-between text-[8.5px] text-ink-3">
            <span>{filled ? "" : "単価の小さな数字は、いまの単価です。違うときだけ書いてください。　"}記入した人: ＿＿＿＿＿＿＿＿　確かめた人: ＿＿＿＿＿＿＿＿</span>
            <span>出力 {today}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
