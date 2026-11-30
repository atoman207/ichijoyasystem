"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import { canManageCostingSettings, canUseCosting } from "@/lib/auth/permissions";
import { assertCaseStore, fail, requireActionUser, str, withMsg } from "./guards";
import { buildCaseMap } from "@/lib/case-group";
import { canViewAttachment, detectType } from "@/lib/attachments";
import { putObject, readObject } from "@/lib/storage";
import { withAiContext } from "@/lib/ai/usage";
import type { ContractorFile } from "@/lib/ai/contractor-quote";
import { appendRead, readWithAi } from "@/lib/costing/apply-read";
import { unconfirmedSources } from "@/lib/costing/read";
import { planInstruction } from "@/lib/costing/chat";
import { applyOps, cleanConfig, cleanState, computeCosting, diffCosting, emptyState, opLabel, quoteLines, type CostingDiff, type CostingState } from "@/lib/costing/calc";
import { COSTING_CONFIG_ID, costingConfig, putSheet, removeSheet, sheetOf, type CostingSheet } from "@/lib/costing/store";
import { sheetView, type CostingSheetView } from "@/lib/costing/view";
import { createQuote, updateQuote } from "./quotes";

/**
 * リフォームの見積の原価・粗利の計算の操作 (お客様のご説明 2026-11-30「見積の作成方法」。src/lib/costing/)
 * 画面 (src/components/costing/CostingEditor.tsx) から直接呼び { ok, error, data } を返す。作成・削除・設定・見積書への反映はフォーム (redirect)
 */

export interface CostingResultOf<T> {
  ok: boolean;
  error?: string;
  data?: T;
}

const MAX_UPLOAD = 4.4 * 1024 * 1024;

function guard(db: Database, user: User, id: string): CostingSheet | string {
  const s = sheetOf(db, id);
  if (!s) return "原価・粗利の計算が見つかりません。";
  if (!canUseCosting(user, s.storeId)) return "この計算を見る・変更する権限がありません (担当店舗の社員・店長・本部・管理者)。";
  return s;
}

/** 新しい計算 (案件・お客様から)。作ったら計算の画面へ */
export async function createCosting(formData: FormData) {
  const user = await requireActionUser();
  const back = "/quotes/costing/new";
  const caseIn = str(formData, "caseId");
  let customerId = str(formData, "customerId");
  const db0 = getDb();
  const map = buildCaseMap(db0);
  const caseId = caseIn ? map.caseOf(caseIn) : undefined;
  if (caseIn && !caseId) fail(back, "案件が見つかりません。案件の画面から開き直してください。");
  const members = caseId ? map.members(caseId) : undefined;
  const recs = members ? [...members.orders, ...members.quotes, ...members.inquiries] : [];
  if (!customerId) customerId = recs.find((r) => r.customerId)?.customerId ?? "";
  if (!customerId) fail(back, "お客様を選んでください。");
  const id = newId("cost");
  await mutate((db) => {
    const customer = db.customers.find((c) => c.id === customerId);
    if (!customer) fail(back, "お客様が見つかりません。");
    if (recs.length && recs.some((r) => r.customerId && r.customerId !== customerId)) fail(back, "案件のお客様と違うお客様が選ばれています。");
    const storeId = (members ? (members.orders.at(-1) ?? members.quotes.at(-1) ?? members.inquiries.at(-1))?.storeId : undefined) ?? customer.storeId;
    assertCaseStore(user, storeId, back);
    if (!canUseCosting(user, storeId)) fail(back, "この店舗の計算を作る権限がありません。");
    const now = nowIso();
    const cfg = costingConfig(db);
    const title = (str(formData, "title") || members?.quotes.at(-1)?.title || members?.inquiries.at(-1)?.summary || "リフォーム工事").slice(0, 120);
    const sheet: CostingSheet = {
      id,
      customerId,
      caseId: caseId || undefined,
      inquiryId: members?.inquiries.at(-1)?.id,
      storeId,
      title,
      state: emptyState(cfg),
      versions: [],
      quoted: [],
      createdBy: user.id,
      createdAt: now,
      updatedBy: user.id,
      updatedAt: now,
    };
    putSheet(db, sheet, user.id, now);
    addAudit(db, { userId: user.id, action: "create", entity: "quote_costing", entityId: id, entityLabel: title, summary: `原価・粗利の計算を作成 (${customer.name} 様 / ${title})`, storeId });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(`/quotes/costing/${id}`, "原価・粗利の計算を作りました。協力業者様の見積書を読み取るか、原価の行を入力してください。"));
}

/** 協力業者様の見積書を読み取って、原価の行と見積の項目を足す (ファイルは選んだもの + 案件の資料) */
export async function readCostingFiles(id: string, formData: FormData): Promise<CostingResultOf<CostingSheetView>> {
  const user = await requireActionUser();
  const g = guard(getDb(), user, id);
  if (typeof g === "string") return { ok: false, error: g };
  const uploads = formData.getAll("files").filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && (f as File).size > 0);
  const attIds = formData.getAll("attachmentId").map(String).filter(Boolean);
  if (!uploads.length && !attIds.length) return { ok: false, error: "読み取る見積書 (PDF・写真) を選んでください。" };
  const total = uploads.reduce((s, f) => s + f.size, 0);
  if (total > MAX_UPLOAD) return { ok: false, error: `ファイルが大きすぎます (合計 ${(total / 1048576).toFixed(1)} MB)。1 回 4.4 MB までにしてください。` };
  const files: ContractorFile[] = [];
  const stored: CostingSheet["state"]["sources"][number]["files"] = [];
  for (const f of uploads) {
    const t = detectType(f.name, f.type);
    if (!t || !(t.ext === "pdf" || t.photo)) return { ok: false, error: `「${f.name}」は読み取れない種類です (PDF・JPEG・PNG)。` };
    const bytes = Buffer.from(await f.arrayBuffer());
    const key = `costing/${id}/${newId("cf")}.${t.ext}`;
    await putObject(key, bytes);
    stored.push({ name: f.name.slice(0, 120), key });
    files.push({ name: f.name, mimeType: t.contentType, base64: bytes.toString("base64") });
  }
  const db = getDb();
  for (const aid of attIds) {
    const a = db.attachments.find((x) => x.id === aid);
    if (!a || !canViewAttachment(user, db, a)) return { ok: false, error: "選んだ資料が見つからないか、見る権限がありません。" };
    const t = detectType(a.fileName, a.contentType);
    if (!t || !(t.ext === "pdf" || t.photo)) return { ok: false, error: `「${a.fileName}」は読み取れない種類です (PDF・JPEG・PNG)。` };
    const bytes = await readObject(a.storageKey);
    if (!bytes) return { ok: false, error: `「${a.fileName}」のファイルが見つかりません。` };
    stored.push({ name: a.fileName, attachmentId: a.id });
    files.push({ name: a.fileName, mimeType: t.contentType, base64: bytes.toString("base64") });
  }
  const read = await readWithAi(files, user.id);
  const r = await appendRead(id, read, stored, user.id);
  if (!r.view) return { ok: false, error: "計算が見つかりません。" };
  return read.data ? { ok: true, data: r.view } : { ok: true, data: r.view, error: read.error };
}

/** 保存 (版として残す) */
export async function saveCosting(id: string, rawState: unknown, note: string, extra?: { title?: string }): Promise<CostingResultOf<CostingSheetView>> {
  const user = await requireActionUser();
  let error = "";
  let view: CostingSheetView | undefined;
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") {
      error = s;
      return;
    }
    const cfg = costingConfig(db);
    const next = cleanState(rawState, cfg);
    // 読み取った見積 (ファイル) は画面から消せるだけ (足したり書き換えたりはサーバーの読み取りだけ)
    const keep = new Set(next.sources.map((x) => x.id));
    next.sources = s.state.sources.filter((x) => keep.has(x.id));
    s.state = next;
    if (extra?.title?.trim()) s.title = extra.title.trim().slice(0, 120);
    putSheet(db, s, user.id, nowIso(), note.trim() || "保存");
    view = sheetView(db, s);
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/** チャットの指示 → 操作と変更の前後 (保存はしない。画面で確かめてから saveCosting) */
export async function planCostingChat(id: string, text: string, rawState: unknown): Promise<CostingResultOf<{ reply: string; ops: string[]; errors: string[]; state: CostingState; diff: CostingDiff; via: "ai" | "rules" }>> {
  const user = await requireActionUser();
  const db = getDb();
  const s = guard(db, user, id);
  if (typeof s === "string") return { ok: false, error: s };
  const t = text.trim().slice(0, 500);
  if (!t) return { ok: false, error: "指示を書いてください。" };
  const cfg = costingConfig(db);
  const state = cleanState(rawState, cfg);
  const plan = await withAiContext({ kind: "costing_chat", userId: user.id }, () => planInstruction(t, state, cfg));
  const applied = applyOps(state, plan.ops, cfg, () => newId("ci"));
  const names = new Map(state.items.map((i) => [i.id, i.name]));
  const diff = diffCosting(computeCosting(state, cfg), computeCosting(applied.state, cfg));
  return { ok: true, data: { reply: plan.reply, ops: plan.ops.map((o) => opLabel(o, names)), errors: applied.errors, state: applied.state, diff, via: plan.via } };
}

/**
 * 読み取った見積を、担当者が元の見積書と見比べて確かめた (合計が合わない・要確認の行がある見積は、確かめるまで見積書に反映できない)。
 * 確かめた人・日時は計算の記録に残し、版にも残る。undo = true で取り消す
 */
export async function confirmCostingSource(id: string, sourceId: string, undo = false): Promise<CostingResultOf<CostingSheetView>> {
  const user = await requireActionUser();
  let error = "";
  let view: CostingSheetView | undefined;
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") {
      error = s;
      return;
    }
    const src = s.state.sources.find((x) => x.id === sourceId);
    if (!src) {
      error = "読み取った見積書が見つかりません。";
      return;
    }
    if (undo) {
      delete src.confirmedAt;
      delete src.confirmedBy;
    } else {
      src.confirmedAt = nowIso();
      src.confirmedBy = user.id;
    }
    putSheet(db, s, user.id, nowIso(), undo ? `${src.vendor || "協力業者"} の見積の「確かめました」を取り消し` : `${src.vendor || "協力業者"} の見積を元の見積書と見比べて確かめました`);
    view = sheetView(db, s);
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/** 前の版に戻す (戻したことも版として残る) */
export async function restoreCostingVersion(id: string, index: number): Promise<CostingResultOf<CostingSheetView>> {
  const user = await requireActionUser();
  let error = "";
  let view: CostingSheetView | undefined;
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
    const cfg = costingConfig(db);
    const st = cleanState(v.state, cfg);
    const keep = new Set(s.state.sources.map((x) => x.id));
    // 読み取った見積の記録は今のものを使う (ファイルは消さない)
    st.sources = [...s.state.sources.filter((x) => st.sources.some((y) => y.id === x.id)), ...st.sources.filter((x) => !keep.has(x.id))];
    s.state = st;
    putSheet(db, s, user.id, nowIso(), `「${v.note}」(${v.at.slice(0, 16).replace("T", " ")}) の内容に戻す`);
    view = sheetView(db, s);
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/** 計算の削除 (見積書は消さない) */
export async function deleteCosting(id: string) {
  const user = await requireActionUser();
  await mutate((db) => {
    const s = guard(db, user, id);
    if (typeof s === "string") fail(`/quotes/costing/${id}`, s);
    removeSheet(db, id);
    addAudit(db, { userId: user.id, action: "delete", entity: "quote_costing", entityId: id, entityLabel: s.title, summary: `原価・粗利の計算を削除 (${s.title}${s.quoteId ? "。見積書はそのまま" : ""})`, storeId: s.storeId });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg("/quotes/costing", "原価・粗利の計算を削除しました。"));
}

/** 設定 (粗利率のボタン・振り分けの重み・区分・単価のそろえ方)。店長・本部・管理者 */
export async function saveCostingConfig(formData: FormData) {
  const user = await requireActionUser();
  const back = "/quotes/costing?tab=settings";
  if (!canManageCostingSettings(user)) fail(back, "設定を変える権限がありません (店長・本部・管理者)。");
  const lines = (k: string) => str(formData, k).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const categories = lines("categories").map((l) => {
    const [key, label, weight, words] = l.split("|").map((x) => (x ?? "").trim());
    const wmap: Record<string, string> = { 厚め: "thick", 標準: "normal", 薄め: "thin", 原価: "cost", 原価のまま: "cost" };
    return { key, label, weight: wmap[weight] ?? weight, words: (words ?? "").split(/[、,\s]+/).filter(Boolean) };
  });
  const steps = lines("steps").map((l) => {
    const m = l.replace(/[,，円]/g, "").match(/^(?:(\d+)\s*未満\s*[:：→]?\s*)?(\d+)/);
    return m ? { ...(m[1] ? { below: Number(m[1]) } : {}), step: Number(m[2]) } : null;
  });
  const cfg = cleanConfig({
    marginOptions: str(formData, "marginOptions").split(/[、,\s]+/).filter(Boolean),
    defaultMargin: str(formData, "defaultMargin"),
    weights: { thick: str(formData, "wThick"), normal: str(formData, "wNormal"), thin: str(formData, "wThin") },
    categories: categories.length ? categories : undefined,
    rounding: { direction: str(formData, "direction"), steps: steps.filter(Boolean).length ? steps.filter(Boolean) : undefined },
    taxMode: str(formData, "taxMode"),
  });
  await mutate((db) => {
    const now = nowIso();
    const row = db.settings.find((s) => s.id === COSTING_CONFIG_ID);
    const before = row?.value;
    const value = JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>;
    if (row) {
      row.value = value;
      row.updatedAt = now;
      row.updatedBy = user.id;
    } else db.settings.push({ id: COSTING_CONFIG_ID, value, updatedAt: now, updatedBy: user.id });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: COSTING_CONFIG_ID, entityLabel: "原価・粗利の計算の設定", summary: `原価・粗利の計算の設定を変更 (粗利率 ${cfg.marginOptions.join("・")}％ / 既定 ${cfg.defaultMargin}％ / 重み 厚め ${cfg.weights.thick}・標準 ${cfg.weights.normal}・薄め ${cfg.weights.thin})`, changes: [{ field: "quote_costing", before: before ?? null, after: value }] });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(back, "設定を保存しました。"));
}

/**
 * 見積書に反映する (保存した計算の単価・数量だけを見積に。原価・粗利率は載せない)。
 * 新しい見積は見積の作成 (createQuote) と、反映済みの見積は見積の編集 (updateQuote) と同じ処理 = 承認・版・変更履歴は今までどおり
 */
export async function reflectCosting(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/costing/${id}`;
  const db = getDb();
  const s = guard(db, user, id);
  if (typeof s === "string") fail(back, s);
  const cfg = costingConfig(db);
  const r = computeCosting(s.state, cfg);
  const items = quoteLines(r);
  if (!items.length) fail(back, "見積の項目がありません。");
  if (r.unassigned.length) fail(back, "見積の項目にまとめていない原価の行があります。項目にまとめるか、行を削除してから反映してください。");
  if (r.items.some((i) => i.unitEx < 0)) fail(back, "単価がマイナスの項目があります。");
  const unchecked = unconfirmedSources(s.state);
  if (unchecked.length) fail(back, `読み取った見積書のうち、合計が合わない・要確認の行がある見積があります (${unchecked.map((x) => x.vendor || "協力業者").join("・")})。元の見積書と見比べて直し、「確かめました」を押してから反映してください。`);
  const title = (str(formData, "title") || s.title).slice(0, 120);
  const fd = new FormData();
  fd.set("items", JSON.stringify(items));
  fd.set("taxMode", s.state.taxMode);
  fd.set("title", title);
  fd.set("costingId", id);
  fd.set("discount", "0");
  const target = str(formData, "mode") === "update" && s.quoteId ? db.quotes.find((q) => q.id === s.quoteId) : undefined;
  if (target) {
    fd.set("category", target.category);
    fd.set("validUntil", target.validUntil ?? "");
    fd.set("notes", target.notes ?? "");
    fd.set("workDetails", target.workDetails ?? "");
    if (target.estimatorId) fd.set("estimatorId", target.estimatorId);
    fd.set("reason", str(formData, "reason") || `原価・粗利の計算から反映 (粗利率 ${r.margin === undefined ? "―" : (r.margin * 100).toFixed(1)}％)`);
    await updateQuote(target.id, fd);
    return;
  }
  fd.set("customerId", s.customerId);
  if (s.caseId) fd.set("caseId", s.caseId);
  fd.set("storeId", s.storeId);
  fd.set("category", "reform");
  fd.set("source", "manual");
  if (str(formData, "intent") === "submit") fd.set("intent", "submit");
  await createQuote(fd);
}
