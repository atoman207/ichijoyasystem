import type { AppSetting, Database, Order, ScheduleEvent, StoreId } from "@/lib/db/types";
import { buildCaseMap } from "@/lib/case-group";
import { isClosedDay } from "@/lib/schedule-capacity";
import { categoryOf } from "./calc";
import { costingConfig, sheetOf } from "./store";
import { addDays, cleanKotei, cleanPresets, eventSegments, KOUTEI_REMARKS, planKotei, type KoteiPlan, type KoteiPreset, type KoteiSourceItem, type KoteiState } from "./koutei";

/**
 * 工程表の記録 (settings の 1 行: id = quote_koutei:<ID>。原価・粗利の計算 (store.ts) と同じく表を増やさない)
 * - 作り方: 原価・粗利の計算の項目 (区分つき) か、見積の明細から (src/lib/actions/koutei.ts)
 * - 確定: 受注を選んで、工程ごとの作業日を予定表の「施工 (リフォーム)」の予定にする (sourceRef = koutei:<ID>:<工程>:<n>)。
 *   近隣挨拶文 (src/lib/greeting.ts) はこの受注の予定から工事予定日と内容を作るので、確定すると挨拶文の工期にもなる
 * - 区分ごとの工程の目安は settings の quote_koutei_config (原価・粗利の計算の設定の画面)
 */

export const KOUTEI_PREFIX = "quote_koutei:";
const MAX_VERSIONS = 20;

export interface KoteiVersion {
  at: string;
  by: string;
  note: string;
  state: KoteiState;
}

export interface KoteiConfirmed {
  at: string;
  by: string;
  orderId: string;
  start?: string;
  end?: string;
  events: number;
}

export interface KoteiSheet {
  id: string;
  customerId: string;
  caseId?: string;
  storeId: StoreId;
  /** 工事名 (工程表の上の欄) */
  title: string;
  /** 工事場所 */
  site: string;
  /** 担当者 (工程表の「担当者」) */
  staffName: string;
  costingId?: string;
  quoteId?: string;
  state: KoteiState;
  /** 案を作ったときの注意 (AI の答えの直し・入っていない項目) */
  notes?: string[];
  /** 案の作り方 */
  via?: "ai" | "rules";
  versions: KoteiVersion[];
  confirmed?: KoteiConfirmed;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export const KOUTEI_CONFIG_ID = "quote_koutei_config";

/** 区分ごとの工程の目安 (settings の quote_koutei_config。原価・粗利の計算の設定の画面で変える) */
export function kouteiPresets(db: Pick<Database, "settings">): KoteiPreset[] {
  const v = db.settings.find((s) => s.id === KOUTEI_CONFIG_ID)?.value as { presets?: unknown } | undefined;
  return cleanPresets(v?.presets);
}

function fromRow(row: AppSetting): KoteiSheet | undefined {
  const v = row.value as Partial<KoteiSheet> | undefined;
  if (!v || typeof v !== "object" || !v.id || !v.customerId) return undefined;
  return {
    id: String(v.id),
    customerId: String(v.customerId),
    caseId: v.caseId ? String(v.caseId) : undefined,
    storeId: String(v.storeId ?? ""),
    title: String(v.title ?? ""),
    site: String(v.site ?? ""),
    staffName: String(v.staffName ?? ""),
    costingId: v.costingId ? String(v.costingId) : undefined,
    quoteId: v.quoteId ? String(v.quoteId) : undefined,
    state: cleanKotei(v.state, String(v.createdAt ?? row.updatedAt).slice(0, 10)),
    notes: Array.isArray(v.notes) ? v.notes.map(String).slice(0, 20) : undefined,
    via: v.via === "ai" || v.via === "rules" ? v.via : undefined,
    versions: Array.isArray(v.versions) ? (v.versions as KoteiVersion[]) : [],
    confirmed: v.confirmed && typeof v.confirmed === "object" ? (v.confirmed as KoteiConfirmed) : undefined,
    createdBy: String(v.createdBy ?? ""),
    createdAt: String(v.createdAt ?? row.updatedAt),
    updatedBy: String(v.updatedBy ?? row.updatedBy ?? ""),
    updatedAt: String(v.updatedAt ?? row.updatedAt),
  };
}

export function kouteisOf(db: Pick<Database, "settings">): KoteiSheet[] {
  return db.settings
    .filter((s) => s.id.startsWith(KOUTEI_PREFIX))
    .map(fromRow)
    .filter((s): s is KoteiSheet => Boolean(s))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function kouteiOf(db: Pick<Database, "settings">, id: string): KoteiSheet | undefined {
  const row = db.settings.find((s) => s.id === KOUTEI_PREFIX + id);
  return row ? fromRow(row) : undefined;
}

/** 工程表の見積 (作ったときの見積 → 原価・粗利の計算から反映した見積) */
export function kouteiQuoteId(db: Pick<Database, "settings">, k: Pick<KoteiSheet, "quoteId" | "costingId">): string | undefined {
  return k.quoteId ?? (k.costingId ? sheetOf(db, k.costingId)?.quoteId : undefined);
}

/** 案件・見積・原価の計算の工程表 (新しい順) */
export function kouteisFor(db: Pick<Database, "settings">, ref: { caseId?: string; quoteId?: string; costingId?: string }): KoteiSheet[] {
  return kouteisOf(db).filter((k) => (ref.caseId && k.caseId === ref.caseId) || (ref.quoteId && kouteiQuoteId(db, k) === ref.quoteId) || (ref.costingId && k.costingId === ref.costingId));
}

export function putKoutei(db: Database, sheet: KoteiSheet, userId: string, now: string, note?: string): void {
  if (note) sheet.versions = [{ at: now, by: userId, note: note.slice(0, 200), state: sheet.state }, ...sheet.versions].slice(0, MAX_VERSIONS);
  sheet.updatedAt = now;
  sheet.updatedBy = userId;
  const id = KOUTEI_PREFIX + sheet.id;
  const value = JSON.parse(JSON.stringify(sheet)) as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = value;
    row.updatedAt = now;
    row.updatedBy = userId;
  } else db.settings.push({ id, value, updatedAt: now, updatedBy: userId });
}

export function removeKoutei(db: Database, id: string): boolean {
  const before = db.settings.length;
  db.settings = db.settings.filter((s) => s.id !== KOUTEI_PREFIX + id);
  return db.settings.length !== before;
}

/** 休業日の判定 (休日カレンダー) */
export function closedOf(db: Pick<Database, "holidays">): (d: string) => boolean {
  return (d) => isClosedDay(db, d);
}

/** 画面に渡す休業日の一覧 (from から days 日) */
export function closedDates(db: Pick<Database, "holidays">, from: string, days = 430): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    if (isClosedDay(db, d)) out.push(d);
  }
  return out;
}

export function planOf(db: Pick<Database, "holidays">, sheet: Pick<KoteiSheet, "state">): KoteiPlan {
  return planKotei(sheet.state, closedOf(db));
}

/**
 * 工程の元になる見積の項目: 原価・粗利の計算の項目 (区分つき) → 見積の明細 (区分は品名から)。
 * 項目の ID は 計算の項目 ID / 見積の明細の「q<行番号>」
 */
export function kouteiSourceItems(db: Database, ref: { costingId?: string; quoteId?: string }): KoteiSourceItem[] {
  const cfg = costingConfig(db);
  const label = new Map(cfg.categories.map((c) => [c.key, c.label]));
  if (ref.costingId) {
    const s = sheetOf(db, ref.costingId);
    if (s?.state.items.length) return s.state.items.map((i) => ({ id: i.id, name: i.name, spec: i.spec, qty: i.qty, unit: i.unit, category: i.category, categoryLabel: label.get(i.category) }));
  }
  const q = ref.quoteId ? db.quotes.find((x) => x.id === ref.quoteId) : undefined;
  return (q?.items ?? []).map((it, i) => {
    const c = categoryOf(`${it.name} ${it.spec ?? ""}`, cfg.categories);
    return { id: `q${i + 1}`, name: it.name, spec: it.spec, qty: it.qty, unit: it.unit, category: c.key, categoryLabel: c.label };
  });
}

/** 工程表の受注の候補 (案件の受注。取り消しを除く) */
export function kouteiOrders(db: Database, sheet: Pick<KoteiSheet, "caseId" | "quoteId" | "costingId" | "customerId">): Order[] {
  const map = buildCaseMap(db);
  const quoteId = kouteiQuoteId(db, sheet);
  const caseId = sheet.caseId ?? map.caseOf(quoteId);
  const fromCase = caseId ? map.members(caseId)?.orders ?? [] : [];
  const fromQuote = quoteId ? db.orders.filter((o) => o.quoteId === quoteId) : [];
  const seen = new Set<string>();
  return [...fromQuote, ...fromCase].filter((o) => o.status !== "cancelled" && !o.deleted && o.customerId === sheet.customerId && !seen.has(o.id) && Boolean(seen.add(o.id)));
}

export const kouteiRefOf = (id: string) => `koutei:${id}:`;

/** この工程表から予定表に登録した予定 */
export function kouteiEvents(db: Pick<Database, "schedule">, id: string): ScheduleEvent[] {
  const p = kouteiRefOf(id);
  return db.schedule.filter((e) => e.sourceRef?.startsWith(p)).sort((a, b) => a.date.localeCompare(b.date));
}

/** 受注のほかの工事の予定 (工程表の予定と重なる「施工」の予定。確定の前に知らせる) */
export function otherWorkEvents(db: Pick<Database, "schedule">, orderId: string, id: string): ScheduleEvent[] {
  const p = kouteiRefOf(id);
  return db.schedule.filter((e) => e.orderId === orderId && !e.sourceRef?.startsWith(p) && (e.kind === "reform" || e.kind === "install")).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 確定: 工程の作業日 (休業日で分けたまとまり) を予定表の予定にする (mutate の中)。
 * 同じ工程表で前に登録した予定は同じ印の予定を書き換え、なくなった予定は消す (今日より前の予定は記録として残す)。
 * 戻り値 = 作った・変えた・消した数
 */
export function applyKouteiToSchedule(
  db: Database,
  sheet: KoteiSheet,
  order: Order,
  opts: { userId: string; now: string; today: string; newId: () => string },
): { created: number; updated: number; removed: number; start?: string; end?: string } {
  const plan = planKotei(sheet.state, closedOf(db));
  const segs = eventSegments(plan);
  const byTask = new Map(sheet.state.tasks.map((t) => [t.id, t]));
  const customer = db.customers.find((c) => c.id === order.customerId);
  const prefix = kouteiRefOf(sheet.id);
  const mine = new Map(db.schedule.filter((e) => e.sourceRef?.startsWith(prefix)).map((e) => [e.sourceRef!, e]));
  const keep = new Set<string>();
  let created = 0;
  let updated = 0;
  for (const seg of segs) {
    const t = byTask.get(seg.taskId);
    if (!t) continue;
    const key = `${prefix}${t.id}:${seg.n}`;
    keep.add(key);
    const work = [t.group, t.label].filter(Boolean).join(" ").slice(0, 200);
    const memo = [t.vendor ? `業者: ${t.vendor}` : "", t.note ?? "", `工程表「${sheet.title}」から登録`].filter(Boolean).join("\n");
    const fields: Partial<ScheduleEvent> = {
      title: `${customer?.name ?? "お客様"} ${t.group}`.slice(0, 120),
      kind: "reform",
      date: seg.from,
      endDate: seg.to > seg.from ? seg.to : undefined,
      storeId: order.storeId,
      customerId: order.customerId,
      orderId: order.id,
      quoteId: order.quoteId,
      location: order.siteAddress || customer?.address || undefined,
      work,
      memo,
    };
    const e = mine.get(key);
    if (e) {
      const before = JSON.stringify([e.title, e.date, e.endDate, e.storeId, e.orderId, e.location, e.work, e.memo]);
      Object.assign(e, fields);
      if (!fields.endDate) delete e.endDate;
      if (JSON.stringify([e.title, e.date, e.endDate, e.storeId, e.orderId, e.location, e.work, e.memo]) !== before) {
        e.updatedBy = opts.userId;
        e.updatedAt = opts.now;
        updated++;
      }
    } else {
      db.schedule.push({ id: opts.newId(), assigneeIds: [], source: "manual", sourceRef: key, createdBy: opts.userId, createdAt: opts.now, ...(fields as Omit<ScheduleEvent, "id" | "assigneeIds">) } as ScheduleEvent);
      created++;
    }
  }
  let removed = 0;
  db.schedule = db.schedule.filter((e) => {
    if (!e.sourceRef?.startsWith(prefix) || keep.has(e.sourceRef)) return true;
    if ((e.endDate ?? e.date) < opts.today) return true;
    removed++;
    return false;
  });
  return { created, updated, removed, start: plan.start, end: plan.end };
}

/** 新しい工程表の既定の状態 (着工日 = 受注の施工予定 → 今日から 2 週間後の作業日) */
export function defaultKoteiStart(db: Database, today: string, order?: Order): string {
  const want = order?.scheduledStart && order.scheduledStart >= today ? order.scheduledStart : addDays(today, 14);
  let d = want;
  for (let i = 0; i < 30 && isClosedDay(db, d); i++) d = addDays(d, 1);
  return d;
}

export const emptyKotei = (start: string): KoteiState => ({ start, tasks: [], remarks: KOUTEI_REMARKS });
