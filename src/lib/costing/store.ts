import type { AppSetting, Database, StoreId } from "@/lib/db/types";
import { netAmount } from "@/lib/quote-calc";
import { cleanConfig, cleanState, computeCosting, DEFAULT_CONFIG, type CostingConfig, type CostingResult, type CostingState } from "./calc";

/**
 * 原価・粗利の計算 (リフォームの見積) の記録
 * ------------------------------------------------------------
 * 1 件 = settings の 1 行 (id = quote_costing:<ID>)。設定は id = quote_costing。表を増やさずに持つ (2026-11-30。本番の開始の直前のため)。
 * settings は AI の SQL で店舗のロールに見せない (datastore/model.ts の scopeStatements) ので、原価・粗利率が店舗をまたいで出ない。
 * 試験期間の引き継ぎ (--settings all) でもそのまま運ばれる。
 */

export const COSTING_PREFIX = "quote_costing:";
export const COSTING_CONFIG_ID = "quote_costing";
const MAX_VERSIONS = 20;

export interface CostingVersion {
  at: string;
  by: string;
  note: string;
  state: CostingState;
  totalIncl: number;
  margin?: number;
}

export interface CostingQuoted {
  at: string;
  by: string;
  quoteId: string;
  /** 見積書に反映したときの 原価・見積 (税抜)・粗利率 (計画の粗利率) */
  cost: number;
  totalEx: number;
  totalIncl: number;
  margin?: number;
  reason?: string;
}

export interface CostingSheet {
  id: string;
  customerId: string;
  /** 案件 (case-group.ts の案件の ID = 最初の記録の ID) */
  caseId?: string;
  inquiryId?: string;
  storeId: StoreId;
  title: string;
  /** 反映した見積 */
  quoteId?: string;
  state: CostingState;
  versions: CostingVersion[];
  quoted?: CostingQuoted[];
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export function costingConfig(db: Pick<Database, "settings">): CostingConfig {
  const v = db.settings.find((s) => s.id === COSTING_CONFIG_ID)?.value;
  return v ? cleanConfig(v) : DEFAULT_CONFIG;
}

function sheetFromRow(row: AppSetting, cfg: CostingConfig): CostingSheet | undefined {
  const v = row.value as Partial<CostingSheet> | undefined;
  if (!v || typeof v !== "object" || !v.id || !v.customerId) return undefined;
  return {
    id: String(v.id),
    customerId: String(v.customerId),
    caseId: v.caseId ? String(v.caseId) : undefined,
    inquiryId: v.inquiryId ? String(v.inquiryId) : undefined,
    storeId: String(v.storeId ?? ""),
    title: String(v.title ?? ""),
    quoteId: v.quoteId ? String(v.quoteId) : undefined,
    state: cleanState(v.state, cfg),
    versions: Array.isArray(v.versions) ? (v.versions as CostingVersion[]) : [],
    quoted: Array.isArray(v.quoted) ? (v.quoted as CostingQuoted[]) : [],
    createdBy: String(v.createdBy ?? ""),
    createdAt: String(v.createdAt ?? row.updatedAt),
    updatedBy: String(v.updatedBy ?? row.updatedBy ?? ""),
    updatedAt: String(v.updatedAt ?? row.updatedAt),
  };
}

export function sheetsOf(db: Pick<Database, "settings">): CostingSheet[] {
  const cfg = costingConfig(db);
  return db.settings
    .filter((s) => s.id.startsWith(COSTING_PREFIX))
    .map((s) => sheetFromRow(s, cfg))
    .filter((s): s is CostingSheet => Boolean(s))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function sheetOf(db: Pick<Database, "settings">, id: string): CostingSheet | undefined {
  const row = db.settings.find((s) => s.id === COSTING_PREFIX + id);
  return row ? sheetFromRow(row, costingConfig(db)) : undefined;
}

/** 記録を書く (mutate の中で)。note があれば版として残す */
export function putSheet(db: Database, sheet: CostingSheet, userId: string, now: string, note?: string): void {
  const cfg = costingConfig(db);
  if (note) {
    const r = computeCosting(sheet.state, cfg);
    sheet.versions = [{ at: now, by: userId, note: note.slice(0, 200), state: sheet.state, totalIncl: r.totalIncl, margin: r.margin }, ...sheet.versions].slice(0, MAX_VERSIONS);
  }
  sheet.updatedAt = now;
  sheet.updatedBy = userId;
  const id = COSTING_PREFIX + sheet.id;
  const value = JSON.parse(JSON.stringify(sheet)) as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = value;
    row.updatedAt = now;
    row.updatedBy = userId;
  } else db.settings.push({ id, value, updatedAt: now, updatedBy: userId });
}

export function removeSheet(db: Database, id: string): boolean {
  const before = db.settings.length;
  db.settings = db.settings.filter((s) => s.id !== COSTING_PREFIX + id);
  return db.settings.length !== before;
}

/** 見積から計算を探す (見積の画面のリンク) */
export function sheetsForQuote(db: Pick<Database, "settings">, quoteId: string): CostingSheet[] {
  return sheetsOf(db).filter((s) => s.quoteId === quoteId);
}

/**
 * 見積書に反映したあとの実際の粗利 (お客様へのご説明 2026-11-30「■3」: 計画の粗利率と施工後の実際の粗利を記録して、今後の基準づくりに)。
 * 売上 = 受注にした見積の税抜の金額、原価 = 受注にひも付けた仕入 (協力業者様の請求) の税抜の合計。仕入がなければ出さない
 */
export function actualMargin(db: Pick<Database, "quotes" | "orders" | "purchases">, sheet: CostingSheet): { status: "none" | "waiting" | "ok"; sales?: number; cost?: number; margin?: number; orderId?: string; orderNumber?: string; done?: boolean } {
  const q = sheet.quoteId ? db.quotes.find((x) => x.id === sheet.quoteId) : undefined;
  if (!q) return { status: "none" };
  const o = db.orders.find((x) => x.quoteId === q.id && x.status !== "cancelled");
  if (!o) return { status: "none" };
  const sales = netAmount(q);
  const ps = db.purchases.filter((p) => p.orderId === o.id && p.status !== "rejected");
  const done = ["completed", "invoiced", "paid"].includes(o.status);
  if (!ps.length) return { status: "waiting", sales, orderId: o.id, orderNumber: o.number, done };
  const cost = ps.reduce((s, p) => s + (p.amount - (p.taxAmount ?? 0)), 0);
  return { status: "ok", sales, cost, margin: sales > 0 ? (sales - cost) / sales : undefined, orderId: o.id, orderNumber: o.number, done };
}

/** 区分ごとの傾向 (見積書に反映した最新の内容。原価・見積 (税抜)・粗利率) */
export function categoryTrends(sheets: CostingSheet[], cfg: CostingConfig): { key: string; label: string; cost: number; price: number; margin?: number; sheets: number }[] {
  const acc = new Map<string, { cost: number; price: number; ids: Set<string> }>();
  for (const s of sheets) {
    if (!s.quoted?.length) continue;
    const r: CostingResult = computeCosting(s.state, cfg);
    for (const i of r.items) {
      const a = acc.get(i.category) ?? { cost: 0, price: 0, ids: new Set<string>() };
      a.cost += i.cost;
      a.price += i.amountEx;
      a.ids.add(s.id);
      acc.set(i.category, a);
    }
  }
  return cfg.categories
    .filter((c) => acc.has(c.key))
    .map((c) => {
      const a = acc.get(c.key)!;
      return { key: c.key, label: c.label, cost: a.cost, price: a.price, margin: a.price > 0 ? (a.price - a.cost) / a.price : undefined, sheets: a.ids.size };
    });
}

/**
 * 見積書に反映した記録 (見積の作成・編集 (actions/quotes.ts) の中で、フォームに costingId があるときに呼ぶ)。
 * 計算に見積をひも付け、そのときの 原価・見積 (税抜)・粗利率 (= 計画の粗利率)・判断の理由を残す
 */
export function linkCostingQuote(db: Database, costingId: string, q: { id: string; number: string; customerId: string }, userId: string, now: string, note: string): void {
  const s = sheetOf(db, costingId);
  if (!s || s.customerId !== q.customerId) return;
  const r = computeCosting(s.state, costingConfig(db));
  s.quoteId = q.id;
  s.quoted = [...(s.quoted ?? []), { at: now, by: userId, quoteId: q.id, cost: r.cost, totalEx: r.totalEx, totalIncl: r.totalIncl, margin: r.margin, reason: s.state.reason }].slice(-20);
  putSheet(db, s, userId, now, `${note} (${q.number})`);
}
