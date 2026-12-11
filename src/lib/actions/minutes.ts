"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { BACKEND, addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import { canCreateMinutes, canEditMinutes, canImportMinutes, canViewKnowledge } from "@/lib/auth/permissions";
import type { AuditChange, KnowledgeEntry, KnowledgeVisibility, MeetingKind, User } from "@/lib/db/types";
import { initialReview, reviewSettings } from "@/lib/knowledge-review";
import { changeKnowledge, recordVersion, snapshotOf } from "@/lib/knowledge-versions";
import { knowledgeVersionsReady } from "@/lib/knowledge-versions-ready";
import { MEETING_KINDS, MEETING_KIND_LABEL, MINUTES_CATEGORY, cleanTasks, meetingKindOf, meetingsOf, minutesParts, parseDateText, taskLine, type Meeting, type MeetingFields } from "@/lib/minutes";
import { MATERIAL_REF_PREFIX, rememberRemovedRef, type KnowledgeSelection } from "@/lib/registry/promote";
import { getDoc, openMaterials } from "@/lib/registry/materials-db";
import { runPromote } from "@/lib/registry/promote-run";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

const BACK = "/minutes";
const VIS = ["all", "manager", "hq", "admin"] as const;
const KIND_TAGS = new Set(Object.values(MEETING_KIND_LABEL));

async function assertTable(back: string) {
  if (BACKEND === "supabase" && missingTables().includes("knowledge") && (await recheckMissingTables()).includes("knowledge")) {
    fail(back, "データベースに社内資料の表がまだありません (管理者がデータベースの更新を実行してください)。");
  }
}

function visibilityOf(formData: FormData, user: User, back: string, fallback: KnowledgeVisibility = "all"): KnowledgeVisibility {
  const raw = str(formData, "visibility");
  const v = VIS.find((x) => x === raw) ?? fallback;
  if (!canViewKnowledge(user, { visibility: v })) fail(back, "自分が見られない範囲は選べません。");
  return v;
}

/** フォームの項目 → 1 回の会議 */
function fieldsOf(formData: FormData, back: string, requireDate: boolean): MeetingFields {
  const name = str(formData, "name").replace(/\s+/g, " ").slice(0, 120);
  if (!name) fail(back, "会議名を入力してください。");
  const rawDate = str(formData, "date");
  const date = parseDateText(rawDate);
  if (rawDate && !date) fail(back, "日付の書き方が分かりません (例: 2026-12-11)。");
  if (requireDate && !date) fail(back, "会議の日付を入力してください。");
  const rawEnd = str(formData, "endDate");
  const endDate = parseDateText(rawEnd);
  if (rawEnd && !endDate) fail(back, "終わりの日の書き方が分かりません (例: 2026-12-12)。");
  if (endDate && date && endDate < date) fail(back, "終わりの日は会議の日付より後にしてください。");
  const rawKind = str(formData, "kind");
  const kind: MeetingKind = (MEETING_KINDS as string[]).includes(rawKind) ? (rawKind as MeetingKind) : meetingKindOf(name);
  const texts = formData.getAll("taskText").map(String);
  const owners = formData.getAll("taskOwner").map(String);
  const dues = formData.getAll("taskDue").map(String);
  const tasks = cleanTasks(texts.map((task, i) => ({ task, owner: owners[i] ?? "", due: dues[i] ?? "" })));
  const text = str(formData, "text").slice(0, 60000);
  return {
    name,
    ...(date ? { date } : {}),
    ...(endDate && endDate !== date ? { endDate } : {}),
    kind,
    place: str(formData, "place").slice(0, 120),
    attendees: str(formData, "attendees").slice(0, 600),
    agenda: str(formData, "agenda").slice(0, 4000),
    decisions: str(formData, "decisions").slice(0, 8000),
    tasks,
    text,
  };
}

/** 変更履歴に残す項目 (会議の項目ごと) */
function meetingChanges(before: Meeting | MeetingFields | null, after: MeetingFields | null, visBefore?: KnowledgeVisibility, visAfter?: KnowledgeVisibility): AuditChange[] {
  const view = (m: Meeting | MeetingFields | null) =>
    m
      ? {
          meetingName: m.name,
          recordDate: m.date ?? "",
          endDate: m.endDate ?? "",
          kind: MEETING_KIND_LABEL[m.kind],
          place: m.place ?? "",
          attendees: m.attendees ?? "",
          agenda: m.agenda ?? "",
          decisions: m.decisions ?? "",
          tasks: cleanTasks(m.tasks).map(taskLine).join("\n"),
          text: m.text ?? "",
        }
      : null;
  const a = view(before);
  const b = view(after);
  const out: AuditChange[] = [];
  for (const k of ["meetingName", "recordDate", "endDate", "kind", "place", "attendees", "agenda", "decisions", "tasks", "text"] as const) {
    const x = a?.[k] ?? "";
    const y = b?.[k] ?? "";
    if (x === y) continue;
    // 本文は長いので文字数だけ
    if (k === "text") out.push({ field: k, before: a ? `${x.length} 文字` : null, after: b ? `${y.length} 文字` : null });
    else out.push({ field: k, before: a ? x || null : null, after: b ? y || null : null });
  }
  if (visBefore !== visAfter) out.push({ field: "visibility", before: visBefore ?? null, after: visAfter ?? null });
  return out;
}

const SOURCE_TAIL = /\n\n出典: [^\n]*$/;

function meetingOf(entries: KnowledgeEntry[], id: string): Meeting | undefined {
  const first = entries.find((k) => k.id === id);
  const key = first?.meeting?.key;
  if (!key) return undefined;
  return meetingsOf(entries.filter((k) => k.meeting?.key === key))[0];
}

export async function createMinutes(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}/new`;
  if (!canCreateMinutes(user)) fail(BACK, "議事録の作成は店長・本部スタッフ・管理者が行います。");
  await assertTable(back);
  const f = fieldsOf(formData, back, true);
  const visibility = visibilityOf(formData, user, back);
  const key = newId("mt");
  const parts = minutesParts(f, key);
  const ids = parts.map(() => newId("kn"));
  const s = reviewSettings(getDb());
  await mutate((db) => {
    const now = nowIso();
    const review = initialReview(s, MINUTES_CATEGORY, { ownerId: user.id });
    parts.forEach((p, i) => {
      db.knowledge.push({
        id: ids[i],
        title: p.title,
        body: p.body,
        category: MINUTES_CATEGORY,
        tags: p.tags,
        source: "manual",
        active: true,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
        visibility,
        ...(p.recordDate ? { recordDate: p.recordDate } : {}),
        meeting: p.meeting,
        ...review,
        reviewedAt: now,
        reviewedBy: user.id,
      });
    });
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "knowledge",
      entityId: ids[0],
      entityLabel: parts[0].title,
      summary: `議事録を登録 (${f.name}${f.date ? ` ${f.date}` : ""}${parts.length > 1 ? `・${parts.length} つに分けて保存` : ""})`,
      changes: meetingChanges(null, f, undefined, visibility),
    });
  });
  revalidatePath(BACK);
  revalidatePath("/knowledge");
  redirect(withMsg(`${BACK}/${ids[0]}`, "議事録を登録しました。AI アシスタントの回答にも使われます。"));
}

export async function updateMinutes(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}/${id}/edit`;
  const db0 = getDb();
  const m0 = meetingOf(db0.knowledge, id);
  if (!m0) fail(BACK, "議事録が見つかりません。");
  if (!canEditMinutes(user, { visibility: m0.visibility, createdBy: m0.createdBy })) fail(`${BACK}/${id}`, "この議事録を直す権限がありません (この議事録を見られる店長・本部スタッフ・管理者と、作成した本人が直せます)。");
  const f = fieldsOf(formData, back, !m0.fromMaterials || Boolean(m0.date));
  const visibility = visibilityOf(formData, user, back, m0.visibility);
  const versions = await knowledgeVersionsReady();
  const s = reviewSettings(db0);
  await mutate((db) => {
    const list = db.knowledge.filter((k) => k.meeting?.key === m0.key).sort((a, b) => (a.meeting!.part ?? 1) - (b.meeting!.part ?? 1));
    if (!list.length) fail(BACK, "議事録が見つかりません。");
    const before = meetingsOf(list)[0];
    const parts = minutesParts(f, m0.key, list[0].meeting?.origin);
    const now = nowIso();
    const ctx = { userId: user.id, now, newId: () => newId("kv"), reason: "minutes" as const, enabled: versions };
    let changed = 0;
    parts.forEach((p, i) => {
      const e = list[i];
      if (e) {
        // 資料庫から取り込んだ議事録は、本文の最後の「出典: …」を残す
        const tail = SOURCE_TAIL.exec(e.body)?.[0] ?? "";
        const tags = [...new Set([...p.tags, ...e.tags.filter((t) => t !== "議事録" && !KIND_TAGS.has(t))])];
        const patch: Partial<KnowledgeEntry> = { title: p.title, body: `${p.body}${tail}`, tags, recordDate: p.recordDate, meeting: p.meeting, visibility };
        if (changeKnowledge(db, e, patch, ctx)) {
          changed++;
          // 資料を読み直しても上書きしない
          if (e.sourceRef?.startsWith(MATERIAL_REF_PREFIX)) e.editedAt = now;
        }
      } else {
        db.knowledge.push({
          id: newId("kn"),
          title: p.title,
          body: p.body,
          category: list[0].category || MINUTES_CATEGORY,
          tags: p.tags,
          source: "manual",
          active: list[0].active,
          createdBy: user.id,
          createdAt: now,
          updatedAt: now,
          visibility,
          ...(p.recordDate ? { recordDate: p.recordDate } : {}),
          meeting: p.meeting,
          ...initialReview(s, MINUTES_CATEGORY, { ownerId: list[0].ownerId || user.id }),
        });
        changed++;
      }
    });
    // 部分が減ったときは余った部分を消す (内容は版に残す)
    for (const e of list.slice(parts.length)) {
      recordVersion(db, snapshotOf(e), null, { ...ctx, reason: "delete" });
      db.knowledge = db.knowledge.filter((k) => k.id !== e.id);
      if (e.sourceRef) rememberRemovedRef(db, e.sourceRef, user.id, now);
      changed++;
    }
    if (!changed) fail(back, "変更はありませんでした。");
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "knowledge",
      entityId: list[0].id,
      entityLabel: parts[0].title,
      summary: `議事録を修正 (${f.name}${f.date ? ` ${f.date}` : ""})`,
      changes: meetingChanges(before, f, before.visibility, visibility),
    });
  });
  revalidatePath(BACK);
  revalidatePath("/knowledge");
  redirect(withMsg(`${BACK}/${id}`, "議事録を保存しました (直す前の内容は版の履歴に残っています)。"));
}

export async function deleteMinutes(id: string) {
  const user = await requireActionUser();
  const back = `${BACK}/${id}`;
  const db0 = getDb();
  const m0 = meetingOf(db0.knowledge, id);
  if (!m0) fail(BACK, "議事録が見つかりません。");
  if (!canEditMinutes(user, { visibility: m0.visibility, createdBy: m0.createdBy })) fail(back, "この議事録を削除する権限がありません。");
  const versions = await knowledgeVersionsReady();
  await mutate((db) => {
    const list = db.knowledge.filter((k) => k.meeting?.key === m0.key);
    if (!list.length) fail(BACK, "議事録が見つかりません。");
    const now = nowIso();
    for (const e of list) {
      recordVersion(db, snapshotOf(e), null, { userId: user.id, now, newId: () => newId("kv"), reason: "delete", enabled: versions });
      // 資料庫から取り込んだ議事録は、資料を読み直しても取り込み直さない
      if (e.sourceRef) rememberRemovedRef(db, e.sourceRef, user.id, now);
    }
    const ids = new Set(list.map((k) => k.id));
    db.knowledge = db.knowledge.filter((k) => !ids.has(k.id));
    addAudit(db, {
      userId: user.id,
      action: "delete",
      entity: "knowledge",
      entityId: m0.id,
      entityLabel: list[0].title,
      summary: `議事録を削除 (${m0.name}${m0.date ? ` ${m0.date}` : ""})`,
      changes: [{ field: "deletedRecord", before: { title: list[0].title, meeting: m0.name, date: m0.date, parts: list.length, sourceRef: list[0].sourceRef }, after: null }],
    });
  });
  revalidatePath(BACK);
  revalidatePath("/knowledge");
  redirect(withMsg(BACK, "議事録を削除しました (内容は版の履歴に残っています)。"));
}

/** 資料庫の議事録の資料を、会議ごとの議事録として取り込む (確認の画面のあと) */
export async function importMinutes(formData: FormData) {
  const user = await requireActionUser();
  const docId = str(formData, "doc");
  const back = safeReturn(str(formData, "returnTo"), `${BACK}/import${docId ? `?doc=${encodeURIComponent(docId)}` : ""}`);
  if (!canImportMinutes(user)) fail(BACK, "以前の議事録の取り込みは本部スタッフ・管理者が行います。");
  await assertTable(back);
  const mdb = openMaterials();
  if (!mdb) fail(back, "資料庫が見つかりません。");
  const doc = getDoc(mdb, docId);
  if (!doc) fail(back, "資料が見つかりません。");
  const rawVis = str(formData, "visibility");
  const vis = VIS.find((x) => x === rawVis);
  if (vis && !canViewKnowledge(user, { visibility: vis })) fail(back, "自分が見られない範囲は選べません。");
  const now = nowIso();
  const select = (sel: KnowledgeSelection): KnowledgeSelection => {
    const prev = sel.docs[docId];
    const nextSel = { ...(prev ?? {}), minutes: true, name: doc.name, ...(vis ? { visibility: vis } : {}) };
    delete nextSel.by;
    delete nextSel.at;
    const same = prev && JSON.stringify({ ...prev, by: undefined, at: undefined }) === JSON.stringify({ ...nextSel, by: undefined, at: undefined });
    return { ...sel, docs: { ...sel.docs, [docId]: same ? prev : { ...nextSel, by: user.id, at: now } } };
  };
  const r = await runPromote(user.id, mdb, { docIds: [docId], label: `議事録の取り込み (${doc.name})`, select, ownerId: user.id, runBy: user.id });
  revalidatePath(BACK);
  revalidatePath("/knowledge");
  const note = [`追加 ${r.added}`, `更新 ${r.updated}`, `削除 ${r.removed}`, r.kept ? `画面で直したため残した ${r.kept}` : ""].filter(Boolean).join("・");
  redirect(withMsg(BACK, `「${doc.name}」の議事録を取り込みました (${note})。`));
}
