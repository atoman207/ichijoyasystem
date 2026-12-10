import type { XCell, XSheet } from "@/lib/xlsx-write";
import { GBP_LABEL, PRODUCT_CATS, PRODUCT_LABEL, type GbpMetric, type ProductKpi, type ProductMonth } from "@/lib/ops-reports/promo-products";
import { mixCols, pctText, shownOf, type PromoKpiView } from "@/lib/ops-reports/promo-report";

/**
 * 販促の商品の KPI の Excel (月 1 回の全体会議用。販促と媒体の分析 → 商品の KPI の「Excel」)。
 * シート = 畳・襖・障子・網戸 / 畳表の内訳 / 襖紙の内訳 / マイト・リフォーム / 畳表の出数 / Googleビジネスプロフィール。
 * 店舗ごと (+ 全店) の表を縦に並べる。値は画面・印刷と同じ (promoKpiView)
 */

const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF1FB", align: "center", wrap: true });
const T = (v: string | number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v ?? "", border: true, ...extra });
const N = (v: number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v === null || v === undefined ? "" : v, border: true, num: true, align: "right", ...extra });
const monthLabel = (m: string) => (m === "total" ? "累計" : `${Number(m.slice(0, 4))}年${Number(m.slice(5))}月`);
const title = (v: string): XCell[] => [{ v, bold: true, size: 13 }];

function blocks(v: PromoKpiView, kpis: ProductKpi[], one: (k: ProductKpi, rows: ProductMonth[]) => XCell[][]): XCell[][] {
  const out: XCell[][] = [];
  // 全店を先に
  const ordered = [...kpis.filter((k) => k.storeId === "all"), ...kpis.filter((k) => k.storeId !== "all")];
  for (const k of ordered) {
    out.push(title(`${v.storeName(k.storeId)} (${v.fy}年度)`));
    out.push(...one(k, [...shownOf(k, v), k.total]));
    out.push([]);
  }
  return out;
}

export function promoKpiSheets(v: PromoKpiView): XSheet[] {
  const head = (name: string) => [title(`${name} ${v.fy}年度 (${v.s.fyStartMonth}月〜)`), [{ v: `個人のお客様の受注を売上計上日 (施工完了) の月で集計・出力 ${v.today.replaceAll("-", "/")}`, size: 9 }], []] as XCell[][];

  const products: XCell[][] = [
    ...head("畳・襖・障子・網戸"),
    ...blocks(v, v.kpis, (_k, rows) => [
      [H("月"), ...PRODUCT_CATS.flatMap((c) => [H(`${PRODUCT_LABEL[c]} 平均単価 (税抜)`), H(`${PRODUCT_LABEL[c]} 売上 (税込)`), H(`${PRODUCT_LABEL[c]} 枚数`)]), H("受注")],
      ...rows.map((m) => [
        T(monthLabel(m.month), m.month === "total" ? { bold: true } : {}),
        ...PRODUCT_CATS.flatMap((c) => [N(m.cats[c].unitPrice), N(m.cats[c].sales || null), N(m.cats[c].qty ? Math.round(m.cats[c].qty * 10) / 10 : null)]),
        N(m.orders),
      ]),
    ]),
  ];

  const mix = (name: string, cols: string[], pick: (m: ProductMonth) => Record<string, number>, orders: (m: ProductMonth) => number): XCell[][] => [
    ...head(name),
    [{ v: "1 物件に 2 種類以上あれば、それぞれの種類に 1 件ずつ数えます (物件件数は 1 件)。比率 = 種類の件数 ÷ 物件件数", size: 9 }],
    [],
    ...blocks(v, v.kpis, (k, rows) => {
      const all = mixCols(cols, pick(k.total));
      const t = orders(k.total);
      return [
        [H("月"), ...all.map(H), H("物件件数")],
        ...rows.map((m) => [T(monthLabel(m.month), m.month === "total" ? { bold: true } : {}), ...all.map((c) => N(pick(m)[c] || null)), N(orders(m))]),
        [T("比率"), ...all.map((c) => T(pctText(pick(k.total)[c] ?? 0, t), { align: "right" })), T("")],
      ];
    }),
  ];

  const extras: XCell[][] = [
    ...head("マイトスタット (防虫加工)・リフォーム"),
    ...blocks(v, v.kpis, (_k, rows) => [
      [H("月"), H("マイトスタット 件数"), H("マイトスタット 枚数"), H(`${v.s.reformMin.toLocaleString("ja-JP")}円以上のリフォーム 件数`), H("リフォーム 売上 (税込)")],
      ...rows.map((m) => [T(monthLabel(m.month), m.month === "total" ? { bold: true } : {}), N(m.mite.orders || null), N(m.mite.qty || null), N(m.reform.orders || null), N(m.reform.sales || null)]),
    ]),
  ];

  const sumNow = v.omoteNow.reduce((a, x) => a + x.qty, 0);
  const sumPrev = v.omotePrev.reduce((a, x) => a + x.qty, 0);
  const domestic = (list: { label: string; qty: number }[]) => list.filter((x) => v.s.domestic.includes(x.label)).reduce((a, x) => a + x.qty, 0);
  const counts: XCell[][] = [
    title(`畳表の出数 (${v.oy - 1}年11月〜${v.oy}年10月)`),
    [{ v: `畳表の種類ごとの枚数 (全てのお客様${v.storeIds.length === 1 ? ` · ${v.storeName(v.storeIds[0])}` : ""})`, size: 9 }],
    [],
    [H("種類"), H(`${v.oy - 1}年 (前年)`), H("比率"), H(`${v.oy}年`), H("比率")],
    ...v.omoteNow.map((x) => {
      const prev = v.omotePrev.find((p) => p.label === x.label)?.qty ?? 0;
      return [T(x.label), N(prev), T(pctText(prev, sumPrev), { align: "right" }), N(x.qty), T(pctText(x.qty, sumNow), { align: "right" })];
    }),
    [T("合計", { bold: true }), N(sumPrev, { bold: true }), T(""), N(sumNow, { bold: true }), T("")],
    [T(`国産 (${v.s.domestic.join("・")})`), N(domestic(v.omotePrev)), T(pctText(domestic(v.omotePrev), sumPrev), { align: "right" }), N(domestic(v.omoteNow)), T(pctText(domestic(v.omoteNow), sumNow), { align: "right" })],
  ];

  const gbp: XCell[][] = [title(`Google ビジネスプロフィール (${v.gy}年)`), []];
  for (const metric of ["calls", "web", "views"] as GbpMetric[]) {
    gbp.push([H(GBP_LABEL[metric]), ...Array.from({ length: 12 }, (_, i) => H(`${i + 1}月`)), H("合計")]);
    for (const st of v.gbpStores) {
      const vals = Array.from({ length: 12 }, (_, i) => v.gbp[`${st.id}|${v.gy}-${String(i + 1).padStart(2, "0")}`]?.[metric]);
      gbp.push([T(st.shortName ?? st.name), ...vals.map((x) => N(x ?? null)), N(vals.some((x) => x !== undefined) ? vals.reduce((a: number, x) => a + (x ?? 0), 0) : null, { bold: true })]);
    }
    gbp.push([]);
  }

  const page = { paper: 9, orientation: "landscape" as const, fitToWidth: true };
  return [
    { name: "畳・襖・障子・網戸", rows: products, widths: [12, ...PRODUCT_CATS.flatMap(() => [11, 12, 9]), 8], page },
    { name: "畳表の内訳", rows: mix("畳表の内訳 (件数ベース)", v.omoteCols, (m) => m.omote, (m) => m.omoteOrders), widths: [12, ...v.omoteCols.map(() => 10), 10], page },
    { name: "襖紙の内訳", rows: mix("襖紙の内訳 (件数ベース)", v.fusumaCols, (m) => m.fusuma, (m) => m.fusumaOrders), widths: [12, ...v.fusumaCols.map(() => 10), 10], page },
    { name: "マイト・リフォーム", rows: extras, widths: [12, 14, 14, 22, 16], page },
    { name: "畳表の出数", rows: counts, widths: [26, 12, 9, 12, 9], page },
    { name: "Googleビジネスプロフィール", rows: gbp, widths: [24, ...Array.from({ length: 12 }, () => 7), 9], page },
  ];
}
