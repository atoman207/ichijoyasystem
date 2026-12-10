import type { XCell, XSheet } from "@/lib/xlsx-write";
import type { PostingKpiReport, StaffPostingStat, StorePostingStat } from "@/lib/posting-kpi";

/**
 * ポスティングの KPI の Excel (KPI → ポスティング の「Excel」。/api/kpi/posting?week=)。
 * シート = 全店舗の比較 / 担当者別 / 推移 / 物件の明細。値は画面・印刷と同じ (postingKpiReport)
 */

export interface PostingSheetNames {
  store: (id: string) => string;
  user: (id: string) => string;
  userStore: (id: string) => string;
  customerVisible: (storeId: string) => boolean;
}

const B = { border: true } as const;
const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF1FB", align: "center", wrap: true });
const T = (v: string | number | null | undefined, extra: Record<string, unknown> = {}): XCell => ({ v: v ?? "", ...B, ...extra });
const N = (v: number | null | undefined): XCell => ({ v: v ?? "", ...B, num: true, align: "right" });
const A = (v: number | null | undefined): XCell => ({ v: v === null || v === undefined ? "" : Math.round(v * 10) / 10, ...B, align: "right" });
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const ymd = (d: string) => d.replaceAll("-", "/");

function judge(r: Pick<StorePostingStat, "target" | "achieved" | "rate">): string {
  if (r.target === undefined) return "";
  if (r.achieved === undefined) return "物件なし";
  return `${r.achieved ? "達成" : "未達"} (${r.rate}%)`;
}

const diff = (cur: number | null, prev: number | null | undefined) => (cur === null || prev === null || prev === undefined ? null : Math.round((cur - prev) * 10) / 10);

export function postingKpiSheets(r: PostingKpiReport, names: PostingSheetNames, today: string): XSheet[] {
  const title = `ポスティング KPI ${ymd(r.from)}(月) 〜 ${ymd(r.to)}(日)`;
  const sub = `個人のお客様の物件・集計日 = 配った日・1 物件あたりの平均配布枚数 = 配布枚数 ÷ 物件件数 (目標は店舗全体で判断)・前週 = ${ymd(r.prevFrom)} 〜 ${ymd(r.prevTo)}・出力 ${ymd(today)}`;

  const prevStores = new Map(r.prevStores.map((s) => [s.storeId, s]));
  const storeRows: XCell[][] = [
    [{ v: title, bold: true, size: 14 }],
    [{ v: sub, size: 9 }],
    [],
    ["店舗", "物件件数", "うち配れなかった", "配布枚数", "1物件あたり", "目標", "達成", "前週の物件件数", "前週の1物件あたり", "前週との差"].map(H),
    ...r.stores.map((s) => {
      const p = prevStores.get(s.storeId);
      const all = s.storeId === "all";
      return [
        T(all ? "全店" : names.store(s.storeId), all ? { bold: true } : {}),
        N(s.properties),
        N(s.notPosted),
        N(s.sheets),
        A(s.avg),
        all ? T("") : A(s.target),
        T(all ? "" : judge(s)),
        N(p?.properties),
        A(p?.avg),
        A(diff(s.avg, p?.avg)),
      ];
    }),
  ];

  const prevStaff = new Map(r.prevStaff.map((s) => [s.userId, s]));
  const staffRow = (s: StaffPostingStat): XCell[] => {
    const p = prevStaff.get(s.userId);
    return [T(names.user(s.userId)), T(names.userStore(s.userId)), N(s.properties), N(s.sheets), A(s.avg), A(s.target), T(judge(s)), N(p?.properties), A(p?.avg)];
  };
  const staffRows: XCell[][] = [
    [{ v: `${title} 担当者別`, bold: true, size: 14 }],
    [{ v: "物件件数 = この週の物件のうち、その人が引取か現地見積に行った物件。配布枚数 = その人が配った枚数。個人の目標は店舗の目標で見ない人 (本部の社員など) だけ", size: 9 }],
    [],
    ["担当者", "所属", "物件件数 (引取・現地見積)", "配布枚数", "1物件あたり", "個人の目標", "達成", "前週の物件件数", "前週の1物件あたり"].map(H),
    ...r.staff.map(staffRow),
  ];

  const ids = [...new Set(r.trend.flatMap((w) => w.stores.map((s) => s.storeId)))];
  const trendRows: XCell[][] = [
    [{ v: "ポスティング KPI 週ごとの推移", bold: true, size: 14 }],
    [{ v: "上段 = 1 物件あたりの平均配布枚数、下段 = 物件件数", size: 9 }],
    [],
    [H("店舗"), H(""), ...r.trend.map((w) => H(`${md(w.from)}〜${md(w.to)}`))],
    ...ids.flatMap((id) => {
      const name = id === "all" ? "全店" : names.store(id);
      const cells = r.trend.map((w) => w.stores.find((s) => s.storeId === id));
      return [
        [T(name, { bold: id === "all" }), T("1物件あたり"), ...cells.map((s) => A(s && s.properties ? s.avg : null))],
        [T(""), T("物件件数"), ...cells.map((s) => N(s?.properties ?? 0))],
      ];
    }),
  ];

  const propRows: XCell[][] = [
    [{ v: `${title} 物件の明細`, bold: true, size: 14 }],
    [],
    ["配った日", "店舗", "受注番号", "お客様", "配った人・枚数", "配布枚数", "地域", "引取・現地見積"].map(H),
    ...r.properties.map((p) => [
      T(ymd(p.date)),
      T(names.store(p.storeId)),
      T(p.number),
      T(names.customerVisible(p.storeId) ? p.customerName : "(閲覧の範囲外)"),
      T(p.status === "none" ? "配れなかった" : p.entries.map((e) => `${names.user(e.userId)} ${e.count}`).join("・")),
      N(p.sheets),
      T(p.area ?? ""),
      T(p.visitors.map((id) => names.user(id)).join("・")),
    ]),
  ];

  const page = { paper: 9, orientation: "landscape" as const, fitToWidth: true };
  return [
    { name: "全店舗の比較", rows: storeRows, widths: [14, 10, 10, 10, 11, 9, 14, 12, 13, 11], page },
    { name: "担当者別", rows: staffRows, widths: [16, 10, 14, 10, 11, 10, 14, 12, 13], page },
    { name: "推移", rows: trendRows, widths: [12, 12, ...r.trend.map(() => 11)], page },
    { name: "物件の明細", rows: propRows, widths: [11, 10, 14, 20, 30, 10, 14, 20], page },
  ];
}
