import type { Database, User } from "@/lib/db/types";
import type { SharedColumn, SharedFile, SharedRecordRef, SharedRow, SharedTable, SharedValue } from "@/lib/db/types-shared";
import { canEditCaseStore, canEditSharedRow, canEditSharedTable, canManageSharedTable, canViewSharedTable } from "@/lib/auth/permissions";
import { canLinkToCustomer } from "@/lib/customer-link";
import { buildCaseMap } from "@/lib/case-group";
import { displayValue, isFileList, isRecordRef, type LabelCtx } from "./columns";
import { applyQuery, totalOf, viewState, type QueryRow, type QueryState } from "./query";
import { liveRowsOf } from "./ops";

/**
 * 共有の表を見る人ごとの内容 (画面・書き出し・印刷・AI アシスタント・顧客と案件の画面のカードで共通)
 * - 見られない表は出さない (canViewSharedTable)
 * - お客様・案件の列は、閲覧の範囲の設定 (access-policy.ts) で見られるお客様だけ名前とリンクを出す (見られないお客様は ID も渡さない)
 */

type Db = Pick<Database, "sharedTables" | "sharedRows" | "users" | "stores" | "customers" | "inquiries" | "quotes" | "orders" | "settings">;

export interface RecordInfo {
  label: string;
  href: string;
}

/** お客様・案件の参照 → 名前とリンク (見られないものは undefined) */
export function recordResolver(db: Db, user: User): (ref: SharedRecordRef) => RecordInfo | undefined {
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const cache = new Map<string, RecordInfo | undefined>();
  return (ref) => {
    const k = `${ref.kind}:${ref.id}`;
    if (cache.has(k)) return cache.get(k);
    let out: RecordInfo | undefined;
    if (ref.kind === "customer") {
      const c = customers.get(ref.id);
      if (c && canLinkToCustomer(db, user, c)) out = { label: `${c.name}${c.code ? ` (${c.code})` : ""}`, href: `/customers/${c.id}` };
    } else {
      const rec = db.orders.find((o) => o.id === ref.id) ?? db.quotes.find((q) => q.id === ref.id) ?? db.inquiries.find((i) => i.id === ref.id);
      if (rec) {
        const c = rec.customerId ? customers.get(rec.customerId) : undefined;
        const visible = c ? canLinkToCustomer(db, user, c) : canEditCaseStore(user, rec.storeId);
        if (visible) out = { label: `${rec.number}${c ? ` ${c.name}` : ""}`, href: `/cases/${rec.id}` };
      }
    }
    cache.set(k, out);
    return out;
  };
}

export function labelsFor(db: Db, user: User): LabelCtx & { recordInfo: (ref: SharedRecordRef) => RecordInfo | undefined } {
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const recordInfo = recordResolver(db, user);
  return { user: (id) => users.get(id), store: (id) => stores.get(id), record: (ref) => recordInfo(ref)?.label, recordInfo };
}

export interface ClientFile {
  id: string;
  fileName: string;
  contentType: string;
  size: number;
  url: string;
  thumbUrl?: string;
}

export interface ClientRow extends QueryRow {
  version: number;
  storeId?: string;
  canEdit: boolean;
  /** セルのリンク (お客様・案件の画面・URL) */
  links: Record<string, string>;
  files: Record<string, ClientFile[]>;
  updatedAt: string;
  updatedByName: string;
  importRef?: SharedRow["importRef"];
}

export const fileUrl = (rowId: string, f: Pick<SharedFile, "id">, thumb = false) => `/api/tables/files/${rowId}/${f.id}${thumb ? "?thumb=1" : ""}`;

/** 行 → 画面の行 (見られないお客様・案件は値を伏せる) */
export function clientRow(t: SharedTable, row: SharedRow, user: User, labels: ReturnType<typeof labelsFor>, userNames: Map<string, string>): ClientRow {
  const cells: Record<string, SharedValue> = {};
  const text: Record<string, string> = {};
  const links: Record<string, string> = {};
  const files: Record<string, ClientFile[]> = {};
  for (const col of t.columns) {
    let v = row.cells[col.id] ?? null;
    if (col.type === "record" && isRecordRef(v)) {
      const info = labels.recordInfo(v);
      if (info) links[col.id] = info.href;
      else v = { kind: v.kind, id: "" };
    }
    if (col.type === "url" && typeof v === "string") links[col.id] = v;
    if (col.type === "file" && isFileList(v)) files[col.id] = v.map((f) => ({ id: f.id, fileName: f.fileName, contentType: f.contentType, size: f.size, url: fileUrl(row.id, f), thumbUrl: f.thumbKey || f.contentType.startsWith("image/") ? fileUrl(row.id, f, true) : undefined }));
    cells[col.id] = col.type === "file" && isFileList(v) ? v.map((f) => ({ ...f, key: "" })) : v;
    text[col.id] = col.type === "record" && isRecordRef(v) && !v.id ? "(見られないお客様・案件)" : displayValue(col, v, labels);
  }
  return { id: row.id, seq: row.seq, version: row.version, cells, text, links, files, storeId: row.storeId, canEdit: canEditSharedRow(user, t, row), updatedAt: row.updatedAt, updatedByName: (row.updatedBy && userNames.get(row.updatedBy)) || "", importRef: row.importRef };
}

/** 見られる表 (一覧) */
export function visibleTables(db: Pick<Database, "sharedTables">, user: User, opts: { deleted?: boolean } = {}): SharedTable[] {
  return (db.sharedTables ?? []).filter((t) => (opts.deleted ? !!t.deletedAt : !t.deletedAt) && canViewSharedTable(user, t)).sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

export interface TableRowsResult {
  table: SharedTable;
  columns: SharedColumn[];
  rows: ClientRow[];
  canEdit: boolean;
  canManage: boolean;
}

/** 表の行 (見る人ごと)。q を渡すと絞り込み・並べ替え */
export function tableRows(db: Db, user: User, t: SharedTable, q?: QueryState & { hidden?: string[] }): TableRowsResult {
  const labels = labelsFor(db, user);
  const userNames = new Map(db.users.map((u) => [u.id, u.name]));
  let rows = liveRowsOf(db, t.id).map((r) => clientRow(t, r, user, labels, userNames));
  if (q) rows = applyQuery(rows, t.columns, q);
  else rows.sort((a, b) => a.seq - b.seq);
  const hidden = new Set(q?.hidden ?? []);
  return { table: t, columns: t.columns.filter((c) => !hidden.has(c.id)), rows, canEdit: canEditSharedTable(user, t), canManage: canManageSharedTable(user, t) };
}

/** 保存した表示の並べ替え・絞り込み (表示の ID。なければ並べ替えなし) */
export function viewQuery(t: SharedTable, viewId: string | undefined, user: User): (QueryState & { hidden: string[]; totals: Record<string, "sum" | "count" | "avg"> }) | undefined {
  const v = viewId ? t.views.find((x) => x.id === viewId && (x.shared || x.createdBy === user.id)) : undefined;
  if (!v) return undefined;
  return { ...viewState(v), hidden: v.hidden, totals: v.totals };
}

/** 合計の行の文字 */
export function totalsRow(columns: SharedColumn[], rows: QueryRow[], totals: Record<string, "sum" | "count" | "avg">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of columns) if (totals[c.id]) out[c.id] = totalOf(c, rows, totals[c.id]);
  return out;
}

/* ---------------- 顧客・案件の画面のカード ---------------- */

export interface RelatedRow {
  tableId: string;
  tableName: string;
  rowId: string;
  seq: number;
  /** どの列で紐付いているか */
  via: string;
  /** 行の要約 (はじめの数列) */
  summary: string;
}

/** お客様・案件に紐付いた行 (見られる表だけ)。customerId = そのお客様と、お客様の案件 / caseIds = 案件の記録 */
export function relatedRows(db: Db, user: User, target: { customerId?: string; caseIds?: string[] }, limit = 30): RelatedRow[] {
  const tables = visibleTables(db, user).filter((t) => t.columns.some((c) => c.type === "record"));
  if (!tables.length) return [];
  const caseIds = new Set(target.caseIds ?? []);
  const customerOf = (id: string) => (db.orders.find((o) => o.id === id) ?? db.quotes.find((q) => q.id === id) ?? db.inquiries.find((i) => i.id === id))?.customerId;
  const labels = labelsFor(db, user);
  const out: RelatedRow[] = [];
  for (const t of tables) {
    const recCols = t.columns.filter((c) => c.type === "record");
    const textCols = t.columns.filter((c) => c.type !== "record" && c.type !== "file").slice(0, 4);
    for (const r of liveRowsOf(db, t.id)) {
      const hit = recCols.find((c) => {
        const v = r.cells[c.id];
        if (!isRecordRef(v)) return false;
        if (v.kind === "customer") return !!target.customerId && v.id === target.customerId;
        return caseIds.has(v.id) || (!!target.customerId && customerOf(v.id) === target.customerId);
      });
      if (!hit) continue;
      const summary = textCols
        .map((c) => displayValue(c, r.cells[c.id] ?? null, labels))
        .filter(Boolean)
        .join(" / ")
        .slice(0, 120);
      out.push({ tableId: t.id, tableName: t.name, rowId: r.id, seq: r.seq, via: hit.name, summary });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 案件の画面のカード用: 案件のすべての記録の ID */
export function caseRecordIds(db: Pick<Database, "inquiries" | "quotes" | "orders">, anyId: string): string[] {
  const map = buildCaseMap(db);
  const caseId = map.caseOf(anyId) ?? anyId;
  const m = map.members(caseId);
  if (!m) return [anyId];
  return [...m.inquiries.map((x) => x.id), ...m.quotes.map((x) => x.id), ...m.orders.map((x) => x.id)];
}
