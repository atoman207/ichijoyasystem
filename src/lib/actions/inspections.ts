"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { AuditChange, Database, Inquiry, InspectionAttempt, InspectionCall, ServiceCategory, User } from "@/lib/db/types";
import { CATEGORY_LABEL } from "@/lib/constants";
import { canEditCaseStore, canManageInspectionCampaigns, canManageInspectionStore, canRecordInspectionCall, canSeeAllStores } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import {
  DEFAULT_INSPECTION_GUIDE,
  INSPECTION_GUIDE_ID,
  INSPECTION_RESULT,
  attemptText,
  isInspectionResult,
  readCampaigns,
  refreshCallState,
  writeCampaigns,
  type InspectionCampaign,
  type InspectionGuide,
} from "@/lib/inspections/model";
import { callFromCandidate, planTargets } from "@/lib/inspections/targets";
import { callFromImport, planInspectionImport, readInspectionFile, type ImportPlan } from "@/lib/inspections/import";
import { inspectionTablesMissing } from "@/lib/inspections/tables";
import { choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 点検電話 (/inspections) の操作
 * ------------------------------------------------------------
 * 回 (settings の inspection_campaigns) の登録・対象の一覧の作成・以前のリストの取込・電話の結果の記録・対象外・担当の割り当て・
 * 点検の予定との結び付けと「伺った / 伺えなかった」・問い合わせ / 受注との結び付け・問い合わせの登録・案内の文の変更。
 * 点検の予定の登録は予定表と同じ処理 (actions/schedule.ts の createScheduleEvent に inspectionCall を付けて送る)
 */

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
const callPath = (id: string) => `/inspections/${id}`;

function revalidateInspections(id?: string) {
  revalidatePath("/inspections");
  if (id) revalidatePath(callPath(id));
}

async function assertTables(back: string) {
  const missing = await inspectionTablesMissing();
  if (missing) fail(back, missing);
}

function callOf(db: Pick<Database, "inspectionCalls">, id: string, back: string): InspectionCall {
  const c = db.inspectionCalls.find((x) => x.id === id);
  if (!c) fail(back, "点検電話の行が見つかりません。画面を読み込み直してください。");
  return c;
}

/* ------------------------------------------------------------------ */
/* 回                                                                  */
/* ------------------------------------------------------------------ */

/** 回の登録・変更 (本部・管理者) */
export async function saveInspectionCampaign(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "id");
  const back = `/inspections?tab=campaigns${id ? `&campaign=${encodeURIComponent(id)}` : ""}`;
  if (!canManageInspectionCampaigns(user)) fail(back, "点検の回の登録・変更は本部スタッフ・管理者ができます。");
  const name = str(formData, "name").slice(0, 80);
  if (!name) fail(back, "回の名前を入力してください (例: 2027年 春の点検)。");
  const salesFrom = str(formData, "salesFrom");
  const salesTo = str(formData, "salesTo");
  if (!isDate(salesFrom) || !isDate(salesTo) || salesFrom > salesTo) fail(back, "対象の施工時期 (最新の売上日の範囲) を、始めの日 ≦ 終わりの日で入力してください。");
  const callFrom = str(formData, "callFrom");
  const callTo = str(formData, "callTo");
  if ((callFrom && !isDate(callFrom)) || (callTo && !isDate(callTo)) || (callFrom && callTo && callFrom > callTo)) fail(back, "電話をかける期間を正しく入力してください。");
  let savedId = id;
  await mutate((db) => {
    const list = readCampaigns(db);
    const storeIds = [...new Set(formData.getAll("storeIds").map(String))].filter((s) => db.stores.some((x) => x.id === s));
    const now = nowIso();
    const cur = id ? list.find((c) => c.id === id) : undefined;
    if (id && !cur) fail(back, "回が見つかりません。画面を読み込み直してください。");
    const next: InspectionCampaign = {
      id: cur?.id ?? newId("icp"),
      name,
      callFrom: callFrom || undefined,
      callTo: callTo || undefined,
      salesFrom,
      salesTo,
      storeIds,
      note: str(formData, "note").slice(0, 1000) || undefined,
      status: str(formData, "status") === "closed" ? "closed" : "open",
      createdBy: cur?.createdBy ?? user.id,
      createdAt: cur?.createdAt ?? now,
      updatedBy: user.id,
      updatedAt: now,
    };
    savedId = next.id;
    writeCampaigns(db, cur ? list.map((c) => (c.id === cur.id ? next : c)) : [...list, next], user.id, now);
    const fields: (keyof InspectionCampaign)[] = ["name", "callFrom", "callTo", "salesFrom", "salesTo", "storeIds", "note", "status"];
    const changes: AuditChange[] = fields
      .filter((f) => JSON.stringify(cur?.[f] ?? null) !== JSON.stringify(next[f] ?? null))
      .map((f) => ({ field: f, before: (cur?.[f] as AuditChange["before"]) ?? null, after: (next[f] as AuditChange["after"]) ?? null }));
    addAudit(db, { userId: user.id, action: cur ? "update" : "create", entity: "inspection_campaign", entityId: next.id, entityLabel: name, summary: cur ? `点検の回を変更 (${name})` : `点検の回を登録 (${name})`, changes });
  });
  revalidateInspections();
  redirect(withMsg(`/inspections?tab=campaigns&campaign=${encodeURIComponent(savedId)}`, id ? "回を保存しました。" : "回を登録しました。続けて「対象の一覧を作る」で電話の一覧を作ります。"));
}

/** 回の削除 (電話の記録・予定・問い合わせのない回だけ。まだかけていない対象の一覧も消す) */
export async function removeInspectionCampaign(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "id");
  const back = `/inspections?tab=campaigns&campaign=${encodeURIComponent(id)}`;
  if (!canManageInspectionCampaigns(user)) fail(back, "点検の回の削除は本部スタッフ・管理者ができます。");
  let removed = 0;
  await mutate((db) => {
    const list = readCampaigns(db);
    const cur = list.find((c) => c.id === id);
    if (!cur) fail(back, "回が見つかりません。");
    const calls = db.inspectionCalls.filter((c) => c.campaignId === id);
    if (calls.some((c) => c.attempts.length || c.eventId || c.inquiryId || c.orderId)) fail(back, "電話の記録・点検の予定のある回は削除できません。終わった回は「終了」にしてください。");
    removed = calls.length;
    db.inspectionCalls = db.inspectionCalls.filter((c) => c.campaignId !== id);
    const now = nowIso();
    writeCampaigns(
      db,
      list.filter((c) => c.id !== id),
      user.id,
      now,
    );
    addAudit(db, { userId: user.id, action: "delete", entity: "inspection_campaign", entityId: id, entityLabel: cur.name, summary: `点検の回を削除 (${cur.name}・まだかけていない対象 ${removed} 件も削除)`, changes: [{ field: "deletedRecord", before: { ...cur, calls: removed } as unknown as AuditChange["before"], after: null }] });
  });
  revalidateInspections();
  redirect(withMsg("/inspections?tab=campaigns", `回を削除しました${removed ? ` (対象の一覧 ${removed} 件も削除)` : ""}。`));
}

/* ------------------------------------------------------------------ */
/* 対象の一覧                                                            */
/* ------------------------------------------------------------------ */

/**
 * 対象の一覧を作る (回の画面で件数を確かめてから)。店長は自店舗の分だけ、本部・管理者は回のすべての店舗。
 * expected = 確かめた件数 (そのあとにデータが変わっていたら作らずに確かめ直してもらう)
 */
export async function createInspectionTargets(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "campaignId");
  const back = `/inspections?tab=campaigns&campaign=${encodeURIComponent(id)}`;
  await assertTables(back);
  const excludeOther = str(formData, "excludeOther") === "1";
  const expected = Number(str(formData, "expected"));
  let created = 0;
  await mutate((db) => {
    const campaign = readCampaigns(db).find((c) => c.id === id);
    if (!campaign) fail(back, "回が見つかりません。");
    if (campaign.status === "closed") fail(back, "終了した回には対象を足せません。");
    const plan = planTargets(db, campaign, { excludeOtherCampaigns: excludeOther, campaignNames: new Map(readCampaigns(db).map((c) => [c.id, c.name])) });
    const mine = plan.candidates.filter((c) => canManageInspectionStore(user, c.storeId));
    if (!mine.length) fail(back, "作る対象がありません (権限のある店舗の対象がないか、すでに一覧にあります)。");
    if (mine.length !== expected) fail(back, `確かめたあとで対象の件数が変わりました (${expected} 件 → ${mine.length} 件)。件数を確かめ直してから作ってください。`);
    const now = nowIso();
    for (const c of mine) db.inspectionCalls.push(callFromCandidate(c, campaign.id, newId("icl"), user.id, now));
    created = mine.length;
    const byStore = new Map<string, number>();
    for (const c of mine) byStore.set(c.storeId, (byStore.get(c.storeId) ?? 0) + 1);
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "inspection_campaign",
      entityId: campaign.id,
      entityLabel: campaign.name,
      summary: `点検電話の対象の一覧を作成 (${created} 件: ${[...byStore].map(([s, n]) => `${db.stores.find((x) => x.id === s)?.shortName ?? s} ${n}`).join("・")}${excludeOther ? "・ほかの回のお客様を除く" : ""})`,
      changes: [{ field: "targets", before: null, after: created }],
    });
  });
  revalidateInspections();
  redirect(withMsg(`/inspections?campaign=${encodeURIComponent(id)}`, `対象の一覧を作りました (${created} 件)。`));
}

export interface InspectionImportResult {
  ok: boolean;
  error?: string;
  message?: string;
  preview?: {
    sheets: { name: string; rows: number }[];
    total: number;
    matched: number;
    skipped: ImportPlan["skipped"];
    byStore: { storeId: string; name: string; count: number }[];
    sample: { name: string; address: string; store: string; customer: string; lastSaleDate: string; phones: string }[];
  };
}

/**
 * 以前の点検リスト (Excel・CSV) の取込。mode = preview (件数を確かめる・何も書かない) / apply (expected が確かめた件数と同じときだけ)。
 * 店長は自店舗の一覧として取り込む (店舗の列は使わない)。本部・管理者は 店舗の列 → お客様の最新の売上の店舗 → 選んだ店舗
 */
export async function importInspectionList(formData: FormData): Promise<InspectionImportResult> {
  const user = await requireActionUser();
  const campaignId = str(formData, "campaignId");
  const db0 = getDb();
  const campaign = readCampaigns(db0).find((c) => c.id === campaignId);
  if (!campaign) return { ok: false, error: "回が見つかりません。" };
  if (campaign.status === "closed") return { ok: false, error: "終了した回には取り込めません。" };
  const all = canSeeAllStores(user);
  const storeId = all ? str(formData, "storeId") || user.storeId : user.storeId;
  if (!db0.stores.some((s) => s.id === storeId)) return { ok: false, error: "店舗を選んでください。" };
  if (!canManageInspectionStore(user, storeId)) return { ok: false, error: "この店舗の点検電話の一覧を作る権限がありません (店長・本部スタッフ・管理者)。" };
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) return { ok: false, error: "ファイルを選んでください。" };
  if (file.size > 9_500_000) return { ok: false, error: "ファイルが大きすぎます (9.5 MB まで)。" };
  const read = readInspectionFile(file.name, new Uint8Array(await file.arrayBuffer()));
  if (read.error) return { ok: false, error: read.error };
  const wanted = new Set(formData.getAll("sheets").map(String).filter(Boolean));
  const sheets = wanted.size ? read.sheets.filter((s) => wanted.has(s.name)) : read.sheets;
  const rows = sheets.flatMap((s) => s.rows);
  const plan = (db: Database) => {
    const p = planInspectionImport(db, campaign.id, rows, storeId);
    if (!all) for (const r of p.rows) r.storeId = user.storeId;
    return p;
  };
  const p0 = plan(db0);
  const storeName = (id: string) => db0.stores.find((s) => s.id === id)?.shortName ?? db0.stores.find((s) => s.id === id)?.name ?? id;
  if (str(formData, "mode") !== "apply") {
    const byStore = new Map<string, number>();
    for (const r of p0.rows) byStore.set(r.storeId, (byStore.get(r.storeId) ?? 0) + 1);
    return {
      ok: true,
      preview: {
        sheets: read.sheets.map((s) => ({ name: s.name, rows: s.rows.length })),
        total: p0.rows.length,
        matched: p0.matched,
        skipped: p0.skipped,
        byStore: [...byStore].map(([id, count]) => ({ storeId: id, name: storeName(id), count })),
        sample: p0.rows.slice(0, 15).map((r) => ({
          name: r.row.name,
          address: r.row.address ?? "",
          store: storeName(r.storeId),
          customer: r.customerName ? `${r.customerName} (${r.matchedBy === "phone" ? "電話番号" : "お名前と住所"})` : "",
          lastSaleDate: r.row.lastSaleDate ?? "",
          phones: r.row.phones.map((x) => x.number).join(" / "),
        })),
      },
    };
  }
  const missing = await inspectionTablesMissing();
  if (missing) return { ok: false, error: missing };
  const expected = Number(str(formData, "expected"));
  if (!p0.rows.length) return { ok: false, error: "取り込む行がありません。" };
  let created = 0;
  try {
    await mutate((db) => {
      const p = plan(db);
      if (p.rows.length !== expected) throw new Error(`確かめたあとで件数が変わりました (${expected} 件 → ${p.rows.length} 件)。もう一度「確かめる」を押してください。`);
      for (const r of p.rows) if (!canManageInspectionStore(user, r.storeId)) throw new Error(`${storeName(r.storeId)} の一覧を作る権限がありません。店舗の列を確かめてください。`);
      const now = nowIso();
      for (const r of p.rows) db.inspectionCalls.push(callFromImport(r, campaign.id, newId("icl"), user.id, now, file.name));
      created = p.rows.length;
      addAudit(db, {
        userId: user.id,
        action: "import",
        entity: "inspection_campaign",
        entityId: campaign.id,
        entityLabel: campaign.name,
        summary: `以前の点検リストを取込 (${file.name.slice(0, 80)}: ${created} 件・お客様に結び付けた ${p.matched} 件)`,
        changes: [{ field: "targets", before: null, after: created }],
      });
    });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  revalidateInspections();
  return { ok: true, message: `取り込みました (${created} 件)。` };
}

/** 対象の担当 (電話をかける人) を決める (店長・本部・管理者)。assigneeId が空なら外す */
export async function assignInspectionCallers(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/inspections");
  await assertTables(back);
  const ids = [...new Set(formData.getAll("callIds").map(String))];
  if (!ids.length) fail(back, "担当を決める行を選んでください。");
  const assigneeId = str(formData, "assigneeId");
  let done = 0;
  await mutate((db) => {
    if (assigneeId && !db.users.some((u) => u.id === assigneeId && u.active)) fail(back, "担当者が見つかりません。");
    const now = nowIso();
    for (const id of ids) {
      const c = db.inspectionCalls.find((x) => x.id === id);
      if (!c) continue;
      if (!canManageInspectionStore(user, c.storeId)) fail(back, "担当を決められるのは、その店舗の店長・本部スタッフ・管理者です。");
      if ((c.assigneeId ?? "") === assigneeId) continue;
      const before = c.assigneeId ?? null;
      c.assigneeId = assigneeId || undefined;
      c.updatedBy = user.id;
      c.updatedAt = now;
      done++;
      addAudit(db, { userId: user.id, action: "update", entity: "inspection_call", entityId: c.id, entityLabel: c.name, summary: "点検電話の担当を変更", storeId: c.storeId, changes: [{ field: "assigneeId", before, after: assigneeId || null }] });
    }
  });
  revalidateInspections();
  redirect(withMsg(back, done ? `${done} 件の担当を${assigneeId ? "決めました" : "外しました"}。` : "変わった行はありません。"));
}

/* ------------------------------------------------------------------ */
/* 電話の記録                                                            */
/* ------------------------------------------------------------------ */

/** 電話をかけた人として選べるか (自分。店長・本部・管理者はほかの社員の分も記録できる) */
function callerOf(db: Database, user: User, call: InspectionCall, raw: string, back: string): string {
  if (!raw || raw === user.id) return user.id;
  if (!canManageInspectionStore(user, call.storeId)) fail(back, "ほかの人の電話を記録できるのは、その店舗の店長・本部スタッフ・管理者です。");
  if (!db.users.some((u) => u.id === raw && u.active)) fail(back, "電話をかけた人が見つかりません。");
  return raw;
}

/** 電話 1 回の結果を記録する (ワンタッチの結果のボタン) */
export async function recordInspectionCall(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const result = str(formData, "result");
  if (!isInspectionResult(result)) fail(back, "電話の結果を選んでください。");
  const note = str(formData, "note").slice(0, 1000);
  let label = "";
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を記録する権限がありません。");
    const by = callerOf(db, user, c, str(formData, "by"), back);
    const now = nowIso();
    const before = { status: c.status, lastResult: c.lastResult ?? null };
    const a: InspectionAttempt = { id: newId("ia"), at: now, by, result, ...(note ? { note } : {}), ...(str(formData, "phone") ? { phone: str(formData, "phone").slice(0, 30) } : {}), ...(by !== user.id ? { recordedBy: user.id } : {}) };
    c.attempts.push(a);
    if (c.status === "excluded") c.status = "todo";
    refreshCallState(c);
    c.updatedBy = user.id;
    c.updatedAt = now;
    label = c.name;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "inspection_call",
      entityId: c.id,
      entityLabel: c.name,
      summary: `点検の電話を記録: ${attemptText(a)}${by !== user.id ? ` (電話した人: ${db.users.find((u) => u.id === by)?.name ?? by})` : ""}`,
      storeId: c.storeId,
      changes: [
        { field: "attempts", before: null, after: attemptText(a) },
        { field: "status", before: before.status, after: c.status },
        { field: "lastResult", before: before.lastResult, after: c.lastResult ?? null },
      ],
    });
  });
  revalidateInspections(id);
  const next =
    result === "inspection"
      ? "続けて「点検の予定を入れる」で予定表に登録してください。"
      : result === "order"
        ? "続けて「問い合わせ・受注につなげる」で案件を登録してください。"
        : result === "no_answer"
          ? "「かけ直し」に入れました。"
          : "";
  const to = result === "inspection" ? `${callPath(id)}#book` : result === "order" ? `${callPath(id)}#case` : back;
  redirect(withMsg(to, `${label} 様: ${INSPECTION_RESULT[result].label}。${next}`));
}

/** 記録した電話 1 回を取り消す (記録した本人・その店舗の店長・本部・管理者) */
export async function removeInspectionAttempt(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const attemptId = str(formData, "attemptId");
  await mutate((db) => {
    const c = callOf(db, id, back);
    const a = c.attempts.find((x) => x.id === attemptId);
    if (!a) fail(back, "電話の記録が見つかりません。");
    const mine = a.by === user.id || a.recordedBy === user.id;
    if (!(mine && canRecordInspectionCall(user, c)) && !canManageInspectionStore(user, c.storeId)) fail(back, "電話の記録を取り消せるのは、記録した本人とその店舗の店長・本部スタッフ・管理者です。");
    const before = { status: c.status, lastResult: c.lastResult ?? null };
    c.attempts = c.attempts.filter((x) => x.id !== attemptId);
    refreshCallState(c);
    const now = nowIso();
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, {
      userId: user.id,
      action: "delete",
      entity: "inspection_call",
      entityId: c.id,
      entityLabel: c.name,
      summary: `点検の電話の記録を取り消し: ${attemptText(a)}`,
      storeId: c.storeId,
      changes: [
        { field: "attempts", before: attemptText(a), after: null },
        { field: "status", before: before.status, after: c.status },
        { field: "lastResult", before: before.lastResult, after: c.lastResult ?? null },
      ],
    });
  });
  revalidateInspections(id);
  redirect(withMsg(back, "電話の記録を取り消しました。"));
}

/** 対象外にする (理由が必要) / 対象に戻す / メモを保存する */
export async function setInspectionCallState(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const op = str(formData, "op");
  let msg = "";
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を変更する権限がありません。");
    const now = nowIso();
    const changes: AuditChange[] = [];
    if (op === "exclude") {
      const reason = str(formData, "reason").slice(0, 300);
      if (!reason) fail(back, "対象外にする理由を入力してください (例: 転居・お亡くなり・お断り)。");
      changes.push({ field: "status", before: c.status, after: "excluded" }, { field: "excludedReason", before: c.excludedReason ?? null, after: reason });
      c.status = "excluded";
      c.excludedReason = reason;
      msg = "対象外にしました。";
    } else if (op === "include") {
      const before = c.status;
      c.status = "todo";
      c.excludedReason = undefined;
      refreshCallState(c);
      changes.push({ field: "status", before, after: c.status });
      msg = "対象に戻しました。";
    } else if (op === "note") {
      const note = str(formData, "note").slice(0, 1000) || undefined;
      if ((c.note ?? "") === (note ?? "")) return;
      changes.push({ field: "note", before: c.note ?? null, after: note ?? null });
      c.note = note;
      msg = "メモを保存しました。";
    } else fail(back, "操作が分かりません。");
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "inspection_call", entityId: c.id, entityLabel: c.name, summary: op === "exclude" ? `点検電話の対象外にしました (${c.excludedReason})` : op === "include" ? "点検電話の対象に戻しました" : "点検電話のメモを変更", storeId: c.storeId, changes });
  });
  revalidateInspections(id);
  redirect(withMsg(back, msg || "変わったところはありません。"));
}

/* ------------------------------------------------------------------ */
/* 点検の予定・伺った                                                     */
/* ------------------------------------------------------------------ */

/** 予定表に先に入れた点検の予定を結び付ける (同じお客様の点検の予定) / 外す (eventId が空) */
export async function linkInspectionEvent(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const eventId = str(formData, "eventId");
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を変更する権限がありません。");
    if (eventId) {
      const e = db.schedule.find((x) => x.id === eventId);
      if (!e || e.kind !== "inspection") fail(back, "点検の予定が見つかりません。");
      if (!c.customerId || e.customerId !== c.customerId) fail(back, "このお客様の点検の予定ではありません。");
      const other = db.inspectionCalls.find((x) => x.id !== c.id && x.eventId === eventId);
      if (other) fail(back, "この予定はほかの点検電話の行に結び付いています。");
    }
    const before = c.eventId ?? null;
    if (before === (eventId || null)) return;
    c.eventId = eventId || undefined;
    c.visit = undefined;
    const now = nowIso();
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "inspection_call", entityId: c.id, entityLabel: c.name, summary: eventId ? "点検の予定を結び付けました" : "点検の予定との結び付けを外しました", storeId: c.storeId, changes: [{ field: "eventId", before, after: eventId || null }] });
  });
  revalidateInspections(id);
  revalidatePath("/attendance");
  redirect(withMsg(back, eventId ? "点検の予定を結び付けました。" : "点検の予定との結び付けを外しました (予定そのものは予定表に残ります)。"));
}

/**
 * 点検に伺えたか (予定の日が過ぎた点検)。missed = 伺えなかった (お客様のご都合・留守など。インセンティブに数えない) /
 * done = 伺った / clear = 記録を外す (予定の日が過ぎれば伺ったものとして数える = 点検電話の記録のない予定と同じ)
 */
export async function recordInspectionVisit(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const result = str(formData, "result");
  let msg = "";
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を変更する権限がありません。");
    const e = c.eventId ? db.schedule.find((x) => x.id === c.eventId) : undefined;
    if (!e) fail(back, "点検の予定がありません。先に点検の予定を入れてください。");
    const today = toDateKey(new Date());
    if (result !== "clear" && e.date > today) fail(back, "点検の日が来てから記録してください。");
    const before = c.visit ? c.visit.result : null;
    const now = nowIso();
    if (result === "clear") {
      c.visit = undefined;
      msg = "記録を外しました (予定の日が過ぎた点検は伺ったものとして数えます)。";
    } else if (result === "done" || result === "missed") {
      c.visit = { result, eventId: e.id, at: now, by: user.id, ...(str(formData, "note") ? { note: str(formData, "note").slice(0, 300) } : {}) };
      msg = result === "done" ? "伺ったと記録しました。" : "伺えなかったと記録しました (点検のインセンティブには数えません)。";
    } else fail(back, "伺えたかどうかを選んでください。");
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "inspection_call",
      entityId: c.id,
      entityLabel: c.name,
      summary: `点検 (${e.date.replaceAll("-", "/")}) ${result === "done" ? "伺った" : result === "missed" ? "伺えなかった" : "の記録を外した"}`,
      storeId: c.storeId,
      changes: [{ field: "visit", before, after: c.visit?.result ?? null }],
    });
  });
  revalidateInspections(id);
  revalidatePath("/attendance");
  redirect(withMsg(back, msg));
}

/* ------------------------------------------------------------------ */
/* 問い合わせ・受注                                                       */
/* ------------------------------------------------------------------ */

/** このお客様の問い合わせ・受注を結び付ける (record = inquiry:<ID> / order:<ID>。空なら外す) */
export async function linkInspectionCase(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), callPath(id));
  await assertTables(back);
  const raw = str(formData, "record");
  const [type, rid] = raw.split(":");
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を変更する権限がありません。");
    const before = { inquiryId: c.inquiryId ?? null, orderId: c.orderId ?? null };
    if (!raw) {
      c.inquiryId = undefined;
      c.orderId = undefined;
    } else if (type === "inquiry") {
      const inq = db.inquiries.find((x) => x.id === rid);
      if (!inq || !c.customerId || inq.customerId !== c.customerId) fail(back, "このお客様の問い合わせが見つかりません。");
      c.inquiryId = inq.id;
    } else if (type === "order") {
      const o = db.orders.find((x) => x.id === rid);
      if (!o || !c.customerId || o.customerId !== c.customerId) fail(back, "このお客様の受注が見つかりません。");
      c.orderId = o.id;
    } else fail(back, "結び付ける案件を選んでください。");
    if (before.inquiryId === (c.inquiryId ?? null) && before.orderId === (c.orderId ?? null)) return;
    const now = nowIso();
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "inspection_call",
      entityId: c.id,
      entityLabel: c.name,
      summary: raw ? "点検電話に案件を結び付けました" : "点検電話と案件の結び付けを外しました",
      storeId: c.storeId,
      changes: [
        { field: "inquiryId", before: before.inquiryId, after: c.inquiryId ?? null },
        { field: "orderId", before: before.orderId, after: c.orderId ?? null },
      ],
    });
  });
  revalidateInspections(id);
  redirect(withMsg(back, raw ? "案件を結び付けました。" : "案件との結び付けを外しました。"));
}

/**
 * 点検の電話から新しい問い合わせを登録する (受注につながったとき。媒体 = テレアポ (電話のご案内)・入口 = 電話)。
 * 登録したら点検電話の行に結び付け、問い合わせの画面へ (見積・受注はいつもの流れ)
 */
export async function createInquiryFromInspection(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "callId");
  const back = safeReturn(str(formData, "returnTo"), `${callPath(id)}#case`);
  await assertTables(back);
  const summary = str(formData, "summary").slice(0, 200);
  if (!summary) fail(back, "要件を入力してください (例: 網戸の張替え)。");
  const category = choice<ServiceCategory>(formData, "category", CATEGORY_LABEL, "tatami");
  const inqId = newId("inq");
  let number = "";
  await mutate((db) => {
    const c = callOf(db, id, back);
    if (!canRecordInspectionCall(user, c)) fail(back, "この店舗の点検電話を変更する権限がありません。");
    if (!canEditCaseStore(user, c.storeId)) fail(back, "この店舗の案件を登録する権限がありません。");
    const cust = c.customerId ? db.customers.find((x) => x.id === c.customerId) : undefined;
    if (!cust) fail(back, "お客様の登録に結び付いていない行です。先に顧客を登録してから、問い合わせを登録してください。");
    const now = nowIso();
    number = nextNumber(db, "INQ", db.inquiries, toDateKey(new Date()));
    const inq: Inquiry = {
      id: inqId,
      number,
      customerId: cust.id,
      contactName: cust.name,
      contactPhone: cust.phone || undefined,
      channel: "phone",
      storeId: c.storeId,
      category,
      summary,
      detail: [str(formData, "detail").slice(0, 3000), "点検の電話から登録"].filter(Boolean).join("\n"),
      status: "new",
      assignedUserId: user.id,
      receivedAt: now,
      createdBy: user.id,
      updatedAt: now,
      media: "teleapo",
      sourceRef: `inspection:${c.id}`,
    };
    db.inquiries.push(inq);
    db.commLogs.push({ id: newId("cl"), customerId: cust.id, storeId: c.storeId, channel: "phone", direction: "outbound", subject: summary, body: inq.detail || summary, at: now, userId: user.id, relatedType: "inquiry", relatedId: inqId });
    addAudit(db, { userId: user.id, action: "create", entity: "inquiry", entityId: inqId, entityLabel: number, summary: `点検の電話から問い合わせを登録 (${cust.name} / ${summary} / 媒体: テレアポ)`, storeId: c.storeId });
    const before = c.inquiryId ?? null;
    c.inquiryId = inqId;
    c.updatedBy = user.id;
    c.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "inspection_call", entityId: c.id, entityLabel: c.name, summary: `点検の電話から問い合わせ ${number} を登録`, storeId: c.storeId, changes: [{ field: "inquiryId", before, after: inqId }] });
  });
  revalidateInspections(id);
  revalidatePath("/inquiries");
  redirect(withMsg(`/inquiries/${inqId}`, `問い合わせ ${number} を登録しました (点検電話に結び付けました)。`));
}

/* ------------------------------------------------------------------ */
/* 案内の文                                                              */
/* ------------------------------------------------------------------ */

/** トークマニュアル・点検ルール・留守電のメッセージ・気になる所の言葉 (本部・管理者)。reset = 1 で初めの内容に戻す */
export async function saveInspectionGuide(formData: FormData) {
  const user = await requireActionUser();
  const back = "/inspections?tab=guide";
  if (!canManageInspectionCampaigns(user)) fail(back, "案内の文は本部スタッフ・管理者が変更できます。");
  const reset = str(formData, "reset") === "1";
  await mutate((db) => {
    const row = db.settings.find((s) => s.id === INSPECTION_GUIDE_ID);
    const before = (row?.value ?? null) as InspectionGuide | null;
    const keys = Object.keys(DEFAULT_INSPECTION_GUIDE) as (keyof InspectionGuide)[];
    const value: Partial<InspectionGuide> = {};
    if (!reset) for (const k of keys) value[k] = String(formData.get(k) ?? "").replace(/\r\n/g, "\n").trim().slice(0, 4000);
    const now = nowIso();
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: INSPECTION_GUIDE_ID, value, updatedBy: user.id, updatedAt: now });
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: INSPECTION_GUIDE_ID,
      entityLabel: "点検電話の案内",
      summary: reset ? "点検電話の案内を初めの内容に戻しました" : "点検電話の案内 (トークマニュアル・点検ルール) を変更",
      changes: keys.filter((k) => (before?.[k] ?? "") !== (value[k] ?? "")).map((k) => ({ field: k, before: before?.[k] ?? null, after: value[k] ?? null })),
    });
  });
  revalidateInspections();
  redirect(withMsg(back, reset ? "初めの内容に戻しました。" : "案内を保存しました。"));
}
