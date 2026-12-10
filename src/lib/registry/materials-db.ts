import fs from "node:fs";
import path from "node:path";
import type { KnowledgeVisibility, StoreId } from "@/lib/db/types";
import { isCautionNote, isOldPath, type RegistryAction } from "./classify";

/**
 * データ台帳の資料庫 (VPS のデータフォルダーの SQLite)
 * ------------------------------------------------------------
 * クライアント資料・画面から追加した資料の「中身の文字」を、ファイル 1 件 = docs の 1 行、節 (シート・ページ・見出し) の一部 = chunks の 1 行で持つ。
 * chunks は全文検索の索引 (FTS5 trigram) つき。AI アシスタントの search_materials・read_material とデータ台帳の画面が読む。
 * - 保存先: ICHIJOYA_MATERIALS_DB_PATH (off で止める)。なければ本番サーバー (/srv/ichijoya があり Supabase を使う) は
 *   /srv/ichijoya/data/database/ichijoya-materials.sqlite、それ以外 (サンプルデータ・手元) は data/database/ichijoya-materials.sqlite。
 *   3000 番と 3001 番で同じファイルを使う
 * - 元のファイルから作り直せる (scripts/registry/scan-materials.mjs)。人が画面で変えた扱い (o_* の列) と社内資料への登録 (knowledge_ids) は、
 *   読み直しても残す
 * - アプリの Supabase の表 (メモリに読み込む表) には入れない (文字が大きいため)。社内資料に登録した節だけが knowledge に入る。
 *   正本の写しは Supabase にだけ置く表 source_items・source_texts (アプリは読み込まない。scripts/registry/sync-supabase.mjs が書く)
 * - クライアント資料は source/ (分野ごとのフォルダー。source.ts)。folder = source/ の先頭の階層・path = その中の場所・orig_path = 整理する前の場所
 */

const VERSION = "1";

/** 文字のない資料 (スキャンの PDF・画像だけの表計算など) の節の名前。名前・場所・説明だけを持つ (AI が見つけて、どこにあるかを答えられるように) */
export const PLACE_SECTION = "場所だけ";

interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}
export interface MaterialsSqlite {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}
type SqliteModule = { DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => MaterialsSqlite };
const sqlite = (): SqliteModule => (process as unknown as { getBuiltinModule(id: string): SqliteModule }).getBuiltinModule("node:sqlite");

export function materialsPath(): string | null {
  const env = process.env.ICHIJOYA_MATERIALS_DB_PATH?.trim();
  if (env === "off") return null;
  if (env) return env;
  const supabase = process.env.DATA_BACKEND !== "json" && Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY));
  if (supabase && fs.existsSync("/srv/ichijoya")) return "/srv/ichijoya/data/database/ichijoya-materials.sqlite";
  return path.join(process.cwd(), "data", "database", "ichijoya-materials.sqlite");
}

const SCHEMA = `
create table if not exists _meta (key text primary key, value text);
create table if not exists docs (
  id text primary key,
  origin text not null,
  folder text, folder_label text,
  path text not null, name text not null, ext text, kind text,
  bytes integer, mtime text, sha1 text, duplicate_of text,
  rule_id text, rule_key text, action text not null, category text, visibility text not null, note text, imported_to text,
  store_id text, record_date text,
  status text not null, error text,
  chars integer not null default 0, sections integer not null default 0,
  sheet_names text, pii text, summary text,
  o_action text, o_visibility text, o_category text, o_note text, o_by text, o_at text,
  knowledge_ids text, storage_key text, drive_url text, orig_path text,
  scanned_at text, updated_at text
);
create index if not exists docs_folder on docs (folder);
create index if not exists docs_sha1 on docs (sha1);
create table if not exists chunks (
  id text primary key,
  doc_id text not null,
  seq integer not null,
  section text,
  part integer not null default 1,
  parts integer not null default 1,
  visibility text not null,
  category text,
  knowledge integer not null default 0,
  record_date text,
  head text not null,
  body text not null,
  chars integer not null
);
create index if not exists chunks_doc on chunks (doc_id, seq);
create virtual table if not exists chunks_fts using fts5 (head, body, content = 'chunks', content_rowid = 'rowid', tokenize = 'trigram');
create trigger if not exists chunks_ai after insert on chunks begin insert into chunks_fts (rowid, head, body) values (new.rowid, new.head, new.body); end;
create trigger if not exists chunks_ad after delete on chunks begin insert into chunks_fts (chunks_fts, rowid, head, body) values ('delete', old.rowid, old.head, old.body); end;
create table if not exists runs (id text primary key, at text not null, by text, kind text not null, summary text);
`;

const g = globalThis as typeof globalThis & { __ichijoyaMaterials?: { file: string; db: MaterialsSqlite } };

/** 資料庫を開く (なければ作る)。止めているとき・開けないときは null */
export function openMaterials(file = materialsPath()): MaterialsSqlite | null {
  if (!file) return null;
  if (g.__ichijoyaMaterials?.file === file) return g.__ichijoyaMaterials.db;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new (sqlite().DatabaseSync)(file);
    db.exec("pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 5000;");
    db.exec(SCHEMA);
    // 列を足したとき (古いファイル) の追加
    const cols = new Set(db.prepare("pragma table_info(docs)").all().map((r) => String(r.name)));
    if (!cols.has("rule_key")) db.exec("alter table docs add column rule_key text");
    if (!cols.has("orig_path")) db.exec("alter table docs add column orig_path text");
    db.prepare("insert into _meta (key, value) values ('version', ?) on conflict (key) do update set value = excluded.value").run(VERSION);
    g.__ichijoyaMaterials?.db.close();
    g.__ichijoyaMaterials = { file, db };
    return db;
  } catch (err) {
    console.warn("[materials] cannot open:", (err as Error).message);
    return null;
  }
}

/** 閉じる (スクリプト・テストの終わり) */
export function closeMaterials(): void {
  g.__ichijoyaMaterials?.db.close();
  g.__ichijoyaMaterials = undefined;
}

/* ================================================================== */
/* 型                                                                   */
/* ================================================================== */

export interface MaterialDoc {
  id: string;
  /** client = クライアント資料 (source/) / upload = 画面から追加 */
  origin: "client" | "upload";
  folder: string;
  folderLabel: string;
  path: string;
  name: string;
  ext: string;
  kind: string;
  bytes?: number;
  mtime?: string;
  sha1?: string;
  /** 同じ中身のファイルが先に登録されているとき、その ID (中身は先のほうにだけ持つ) */
  duplicateOf?: string;
  ruleId?: string;
  /** 分類の指紋 (classify.ts の classificationKey。規則を変えたら読み直す) */
  ruleKey?: string;
  action: RegistryAction;
  category: string;
  visibility: KnowledgeVisibility;
  note?: string;
  importedTo?: string;
  storeId?: StoreId;
  recordDate?: string;
  /** ok = 文字あり / empty = 文字なし (写真・画像の PDF) / error = 読めない / skipped = 取り込まない */
  status: "ok" | "empty" | "error" | "skipped";
  error?: string;
  chars: number;
  sections: number;
  sheetNames: { name: string; kept: boolean; rows?: number }[];
  pii?: { phones: number; emails: number; postal: number; markers: string[]; reason?: string; /** 伏せた ID・パスワードなどの数 */ secrets?: number };
  summary?: string;
  /** 人が画面で変えた扱い (読み直しても残す) */
  override?: { action?: RegistryAction; visibility?: KnowledgeVisibility; category?: string; note?: string; by?: string; at?: string };
  knowledgeIds: string[];
  storageKey?: string;
  driveUrl?: string;
  /** 整理する前の場所 (other/client-materials からの相対。../ は other 直下)。あとから追加した資料・画面から追加した資料はなし */
  originalPath?: string;
  scannedAt?: string;
  updatedAt?: string;
}

export interface MaterialChunk {
  id: string;
  docId: string;
  seq: number;
  section: string;
  part: number;
  parts: number;
  visibility: KnowledgeVisibility;
  category: string;
  /** 社内資料に登録する節 */
  knowledge: boolean;
  recordDate?: string;
  head: string;
  body: string;
}

/** 実際の扱い (人が変えたものを優先) */
export const effAction = (d: Pick<MaterialDoc, "action" | "override">): RegistryAction => d.override?.action ?? d.action;
export const effVisibility = (d: Pick<MaterialDoc, "visibility" | "override">): KnowledgeVisibility => d.override?.visibility ?? d.visibility;
export const effCategory = (d: Pick<MaterialDoc, "category" | "override">): string => d.override?.category ?? d.category;

const j = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const pj = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};
const s = (v: unknown) => (v === null || v === undefined ? undefined : String(v));
const escapeLike = (t: string) => t.replace(/[\\%_]/g, (c) => `\\${c}`);

function rowToDoc(r: Record<string, unknown>): MaterialDoc {
  const override = r.o_action || r.o_visibility || r.o_category || r.o_note ? { action: s(r.o_action) as RegistryAction | undefined, visibility: s(r.o_visibility) as KnowledgeVisibility | undefined, category: s(r.o_category), note: s(r.o_note), by: s(r.o_by), at: s(r.o_at) } : undefined;
  return {
    id: String(r.id),
    origin: String(r.origin) as MaterialDoc["origin"],
    folder: String(r.folder ?? ""),
    folderLabel: String(r.folder_label ?? ""),
    path: String(r.path),
    name: String(r.name),
    ext: String(r.ext ?? ""),
    kind: String(r.kind ?? ""),
    bytes: r.bytes === null || r.bytes === undefined ? undefined : Number(r.bytes),
    mtime: s(r.mtime),
    sha1: s(r.sha1),
    duplicateOf: s(r.duplicate_of),
    ruleId: s(r.rule_id),
    ruleKey: s(r.rule_key),
    action: String(r.action) as RegistryAction,
    category: String(r.category ?? "その他"),
    visibility: String(r.visibility) as KnowledgeVisibility,
    note: s(r.note),
    importedTo: s(r.imported_to),
    storeId: s(r.store_id) as StoreId | undefined,
    recordDate: s(r.record_date),
    status: String(r.status) as MaterialDoc["status"],
    error: s(r.error),
    chars: Number(r.chars ?? 0),
    sections: Number(r.sections ?? 0),
    sheetNames: pj(r.sheet_names, []),
    pii: pj(r.pii, undefined),
    summary: s(r.summary),
    override,
    knowledgeIds: pj(r.knowledge_ids, []),
    storageKey: s(r.storage_key),
    driveUrl: s(r.drive_url),
    originalPath: s(r.orig_path),
    scannedAt: s(r.scanned_at),
    updatedAt: s(r.updated_at),
  };
}

function rowToChunk(r: Record<string, unknown>): MaterialChunk {
  return {
    id: String(r.id),
    docId: String(r.doc_id),
    seq: Number(r.seq),
    section: String(r.section ?? ""),
    part: Number(r.part ?? 1),
    parts: Number(r.parts ?? 1),
    visibility: String(r.visibility) as KnowledgeVisibility,
    category: String(r.category ?? ""),
    knowledge: Number(r.knowledge) === 1,
    recordDate: s(r.record_date),
    head: String(r.head),
    body: String(r.body),
  };
}

/* ================================================================== */
/* 書き込み                                                              */
/* ================================================================== */

/**
 * 1 件の資料を入れ替える (中身・分類)。人が画面で変えた扱い・社内資料の ID・保存先は残す。
 * 中身が同じ (sha1・規則が同じ) で読み直す必要がないときは呼び出し側で省く
 */
export function upsertDoc(db: MaterialsSqlite, doc: Omit<MaterialDoc, "override" | "knowledgeIds"> & { knowledgeIds?: string[] }, chunks: Omit<MaterialChunk, "docId">[]): void {
  const prev = db.prepare("select knowledge_ids, storage_key from docs where id = ?").get(doc.id);
  const now = new Date().toISOString();
  db.exec("begin");
  try {
    db.prepare(
      `insert into docs (id, origin, folder, folder_label, path, name, ext, kind, bytes, mtime, sha1, duplicate_of, rule_id, rule_key, action, category, visibility, note, imported_to,
        store_id, record_date, status, error, chars, sections, sheet_names, pii, summary, knowledge_ids, storage_key, drive_url, orig_path, scanned_at, updated_at)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       on conflict (id) do update set origin = excluded.origin, folder = excluded.folder, folder_label = excluded.folder_label, path = excluded.path, name = excluded.name,
        ext = excluded.ext, kind = excluded.kind, bytes = excluded.bytes, mtime = excluded.mtime, sha1 = excluded.sha1, duplicate_of = excluded.duplicate_of,
        rule_id = excluded.rule_id, rule_key = excluded.rule_key, action = excluded.action, category = excluded.category, visibility = excluded.visibility, note = excluded.note, imported_to = excluded.imported_to,
        store_id = excluded.store_id, record_date = excluded.record_date, status = excluded.status, error = excluded.error, chars = excluded.chars, sections = excluded.sections,
        sheet_names = excluded.sheet_names, pii = excluded.pii, summary = excluded.summary, drive_url = coalesce(excluded.drive_url, docs.drive_url),
        storage_key = coalesce(excluded.storage_key, docs.storage_key), orig_path = excluded.orig_path, scanned_at = excluded.scanned_at, updated_at = excluded.updated_at`,
    ).run(
      doc.id,
      doc.origin,
      doc.folder,
      doc.folderLabel,
      doc.path,
      doc.name,
      doc.ext,
      doc.kind,
      doc.bytes ?? null,
      doc.mtime ?? null,
      doc.sha1 ?? null,
      doc.duplicateOf ?? null,
      doc.ruleId ?? null,
      doc.ruleKey ?? null,
      doc.action,
      doc.category,
      doc.visibility,
      doc.note ?? null,
      doc.importedTo ?? null,
      doc.storeId ?? null,
      doc.recordDate ?? null,
      doc.status,
      doc.error ?? null,
      doc.chars,
      doc.sections,
      j(doc.sheetNames),
      j(doc.pii),
      doc.summary ?? null,
      prev ? (prev.knowledge_ids as string | null) : j(doc.knowledgeIds ?? []),
      doc.storageKey ?? (prev?.storage_key as string | null) ?? null,
      doc.driveUrl ?? null,
      doc.originalPath ?? null,
      doc.scannedAt ?? now,
      now,
    );
    db.prepare("delete from chunks where doc_id = ?").run(doc.id);
    const ins = db.prepare("insert into chunks (id, doc_id, seq, section, part, parts, visibility, category, knowledge, record_date, head, body, chars) values (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const c of chunks) ins.run(c.id, doc.id, c.seq, c.section, c.part, c.parts, c.visibility, c.category, c.knowledge ? 1 : 0, c.recordDate ?? null, c.head, c.body, c.body.length);
    db.exec("commit");
  } catch (err) {
    db.exec("rollback");
    throw err;
  }
}

/** 人が画面で変える扱い (null で元に戻す)。exclude にしたときは中身を消す */
export function setOverride(db: MaterialsSqlite, id: string, o: { action?: RegistryAction | null; visibility?: KnowledgeVisibility | null; category?: string | null; note?: string | null }, by: string): void {
  const cur = db.prepare("select * from docs where id = ?").get(id);
  if (!cur) throw new Error("資料が見つかりません。");
  const pick = (k: keyof typeof o, col: string) => (o[k] === undefined ? (cur[col] as string | null) : o[k]);
  db.prepare("update docs set o_action = ?, o_visibility = ?, o_category = ?, o_note = ?, o_by = ?, o_at = ?, updated_at = ? where id = ?").run(
    pick("action", "o_action"),
    pick("visibility", "o_visibility"),
    pick("category", "o_category"),
    pick("note", "o_note"),
    by,
    new Date().toISOString(),
    new Date().toISOString(),
    id,
  );
  if (o.action === "exclude") db.prepare("delete from chunks where doc_id = ?").run(id);
}

export function setKnowledgeIds(db: MaterialsSqlite, id: string, ids: string[]): void {
  db.prepare("update docs set knowledge_ids = ?, updated_at = ? where id = ?").run(JSON.stringify(ids), new Date().toISOString(), id);
}

export function deleteDoc(db: MaterialsSqlite, id: string): void {
  db.exec("begin");
  try {
    db.prepare("delete from chunks where doc_id = ?").run(id);
    db.prepare("delete from docs where id = ?").run(id);
    db.exec("commit");
  } catch (err) {
    db.exec("rollback");
    throw err;
  }
}

export function addRun(db: MaterialsSqlite, run: { kind: string; by?: string; summary: Record<string, unknown> }): void {
  db.prepare("insert into runs (id, at, by, kind, summary) values (?,?,?,?,?)").run(`run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, new Date().toISOString(), run.by ?? null, run.kind, JSON.stringify(run.summary));
}

/* ================================================================== */
/* 読み取り                                                              */
/* ================================================================== */

export function getDoc(db: MaterialsSqlite, id: string): MaterialDoc | undefined {
  const r = db.prepare("select * from docs where id = ?").get(id);
  return r ? rowToDoc(r) : undefined;
}

export function docBySha1(db: MaterialsSqlite, sha1: string, exceptId?: string): MaterialDoc | undefined {
  const r = db.prepare("select * from docs where sha1 = ? and id != ? and duplicate_of is null order by id limit 1").get(sha1, exceptId ?? "");
  return r ? rowToDoc(r) : undefined;
}

/** すべての資料 (場所の順)。origin を指定するとその元の資料だけ */
export function allDocs(db: MaterialsSqlite, origin?: MaterialDoc["origin"]): MaterialDoc[] {
  const rows = origin ? db.prepare("select * from docs where origin = ? order by folder, path").all(origin) : db.prepare("select * from docs order by folder, path").all();
  return rows.map(rowToDoc);
}

export function getChunks(db: MaterialsSqlite, docId: string): MaterialChunk[] {
  return db.prepare("select * from chunks where doc_id = ? order by seq").all(docId).map(rowToChunk);
}

export function getChunk(db: MaterialsSqlite, id: string): MaterialChunk | undefined {
  const r = db.prepare("select * from chunks where id = ?").get(id);
  return r ? rowToChunk(r) : undefined;
}

export interface DocFilter {
  folder?: string;
  action?: RegistryAction;
  category?: string;
  status?: MaterialDoc["status"];
  visibility?: KnowledgeVisibility;
  origin?: MaterialDoc["origin"];
  q?: string;
  /** 見られる人の範囲 (この中の見られる人の資料だけ) */
  visibilities?: KnowledgeVisibility[];
  limit?: number;
  offset?: number;
}

export function listDocs(db: MaterialsSqlite, f: DocFilter = {}): { rows: MaterialDoc[]; total: number } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.folder) {
    where.push("folder = ?");
    args.push(f.folder);
  }
  if (f.action) {
    where.push("coalesce(o_action, action) = ?");
    args.push(f.action);
  }
  if (f.category) {
    where.push("coalesce(o_category, category) = ?");
    args.push(f.category);
  }
  if (f.status) {
    where.push("status = ?");
    args.push(f.status);
  }
  if (f.visibility) {
    where.push("coalesce(o_visibility, visibility) = ?");
    args.push(f.visibility);
  }
  if (f.origin) {
    where.push("origin = ?");
    args.push(f.origin);
  }
  if (f.visibilities) {
    where.push(`coalesce(o_visibility, visibility) in (${f.visibilities.map(() => "?").join(",") || "''"})`);
    args.push(...f.visibilities);
  }
  if (f.q?.trim()) {
    // 場所は source/ の先頭の階層 + その中の場所と、整理する前の場所 (古い場所の名前でも探せる)
    where.push("((folder || '/' || path) like ? escape '\\' or orig_path like ? escape '\\' or summary like ? escape '\\' or note like ? escape '\\' or category like ? escape '\\')");
    const like = `%${escapeLike(f.q.trim())}%`;
    args.push(like, like, like, like, like);
  }
  const w = where.length ? `where ${where.join(" and ")}` : "";
  const total = Number(db.prepare(`select count(*) n from docs ${w}`).get(...args)?.n ?? 0);
  const rows = db
    .prepare(`select * from docs ${w} order by folder, path limit ${Math.max(1, Math.min(1000, f.limit ?? 100))} offset ${Math.max(0, f.offset ?? 0)}`)
    .all(...args)
    .map(rowToDoc);
  return { rows, total };
}

export interface MaterialsStats {
  docs: number;
  chunks: number;
  chars: number;
  bytes: number;
  byAction: Record<string, number>;
  byStatus: Record<string, number>;
  byCategory: { category: string; docs: number; chars: number }[];
  byFolder: { folder: string; label: string; docs: number; ok: number; chars: number }[];
  knowledgeSections: number;
  duplicates: number;
  lastScan?: { at: string; kind: string; summary: Record<string, unknown> };
  fileBytes?: number;
}

export function materialsStats(db: MaterialsSqlite, file = materialsPath()): MaterialsStats {
  const one = (sql: string) => db.prepare(sql).get() ?? {};
  const totals = one("select count(*) docs, coalesce(sum(chars),0) chars, coalesce(sum(bytes),0) bytes, sum(duplicate_of is not null) dups from docs");
  const byAction = Object.fromEntries(db.prepare("select coalesce(o_action, action) a, count(*) n from docs group by 1").all().map((r) => [String(r.a), Number(r.n)]));
  const byStatus = Object.fromEntries(db.prepare("select status s, count(*) n from docs group by 1").all().map((r) => [String(r.s), Number(r.n)]));
  const byCategory = db
    .prepare("select coalesce(o_category, category) c, count(*) n, coalesce(sum(chars),0) ch from docs group by 1 order by n desc")
    .all()
    .map((r) => ({ category: String(r.c), docs: Number(r.n), chars: Number(r.ch) }));
  const byFolder = db
    .prepare("select folder f, max(folder_label) l, count(*) n, sum(status = 'ok') ok, coalesce(sum(chars),0) ch from docs group by 1 order by 1")
    .all()
    .map((r) => ({ folder: String(r.f), label: String(r.l ?? ""), docs: Number(r.n), ok: Number(r.ok ?? 0), chars: Number(r.ch) }));
  const run = db.prepare("select * from runs order by at desc limit 1").get();
  let fileBytes: number | undefined;
  try {
    if (file) fileBytes = fs.statSync(file).size + (fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0);
  } catch {
    /* なし */
  }
  return {
    docs: Number(totals.docs ?? 0),
    chunks: Number(one("select count(*) n from chunks").n ?? 0),
    chars: Number(totals.chars ?? 0),
    bytes: Number(totals.bytes ?? 0),
    byAction,
    byStatus,
    byCategory,
    byFolder,
    knowledgeSections: Number(one("select count(*) n from chunks where knowledge = 1").n ?? 0),
    duplicates: Number(totals.dups ?? 0),
    lastScan: run ? { at: String(run.at), kind: String(run.kind), summary: pj(run.summary, {}) } : undefined,
    fileBytes,
  };
}

export function recentRuns(db: MaterialsSqlite, limit = 20): { id: string; at: string; by?: string; kind: string; summary: Record<string, unknown> }[] {
  return db
    .prepare("select * from runs order by at desc limit ?")
    .all(limit)
    .map((r) => ({ id: String(r.id), at: String(r.at), by: s(r.by), kind: String(r.kind), summary: pj(r.summary, {}) }));
}

/* ================================================================== */
/* 検索                                                                  */
/* ================================================================== */

const PARTICLES = /(?:について|に関して|とは|ですか|ますか|ください|教えて|知りたい|どこ|どう|なに|何(?:年|か月|ヶ月|カ月|月|日|回|枚|人|件|個|円|割|時間|分|歳)?|いつ|だれ|誰|[のをはがにでとやもへ、。,.?？!！「」『』()（）\s　])+/;
/**
 * 質問の言い回しで、探す言葉にしないもの (どの資料にもあり、資料の中身を表さない)。
 * 生の質問 (「宇土市の遠方工事の諸経費はいくら？」「急に休むときのルールは？」) で探したとき、関係のない予定表・チラシが上に来ていた
 */
const QUESTION_WORDS = new Set(["とき", "こと", "もの", "いくら", "ある", "あります", "ありますか", "ない", "する", "します", "した", "したい", "したら", "すれば", "すると", "なる", "なります", "なった", "変わった", "決まった", "いい", "よい", "良い"]);
/** 「返信する」「保管する」の「する」は外す (資料には「返信」「保管期限」のように書かれる) */
const VERB_TAIL = /(?:する|します|した|したい|したら|すれば|される|している|できる)$/;
/** 言葉の終わりの質問の言い回し (「1畳いくら」) */
const ASK_TAIL = /(?:いくら|ですか|ますか)$/;

/** 検索の言葉に分ける (空白・助詞・記号で区切る。1 文字の言葉は落とす。ただし漢字 1 文字は残す。質問の言い回しは落とす) */
export function searchTerms(query: string): string[] {
  const text = query
    .normalize("NFKC")
    // 「決まったこと」「休むとき」の こと・とき・もの は区切り
    .replace(/(?<=[ぁ-ゖ])(?:こと|とき|もの)/g, " ")
    // 「すすめる目安」「連絡する事務所」: 動詞の終わり (る・た・す・う・だ) から漢字・片仮名に変わるところで区切る
    // (「問い合わせ」「引き取り」「支払い」は区切らない)
    .replace(/(?<=[ぁ-ゖ一-鿿][るたすうだ])(?=[一-鿿ァ-ヺ])/g, " ");
  const parts = text.split(PARTICLES).map((t) => t.trim()).filter(Boolean);
  const out = new Set<string>();
  for (const raw0 of parts) {
    const raw = [...raw0].length > 3 ? raw0.replace(ASK_TAIL, "") : raw0;
    if (!raw || QUESTION_WORDS.has(raw)) continue;
    const stem = raw.replace(VERB_TAIL, "");
    const p = [...stem].length >= 2 ? stem : raw;
    if ([...p].length >= 2 || /^[一-鿿]$/.test(p)) out.add(p.toLowerCase());
  }
  return [...out].slice(0, 12);
}

export interface MaterialHit {
  chunk: MaterialChunk;
  doc: MaterialDoc;
  score: number;
  /** 当たった言葉 (見出し・中身・置き場所) */
  matched: string[];
  /** 見出し・中身に当たった言葉 (置き場所だけに当たったものを除く) */
  inText: string[];
  snippet: string;
}

/** 比べるための文字 (全角の英数字・半角カナ・大文字小文字をそろえる) */
const fold = (t: string) => t.normalize("NFKC").toLowerCase();

// 半角カナ (濁点・半濁点つき) の対応。資料には「ＦＡＸ」「Ｒ８」「ｱﾝｹｰﾄ」のような書き方が多い
const HALF_KANA = new Map<string, string>();
for (let c = 0xff66; c <= 0xff9d; c++) {
  const ch = String.fromCharCode(c);
  HALF_KANA.set(ch.normalize("NFKC"), ch);
  for (const mark of ["ﾞ", "ﾟ"]) {
    const k = `${ch}${mark}`.normalize("NFKC");
    if (k.length === 1) HALF_KANA.set(k, `${ch}${mark}`);
  }
}

/** 言葉の書き方のゆれ (そのまま・全角の英数字・半角カナ) */
export function termVariants(term: string): string[] {
  const wide = (t: string) => t.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  const out = new Set([term, wide(term), wide(term.toUpperCase())]);
  if (/[ァ-ヴ]/.test(term)) out.add([...term].map((c) => (c === "ー" ? "ｰ" : (HALF_KANA.get(c) ?? c))).join(""));
  return [...out];
}

/** 置き場所の文字 (フォルダーの番号・拡張子を除く) */
const placeText = (d: Pick<MaterialDoc, "folder" | "path">) => fold(`${d.folder.replace(/^\d+_/, "")}/${d.path}`.replace(/\.[^./]+$/, ""));

/**
 * 本文の抜粋 (size 文字)。探した言葉が一番多く (長い言葉ほど重く) 入るあたりを出す。同じなら前のほう
 * (以前は最初に出た言葉のあたりで、「マイトスタットは1畳いくら？」に「１畳分の金額」のあたりを出し、価格の行が抜粋から外れていた)
 */
export function snippetAround(body: string, terms: string[], size = 300): string {
  const flat = body.replace(/\s*\n\s*/g, " / ");
  if (flat.length <= size) return flat;
  const low = fold(flat);
  const groups = terms.map((x) => ({ w: Math.min(4, [...x].length), vs: [...new Set([x, ...termVariants(x)].map((v) => fold(v)))].filter(Boolean) }));
  const starts = new Set<number>();
  for (const g of groups) {
    for (const v of g.vs) {
      let n = 0;
      for (let i = low.indexOf(v); i >= 0 && n < 30; i = low.indexOf(v, i + v.length), n++) starts.add(Math.max(0, i - 60));
    }
  }
  if (!starts.size) return `${flat.slice(0, size)}…`;
  let best = -1;
  let bestScore = -1;
  for (const st of [...starts].sort((a, b) => a - b)) {
    const win = low.slice(st, st + size);
    const score = groups.reduce((a, g) => a + (g.vs.some((v) => win.includes(v)) ? g.w : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = st;
    }
  }
  return `${best > 0 ? "…" : ""}${flat.slice(best, best + size)}${best + size < flat.length ? "…" : ""}`;
}

/**
 * 資料の全文検索。3 文字以上の言葉は全文索引、2 文字以下は部分一致で候補を取り (全角・半角の書き方のゆれも探す)、
 * 当たった言葉の数・見出しに当たったか・置き場所 (フォルダー・ファイルの名前) に当たったか・社内資料に登録した節か で並べる。
 * 以前の版 (「_旧」「過去」など) と文字のない資料は後ろに回す
 */
export function searchMaterials(
  db: MaterialsSqlite,
  query: string,
  opts: { visibilities: KnowledgeVisibility[]; limit?: number; category?: string; folder?: string; storeId?: StoreId; docId?: string },
): MaterialHit[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const long = terms.filter((t) => [...t].length >= 3);
  const short = terms.filter((t) => [...t].length < 3);
  // 候補: 全文索引は関連の強い順 (bm25。言葉が多く当たるものが上) に、部分一致は見出しに当たるものを先に、それぞれ上限まで
  const filters: string[] = ["coalesce(d.o_action, d.action) != 'exclude'"];
  const fargs: unknown[] = [];
  filters.push(`(case when d.o_visibility is not null then d.o_visibility else c.visibility end) in (${opts.visibilities.map(() => "?").join(",") || "''"})`);
  fargs.push(...opts.visibilities);
  if (opts.category) {
    filters.push("coalesce(d.o_category, c.category, d.category) = ?");
    fargs.push(opts.category);
  }
  if (opts.folder) {
    filters.push("d.folder = ?");
    fargs.push(opts.folder);
  }
  if (opts.storeId) {
    filters.push("(d.store_id = ? or d.store_id is null)");
    fargs.push(opts.storeId);
  }
  if (opts.docId) {
    filters.push("d.id = ?");
    fargs.push(opts.docId);
  }
  const where = filters.join(" and ");
  const seenRow = new Set<number>();
  const rows: Record<string, unknown>[] = [];
  const take = (list: Record<string, unknown>[]) => {
    for (const r of list) {
      const id = Number(r.rid);
      if (seenRow.has(id)) continue;
      seenRow.add(id);
      rows.push(r);
    }
  };
  if (long.length) {
    const match = [...new Set(long.flatMap(termVariants))].filter((t) => [...t].length >= 3).map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    take(db.prepare(`select c.rowid rid, c.* from chunks_fts f join chunks c on c.rowid = f.rowid join docs d on d.id = c.doc_id where chunks_fts match ? and ${where} order by bm25(chunks_fts, 4.0, 1.0) limit 300`).all(match, ...fargs));
  }
  for (const t of short) {
    const likes = termVariants(t).map((v) => `%${escapeLike(v)}%`);
    const head = likes.map(() => "c.head like ? escape '\\'").join(" or ");
    const body = likes.map(() => "c.body like ? escape '\\'").join(" or ");
    take(db.prepare(`select c.rowid rid, c.* from chunks c join docs d on d.id = c.doc_id where (${head} or ${body}) and ${where} order by (${head}) desc limit 200`).all(...likes, ...likes, ...fargs, ...likes));
  }
  // 置き場所 (フォルダー・ファイルの名前) に当たる資料は、最初の節を候補に入れる (中身に言葉がなくても見つかるように)
  {
    const groups = terms.map((t) => termVariants(t).map((v) => `%${escapeLike(v)}%`));
    const hit = groups.map((g) => `(${g.map(() => "(d.folder || '/' || d.path) like ? escape '\\'").join(" or ")})`);
    const args = groups.flat();
    take(db.prepare(`select c.rowid rid, c.* from docs d join chunks c on c.doc_id = d.id and c.seq = 0 where (${hit.join(" or ")}) and ${where} order by (${hit.join(" + ")}) desc, d.record_date desc, d.mtime desc limit 100`).all(...args, ...fargs, ...args));
  }
  const docCache = new Map<string, MaterialDoc | undefined>();
  const placeCache = new Map<string, { text: string; old: boolean }>();
  const wantsOld = terms.some((t) => /旧|過去|以前|古い/.test(t));
  const hits: MaterialHit[] = [];
  for (const r of rows) {
    const chunk = rowToChunk(r);
    if (!docCache.has(chunk.docId)) docCache.set(chunk.docId, getDoc(db, chunk.docId));
    const doc = docCache.get(chunk.docId);
    if (!doc) continue;
    if (!placeCache.has(doc.id)) placeCache.set(doc.id, { text: placeText(doc), old: isOldPath(`${doc.folder}/${doc.path}`) });
    const place = placeCache.get(doc.id)!;
    const headL = fold(chunk.head);
    const bodyL = fold(chunk.body);
    const onlyPlace = chunk.section === PLACE_SECTION;
    let score = 0;
    let placed = 0;
    const matched: string[] = [];
    const inText: string[] = [];
    for (const t of terms) {
      const inHead = headL.includes(t);
      let n = 0;
      for (let i = bodyL.indexOf(t); i >= 0 && n < 6; i = bodyL.indexOf(t, i + t.length)) n++;
      const inPlace = place.text.includes(t);
      if (!inHead && !n && !inPlace) continue;
      matched.push(t);
      if (inHead || n) inText.push(t);
      const w = Math.min(4, [...t].length);
      if (inPlace) placed += w;
      score += w * ((inHead ? 3 : 0) + (inPlace ? 0.5 : 0) + Math.log2(1 + n));
    }
    if (!matched.length) continue;
    // 探した言葉がすべてフォルダー・ファイルの名前にある資料 (「名刺」「求人 原稿」) は、その資料を探しているとみなして上げる
    if (terms.every((t) => place.text.includes(t))) score += placed * 2;
    // 言葉が多く当たるほど上 (1 つしか当たらないものは下げる)
    score *= matched.length / terms.length + 0.25;
    if (chunk.knowledge) score *= 1.2;
    if (place.old && !wantsOld) score *= 0.6;
    // 今の決まりと違うことのある資料 (【注意】。システムの納品物など) は、その資料の名前を言われたときのほかは後ろに
    if (!placed && isCautionNote(doc.override?.note ?? doc.note)) score *= 0.6;
    if (onlyPlace) score *= 0.8;
    hits.push({ chunk, doc, score, matched, inText, snippet: snippetAround(chunk.body, matched) });
  }
  hits.sort((a, b) => b.score - a.score || (b.doc.recordDate ?? "").localeCompare(a.doc.recordDate ?? ""));
  // 同じ資料の節ばかりにならないように、1 つの資料から最大 3 節
  const per = new Map<string, number>();
  const out: MaterialHit[] = [];
  for (const h of hits) {
    const n = per.get(h.doc.id) ?? 0;
    if (n >= 3) continue;
    per.set(h.doc.id, n + 1);
    out.push(h);
    if (out.length >= (opts.limit ?? 8)) break;
  }
  return out;
}

/**
 * 資料のファイルを名前・置き場所・説明で探す (写真・動画・スキャンも)。言葉はすべて当たるもの。取り込まない資料 (個人の情報) は出さない
 */
export function findDocs(db: MaterialsSqlite, query: string, opts: { visibilities: KnowledgeVisibility[]; storeId?: StoreId; limit?: number }): { rows: MaterialDoc[]; total: number } {
  const terms = searchTerms(query);
  if (!terms.length) return { rows: [], total: 0 };
  const where = ["coalesce(o_action, action) != 'exclude'", `coalesce(o_visibility, visibility) in (${opts.visibilities.map(() => "?").join(",") || "''"})`];
  const args: unknown[] = [...opts.visibilities];
  if (opts.storeId) {
    where.push("(store_id = ? or store_id is null)");
    args.push(opts.storeId);
  }
  for (const t of terms) {
    const likes = termVariants(t).map((v) => `%${escapeLike(v)}%`);
    where.push(`(${likes.map(() => "(coalesce(folder, '') || '/' || path || ' ' || coalesce(category, '')) like ? escape '\\'").join(" or ")})`);
    args.push(...likes);
  }
  const w = where.join(" and ");
  const total = Number(db.prepare(`select count(*) n from docs where ${w}`).get(...args)?.n ?? 0);
  const rows = db
    .prepare(`select * from docs where ${w} order by (duplicate_of is not null), (kind in ('image', 'media')), folder, path limit ${Math.max(1, Math.min(100, opts.limit ?? 30))}`)
    .all(...args)
    .map(rowToDoc);
  return { rows, total };
}

/** 見られる人の範囲 (permissions.ts の canViewKnowledge と同じ) */
export function visibilitiesFor(role: string): KnowledgeVisibility[] {
  switch (role) {
    case "admin":
      return ["all", "manager", "hq", "admin"];
    case "hq_staff":
      return ["all", "manager", "hq"];
    case "store_manager":
      return ["all", "manager"];
    default:
      return ["all"];
  }
}
