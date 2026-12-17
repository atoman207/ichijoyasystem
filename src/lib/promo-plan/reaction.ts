/**
 * 町別反応率 (反応率エリア × 年)
 * - 件数 = 個人のお客様の案件 (KPI の個人件数と同じ。リピートは数えない) を、受注の現場の住所 (なければお客様の住所) の町名で数える。店舗 = 受注の店舗
 * - 部数 = 年間チラシ計画の「配布済み」の行 (発注エリアの部数を町名へ配る) + 販促の記録のチラシ (実施済み)
 * - 実績は暦年 (1〜12 月)、計画・予測は年度。スプレッドシートから取り込んだ年はその値を使う (システムに配布の記録がないため)
 * - 反応率 = 件数 ÷ 部数 × 100
 */
import { caseUnits, repeatExclusions, kpiBasis } from "@/lib/kpi-basis";
import type { Database, Order } from "@/lib/db/types";
import { promoFyOf } from "@/lib/ops-reports/promo-products";
import { householdIndex, lineTownCopies, vendorAreaTownList } from "./calc";
import { type ResponseArea, type ReactionValue, type PromoTownSet, allVendorAreas, planYears, readAreas, readForecast, readHistory, readPlan, readTowns } from "./model";
import { applyAliases, bestMatch, matchScore, splitAreaLabel, splitTownName, townKey, townOfAddress } from "./towns";

type ReactionDb = Pick<Database, "orders" | "customers" | "settings" | "promotions">;

export const rateOf = (customers: number | undefined, copies: number | undefined): number | undefined => (copies && copies > 0 && customers !== undefined ? (customers / copies) * 100 : undefined);

/* ---------------- 町名 → 反応率エリア ---------------- */

export interface AreaMatcher {
  /** 店舗の反応率エリアのうち、町名に一番よく合うもの */
  areaOf(storeId: string, town: string): ResponseArea | undefined;
  areas: ResponseArea[];
}

export function areaMatcher(areas: ResponseArea[], aliases: PromoTownSet["aliases"] = []): AreaMatcher {
  const byStore = new Map<string, ResponseArea[]>();
  for (const a of areas) byStore.set(a.storeId, [...(byStore.get(a.storeId) ?? []), a]);
  const cache = new Map<string, ResponseArea | undefined>();
  return {
    areas,
    areaOf(storeId, town) {
      const t = applyAliases(townKey(town), aliases);
      if (!t) return undefined;
      const k = `${storeId}|${t}`;
      if (cache.has(k)) return cache.get(k);
      let best: ResponseArea | undefined;
      let score = 0;
      for (const a of byStore.get(storeId) ?? []) {
        const s = bestMatch(a.towns, t, a.exclude);
        if (s > score) {
          score = s;
          best = a;
        }
      }
      cache.set(k, best);
      return best;
    },
  };
}

/* ---------------- 件数 (町名ごと) ---------------- */

export interface CountedOrder {
  orderId: string;
  storeId: string;
  /** 数える月 (YYYY-MM) */
  month: string;
  date: string;
  town: string;
  address: string;
  customerId: string;
}

/** 町名ごとに数える個人のお客様の案件 */
export function countedOrders(db: Pick<Database, "orders" | "customers" | "settings">, aliases: PromoTownSet["aliases"] = []): CountedOrder[] {
  const basis = kpiBasis(db);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const out: CountedOrder[] = [];
  for (const u of caseUnits(db.orders, basis.repeatMonths, repeatExclusions(db.customers))) {
    if (u.repeat) continue;
    const c = customers.get(u.customerId);
    if (c?.type === "corporate") continue;
    const o = orders.get(u.orderId) as Order | undefined;
    const address = (o?.siteAddress?.trim() || c?.address?.trim() || "").trim();
    const town = applyAliases(townOfAddress(address), aliases);
    out.push({ orderId: u.orderId, storeId: u.storeId, month: u.month, date: u.date, town, address, customerId: u.customerId });
  }
  return out;
}

/* ---------------- 部数 (町名ごと) ---------------- */

export interface DistributedCopies {
  storeId: string;
  date: string;
  town: string;
  copies: number;
  /** plan = 年間チラシ計画の配布済みの行 / promotion = 販促の記録 */
  source: "plan" | "promotion";
  sourceId: string;
}

/** 配布した部数 (町名ごと。町名の分からない部数は town = "") */
export function distributedCopies(db: Pick<Database, "settings" | "promotions">, towns: PromoTownSet = readTowns(db)): DistributedCopies[] {
  const vendorAreas = allVendorAreas(db);
  const households = householdIndex(towns);
  const out: DistributedCopies[] = [];
  for (const fy of planYears(db)) {
    for (const l of readPlan(db, fy).lines) {
      if (!l.distributed) continue;
      const tc = lineTownCopies(l, vendorAreas, towns, households);
      for (const [t, c] of tc.towns) out.push({ storeId: l.storeId, date: l.date, town: t, copies: c, source: "plan", sourceId: l.id });
      if (tc.unplaced) out.push({ storeId: l.storeId, date: l.date, town: "", copies: tc.unplaced, source: "plan", sourceId: l.id });
    }
  }
  for (const p of db.promotions ?? []) {
    if (p.kind !== "flyer" || p.status !== "done") continue;
    const parts = p.areas.length ? p.areas : [{ area: "", copies: p.copies }];
    for (const a of parts) {
      const list = a.area ? splitAreaLabel(a.area).towns.map((t) => applyAliases(townKey(t), towns.aliases)).filter(Boolean) : [];
      if (!list.length) {
        out.push({ storeId: p.storeId, date: p.startDate, town: "", copies: a.copies, source: "promotion", sourceId: p.id });
        continue;
      }
      const per = list.map(() => Math.floor(a.copies / list.length));
      per[0] += a.copies - per.reduce((x, y) => x + y, 0);
      list.forEach((t, i) => out.push({ storeId: p.storeId, date: p.startDate, town: t, copies: per[i], source: "promotion", sourceId: p.id }));
    }
  }
  return out;
}

/* ---------------- エリアごとの表 ---------------- */

export interface ReactionCell extends ReactionValue {
  /** sheet = スプレッドシートから取り込んだ値 / system = システムの記録から計算 */
  source: "sheet" | "system";
}

export interface ReactionForecastCell {
  rate?: number;
  /** rate の出どころ */
  rateSource?: "manual" | "sheet" | "actual";
  copies?: number;
  copiesSource?: "plan" | "sheet";
  customers?: number;
}

export interface ReactionAreaRow {
  area: ResponseArea;
  /** 暦年 → 実績 */
  years: Record<number, ReactionCell>;
  forecast: ReactionForecastCell;
  /** 年度の計画と実績 */
  fyPlan: { planned: number; distributed: number; customers: number; rate?: number };
}

export interface ReactionStore {
  storeId: string;
  rows: ReactionAreaRow[];
  total: { years: Record<number, ReactionValue>; forecast: ReactionForecastCell; fyPlan: { planned: number; distributed: number; customers: number; rate?: number } };
  /** エリアに入らなかった件数・部数 */
  outside: { customers: Record<number, number>; copies: Record<number, number>; fyCustomers: number };
}

export interface UnmappedTown {
  storeId: string;
  town: string;
  /** 直近の年の件数 */
  customers: number;
  copies: number;
  /** customer = お客様の住所 / vendor = 発注エリア */
  from: ("customer" | "vendor")[];
}

export interface ReactionReport {
  fy: number;
  years: number[];
  historyYears: number[];
  stores: ReactionStore[];
  unmapped: UnmappedTown[];
  /** 住所のない (町名の分からない) 件数 (店舗 → 件数。表示の年の合計) */
  noAddress: Record<string, number>;
}

/** 表示する暦年 (取り込んだ年 + それより後の今年まで。最大 6 年) */
export function reactionYears(historyYears: number[], today: string): number[] {
  const thisYear = Number(today.slice(0, 4));
  const set = new Set(historyYears);
  const from = historyYears.length ? Math.max(...historyYears) + 1 : thisYear - 2;
  for (let y = from; y <= thisYear; y++) set.add(y);
  return [...set].sort((a, b) => b - a).slice(0, 6);
}

export function reactionReport(db: ReactionDb, fy: number, storeIds: string[], today: string, startMonth = 7): ReactionReport {
  const towns = readTowns(db);
  const areas = readAreas(db).filter((a) => storeIds.includes(a.storeId));
  const matcher = areaMatcher(areas, towns.aliases);
  const history = readHistory(db);
  const forecast = readForecast(db)[String(fy)] ?? {};
  const years = reactionYears(history.years, today);
  const histYears = new Set(history.years);
  const yearSet = new Set(years);
  const stores = new Set(storeIds);

  // 件数
  const custBy = new Map<string, number>(); // area|year
  const custFy = new Map<string, number>(); // area
  const outsideCust = new Map<string, number>(); // store|year
  const outsideFy = new Map<string, number>();
  const unmapped = new Map<string, UnmappedTown>();
  const noAddress: Record<string, number> = {};
  const recentYears = new Set(years.slice(0, 3));
  for (const c of countedOrders(db, towns.aliases)) {
    if (!stores.has(c.storeId)) continue;
    const y = Number(c.month.slice(0, 4));
    const inFy = promoFyOf(`${c.month}-01`, startMonth) === fy;
    if (!c.town) {
      if (yearSet.has(y)) noAddress[c.storeId] = (noAddress[c.storeId] ?? 0) + 1;
      continue;
    }
    const a = matcher.areaOf(c.storeId, c.town);
    if (a) {
      if (yearSet.has(y)) custBy.set(`${a.id}|${y}`, (custBy.get(`${a.id}|${y}`) ?? 0) + 1);
      if (inFy) custFy.set(a.id, (custFy.get(a.id) ?? 0) + 1);
    } else {
      if (yearSet.has(y)) outsideCust.set(`${c.storeId}|${y}`, (outsideCust.get(`${c.storeId}|${y}`) ?? 0) + 1);
      if (inFy) outsideFy.set(c.storeId, (outsideFy.get(c.storeId) ?? 0) + 1);
      if (recentYears.has(y) && areas.some((x) => x.storeId === c.storeId)) {
        const k = `${c.storeId}|${c.town}`;
        const u = unmapped.get(k) ?? { storeId: c.storeId, town: c.town, customers: 0, copies: 0, from: [] };
        u.customers++;
        if (!u.from.includes("customer")) u.from.push("customer");
        unmapped.set(k, u);
      }
    }
  }

  // 部数 (配布済み)
  const copyBy = new Map<string, number>();
  const outsideCopy = new Map<string, number>();
  for (const d of distributedCopies(db, towns)) {
    if (!stores.has(d.storeId)) continue;
    const y = Number(d.date.slice(0, 4));
    if (!yearSet.has(y)) continue;
    const a = d.town ? matcher.areaOf(d.storeId, d.town) : undefined;
    if (a) copyBy.set(`${a.id}|${y}`, (copyBy.get(`${a.id}|${y}`) ?? 0) + d.copies);
    else outsideCopy.set(`${d.storeId}|${y}`, (outsideCopy.get(`${d.storeId}|${y}`) ?? 0) + d.copies);
  }

  // 年度の計画 (すべての行) と配布済み
  const plan = readPlan(db, fy);
  const vendorAreas = allVendorAreas(db);
  const households = householdIndex(towns);
  const planned = new Map<string, number>();
  const distributedFy = new Map<string, number>();
  const plannedByArea = new Set<string>(); // 発注エリアの部数のある計画の行がある店舗
  for (const l of plan.lines) {
    if (!stores.has(l.storeId)) continue;
    const tc = lineTownCopies(l, vendorAreas, towns, households);
    if (tc.towns.size) plannedByArea.add(l.storeId);
    for (const [t, c] of tc.towns) {
      const a = matcher.areaOf(l.storeId, t);
      if (!a) {
        const k = `${l.storeId}|${t}`;
        const u = unmapped.get(k) ?? { storeId: l.storeId, town: t, customers: 0, copies: 0, from: [] };
        u.copies += c;
        if (!u.from.includes("vendor")) u.from.push("vendor");
        unmapped.set(k, u);
        continue;
      }
      planned.set(a.id, (planned.get(a.id) ?? 0) + c);
      if (l.distributed) distributedFy.set(a.id, (distributedFy.get(a.id) ?? 0) + c);
    }
  }
  // 発注エリアの町名で、どのエリアにも入らない町 (登録した業者の区域表から。計画の行がなくても)
  for (const va of vendorAreas.values()) {
    for (const t of vendorAreaTownList(va, towns.aliases)) {
      for (const sid of storeIds) {
        if (!areas.some((x) => x.storeId === sid) || matcher.areaOf(sid, t)) continue;
        if (!plan.lines.some((l) => l.storeId === sid && l.areas.some((x) => x.vendorAreaId === va.id))) continue;
        const k = `${sid}|${t}`;
        if (!unmapped.has(k)) unmapped.set(k, { storeId: sid, town: t, customers: 0, copies: 0, from: ["vendor"] });
      }
    }
  }

  const out: ReactionStore[] = storeIds
    .filter((sid) => areas.some((a) => a.storeId === sid))
    .map((sid) => {
      const rows: ReactionAreaRow[] = areas
        .filter((a) => a.storeId === sid)
        .map((a) => {
          const h = history.areas[a.id];
          const ys: Record<number, ReactionCell> = {};
          for (const y of years) {
            if (histYears.has(y)) {
              const v = h?.actual[String(y)] ?? {};
              ys[y] = { copies: v.copies, customers: v.customers, rate: v.rate ?? rateOf(v.customers, v.copies), source: "sheet" };
            } else {
              const copies = copyBy.get(`${a.id}|${y}`);
              const customers = custBy.get(`${a.id}|${y}`) ?? 0;
              ys[y] = { copies, customers, rate: rateOf(customers, copies), source: "system" };
            }
          }
          const lastYear = fy - 1;
          const manual = forecast[a.id];
          const sheetPlan = h?.plan[String(fy)];
          const lastActual = ys[lastYear]?.rate ?? (h?.actual[String(lastYear)]?.rate);
          const f: ReactionForecastCell = {};
          if (manual !== undefined) Object.assign(f, { rate: manual, rateSource: "manual" });
          else if (sheetPlan?.rate !== undefined) Object.assign(f, { rate: sheetPlan.rate, rateSource: "sheet" });
          else if (lastActual !== undefined) Object.assign(f, { rate: lastActual, rateSource: "actual" });
          if (plannedByArea.has(sid)) Object.assign(f, { copies: planned.get(a.id) ?? 0, copiesSource: "plan" });
          else if (sheetPlan?.copies !== undefined) Object.assign(f, { copies: sheetPlan.copies, copiesSource: "sheet" });
          if (f.rate !== undefined && f.copies !== undefined) f.customers = Math.round(((f.rate * f.copies) / 100) * 10) / 10;
          const dist = distributedFy.get(a.id) ?? 0;
          const cust = custFy.get(a.id) ?? 0;
          return { area: a, years: ys, forecast: f, fyPlan: { planned: planned.get(a.id) ?? 0, distributed: dist, customers: cust, rate: rateOf(cust, dist) } };
        });
      const totYears: Record<number, ReactionValue> = {};
      for (const y of years) {
        let copies = 0;
        let customers = 0;
        let any = false;
        for (const r of rows) {
          copies += r.years[y]?.copies ?? 0;
          customers += r.years[y]?.customers ?? 0;
          if (r.years[y]?.copies !== undefined) any = true;
        }
        totYears[y] = { copies: any ? copies : undefined, customers, rate: rateOf(customers, any ? copies : undefined) };
      }
      const fc: ReactionForecastCell = { copies: 0, customers: 0 };
      for (const r of rows) {
        fc.copies! += r.forecast.copies ?? 0;
        fc.customers! += r.forecast.customers ?? 0;
      }
      fc.customers = Math.round(fc.customers! * 10) / 10;
      fc.rate = rateOf(fc.customers, fc.copies);
      const fyPlan = rows.reduce((acc, r) => ({ planned: acc.planned + r.fyPlan.planned, distributed: acc.distributed + r.fyPlan.distributed, customers: acc.customers + r.fyPlan.customers }), { planned: 0, distributed: 0, customers: 0 });
      const outsideC: Record<number, number> = {};
      const outsideP: Record<number, number> = {};
      for (const y of years) {
        if (histYears.has(y)) continue;
        outsideC[y] = outsideCust.get(`${sid}|${y}`) ?? 0;
        outsideP[y] = outsideCopy.get(`${sid}|${y}`) ?? 0;
      }
      return { storeId: sid, rows, total: { years: totYears, forecast: fc, fyPlan: { ...fyPlan, rate: rateOf(fyPlan.customers, fyPlan.distributed) } }, outside: { customers: outsideC, copies: outsideP, fyCustomers: outsideFy.get(sid) ?? 0 } };
    });

  return {
    fy,
    years,
    historyYears: history.years,
    stores: out,
    unmapped: mergeUnmapped([...unmapped.values()]).sort((a, b) => a.storeId.localeCompare(b.storeId) || b.customers - a.customers || b.copies - a.copies || a.town.localeCompare(b.town, "ja")),
    noAddress,
  };
}

/** 同じ町の書き方の違い (お客様の住所の「合志市竹迫」と区域表の「竹迫」) を 1 行にする。表示は長いほう */
function mergeUnmapped(list: UnmappedTown[]): UnmappedTown[] {
  const out = new Map<string, UnmappedTown>();
  for (const u of list) {
    const k = `${u.storeId}|${splitTownName(u.town).name}`;
    const m = out.get(k);
    if (!m) {
      out.set(k, { ...u, from: [...u.from] });
      continue;
    }
    m.customers += u.customers;
    m.copies += u.copies;
    for (const f of u.from) if (!m.from.includes(f)) m.from.push(f);
    if (u.town.length > m.town.length) m.town = u.town;
  }
  return [...out.values()];
}

/* ---------------- エリアの中の町名と案件 ---------------- */

export interface AreaTownRow {
  town: string;
  customers: number;
  copies: number;
}

export interface AreaDrill {
  area: ResponseArea;
  year: number;
  towns: AreaTownRow[];
  orders: CountedOrder[];
}

export function areaDrill(db: ReactionDb, areaId: string, year: number): AreaDrill | undefined {
  const towns = readTowns(db);
  const areas = readAreas(db);
  const area = areas.find((a) => a.id === areaId);
  if (!area) return undefined;
  const matcher = areaMatcher(areas, towns.aliases);
  const byTown = new Map<string, AreaTownRow>();
  // 町名はエリアの町名の書き方ごと (住所の「合志市須屋」と区域表の「須屋」を 1 行に)
  const patternOf = (t: string) => {
    let best = "";
    let score = 0;
    for (const p of area.towns) {
      const v = matchScore(p, t);
      if (v > score) {
        score = v;
        best = p;
      }
    }
    return best || t;
  };
  const row = (town: string) => {
    const t = patternOf(town);
    let r = byTown.get(t);
    if (!r) byTown.set(t, (r = { town: t, customers: 0, copies: 0 }));
    return r;
  };
  const orders: CountedOrder[] = [];
  for (const c of countedOrders(db, towns.aliases)) {
    if (c.storeId !== area.storeId || Number(c.month.slice(0, 4)) !== year || !c.town) continue;
    if (matcher.areaOf(c.storeId, c.town)?.id !== area.id) continue;
    row(c.town).customers++;
    orders.push(c);
  }
  for (const d of distributedCopies(db, towns)) {
    if (d.storeId !== area.storeId || Number(d.date.slice(0, 4)) !== year || !d.town) continue;
    if (matcher.areaOf(d.storeId, d.town)?.id !== area.id) continue;
    row(d.town).copies += d.copies;
  }
  return { area, year, towns: [...byTown.values()].sort((a, b) => b.customers - a.customers || b.copies - a.copies || a.town.localeCompare(b.town, "ja")), orders: orders.sort((a, b) => b.date.localeCompare(a.date)) };
}
