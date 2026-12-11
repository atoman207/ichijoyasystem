import type { Database, KnowledgeEntry, KnowledgeVersion, KnowledgeVersionReason } from "@/lib/db/types";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";

/**
 * 社内資料の版の履歴 (2026-12-11。表 knowledge_versions)
 * ------------------------------------------------------------
 * 社内資料の内容 (タイトル・本文・分類・タグ・見られる人・日付・議事録の項目・マニュアルの位置) を変えるたびに、
 * 変える前の内容を 1 版として残す。どこで変えても (画面の編集・資料庫からの登録・スプレッドシートの同期・議事録・元に戻す・削除) 同じ関数を通す。
 * import は型と knowledge.ts だけ (画面・サーバー・テストで共通)。表が本番のデータベースにない間は呼ぶ側が enabled = false を渡す (knowledge-versions-ready.ts)
 */

/** 1 つの社内資料に残す版の数 (古いものから消す) */
export const KNOWLEDGE_VERSION_MAX = 50;

export const VERSION_REASON_LABEL: Record<KnowledgeVersionReason, string> = {
  edit: "画面で編集",
  promote: "資料の読み直し",
  sheet: "スプレッドシートの同期",
  minutes: "議事録の編集",
  restore: "以前の版に戻す",
  delete: "削除",
};

/** 版に残す内容 */
export type KnowledgeContent = Pick<KnowledgeEntry, "title" | "body" | "category" | "tags" | "visibility" | "recordDate" | "meeting" | "outline">;

/** 変える前の内容 (保存した人・日時つき) */
export interface KnowledgeSnapshot extends KnowledgeContent {
  id: string;
  savedBy: string;
  savedAt: string;
}

export interface VersionCtx {
  userId: string;
  now: string;
  newId: () => string;
  reason: KnowledgeVersionReason;
  /** false = 版を残さない (表がまだない間) */
  enabled?: boolean;
}

export function contentOf(e: KnowledgeContent): KnowledgeContent {
  return {
    title: e.title,
    body: e.body,
    category: e.category,
    tags: [...(e.tags ?? [])],
    visibility: e.visibility,
    recordDate: e.recordDate,
    meeting: e.meeting ? JSON.parse(JSON.stringify(e.meeting)) : undefined,
    outline: e.outline ? { ...e.outline } : undefined,
  };
}

/** 比べるための形 (空の値・キーの順をそろえる。outline は比べない) */
function norm(c: KnowledgeContent): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined || x === null || x === "") continue;
        out[k] = sortKeys(x);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(
    sortKeys({
      title: c.title ?? "",
      body: c.body ?? "",
      category: c.category ?? "",
      tags: c.tags ?? [],
      visibility: c.visibility ?? "all",
      recordDate: c.recordDate ?? "",
      meeting: c.meeting,
      // outline (マニュアルの中の場所) は資料から決まる印なので、変わっても版を残さない
    }),
  );
}

export function sameContent(a: KnowledgeContent, b: KnowledgeContent): boolean {
  return norm(a) === norm(b);
}

/** 変える前に呼ぶ: 今の内容と保存した人・日時 */
export function snapshotOf(e: KnowledgeEntry): KnowledgeSnapshot {
  return { id: e.id, ...contentOf(e), savedBy: e.updatedBy ?? e.createdBy, savedAt: e.updatedAt ?? e.createdAt };
}

/** その資料の版 (新しい順) */
export function versionsOf(db: Pick<Database, "knowledgeVersions">, knowledgeId: string): KnowledgeVersion[] {
  return (db.knowledgeVersions ?? []).filter((v) => v.knowledgeId === knowledgeId).sort((a, b) => b.version - a.version);
}

/**
 * 変える前の内容を 1 版として残す (内容が変わっていなければ何もしない)。after を渡さなければ必ず残す (削除のとき)。
 * 残した版を返す。古い版は KNOWLEDGE_VERSION_MAX まで
 */
export function recordVersion(db: Pick<Database, "knowledgeVersions">, before: KnowledgeSnapshot, after: KnowledgeContent | null, ctx: VersionCtx): KnowledgeVersion | null {
  if (ctx.enabled === false || !Array.isArray(db.knowledgeVersions)) return null;
  if (after && sameContent(before, after)) return null;
  const mine = db.knowledgeVersions.filter((v) => v.knowledgeId === before.id);
  const version = mine.reduce((m, v) => Math.max(m, v.version), 0) + 1;
  const content = contentOf(before);
  const row: KnowledgeVersion = {
    id: ctx.newId(),
    knowledgeId: before.id,
    version,
    title: content.title,
    body: content.body,
    category: content.category,
    tags: content.tags,
    ...(content.visibility ? { visibility: content.visibility } : {}),
    ...(content.recordDate ? { recordDate: content.recordDate } : {}),
    ...(content.meeting ? { meeting: content.meeting } : {}),
    ...(content.outline ? { outline: content.outline } : {}),
    savedBy: before.savedBy,
    savedAt: before.savedAt,
    replacedBy: ctx.userId,
    replacedAt: ctx.now,
    reason: ctx.reason,
  };
  db.knowledgeVersions.push(row);
  if (mine.length + 1 > KNOWLEDGE_VERSION_MAX) {
    const drop = new Set(
      [...mine, row]
        .sort((a, b) => a.version - b.version)
        .slice(0, mine.length + 1 - KNOWLEDGE_VERSION_MAX)
        .map((v) => v.id),
    );
    db.knowledgeVersions = db.knowledgeVersions.filter((v) => !drop.has(v.id));
  }
  return row;
}

/**
 * 社内資料を変える (内容が変われば前の内容を版に残し、更新した人・日時を書く)。変わったら true
 * patch に含めた項目だけを変える (undefined を入れた項目は消す)
 */
export function changeKnowledge(db: Pick<Database, "knowledgeVersions">, entry: KnowledgeEntry, patch: Partial<KnowledgeEntry>, ctx: VersionCtx): boolean {
  const before = snapshotOf(entry);
  const prev = JSON.stringify(entry);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete (entry as unknown as Record<string, unknown>)[k];
    else (entry as unknown as Record<string, unknown>)[k] = v;
  }
  if (JSON.stringify(entry) === prev) return false;
  if (!("updatedAt" in patch)) entry.updatedAt = ctx.now;
  if (!("updatedBy" in patch)) entry.updatedBy = ctx.userId;
  recordVersion(db, before, entry, ctx);
  return true;
}

/** 版の内容を今の資料に戻す (戻す前の内容も版に残る) */
export function restoreVersion(db: Pick<Database, "knowledgeVersions">, entry: KnowledgeEntry, v: KnowledgeVersion, ctx: Omit<VersionCtx, "reason">): boolean {
  const patch: Partial<KnowledgeEntry> = {
    title: v.title,
    body: v.body,
    category: v.category,
    tags: [...v.tags],
    visibility: v.visibility,
    recordDate: v.recordDate,
    meeting: v.meeting,
    outline: v.outline,
  };
  return changeKnowledge(db, entry, patch, { ...ctx, reason: "restore" });
}

/** 版と次の版 (なければ今の内容) の組: 画面の「この版で変わったところ」に使う */
export function versionPair(versions: KnowledgeVersion[], current: KnowledgeContent, version: number): { from: KnowledgeVersion; to: KnowledgeContent; toLabel: string } | null {
  const from = versions.find((v) => v.version === version);
  if (!from) return null;
  const next = versions.filter((v) => v.version > version).sort((a, b) => a.version - b.version)[0];
  return next ? { from, to: next, toLabel: `版 ${next.version}` } : { from, to: current, toLabel: "今の内容" };
}

/** 項目ごとの違い (本文以外。画面の表) */
export function fieldChanges(a: KnowledgeContent, b: KnowledgeContent): { label: string; from: string; to: string }[] {
  const out: { label: string; from: string; to: string }[] = [];
  const push = (label: string, x: string, y: string) => {
    if (x !== y) out.push({ label, from: x || "(なし)", to: y || "(なし)" });
  };
  push("タイトル", a.title ?? "", b.title ?? "");
  push("分類", a.category ?? "", b.category ?? "");
  push("タグ", (a.tags ?? []).join("、"), (b.tags ?? []).join("、"));
  push("見られる人", KNOWLEDGE_VISIBILITY_LABEL[a.visibility ?? "all"], KNOWLEDGE_VISIBILITY_LABEL[b.visibility ?? "all"]);
  push("日付", a.recordDate ?? "", b.recordDate ?? "");
  return out;
}
