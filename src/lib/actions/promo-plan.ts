"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { AuditChange, Database } from "@/lib/db/types";
import { canEditPromoPlanStore, canManagePromoPlan, canMarkPromoDistributed } from "@/lib/auth/permissions";
import { removeObjects } from "@/lib/storage";
import { toDateKey } from "@/lib/format";
import { promoKpiSettings } from "@/lib/ops-reports/promo-products";
import {
  type MediumPrice,
  type PlanAreaCopies,
  type PlanLine,
  type PromoAlloc,
  type PromoBudget,
  type PromoMedium,
  type PromoVendor,
  type ResponseArea,
  type VendorArea,
  PROMO_ALLOC_LABEL,
  PROMO_AREAS_ID,
  PROMO_INDIVIDUAL_ID,
  PROMO_MEDIA,
  PROMO_MEDIUM_LABEL,
  PROMO_PLAN_IMPORT_ID,
  PROMO_REACTION_FORECAST_ID,
  PROMO_TOWNS_ID,
  PROMO_VENDORS_ID,
  areaIdOf,
  fyRange,
  lineCopies,
  planId,
  readAreas,
  readForecast,
  readImportState,
  readIndividual,
  readPlan,
  readTowns,
  readVendorAreas,
  readVendors,
  vendorAreaIdOf,
  vendorAreasId,
  vendorIdOf,
  writeSetting,
} from "@/lib/promo-plan/model";
import { pasteGrid, responseAreaRows, townListField, vendorAreaRows } from "@/lib/promo-plan/paste";
import { parseAliases, parseTownList, splitAreaLabel, townKey } from "@/lib/promo-plan/towns";
import { applyPromoWorkbook, planPromoWorkbook, planSummary } from "@/lib/promo-plan/workbook";
import { readImportFiles } from "@/lib/promo-plan/import-files";
import { VENDOR_FILE_MAX, isVendorWorkbookName, readVendorBytes } from "@/lib/promo-plan/vendor-read";
import { VENDOR_FILE_LABEL, roundCopies, type VendorFileRead } from "@/lib/promo-plan/vendor-files";
import { lineAreasFromFiles, mergeVendorAreas, newVendorOfKind, vendorOfKind } from "@/lib/promo-plan/vendor-apply";
import { stageLineFile } from "@/lib/promo-plan/line-stage";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

const PAGE = "/promotions";
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
const backOf = (fd: FormData, fallback: string) => safeReturn(str(fd, "returnTo"), fallback);
const fyOf = (fd: FormData) => {
  const n = Number(str(fd, "fy"));
  return Number.isInteger(n) && n >= 2015 && n <= 2100 ? n : 0;
};
const storeLabel = (db: Pick<Database, "stores">, id: string) => db.stores.find((s) => s.id === id)?.shortName ?? id;

/** 数の欄 (空 = なし。読めない値・負の値は断る) */
function optNumber(raw: string, label: string, back: string, opts: { int?: boolean } = {}): number | undefined {
  const t = raw.normalize("NFKC").replace(/[,，円枚件\s]/g, "");
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) fail(back, `${label}「${raw.trim()}」は 0 以上の数で入力してください。`);
  return opts.int ? Math.round(n) : n;
}

function done(path: string, back: string, msg: string): never {
  revalidatePath(path);
  redirect(withMsg(back, msg));
}

/* ---------------- 個人件数売上の目標 ---------------- */

/** 目標の件数 (月ごと)・目標の客単価・前年実績の件数 (スプレッドシートの値を直すとき) を保存する */
export async function saveIndividualTargets(formData: FormData) {
  const user = await requireActionUser();
  const back = `${backOf(formData, `${PAGE}?tab=individual`)}`;
  const fy = fyOf(formData);
  const storeId = str(formData, "storeId");
  if (!fy) fail(back, "年度が分かりません。");
  if (!canEditPromoPlanStore(user, storeId)) fail(back, "この店舗の目標を変える権限がありません。");
  const months = formData.getAll("months").map(String).filter((m) => /^\d{4}-\d{2}$/.test(m)).slice(0, 12);
  const unitTarget = optNumber(str(formData, "unitTarget"), "目標の客単価", back, { int: true });
  let changed = 0;
  await mutate((db) => {
    if (!db.stores.some((s) => s.id === storeId)) fail(back, "店舗が見つかりません。");
    const all = readIndividual(db);
    const year = (all[String(fy)] ??= {});
    const before = year[storeId] ?? { months: {} };
    const next = { unitTarget, unitPrior: before.unitPrior, months: { ...before.months }, manual: true };
    const changes: AuditChange[] = [];
    if (before.unitTarget !== unitTarget) changes.push({ field: "目標の客単価", before: before.unitTarget ?? "", after: unitTarget ?? "" });
    for (const m of months) {
      const target = optNumber(str(formData, `t_${m}`), `${Number(m.slice(5))}月の目標`, back, { int: true });
      const prior = formData.has(`p_${m}`) ? optNumber(str(formData, `p_${m}`), `${Number(m.slice(5))}月の前年実績`, back, { int: true }) : before.months[m]?.prior;
      const old = before.months[m] ?? {};
      if (old.target !== target) changes.push({ field: `${Number(m.slice(5))}月 目標の件数`, before: old.target ?? "", after: target ?? "" });
      if (old.prior !== prior) changes.push({ field: `${Number(m.slice(5))}月 前年実績の件数`, before: old.prior ?? "", after: prior ?? "" });
      if (target === undefined && prior === undefined) delete next.months[m];
      else next.months[m] = { target, prior };
    }
    changed = changes.length;
    if (!changed) return;
    year[storeId] = next;
    const now = nowIso();
    writeSetting(db, PROMO_INDIVIDUAL_ID, { years: all }, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: PROMO_INDIVIDUAL_ID, entityLabel: "個人件数売上の目標", summary: `個人件数売上の目標を変更 (${fy}年度・${storeLabel(db, storeId)})`, storeId, changes });
  });
  done(PAGE, back, changed ? "目標を保存しました。" : "目標は変わっていません。");
}

/* ---------------- 年間チラシ計画: 予算 ---------------- */

export async function savePlanBudget(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=plan`);
  const fy = fyOf(formData);
  if (!fy) fail(back, "年度が分かりません。");
  if (!canManagePromoPlan(user)) fail(back, "予算・配分・単価を変える権限がありません (本部スタッフ・管理者)。");
  await mutate((db) => {
    const plan = readPlan(db, fy);
    const before = plan.budget;
    const stores = db.stores.filter((s) => s.kind !== "hq");
    const next: PromoBudget = { stores: {}, prices: {}, max: { ...before.max }, note: str(formData, "note").slice(0, 300) || undefined, source: "screen" };
    next.totalCopies = optNumber(str(formData, "totalCopies"), "按分予算の部数", back, { int: true });
    for (const s of stores) {
      const v = optNumber(str(formData, `alloc_${s.id}`), `${s.shortName} の配分部数`, back, { int: true });
      if (v !== undefined) next.stores[s.id] = v;
      const row: Partial<Record<PromoMedium, number>> = {};
      for (const m of PROMO_MEDIA) {
        if (!formData.has(`max_${s.id}_${m}`)) continue;
        const x = optNumber(str(formData, `max_${s.id}_${m}`), `${s.shortName} の${PROMO_MEDIUM_LABEL[m]}の最大部数`, back, { int: true });
        if (x !== undefined) row[m] = x;
      }
      if (Object.keys(row).length || formData.has(`max_${s.id}_posting`)) next.max[s.id] = row;
    }
    for (const m of PROMO_MEDIA) {
      const p: MediumPrice = { print: optNumber(str(formData, `print_${m}`), `${PROMO_MEDIUM_LABEL[m]}の印刷費`, back), delivery: optNumber(str(formData, `delivery_${m}`), `${PROMO_MEDIUM_LABEL[m]}の配布・折込の費用`, back) };
      if (p.print !== undefined || p.delivery !== undefined) next.prices[m] = p;
    }
    const changes: AuditChange[] = [];
    if (before.totalCopies !== next.totalCopies) changes.push({ field: "按分予算の部数", before: before.totalCopies ?? "", after: next.totalCopies ?? "" });
    for (const s of stores) if (before.stores[s.id] !== next.stores[s.id]) changes.push({ field: `${s.shortName} の配分部数`, before: before.stores[s.id] ?? "", after: next.stores[s.id] ?? "" });
    for (const m of PROMO_MEDIA) {
      const a = before.prices[m] ?? {};
      const b = next.prices[m] ?? {};
      if (a.print !== b.print) changes.push({ field: `${PROMO_MEDIUM_LABEL[m]} 印刷費 (1 部)`, before: a.print ?? "", after: b.print ?? "" });
      if (a.delivery !== b.delivery) changes.push({ field: `${PROMO_MEDIUM_LABEL[m]} 配布・折込 (1 部)`, before: a.delivery ?? "", after: b.delivery ?? "" });
    }
    if (JSON.stringify(before.max) !== JSON.stringify(next.max)) changes.push({ field: "配布できる最大の部数", before: JSON.stringify(before.max), after: JSON.stringify(next.max) });
    if ((before.note ?? "") !== (next.note ?? "")) changes.push({ field: "メモ", before: before.note ?? "", after: next.note ?? "" });
    const now = nowIso();
    writeSetting(db, planId(fy), { budget: next, lines: plan.lines }, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: planId(fy), entityLabel: `年間チラシ計画 (${fy}年度)`, summary: `${fy}年度のチラシの予算・配分・単価を変更`, changes });
  });
  done(PAGE, back, "予算・配分・単価を保存しました。");
}

/* ---------------- 年間チラシ計画: 行 ---------------- */

function readAreaCopies(formData: FormData, vendorAreas: VendorArea[], back: string): PlanAreaCopies[] {
  const out: PlanAreaCopies[] = [];
  for (const a of vendorAreas) {
    const v = optNumber(str(formData, `va_${a.id}`), `「${a.name}」の部数`, back, { int: true });
    if (v) out.push({ vendorAreaId: a.id, name: a.name, copies: v });
  }
  for (const r of pasteGrid(str(formData, "freeAreas"))) {
    const name = (r[0] ?? "").trim();
    if (!name) continue;
    const c = optNumber(r[r.length - 1] ?? "", `「${name}」の部数`, back, { int: true });
    if (r.length < 2 || c === undefined) fail(back, `エリアの行「${r.join(",")}」は「エリアの名前, 部数」の形で入力してください。`);
    if (c) out.push({ name: name.slice(0, 80), copies: c });
  }
  return out;
}

const LINE_FIELDS: { key: keyof PlanLine; label: string }[] = [
  { key: "storeId", label: "店舗" },
  { key: "date", label: "配布日" },
  { key: "medium", label: "種類" },
  { key: "vendorId", label: "業者" },
  { key: "content", label: "チラシの内容" },
  { key: "alloc", label: "按分 / 店舗別" },
  { key: "copies", label: "部数" },
  { key: "note", label: "メモ" },
];

function lineChanges(db: Database, before: Partial<PlanLine>, after: PlanLine): AuditChange[] {
  const vendors = new Map(readVendors(db).map((v) => [v.id, v.name]));
  const show = (k: keyof PlanLine, v: unknown) => (k === "storeId" ? storeLabel(db, String(v ?? "")) : k === "medium" ? PROMO_MEDIUM_LABEL[v as PromoMedium] ?? "" : k === "alloc" ? PROMO_ALLOC_LABEL[v as PromoAlloc] ?? "" : k === "vendorId" ? vendors.get(String(v ?? "")) ?? "" : v ?? "");
  const out: AuditChange[] = [];
  for (const f of LINE_FIELDS) if (JSON.stringify(before[f.key] ?? "") !== JSON.stringify(after[f.key] ?? "")) out.push({ field: f.label, before: show(f.key, before[f.key]), after: show(f.key, after[f.key]) });
  const fmt = (a?: PlanAreaCopies[]) => (a ?? []).map((x) => `${x.name} ${x.copies}`).join(" / ");
  if (fmt(before.areas) !== fmt(after.areas)) out.push({ field: "発注エリアごとの部数", before: fmt(before.areas), after: fmt(after.areas) });
  return out;
}

/** 計画の行を登録・変更する (店長は自店舗。発注済みの行は本部スタッフ・管理者だけが変えられる) */
export async function savePlanLine(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=plan&pfy=${fy}`);
  const form = `/promotions/plan/line?${new URLSearchParams({ fy: String(fy), ...(str(formData, "id") ? { id: str(formData, "id") } : {}), returnTo: back }).toString()}`;
  if (!fy) fail(back, "年度が分かりません。");
  const id = str(formData, "id");
  const storeId = str(formData, "storeId");
  const date = str(formData, "date");
  const medium = (PROMO_MEDIA as string[]).includes(str(formData, "medium")) ? (str(formData, "medium") as PromoMedium) : "other";
  const alloc: PromoAlloc = str(formData, "alloc") === "store" ? "store" : "shared";
  const content = str(formData, "content").slice(0, 60);
  const note = str(formData, "note").slice(0, 300) || undefined;
  /** 「部数表のファイルから読み込む」で入れた部数のとき、そのファイルの名前 */
  const stagedNames = str(formData, "stagedFiles").split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 10);
  if (!isDate(date)) fail(form, "配布日を入力してください。");
  let saved = "";
  await mutate((db) => {
    const range = fyRange(fy, promoKpiSettings(db).fyStartMonth);
    if (date < range.from || date > range.to) fail(form, `${fy}年度 (${range.from.replaceAll("-", "/")}〜${range.to.replaceAll("-", "/")}) の日付を入力してください。`);
    if (!db.stores.some((s) => s.id === storeId && s.kind !== "hq")) fail(form, "店舗を選んでください。");
    if (!canEditPromoPlanStore(user, storeId)) fail(form, "この店舗の計画を変える権限がありません。");
    const plan = readPlan(db, fy);
    const vendors = readVendors(db);
    const vendorId = str(formData, "vendorId");
    if (vendorId && !vendors.some((v) => v.id === vendorId)) fail(form, "業者が見つかりません。");
    const areas = readAreaCopies(formData, vendorId ? readVendorAreas(db, vendorId) : [], form);
    const copies = areas.length ? areas.reduce((a, x) => a + x.copies, 0) : optNumber(str(formData, "copies"), "部数", form, { int: true }) ?? 0;
    if (!copies) fail(form, "部数を入力してください (発注エリアごとに入れたときはその合計)。");
    const now = nowIso();
    const old = id ? plan.lines.find((l) => l.id === id) : undefined;
    if (id && !old) fail(back, "計画の行が見つかりません (ほかの人が削除した可能性があります)。");
    if (old && !canEditPromoPlanStore(user, old.storeId)) fail(back, "この行を変える権限がありません。");
    if (old?.ordered && !canManagePromoPlan(user)) fail(form, "業者に発注した行は本部スタッフ・管理者だけが変えられます。");
    const line: PlanLine = {
      id: old?.id ?? newId("pl"),
      storeId,
      date,
      dateText: old && old.date === date ? old.dateText : undefined,
      medium,
      vendorId: vendorId || undefined,
      content,
      alloc,
      copies,
      areas,
      note,
      ordered: old?.ordered,
      distributed: old?.distributed,
      areaFiles: stagedNames.length && areas.length ? { names: stagedNames, by: user.id, at: now } : old?.areaFiles && JSON.stringify(old.areas) === JSON.stringify(areas) ? old.areaFiles : undefined,
      source: old?.source ?? "screen",
      createdBy: old?.createdBy ?? user.id,
      createdAt: old?.createdAt ?? now,
      updatedBy: user.id,
      updatedAt: now,
    };
    const changes = lineChanges(db, old ?? {}, line);
    if (old && !changes.length) {
      saved = "変わっていません";
      return;
    }
    const lines = old ? plan.lines.map((l) => (l.id === old.id ? line : l)) : [...plan.lines, line];
    writeSetting(db, planId(fy), { budget: plan.budget, lines }, user.id, now);
    addAudit(db, { userId: user.id, action: old ? "update" : "create", entity: "settings", entityId: planId(fy), entityLabel: `年間チラシ計画 (${fy}年度)`, summary: `${old ? "計画の行を変更" : "計画の行を登録"} (${storeLabel(db, storeId)} ${date.replaceAll("-", "/")} ${PROMO_MEDIUM_LABEL[medium]} ${content} ${lineCopies(line)}部)`, storeId, changes });
    saved = old ? "変更しました" : "登録しました";
  });
  done(PAGE, back, saved === "変わっていません" ? "計画の行は変わっていません。" : `計画の行を${saved}。`);
}

export async function deletePlanLine(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=plan&pfy=${fy}`);
  const id = str(formData, "id");
  await mutate((db) => {
    const plan = readPlan(db, fy);
    const l = plan.lines.find((x) => x.id === id);
    if (!l) fail(back, "計画の行が見つかりません。");
    if (!canEditPromoPlanStore(user, l.storeId)) fail(back, "この行を削除する権限がありません。");
    if ((l.ordered || l.distributed) && !canManagePromoPlan(user)) fail(back, "発注済み・配布済みの行は本部スタッフ・管理者だけが削除できます。");
    const now = nowIso();
    writeSetting(db, planId(fy), { budget: plan.budget, lines: plan.lines.filter((x) => x.id !== id) }, user.id, now);
    addAudit(db, { userId: user.id, action: "delete", entity: "settings", entityId: planId(fy), entityLabel: `年間チラシ計画 (${fy}年度)`, summary: `計画の行を削除 (${storeLabel(db, l.storeId)} ${l.date.replaceAll("-", "/")} ${PROMO_MEDIUM_LABEL[l.medium]} ${l.content} ${lineCopies(l)}部)`, storeId: l.storeId, changes: lineChanges(db, l, { ...l, copies: 0, areas: [], content: "(削除)" }) });
  });
  done(PAGE, back, "計画の行を削除しました。");
}

/** 業者に発注した (or 取り消す)。lineIds = 発注の表の行 */
export async function markPlanOrdered(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=orders&pfy=${fy}`);
  if (!canManagePromoPlan(user)) fail(back, "発注の記録は本部スタッフ・管理者だけができます。");
  const undo = str(formData, "undo") === "1";
  const ids = new Set(formData.getAll("lineIds").map(String));
  let n = 0;
  await mutate((db) => {
    const plan = readPlan(db, fy);
    const now = nowIso();
    const changes: AuditChange[] = [];
    const lines = plan.lines.map((l) => {
      if (!ids.has(l.id) || Boolean(l.ordered) !== undo) return l;
      n++;
      changes.push({ field: `${storeLabel(db, l.storeId)} ${l.date.replaceAll("-", "/")} ${l.content} (${lineCopies(l)}部)`, before: undo ? "発注済み" : "未発注", after: undo ? "未発注" : "発注済み" });
      return { ...l, ordered: undo ? undefined : { by: user.id, at: now } };
    });
    if (!n) return;
    writeSetting(db, planId(fy), { budget: plan.budget, lines }, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: planId(fy), entityLabel: `年間チラシ計画 (${fy}年度)`, summary: undo ? `業者への発注の記録を取り消し (${n} 行)` : `業者に発注 (${n} 行)`, changes });
  });
  done(PAGE, back, n ? (undo ? `発注の記録を取り消しました (${n} 行)。` : `発注済みにしました (${n} 行)。`) : "変わった行はありません。");
}

/** 配布が済んだ (町別反応率の実績になる) / 取り消す */
export async function markPlanDistributed(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=plan&pfy=${fy}`);
  const undo = str(formData, "undo") === "1";
  const ids = new Set(formData.getAll("lineIds").map(String));
  let n = 0;
  await mutate((db) => {
    const plan = readPlan(db, fy);
    const now = nowIso();
    const changes: AuditChange[] = [];
    const lines = plan.lines.map((l) => {
      if (!ids.has(l.id) || Boolean(l.distributed) !== undo) return l;
      if (!canMarkPromoDistributed(user, l.storeId)) fail(back, `${storeLabel(db, l.storeId)} の行を変える権限がありません。`);
      if (!undo && l.date > toDateKey(new Date())) fail(back, `${l.date.replaceAll("-", "/")} の行はまだ配布日になっていません。`);
      n++;
      changes.push({ field: `${storeLabel(db, l.storeId)} ${l.date.replaceAll("-", "/")} ${l.content} (${lineCopies(l)}部)`, before: undo ? "配布済み" : "未配布", after: undo ? "未配布" : "配布済み" });
      return { ...l, distributed: undo ? undefined : { by: user.id, at: now } };
    });
    if (!n) return;
    writeSetting(db, planId(fy), { budget: plan.budget, lines }, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: planId(fy), entityLabel: `年間チラシ計画 (${fy}年度)`, summary: undo ? `配布済みの記録を取り消し (${n} 行)` : `配布済み (${n} 行)`, changes });
  });
  done(PAGE, back, n ? (undo ? `配布済みの記録を取り消しました (${n} 行)。` : `配布済みにしました (${n} 行)。町別反応率の実績に入ります。`) : "変わった行はありません。");
}

/* ---------------- 町別反応率: 予測反応率 ---------------- */

export async function saveForecastRates(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=reaction&pfy=${fy}`);
  const storeId = str(formData, "storeId");
  if (!fy) fail(back, "年度が分かりません。");
  if (!canEditPromoPlanStore(user, storeId)) fail(back, "この店舗の予測反応率を変える権限がありません。");
  let n = 0;
  await mutate((db) => {
    const areas = readAreas(db).filter((a) => a.storeId === storeId);
    const all = readForecast(db);
    const cur = { ...(all[String(fy)] ?? {}) };
    const changes: AuditChange[] = [];
    for (const a of areas) {
      if (!formData.has(`r_${a.id}`)) continue;
      const v = optNumber(str(formData, `r_${a.id}`).replace(/%$/, ""), `「${a.name}」の予測反応率`, back);
      if (v !== undefined && v > 100) fail(back, `「${a.name}」の予測反応率は 100 以下で入力してください。`);
      if (cur[a.id] === v) continue;
      changes.push({ field: `${a.name} の予測反応率`, before: cur[a.id] ?? "(前年の実績)", after: v ?? "(前年の実績)" });
      if (v === undefined) delete cur[a.id];
      else cur[a.id] = v;
    }
    n = changes.length;
    if (!n) return;
    all[String(fy)] = cur;
    writeSetting(db, PROMO_REACTION_FORECAST_ID, { years: all }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: PROMO_REACTION_FORECAST_ID, entityLabel: "町別反応率の予測", summary: `${fy}年度の予測反応率を変更 (${storeLabel(db, storeId)}・${n} 件)`, storeId, changes });
  });
  done(PAGE, back, n ? `予測反応率を保存しました (${n} 件)。` : "予測反応率は変わっていません。");
}

/* ---------------- エリア設定 ---------------- */

function requireManager(user: Awaited<ReturnType<typeof requireActionUser>>, back: string) {
  if (!canManagePromoPlan(user)) fail(back, "エリアの設定は本部スタッフ・管理者だけが変えられます。");
}

/** 町名の一覧 (世帯数) と書き方の読み替え */
export async function saveTowns(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const towns = parseTownList(str(formData, "towns"));
  const { aliases, errors } = parseAliases(str(formData, "aliases"));
  if (errors.length) fail(back, errors.slice(0, 3).join(" "));
  await mutate((db) => {
    const before = readTowns(db);
    const now = nowIso();
    writeSetting(db, PROMO_TOWNS_ID, { towns, aliases }, user.id, now);
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: PROMO_TOWNS_ID,
      entityLabel: "町名の一覧",
      summary: `町名の一覧を変更 (町名 ${towns.length} 件・読み替え ${aliases.length} 件)`,
      changes: [
        { field: "町名 (世帯数)", before: `${before.towns.length} 件`, after: `${towns.length} 件` },
        { field: "読み替え", before: before.aliases.map((a) => `${a.from}=${a.to}`).join(" / "), after: aliases.map((a) => `${a.from}=${a.to}`).join(" / ") },
      ],
    });
  });
  done(PAGE, back, "町名の一覧を保存しました。");
}

/** 反応率エリアの登録・変更 */
export async function saveResponseArea(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const id = str(formData, "id");
  const storeId = str(formData, "storeId");
  const name = str(formData, "name").slice(0, 200);
  if (!name) fail(back, "エリアの名前を入力してください。");
  await mutate((db) => {
    if (!db.stores.some((s) => s.id === storeId && s.kind !== "hq")) fail(back, "店舗を選んでください。");
    const areas = readAreas(db);
    const old = id ? areas.find((a) => a.id === id) : undefined;
    if (id && !old) fail(back, "エリアが見つかりません。");
    const townsText = str(formData, "towns");
    const split = townsText ? { towns: townListField(townsText), exclude: townListField(str(formData, "exclude")), review: [] as string[] } : splitAreaLabel(name);
    const area: ResponseArea = {
      id: old?.id ?? areaIdOf(storeId, name),
      storeId,
      name,
      towns: split.towns,
      exclude: townsText ? split.exclude : split.exclude,
      review: townsText ? [] : split.review,
      group: old?.group,
      order: old?.order ?? (areas.filter((a) => a.storeId === storeId).reduce((m, a) => Math.max(m, a.order), -1) + 1),
      note: str(formData, "note").slice(0, 300) || undefined,
    };
    if (!old && areas.some((a) => a.id === area.id)) fail(back, `${storeLabel(db, storeId)} に同じ名前のエリアがあります。`);
    if (!area.towns.length) fail(back, "エリアの町名を入力してください。");
    const next = old ? areas.map((a) => (a.id === old.id ? area : a)) : [...areas, area];
    writeSetting(db, PROMO_AREAS_ID, { areas: next }, user.id, nowIso());
    addAudit(db, {
      userId: user.id,
      action: old ? "update" : "create",
      entity: "settings",
      entityId: PROMO_AREAS_ID,
      entityLabel: "反応率エリア",
      summary: `${old ? "反応率エリアを変更" : "反応率エリアを登録"} (${storeLabel(db, storeId)} ${name})`,
      storeId,
      changes: [
        { field: "名前", before: old?.name ?? "", after: name },
        { field: "町名", before: (old?.towns ?? []).join("・"), after: area.towns.join("・") },
        { field: "除く町名", before: (old?.exclude ?? []).join("・"), after: area.exclude.join("・") },
      ],
    });
  });
  done(PAGE, back, "反応率エリアを保存しました。");
}

export async function deleteResponseArea(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const id = str(formData, "id");
  await mutate((db) => {
    const areas = readAreas(db);
    const a = areas.find((x) => x.id === id);
    if (!a) fail(back, "エリアが見つかりません。");
    writeSetting(db, PROMO_AREAS_ID, { areas: areas.filter((x) => x.id !== id) }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "delete", entity: "settings", entityId: PROMO_AREAS_ID, entityLabel: "反応率エリア", summary: `反応率エリアを削除 (${storeLabel(db, a.storeId)} ${a.name})`, storeId: a.storeId, changes: [{ field: "町名", before: a.towns.join("・"), after: "(削除)" }] });
  });
  done(PAGE, back, "反応率エリアを削除しました (過去の年の値は残ります)。");
}

/** どのエリアにも入らない町名をエリアに足す */
export async function addTownToArea(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const id = str(formData, "areaId");
  const town = townKey(str(formData, "town"));
  if (!town) fail(back, "町名がありません。");
  await mutate((db) => {
    const areas = readAreas(db);
    const a = areas.find((x) => x.id === id);
    if (!a) fail(back, "エリアを選んでください。");
    if (a.towns.includes(town)) return;
    const next = areas.map((x) => (x.id === id ? { ...x, towns: [...x.towns, town] } : x));
    writeSetting(db, PROMO_AREAS_ID, { areas: next }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: PROMO_AREAS_ID, entityLabel: "反応率エリア", summary: `反応率エリアに町名を追加 (${storeLabel(db, a.storeId)} ${a.name} ← ${town})`, storeId: a.storeId, changes: [{ field: "町名", before: a.towns.join("・"), after: [...a.towns, town].join("・") }] });
  });
  done(PAGE, back, `「${town}」をエリアに入れました。`);
}

/** 反応率エリアの貼り付け (1 行 1 エリア) */
export async function importResponseAreas(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const storeId = str(formData, "storeId");
  const rows = responseAreaRows(str(formData, "text"));
  if (!rows.length) fail(back, "貼り付けた行がありません。");
  let added = 0;
  let updated = 0;
  await mutate((db) => {
    if (!db.stores.some((s) => s.id === storeId && s.kind !== "hq")) fail(back, "店舗を選んでください。");
    const areas = readAreas(db);
    let order = areas.filter((a) => a.storeId === storeId).reduce((m, a) => Math.max(m, a.order), -1) + 1;
    for (const r of rows) {
      const id = areaIdOf(storeId, r.name);
      const i = areas.findIndex((a) => a.id === id);
      if (i >= 0) {
        areas[i] = { ...areas[i], towns: r.towns, exclude: r.exclude, review: r.review };
        updated++;
      } else {
        areas.push({ id, storeId, name: r.name, towns: r.towns, exclude: r.exclude, review: r.review, order: order++ });
        added++;
      }
    }
    writeSetting(db, PROMO_AREAS_ID, { areas }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: PROMO_AREAS_ID, entityLabel: "反応率エリア", summary: `反応率エリアの貼り付け (${storeLabel(db, storeId)}・新しく ${added} 件・更新 ${updated} 件)`, storeId, changes: [{ field: "エリア", before: "", after: rows.map((r) => r.name).join(" / ").slice(0, 500) }] });
  });
  done(PAGE, back, `反応率エリアを登録しました (新しく ${added} 件・更新 ${updated} 件)。`);
}

/** 業者の登録・変更 */
export async function saveVendor(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const id = str(formData, "id");
  const name = str(formData, "name").slice(0, 60);
  const medium = (PROMO_MEDIA as string[]).includes(str(formData, "medium")) ? (str(formData, "medium") as PromoMedium) : "other";
  if (!name) fail(back, "業者の名前を入力してください。");
  await mutate((db) => {
    const vendors = readVendors(db);
    const old = id ? vendors.find((v) => v.id === id) : undefined;
    if (id && !old) fail(back, "業者が見つかりません。");
    const v: PromoVendor = { id: old?.id ?? vendorIdOf(name), name, medium, note: str(formData, "note").slice(0, 300) || undefined };
    if (!old && vendors.some((x) => x.id === v.id)) fail(back, "同じ名前の業者があります。");
    const next = old ? vendors.map((x) => (x.id === old.id ? v : x)) : [...vendors, v];
    writeSetting(db, PROMO_VENDORS_ID, { vendors: next }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: old ? "update" : "create", entity: "settings", entityId: PROMO_VENDORS_ID, entityLabel: "配布の業者", summary: `${old ? "業者を変更" : "業者を登録"} (${name})`, changes: [{ field: "業者", before: old ? `${old.name} (${PROMO_MEDIUM_LABEL[old.medium]})` : "", after: `${name} (${PROMO_MEDIUM_LABEL[medium]})` }] });
  });
  done(PAGE, back, "業者を保存しました。");
}

export async function deleteVendor(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const id = str(formData, "id");
  await mutate((db) => {
    const vendors = readVendors(db);
    const v = vendors.find((x) => x.id === id);
    if (!v) fail(back, "業者が見つかりません。");
    const used = db.settings.some((s) => s.id.startsWith("promo_plan:") && readPlan(db, Number(s.id.slice(11))).lines.some((l) => l.vendorId === id));
    if (used) fail(back, `「${v.name}」は年間チラシ計画の行で使っています。行の業者を変えてから削除してください。`);
    writeSetting(db, PROMO_VENDORS_ID, { vendors: vendors.filter((x) => x.id !== id) }, user.id, nowIso());
    db.settings = db.settings.filter((s) => s.id !== vendorAreasId(id));
    addAudit(db, { userId: user.id, action: "delete", entity: "settings", entityId: PROMO_VENDORS_ID, entityLabel: "配布の業者", summary: `業者を削除 (${v.name})`, changes: [{ field: "業者", before: v.name, after: "(削除)" }] });
  });
  done(PAGE, back, "業者を削除しました。");
}

/** 業者の区域表 (発注エリア) の貼り付け。mode = replace (置き換え) / add (足す・同じ名前は更新) */
export async function importVendorAreas(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const vendorId = str(formData, "vendorId");
  const mode = str(formData, "mode") === "replace" ? "replace" : "add";
  const { rows, errors } = vendorAreaRows(pasteGrid(str(formData, "text")));
  if (!rows.length) fail(back, "区域表の行がありません (エリア名と世帯数の列を貼り付けてください)。");
  let added = 0;
  let updated = 0;
  await mutate((db) => {
    const v = readVendors(db).find((x) => x.id === vendorId);
    if (!v) fail(back, "業者を選んでください。");
    const cur = mode === "replace" ? [] : readVendorAreas(db, vendorId);
    for (const r of rows) {
      const id = vendorAreaIdOf(vendorId, r.name);
      const a: VendorArea = { id, name: r.name, code: r.code, towns: r.towns, households: r.households };
      const i = cur.findIndex((x) => x.id === id);
      if (i >= 0) {
        cur[i] = a;
        updated++;
      } else {
        cur.push(a);
        added++;
      }
    }
    writeSetting(db, vendorAreasId(vendorId), { areas: cur }, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: vendorAreasId(vendorId), entityLabel: `発注エリア (${v.name})`, summary: `${v.name} の区域表を${mode === "replace" ? "置き換え" : "追加"} (新しく ${added} 件・更新 ${updated} 件)`, changes: [{ field: "発注エリア", before: "", after: `${cur.length} 件` }] });
  });
  done(PAGE, back, `区域表を登録しました (新しく ${added} 件・更新 ${updated} 件)。${errors.length ? ` 町名の読めない行が ${errors.length} 件あります。` : ""}`);
}

/** 発注エリアの町名・世帯数を直す */
export async function saveVendorArea(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const vendorId = str(formData, "vendorId");
  const id = str(formData, "id");
  const remove = str(formData, "remove") === "1";
  await mutate((db) => {
    const cur = readVendorAreas(db, vendorId);
    const a = cur.find((x) => x.id === id);
    if (!a) fail(back, "発注エリアが見つかりません。");
    const next = remove ? cur.filter((x) => x.id !== id) : cur.map((x) => (x.id === id ? { ...x, towns: townListField(str(formData, "towns")).map((t) => townKey(t)).filter(Boolean), households: optNumber(str(formData, "households"), "世帯数", back, { int: true }), townsAuto: undefined } : x));
    writeSetting(db, vendorAreasId(vendorId), { areas: next }, user.id, nowIso());
    const after = next.find((x) => x.id === id);
    addAudit(db, { userId: user.id, action: remove ? "delete" : "update", entity: "settings", entityId: vendorAreasId(vendorId), entityLabel: "発注エリア", summary: `${remove ? "発注エリアを削除" : "発注エリアを変更"} (${a.name})`, changes: [{ field: "町名", before: a.towns.join("・"), after: after ? after.towns.join("・") : "(削除)" }, { field: "世帯数", before: a.households ?? "", after: after?.households ?? "" }] });
  });
  done(PAGE, back, remove ? "発注エリアを削除しました。" : "発注エリアを保存しました。");
}

/* ---------------- 業者のファイル (区域表・部数表) ---------------- */

const KINDS_TEXT = "ハイコムポスティングのエリア表・西日本新聞総合オリコミの折込部数表・すぱいすの配布予定表";

async function readUploadedVendorFile(formData: FormData, back: string): Promise<{ name: string; read: VendorFileRead }> {
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) fail(back, "ファイルを選んでください。");
  const name = (file.name || "業者のファイル.xlsx").slice(0, 120);
  if (!isVendorWorkbookName(name)) fail(back, `「${name}」は Excel (.xlsx・.xlsm) ではありません。`);
  if (file.size > VENDOR_FILE_MAX) fail(back, `「${name}」は ${(file.size / 1048576).toFixed(1)} MB あります。4 MB までです。`);
  let read: VendorFileRead | undefined;
  try {
    read = readVendorBytes(Buffer.from(await file.arrayBuffer()));
  } catch (e) {
    fail(back, `「${name}」を読めません (${(e as Error).message})。`);
  }
  if (!read) fail(back, `「${name}」の様式が分かりません (読めるのは ${KINDS_TEXT})。`);
  return { name, read };
}

/** 業者のファイル (区域表・発注の部数表) から業者と区域表 (発注エリア) を登録する (エリア設定。本部スタッフ・管理者)。町名は画面で直したものを変えない */
export async function importVendorFile(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas`);
  requireManager(user, back);
  const { name, read } = await readUploadedVendorFile(formData, back);
  if (!read.fromMaster) fail(back, `「${name}」は以前の様式のハイコムのエリア表です (区域表の番号が今と違うことがあります)。今の様式のエリア表 (シート「エリアマスタ」のあるファイル) を読み込んでください。`);
  if (!read.areas.length) fail(back, `「${name}」に区域表の行がありません。`);
  let vid = "";
  let msg = "";
  await mutate((db) => {
    const now = nowIso();
    const vendors = readVendors(db);
    const chosen = str(formData, "vendorId");
    let v = chosen ? vendors.find((x) => x.id === chosen) : vendorOfKind(vendors, read.kind);
    if (chosen && !v) fail(back, "業者が見つかりません。");
    let created = false;
    if (!v) {
      v = newVendorOfKind(read.kind);
      if (vendors.some((x) => x.id === v!.id)) fail(back, `「${v.name}」と同じ名前の業者があります。`);
      writeSetting(db, PROMO_VENDORS_ID, { vendors: [...vendors, v] }, user.id, now);
      addAudit(db, { userId: user.id, action: "create", entity: "settings", entityId: PROMO_VENDORS_ID, entityLabel: "配布の業者", summary: `業者を登録 (${v.name}。${name} から)`, changes: [{ field: "業者", before: "", after: `${v.name} (${PROMO_MEDIUM_LABEL[v.medium]})` }] });
      created = true;
    }
    const before = readVendorAreas(db, v.id);
    const m = mergeVendorAreas(before, v.id, read.areas, { updateExisting: true, responseAreas: readAreas(db) });
    vid = v.id;
    if (m.added || m.updated) {
      writeSetting(db, vendorAreasId(v.id), { areas: m.areas }, user.id, now);
      addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: vendorAreasId(v.id), entityLabel: `発注エリア (${v.name})`, summary: `${v.name} の区域表を「${name}」から読み込み (新しく ${m.added} 件・更新 ${m.updated} 件)`, changes: [{ field: "発注エリア", before: `${before.length} 件`, after: `${m.areas.length} 件` }] });
    }
    const noTowns = m.areas.filter((a) => !a.towns.length).length;
    msg = `${created ? `業者「${v.name}」を登録し、` : `「${v.name}」の`}区域表を読み込みました (新しく ${m.added} 件・更新 ${m.updated} 件・変わらない ${m.unchanged} 件)。${noTowns ? ` 町名のない発注エリアが ${noTowns} 件あります (新聞の販売店など。町名を入れると町別反応率に入ります)。` : ""}`;
  });
  done(PAGE, `/promotions?${new URLSearchParams({ tab: "areas", vendor: vid }).toString()}#vendors`, msg);
}

/** 計画の行の「部数表のファイルから読み込む」。業者の部数表 (発注に使った Excel) のエリアごとの部数を、計画の行の欄に入れる */
export async function loadPlanLineFile(formData: FormData) {
  const user = await requireActionUser();
  const fy = fyOf(formData);
  const back = backOf(formData, `${PAGE}?tab=plan&pfy=${fy}`);
  const id = str(formData, "id");
  const formQs = (extra: Record<string, string>) => `/promotions/plan/line?${new URLSearchParams({ fy: String(fy), ...(id ? { id } : {}), ...(str(formData, "store") ? { store: str(formData, "store") } : {}), returnTo: back, ...extra }).toString()}`;
  const form = formQs(str(formData, "vendorId") ? { vendor: str(formData, "vendorId") } : {});
  if (!fy) fail(back, "年度が分かりません。");
  const { name, read } = await readUploadedVendorFile(formData, form);
  const db0 = getDb();
  const line = id ? readPlan(db0, fy).lines.find((l) => l.id === id) : undefined;
  if (id && !line) fail(back, "計画の行が見つかりません。");
  if (line && !canEditPromoPlanStore(user, line.storeId)) fail(back, "この行を変える権限がありません。");
  if (!line && !db0.stores.some((s) => s.kind !== "hq" && canEditPromoPlanStore(user, s.id))) fail(back, "計画の行を変える権限がありません。");
  // 何回分もあるファイル (すぱいすの月の列) は、行の配布日の月
  const month = line ? Number(line.date.slice(5, 7)) : Number(str(formData, "month")) || undefined;
  const round = roundCopies(read, month);
  if (!round) fail(form, `「${name}」には ${read.rounds!.map((r) => r.label).join("・")} の部数があります。${line ? `この行の配布日 (${line.date.slice(5, 7).replace(/^0/, "")}月) の列がありません。` : "配布日を入れて行を保存してから読み込んでください。"}`);
  if (!round.total) fail(form, `「${name}」に部数の入ったエリアがありません (業者の部数表の「配布数」「折込部数」の欄)。`);
  let vendorId = "";
  let registered = 0;
  await mutate((db) => {
    const vendors = readVendors(db);
    const chosen = str(formData, "vendorId");
    let v = chosen ? vendors.find((x) => x.id === chosen) : vendorOfKind(vendors, read.kind);
    if (v && !chosen && line?.vendorId && line.vendorId !== v.id) v = vendors.find((x) => x.id === line.vendorId) ?? v;
    if (!v) {
      if (!canManagePromoPlan(user)) fail(form, `業者「${VENDOR_FILE_LABEL[read.kind].vendor}」がまだ登録されていません。本部スタッフ・管理者に、エリア設定で業者のファイルから区域表を登録してもらってください。`);
      v = newVendorOfKind(read.kind);
      writeSetting(db, PROMO_VENDORS_ID, { vendors: [...vendors, v] }, user.id, nowIso());
      addAudit(db, { userId: user.id, action: "create", entity: "settings", entityId: PROMO_VENDORS_ID, entityLabel: "配布の業者", summary: `業者を登録 (${v.name}。${name} から)`, changes: [{ field: "業者", before: "", after: v.name }] });
    }
    vendorId = v.id;
    // 区域表にない番号があれば (本部スタッフ・管理者が今の様式のファイルを読み込んだとき) 区域表に足す
    const cur = readVendorAreas(db, v.id);
    if (canManagePromoPlan(user) && read.fromMaster) {
      const m = mergeVendorAreas(cur, v.id, read.areas, { updateExisting: false, responseAreas: readAreas(db) });
      if (m.added) {
        registered = m.added;
        writeSetting(db, vendorAreasId(v.id), { areas: m.areas }, user.id, nowIso());
        addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: vendorAreasId(v.id), entityLabel: `発注エリア (${v.name})`, summary: `${v.name} の区域表に「${name}」のエリアを足しました (${m.added} 件)`, changes: [{ field: "発注エリア", before: `${cur.length} 件`, after: `${m.areas.length} 件` }] });
      }
    }
  });
  const db = getDb();
  const got = lineAreasFromFiles([{ copies: round.copies, areas: read.areas }], readVendorAreas(db, vendorId));
  const key = await stageLineFile({ by: user.id, at: nowIso(), vendorId, names: [name + (round.label && (read.rounds?.length ?? 0) > 1 ? ` (${round.label})` : "")], areas: got.areas, total: got.fileTotal, free: got.free, ...(round.label ? { label: round.label } : {}), warnings: read.warnings });
  redirect(withMsg(formQs({ vendor: vendorId, staged: key }), `「${name}」の部数 (合計 ${got.fileTotal.toLocaleString("ja-JP")} 部・${got.areas.length} エリア) を欄に入れました。確かめて「${line ? "変更を保存" : "追加する"}」を押すと計画の行に入ります。${registered ? ` 区域表に ${registered} 件のエリアを足しました。` : ""}`));
}

/* ---------------- スプレッドシートの取込 ---------------- */

export async function applyPlanImport(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas#import`);
  requireManager(user, back);
  const state = readImportState(getDb());
  if (!state.pending) fail(back, "取り込むファイルがありません。もう一度読み込んでください。");
  const { sheets, errors } = await readImportFiles(state.pending.files);
  if (errors.length) fail(back, errors.join(" "));
  let summary = "";
  await mutate((db) => {
    const start = promoKpiSettings(db).fyStartMonth;
    const p = planPromoWorkbook(db, sheets, start);
    if (!p.sheets.length) fail(back, "取り込めるタブ (町別反応率・個人件数売上・YYYY年度チラシ計画) がありません。");
    const now = nowIso();
    applyPromoWorkbook(db, p, user.id, now);
    summary = planSummary(p);
    writeSetting(db, PROMO_PLAN_IMPORT_ID, { last: { names: state.pending!.files.map((f) => f.name), by: user.id, at: now, summary } }, user.id, now);
    addAudit(db, { userId: user.id, action: "import", entity: "settings", entityId: PROMO_PLAN_IMPORT_ID, entityLabel: "年間チラシ計画の取込", summary: `年間チラシ計画のスプレッドシートを取込 (${p.sheets.join("・")})`, changes: [{ field: "取込の内容", before: "", after: summary }] });
  });
  await removeObjects(state.pending.files.map((f) => f.key)).catch(() => undefined);
  done(PAGE, back, `取り込みました。${summary}`);
}

export async function cancelPlanImport(formData: FormData) {
  const user = await requireActionUser();
  const back = backOf(formData, `${PAGE}?tab=areas#import`);
  requireManager(user, back);
  let keys: string[] = [];
  await mutate((db) => {
    const state = readImportState(db);
    keys = state.pending?.files.map((f) => f.key) ?? [];
    writeSetting(db, PROMO_PLAN_IMPORT_ID, { ...(state.last ? { last: state.last } : {}) }, user.id, nowIso());
  });
  await removeObjects(keys).catch(() => undefined);
  done(PAGE, back, "読み込んだファイルを取り消しました。");
}
