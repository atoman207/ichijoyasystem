import type { AuditChange, Database, MaterialKind, Order, StoreId } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { salesFacts } from "@/lib/assistant/facts";
import { materialBlocks } from "@/lib/accountant/material-sheet";
import { countedUsageIndex } from "./costing";
import { productionNoteIndex } from "./doko";
import { isClosed } from "./close";
import { orderAutoCost, purchaseMaterialCoverage } from "./ledger";
import { aliasTargetOk, autoCostsOrder, cleanFixedCosts, findFixedCost, fixedCostsText, migratedFromOf, parseFixedCosts, parseTatamiAliases, tatamiAliasesText, tatamiCostDefaults, TATAMI_DEFAULTS_ID, usesLegacyTatamiCost, type TatamiAlias, type TatamiCostDefaults, type TatamiFixedCost } from "./tatami-auto";
import { refreshCostRequests } from "./cost-requests";
import { isLiveMaterial } from "./material-usable";

/**
 * 畳の材料原価の自動計算の設定 (既定の縁・既定の畳床・読み替え・決まった原価・移行した受注の自動計算を始める月) の保存と、変えたときの確認
 * ------------------------------------------------------------
 * 管理会計 → 材料・単価の「畳の材料原価の自動計算」(actions/mgmt.ts の saveTatamiCostDefaults) と、
 * 開発担当の data-fix task=tatami-defaults で同じ確かめ・同じ保存をする。同じ内容なら書かない (何度実行しても同じ)。変えたときは変更履歴。
 * 確認 (tatamiDefaultsPreview) = 月の店舗ごとの畳原価 (材料移動の資料の自動の値) の 今 → 変えたあと と、材料の決まらない明細の数
 */

/** 変える値 (undefined = 今のまま。"" / [] = 外す) */
export interface TatamiDefaultsPatch {
  heriId?: string;
  dokoId?: string;
  aliases?: TatamiAlias[];
  fixed?: TatamiFixedCost[];
  migratedFrom?: string;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const KIND_LABEL: Partial<Record<MaterialKind, string>> = { heri: "畳縁", doko: "畳床" };

/** 材料を ID か名前 (そのまま一致。全角半角・空白の違いは同じ) で探す */
export function materialRef(db: Pick<Database, "materials">, ref: string, kind: MaterialKind): { id?: string; error?: string } {
  const r = ref.trim();
  if (!r) return {};
  const active = (db.materials ?? []).filter((m) => isLiveMaterial(m) && m.kind === kind);
  const byId = active.find((m) => m.id === r);
  if (byId) return { id: byId.id };
  const key = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim();
  const byName = active.filter((m) => key(m.name) === key(r));
  if (byName.length === 1) return { id: byName[0].id };
  return { error: byName.length > 1 ? `「${r}」という名前の${KIND_LABEL[kind]}が 2 つ以上あります (ID で指定してください)` : `「${r}」は材料マスタの${KIND_LABEL[kind]}にありません` };
}

/**
 * data-fix の本文 (JSON) → 変える値。縁・畳床は材料の ID か名前、読み替え・決まった原価は配列か画面と同じ書き方の文。
 * 送らなかった項目は今のまま、null・"" は外す
 */
export function tatamiDefaultsPatchFromJson(db: Pick<Database, "materials">, body: Record<string, unknown>): { patch: TatamiDefaultsPatch; errors: string[] } {
  const patch: TatamiDefaultsPatch = {};
  const errors: string[] = [];
  const text = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : undefined);
  for (const [key, kind] of [["heriId", "heri"], ["dokoId", "doko"]] as const) {
    if (!(key in body)) continue;
    const v = text(body[key]);
    if (v === undefined) errors.push(`${key} は材料の ID か名前 (文字) で送ってください`);
    else {
      const r = materialRef(db, v, kind);
      if (r.error) errors.push(r.error);
      else patch[key] = r.id ?? "";
    }
  }
  if ("aliases" in body) {
    const v = body.aliases;
    const src = Array.isArray(v) ? v.map((a) => (typeof a === "string" ? a : `${String((a as TatamiAlias)?.from ?? "")} = ${String((a as TatamiAlias)?.to ?? "")}`)).join("\n") : text(v);
    if (src === undefined) errors.push("aliases は [{ from, to }] か「明細の言葉 = 材料の名前」の文で送ってください");
    else {
      const r = parseTatamiAliases(src);
      if (r.bad.length) errors.push(`読み替えを読めない行: ${r.bad.slice(0, 3).join("・")}`);
      patch.aliases = r.aliases;
    }
  }
  if ("fixed" in body) {
    const v = body.fixed;
    // 配列は [{ word, unitCost }] のほか、画面と同じ書き方の文 (「ミニ畳 = 300」) の並びも受ける
    const r = Array.isArray(v) ? (v.every((x) => typeof x === "string") ? parseFixedCosts(v.join("\n")) : cleanFixedCosts(v)) : text(v) !== undefined ? parseFixedCosts(text(v)!) : undefined;
    if (!r) errors.push("fixed は [{ word, unitCost }] か「品名の言葉 = 原価」の文で送ってください");
    else {
      if (r.bad.length) errors.push(`決まった原価を読めない行: ${r.bad.slice(0, 3).join("・")}`);
      patch.fixed = r.fixed;
    }
  }
  if ("migratedFrom" in body) {
    const v = text(body.migratedFrom);
    if (v === undefined) errors.push("migratedFrom は「2026-11」の形の文字で送ってください");
    else patch.migratedFrom = v;
  }
  return { patch, errors };
}

/** 保存する設定 (by・at を除く。空の項目は持たない) */
function compact(v: TatamiCostDefaults): TatamiCostDefaults {
  return {
    ...(v.heriId ? { heriId: v.heriId } : {}),
    ...(v.dokoId ? { dokoId: v.dokoId } : {}),
    ...(v.aliases?.length ? { aliases: v.aliases } : {}),
    ...(v.fixed?.length ? { fixed: v.fixed } : {}),
    ...(v.migratedFrom ? { migratedFrom: v.migratedFrom } : {}),
  };
}

/** 新しい設定を作って確かめる (errors があれば保存しない) */
export function nextTatamiDefaults(db: Database, patch: TatamiDefaultsPatch): { before: TatamiCostDefaults; value: TatamiCostDefaults; errors: string[] } {
  const before = compact(tatamiCostDefaults(db));
  const errors: string[] = [];
  const ok = (id: string | undefined, kind: MaterialKind) => !id || db.materials.some((m) => m.id === id && m.kind === kind && isLiveMaterial(m));
  const value: TatamiCostDefaults = { ...before };
  if (patch.heriId !== undefined) {
    value.heriId = patch.heriId || undefined;
    if (!ok(value.heriId, "heri")) errors.push("既定の縁は材料マスタの畳縁から選んでください。");
  }
  if (patch.dokoId !== undefined) {
    value.dokoId = patch.dokoId || undefined;
    if (!ok(value.dokoId, "doko")) errors.push("既定の畳床は材料マスタの畳床から選んでください。");
  }
  if (patch.aliases !== undefined) {
    value.aliases = patch.aliases;
    const unknown = [...new Set(patch.aliases.filter((a) => !aliasTargetOk(db, a.to)).map((a) => a.to))];
    if (unknown.length) errors.push(`読み替えの「材料の名前」が材料マスタにありません: ${unknown.slice(0, 5).join("・")} (先に材料を追加してください)。`);
  }
  if (patch.fixed !== undefined) value.fixed = patch.fixed;
  if (patch.migratedFrom !== undefined) {
    const m = patch.migratedFrom.trim();
    if (m && !MONTH.test(m)) errors.push("移行した受注の自動計算を始める月は「2026-11」の形で入れてください。");
    value.migratedFrom = m || undefined;
  }
  return { before, value: compact(value), errors };
}

/** 変更履歴の差 (名前で残す。決まった原価は「言葉 = 原価」) */
export function tatamiDefaultsChanges(db: Pick<Database, "materials">, before: TatamiCostDefaults, after: TatamiCostDefaults): AuditChange[] {
  const nameOf = (id: string | undefined) => (id ? (db.materials.find((m) => m.id === id)?.name ?? id) : "なし");
  const list = (s: string) => s.replace(/\n/g, " / ") || "なし";
  return [
    { field: "heriId", before: nameOf(before.heriId), after: nameOf(after.heriId) },
    { field: "dokoId", before: nameOf(before.dokoId), after: nameOf(after.dokoId) },
    { field: "aliases", before: list(tatamiAliasesText(before.aliases)), after: list(tatamiAliasesText(after.aliases)) },
    { field: "fixed", before: list(fixedCostsText(before.fixed)), after: list(fixedCostsText(after.fixed)) },
    { field: "migratedFrom", before: migratedFromOf(before), after: migratedFromOf(after) },
  ].filter((c) => c.before !== c.after);
}

/**
 * 設定を保存する (mutate の中で呼ぶ)。確かめで断ったときは errors を返して何も書かない。
 * 今と同じ内容なら changed = false で何も書かない (変更履歴も残さない)
 */
export function saveTatamiDefaults(db: Database, patch: TatamiDefaultsPatch, userId: string, now: string, note = ""): { changed: boolean; errors: string[]; value: TatamiCostDefaults; changes: AuditChange[]; msg: string } {
  const { before, value, errors } = nextTatamiDefaults(db, patch);
  const changes = errors.length ? [] : tatamiDefaultsChanges(db, before, value);
  const nameOf = (id: string | undefined) => (id ? (db.materials.find((m) => m.id === id)?.name ?? id) : "なし");
  const msg = `畳の材料原価の自動計算の設定を保存しました (縁: ${nameOf(value.heriId)}・畳床: ${nameOf(value.dokoId)}・読み替え ${value.aliases?.length ?? 0} 件・決まった原価 ${value.fixed?.length ?? 0} 件・移行した受注は ${migratedFromOf(value)} から)。`;
  if (errors.length || JSON.stringify(before) === JSON.stringify(value)) return { changed: false, errors, value, changes, msg };
  const stored: TatamiCostDefaults = { ...value, by: userId, at: now };
  const row = db.settings.find((s) => s.id === TATAMI_DEFAULTS_ID);
  if (row) Object.assign(row, { value: stored, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: TATAMI_DEFAULTS_ID, value: stored as unknown as Record<string, unknown>, updatedBy: userId, updatedAt: now });
  addAudit(db, { userId, action: "update", entity: "setting", entityId: TATAMI_DEFAULTS_ID, entityLabel: "畳の材料原価の既定", summary: `${msg}${note}`, changes });
  // 読み替え・決まった原価で決まるようになった「原価未設定」は対応済みにする (src/lib/mgmt/cost-requests.ts)
  refreshCostRequests(db, userId, now);
  return { changed: true, errors, value, changes, msg };
}

/* ---------------- 変えたときの確認 ---------------- */

export interface TatamiMonthStatus {
  /** 畳の受注 (畳の売上か決まった原価の明細がある、売上日がこの月の受注) */
  orders: number;
  /** 受注ごとの計算の状態 (新システム / 移行した受注) */
  byOrigin: Record<"system" | "migrated", { full: number; partial: number; unresolved: number; none: number; usage: number; legacy: number; closed: number }>;
  /** 既定の仕様 (既定の縁・畳床・寸法の仮定) で計算した受注 */
  assumed: number;
  /** 材料の決まらない明細 (要確認の材料の行 + 材料の分からない明細) */
  reviewLines: number;
  unmatchedLines: number;
}

/** 月の畳の受注の材料原価の状態 (元帳と同じ決まり: 原価の行 → 移行した畳原価 → 月次確定 → 自動計算) */
export function tatamiMonthStatus(db: Database, month: string): TatamiMonthStatus {
  const d = tatamiCostDefaults(db);
  const { byId } = salesFacts(db);
  const used = countedUsageIndex(db);
  const notes = productionNoteIndex(db);
  const coverage = purchaseMaterialCoverage(db);
  const closed = isClosed(db, month);
  const empty = () => ({ full: 0, partial: 0, unresolved: 0, none: 0, usage: 0, legacy: 0, closed: 0 });
  const out: TatamiMonthStatus = { orders: 0, byOrigin: { system: empty(), migrated: empty() }, assumed: 0, reviewLines: 0, unmatchedLines: 0 };
  for (const o of db.orders) {
    if (o.status === "cancelled" || !o.salesDate?.startsWith(month)) continue;
    const fact = byId.get(o.id);
    const isTatami = (fact?.amounts.tatami ?? (o.category === "tatami" ? o.total : 0)) > 0 || Boolean(d.fixed?.length && fact?.items.some((i) => findFixedCost(d.fixed, i.product)));
    if (!isTatami) continue;
    out.orders++;
    const b = out.byOrigin[o.source === "import" ? "migrated" : "system"];
    if (used.get(o.id)?.length) b.usage++;
    else if (usesLegacyTatamiCost(d, o)) b.legacy++;
    else if (!autoCostsOrder(d, o)) b.none++;
    else if (closed) b.closed++;
    else {
      const auto = orderAutoCost(db, o as Order, fact, { notes, coverage });
      const priced = auto?.usages.filter((u) => !u.needsReview && u.amount !== undefined) ?? [];
      const review = auto?.usages.filter((u) => u.needsReview || u.amount === undefined).length ?? 0;
      const unmatched = auto?.unmatched.length ?? 0;
      out.reviewLines += review;
      out.unmatchedLines += unmatched;
      if (priced.some((u) => u.assumed)) out.assumed++;
      if (auto?.stopped) b.unresolved++;
      else if (priced.length && !review && !unmatched) b.full++;
      else if (priced.length) b.partial++;
      else if (review || unmatched) b.unresolved++;
      else b.none++;
    }
  }
  return out;
}

export interface TatamiDefaultsPreview {
  month: string;
  /** 店舗ごとの畳原価 (材料移動の資料の自動の値。手で入れた額があれば manual) */
  stores: { storeId: StoreId; name: string; before: number; after: number; manual?: number }[];
  total: { before: number; after: number };
  status: { before: TatamiMonthStatus; after: TatamiMonthStatus };
}

/** 設定を変えたときの月の畳原価と材料の決まらない明細 (保存しない。設定だけを差し替えた写しで計算する) */
export function tatamiDefaultsPreview(db: Database, value: TatamiCostDefaults, month: string): TatamiDefaultsPreview {
  const trial: Database = { ...db, settings: [...db.settings.filter((s) => s.id !== TATAMI_DEFAULTS_ID), { id: TATAMI_DEFAULTS_ID, value: value as unknown as Record<string, unknown>, updatedAt: "" }] };
  const all = () => true;
  const before = materialBlocks(db, month, all);
  const after = new Map(materialBlocks(trial, month, all).map((b) => [b.store.id, b.tatami.auto]));
  const stores = before.map((b) => ({ storeId: b.store.id, name: b.store.name, before: b.tatami.auto, after: after.get(b.store.id) ?? 0, ...(b.tatami.manual !== undefined ? { manual: b.tatami.manual } : {}) }));
  const sum = (k: "before" | "after") => Math.round(stores.reduce((a, s) => a + s[k], 0) * 100) / 100;
  return { month, stores, total: { before: sum("before"), after: sum("after") }, status: { before: tatamiMonthStatus(db, month), after: tatamiMonthStatus(trial, month) } };
}
