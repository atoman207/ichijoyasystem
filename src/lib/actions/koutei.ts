"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import { canManageCostingSettings, canUseCosting } from "@/lib/auth/permissions";
import { assertCaseStore, fail, requireActionUser, str, withMsg } from "./guards";
import { buildCaseMap } from "@/lib/case-group";
import { toDateKey } from "@/lib/format";
import { withAiContext } from "@/lib/ai/usage";
import { AiError } from "@/lib/ai/provider";
import { draftKoutei } from "@/lib/ai/koutei";
import { sheetOf } from "@/lib/costing/store";
import { cleanKotei, cleanPresets, fromAiTasks, ruleDraft, type KoteiState } from "@/lib/costing/koutei";
import { applyKouteiToSchedule, defaultKoteiStart, emptyKotei, KOUTEI_CONFIG_ID, kouteiOf, kouteiOrders, kouteiPresets, kouteiSourceItems, putKoutei, removeKoutei, type KoteiSheet } from "@/lib/costing/koutei-store";
import { kouteiView, type KoteiSheetView } from "@/lib/costing/koutei-view";
import { scheduleCheckLink } from "@/lib/msg-link";

/**
 * 工程表の操作 (src/lib/costing/koutei.ts・koutei-store.ts)。作成・確定・削除・設定はフォーム (redirect)、
 * 編集の画面 (src/components/costing/KouteiEditor.tsx) からの保存・案の作り直し・版の戻しは { ok, error, data } を返す
 */

export interface KouteiResult<T> {
  ok: boolean;
  error?: string;
  data?: T;
}

const today = () => toDateKey(new Date());

function guard(db: Database, user: User, id: string): KoteiSheet | string {
  const s = kouteiOf(db, id);
  if (!s) return "工程表が見つかりません。";
  if (!canUseCosting(user, s.storeId)) return "この工程表を見る・変更する権限がありません (担当店舗の社員・店長・本部・管理者)。";
  return s;
}

/** 見積の項目から案を作る (AI → だめなら区分ごとの目安) */
async function makeDraft(db: Database, user: User, ref: { costingId?: string; quoteId?: string }, start: string, meta: { title: string; site: string }): Promise<{ state: KoteiState; notes: string[]; via: "ai" | "rules" }> {
  const items = kouteiSourceItems(db, ref);
  const presets = kouteiPresets(db);
  if (!items.length) return { state: emptyKotei(start), notes: ["見積の項目がないため、空の工程表を作りました。工程を手で足してください。"], via: "rules" };
  try {
    const r = await withAiContext({ kind: "koutei_draft", userId: user.id }, () => draftKoutei(items, presets, meta));
    const got = fromAiTasks(r.tasks, items, start, () => newId("kt"));
    if (got.state.tasks.length) return { state: got.state, notes: [...r.warnings, ...got.warnings], via: "ai" };
  } catch (err) {
    if (!(err instanceof AiError && err.code === "config")) console.warn("[koutei] AI draft failed:", (err as Error).message);
  }
  return { state: ruleDraft(items, presets, start, () => newId("kt")), notes: ["区分ごとの目安 (設定) で案を作りました。日数と順番を確かめてください。"], via: "rules" };
}

/** 工程表を作る (原価・粗利の計算 / 見積 / 案件から)。案を作って編集の画面へ */
export async function createKoutei(formData: FormData) {
  const user = await requireActionUser();
  const costingId = str(formData, "costingId");
  const quoteIn = str(formData, "quoteId");
  const caseIn = str(formData, "caseId");
  const back = costingId ? `/quotes/costing/${costingId}` : quoteIn ? `/quotes/${quoteIn}` : caseIn ? `/cases/${caseIn}` : "/quotes/costing?tab=koutei";
  const db = getDb();
  const map = buildCaseMap(db);
  const costing = costingId ? sheetOf(db, costingId) : undefined;
  if (costingId && !costing) fail(back, "原価・粗利の計算が見つかりません。");
  const caseId = costing?.caseId ?? map.caseOf(quoteIn || caseIn) ?? (caseIn || undefined);
  const members = caseId ? map.members(caseId) : undefined;
  // 見積: 指定 → 計算から反映した見積 → 案件の最新の見積
  const quote = db.quotes.find((q) => q.id === (quoteIn || costing?.quoteId)) ?? members?.quotes.filter((q) => !q.deleted).at(-1);
  const customerId = costing?.customerId ?? quote?.customerId ?? members?.orders.at(-1)?.customerId ?? members?.inquiries.at(-1)?.customerId;
  if (!customerId) fail(back, "お客様の分からない案件です。");
  const customer = db.customers.find((c) => c.id === customerId);
  const order = quote ? db.orders.find((o) => o.quoteId === quote.id && o.status !== "cancelled") : members?.orders.at(-1);
  const storeId = costing?.storeId ?? order?.storeId ?? quote?.storeId ?? members?.inquiries.at(-1)?.storeId ?? customer?.storeId ?? user.storeId;
  assertCaseStore(user, storeId, back);
  if (!canUseCosting(user, storeId)) fail(back, "この店舗の工程表を作る権限がありません。");
  const title = (costing?.title || quote?.title || order?.title || "リフォーム工事").slice(0, 120);
  const site = (order?.siteAddress || quote?.siteAddress || members?.inquiries.at(-1)?.siteAddress || customer?.address || "").slice(0, 200);
  const staffId = quote?.estimatorId ?? quote?.createdBy ?? user.id;
  const staffName = (db.users.find((u) => u.id === staffId)?.name ?? user.name).trim();
  const start = defaultKoteiStart(db, today(), order);
  const ref = { costingId: costing?.id, quoteId: quote?.id };
  const draft = await makeDraft(db, user, ref, start, { title, site });
  const id = newId("kotei");
  await mutate((d) => {
    const now = nowIso();
    const sheet: KoteiSheet = {
      id,
      customerId,
      caseId: caseId || undefined,
      storeId,
      title,
      site,
      staffName,
      costingId: costing?.id,
      quoteId: quote?.id,
      state: draft.state,
      notes: draft.notes,
      via: draft.via,
      versions: [],
      createdBy: user.id,
      createdAt: now,
      updatedBy: user.id,
      updatedAt: now,
    };
    putKoutei(d, sheet, user.id, now, draft.via === "ai" ? "AI で案を作成" : "区分の目安で案を作成");
    addAudit(d, { userId: user.id, action: "create", entity: "quote_koutei", entityId: id, entityLabel: title, summary: `工程表を作成 (${customer?.name ?? ""} 様 / ${title} / ${draft.state.tasks.length} 工程)`, storeId });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(`/quotes/koutei/${id}`, draft.via === "ai" ? "工程表の案を作りました (AI)。日数・順番・着工日を確かめてください。" : "工程表の案を作りました。日数・順番・着工日を確かめてください。"));
}

/** 保存 (版として残す) */
export async function saveKoutei(id: string, rawState: unknown, note: string, meta: { title?: string; site?: string; staffName?: string }): Promise<KouteiResult<KoteiSheetView>> {
  const user = await requireActionUser();
  let error = "";
  let view: KoteiSheetView | undefined;
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") {
      error = s;
      return;
    }
    s.state = cleanKotei(rawState, s.state.start);
    if (meta.title?.trim()) s.title = meta.title.trim().slice(0, 120);
    if (meta.site !== undefined) s.site = meta.site.trim().slice(0, 200);
    if (meta.staffName !== undefined) s.staffName = meta.staffName.trim().slice(0, 40);
    putKoutei(db, s, user.id, nowIso(), note.trim() || "保存");
    view = kouteiView(db, s, today());
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/** 見積の項目から案を作り直す (保存はしない。画面で確かめてから保存) */
export async function redraftKoutei(id: string, start: string): Promise<KouteiResult<{ state: KoteiState; notes: string[]; via: "ai" | "rules" }>> {
  const user = await requireActionUser();
  const db = getDb();
  const s = guard(db, user, id);
  if (typeof s === "string") return { ok: false, error: s };
  const d = await makeDraft(db, user, { costingId: s.costingId, quoteId: s.quoteId }, /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : s.state.start, { title: s.title, site: s.site });
  return { ok: true, data: d };
}

export async function restoreKouteiVersion(id: string, index: number): Promise<KouteiResult<KoteiSheetView>> {
  const user = await requireActionUser();
  let error = "";
  let view: KoteiSheetView | undefined;
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") {
      error = s;
      return;
    }
    const v = s.versions[index];
    if (!v) {
      error = "版が見つかりません。";
      return;
    }
    s.state = cleanKotei(v.state, s.state.start);
    putKoutei(db, s, user.id, nowIso(), `「${v.note}」(${v.at.slice(0, 16).replace("T", " ")}) の内容に戻す`);
    view = kouteiView(db, s, today());
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/**
 * 確定: 受注を選んで、工程の作業日を予定表の予定にする (近隣挨拶文の工期にもなる)。
 * 前に確定した予定は同じ印の予定を書き換える。今日より前の予定は残す
 */
export async function confirmKoutei(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/koutei/${id}`;
  const orderId = str(formData, "orderId");
  let link: ReturnType<typeof scheduleCheckLink>;
  let msg = "";
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") fail(back, s);
    const order = kouteiOrders(db, s).find((o) => o.id === orderId);
    if (!order) fail(back, "受注を選んでください (この案件の受注だけ。見積を受注にしてから確定します)。");
    if (["completed", "invoiced", "paid"].includes(order.status)) fail(back, "施工完了した受注の工程は確定できません。");
    assertCaseStore(user, order.storeId, back);
    if (!s.state.tasks.length) fail(back, "工程がありません。");
    const now = nowIso();
    const r = applyKouteiToSchedule(db, s, order, { userId: user.id, now, today: today(), newId: () => newId("ev") });
    s.confirmed = { at: now, by: user.id, orderId: order.id, start: r.start, end: r.end, events: r.created + r.updated };
    putKoutei(db, s, user.id, now, `確定して予定表に登録 (受注 ${order.number})`);
    addAudit(db, { userId: user.id, action: "update", entity: "quote_koutei", entityId: s.id, entityLabel: s.title, summary: `工程表を確定して予定表に登録 (受注 ${order.number}・${r.start ?? ""}〜${r.end ?? ""}・追加 ${r.created} / 変更 ${r.updated} / 削除 ${r.removed})`, storeId: order.storeId });
    msg = r.created + r.updated + r.removed === 0 ? "予定表の予定は今の工程表と同じです (変更はありません)。" : `工程表を確定し、予定表に登録しました (追加 ${r.created} 件・変更 ${r.updated} 件${r.removed ? `・削除 ${r.removed} 件` : ""})。近隣挨拶文の工事予定日にもなります。`;
    link = r.start ? scheduleCheckLink([{ date: r.start }], order.storeId) : undefined;
  });
  revalidatePath("/schedule");
  redirect(withMsg(back, msg, link));
}

export async function deleteKoutei(id: string) {
  const user = await requireActionUser();
  let back = "/quotes/costing?tab=koutei";
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") fail(`/quotes/koutei/${id}`, s);
    removeKoutei(db, id);
    if (s.costingId) back = `/quotes/costing/${s.costingId}`;
    addAudit(db, { userId: user.id, action: "delete", entity: "quote_koutei", entityId: id, entityLabel: s.title, summary: `工程表を削除 (${s.title}${s.confirmed ? "。予定表の予定はそのまま" : ""})`, storeId: s.storeId });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(back, "工程表を削除しました (予定表に登録した予定はそのままです)。"));
}

/** 区分ごとの工程の目安 (1 行 = 区分の key|見出し|並び|日数|同時|養生の言葉:日数)。店長・本部・管理者 */
export async function saveKouteiPresets(formData: FormData) {
  const user = await requireActionUser();
  const back = "/quotes/costing?tab=settings";
  if (!canManageCostingSettings(user)) fail(back, "設定を変える権限がありません (店長・本部・管理者)。");
  const rows = str(formData, "presets")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [category, group, order, days, parallel, cure] = l.split("|").map((x) => (x ?? "").trim());
      const m = (cure ?? "").match(/^(.+?)[:：](\d+)$/);
      return { category, group, order: Number(order), days: Number(days), parallel: /^(同時|はい|1|true|yes)$/i.test(parallel ?? ""), ...(m ? { cure: { words: m[1].split(/[\/、,\s]+/).filter(Boolean), days: Number(m[2]) } } : {}) };
    });
  const presets = cleanPresets(rows);
  await mutate((db) => {
    const now = nowIso();
    const row = db.settings.find((s) => s.id === KOUTEI_CONFIG_ID);
    const before = row?.value;
    const value = { presets } as unknown as Record<string, unknown>;
    if (row) {
      row.value = JSON.parse(JSON.stringify(value));
      row.updatedAt = now;
      row.updatedBy = user.id;
    } else db.settings.push({ id: KOUTEI_CONFIG_ID, value: JSON.parse(JSON.stringify(value)), updatedAt: now, updatedBy: user.id });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: KOUTEI_CONFIG_ID, entityLabel: "工程表の目安", summary: `工程表の区分ごとの目安を変更 (${presets.length} 区分)`, changes: [{ field: "quote_koutei_config", before: before ?? null, after: value }] });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(back, "工程表の目安を保存しました。"));
}
