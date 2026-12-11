/**
 * 年間チラシ計画の計算 (部数の配り方・店舗ごとの合計と費用・業者への発注の表)
 * このファイルは画面・サーバー・テストで共通に使う (サーバー専用の import をしない)
 */
import { type PlanLine, type PromoBudget, type PromoMedium, type PromoPlanYear, type PromoTownSet, type PromoVendor, type VendorArea, PROMO_MEDIA, lineCopies } from "./model";
import { applyAliases, townKey, vendorAreaTowns } from "./towns";

/** 整数の部数を重みで配る (端数は大きい順。合計は必ず total) */
export function spreadInt(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (!n) return [];
  const t = Math.max(0, Math.round(total));
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  const ws = sum > 0 ? w : w.map(() => 1);
  const s = sum > 0 ? sum : n;
  const raw = ws.map((x) => (t * x) / s);
  const out = raw.map((x) => Math.floor(x));
  let rest = t - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) out[order[k].i]++;
  return out;
}

export function householdIndex(towns: PromoTownSet): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of towns.towns) if (t.households && t.households > 0) m.set(townKey(t.name), t.households);
  return m;
}

/** 部数を町名へ配る (世帯数が分かる町だけならその比、分からなければ均等) */
export function spreadToTowns(copies: number, towns: string[], households: Map<string, number>): Map<string, number> {
  const keys = [...new Set(towns.map((t) => townKey(t)).filter(Boolean))];
  const out = new Map<string, number>();
  if (!keys.length) return out;
  const known = keys.every((k) => (households.get(k) ?? 0) > 0);
  const parts = spreadInt(copies, keys.map((k) => (known ? households.get(k)! : 1)));
  keys.forEach((k, i) => out.set(k, parts[i]));
  return out;
}

/** 発注エリアの町名 (登録した町名がなければ名前から) */
export function vendorAreaTownList(a: Pick<VendorArea, "towns" | "name">, aliases: PromoTownSet["aliases"] = []): string[] {
  const list = a.towns.length ? a.towns : vendorAreaTowns(a.name);
  return [...new Set(list.map((t) => applyAliases(townKey(t), aliases)).filter(Boolean))];
}

export interface LineTownCopies {
  /** 町名 → 部数 */
  towns: Map<string, number>;
  /** 町名に配れなかった部数 (発注エリアの指定のない行・町名の分からない発注エリア) */
  unplaced: number;
}

/** 計画の行の部数を町名へ配る */
export function lineTownCopies(line: Pick<PlanLine, "copies" | "areas">, vendorAreas: Map<string, VendorArea>, towns: PromoTownSet, households = householdIndex(towns)): LineTownCopies {
  const out = new Map<string, number>();
  let unplaced = 0;
  if (!line.areas.length) return { towns: out, unplaced: line.copies };
  for (const a of line.areas) {
    const va = a.vendorAreaId ? vendorAreas.get(a.vendorAreaId) : undefined;
    const list = va ? vendorAreaTownList(va, towns.aliases) : vendorAreaTownList({ towns: [], name: a.name }, towns.aliases);
    if (!list.length) {
      unplaced += a.copies;
      continue;
    }
    const weights = va?.households && list.length === 1 ? new Map([[list[0], va.households]]) : households;
    for (const [t, c] of spreadToTowns(a.copies, list, weights)) out.set(t, (out.get(t) ?? 0) + c);
  }
  return { towns: out, unplaced };
}

/* ---------------- 店舗ごとの合計・費用 ---------------- */

export const unitCost = (budget: PromoBudget, m: PromoMedium): number => (budget.prices[m]?.print ?? 0) + (budget.prices[m]?.delivery ?? 0);
export const lineCost = (budget: PromoBudget, l: Pick<PlanLine, "medium" | "copies" | "areas">): number => Math.round(lineCopies(l) * unitCost(budget, l.medium));

export interface StorePlanSummary {
  storeId: string;
  /** 店舗の配分部数 */
  allocated?: number;
  total: number;
  byMedium: Record<PromoMedium, number>;
  /** 按分の行の部数 */
  shared: number;
  /** 店舗別の行の部数 */
  storeOwn: number;
  /** 配分を超えた部数 (計画の合計 − 配分) */
  over: number;
  cost: number;
  /** 店舗の費用 (店舗別の行の費用) */
  storeCost: number;
  /** 配分を超えた部数の費用の目安 (店舗の行の 1 部あたりの平均) */
  overCost: number;
  ordered: number;
  distributed: number;
  lines: number;
}

const zeroMedia = (): Record<PromoMedium, number> => ({ posting: 0, newspaper: 0, freepaper: 0, other: 0 });

export function storeSummaries(plan: PromoPlanYear, storeIds: string[]): StorePlanSummary[] {
  return storeIds.map((sid) => {
    const lines = plan.lines.filter((l) => l.storeId === sid);
    const s: StorePlanSummary = { storeId: sid, allocated: plan.budget.stores[sid], total: 0, byMedium: zeroMedia(), shared: 0, storeOwn: 0, over: 0, cost: 0, storeCost: 0, overCost: 0, ordered: 0, distributed: 0, lines: lines.length };
    for (const l of lines) {
      const c = lineCopies(l);
      const cost = lineCost(plan.budget, l);
      s.total += c;
      s.byMedium[l.medium] += c;
      s.cost += cost;
      if (l.alloc === "store") {
        s.storeOwn += c;
        s.storeCost += cost;
      } else s.shared += c;
      if (l.ordered) s.ordered += c;
      if (l.distributed) s.distributed += c;
    }
    if (s.allocated !== undefined) s.over = Math.max(0, s.total - s.allocated);
    s.overCost = s.total ? Math.round((s.cost / s.total) * s.over) : 0;
    return s;
  });
}

export interface PlanTotals {
  total: number;
  allocated: number;
  byMedium: Record<PromoMedium, number>;
  cost: number;
  costByMedium: Record<PromoMedium, number>;
  /** 1 部あたりの平均の費用 */
  average: number;
}

export function planTotals(plan: PromoPlanYear, storeIds: string[]): PlanTotals {
  const set = new Set(storeIds);
  const t: PlanTotals = { total: 0, allocated: 0, byMedium: zeroMedia(), cost: 0, costByMedium: zeroMedia(), average: 0 };
  for (const sid of storeIds) t.allocated += plan.budget.stores[sid] ?? 0;
  for (const l of plan.lines) {
    if (!set.has(l.storeId)) continue;
    const c = lineCopies(l);
    const cost = lineCost(plan.budget, l);
    t.total += c;
    t.byMedium[l.medium] += c;
    t.cost += cost;
    t.costByMedium[l.medium] += cost;
  }
  t.average = t.total ? t.cost / t.total : 0;
  return t;
}

/** 店舗 × 月 の部数 (スプレッドシートの月ごとの表) */
export function monthGrid(plan: PromoPlanYear, storeIds: string[], months: string[]): Map<string, Map<string, PlanLine[]>> {
  const out = new Map<string, Map<string, PlanLine[]>>();
  for (const sid of storeIds) out.set(sid, new Map(months.map((m) => [m, []])));
  for (const l of plan.lines) {
    const row = out.get(l.storeId);
    const cell = row?.get(l.date.slice(0, 7));
    if (cell) cell.push(l);
  }
  return out;
}

/* ---------------- 業者への発注 ---------------- */

export interface OrderSheetRow {
  lineId: string;
  storeId: string;
  areaName: string;
  code?: string;
  towns: string[];
  copies: number;
}

export interface OrderSheet {
  /** 業者の ID (未定は "") */
  vendorId: string;
  vendorName: string;
  date: string;
  dateText?: string;
  medium: PromoMedium;
  lineIds: string[];
  rows: OrderSheetRow[];
  total: number;
  /** すべての行が発注済み */
  ordered: boolean;
  /** 一部の行が発注済み */
  partlyOrdered: boolean;
  distributed: boolean;
}

/** 業者 × 配布日 の部数表 */
export function orderSheets(plan: PromoPlanYear, vendors: PromoVendor[], vendorAreas: Map<string, VendorArea>, storeIds: string[], aliases: PromoTownSet["aliases"] = []): OrderSheet[] {
  const set = new Set(storeIds);
  const vname = new Map(vendors.map((v) => [v.id, v.name]));
  const groups = new Map<string, OrderSheet>();
  for (const l of plan.lines) {
    if (!set.has(l.storeId)) continue;
    const vid = l.vendorId && vname.has(l.vendorId) ? l.vendorId : "";
    const key = `${vid}|${l.date}|${vid ? "" : l.medium}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { vendorId: vid, vendorName: vid ? vname.get(vid)! : "業者未定", date: l.date, dateText: l.dateText, medium: l.medium, lineIds: [], rows: [], total: 0, ordered: true, partlyOrdered: false, distributed: true }));
    g.lineIds.push(l.id);
    if (l.ordered) g.partlyOrdered = true;
    else g.ordered = false;
    if (!l.distributed) g.distributed = false;
    if (l.areas.length) {
      for (const a of l.areas) {
        const va = a.vendorAreaId ? vendorAreas.get(a.vendorAreaId) : undefined;
        g.rows.push({ lineId: l.id, storeId: l.storeId, areaName: a.name, code: va?.code, towns: va ? vendorAreaTownList(va, aliases) : vendorAreaTownList({ towns: [], name: a.name }, aliases), copies: a.copies });
      }
    } else g.rows.push({ lineId: l.id, storeId: l.storeId, areaName: l.content ? `${l.content} (エリアの指定なし)` : "エリアの指定なし", towns: [], copies: l.copies });
    g.total += lineCopies(l);
  }
  return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.vendorName.localeCompare(b.vendorName, "ja"));
}

/** 媒体の表示の並び */
export const mediaInUse = (plan: PromoPlanYear): PromoMedium[] => PROMO_MEDIA.filter((m) => m !== "other" || plan.lines.some((l) => l.medium === "other"));
