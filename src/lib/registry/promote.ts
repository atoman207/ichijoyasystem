import type { AppSetting, Database, KnowledgeEntry, KnowledgeMeeting, KnowledgeOutline, KnowledgeVisibility } from "@/lib/db/types";
import { recordVersion, snapshotOf, type VersionCtx } from "@/lib/knowledge-versions";
import { groupMinutesChunks, MINUTES_CATEGORY, minutesParts } from "@/lib/minutes";
import { isOldPath, maxVisibility, piiSignals, piiVisibility } from "./classify";
import { allDocs, effAction, effCategory, getChunks, getDoc, PLACE_SECTION, type MaterialChunk, type MaterialDoc, type MaterialsSqlite } from "./materials-db";

/**
 * データ台帳: 資料の節を社内資料 (knowledge) に登録する
 * ------------------------------------------------------------
 * 社内資料は Supabase に入り、AI アシスタントの「使い方・社内資料」(search_guides)・横断検索・SQL (v_knowledge) が最優先で使う。
 * 1 つの節 (シート・会議) = 社内資料 1 件。長い節は 8,000 文字ごとに分ける。
 * 取込元は sourceRef = material:<資料の ID>#<節の番号>[.<分けた番号>]。同じ資料を読み直すと、同じ sourceRef の資料を更新し、なくなった節は消す。
 * 画面の操作 (src/lib/actions/registry.ts) とスクリプト (scripts/registry/promote-knowledge.mjs) が使う
 *
 * 2026-12-11:
 * - 画面で直した社内資料 (editedAt) は、資料を読み直しても上書き・削除しない (取込元の印 sourceRef は残す)
 * - 内容を変える・消すときは前の内容を版に残す (knowledge-versions.ts)
 * - 資料を選んで登録 (settings の id = knowledge_selection): 扱いが「社内資料」でない資料も登録し、節 (シート・タブ) を名前で選び、
 *   分類・見られる人を決められる。minutes = 議事録として会議ごとに登録 (minutes.ts)
 * - マニュアルの部分の位置 (outline = 資料の名前・節・何番目の部分か) を持つ (/knowledge/manual で節ごとにつないで読む)
 */

export const KNOWLEDGE_ENTRY_MAX = 8000;
const MAX_PARTS = 6;
/** 資料を選んで登録したとき (マニュアル・規定など。システムで直接直すので、長い節も最後まで登録する) の部分の数の上限 */
const MAX_PARTS_SELECTED = 60;
export const MATERIAL_REF_PREFIX = "material:";

export interface MaterialKnowledgeDraft {
  sourceRef: string;
  title: string;
  body: string;
  category: string;
  tags: string[];
  visibility: KnowledgeVisibility;
  recordDate?: string;
  outline?: KnowledgeOutline;
  meeting?: KnowledgeMeeting;
}

const STORE_NAME: Record<string, string> = { koshi: "合志店", chuo: "中央店", nishi: "西店", tamana: "玉名店", hq: "本部" };

/* ================================================================== */
/* 資料を選んで登録 (settings の knowledge_selection)                    */
/* ================================================================== */

export const KNOWLEDGE_SELECTION_ID = "knowledge_selection";

/** 1 つの資料の選び方 */
export interface MaterialSelection {
  /** 登録する節・タブの名前 (空白・全角半角の違いは無視。完全に同じ名前 → 名前に含む の順。* は何文字でも)。空 = すべての節 */
  sections?: string[];
  /** 登録しない節・タブの名前 (同じ書き方) */
  exclude?: string[];
  /** 社内資料の分類 (空 = 資料庫の分類) */
  category?: string;
  /** 見られる人。既定は資料庫の見られる人より広げない (狭いほう)。widen = true のときはこの値にする (個人情報らしいものがあれば上げる) */
  visibility?: KnowledgeVisibility;
  widen?: boolean;
  /** 議事録として会議ごとに登録する */
  minutes?: boolean;
  /** 選んだときの資料の名前 (画面・報告用) */
  name?: string;
  by?: string;
  at?: string;
}

export interface KnowledgeSelection {
  docs: Record<string, MaterialSelection>;
  /** 画面で削除した社内資料の取込元 (material:…)。資料を読み直しても登録し直さない */
  removedRefs?: string[];
}

export function knowledgeSelectionOf(db: Pick<Database, "settings">): KnowledgeSelection {
  const v = db.settings.find((s) => s.id === KNOWLEDGE_SELECTION_ID)?.value as Partial<KnowledgeSelection> | undefined;
  const removed = Array.isArray(v?.removedRefs) ? v.removedRefs.filter((x): x is string => typeof x === "string") : [];
  return { docs: v?.docs && typeof v.docs === "object" ? { ...v.docs } : {}, ...(removed.length ? { removedRefs: removed } : {}) };
}

/** 画面で削除した議事録の印 (資料 + 会議名 + 日付) */
const removedMeetingRef = (ref: string, m: NonNullable<KnowledgeEntry["meeting"]>): string => `${ref.split("#")[0]}#会議:${sectionKey(m.name)}|${m.date ?? ""}`;

/** 画面で削除した資料庫の社内資料の取込元を覚える (読み直しで戻さない) */
export function rememberRemovedRef(db: Pick<Database, "settings">, ref: string, userId: string, now: string, meeting?: KnowledgeEntry["meeting"]): void {
  if (!ref.startsWith(MATERIAL_REF_PREFIX)) return;
  // 議事録は番号でなく会議名と日付で覚える (資料に会議が増えると番号がずれるため)
  const sourceRef = meeting ? removedMeetingRef(ref, meeting) : ref;
  const sel = knowledgeSelectionOf(db);
  const list = sel.removedRefs ?? [];
  if (list.includes(sourceRef)) return;
  saveKnowledgeSelection(db, { ...sel, removedRefs: [...list, sourceRef].slice(-2000) }, userId, now);
}

export function saveKnowledgeSelection(db: Pick<Database, "settings">, sel: KnowledgeSelection, userId: string, now: string): void {
  const row = db.settings.find((s) => s.id === KNOWLEDGE_SELECTION_ID);
  if (row) Object.assign(row, { value: sel, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: KNOWLEDGE_SELECTION_ID, value: sel, updatedBy: userId, updatedAt: now } as unknown as AppSetting);
}

/** 名前の比べ方 (全角・半角・空白の違いをなくす) */
export const sectionKey = (s: string): string => s.normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();

function patternMatcher(pattern: string): (section: string) => "exact" | "glob" | "part" | null {
  const p = sectionKey(pattern);
  if (!p) return () => null;
  if (p.includes("*")) {
    const re = new RegExp(`^${p.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return (s) => (re.test(sectionKey(s)) ? "glob" : null);
  }
  return (s) => {
    const k = sectionKey(s);
    return k === p ? "exact" : k.includes(p) ? "part" : null;
  };
}

/** 節の名前 (名前のない節 = 資料の名前) */
const sectionName = (doc: Pick<MaterialDoc, "name">, c: Pick<MaterialChunk, "section">): string => c.section.trim() || doc.name.replace(/\.[^.]+$/, "");

/**
 * 選んだ節の部分。パターンごとに: 完全に同じ名前の節があればそれだけ、なければ名前に含む節すべて (* があれば当てはまる節すべて)。
 * 当たらなかったパターンも返す (報告用)
 */
export function selectChunks(doc: MaterialDoc, chunks: MaterialChunk[], sel: MaterialSelection): { picked: MaterialChunk[]; unmatched: string[] } {
  const text = chunks.filter((c) => c.section !== PLACE_SECTION && c.body.trim());
  const unmatched: string[] = [];
  let picked: MaterialChunk[];
  if (sel.sections?.length) {
    const names = new Set<string>();
    for (const p of sel.sections) {
      const m = patternMatcher(p);
      const hits = text.map((c) => [sectionName(doc, c), m(sectionName(doc, c))] as const).filter(([, r]) => r);
      const exact = hits.filter(([, r]) => r === "exact" || r === "glob");
      const use = exact.length ? exact : hits;
      if (!use.length) unmatched.push(p);
      for (const [n] of use) names.add(n);
    }
    picked = text.filter((c) => names.has(sectionName(doc, c)));
  } else {
    // すべての節: 資料庫で社内資料にする節があればそれ (個人の管理表などのシートは規則で外してある)、なければ文字のある節すべて
    const flagged = text.filter((c) => c.knowledge);
    picked = flagged.length ? flagged : text;
  }
  if (sel.exclude?.length) {
    const ms = sel.exclude.map(patternMatcher);
    picked = picked.filter((c) => !ms.some((m) => m(sectionName(doc, c))));
  }
  return { picked, unmatched };
}

function selectionVisibility(base: KnowledgeVisibility, sel: MaterialSelection | undefined, body: string): KnowledgeVisibility {
  if (!sel?.visibility) return base;
  if (!sel.widen) return maxVisibility(base, sel.visibility);
  return piiVisibility(piiSignals(body), sel.visibility).visibility;
}

/* ================================================================== */
/* 下書き                                                               */
/* ================================================================== */

/** 資料の社内資料の下書き (登録しない扱いのときは空)。sel = 資料を選んで登録したときの指定 */
export function knowledgeDrafts(doc: MaterialDoc, chunks: MaterialChunk[], sel?: MaterialSelection): MaterialKnowledgeDraft[] {
  if (doc.duplicateOf) return [];
  const action = effAction(doc);
  // 個人の情報として取り込まない資料は、選んでも登録しない
  if (action === "exclude") return [];
  let picked: MaterialChunk[];
  if (sel) picked = selectChunks(doc, chunks, sel).picked;
  else {
    if (action !== "knowledge") return [];
    picked = chunks.filter((c) => c.knowledge);
  }
  if (!picked.length) return [];
  if (sel?.minutes) return minutesDrafts(doc, picked, sel);
  // 節ごとにまとめ直す (分けた part をつなぐ)
  const groups: { first: MaterialChunk; text: string; visibility: KnowledgeVisibility }[] = [];
  for (const c of picked) {
    const last = groups[groups.length - 1];
    if (last && c.part > 1 && last.first.section === c.section) {
      last.text += `\n${c.body}`;
      last.visibility = maxVisibility(last.visibility, c.visibility);
    } else groups.push({ first: c, text: c.body, visibility: c.visibility });
  }
  const baseName = doc.name.replace(/\.[^.]+$/, "");
  const single = new Set(picked.map((c) => c.section)).size === 1 && !picked[0].section;
  const out: MaterialKnowledgeDraft[] = [];
  for (const g of groups) {
    const section = g.first.section.trim();
    const titleBase = single || !section ? baseName : `${baseName}「${section}」`;
    const source = `出典: クライアント資料「${doc.folder ? `${doc.folder}/` : ""}${doc.path}」${section ? ` の「${section}」` : ""}`;
    const pieces: string[] = [];
    let rest = g.text.trim();
    const maxParts = sel ? MAX_PARTS_SELECTED : MAX_PARTS;
    while (rest && pieces.length < maxParts) {
      if (rest.length <= KNOWLEDGE_ENTRY_MAX) {
        pieces.push(rest);
        rest = "";
        break;
      }
      let cut = rest.lastIndexOf("\n", KNOWLEDGE_ENTRY_MAX);
      if (cut < KNOWLEDGE_ENTRY_MAX / 2) cut = KNOWLEDGE_ENTRY_MAX;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    // 上限で切った残りは、最後の部分に「続きは資料庫」と書く (以前は残りが最後の部分より短いと何も書かずに落としていた)
    const truncated = Boolean(rest);
    const base = sel ? (doc.override?.visibility ? maxVisibility(doc.override.visibility, g.visibility) : g.visibility) : (doc.override?.visibility ?? g.first.visibility);
    pieces.forEach((body, i) => {
      // 資料を選んで登録したときは短い節 (表紙・図面の見出しなど) も残す (「全タブを取り込む」)。自動の登録は 30 文字未満を省く
      if (body.length < (sel ? 1 : 30)) return;
      const n = pieces.length;
      const full = `${source}${n > 1 ? ` (${i + 1}/${n})` : ""}\n\n${body}${truncated && i === n - 1 ? "\n…(続きはデータ台帳の資料庫にあります)" : ""}`;
      out.push({
        sourceRef: `${MATERIAL_REF_PREFIX}${doc.id}#${g.first.seq}${n > 1 ? `.${i + 1}` : ""}`,
        title: `${titleBase}${n > 1 ? ` (${i + 1}/${n})` : ""}`.slice(0, 200),
        body: full,
        category: sel?.category?.trim() || (doc.override?.category ?? g.first.category ?? effCategory(doc)),
        tags: [...new Set(["クライアント資料", doc.folderLabel || doc.folder, doc.storeId ? STORE_NAME[doc.storeId] : ""].filter(Boolean))],
        visibility: selectionVisibility(base, sel, full),
        recordDate: g.first.recordDate ?? doc.recordDate,
        outline: { book: baseName, section: section || baseName, order: g.first.seq, part: i + 1, parts: n },
      });
    });
  }
  return out;
}

/** 議事録として会議ごとの下書き (minutes.ts の groupMinutesChunks) */
function minutesDrafts(doc: MaterialDoc, picked: MaterialChunk[], sel: MaterialSelection): MaterialKnowledgeDraft[] {
  const { meetings } = groupMinutesChunks(picked);
  const baseTags = ["クライアント資料", doc.folderLabel || doc.folder, doc.storeId ? STORE_NAME[doc.storeId] : ""].filter(Boolean);
  const out: MaterialKnowledgeDraft[] = [];
  for (const m of meetings) {
    const origin = `${doc.id}#${m.firstSeq}`;
    const parts = minutesParts(m, `material:${origin}`, origin);
    const source = `出典: クライアント資料「${doc.folder ? `${doc.folder}/` : ""}${doc.path}」 の「${m.heading}」`;
    const base = doc.override?.visibility ? maxVisibility(doc.override.visibility, m.visibility) : m.visibility;
    parts.forEach((p, i) => {
      const body = `${p.body}\n\n${source}`;
      out.push({
        sourceRef: `${MATERIAL_REF_PREFIX}${origin}${parts.length > 1 ? `.${i + 1}` : ""}`,
        title: p.title,
        body,
        category: sel.category?.trim() || MINUTES_CATEGORY,
        tags: [...new Set([...p.tags, ...baseTags])],
        // 見られる人を選んで広げたとき (widen) は、選んだとおり (お客様の決定 2026-12-14「■8」: 議事録の閲覧は全社員。ID・パスワードは資料庫に入れる前に伏せてある)
        visibility: sel.widen && sel.visibility ? sel.visibility : selectionVisibility(base, sel, body),
        recordDate: p.recordDate,
        meeting: p.meeting,
      });
    });
  }
  return out;
}

/* ================================================================== */
/* 社内資料にそろえる                                                     */
/* ================================================================== */

export interface PromoteCtx {
  userId: string;
  now: string;
  newId: () => string;
  /** 新しく登録する資料の 担当者・次に確かめる日・間隔 (knowledge-review.ts の initialReview)。登録済みの資料の値は変えない */
  review?: (d: MaterialKnowledgeDraft) => Pick<KnowledgeEntry, "ownerId" | "reviewDue" | "reviewIntervalDays">;
  /** 版を残す (表がまだない間は false)。既定 true */
  versions?: boolean;
  /** 版の ID (既定は newId) */
  versionId?: () => string;
  /** 登録しない取込元 (画面で削除したもの) */
  skipRefs?: ReadonlySet<string>;
}

export interface PromoteResult {
  added: number;
  updated: number;
  removed: number;
  /** 画面で直したため資料の内容で上書き・削除しなかった件数 */
  kept: number;
  ids: string[];
  /** ほかの資料・画面で登録済みのため足さなかった会議の数 */
  skipped?: number;
}

type Content = Pick<KnowledgeEntry, "title" | "body" | "category" | "tags" | "visibility" | "recordDate" | "outline" | "meeting">;

function contentChanged(cur: KnowledgeEntry, next: Content): boolean {
  return (
    cur.title !== next.title ||
    cur.body !== next.body ||
    cur.category !== next.category ||
    cur.tags.join(",") !== next.tags.join(",") ||
    (cur.visibility ?? "all") !== next.visibility ||
    (cur.recordDate ?? "") !== (next.recordDate ?? "") ||
    JSON.stringify(cur.outline ?? null) !== JSON.stringify(next.outline ?? null) ||
    JSON.stringify(cur.meeting ?? null) !== JSON.stringify(next.meeting ?? null)
  );
}

const sameMeetingKey = (m: NonNullable<KnowledgeEntry["meeting"]>): string => `${sectionKey(m.name)}|${m.date ?? ""}`;

/** 会議の部分の印 (会議名 + 日付 + 部分) */
const meetingPartKey = (m: KnowledgeEntry["meeting"]): string | undefined => (m?.name ? `${sectionKey(m.name)}|${m.date ?? ""}|${m.part ?? 1}` : undefined);

/**
 * 議事録の社内資料を、会議名と日付で今の下書きの取込元 (sourceRef) に付け替える。
 * 取込元の番号は資料の節の順なので、読み直しで会議が増えると番号がずれ、別の会議の社内資料を上書きしていた (画面で直した議事録・リンクも別の会議に当たる)
 */
function rekeyMeetings(existing: Map<string, KnowledgeEntry>, drafts: MaterialKnowledgeDraft[]): void {
  const want = new Map<string, MaterialKnowledgeDraft>();
  const dup = new Set<string>();
  for (const d of drafts) {
    const k = meetingPartKey(d.meeting);
    if (!k) continue;
    if (want.has(k)) dup.add(k);
    else want.set(k, d);
  }
  for (const k of dup) want.delete(k);
  if (!want.size) return;
  const moved: [string, KnowledgeEntry][] = [];
  const used = new Set<string>();
  for (const [ref, e] of [...existing]) {
    const k = meetingPartKey(e.meeting);
    const draft = k ? want.get(k) : undefined;
    const to = draft?.sourceRef;
    if (!to || used.has(to)) continue;
    used.add(to);
    // 会議の部分をつなぐ印 (key) も番号から作るので、そろえる
    if (e.meeting && draft.meeting && e.meeting.key !== draft.meeting.key) e.meeting = { ...e.meeting, key: draft.meeting.key, ...(draft.meeting.origin ? { origin: draft.meeting.origin } : {}) };
    if (to === ref) continue;
    existing.delete(ref);
    moved.push([to, e]);
  }
  // 付け替え先の番号に残っている別の会議は、なくなった会議として扱えるように番号を空ける
  for (const [to, e] of moved) {
    const other = existing.get(to);
    if (other) {
      existing.delete(to);
      existing.set(`${to}~${other.id}`, other);
    }
    e.sourceRef = to;
    existing.set(to, e);
  }
}

/**
 * 1 つの資料の社内資料を、下書きのとおりにそろえる (同じ sourceRef は更新・増えたものは追加・なくなったものは削除)。
 * 画面で直した社内資料 (editedAt) は上書き・削除しない。止めた (active = false) ものは止めたまま。変える前の内容は版に残す
 */
export function applyKnowledgeDrafts(
  db: Pick<Database, "knowledge"> & Partial<Pick<Database, "knowledgeVersions">>,
  docId: string,
  drafts: MaterialKnowledgeDraft[],
  ctx: PromoteCtx,
): PromoteResult {
  const prefix = `${MATERIAL_REF_PREFIX}${docId}#`;
  const existing = new Map(db.knowledge.filter((k) => k.sourceRef?.startsWith(prefix)).map((k) => [k.sourceRef!, k]));
  const vctx = (reason: VersionCtx["reason"]): VersionCtx => ({ userId: ctx.userId, now: ctx.now, newId: ctx.versionId ?? ctx.newId, reason, enabled: ctx.versions !== false });
  const vdb = db as Pick<Database, "knowledgeVersions">;
  const seen = new Set<string>();
  let added = 0;
  let updated = 0;
  let kept = 0;
  const ids: string[] = [];
  rekeyMeetings(existing, drafts);
  const elsewhere = new Set(db.knowledge.filter((k) => k.meeting?.date && !k.sourceRef?.startsWith(prefix)).map((k) => sameMeetingKey(k.meeting!)));
  let skipped = 0;
  const editedMeetings = new Set([...existing.entries()].filter(([, e]) => e.editedAt && e.meeting).map(([, e]) => removedMeetingRef(e.sourceRef!, e.meeting!)));
  for (const d of drafts) {
    if (seen.has(d.sourceRef)) continue;
    seen.add(d.sourceRef);
    const cur = existing.get(d.sourceRef);
    // 別の資料・画面で登録済みの同じ会議 (会議名 + 日付) は二重に登録しない (新しい版の議事録のファイルを追加したとき)
    if (!cur && d.meeting && elsewhere.has(sameMeetingKey(d.meeting))) {
      if (d.meeting.part === 1) skipped++;
      continue;
    }
    // 画面で直した議事録は、減らした部分を足し直さない
    if (!cur && d.meeting && editedMeetings.has(removedMeetingRef(d.sourceRef, d.meeting))) continue;
    if (!cur && ctx.skipRefs?.has(d.meeting ? removedMeetingRef(d.sourceRef, d.meeting) : d.sourceRef)) continue;
    const next: Content = { title: d.title, body: d.body, category: d.category, tags: d.tags, visibility: d.visibility, recordDate: d.recordDate, outline: d.outline, meeting: d.meeting };
    if (cur) {
      ids.push(cur.id);
      if (!contentChanged(cur, next)) continue;
      if (cur.editedAt) {
        kept++;
        continue;
      }
      const before = snapshotOf(cur);
      for (const [k, v] of Object.entries(next)) {
        if (v === undefined) delete (cur as unknown as Record<string, unknown>)[k];
        else (cur as unknown as Record<string, unknown>)[k] = v;
      }
      cur.updatedBy = ctx.userId;
      cur.updatedAt = ctx.now;
      recordVersion(vdb, before, cur, vctx("promote"));
      updated++;
    } else {
      const id = ctx.newId();
      ids.push(id);
      const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as Content;
      db.knowledge.push({ id, ...clean, source: "file", sourceRef: d.sourceRef, active: true, createdBy: ctx.userId, createdAt: ctx.now, updatedAt: ctx.now, ...(ctx.review?.(d) ?? {}) });
      added++;
    }
  }
  const stale = [...existing.entries()].filter(([ref]) => !seen.has(ref)).map(([, k]) => k);
  const drop = new Set<string>();
  for (const k of stale) {
    if (k.editedAt) {
      kept++;
      ids.push(k.id);
      continue;
    }
    recordVersion(vdb, snapshotOf(k), null, vctx("delete"));
    drop.add(k.id);
  }
  if (drop.size) db.knowledge = db.knowledge.filter((k) => !drop.has(k.id));
  return { added, updated, removed: drop.size, kept, ids, ...(skipped ? { skipped } : {}) };
}

/** 社内資料がどの資料から来たか (material:<ID>#… → ID) */
export function materialIdOf(k: Pick<KnowledgeEntry, "sourceRef">): string | undefined {
  if (!k.sourceRef?.startsWith(MATERIAL_REF_PREFIX)) return undefined;
  return k.sourceRef.slice(MATERIAL_REF_PREFIX.length).split("#")[0] || undefined;
}

/**
 * 資料庫の全部 (または指定の資料) について、社内資料をそろえる。
 * 社内資料に登録しない扱いになった資料・資料庫からなくなった資料の社内資料は消す (画面で直したものは残す)。
 * selections = 資料を選んで登録した指定 (knowledgeSelectionOf)。指定のある資料は扱いが「社内資料」でなくても登録する。
 * 資料庫の knowledge_ids は呼び出し側が保存のあとに setKnowledgeIds で書く (保存に失敗したときに食い違わないように)
 */
export function promoteFromMaterials(
  db: Pick<Database, "knowledge"> & Partial<Pick<Database, "knowledgeVersions">>,
  mdb: MaterialsSqlite,
  ctx: PromoteCtx,
  opts: { docIds?: string[]; selections?: KnowledgeSelection } = {},
): PromoteResult & { perDoc: Map<string, string[]>; docs: number } {
  const total: PromoteResult = { added: 0, updated: 0, removed: 0, kept: 0, ids: [] };
  const perDoc = new Map<string, string[]>();
  const want = opts.docIds ? new Set(opts.docIds) : undefined;
  const sels = opts.selections?.docs ?? {};
  const ids = new Set<string>(
    mdb
      .prepare("select id from docs where duplicate_of is null and (coalesce(o_action, action) = 'knowledge' or coalesce(knowledge_ids, '[]') != '[]')")
      .all()
      .map((r) => String(r.id)),
  );
  for (const id of Object.keys(sels)) ids.add(id);
  // 社内資料にあるのに資料庫で対象でない (扱いを変えた・なくなった) もの
  for (const k of db.knowledge) {
    const id = materialIdOf(k);
    if (id) ids.add(id);
  }
  const skip = opts.selections?.removedRefs?.length ? new Set(opts.selections.removedRefs) : undefined;
  const c2: PromoteCtx = skip ? { ...ctx, skipRefs: skip } : ctx;
  let docs = 0;
  for (const id of ids) {
    if (want && !want.has(id)) continue;
    const doc = getDoc(mdb, id);
    const drafts = doc ? knowledgeDrafts(doc, getChunks(mdb, id), sels[id]) : [];
    const r = applyKnowledgeDrafts(db, id, drafts, c2);
    total.added += r.added;
    total.updated += r.updated;
    total.removed += r.removed;
    total.kept += r.kept;
    total.ids.push(...r.ids);
    if (doc) perDoc.set(id, r.ids);
    docs++;
  }
  return { ...total, perDoc, docs };
}

/* ================================================================== */
/* 資料を選ぶ (名前で探す)・登録の前の確認                                 */
/* ================================================================== */

/**
 * 資料を ID か名前で探す (名前は拡張子・空白・全角半角の違いを無視。フォルダーからの場所の終わりでも可。同じ名前がなければ名前の始まり)。
 * 同じ名前がいくつもあるときは、中身の重複・以前の版 (_旧 など) の場所の資料を除いて 1 つに決まるときだけ
 */
export function resolveMaterialDoc(mdb: MaterialsSqlite, key: string): { doc?: MaterialDoc; candidates: MaterialDoc[] } {
  const byId = getDoc(mdb, key.trim());
  if (byId) return { doc: byId, candidates: [byId] };
  const k = sectionKey(key.replace(/\.(xlsx|xlsm|xls|csv|docx|doc|pdf|pptx|txt)$/i, ""));
  if (!k) return { candidates: [] };
  const all = allDocs(mdb);
  const nameKey = (d: MaterialDoc) => sectionKey(d.name.replace(/\.[^.]+$/, ""));
  const pathKey = (d: MaterialDoc) => sectionKey(`${d.folder}/${d.path}`.replace(/\.[^.]+$/, ""));
  let hits = all.filter((d) => nameKey(d) === k || (k.includes("/") && pathKey(d).endsWith(k)));
  // 同じ名前がなければ、名前がその言葉で始まる資料 (「書類保管期限」→「書類保管期限Ｒ3.2.26」)
  if (!hits.length) hits = all.filter((d) => nameKey(d).startsWith(k));
  if (hits.length > 1) {
    const live = hits.filter((d) => !d.duplicateOf);
    if (live.length) hits = live;
  }
  if (hits.length > 1) {
    const current = hits.filter((d) => !isOldPath(`${d.folder}/${d.path}`));
    if (current.length) hits = current;
  }
  return hits.length === 1 ? { doc: hits[0], candidates: hits } : { candidates: hits };
}

export interface PromotePreview {
  docId: string;
  name: string;
  path: string;
  /** 資料庫の扱い (選んだときは「社内資料」でなくても登録する) */
  action: string;
  drafts: MaterialKnowledgeDraft[];
  /** 登録する節 (名前・部分の数・文字数・見られる人) */
  sections: { name: string; parts: number; chars: number; visibility: KnowledgeVisibility }[];
  /** 当たらなかった節の名前の指定 */
  unmatched: string[];
  counts: { added: number; updated: number; removed: number; kept: number; skipped?: number };
  /** 議事録として取り込むとき: 会議の数と、取り込まない節 */
  minutes?: { meetings: number; skipped: { seq: number; section: string; reason: string }[] };
}

/** 登録の前の確認 (何も書かない。社内資料の写しで追加・更新・削除の数を数える) */
export function previewPromote(db: Pick<Database, "knowledge" | "settings">, mdb: MaterialsSqlite, docId: string, sel?: MaterialSelection): PromotePreview | null {
  const doc = getDoc(mdb, docId);
  if (!doc) return null;
  const chunks = getChunks(mdb, docId);
  const drafts = knowledgeDrafts(doc, chunks, sel);
  const picked = sel ? selectChunks(doc, chunks, sel) : { picked: effAction(doc) === "knowledge" ? chunks.filter((c) => c.knowledge) : [], unmatched: [] };
  const sections: PromotePreview["sections"] = [];
  for (const c of picked.picked) {
    const name = sectionName(doc, c);
    const last = sections[sections.length - 1];
    if (last && last.name === name && c.part > 1) {
      last.parts++;
      last.chars += c.body.length;
      last.visibility = maxVisibility(last.visibility, c.visibility);
    } else sections.push({ name, parts: 1, chars: c.body.length, visibility: c.visibility });
  }
  const prefix = `${MATERIAL_REF_PREFIX}${docId}#`;
  const copy = { knowledge: db.knowledge.filter((k) => k.sourceRef?.startsWith(prefix) || k.meeting).map((k) => ({ ...k, tags: [...k.tags] })), knowledgeVersions: [] };
  let n = 0;
  const removed = knowledgeSelectionOf(db).removedRefs;
  const r = applyKnowledgeDrafts(copy, docId, drafts, { userId: "preview", now: new Date().toISOString(), newId: () => `preview_${++n}`, versions: false, ...(removed?.length ? { skipRefs: new Set(removed) } : {}) });
  const minutes = sel?.minutes ? groupMinutesChunks(picked.picked) : undefined;
  return {
    docId,
    name: doc.name,
    path: `${doc.folder ? `${doc.folder}/` : ""}${doc.path}`,
    action: effAction(doc),
    drafts,
    sections,
    unmatched: picked.unmatched,
    counts: { added: r.added, updated: r.updated, removed: r.removed, kept: r.kept, ...(r.skipped ? { skipped: r.skipped } : {}) },
    ...(minutes ? { minutes: { meetings: minutes.meetings.length, skipped: minutes.skipped } } : {}),
  };
}
