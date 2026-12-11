/**
 * 画面・印刷・Excel で共通の範囲 (年度・店舗) の決め方
 */
import type { Database, StoreId, User } from "@/lib/db/types";
import { canSeeAllStoreFigures, canViewStoreFigures } from "@/lib/auth/permissions";
import { promoFyOf, promoKpiSettings } from "@/lib/ops-reports/promo-products";
import { planYears } from "./model";

export interface PromoPlanScope {
  fy: number;
  curFy: number;
  startMonth: number;
  /** 見られる店舗 (本部を除く) */
  visible: StoreId[];
  /** 表示する店舗 (絞り込みがあれば 1 店舗) */
  storeIds: StoreId[];
  /** 店舗の絞り込み ("" = 全店) */
  store: string;
  canAll: boolean;
  fyChoices: number[];
  storeName: (id: string) => string;
}

export function promoPlanScope(db: Pick<Database, "stores" | "settings">, user: User, sp: Record<string, string | undefined>, today: string): PromoPlanScope {
  const startMonth = promoKpiSettings(db).fyStartMonth;
  const curFy = promoFyOf(today, startMonth);
  const asked = Number(sp.pfy);
  const fy = Number.isInteger(asked) && asked >= 2015 && asked <= curFy + 2 ? asked : curFy;
  const visible = db.stores.filter((s) => s.kind !== "hq" && canViewStoreFigures(user, s.id)).map((s) => s.id);
  const canAll = canSeeAllStoreFigures(user);
  const store = canAll && sp.store && visible.includes(sp.store) ? sp.store : "";
  const storeIds = store ? [store] : visible;
  const years = new Set<number>([curFy + 1, curFy, curFy - 1, curFy - 2, curFy - 3, curFy - 4, ...planYears(db)]);
  return {
    fy,
    curFy,
    startMonth,
    visible,
    storeIds,
    store,
    canAll,
    fyChoices: [...years].filter((y) => y >= 2015).sort((a, b) => b - a),
    storeName: (id) => db.stores.find((s) => s.id === id)?.shortName ?? id,
  };
}
