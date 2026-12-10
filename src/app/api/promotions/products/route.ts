import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canViewPromoAnalysis } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toCsv } from "@/lib/csv";
import { toDateKey } from "@/lib/format";
import { GBP_LABEL, PRODUCT_CATS, PRODUCT_LABEL, type GbpMetric } from "@/lib/ops-reports/promo-products";
import { mixCols, promoKpiView } from "@/lib/ops-reports/promo-report";
import { promoKpiSheets } from "@/lib/ops-reports/promo-report-xlsx";
import { writeXlsx } from "@/lib/xlsx-write";

export const maxDuration = 60;

const SECTIONS = { products: "畳・襖・障子・網戸", omote_mix: "畳表の内訳", fusuma_mix: "襖紙の内訳", extras: "マイトスタット・リフォーム", omote_counts: "畳表の出数", gbp: "Google ビジネスプロフィール" } as const;
type Section = keyof typeof SECTIONS;

/**
 * 販促と媒体の分析 → 商品の KPI の CSV (画面 /promotions?tab=products と同じ集計。src/lib/ops-reports/promo-report.ts の promoKpiView)
 * /api/promotions/products?section=products|omote_mix|fusuma_mix|extras|omote_counts|gbp &pfy=2026 &oy=2025 &gy=2026 &store=koshi
 * section=all&format=xlsx = すべての表の Excel (月 1 回の全体会議用。店舗ごと + 全店)
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const sessionUser = await getSessionUser();
  if (!sessionUser) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const db = await syncDb();
  const user = policyReader(db, sessionUser);
  if (!canViewPromoAnalysis(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const sp = Object.fromEntries(new URL(req.url).searchParams.entries());
  const today = toDateKey(new Date());
  const v = promoKpiView(db, user, sp, today);
  const { s, fy, storeIds } = v;
  const storeName = (id: string) => (id === "all" ? "全店" : (db.stores.find((x) => x.id === id)?.name ?? id));
  if (sp.section === "all" && sp.format === "xlsx") {
    const buf = writeXlsx(promoKpiSheets(v));
    const label = `商品の KPI (すべての表 · ${fy}年度 · ${storeIds.length === 1 ? storeName(storeIds[0]) : "全店"})`;
    await mutate((d) => {
      addAudit(d, { userId: sessionUser.id, action: "export", entity: "data", entityId: "promo_products_all", entityLabel: label, summary: `データを書き出し: ${label} (Excel)`, storeId: storeIds.length === 1 ? storeIds[0] : undefined });
    });
    const file = `販促KPI_${fy}年度${storeIds.length === 1 ? `_${storeName(storeIds[0])}` : ""}_${today.replaceAll("-", "")}.xlsx`;
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="promo-kpi.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  const section = (sp.section ?? "products") as Section;
  if (!(section in SECTIONS)) return NextResponse.json({ error: "unknown section" }, { status: 400 });
  const rows: (string | number | null)[][] = [];
  if (section === "omote_counts") {
    const oy = v.oy;
    const list = v.omoteNow;
    const total = list.reduce((a, x) => a + x.qty, 0);
    rows.push([`畳表の出数 (${oy - 1}-11〜${oy}-10)`, "枚数", "比率"]);
    for (const x of list) rows.push([x.label, x.qty, total ? `${((x.qty / total) * 100).toFixed(2)}%` : ""]);
    rows.push(["合計", total, ""]);
  } else if (section === "gbp") {
    const gy = v.gy;
    const gbp = v.gbp;
    const stores = v.gbpStores;
    for (const m of ["calls", "web", "views"] as GbpMetric[]) {
      rows.push([`${gy}年 ${GBP_LABEL[m]}`, ...Array.from({ length: 12 }, (_, i) => `${i + 1}月`), "合計"]);
      for (const st of stores) {
        const vals = Array.from({ length: 12 }, (_, i) => gbp[`${st.id}|${gy}-${String(i + 1).padStart(2, "0")}`]?.[m] ?? null);
        rows.push([st.name, ...vals, vals.reduce((a: number, v) => a + (v ?? 0), 0)]);
      }
      rows.push([]);
    }
  } else {
    const kpis = v.kpis;
    if (section === "products") {
      rows.push(["店舗", "月", ...PRODUCT_CATS.flatMap((c) => [`${PRODUCT_LABEL[c]} 平均単価 (税抜)`, `${PRODUCT_LABEL[c]} 売上 (税込)`, `${PRODUCT_LABEL[c]} 枚数`]), "受注"]);
      for (const k of kpis) for (const m of [...k.months, k.total]) rows.push([storeName(k.storeId), m.month === "total" ? "累計" : m.month, ...PRODUCT_CATS.flatMap((c) => [m.cats[c].unitPrice, m.cats[c].sales, m.cats[c].qty]), m.orders]);
    } else if (section === "omote_mix" || section === "fusuma_mix") {
      // 1 物件に 2 種類以上あれば、それぞれの種類に 1 件ずつ。物件件数は 1 件
      const pick = (m: (typeof kpis)[number]["total"]) => (section === "omote_mix" ? m.omote : m.fusuma);
      const orders = (m: (typeof kpis)[number]["total"]) => (section === "omote_mix" ? m.omoteOrders : m.fusumaOrders);
      const cols = mixCols(section === "omote_mix" ? v.omoteCols : v.fusumaCols, Object.assign({}, ...kpis.map((k) => pick(k.total))));
      rows.push(["店舗", "月", ...cols, "物件件数"]);
      for (const k of kpis)
        for (const m of [...k.months, k.total]) {
          const mix = pick(m);
          rows.push([storeName(k.storeId), m.month === "total" ? "累計" : m.month, ...cols.map((c) => mix[c] ?? 0), orders(m)]);
        }
    } else {
      rows.push(["店舗", "月", "マイトスタット 件数", "マイトスタット 枚数", `${s.reformMin}円以上のリフォーム 件数`, "リフォーム 売上 (税込)"]);
      for (const k of kpis) for (const m of [...k.months, k.total]) rows.push([storeName(k.storeId), m.month === "total" ? "累計" : m.month, m.mite.orders, m.mite.qty, m.reform.orders, m.reform.sales]);
    }
  }
  const label = `商品の KPI (${SECTIONS[section]} · ${fy}年度 · ${storeIds.length === 1 ? storeName(storeIds[0]) : "全店"})`;
  await mutate((d) => {
    addAudit(d, { userId: sessionUser.id, action: "export", entity: "data", entityId: `promo_products_${section}`, entityLabel: label, summary: `データを書き出し: ${label}`, storeId: storeIds.length === 1 ? storeIds[0] : undefined });
  });
  const name = `promo_products_${section}_${fy}${storeIds.length === 1 ? `_${storeIds[0]}` : ""}.csv`;
  return new NextResponse(toCsv(rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}` } });
}
