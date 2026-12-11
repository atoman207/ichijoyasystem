import type { AuditChange, Database, User } from "@/lib/db/types";
import type { SharedAccess, SharedColumn, SharedFile, SharedFilter, SharedImport, SharedReminder, SharedRow, SharedRowChange, SharedSort, SharedTable, SharedTotal, SharedValue, SharedView } from "@/lib/db/types-shared";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { canCreateSharedTable, canEditSharedRow, canEditSharedTable, canManageSharedTable, canRestoreSharedTable, canSetSharedRowStore, canViewSharedTable } from "@/lib/auth/permissions";
import { MAX_CHOICES, MAX_COLUMNS, MAX_FILES_PER_CELL, MAX_ROWS, TYPE_LABEL, checkRules, choiceKey, displayValue, editText, isColumnType, isEmptyValue, isFileList, parseInput, type LabelCtx, type ValueCtx } from "./columns";
import { FILTER_OPS } from "./query";
import { planColumnsToTable, type ImportPlan } from "./import";

/**
 * 共有の表の書き込み (mutate の中で呼ぶ。権限・入力のきまり・版の確かめをここで行い、画面の確かめを信用しない)
 * ------------------------------------------------------------
 * - 表を作る・表の設定 (列・入力のきまり・見られる人・編集できる人・期限のお知らせ・表示)・削除と元に戻す
 * - 行の追加・セルの変更 (行の版が違えば断る = 2 人が同時に同じ行を変えたとき、あとの人の保存を止める)・削除と元に戻す
 * - 取込 (計画 import.ts → 表と行)・取込の取り消し
 * どの書き込みも変更履歴 (addAudit の changes) と、行ごとのセルの変更の記録 (row.history) を残す。
 * 管理者のみの表は変更履歴の値を伏せる (本部スタッフは変更履歴をすべて見られるため)
 */

export class SharedTableError extends Error {}

/** 先に別の人が同じ行を変えた */
export class SharedConflictError extends SharedTableError {
  constructor(
    message: string,
    readonly rowId: string,
  ) {
    super(message);
  }
}

const HISTORY_MAX = 200;
const VIEWS_MAX = 40;
const IMPORTS_MAX = 50;
const NAME_MAX = 60;
const DESC_MAX = 1000;

const fail = (msg: string): never => {
  throw new SharedTableError(msg);
};

/** 日本時間の年 (年のない日付の年) */
export const jstYear = (now = new Date()) => new Date(now.getTime() + 9 * 3600000).getUTCFullYear();

/** 入力の読み取りに使う社員・店舗 */
export function valueCtx(db: Pick<Database, "users" | "stores">, now = new Date()): ValueCtx {
  return {
    users: db.users.map((u) => ({ id: u.id, name: u.name, kana: u.kana, active: u.active, storeId: u.storeId })),
    stores: db.stores.map((s) => ({ id: s.id, name: s.name, shortName: s.shortName })),
    baseYear: jstYear(now),
  };
}

/** 変更履歴・セルの記録の文字 (お客様・案件は番号とお名前) */
export function auditLabels(db: Pick<Database, "users" | "stores" | "customers" | "inquiries" | "quotes" | "orders">): LabelCtx {
  return {
    user: (id) => db.users.find((u) => u.id === id)?.name,
    store: (id) => db.stores.find((s) => s.id === id)?.name,
    record: (ref) => {
      if (ref.kind === "customer") return db.customers.find((c) => c.id === ref.id)?.name;
      const rec = db.orders.find((o) => o.id === ref.id) ?? db.quotes.find((q) => q.id === ref.id) ?? db.inquiries.find((i) => i.id === ref.id);
      return rec?.number;
    },
  };
}

/* ---------------- 読み出し ---------------- */

export function tableOf(db: Pick<Database, "sharedTables">, id: string): SharedTable | undefined {
  return (db.sharedTables ?? []).find((t) => t.id === id);
}

export function liveRowsOf(db: Pick<Database, "sharedRows">, tableId: string): SharedRow[] {
  return (db.sharedRows ?? []).filter((r) => r.tableId === tableId && !r.deletedAt);
}

function needTable(db: Database, id: string): SharedTable {
  const t = tableOf(db, id);
  if (!t) fail("表が見つかりません。");
  return t!;
}

/** 行の店舗 (表の店舗の列の値) */
export function rowStoreOf(t: Pick<SharedTable, "storeCol">, cells: Record<string, SharedValue>): string | undefined {
  if (!t.storeCol) return undefined;
  const v = cells[t.storeCol];
  return typeof v === "string" && v ? v : undefined;
}

const userName = (db: Pick<Database, "users">, id?: string) => (id ? (db.users.find((u) => u.id === id)?.name ?? "ほかの社員") : "ほかの社員");

function jstStamp(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 9 * 3600000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/** 先に別の人が変えた行の知らせ */
export function conflictMessage(db: Pick<Database, "users">, row: Pick<SharedRow, "updatedBy" | "updatedAt" | "seq">): string {
  return `${row.seq} 行目は ${userName(db, row.updatedBy)} さんが ${jstStamp(row.updatedAt)} に先に変更しました。表示を新しくしてから、もう一度入力してください。`;
}

function pushHistory(row: SharedRow, entries: SharedRowChange[]) {
  row.history = [...(row.history ?? []), ...entries].slice(-HISTORY_MAX);
}

/** 変更履歴の値 (管理者のみの表は伏せる・長い値は短く) */
function auditValue(t: SharedTable, text: string): string {
  if (t.viewLevel === "admin") return text ? "(管理者のみの表のため記録しません)" : "";
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/* ---------------- 列の確かめ ---------------- */

const cleanText = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const finiteOrUndef = (v: unknown): number | undefined => {
  if (v === "" || v === null || v === undefined) return undefined;
  const n = typeof v === "number" ? v : Number(String(v).normalize("NFKC").replace(/[,\s]/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

/** 画面から来た列の定義を確かめてそろえる (ID は既存の列のものを使い、新しい列は新しい ID) */
export function cleanColumns(input: unknown, existing: SharedColumn[], removed: SharedColumn[] = []): SharedColumn[] {
  if (!Array.isArray(input)) fail("列の内容を読めません。");
  const list = input as unknown[];
  if (!list.length) fail("列を 1 つ以上作ってください。");
  if (list.length > MAX_COLUMNS) fail(`列は ${MAX_COLUMNS} 列までです。`);
  const known = new Set([...existing, ...removed].map((c) => c.id));
  const names = new Set<string>();
  const ids = new Set<string>();
  return list.map((raw, i) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = cleanText(o.name, NAME_MAX);
    if (!name) fail(`${i + 1} 列目の名前を入れてください。`);
    const key = choiceKey(name);
    if (names.has(key)) fail(`列の名前「${name}」が重なっています。別の名前にしてください。`);
    names.add(key);
    if (!isColumnType(o.type)) fail(`「${name}」の種類を選んでください。`);
    const id = typeof o.id === "string" && known.has(o.id) && !ids.has(o.id) ? o.id : newId("stc");
    ids.add(id);
    const col: SharedColumn = { id, name, type: o.type as SharedColumn["type"] };
    if (o.required === true || o.required === "on" || o.required === "1") col.required = true;
    if (col.type === "number" || col.type === "money") {
      const min = finiteOrUndef(o.min);
      const max = finiteOrUndef(o.max);
      if (min !== undefined && max !== undefined && min > max) fail(`「${name}」の下限が上限より大きくなっています。`);
      if (min !== undefined) col.min = min;
      if (max !== undefined) col.max = max;
    }
    if (col.type === "choice" || col.type === "multi") {
      const rawChoices = Array.isArray(o.choices) ? o.choices : typeof o.choices === "string" ? o.choices.split(/\r?\n/) : [];
      const choices: string[] = [];
      const seen = new Set<string>();
      for (const c of rawChoices) {
        const v = cleanText(c, 60);
        if (!v || seen.has(choiceKey(v))) continue;
        seen.add(choiceKey(v));
        choices.push(v);
      }
      if (!choices.length) fail(`「${name}」の選択肢を 1 つ以上入れてください (1 行に 1 つ)。`);
      if (choices.length > MAX_CHOICES) fail(`「${name}」の選択肢は ${MAX_CHOICES} 個までです。`);
      col.choices = choices;
      if (o.aliases && typeof o.aliases === "object") {
        const aliases: Record<string, string> = {};
        for (const [k, v] of Object.entries(o.aliases as Record<string, unknown>)) {
          const kk = cleanText(k, 60);
          if (kk && typeof v === "string" && choices.includes(v)) aliases[kk] = v;
        }
        if (Object.keys(aliases).length) col.aliases = aliases;
      }
    }
    const width = finiteOrUndef(o.width);
    if (width !== undefined) col.width = Math.max(60, Math.min(600, Math.round(width)));
    const note = cleanText(o.note, 200);
    if (note) col.note = note;
    return col;
  });
}

/** 列の種類・選択肢を変えたときの今の値の読み替え (読めない値があれば断る) */
function convertColumn(db: Database, t: SharedTable, before: SharedColumn, after: SharedColumn, rows: SharedRow[]): Map<string, SharedValue> {
  const out = new Map<string, SharedValue>();
  const sameType = before.type === after.type;
  const choicesChanged = (after.type === "choice" || after.type === "multi") && JSON.stringify(before.choices ?? []) !== JSON.stringify(after.choices ?? []);
  if (sameType && !choicesChanged) return out;
  const withValues = rows.filter((r) => !isEmptyValue(r.cells[before.id]));
  if (!withValues.length) return out;
  if (!sameType && (before.type === "file" || after.type === "file" || before.type === "record" || after.type === "record")) {
    fail(`「${before.name}」は値が入っているため、${TYPE_LABEL[after.type]}の列には変えられません。新しい列を足してください。`);
  }
  const labels = auditLabels(db);
  const ctx = valueCtx(db);
  const bad: { seq: number; text: string; reason: string }[] = [];
  for (const r of withValues) {
    const v = r.cells[before.id];
    const text = after.type === "multi" && Array.isArray(v) ? (v as string[]) : before.type === "check" ? (v === true ? "✓" : "") : editText(before, v, labels);
    const p = parseInput({ ...after, required: false }, text, ctx);
    if (!p.ok) bad.push({ seq: r.seq, text: Array.isArray(text) ? text.join("、") : text, reason: p.reason });
    else out.set(r.id, p.value);
  }
  if (bad.length) {
    const ex = bad[0];
    fail(`「${after.name}」を${TYPE_LABEL[after.type]}${choicesChanged && sameType ? "の選択肢" : ""}にすると、${bad.length} 行の値を読めません (例: ${ex.seq} 行目「${ex.text.slice(0, 30)}」${ex.reason})。値を直してから変えるか、新しい列を足してください。`);
  }
  void t;
  return out;
}

/* ---------------- 表 ---------------- */

const ACCESS: SharedAccess[] = ["all", "manager", "hq", "admin", "stores"];
const isAccess = (v: unknown): v is SharedAccess => typeof v === "string" && (ACCESS as string[]).includes(v);

export interface TableInfoInput {
  name: unknown;
  description?: unknown;
  ownerId?: unknown;
}

function checkName(db: Database, name: string, selfId?: string) {
  if (!name) fail("表の名前を入れてください。");
  const dup = (db.sharedTables ?? []).find((t) => !t.deletedAt && t.id !== selfId && choiceKey(t.name) === choiceKey(name));
  if (dup) fail(`同じ名前の表「${dup.name}」があります。別の名前にしてください。`);
}

function ownerOf(db: Database, raw: unknown, fallback: string): string {
  const id = typeof raw === "string" && raw ? raw : fallback;
  const u = db.users.find((x) => x.id === id && x.active);
  if (!u) fail("表の担当者は有効な社員から選んでください。");
  return id;
}

export function createTable(db: Database, user: User, input: TableInfoInput & { columns?: unknown; viewLevel?: unknown; viewStores?: unknown; editLevel?: unknown; editStores?: unknown }): SharedTable {
  if (!canCreateSharedTable(user)) fail("表を作れるのは店長・本部・管理者です。");
  const name = cleanText(input.name, NAME_MAX);
  checkName(db, name);
  const columns = cleanColumns(input.columns ?? [{ name: "項目", type: "text" }], []);
  const at = nowIso();
  const t: SharedTable = {
    id: newId("stb"),
    name,
    description: cleanText(input.description, DESC_MAX) || undefined,
    ownerId: ownerOf(db, input.ownerId, user.id),
    columns,
    removedColumns: [],
    viewLevel: isAccess(input.viewLevel) ? input.viewLevel : "all",
    viewStores: storeList(db, input.viewStores),
    editLevel: isAccess(input.editLevel) ? input.editLevel : "all",
    editStores: storeList(db, input.editStores),
    ownStoreRows: false,
    views: [],
    imports: [],
    createdBy: user.id,
    createdAt: at,
    updatedBy: user.id,
    updatedAt: at,
  };
  checkAccess(t);
  db.sharedTables.push(t);
  addAudit(db, { userId: user.id, action: "create", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」を作成 (${columns.length} 列)`, changes: [{ field: "columns", before: null, after: columns.map((c) => `${c.name} (${TYPE_LABEL[c.type]})`).join("・") }] });
  return t;
}

function storeList(db: Database, raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw ? raw.split(",") : [];
  const ids = new Set(db.stores.map((s) => s.id));
  return [...new Set(list.map(String).filter((x) => ids.has(x)))];
}

function checkAccess(t: SharedTable) {
  if (t.viewLevel === "stores" && !t.viewStores.length) fail("「特定の店舗」を選んだときは、見られる店舗を選んでください。");
  if (t.editLevel === "stores" && !t.editStores.length) fail("「特定の店舗」を選んだときは、編集できる店舗を選んでください。");
}

function needManage(user: User, t: SharedTable) {
  if (t.deletedAt) fail("削除した表です。");
  if (!canManageSharedTable(user, t)) fail("表の設定を変えられるのは、表の担当者と管理者です。");
}

export function updateTableInfo(db: Database, user: User, id: string, input: TableInfoInput): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  const name = cleanText(input.name, NAME_MAX);
  checkName(db, name, t.id);
  const description = cleanText(input.description, DESC_MAX) || undefined;
  const ownerId = ownerOf(db, input.ownerId, t.ownerId);
  const changes: AuditChange[] = [];
  if (name !== t.name) changes.push({ field: "name", before: t.name, after: name });
  if ((description ?? "") !== (t.description ?? "")) changes.push({ field: "description", before: t.description ?? "", after: description ?? "" });
  if (ownerId !== t.ownerId) changes.push({ field: "ownerId", before: userName(db, t.ownerId), after: userName(db, ownerId) });
  if (!changes.length) return t;
  Object.assign(t, { name, description, ownerId, updatedBy: user.id, updatedAt: nowIso() });
  addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の名前・説明・担当者を変更`, changes });
  return t;
}

/** 列の追加・名前・並び・削除・種類・入力のきまり (表の担当者と管理者) */
export function saveColumns(db: Database, user: User, id: string, input: unknown): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  const removedBefore = t.removedColumns ?? [];
  const next = cleanColumns(input, t.columns, removedBefore);
  const rows = (db.sharedRows ?? []).filter((r) => r.tableId === t.id);
  const beforeById = new Map([...removedBefore, ...t.columns].map((c) => [c.id, c]));
  const converted: { col: SharedColumn; values: Map<string, SharedValue> }[] = [];
  for (const col of next) {
    const before = beforeById.get(col.id);
    if (before) converted.push({ col, values: convertColumn(db, t, before, col, rows) });
  }
  const at = nowIso();
  const nextIds = new Set(next.map((c) => c.id));
  const removedNow = t.columns.filter((c) => !nextIds.has(c.id));
  const removedColumns = [...removedBefore.filter((c) => !nextIds.has(c.id)), ...removedNow];
  // 値の読み替え (種類・選択肢を変えた列)
  let convertedRows = 0;
  for (const { col, values } of converted) {
    for (const r of rows) {
      if (!values.has(r.id)) continue;
      const v = values.get(r.id)!;
      if (JSON.stringify(v) === JSON.stringify(r.cells[col.id])) continue;
      pushHistory(r, [{ at, by: user.id, action: "update", col: col.id, colName: col.name, before: r.cells[col.id] ?? null, after: v }]);
      r.cells = { ...r.cells, [col.id]: v };
      r.version = (r.version ?? 1) + 1;
      r.updatedBy = user.id;
      r.updatedAt = at;
      convertedRows++;
    }
  }
  const changes: AuditChange[] = [];
  const desc = (c: SharedColumn) => `${c.name} (${TYPE_LABEL[c.type]}${c.required ? "・必須" : ""}${c.min !== undefined ? `・${c.min} 以上` : ""}${c.max !== undefined ? `・${c.max} 以下` : ""}${c.choices ? `・選択肢 ${c.choices.join("/")}` : ""})`;
  const beforeText = t.columns.map(desc).join("、");
  const afterText = next.map(desc).join("、");
  if (beforeText !== afterText) changes.push({ field: "columns", before: beforeText, after: afterText });
  if (removedNow.length) changes.push({ field: "removedColumns", before: "", after: removedNow.map((c) => c.name).join("・") });
  t.columns = next;
  t.removedColumns = removedColumns;
  // 店舗の列・期限のお知らせの列がなくなったら外す
  if (t.storeCol && !next.some((c) => c.id === t.storeCol && c.type === "store")) {
    t.storeCol = undefined;
    t.ownStoreRows = false;
    for (const r of rows) r.storeId = undefined;
  }
  if (t.reminder && (!next.some((c) => c.id === t.reminder!.dateCol && c.type === "date") || !next.some((c) => c.id === t.reminder!.personCol && c.type === "user"))) t.reminder = { ...t.reminder, enabled: false };
  if (t.storeCol) for (const r of rows) r.storeId = rowStoreOf(t, r.cells);
  t.updatedBy = user.id;
  t.updatedAt = at;
  if (changes.length) addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の列を変更${removedNow.length ? ` (削除: ${removedNow.map((c) => c.name).join("・")})` : ""}${convertedRows ? ` (${convertedRows} 行の値を読み替え)` : ""}`, changes });
  return t;
}

/** 削除した列を元に戻す (値は行に残っている) */
export function restoreColumn(db: Database, user: User, id: string, colId: string): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  const col = (t.removedColumns ?? []).find((c) => c.id === colId);
  if (!col) fail("削除した列が見つかりません。");
  if (t.columns.length >= MAX_COLUMNS) fail(`列は ${MAX_COLUMNS} 列までです。`);
  let name = col!.name;
  for (let n = 2; t.columns.some((c) => choiceKey(c.name) === choiceKey(name)); n++) name = `${col!.name} (${n})`;
  t.columns = [...t.columns, { ...col!, name }];
  t.removedColumns = (t.removedColumns ?? []).filter((c) => c.id !== colId);
  t.updatedBy = user.id;
  t.updatedAt = nowIso();
  addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の削除した列「${name}」を元に戻す`, changes: [{ field: "columns", before: "", after: name }] });
  return t;
}

/** 見られる人・編集できる人・自店舗の行だけ編集 */
export function savePermissions(db: Database, user: User, id: string, input: { viewLevel: unknown; viewStores?: unknown; editLevel: unknown; editStores?: unknown; ownStoreRows?: unknown; storeCol?: unknown }): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  if (!isAccess(input.viewLevel) || !isAccess(input.editLevel)) fail("見られる人・編集できる人を選んでください。");
  const storeCol = typeof input.storeCol === "string" && input.storeCol ? input.storeCol : undefined;
  if (storeCol && !t.columns.some((c) => c.id === storeCol && c.type === "store")) fail("行の店舗には「店舗」の種類の列を選んでください。");
  const ownStoreRows = input.ownStoreRows === true || input.ownStoreRows === "on" || input.ownStoreRows === "1";
  if (ownStoreRows && !storeCol) fail("「自店舗の行だけ編集」には、行の店舗の列を選んでください。");
  const next = { viewLevel: input.viewLevel as SharedAccess, viewStores: storeList(db, input.viewStores), editLevel: input.editLevel as SharedAccess, editStores: storeList(db, input.editStores), ownStoreRows, storeCol };
  checkAccess({ ...t, ...next });
  const before = { viewLevel: t.viewLevel, viewStores: t.viewStores, editLevel: t.editLevel, editStores: t.editStores, ownStoreRows: t.ownStoreRows, storeCol: t.storeCol };
  const changes: AuditChange[] = (Object.keys(next) as (keyof typeof next)[]).filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(next[k] ?? null)).map((k) => ({ field: k, before: before[k] ?? null, after: next[k] ?? null }));
  if (!changes.length) return t;
  Object.assign(t, next, { updatedBy: user.id, updatedAt: nowIso() });
  for (const r of (db.sharedRows ?? []).filter((x) => x.tableId === t.id)) r.storeId = rowStoreOf(t, r.cells);
  addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の見られる人・編集できる人を変更`, changes });
  return t;
}

/** 期限のお知らせ (日付の列 × 社員の列) */
export function saveReminder(db: Database, user: User, id: string, input: { enabled?: unknown; dateCol?: unknown; personCol?: unknown; dayBefore?: unknown; doneCol?: unknown }): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  const on = (v: unknown) => v === true || v === "on" || v === "1";
  const enabled = on(input.enabled);
  const dateCol = typeof input.dateCol === "string" ? input.dateCol : "";
  const personCol = typeof input.personCol === "string" ? input.personCol : "";
  const doneCol = typeof input.doneCol === "string" && input.doneCol ? input.doneCol : undefined;
  if (enabled) {
    if (!t.columns.some((c) => c.id === dateCol && c.type === "date")) fail("期限のお知らせには「日付」の列を選んでください。");
    if (!t.columns.some((c) => c.id === personCol && c.type === "user")) fail("期限のお知らせには「社員」の列を選んでください (知らせる人)。");
    if (doneCol && !t.columns.some((c) => c.id === doneCol && c.type === "check")) fail("済みの印には「チェック」の列を選んでください。");
  }
  const next: SharedReminder | undefined = dateCol && personCol ? { enabled, dateCol, personCol, dayBefore: on(input.dayBefore), doneCol } : undefined;
  if (JSON.stringify(next ?? null) === JSON.stringify(t.reminder ?? null)) return t;
  const before = t.reminder;
  t.reminder = next;
  t.updatedBy = user.id;
  t.updatedAt = nowIso();
  addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の期限のお知らせを${next?.enabled ? "設定" : "止める"}`, changes: [{ field: "reminder", before: before ?? null, after: next ?? null }] });
  return t;
}

/** 表を削除する (行は残す。管理者が元に戻せる) */
export function deleteTable(db: Database, user: User, id: string): SharedTable {
  const t = needTable(db, id);
  needManage(user, t);
  t.deletedAt = nowIso();
  t.deletedBy = user.id;
  addAudit(db, { userId: user.id, action: "delete", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」を削除 (${liveRowsOf(db, t.id).length} 行。管理者が元に戻せます)`, changes: [{ field: "deletedAt", before: null, after: t.deletedAt }] });
  return t;
}

export function restoreTable(db: Database, user: User, id: string): SharedTable {
  const t = needTable(db, id);
  if (!canRestoreSharedTable(user)) fail("削除した表を元に戻せるのは管理者です。");
  if (!t.deletedAt) return t;
  const name = t.name;
  checkName(db, name, t.id);
  const before = t.deletedAt;
  t.deletedAt = undefined;
  t.deletedBy = undefined;
  t.updatedBy = user.id;
  t.updatedAt = nowIso();
  addAudit(db, { userId: user.id, action: "update", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」を元に戻す`, changes: [{ field: "deletedAt", before, after: null }] });
  return t;
}

/* ---------------- 表示 (並べ替え・絞り込み・隠す列・合計) ---------------- */

export interface ViewInput {
  id?: string;
  name: unknown;
  sort?: unknown;
  filters?: unknown;
  search?: unknown;
  hidden?: unknown;
  totals?: unknown;
  shared?: unknown;
}

/** 表示を保存する (自分だけの表示は見られる人なら誰でも、全員の表示は表の担当者と管理者) */
export function saveView(db: Database, user: User, id: string, input: ViewInput): SharedView {
  const t = needTable(db, id);
  if (!canViewSharedTable(user, t) || t.deletedAt) fail("この表を見る権限がありません。");
  const name = cleanText(input.name, 40);
  if (!name) fail("表示の名前を入れてください。");
  const shared = input.shared === true || input.shared === "on" || input.shared === "1";
  if (shared && !canManageSharedTable(user, t)) fail("全員の表示を保存できるのは、表の担当者と管理者です。");
  const colIds = new Set(t.columns.map((c) => c.id));
  const ops = new Set(FILTER_OPS.map((x) => x.op));
  const sort = (Array.isArray(input.sort) ? (input.sort as SharedSort[]) : []).filter((s) => s && colIds.has(s.col) && (s.dir === "asc" || s.dir === "desc")).slice(0, 5).map((s) => ({ col: s.col, dir: s.dir }));
  const filters = (Array.isArray(input.filters) ? (input.filters as SharedFilter[]) : []).filter((f) => f && colIds.has(f.col) && ops.has(f.op)).slice(0, 20).map((f) => ({ col: f.col, op: f.op, value: typeof f.value === "string" ? f.value.slice(0, 200) : undefined }));
  const hidden = (Array.isArray(input.hidden) ? (input.hidden as unknown[]) : []).filter((x): x is string => typeof x === "string" && colIds.has(x));
  const totals: Record<string, SharedTotal> = {};
  for (const [k, v] of Object.entries((input.totals ?? {}) as Record<string, unknown>)) if (colIds.has(k) && (v === "sum" || v === "count" || v === "avg")) totals[k] = v;
  const search = cleanText(input.search, 200) || undefined;
  const existing = input.id ? t.views.find((v) => v.id === input.id) : undefined;
  if (existing && existing.createdBy !== user.id && !canManageSharedTable(user, t)) fail("ほかの人の表示は変えられません。");
  const at = nowIso();
  const view: SharedView = { id: existing?.id ?? newId("stv"), name, sort, filters, search, hidden, totals, shared, createdBy: existing?.createdBy ?? user.id, createdAt: existing?.createdAt ?? at };
  const mine = t.views.filter((v) => v.createdBy === user.id || v.shared);
  if (!existing && mine.length >= VIEWS_MAX) fail(`表示は ${VIEWS_MAX} 個までです。使わない表示を消してください。`);
  t.views = existing ? t.views.map((v) => (v.id === existing.id ? view : v)) : [...t.views, view];
  addAudit(db, { userId: user.id, action: existing ? "update" : "create", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の表示「${name}」を保存${shared ? " (全員の表示)" : ""}`, changes: [{ field: "views", before: existing?.name ?? null, after: name }] });
  return view;
}

export function deleteView(db: Database, user: User, id: string, viewId: string) {
  const t = needTable(db, id);
  const v = t.views.find((x) => x.id === viewId);
  if (!v) fail("表示が見つかりません。");
  if (v!.createdBy !== user.id && !canManageSharedTable(user, t)) fail("ほかの人の表示は消せません。");
  t.views = t.views.filter((x) => x.id !== viewId);
  addAudit(db, { userId: user.id, action: "delete", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の表示「${v!.name}」を削除`, changes: [{ field: "views", before: v!.name, after: null }] });
}

/* ---------------- 行 ---------------- */

function needEdit(user: User, t: SharedTable) {
  if (t.deletedAt) fail("削除した表です。");
  if (!canEditSharedTable(user, t)) fail("この表を編集する権限がありません。");
}

/** セルの入力を読む (写真・ファイルの列は今の値から消す・並べ替えるだけ) */
function readCell(t: SharedTable, col: SharedColumn, raw: unknown, current: SharedValue | undefined, ctx: ValueCtx, rowLabel: string): SharedValue {
  if (col.type === "file") {
    if (raw === null || raw === "") return null;
    if (!isFileList(raw)) fail(`${rowLabel}「${col.name}」: 写真・ファイルは「写真・ファイルを登録」から登録してください。`);
    const have = new Map((isFileList(current) ? current : []).map((f) => [f.id, f]));
    const list = (raw as SharedFile[]).map((f) => have.get(f.id));
    if (list.some((f) => !f)) fail(`${rowLabel}「${col.name}」: 登録していない写真・ファイルがあります。`);
    return list.length ? (list as SharedFile[]) : null;
  }
  const p = parseInput(col, raw, ctx);
  if (!p.ok) fail(`${rowLabel}「${col.name}」: ${p.reason}`);
  void t;
  return (p as { value: SharedValue }).value;
}

function auditRow(db: Database, user: User, t: SharedTable, row: SharedRow, action: "create" | "update" | "delete", summary: string, changes: AuditChange[]) {
  addAudit(db, { userId: user.id, action, entity: "shared_row", entityId: row.id, entityLabel: `${t.name} ${row.seq} 行目`, summary, changes });
}

export interface CellEdit {
  rowId: string;
  /** 編集を始めたときの行の版 */
  version: number;
  /** 列の ID → 入力 (文字・数・真偽・お客様の参照・ファイルの一覧) */
  cells: Record<string, unknown>;
}

/** セルを変える (行の版が違えば、先に別の人が変えたとして断る) */
export function saveCells(db: Database, user: User, tableId: string, edits: CellEdit[]): SharedRow[] {
  const t = needTable(db, tableId);
  needEdit(user, t);
  if (!edits.length) return [];
  if (edits.length > 500) fail("1 回に変えられるのは 500 行までです。");
  const ctx = valueCtx(db);
  const labels = auditLabels(db);
  const at = nowIso();
  const out: SharedRow[] = [];
  for (const e of edits) {
    const row = (db.sharedRows ?? []).find((r) => r.id === e.rowId && r.tableId === t.id);
    if (!row) fail("行が見つかりません。表示を新しくしてください。");
    if (row!.deletedAt) fail(`${row!.seq} 行目は削除されています。表示を新しくしてください。`);
    if (row!.version !== Number(e.version)) throw new SharedConflictError(conflictMessage(db, row!), row!.id);
    if (!canEditSharedRow(user, t, row!)) fail(`${row!.seq} 行目はほかの店舗の行のため編集できません (自店舗の行だけ編集できる表です)。`);
    const label = `${row!.seq} 行目`;
    const next = { ...row!.cells };
    const entries: SharedRowChange[] = [];
    const changes: AuditChange[] = [];
    for (const [colId, raw] of Object.entries(e.cells ?? {})) {
      const col = t.columns.find((c) => c.id === colId);
      if (!col) fail("列が見つかりません (表の設定が変わったかもしれません)。表示を新しくしてください。");
      const v = readCell(t, col!, raw, row!.cells[colId], ctx, label);
      const before = row!.cells[colId] ?? null;
      if (JSON.stringify(before) === JSON.stringify(v)) continue;
      next[colId] = v;
      entries.push({ at, by: user.id, action: "update", col: colId, colName: col!.name, before, after: v });
      changes.push({ field: col!.name, before: auditValue(t, displayValue(col!, before, labels)), after: auditValue(t, displayValue(col!, v, labels)) });
    }
    if (!entries.length) {
      out.push(row!);
      continue;
    }
    const store = rowStoreOf(t, next);
    if (store !== row!.storeId && !canSetSharedRowStore(user, t, store)) fail(`${label}: 自店舗の行だけ編集できる表です。ほかの店舗の行にはできません。`);
    row!.cells = next;
    row!.storeId = store;
    row!.version += 1;
    row!.updatedBy = user.id;
    row!.updatedAt = at;
    pushHistory(row!, entries);
    auditRow(db, user, t, row!, "update", `共有の表「${t.name}」の ${label}を変更 (${entries.map((x) => x.colName).join("・")})`, changes);
    out.push(row!);
  }
  return out;
}

/** 行を足す (貼り付けの複数行も)。入力のきまり (必須を含む) をすべての列で確かめる */
export function addRows(db: Database, user: User, tableId: string, inputs: Record<string, unknown>[]): SharedRow[] {
  const t = needTable(db, tableId);
  needEdit(user, t);
  if (!inputs.length) return [];
  const live = liveRowsOf(db, t.id).length;
  if (live + inputs.length > MAX_ROWS) fail(`1 つの表は ${MAX_ROWS.toLocaleString("ja-JP")} 行までです (今 ${live.toLocaleString("ja-JP")} 行)。`);
  const ctx = valueCtx(db);
  const labels = auditLabels(db);
  const at = nowIso();
  let seq = Math.max(0, ...(db.sharedRows ?? []).filter((r) => r.tableId === t.id).map((r) => r.seq));
  const out: SharedRow[] = [];
  inputs.forEach((input, i) => {
    const label = inputs.length > 1 ? `貼り付けの ${i + 1} 行目` : "新しい行";
    const cells: Record<string, SharedValue> = {};
    for (const col of t.columns) {
      if (col.type === "file") continue; // 写真・ファイルは行を作ったあとに登録
      const raw = input[col.id];
      const v = readCell(t, col, raw === undefined ? null : raw, undefined, ctx, label);
      if (!isEmptyValue(v) || col.type === "check") cells[col.id] = v;
      else if (col.required) fail(checkRules(col, null) ?? `${label}「${col.name}」は必ず入れてください`);
    }
    for (const k of Object.keys(input)) if (!t.columns.some((c) => c.id === k)) fail("列が見つかりません (表の設定が変わったかもしれません)。表示を新しくしてください。");
    const store = rowStoreOf(t, cells);
    if (!canSetSharedRowStore(user, t, store)) fail(`${label}: 自店舗の行だけ編集できる表です。ほかの店舗の行は足せません。`);
    seq += 1;
    const row: SharedRow = { id: newId("str"), tableId: t.id, cells, version: 1, seq, storeId: store, history: [{ at, by: user.id, action: "create" }], createdBy: user.id, createdAt: at, updatedBy: user.id, updatedAt: at };
    db.sharedRows.push(row);
    const changes: AuditChange[] = t.columns.filter((c) => !isEmptyValue(cells[c.id])).map((c) => ({ field: c.name, before: null, after: auditValue(t, displayValue(c, cells[c.id], labels)) }));
    auditRow(db, user, t, row, "create", `共有の表「${t.name}」に ${seq} 行目を追加`, changes);
    out.push(row);
  });
  return out;
}

/** 行を削除する (記録は残し、元に戻せる) */
export function deleteRows(db: Database, user: User, tableId: string, rowIds: string[]): SharedRow[] {
  const t = needTable(db, tableId);
  needEdit(user, t);
  const at = nowIso();
  const out: SharedRow[] = [];
  for (const id of [...new Set(rowIds)].slice(0, 1000)) {
    const row = (db.sharedRows ?? []).find((r) => r.id === id && r.tableId === t.id);
    if (!row || row.deletedAt) continue;
    if (!canEditSharedRow(user, t, row)) fail(`${row.seq} 行目はほかの店舗の行のため削除できません。`);
    row.deletedAt = at;
    row.deletedBy = user.id;
    row.version += 1;
    row.updatedBy = user.id;
    row.updatedAt = at;
    pushHistory(row, [{ at, by: user.id, action: "delete" }]);
    auditRow(db, user, t, row, "delete", `共有の表「${t.name}」の ${row.seq} 行目を削除 (元に戻せます)`, [{ field: "deletedAt", before: null, after: at }]);
    out.push(row);
  }
  return out;
}

/** 削除した行を元に戻す */
export function restoreRows(db: Database, user: User, tableId: string, rowIds: string[]): SharedRow[] {
  const t = needTable(db, tableId);
  needEdit(user, t);
  const at = nowIso();
  const out: SharedRow[] = [];
  const live = liveRowsOf(db, t.id).length;
  if (live + rowIds.length > MAX_ROWS) fail(`1 つの表は ${MAX_ROWS.toLocaleString("ja-JP")} 行までです。`);
  for (const id of [...new Set(rowIds)].slice(0, 1000)) {
    const row = (db.sharedRows ?? []).find((r) => r.id === id && r.tableId === t.id);
    if (!row || !row.deletedAt) continue;
    if (!canEditSharedRow(user, t, row)) fail(`${row.seq} 行目はほかの店舗の行のため元に戻せません。`);
    const before = row.deletedAt;
    row.deletedAt = undefined;
    row.deletedBy = undefined;
    row.version += 1;
    row.updatedBy = user.id;
    row.updatedAt = at;
    pushHistory(row, [{ at, by: user.id, action: "restore" }]);
    auditRow(db, user, t, row, "update", `共有の表「${t.name}」の ${row.seq} 行目を元に戻す`, [{ field: "deletedAt", before, after: null }]);
    out.push(row);
  }
  return out;
}

/** 写真・ファイルを足す (登録の入口 /api/tables/upload が本体を保存したあと) */
export function addCellFiles(db: Database, user: User, tableId: string, rowId: string, colId: string, files: SharedFile[]): SharedRow {
  const t = needTable(db, tableId);
  needEdit(user, t);
  const row = (db.sharedRows ?? []).find((r) => r.id === rowId && r.tableId === t.id && !r.deletedAt);
  if (!row) fail("行が見つかりません。表示を新しくしてください。");
  if (!canEditSharedRow(user, t, row!)) fail("ほかの店舗の行のため登録できません。");
  const col = t.columns.find((c) => c.id === colId && c.type === "file");
  if (!col) fail("写真・ファイルの列が見つかりません。");
  const before = isFileList(row!.cells[colId]) ? (row!.cells[colId] as SharedFile[]) : [];
  const after = [...before, ...files];
  if (after.length > MAX_FILES_PER_CELL) fail(`「${col!.name}」は ${MAX_FILES_PER_CELL} 件までです。`);
  const at = nowIso();
  row!.cells = { ...row!.cells, [colId]: after };
  row!.version += 1;
  row!.updatedBy = user.id;
  row!.updatedAt = at;
  pushHistory(row!, [{ at, by: user.id, action: "update", col: colId, colName: col!.name, before: before.length ? before : null, after }]);
  auditRow(db, user, t, row!, "update", `共有の表「${t.name}」の ${row!.seq} 行目「${col!.name}」に ${files.length} 件を登録`, [{ field: col!.name, before: before.map((f) => f.fileName).join("・"), after: auditValue(t, after.map((f) => f.fileName).join("・")) }]);
  return row!;
}

/* ---------------- 取込 ---------------- */

export interface ApplyImportInput {
  plan: ImportPlan;
  /** 既存の表に足す (なければ新しい表) */
  tableId?: string;
  name?: unknown;
  description?: unknown;
  file: { name: string; key?: string; source: SharedImport["source"] };
}

/** 取込 (計画はサーバーで作り直したもの)。新しい表なら作り、行に元のファイル・行の番号を残す */
export function applyImport(db: Database, user: User, input: ApplyImportInput): { table: SharedTable; importId: string; rows: number } {
  const { plan } = input;
  const at = nowIso();
  let t: SharedTable;
  if (input.tableId) {
    t = needTable(db, input.tableId);
    needManage(user, t);
  } else {
    if (!canCreateSharedTable(user)) fail("表を作れるのは店長・本部・管理者です。");
    const name = cleanText(input.name, NAME_MAX);
    checkName(db, name);
    t = { id: newId("stb"), name, description: cleanText(input.description, DESC_MAX) || undefined, ownerId: user.id, columns: [], removedColumns: [], viewLevel: "all", viewStores: [], editLevel: "all", editStores: [], ownStoreRows: false, views: [], imports: [], createdBy: user.id, createdAt: at, updatedBy: user.id, updatedAt: at };
  }
  const added = planColumnsToTable(plan, () => newId("stc"));
  const keyToCol = new Map<string, string>();
  for (const c of plan.columns) if (!c.skip && c.target && c.target !== "new" && t.columns.some((x) => x.id === c.target)) keyToCol.set(c.key, c.target);
  const names = new Set(t.columns.map((c) => choiceKey(c.name)));
  for (const a of added) {
    let name = a.column.name;
    for (let n = 2; names.has(choiceKey(name)); n++) name = `${a.column.name} (${n})`;
    names.add(choiceKey(name));
    a.column.name = name;
    keyToCol.set(a.key, a.column.id);
  }
  const columns = [...t.columns, ...added.map((a) => a.column)];
  if (!columns.length || !keyToCol.size) fail("取り込む列がありません。列の「取り込まない」を見直してください。");
  if (columns.length > MAX_COLUMNS) fail(`列は ${MAX_COLUMNS} 列までです。取り込む列を減らしてください。`);
  if (!plan.rows.length) fail("取り込める行がありません。見出しの行を見直してください。");
  const live = input.tableId ? liveRowsOf(db, t.id).length : 0;
  if (live + plan.rows.length > MAX_ROWS) fail(`1 つの表は ${MAX_ROWS.toLocaleString("ja-JP")} 行までです (取り込む行 ${plan.rows.length.toLocaleString("ja-JP")} 行)。`);
  // 必須の列の確かめ (既存の表)
  for (const col of columns) {
    if (!col.required || col.type === "file") continue;
    const key = [...keyToCol.entries()].find(([, id]) => id === col.id)?.[0];
    const empty = plan.rows.find((r) => !key || isEmptyValue(r.cells[key] ?? null));
    if (empty) fail(`「${col.name}」は必ず入れる列ですが、${empty.row} 行目が空欄です。取り込む列の対応を見直してください。`);
  }
  if (!input.tableId) {
    t.columns = columns;
    db.sharedTables.push(t);
  } else {
    t.columns = columns;
  }
  const imp: SharedImport = { id: newId("sti"), fileName: input.file.name.slice(0, 200), fileKey: input.file.key, source: input.file.source, sheet: plan.sheet || undefined, headerRow: plan.headerRow, rows: plan.rows.length, rejected: plan.rejected.length + plan.rejectedRows.length, at, by: user.id };
  t.imports = [...(t.imports ?? []), imp].slice(-IMPORTS_MAX);
  t.updatedBy = user.id;
  t.updatedAt = at;
  let seq = Math.max(0, ...(db.sharedRows ?? []).filter((r) => r.tableId === t.id).map((r) => r.seq));
  for (const r of plan.rows) {
    const cells: Record<string, SharedValue> = {};
    for (const [key, colId] of keyToCol) {
      const v = r.cells[key];
      if (v !== undefined && v !== null && !(Array.isArray(v) && !v.length) && v !== "") cells[colId] = v;
    }
    seq += 1;
    db.sharedRows.push({ id: newId("str"), tableId: t.id, cells, version: 1, seq, storeId: rowStoreOf(t, cells), importRef: { importId: imp.id, file: imp.fileName, sheet: imp.sheet, row: r.row }, history: [{ at, by: user.id, action: "import" }], createdBy: user.id, createdAt: at, updatedBy: user.id, updatedAt: at });
  }
  addAudit(db, {
    userId: user.id,
    action: "import",
    entity: "shared_table",
    entityId: t.id,
    entityLabel: t.name,
    summary: `共有の表「${t.name}」に「${imp.fileName}${imp.sheet ? ` / ${imp.sheet}` : ""}」から ${imp.rows} 行を取込${added.length ? ` (列を ${added.length} 列追加)` : ""}`,
    changes: [{ field: "imports", before: null, after: `${imp.fileName}${imp.sheet ? ` / ${imp.sheet}` : ""} (${imp.rows} 行・読めなかった値 ${imp.rejected} 件)` }],
  });
  return { table: t, importId: imp.id, rows: plan.rows.length };
}

/**
 * 取込の取り消し: 取り込んだあと変えていない行は消し、変えた行は削除 (元に戻せる) にする
 */
export function undoImport(db: Database, user: User, tableId: string, importId: string): { removed: number; deleted: number } {
  const t = needTable(db, tableId);
  needManage(user, t);
  const imp = (t.imports ?? []).find((x) => x.id === importId);
  if (!imp) fail("取込の記録が見つかりません。");
  if (imp!.undoneAt) fail("この取込はもう取り消しています。");
  const at = nowIso();
  let removed = 0;
  let deleted = 0;
  const keep: SharedRow[] = [];
  for (const r of db.sharedRows ?? []) {
    if (r.tableId !== t.id || r.importRef?.importId !== importId) {
      keep.push(r);
      continue;
    }
    if (r.version === 1 && !r.deletedAt) {
      removed++;
      continue;
    }
    keep.push(r);
    if (!r.deletedAt) {
      r.deletedAt = at;
      r.deletedBy = user.id;
      r.version += 1;
      r.updatedBy = user.id;
      r.updatedAt = at;
      pushHistory(r, [{ at, by: user.id, action: "delete" }]);
      deleted++;
    }
  }
  db.sharedRows = keep;
  imp!.undoneAt = at;
  imp!.undoneBy = user.id;
  t.updatedBy = user.id;
  t.updatedAt = at;
  addAudit(db, { userId: user.id, action: "delete", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」の取込「${imp!.fileName}」を取り消し (消した行 ${removed}・取込のあとに変えていたため削除にした行 ${deleted})`, changes: [{ field: "imports", before: imp!.fileName, after: null }] });
  return { removed, deleted };
}
