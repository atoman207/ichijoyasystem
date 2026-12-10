import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewPromoAnalysis } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toDateKey, yen } from "@/lib/format";
import { GBP_LABEL, PRODUCT_CATS, PRODUCT_LABEL, type GbpMetric, type ProductKpi, type ProductMonth } from "@/lib/ops-reports/promo-products";
import { mixCols, pctText, promoKpiView, shownOf, type PromoKpiView } from "@/lib/ops-reports/promo-report";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const n = (v: number) => v.toLocaleString("ja-JP");
const monthLabel = (m: string) => (m === "total" ? "累計" : `${Number(m.slice(5))}月`);
const th = "border border-line-strong px-1 py-0.5 font-medium";
const td = "border border-line px-1 py-0.5 text-right tnum";

/**
 * 販促の商品の KPI の印刷 (A4 横。月 1 回の全体会議用。販促と媒体の分析 → 商品の KPI の「印刷」)。
 * 集計は画面・Excel と同じ (src/lib/ops-reports/promo-report.ts の promoKpiView)。
 * 1 ページ目 = 表示の店舗 (指定がなければ全店) の表と店舗の比較、2 ページ目 = 畳表の出数・Google ビジネスプロフィール、
 * そのあと店舗ごとのページ (全店のときだけ。each=0 で省く)
 */
export default async function PromoKpiPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const realUser = await requireUser();
  const db = await syncDb();
  // 経営の数字 (閲覧の範囲の設定で全社員が全店舗を見られる。画面と同じ)
  const user = policyReader(db, realUser);
  if (!canViewPromoAnalysis(user)) redirect("/?err=" + encodeURIComponent("販促と媒体の分析を閲覧する権限がありません (店長・本部スタッフ・管理者)。"));
  const today = toDateKey(new Date());
  const v = promoKpiView(db, user, sp, today);
  const back = `/promotions?${new URLSearchParams({ tab: "products", pfy: String(v.fy), oy: String(v.oy), gy: String(v.gy), ...(sp.store ? { store: sp.store } : {}) }).toString()}`;
  const view = v.view;
  const eachStore = v.view?.storeId === "all" && sp.each !== "0" ? v.kpis.filter((k) => k.storeId !== "all") : [];

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 8mm; } @media print { .pp-break { break-before: page; } }"}</style>
      <PrintToolbar backHref={back} />
      <div className="mx-auto w-[287mm] max-w-full bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        <Heading v={v} name={view ? v.storeName(view.storeId) : "全店"} />
        {view ? (
          <>
            <ProductsTable k={view} v={v} />
            {v.kpis.length > 1 && <StoreCompare v={v} />}
            <div className="mt-3 grid grid-cols-2 gap-3">
              <MixTable title="畳表の内訳 (件数ベース)" cols={v.omoteCols} k={view} v={v} pick={(m) => m.omote} orders={(m) => m.omoteOrders} />
              <MixTable title="襖紙の内訳 (件数ベース)" cols={v.fusumaCols} k={view} v={v} pick={(m) => m.fusuma} orders={(m) => m.fusumaOrders} />
            </div>
            <ExtrasTable k={view} v={v} />
          </>
        ) : (
          <p className="text-[11px] text-ink-2">表示できる店舗がありません。</p>
        )}

        <div className="pp-break">
          <OmoteCounts v={v} />
          <GbpTables v={v} />
        </div>

        {eachStore.map((k) => (
          <div key={k.storeId} className="pp-break">
            <Heading v={v} name={v.storeName(k.storeId)} small />
            <ProductsTable k={k} v={v} />
            <div className="mt-3 grid grid-cols-2 gap-3">
              <MixTable title="畳表の内訳 (件数ベース)" cols={v.omoteCols} k={k} v={v} pick={(m) => m.omote} orders={(m) => m.omoteOrders} />
              <MixTable title="襖紙の内訳 (件数ベース)" cols={v.fusumaCols} k={k} v={v} pick={(m) => m.fusuma} orders={(m) => m.fusumaOrders} />
            </div>
            <ExtrasTable k={k} v={v} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Heading({ v, name, small }: { v: PromoKpiView; name: string; small?: boolean }) {
  return (
    <div className="mb-2">
      <h1 className={small ? "text-[14px] font-semibold" : "text-lg font-semibold tracking-wide"}>販促 KPI (商品) · {name} · {v.fy}年度 ({v.s.fyStartMonth}月〜)</h1>
      {!small && (
        <>
          <p className="text-[10px] text-ink-2">
            個人のお客様の受注を売上計上日 (施工完了) の月で集計。売上 = 品目の明細の合計 (税込・付属を含む)、枚数 = 本体の明細の数量、平均単価 (税抜) = 売上 ÷ 枚数 ÷ 1.1。
            種類の件数は 1 物件に 2 種類以上あればそれぞれに 1 件 (物件件数は 1 件)。
          </p>
          <p className="text-[9px] text-ink-3">出力 {v.today.replaceAll("-", "/")} · 今月までの月を表示</p>
        </>
      )}
    </div>
  );
}

function ProductsTable({ k, v }: { k: ProductKpi; v: PromoKpiView }) {
  const rows = [...shownOf(k, v), k.total];
  return (
    <section>
      <h2 className="mb-1 text-[12px] font-semibold">畳・襖・障子・網戸 (平均単価 (税抜) / 売上 (税込) / 枚数)</h2>
      <table className="w-full border-collapse text-[9px]">
        <thead>
          <tr className="bg-subtle">
            <th className={`${th} text-left`} rowSpan={2}>月</th>
            {PRODUCT_CATS.map((c) => <th key={c} colSpan={3} className={`${th} text-center`}>{PRODUCT_LABEL[c]}</th>)}
            <th className={`${th} text-right`} rowSpan={2}>受注</th>
          </tr>
          <tr className="bg-subtle">
            {PRODUCT_CATS.flatMap((c) => [
              <th key={`${c}u`} className={`${th} text-right font-normal`}>単価</th>,
              <th key={`${c}s`} className={`${th} text-right font-normal`}>売上</th>,
              <th key={`${c}q`} className={`${th} text-right font-normal`}>枚数</th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.month} className={m.month === "total" ? "bg-subtle/60 font-semibold" : ""}>
              <td className="border border-line px-1 py-0.5">{monthLabel(m.month)}</td>
              {PRODUCT_CATS.flatMap((c) => [
                <td key={`${c}u`} className={td}>{m.cats[c].unitPrice === null ? "-" : n(m.cats[c].unitPrice!)}</td>,
                <td key={`${c}s`} className={td}>{m.cats[c].sales ? n(m.cats[c].sales) : ""}</td>,
                <td key={`${c}q`} className={td}>{m.cats[c].qty ? n(Math.round(m.cats[c].qty * 10) / 10) : ""}</td>,
              ])}
              <td className={td}>{m.orders ? n(m.orders) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function StoreCompare({ v }: { v: PromoKpiView }) {
  return (
    <section className="mt-3">
      <h2 className="mb-1 text-[12px] font-semibold">店舗の比較 (累計)</h2>
      <table className="w-full border-collapse text-[9px]">
        <thead>
          <tr className="bg-subtle">
            <th className={`${th} text-left`}>店舗</th>
            {PRODUCT_CATS.map((c) => <th key={c} className={`${th} text-right`}>{PRODUCT_LABEL[c]} 単価 / 枚数</th>)}
            <th className={`${th} text-right`}>受注</th>
          </tr>
        </thead>
        <tbody>
          {v.kpis.map((k) => (
            <tr key={k.storeId} className={k.storeId === "all" ? "font-semibold" : ""}>
              <td className="border border-line px-1 py-0.5">{v.storeName(k.storeId)}</td>
              {PRODUCT_CATS.map((c) => <td key={c} className={td}>{k.total.cats[c].unitPrice === null ? "-" : yen(k.total.cats[c].unitPrice!)} / {n(Math.round(k.total.cats[c].qty))}</td>)}
              <td className={td}>{n(k.total.orders)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function MixTable({ title, cols, k, v, pick, orders }: { title: string; cols: string[]; k: ProductKpi; v: PromoKpiView; pick: (m: ProductMonth) => Record<string, number>; orders: (m: ProductMonth) => number }) {
  const all = mixCols(cols, pick(k.total));
  const t = orders(k.total);
  const rows = [...shownOf(k, v), k.total];
  return (
    <section>
      <h2 className="mb-1 text-[12px] font-semibold">{title}</h2>
      <table className="w-full border-collapse text-[8.5px]">
        <thead>
          <tr className="bg-subtle">
            <th className={`${th} text-left`}>月</th>
            {all.map((c) => <th key={c} className={`${th} text-right`}>{c}</th>)}
            <th className={`${th} text-right`}>物件件数</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.month} className={m.month === "total" ? "bg-subtle/60 font-semibold" : ""}>
              <td className="border border-line px-1 py-0.5">{monthLabel(m.month)}</td>
              {all.map((c) => <td key={c} className={td}>{pick(m)[c] || ""}</td>)}
              <td className={td}>{orders(m) || ""}</td>
            </tr>
          ))}
          <tr className="text-ink-2">
            <td className="border border-line px-1 py-0.5">比率</td>
            {all.map((c) => <td key={c} className={td}>{pctText(pick(k.total)[c] ?? 0, t)}</td>)}
            <td className="border border-line" />
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function ExtrasTable({ k, v }: { k: ProductKpi; v: PromoKpiView }) {
  const rows = [...shownOf(k, v), k.total];
  return (
    <section className="mt-3">
      <h2 className="mb-1 text-[12px] font-semibold">マイトスタット (防虫加工)・{yen(v.s.reformMin)} 以上のリフォーム</h2>
      <table className="w-full border-collapse text-[9px]">
        <thead>
          <tr className="bg-subtle">
            <th className={`${th} text-left`}>月</th>
            {rows.map((m) => <th key={m.month} className={`${th} text-right`}>{monthLabel(m.month)}</th>)}
          </tr>
        </thead>
        <tbody>
          {[
            { label: "マイト 件数", f: (m: ProductMonth) => (m.mite.orders ? n(m.mite.orders) : "") },
            { label: "マイト 枚数", f: (m: ProductMonth) => (m.mite.qty ? n(m.mite.qty) : "") },
            { label: "リフォーム 件数", f: (m: ProductMonth) => (m.reform.orders ? n(m.reform.orders) : "") },
            { label: "リフォーム 売上", f: (m: ProductMonth) => (m.reform.sales ? n(m.reform.sales) : "") },
          ].map((r) => (
            <tr key={r.label}>
              <td className="border border-line px-1 py-0.5">{r.label}</td>
              {rows.map((m) => <td key={m.month} className={`${td} ${m.month === "total" ? "font-semibold" : ""}`}>{r.f(m)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function OmoteCounts({ v }: { v: PromoKpiView }) {
  const sumNow = v.omoteNow.reduce((a, x) => a + x.qty, 0);
  const sumPrev = v.omotePrev.reduce((a, x) => a + x.qty, 0);
  const domestic = (list: { label: string; qty: number }[]) => list.filter((x) => v.s.domestic.includes(x.label)).reduce((a, x) => a + x.qty, 0);
  const scope = v.storeIds.length === 1 ? v.storeName(v.storeIds[0]) : "全店";
  return (
    <section className="mt-1">
      <h2 className="mb-1 text-[12px] font-semibold">畳表の出数 ({v.oy - 1}年11月〜{v.oy}年10月 · 全てのお客様 · {scope})</h2>
      <table className="w-[60%] border-collapse text-[9px]">
        <thead>
          <tr className="bg-subtle">
            <th className={`${th} text-left`}>種類</th>
            <th className={`${th} text-right`}>{v.oy - 1}年 (前年)</th>
            <th className={`${th} text-right`}>比率</th>
            <th className={`${th} text-right`}>{v.oy}年</th>
            <th className={`${th} text-right`}>比率</th>
          </tr>
        </thead>
        <tbody>
          {v.omoteNow.map((x) => {
            const prev = v.omotePrev.find((p) => p.label === x.label)?.qty ?? 0;
            return (
              <tr key={x.label}>
                <td className="border border-line px-1 py-0.5">{x.label}</td>
                <td className={td}>{n(prev)}</td>
                <td className={td}>{pctText(prev, sumPrev)}</td>
                <td className={td}>{n(x.qty)}</td>
                <td className={td}>{pctText(x.qty, sumNow)}</td>
              </tr>
            );
          })}
          <tr className="font-semibold">
            <td className="border border-line px-1 py-0.5">合計</td>
            <td className={td}>{n(sumPrev)}</td>
            <td className="border border-line" />
            <td className={td}>{n(sumNow)}</td>
            <td className="border border-line" />
          </tr>
          <tr className="text-ink-2">
            <td className="border border-line px-1 py-0.5">国産 ({v.s.domestic.join("・")})</td>
            <td className={td}>{n(domestic(v.omotePrev))}</td>
            <td className={td}>{pctText(domestic(v.omotePrev), sumPrev)}</td>
            <td className={td}>{n(domestic(v.omoteNow))}</td>
            <td className={td}>{pctText(domestic(v.omoteNow), sumNow)}</td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function GbpTables({ v }: { v: PromoKpiView }) {
  return (
    <section className="mt-3">
      <h2 className="mb-1 text-[12px] font-semibold">Google ビジネスプロフィール ({v.gy}年)</h2>
      {(["calls", "web", "views"] as GbpMetric[]).map((metric) => (
        <table key={metric} className="mb-2 w-full border-collapse text-[9px]">
          <thead>
            <tr className="bg-subtle">
              <th className={`${th} text-left`}>{GBP_LABEL[metric]}</th>
              {Array.from({ length: 12 }, (_, i) => <th key={i} className={`${th} text-right`}>{i + 1}月</th>)}
              <th className={`${th} text-right`}>合計</th>
            </tr>
          </thead>
          <tbody>
            {v.gbpStores.map((st) => {
              const vals = Array.from({ length: 12 }, (_, i) => v.gbp[`${st.id}|${v.gy}-${String(i + 1).padStart(2, "0")}`]?.[metric]);
              return (
                <tr key={st.id}>
                  <td className="border border-line px-1 py-0.5">{st.shortName}</td>
                  {vals.map((x, i) => <td key={i} className={td}>{x ?? ""}</td>)}
                  <td className={`${td} font-semibold`}>{vals.some((x) => x !== undefined) ? n(vals.reduce((a: number, x) => a + (x ?? 0), 0)) : ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ))}
    </section>
  );
}
