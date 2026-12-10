import type { AuditChange, Database, Order, StoreId } from "@/lib/db/types";
import { workStaffOf } from "@/lib/work-staff";
import { addDays } from "@/lib/format";
import { weekStart } from "@/lib/calendar";
import { jstDay } from "@/lib/mgmt/material-usable";

/**
 * ポスティングの KPI (お客様のご要望 2026-12-09「■3」・ご回答 2026-12-10「■4」)
 * ------------------------------------------------------------
 * 売上確定・予定表・案件の画面で入れたポスティング (受注の posting = 誰が何枚・配った日・配れなかった) を週ごとに集計する。
 * - 週 = 月曜〜日曜。集計日 = 配った日 (posting.date。空なら売上日 → 入力した日)
 * - 物件 = 個人のお客様の受注 (法人・キャンセル・削除は除く) で、ポスティングを入力したもの。「配れなかった」物件も件数に入れる (0 枚)
 * - 店舗 = 受注の店舗 (施工店舗)。1 物件あたりの平均配布枚数 = 配布枚数 ÷ 物件件数
 * - 担当者別の物件件数 = その人が引取か現地見積 (見積・現調・現見・採寸) に行った物件 (受注の作業の担当。確定前は予定の担当者)、
 *   配布枚数 = その人が配った枚数、平均 = 配布枚数 ÷ 物件件数
 * - 目標 = 1 物件あたりの平均配布枚数。店舗の目標で店舗全体の実績を判断する (個人では判断しない)。
 *   本部の社員 (平島さん) など店舗に属さない人だけ、個人の目標を持てる
 * 目標は設定 (settings の id = posting_kpi) に持ち、KPI → ポスティング の画面で変えられる (店舗・社員の ID と値はコードに書かない)
 */

export const POSTING_KPI_ID = "posting_kpi";

/** 目標の 1 回の変更 (from = 適用を始める週の月曜。value = null は「目標なし」にした) */
export interface PostingTargetEntry {
  from: string;
  value: number | null;
  at: string;
  by: string;
}

/** 保存した目標 (店舗・個人ごとの変更の履歴。古い順) */
export interface PostingTargetSet {
  stores: Record<string, PostingTargetEntry[]>;
  users: Record<string, PostingTargetEntry[]>;
}

/** ある週に使う目標 (1 物件あたりの平均配布枚数) */
export interface PostingTargets {
  stores: Record<string, number>;
  users: Record<string, number>;
}

/** 目標の値 (0 より大きく 100 以下・小数 1 桁) */
export function cleanTarget(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.normalize("NFKC").replace(/[枚\s,]/g, "")) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 100) return undefined;
  return Math.round(n * 10) / 10;
}

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readEntries(raw: unknown): PostingTargetEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PostingTargetEntry[] = [];
  for (const x of raw as Record<string, unknown>[]) {
    if (!x || typeof x.from !== "string" || !DATE_RE.test(x.from)) continue;
    const value = x.value === null ? null : cleanTarget(x.value);
    if (value === undefined) continue;
    out.push({ from: weekStart(x.from), value, at: String(x.at ?? ""), by: String(x.by ?? "") });
  }
  // 同じ週の変更は最後のものだけ
  const byFrom = new Map(out.map((e) => [e.from, e]));
  return [...byFrom.values()].sort((a, b) => a.from.localeCompare(b.from));
}

export function readPostingTargetSet(db: Pick<Database, "settings">): PostingTargetSet {
  const row = (db.settings ?? []).find((s) => s.id === POSTING_KPI_ID);
  const v = (row?.value ?? {}) as { stores?: Record<string, unknown>; users?: Record<string, unknown> };
  const pick = (o: Record<string, unknown> | undefined) => {
    const out: Record<string, PostingTargetEntry[]> = {};
    for (const [k, x] of Object.entries(o ?? {})) {
      const list = readEntries(x);
      if (list.length && KEY_RE.test(k)) out[k] = list;
    }
    return out;
  };
  return { stores: pick(v.stores), users: pick(v.users) };
}

/** その週に使う目標 (適用を始める週がその週以前の、いちばん新しい変更。前に設定がなければ目標なし) */
export function targetOn(entries: PostingTargetEntry[] | undefined, weekFrom: string): number | undefined {
  let cur: number | null | undefined;
  for (const e of entries ?? []) if (e.from <= weekFrom) cur = e.value;
  return cur ?? undefined;
}

export function resolveTargets(set: PostingTargetSet, weekFrom: string): PostingTargets {
  const pick = (o: Record<string, PostingTargetEntry[]>) => {
    const out: Record<string, number> = {};
    for (const [k, list] of Object.entries(o)) {
      const v = targetOn(list, weekFrom);
      if (v !== undefined) out[k] = v;
    }
    return out;
  };
  return { stores: pick(set.stores), users: pick(set.users) };
}

export interface PostingTargetChange {
  kind: "store" | "user";
  id: string;
  /** 新しい値 (null = 目標なし) */
  value: number | null;
}

/**
 * 目標の変更を書く (from の週から。同じ週の変更は置き換え)。その週に使っている値と同じものは書かない。
 * 書いた変更を返す (変更履歴に使う)
 */
export function applyPostingTargetChanges(set: PostingTargetSet, changes: PostingTargetChange[], from: string, by: string, at: string): (PostingTargetChange & { before?: number })[] {
  const week = weekStart(from);
  const done: (PostingTargetChange & { before?: number })[] = [];
  for (const c of changes) {
    if (!KEY_RE.test(c.id)) continue;
    const bucket = c.kind === "store" ? set.stores : set.users;
    const list = bucket[c.id] ?? [];
    const before = targetOn(list, week);
    const after = c.value ?? undefined;
    if (before === after) continue;
    const next = list.filter((e) => e.from !== week);
    next.push({ from: week, value: c.value, at, by });
    next.sort((a, b) => a.from.localeCompare(b.from));
    bucket[c.id] = next;
    done.push({ ...c, before });
  }
  return done;
}

/** 目標の変更を取り消す (その週から始めた変更を消す) */
export function removePostingTargetEntry(set: PostingTargetSet, kind: "store" | "user", id: string, from: string): PostingTargetEntry | undefined {
  const bucket = kind === "store" ? set.stores : set.users;
  const list = bucket[id];
  const hit = list?.find((e) => e.from === from);
  if (!list || !hit) return undefined;
  const next = list.filter((e) => e !== hit);
  if (next.length) bucket[id] = next;
  else delete bucket[id];
  return hit;
}

/** 目標を書く (ほかの項目は残す) */
export function writePostingTargetSet(db: Pick<Database, "settings">, set: PostingTargetSet, userId: string, at: string): void {
  const row = db.settings.find((s) => s.id === POSTING_KPI_ID);
  const value = { ...((row?.value ?? {}) as Record<string, unknown>), stores: set.stores, users: set.users };
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id: POSTING_KPI_ID, value, updatedBy: userId, updatedAt: at });
}

/** 目標の変更 (変更履歴の changes) */
export function postingTargetChanges(db: Pick<Database, "stores" | "users">, done: (PostingTargetChange & { before?: number })[], from: string): AuditChange[] {
  const fmt = (n: number | null | undefined) => (n === undefined || n === null ? "なし" : `${n} 枚`);
  const week = weekStart(from);
  return done.map((c) => ({
    field: `${c.kind === "store" ? `店舗の目標 ${db.stores.find((s) => s.id === c.id)?.shortName ?? db.stores.find((s) => s.id === c.id)?.name ?? c.id}` : `個人の目標 ${db.users.find((u) => u.id === c.id)?.name ?? c.id}`} (${week.slice(5).replace("-", "/")} の週から)`,
    before: fmt(c.before),
    after: fmt(c.value),
  }));
}

/** 週 (月曜〜日曜) */
export function postingWeek(date: string): { from: string; to: string } {
  const from = weekStart(date);
  return { from, to: addDays(from, 6) };
}

/** 会議で見る既定の週 = 先週 (月曜〜日曜) */
export function defaultPostingWeek(today: string): { from: string; to: string } {
  return postingWeek(addDays(weekStart(today), -7));
}

/** 集計日 = 配った日 (空なら売上日 → 入力した日) */
export function postingDateOf(o: Pick<Order, "posting" | "salesDate">): string | undefined {
  const p = o.posting;
  if (!p) return undefined;
  return p.date ?? o.salesDate ?? (p.updatedAt ? jstDay(p.updatedAt) : undefined);
}

export interface PostingProperty {
  orderId: string;
  number: string;
  storeId: StoreId;
  customerId: string;
  customerName: string;
  /** 配った日 (集計日) */
  date: string;
  status: "done" | "none";
  /** 配布枚数 (配れなかった = 0) */
  sheets: number;
  entries: { userId: string; count: number }[];
  area?: string;
  /** 引取・現地見積に行った人 (担当者別の物件件数) */
  visitors: string[];
}

type KpiDb = Pick<Database, "orders" | "customers" | "schedule" | "quotes" | "inquiries"> & Partial<Pick<Database, "users">>;

/** 期間 (from〜to) に配った日のある物件 (個人のお客様の受注) */
export function postingProperties(db: KpiDb, from: string, to: string, opts: { visitors?: boolean } = {}): PostingProperty[] {
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const out: PostingProperty[] = [];
  for (const o of db.orders) {
    if (!o.posting || o.status === "cancelled" || o.deleted) continue;
    const date = postingDateOf(o);
    if (!date || date < from || date > to) continue;
    // 個人のお客様だけ (sales-ready.ts の postingNeeded と同じ決まり。お客様が見つからないときは個人として扱う)
    if (customers.get(o.customerId)?.type === "corporate") continue;
    const entries = o.posting.status === "done" ? o.posting.entries.filter((e) => e.count > 0) : [];
    let visitors: string[] = [];
    if (opts.visitors !== false) {
      const ws = workStaffOf(db, o);
      visitors = [...new Set([...ws.survey, ...ws.pickup])];
    }
    out.push({
      orderId: o.id,
      number: o.number,
      storeId: o.storeId,
      customerId: o.customerId,
      customerName: customers.get(o.customerId)?.name ?? "",
      date,
      status: o.posting.status,
      sheets: entries.reduce((a, e) => a + e.count, 0),
      entries,
      area: o.posting.area,
      visitors,
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

export interface PostingStat {
  properties: number;
  /** うち配れなかった物件 */
  notPosted: number;
  sheets: number;
  /** 1 物件あたりの平均配布枚数 (小数 1 桁)。物件がなければ null */
  avg: number | null;
}

export interface StorePostingStat extends PostingStat {
  storeId: StoreId | "all";
  target?: number;
  /** 目標以上 (目標か物件がなければ undefined) */
  achieved?: boolean;
  /** 達成率 (平均 ÷ 目標。% の整数) */
  rate?: number;
}

export interface StaffPostingStat {
  userId: string;
  /** 引取・現地見積に行った物件 */
  properties: number;
  /** その人が配った枚数 */
  sheets: number;
  avg: number | null;
  target?: number;
  achieved?: boolean;
  rate?: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const avgOf = (sheets: number, n: number) => (n > 0 ? round1(sheets / n) : null);
const judge = (avg: number | null, target: number | undefined) =>
  target !== undefined && avg !== null ? { target, achieved: avg >= target, rate: Math.round((avg / target) * 100) } : { target };

export function postingStat(list: PostingProperty[]): PostingStat {
  const sheets = list.reduce((a, p) => a + p.sheets, 0);
  return { properties: list.length, notPosted: list.filter((p) => p.status === "none").length, sheets, avg: avgOf(sheets, list.length) };
}

/** 店舗ごと (+ 全店) の集計。storeIds = 表に出す店舗 (物件のある店舗は足す) */
export function storePostingStats(list: PostingProperty[], storeIds: StoreId[], targets: PostingTargets): StorePostingStat[] {
  const ids = [...storeIds, ...[...new Set(list.map((p) => p.storeId))].filter((id) => !storeIds.includes(id))];
  const rows: StorePostingStat[] = ids.map((id) => {
    const s = postingStat(list.filter((p) => p.storeId === id));
    return { storeId: id, ...s, ...judge(s.avg, targets.stores[id]) };
  });
  rows.push({ storeId: "all", ...postingStat(list) });
  return rows;
}

/** 担当者ごとの集計 (引取・現地見積に行った物件・配った枚数のある人) */
export function staffPostingStats(list: PostingProperty[], targets: PostingTargets): StaffPostingStat[] {
  const props = new Map<string, number>();
  const sheets = new Map<string, number>();
  for (const p of list) {
    for (const id of p.visitors) props.set(id, (props.get(id) ?? 0) + 1);
    for (const e of p.entries) sheets.set(e.userId, (sheets.get(e.userId) ?? 0) + e.count);
  }
  const ids = [...new Set([...props.keys(), ...sheets.keys()])];
  return ids.map((userId) => {
    const n = props.get(userId) ?? 0;
    const sh = sheets.get(userId) ?? 0;
    const avg = avgOf(sh, n);
    return { userId, properties: n, sheets: sh, avg, ...judge(avg, targets.users[userId]) };
  });
}

/** ポスティングの入力がまだの物件 (期間に引取の予定があった個人のお客様の受注) */
export function postingMissing(db: KpiDb, from: string, to: string): PostingMissingRow[] {
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const seen = new Map<string, PostingMissingRow>();
  for (const e of db.schedule) {
    if (e.kind !== "pickup" || !e.orderId || e.date < from || e.date > to) continue;
    const o = orders.get(e.orderId);
    if (!o || o.posting || o.status === "cancelled" || o.deleted || o.source === "import" || customers.get(o.customerId)?.type === "corporate") continue;
    const cur = seen.get(o.id);
    if (!cur || e.date < cur.date) seen.set(o.id, { orderId: o.id, number: o.number, storeId: o.storeId, customerName: customers.get(o.customerId)?.name ?? "", date: e.date });
  }
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

export interface PostingWeekTrend {
  from: string;
  to: string;
  stores: StorePostingStat[];
}

/** 直近の週の推移 (選んだ週を最後に weeks 週) */
export function postingTrend(db: KpiDb, lastFrom: string, weeks: number, storeIds: StoreId[], set: PostingTargetSet): PostingWeekTrend[] {
  const first = addDays(weekStart(lastFrom), -7 * (weeks - 1));
  const all = postingProperties(db, first, addDays(weekStart(lastFrom), 6), { visitors: false });
  return Array.from({ length: weeks }, (_, i) => {
    const from = addDays(first, 7 * i);
    const to = addDays(from, 6);
    return { from, to, stores: storePostingStats(all.filter((p) => p.date >= from && p.date <= to), storeIds, resolveTargets(set, from)) };
  });
}

export interface PostingMissingRow {
  orderId: string;
  number: string;
  storeId: StoreId;
  customerName: string;
  date: string;
}

/** 1 週間の集計 (画面・印刷・Excel で共通) */
export interface PostingKpiReport {
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  /** その週に使う目標 */
  targets: PostingTargets;
  /** 店舗ごと (最後の行が全店 storeId = "all") */
  stores: StorePostingStat[];
  /** 前週の店舗ごと */
  prevStores: StorePostingStat[];
  /** 担当者ごと */
  staff: StaffPostingStat[];
  /** 前週の担当者ごと */
  prevStaff: StaffPostingStat[];
  /** その週の物件 */
  properties: PostingProperty[];
  /** 推移 (選んだ週を最後に) */
  trend: PostingWeekTrend[];
  /** その週に引取があり、ポスティングがまだ入力されていない物件 */
  missing: PostingMissingRow[];
}

type ReportDb = KpiDb & Pick<Database, "stores" | "settings">;

/** 表に出す店舗 (本部を除く店舗。本部は物件があるときだけ足す) */
export function postingStoreIds(db: Pick<Database, "stores">): StoreId[] {
  return db.stores.filter((s) => s.kind !== "hq").map((s) => s.id);
}

export function postingKpiReport(db: ReportDb, weekDate: string, opts: { weeks?: number } = {}): PostingKpiReport {
  const { from, to } = postingWeek(weekDate);
  const prevFrom = addDays(from, -7);
  const prevTo = addDays(from, -1);
  const set = readPostingTargetSet(db);
  const targets = resolveTargets(set, from);
  const prevTargets = resolveTargets(set, prevFrom);
  const storeIds = postingStoreIds(db);
  const order = new Map(db.stores.map((s, i) => [s.id, i]));
  const sortStores = (rows: StorePostingStat[]) => [...rows.filter((r) => r.storeId !== "all").sort((a, b) => (order.get(a.storeId) ?? 99) - (order.get(b.storeId) ?? 99)), ...rows.filter((r) => r.storeId === "all")];
  const properties = postingProperties(db, from, to);
  const prev = postingProperties(db, prevFrom, prevTo);
  const users = new Map(db.users?.map((u) => [u.id, u]) ?? []);
  const sortStaff = (rows: StaffPostingStat[]) =>
    rows.sort((a, b) => (order.get(users.get(a.userId)?.storeId ?? "") ?? 99) - (order.get(users.get(b.userId)?.storeId ?? "") ?? 99) || (users.get(a.userId)?.name ?? a.userId).localeCompare(users.get(b.userId)?.name ?? b.userId, "ja"));
  return {
    from,
    to,
    prevFrom,
    prevTo,
    targets,
    stores: sortStores(storePostingStats(properties, storeIds, targets)),
    prevStores: sortStores(storePostingStats(prev, storeIds, prevTargets)),
    staff: sortStaff(staffPostingStats(properties, targets)),
    prevStaff: staffPostingStats(prev, prevTargets),
    properties,
    trend: postingTrend(db, from, opts.weeks ?? 8, storeIds, set).map((w) => ({ ...w, stores: sortStores(w.stores) })),
    missing: postingMissing(db, from, to),
  };
}
