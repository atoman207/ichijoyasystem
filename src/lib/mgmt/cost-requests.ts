import type { Database, Material, Order } from "@/lib/db/types";
import { autoUsage, brandReady, costAt } from "./costing";
import { productionNotes } from "./doko";
import { brandIndex, brandKey, findBrand } from "./tatami-auto";
import { dokoMaterialOf, dokoSelectionText, resolveDokoText, resolveHeriText, type DokoSelection } from "./tatami-choice";
import { isLiveMaterial } from "./material-usable";

/**
 * 原価未設定の材料 (お客様のご要望 2026-12-06「③ 原価表に登録されていない材料が出てきた場合も、本部・管理者へアラートを表示し、原価を設定」)
 * ------------------------------------------------------------
 * 売上確定のときに、原価表にない縁の品番・畳床を登録した・明細の銘柄が原価表にない、の 2 つを「原価未設定」として本部・管理者に知らせる。
 * 記録は settings の行 (id = material_cost_requests。表は増やさない)。1 つの言葉 = 1 件 (同じ言葉の案件は 1 件にまとめる)。
 * 本部・管理者が 管理会計 → マスタ の「原価未設定」で
 *   - 原価表の材料に結び付ける (読み替え「言葉 = 材料の名前」を足す)
 *   - 新しい材料として原価表に登録する (単価・適用開始日)
 *   - 決まった原価として登録する (材料の分からない明細。「言葉 = 1 つあたりの原価」)
 *   - 対応不要 (理由)
 * をすると、その言葉は次から自動で計算する (案件の原価は元帳が毎回計算するので、登録した時点でその案件の原価にも入る。月次確定した月は変えない)。
 * 原価表の材料で単価が 1 つもない材料 (unpricedMaterials) も「原価未設定」として一覧の上に出す
 */

export const COST_REQUESTS_ID = "material_cost_requests";

export type CostRequestKind = "heri" | "doko" | "omote" | "other";

export const COST_REQUEST_KIND_LABEL: Record<CostRequestKind, string> = {
  heri: "畳縁",
  doko: "畳床",
  omote: "畳表",
  other: "材料の分からない明細",
};

export interface CostRequestUse {
  orderId: string;
  number: string;
  /** 見積の明細の ID */
  lineKey: string;
  label: string;
  storeId: string;
  salesDate?: string;
  at: string;
  by: string;
}

export interface CostRequest {
  id: string;
  kind: CostRequestKind;
  /** 入力・明細の言葉 (「アラ510」「本ワラ床 六一 55mm」) */
  text: string;
  /** 同じ言葉をまとめる印 (種類 + brandKey) */
  key: string;
  /** 畳床で選んだ種別・サイズ・厚み */
  doko?: DokoSelection;
  uses: CostRequestUse[];
  status: "open" | "resolved" | "dismissed";
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  /** 結び付けた・登録した材料 */
  materialId?: string;
  /** link = 原価表の材料に結び付けた / new = 新しい材料として登録 / fixed = 決まった原価 / auto = 原価表の変更で自動で決まった / unused = 使われなくなった */
  how?: "link" | "new" | "fixed" | "auto" | "unused";
  reason?: string;
}

const MAX = 500;

export function costRequests(db: Pick<Database, "settings">): CostRequest[] {
  const v = db.settings.find((s) => s.id === COST_REQUESTS_ID)?.value as { list?: CostRequest[] } | undefined;
  return Array.isArray(v?.list) ? v!.list! : [];
}

export const openCostRequests = (db: Pick<Database, "settings">): CostRequest[] => costRequests(db).filter((r) => r.status === "open");

function writeCostRequests(db: Database, list: CostRequest[], by: string, now: string) {
  // 古い対応済みから消す (未対応は消さない)
  const keep = list.length > MAX ? [...list.filter((r) => r.status === "open"), ...list.filter((r) => r.status !== "open").sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))].slice(0, MAX) : list;
  const row = db.settings.find((s) => s.id === COST_REQUESTS_ID);
  const value = { list: keep } as unknown as Record<string, unknown>;
  if (row) Object.assign(row, { value, updatedBy: by, updatedAt: now });
  else db.settings.push({ id: COST_REQUESTS_ID, value, updatedBy: by, updatedAt: now });
}

/** 比べるための文 (更新日時を除く) */
const sig = (list: CostRequest[]) => JSON.stringify(list.map((r) => ({ ...r, updatedAt: "" })));

const keyOf = (kind: CostRequestKind, text: string) => `${kind}:${brandKey(text)}`;

function idOf(key: string): string {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return `mcr_${(h >>> 0).toString(36)}${key.length.toString(36)}`;
}

/** 明細の言葉から銘柄の部分 (読み替え・決まった原価の言葉の初期値。作業・数量・寸法の言葉を外す) */
export function guessBrandWord(label: string): string {
  const t = label
    .normalize("NFKC")
    .replace(/畳表替え?|表替え?|畳新調|新調|裏返し?|張替え?|半畳|半帖|[0-9.]+\s*(?:帖|畳|枚|式|間|部屋|mm|ミリ)|帖|枚|五八|六〇|六一|本間|京間|江戸間|サイズ|へり|ヘリ|縁|畳/g, " ")
    .replace(/[()（）[\]【】/／,、・:：×xX*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length >= 2 ? t.slice(0, 40) : "";
}

/** 言葉が今の原価表 (読み替え・決まった原価を含む) で決まるか (決まった材料。単価のない材料も返す) */
export function requestResolves(db: Database, r: Pick<CostRequest, "kind" | "text" | "doko">, date?: string): Material | undefined {
  if (r.kind === "heri") return resolveHeriText(db, r.text, date);
  if (r.kind === "doko") return (r.doko ? dokoMaterialOf(db.materials, r.doko, date) : undefined) ?? resolveDokoText(db, r.text, date);
  if (r.kind === "omote") {
    const hit = findBrand(brandIndex(db, date), "omote", r.text);
    return hit.material && (hit.matched?.length ?? 0) >= 2 ? hit.material : undefined;
  }
  return undefined;
}

interface Wanted {
  kind: CostRequestKind;
  text: string;
  doko?: DokoSelection;
  lineKey: string;
  label: string;
}

/**
 * 受注 1 件の原価未設定 (売上確定・畳の材料の保存のあとに mutate の中で呼ぶ)。
 * 入力した縁・畳床で原価表にないもの + 明細の銘柄が原価表にない畳表 + 材料の分からない畳の明細。前の記録のうち、この受注で使わなくなったものは外す
 */
export function syncOrderCostRequests(db: Database, o: Order, userId: string, now: string): { added: number; open: number } {
  if (o.source === "import" || !o.quoteId || !brandReady(db)) return { added: 0, open: openCostRequests(db).length };
  const date = o.salesDate ?? now.slice(0, 10);
  const q = db.quotes.find((x) => x.id === o.quoteId);
  const labelOf = new Map((q?.items ?? []).map((i) => [i.id, [i.name, i.spec].filter(Boolean).join(" ")]));
  const wanted: (Wanted & { key: string })[] = [];
  const want = (w: Wanted) => {
    const text = w.text.trim();
    if (!text) return;
    const key = keyOf(w.kind, text);
    if (!wanted.some((x) => x.key === key && x.lineKey === w.lineKey)) wanted.push({ ...w, text, key });
  };
  for (const [lk, c] of Object.entries(o.tatamiMaterials?.lines ?? {})) {
    if (!labelOf.has(lk)) continue;
    const label = labelOf.get(lk) ?? "";
    if (c.heri?.text && !c.heri.materialId && !resolveHeriText(db, c.heri.text, date)) want({ kind: "heri", text: c.heri.text, lineKey: lk, label });
    if (c.doko?.text && !c.doko.materialId) {
      const r = { kind: "doko" as const, text: c.doko.text, doko: c.doko.doko };
      if (!requestResolves(db, r, date)) want({ ...r, lineKey: lk, label });
    }
  }
  const plan = autoUsage(db, o, undefined, date, productionNotes(db, o.id));
  for (const u of plan.usages) {
    if ((u.materialKind === "omote" || u.materialKind === "chem_omote") && !u.materialId && u.needsReview && /銘柄|2 つ以上/.test(u.reviewNote ?? "")) {
      const lk = u.lineKey.slice(0, u.lineKey.lastIndexOf(":"));
      const label = u.productLabel ?? labelOf.get(lk) ?? "";
      want({ kind: "omote", text: guessBrandWord(label) || label, lineKey: lk, label });
    }
  }
  for (const l of plan.unmatched) want({ kind: "other", text: guessBrandWord(l.label) || l.label, lineKey: l.key, label: l.label });

  const list = costRequests(db).map((r) => ({ ...r, uses: [...r.uses] }));
  const before = sig(list);
  let added = 0;
  for (const w of wanted) {
    let r = list.find((x) => x.key === w.key);
    if (!r) {
      r = { id: idOf(w.key), kind: w.kind, text: w.text, key: w.key, ...(w.doko ? { doko: w.doko } : {}), uses: [], status: "open", createdAt: now, createdBy: userId, updatedAt: now };
      list.push(r);
      added++;
    } else if (r.status === "resolved") {
      // 対応済みでも、まだ言葉が決まらない (材料を削除した・読み替えを外した) なら知らせ直す (対応不要にしたものはそのまま)
      Object.assign(r, { status: "open", resolvedAt: undefined, resolvedBy: undefined, how: undefined, materialId: undefined, reason: undefined, updatedAt: now });
      added++;
    }
    const i = r.uses.findIndex((x) => x.orderId === o.id && x.lineKey === w.lineKey);
    const use: CostRequestUse = { orderId: o.id, number: o.number, lineKey: w.lineKey, label: w.label, storeId: o.storeId, salesDate: o.salesDate, at: i >= 0 ? r.uses[i].at : now, by: i >= 0 ? r.uses[i].by : userId };
    if (i >= 0) r.uses[i] = use;
    else r.uses.push(use);
    r.updatedAt = now;
  }
  // この受注で使わなくなった記録
  const pairs = new Set(wanted.map((w) => `${w.key}|${w.lineKey}`));
  for (const r of list) {
    const before = r.uses.length;
    r.uses = r.uses.filter((x) => x.orderId !== o.id || pairs.has(`${r.key}|${x.lineKey}`));
    if (r.uses.length !== before) {
      r.updatedAt = now;
      if (!r.uses.length && r.status === "open") Object.assign(r, { status: "resolved", how: "unused", resolvedAt: now, resolvedBy: userId });
    }
  }
  // 変わったときだけ書く (売上確定の画面の保存のたびに設定の行を書き直さない)
  if (sig(list) !== before) writeCostRequests(db, list, userId, now);
  return { added, open: list.filter((r) => r.status === "open").length };
}

/**
 * 原価表・読み替え・決まった原価を変えたあと (mutate の中): 未対応の記録のうち、今の原価表で決まるようになったものを対応済みにする。
 * 決まった材料に単価がないときは対応済みにしない (原価未設定の材料として残る)
 */
export function refreshCostRequests(db: Database, userId: string, now: string): number {
  const list = costRequests(db);
  let n = 0;
  for (const r of list) {
    if (r.status !== "open" || r.kind === "other") continue;
    const m = requestResolves(db, r);
    if (!m || !costAt(db, m.id, now.slice(0, 10))) continue;
    Object.assign(r, { status: "resolved", how: "auto", materialId: m.id, resolvedAt: now, resolvedBy: userId, updatedAt: now });
    n++;
  }
  if (n) writeCostRequests(db, list, userId, now);
  return n;
}

/** 記録を対応済み・対応不要にする (mutate の中) */
export function closeCostRequest(db: Database, id: string, patch: { status: "resolved" | "dismissed"; how?: CostRequest["how"]; materialId?: string; reason?: string }, userId: string, now: string): CostRequest | undefined {
  const list = costRequests(db);
  const r = list.find((x) => x.id === id);
  if (!r) return undefined;
  Object.assign(r, { ...patch, resolvedAt: now, resolvedBy: userId, updatedAt: now });
  writeCostRequests(db, list, userId, now);
  return r;
}

/** 対応不要にした記録を未対応に戻す */
export function reopenCostRequest(db: Database, id: string, userId: string, now: string): CostRequest | undefined {
  const list = costRequests(db);
  const r = list.find((x) => x.id === id);
  if (!r) return undefined;
  Object.assign(r, { status: "open", resolvedAt: undefined, resolvedBy: undefined, how: undefined, materialId: undefined, reason: undefined, updatedAt: now });
  writeCostRequests(db, list, userId, now);
  return r;
}

/** 原価表の材料で、単価が 1 つも登録されていないもの (原価未設定。削除した材料・「使わない」の材料は除く) */
export function unpricedMaterials(db: Pick<Database, "materials" | "materialCosts">): Material[] {
  const priced = new Set((db.materialCosts ?? []).map((c) => c.materialId));
  return (db.materials ?? []).filter((m) => isLiveMaterial(m) && !priced.has(m.id)).sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

/** 本部・管理者に知らせる件数 (未対応の記録 + 単価のない材料) */
export function costAlerts(db: Database): { requests: CostRequest[]; unpriced: Material[]; count: number } {
  const requests = openCostRequests(db);
  const unpriced = unpricedMaterials(db);
  return { requests, unpriced, count: requests.length + unpriced.length };
}

/** 記録の新しい材料の初期値 (名前・種類・畳床の仕様) */
export function newMaterialDraft(r: Pick<CostRequest, "kind" | "text" | "doko">): { name: string; kind: Material["kind"]; spec?: string; size?: string; thickness?: number } {
  if (r.kind === "doko" && r.doko?.type) {
    const sizeShort: Record<string, string> = { gohachi: "五八", rokumaru: "六〇", rokuichi: "六一", honma: "本間" };
    const typeShort: Record<string, string> = { "3型": "3型", わら: "ワラ床", オールボード: "AB", 床暖房: "床暖房用", たたみっこ: "たたみっ子床", うす床: "うす床", ポリスチレン: "ポリスチレン" };
    const name = `${typeShort[r.doko.type] ?? r.doko.type}${r.doko.thickness ? r.doko.thickness : ""} ${sizeShort[r.doko.size ?? ""] ?? ""}`.trim();
    return { name, kind: "doko", spec: r.doko.type, size: r.doko.size, thickness: r.doko.thickness || undefined };
  }
  const kind: Material["kind"] = r.kind === "heri" ? "heri" : r.kind === "doko" ? "doko" : "omote";
  return { name: r.text.slice(0, 40), kind };
}

/** 一覧の文 (畳床は選んだ種別・サイズ・厚み) */
export function costRequestLabel(r: Pick<CostRequest, "kind" | "text" | "doko">): string {
  return r.kind === "doko" && r.doko?.type ? dokoSelectionText(r.doko) : r.text;
}
