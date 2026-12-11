/**
 * 販促の計画・町別反応率の Excel (画面・印刷と同じ計算)
 */
import type { XCell, XSheet } from "@/lib/xlsx-write";
import type { IndividualReport } from "./individual";
import type { OrderSheet, PlanTotals, StorePlanSummary } from "./calc";
import { type PromoPlanYear, PROMO_ALLOC_LABEL, PROMO_MEDIA, PROMO_MEDIUM_LABEL, lineCopies } from "./model";
import type { ReactionReport } from "./reaction";

const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF1FB", align: "center", wrap: true });
const T = (v: string | number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v ?? "", border: true, ...extra });
const N = (v: number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v === null || v === undefined ? "" : Math.round(v), border: true, num: true, align: "right", ...extra });
const D = (v: number | null | undefined, digits = 1): XCell => ({ v: v === null || v === undefined ? "" : Math.round(v * 10 ** digits) / 10 ** digits, border: true, align: "right" });
const ymd = (d: string) => d.replaceAll("-", "/");
const mon = (m: string) => `${Number(m.slice(5))}月`;

export const rateText = (r: number | undefined): string => (r === undefined ? "" : `${r.toFixed(2)}%`);

export function individualSheet(r: IndividualReport, storeName: (id: string) => string, today: string): XSheet {
  const rows: XCell[][] = [[{ v: `個人件数売上 ${r.fy}年度`, bold: true, size: 14 }], [{ v: `件数 = 個人のお客様の案件 (同じお客様の続けての案件は 1 件)・売上は税別・出力 ${ymd(today)}`, size: 9 }], []];
  for (const s of r.stores) {
    rows.push([{ v: `${storeName(s.storeId)}　目標客単価 ${s.unitTarget?.toLocaleString("ja-JP") ?? "-"} 円`, bold: true }]);
    rows.push([H("月"), H("前年実績 件数"), H("目標 件数"), H("実績 件数"), H("実績 売上 (税別)"), H("客単価"), H("目標との差")]);
    for (const m of s.months) rows.push([T(mon(m.month)), N(m.prior), N(m.target), N(m.actual.count), N(m.actual.sales), N(m.actual.count ? m.actual.sales / m.actual.count : undefined), N(m.target !== undefined ? m.actual.count - m.target : undefined)]);
    rows.push([T("合計", { bold: true }), N(s.total.prior, { bold: true }), N(s.total.target, { bold: true }), N(s.total.count, { bold: true }), N(s.total.sales, { bold: true }), N(s.total.unit, { bold: true }), N(s.total.target ? s.total.count - s.total.target : undefined, { bold: true })]);
    rows.push([]);
  }
  rows.push([{ v: "全店", bold: true }]);
  rows.push([H(""), H("前年実績 件数"), H("目標 件数"), H("実績 件数"), H("実績 売上 (税別)"), H("客単価")]);
  rows.push([T("合計", { bold: true }), N(r.total.prior), N(r.total.target), N(r.total.count), N(r.total.sales), N(r.total.unit)]);
  return { name: "個人件数売上", rows, widths: [10, 14, 12, 12, 16, 12, 12], page: { orientation: "portrait", fitToWidth: true } };
}

export function planSheets(plan: PromoPlanYear, summaries: StorePlanSummary[], totals: PlanTotals, storeName: (id: string) => string, vendorName: (id?: string) => string, today: string): XSheet[] {
  const head: XCell[][] = [[{ v: `年間チラシ計画 ${plan.fy}年度`, bold: true, size: 14 }], [{ v: `按分予算 ${plan.budget.totalCopies?.toLocaleString("ja-JP") ?? "-"} 部・出力 ${ymd(today)}`, size: 9 }], []];
  const sum: XCell[][] = [...head, [H("店舗"), H("配分部数"), H("計画の合計"), ...PROMO_MEDIA.map((m) => H(PROMO_MEDIUM_LABEL[m])), H("按分"), H("店舗別"), H("配分を超えた部数"), H("費用 (目安)"), H("店舗の費用 (店舗別)"), H("発注済み"), H("配布済み")]];
  for (const s of summaries) sum.push([T(storeName(s.storeId)), N(s.allocated), N(s.total), ...PROMO_MEDIA.map((m) => N(s.byMedium[m] || undefined)), N(s.shared), N(s.storeOwn), N(s.over), N(s.cost), N(s.storeCost), N(s.ordered), N(s.distributed)]);
  sum.push([T("合計", { bold: true }), N(totals.allocated), N(totals.total), ...PROMO_MEDIA.map((m) => N(totals.byMedium[m] || undefined)), T(""), T(""), T(""), N(totals.cost), T(""), T(""), T("")]);
  sum.push([]);
  sum.push([H("種類"), H("印刷費 (1 部)"), H("配布・折込 (1 部)"), H("部数"), H("費用")]);
  for (const m of PROMO_MEDIA) {
    const p = plan.budget.prices[m];
    if (!p && !totals.byMedium[m]) continue;
    sum.push([T(PROMO_MEDIUM_LABEL[m]), D(p?.print, 2), D(p?.delivery, 2), N(totals.byMedium[m]), N(totals.costByMedium[m])]);
  }
  const lines: XCell[][] = [...head, [H("店舗"), H("配布日"), H("種類"), H("業者"), H("内容"), H("按分 / 店舗別"), H("部数"), H("発注エリアごとの部数"), H("発注"), H("配布"), H("メモ")]];
  for (const l of plan.lines.filter((x) => summaries.some((s) => s.storeId === x.storeId))) {
    lines.push([T(storeName(l.storeId)), T(l.dateText ? `${ymd(l.date)} (${l.dateText})` : ymd(l.date)), T(PROMO_MEDIUM_LABEL[l.medium]), T(vendorName(l.vendorId)), T(l.content), T(PROMO_ALLOC_LABEL[l.alloc]), N(lineCopies(l)), T(l.areas.map((a) => `${a.name} ${a.copies}`).join(" / "), { wrap: true }), T(l.ordered ? "発注済み" : ""), T(l.distributed ? "配布済み" : ""), T(l.note ?? "")]);
  }
  return [
    { name: "店舗の合計", rows: sum, widths: [10, 12, 12, 12, 12, 12, 10, 10, 10, 14, 12, 14, 10, 10], page: { orientation: "landscape", fitToWidth: true } },
    { name: "計画の行", rows: lines, widths: [8, 18, 14, 16, 22, 10, 10, 40, 8, 8, 20], page: { orientation: "landscape", fitToWidth: true } },
  ];
}

export function orderSheetXlsx(sheets: OrderSheet[], storeName: (id: string) => string, today: string): XSheet[] {
  const used = new Set<string>();
  return sheets.map((s) => {
    let name = `${s.date.slice(5).replace("-", "")} ${s.vendorName}`.replace(/[\\/?*[\]:]/g, "").slice(0, 28);
    for (let i = 2; used.has(name); i++) name = `${name.slice(0, 25)} ${i}`;
    used.add(name);
    const rows: XCell[][] = [
      [{ v: `部数表 ${s.vendorName}`, bold: true, size: 14 }],
      [{ v: `配布日 ${ymd(s.date)}${s.dateText ? ` (${s.dateText})` : ""}・${PROMO_MEDIUM_LABEL[s.medium]}・合計 ${s.total.toLocaleString("ja-JP")} 部・出力 ${ymd(today)}`, size: 10 }],
      [],
      [H("店舗"), H("番号"), H("発注エリア"), H("町名"), H("部数")],
    ];
    for (const r of s.rows) rows.push([T(storeName(r.storeId)), T(r.code ?? ""), T(r.areaName), T(r.towns.join("・"), { wrap: true }), N(r.copies)]);
    rows.push([T("合計", { bold: true }), T(""), T(""), T(""), N(s.total, { bold: true })]);
    return { name, rows, widths: [10, 8, 30, 40, 10], page: { orientation: "portrait", fitToWidth: true } };
  });
}

export function reactionSheets(r: ReactionReport, storeName: (id: string) => string, today: string): XSheet[] {
  const out: XSheet[] = [];
  for (const s of r.stores) {
    const rows: XCell[][] = [
      [{ v: `町別反応率 ${storeName(s.storeId)} (${r.fy}年度の予測)`, bold: true, size: 14 }],
      [{ v: `反応率 = 個人件数 ÷ 配布部数 × 100 (%)・実績は暦年・${r.historyYears.length ? `${r.historyYears.join("・")} 年は取り込んだ値・` : ""}出力 ${ymd(today)}`, size: 9 }],
      [],
      [H("エリア"), H(`${r.fy}年度 予測反応率`), H("予定部数"), H("予測件数"), ...r.years.flatMap((y) => [H(`${y}年 反応率`), H(`${y}年 件数`), H(`${y}年 部数`)]), H(`${r.fy}年度 計画部数`), H("配布済み"), H("件数"), H("反応率")],
    ];
    const line = (name: string, f: { rate?: number; copies?: number; customers?: number }, ys: Record<number, { rate?: number; customers?: number; copies?: number }>, p: { planned: number; distributed: number; customers: number; rate?: number }, bold = false) => [
      T(name, { bold, wrap: true }),
      T(rateText(f.rate)),
      N(f.copies),
      D(f.customers),
      ...r.years.flatMap((y) => [T(rateText(ys[y]?.rate)), D(ys[y]?.customers, 2), N(ys[y]?.copies)]),
      N(p.planned),
      N(p.distributed),
      N(p.customers),
      T(rateText(p.rate)),
    ];
    for (const a of s.rows) rows.push(line(a.area.name, a.forecast, a.years, a.fyPlan));
    rows.push(line("合計", s.total.forecast, s.total.years, s.total.fyPlan, true));
    out.push({ name: `反応率 ${storeName(s.storeId)}`.slice(0, 30), rows, widths: [36, 10, 10, 10, ...r.years.flatMap(() => [10, 8, 10]), 10, 10, 8, 10], page: { orientation: "landscape", fitToWidth: true } });
  }
  if (r.unmapped.length) {
    const rows: XCell[][] = [[{ v: "どのエリアにも入らない町名", bold: true, size: 14 }], [], [H("店舗"), H("町名"), H("件数 (直近 3 年)"), H("計画の部数"), H("見つけたところ")]];
    for (const u of r.unmapped) rows.push([T(storeName(u.storeId)), T(u.town), N(u.customers), N(u.copies), T(u.from.map((x) => (x === "customer" ? "お客様の住所" : "発注エリア")).join("・"))]);
    out.push({ name: "エリアにない町名", rows, widths: [10, 30, 14, 12, 20] });
  }
  return out;
}
