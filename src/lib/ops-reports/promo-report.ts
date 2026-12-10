import type { Database, Store, StoreId, User } from "@/lib/db/types";
import { canSeeAllStoreFigures } from "@/lib/auth/permissions";
import { salesFacts } from "@/lib/assistant/facts";
import { scopeStores } from "@/lib/ops-reports/promo-analysis";
import {
  OMOTE_GROUPS,
  omoteCounts,
  productKpis,
  promoFyMonths,
  promoFyOf,
  promoKpiSettings,
  readGbp,
  type GbpValues,
  type ProductKpi,
  type ProductMonth,
  type PromoKpiSettings,
} from "@/lib/ops-reports/promo-products";

/**
 * 販促の商品の KPI の画面・印刷・Excel・CSV で共通の集計 (販促と媒体の分析 → 商品の KPI。src/lib/ops-reports/promo-products.ts)。
 * 年度・畳表の出数の年・Google ビジネスプロフィールの年・店舗の決め方をここにまとめ、どこから出しても同じ数字にする。
 * user = 閲覧の範囲の写し (policyReader)
 */
export interface PromoKpiView {
  s: PromoKpiSettings;
  today: string;
  /** 今の年度 */
  curFy: number;
  /** 表示の年度 (pfy) */
  fy: number;
  months: string[];
  storeIds: StoreId[];
  /** 全店舗を見られる */
  canAll: boolean;
  /** 店舗ごと (+ 全店 storeId = "all") */
  kpis: ProductKpi[];
  /** 表示する店舗 (store の指定、なければ全店) */
  view?: ProductKpi;
  /** 今月までの月 (先の月は空なので出さない) */
  shownMonths: string[];
  omoteCols: string[];
  fusumaCols: string[];
  /** 畳表の出数の年 (oy 年 = oy-1 年 11 月〜oy 年 10 月) */
  oy: number;
  omoteNow: { label: string; qty: number }[];
  omotePrev: { label: string; qty: number }[];
  /** Google ビジネスプロフィールの年 (暦年) */
  gy: number;
  gbp: Record<string, GbpValues>;
  gbpStores: Store[];
  storeName: (id: StoreId | "all") => string;
}

export function promoKpiView(db: Database, user: User, sp: Record<string, string | undefined>, today: string): PromoKpiView {
  const s = promoKpiSettings(db);
  const storeIds = scopeStores(db, user, sp.store).filter((id) => db.stores.find((x) => x.id === id)?.kind === "store");
  const canAll = canSeeAllStoreFigures(user);
  const curFy = promoFyOf(today, s.fyStartMonth);
  const fy = Number(sp.pfy) >= 2015 && Number(sp.pfy) <= curFy + 1 ? Number(sp.pfy) : curFy;
  const months = promoFyMonths(fy, s.fyStartMonth);
  const facts = salesFacts(db).facts;
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const kpis = productKpis(facts, customers, storeIds, months, s);
  const view = (sp.store && kpis.find((k) => k.storeId === sp.store)) || kpis.find((k) => k.storeId === "all") || kpis[0];
  const shownMonths = months.filter((m) => m <= today.slice(0, 7));
  // 畳表の出数 (11 月〜翌 10 月。シートの「2025年」= 2024-11〜2025-10)
  const y = Number(today.slice(0, 4));
  const oy = Number(sp.oy) >= 2015 && Number(sp.oy) <= y + 1 ? Number(sp.oy) : Number(today.slice(5, 7)) >= 11 ? y + 1 : y;
  const omoteNow = omoteCounts(facts, `${oy - 1}-11-01`, `${oy}-10-31`, s, storeIds);
  const omotePrev = omoteCounts(facts, `${oy - 2}-11-01`, `${oy - 1}-10-31`, s, storeIds);
  const gy = Number(sp.gy) >= 2015 && Number(sp.gy) <= y ? Number(sp.gy) : y;
  return {
    s,
    today,
    curFy,
    fy,
    months,
    storeIds,
    canAll,
    kpis,
    view,
    shownMonths,
    omoteCols: [...OMOTE_GROUPS],
    fusumaCols: [...s.fusuma.map((r) => r.label), "その他"],
    oy,
    omoteNow,
    omotePrev,
    gy,
    gbp: readGbp(db),
    gbpStores: db.stores.filter((x) => canAll || storeIds.includes(x.id)),
    storeName: (id) => (id === "all" ? "全店" : (db.stores.find((x) => x.id === id)?.shortName ?? id)),
  };
}

/** 表示する月 (今月まで) */
export function shownOf(k: ProductKpi, v: Pick<PromoKpiView, "shownMonths">): ProductMonth[] {
  return k.months.filter((m) => v.shownMonths.includes(m.month));
}

/** 件数ベースの表の列 (設定の列 + 設定にない種類の列) */
export function mixCols(cols: string[], total: Record<string, number>): string[] {
  return [...cols, ...Object.keys(total).filter((k) => !cols.includes(k))];
}

/** 比率 (種類の件数 ÷ 物件件数) */
export function pctText(a: number, b: number): string {
  return b ? `${((a / b) * 100).toFixed(1)}%` : "-";
}
