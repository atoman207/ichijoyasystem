import type { Bom, BomLine, Database, Material, MaterialCost, MaterialKind, MaterialUsage, Order } from "@/lib/db/types";
import { lineKind, lineKinds, miteKindOf } from "@/lib/line-kind";
import type { OrderFact } from "@/lib/assistant/facts";
import { qtyTimesCost, round4 } from "./decimal";
import { ruleAt, prevDay } from "./rules";
import { AMOUNT_TO_CATEGORY, lineItemCategory } from "./categories";
import { dokoHints, pickDoko, productionNoteIndex } from "./doko";
import { choiceSpec, resolveDokoText, resolveHeriIn } from "./tatami-choice";
import { materialUsableOn } from "./material-usable";
import { applyDokoAliases, autoCostsOrder, brandIndex, findBrand, findFixedCost, heriText, isSheetUnit, ledgerItemName, ledgerLineInfo, tatamiCostDefaults, tatamiLineInfo, tatamiSpecHint, type BrandIndex, type TatamiAlias, type TatamiLineInfo } from "./tatami-auto";

/**
 * 材料原価 (材料マスタ・原価単価の履歴・材料構成 (BOM)・材料の使用)
 * ------------------------------------------------------------
 * - 原価は「使用数量 × その日の単価」。単価を変えるときは新しい行を足す (確定した使用の行は当時の単価の写しを持つため変わらない)
 * - 材料構成は商品 1 単位 (畳 1 枚) あたりの使用量。半畳は材料ごとの係数で表す (主材料 0.5・副資材 1 など)
 * - 副資材は設定 sub_material.unit_cost (畳 1 枚あたり。半畳も 1 枚) で計算する
 * - 畳床は商品名だけでは決まらない: 製造仕様 (種類・厚み・規格) で材料を選ぶ。選ばれていない行は「要確認」で、原価に推測の金額を入れない
 * - 段階: estimate (見積の予想原価) → planned (施工・製造の使用予定) → actual (使用実績)。受注ごとに一番進んだ段階の行だけを原価に数える
 * - 材料構成のない畳の明細は、明細の銘柄 (「畳表替え / きずな」「畳縁 / マス菊」) を材料マスタの名前で照合して計算する (tatami-auto.ts)。
 *   材料構成を登録すれば、その明細は材料構成で計算する
 * - 決まった原価 (設定の fixed。ミニ畳の体験など) の言葉が品名にある明細は、数量 × 原価 を畳の材料費にする (材料構成・銘柄より先)
 * - 移行した受注 (売上台帳の明細) は「自動計算を始める月」から同じ計算をする。明細の読み方は tatami-auto.ts の ledgerLineInfo
 */

export const MATERIAL_KIND_LABEL: Record<MaterialKind, string> = {
  omote: "畳表 (い草)",
  chem_omote: "化学畳表",
  heri: "畳縁",
  doko: "畳床",
  sub: "副資材",
  cloth: "クロス・壁紙",
  paper: "襖紙・障子紙",
  other: "その他の材料",
};

export const STAGE_LABEL: Record<MaterialUsage["stage"], string> = { estimate: "予想原価 (見積)", planned: "使用予定 (施工・製造)", actual: "実績" };
const STAGE_RANK: Record<MaterialUsage["stage"], number> = { estimate: 1, planned: 2, actual: 3 };

export const SIZE_LABEL: Record<string, string> = { gohachi: "五八間 (江戸間)", rokuichi: "六一間", rokumaru: "六〇間", honma: "本間 (京間)", other: "その他" };

/** その日の単価 (なければ undefined) */
export function costAt(db: Pick<Database, "materialCosts">, materialId: string, date: string): MaterialCost | undefined {
  return (db.materialCosts ?? [])
    .filter((c) => c.materialId === materialId && c.validFrom <= date && (!c.validTo || date <= c.validTo))
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom) || b.createdAt.localeCompare(a.createdAt))[0];
}

/** 単価を変える (mutate の中で呼ぶ)。前の行は開始日の前日で閉じる (行は消さない) */
export function setMaterialCost(db: Database, input: { materialId: string; unitCost: number; kind: MaterialCost["kind"]; validFrom: string; note?: string }, userId: string, id: string, now: string): MaterialCost {
  const F = input.validFrom;
  const same = db.materialCosts.filter((c) => c.materialId === input.materialId);
  const later = same.filter((c) => c.validFrom > F && (!c.validTo || c.validTo >= c.validFrom)).sort((a, b) => a.validFrom.localeCompare(b.validFrom))[0];
  for (const c of same) if (c.validFrom <= F && (!c.validTo || c.validTo >= F)) c.validTo = prevDay(F);
  const row: MaterialCost = { id, materialId: input.materialId, unitCost: round4(input.unitCost), kind: input.kind, validFrom: F, note: input.note, createdBy: userId, createdAt: now };
  if (later) row.validTo = prevDay(later.validFrom);
  db.materialCosts.push(row);
  return row;
}

const activeBom = (b: Bom, date: string) => b.validFrom <= date && (!b.validTo || date <= b.validTo);

const TATAMI_KINDS: MaterialKind[] = ["omote", "chem_omote", "heri", "doko"];

/** 材料構成の品目 (材料の品目。材料が決まっていない畳の材料だけなら畳。分からなければ undefined) */
export function bomCategory(db: Pick<Database, "materials">, bom: Pick<Bom, "lines">): string | undefined {
  for (const l of bom.lines) {
    const m = l.materialId ? (db.materials ?? []).find((x) => x.id === l.materialId) : undefined;
    if (m?.itemCategory) return m.itemCategory;
  }
  return bom.lines.some((l) => TATAMI_KINDS.includes(l.materialKind)) ? "tatami" : undefined;
}

/**
 * 商品 (商品マスタの ID) または品名に合う材料構成。品名は matchName を含むもののうち一番長く一致したもの。
 * 品名で探すときは、明細の品目と材料構成の品目が同じものだけ (例: 「畳」の材料構成を自社商品の「畳キーケース」に使わない)
 */
export function bomFor(db: Pick<Database, "boms" | "materials">, productId: string | undefined, label: string, date: string, itemCategory?: string): Bom | undefined {
  const boms = (db.boms ?? []).filter((b) => activeBom(b, date));
  if (productId) {
    const b = boms.find((x) => x.productId === productId);
    if (b) return b;
  }
  const t = label.replace(/[\s　]/g, "");
  return boms
    .filter((b) => b.matchName && t.includes(b.matchName.replace(/[\s　]/g, "")))
    .filter((b) => {
      if (!itemCategory) return true;
      const cat = bomCategory(db, b);
      return !cat || cat === itemCategory;
    })
    .sort((a, b) => (b.matchName?.length ?? 0) - (a.matchName?.length ?? 0))[0];
}

/** 原価を計算する明細 (商品・品名・数量)。見積から受注した受注は見積の明細、移行した受注は売上台帳の明細 */
export interface CostingLine {
  key: string;
  productId?: string;
  label: string;
  qty: number;
  itemCategory: string;
  /** 見積の明細で選んだ畳床 */
  dokoMaterialId?: string;
  /** 品名・仕様・単位 (見積の明細。材料構成のない畳の明細の銘柄の照合に使う。なければ label) */
  name?: string;
  spec?: string;
  unit?: string;
  /** 移行した受注の明細 (売上台帳・販売管理ソフトの経過メモ。読み方が違う) */
  ledger?: boolean;
  /** 品名は畳 (「畳表替え」) だが仕様が縁だけの行 = 縁の明細 (src/lib/line-kind.ts の lineKinds) */
  heriOnly?: boolean;
}

export function costingLines(db: Pick<Database, "quotes" | "products">, order: Pick<Order, "quoteId" | "category" | "total">, fact: Pick<OrderFact, "items" | "itemSource" | "total"> | undefined): CostingLine[] {
  const q = order.quoteId ? db.quotes.find((x) => x.id === order.quoteId) : undefined;
  if (q && q.items.length) {
    const products = new Map(db.products.map((p) => [p.id, p]));
    const items = q.items.filter((i) => i.qty > 0);
    const kinds = lineKinds(items);
    return items.map((i, ix) => ({
      key: i.id,
      productId: i.productId,
      label: [i.name, i.spec].filter(Boolean).join(" "),
      qty: i.qty,
      itemCategory: lineItemCategory(i, products.get(i.productId ?? ""), order.category),
      dokoMaterialId: i.dokoMaterialId,
      name: i.name,
      spec: i.spec,
      unit: i.unit,
      ...(kinds[ix]?.kind === "heri" && lineKind(i.name, i.spec)?.kind === "tatami" ? { heriOnly: true } : {}),
    }));
  }
  // 移行した受注 (売上台帳の明細): 雑工事は売上の品目と同じくリフォーム
  return (fact?.items ?? [])
    .filter((i) => i.qty > 0 && i.cat !== "discount")
    .map((i, n) => ({ key: `item${n}`, label: i.product, qty: i.qty, itemCategory: i.mgmtCat ?? (i.cat === "misc" && i.product.startsWith("雑工事") ? "reform" : (AMOUNT_TO_CATEGORY[i.cat as keyof typeof AMOUNT_TO_CATEGORY] ?? "other")), ledger: true }));
}

/** 畳床などの製造仕様 (明細ごとに選んだ材料) */
export type SpecChoice = Record<string, { materialId: string; dokoType?: string; thickness?: number; size?: string }>;

export interface PlannedUsage extends Omit<MaterialUsage, "id" | "createdBy" | "createdAt" | "status" | "stage" | "source" | "date" | "storeId" | "orderId"> {
  lineKey: string;
  /** 計算の説明 */
  explain: string;
  /** 既定の材料 (既定の畳床など) で計算した (仕様から決まらなかった) */
  assumed?: boolean;
}

/**
 * 明細と材料構成から、使う材料と原価を計算する (保存はしない)。
 * - 材料の単価・副資材の単価は date の日の値
 * - 畳床 (材料の決まっていない行) は spec で選んだ材料を使う。選ばれていなければ、品名と hintText (製造の予定の「床」「サイズ」) から
 *   doko.ts で判定し、決まらなければ材料構成の既定の畳床で計算する (assumed)。どれもなければ要確認 (金額なし)
 * - 材料構成のない畳の明細は要確認 (畳以外の明細で材料構成がないものは、仕入の振り分けで原価を計上するため対象外)
 */
export interface PlanOptions {
  hintText?: string;
  /** 売上確定のときに入力した、原価表にない縁の品番・畳床 (キー「明細:heri / :doko」→ 入力した文)。src/lib/mgmt/tatami-choice.ts */
  pending?: Record<string, string>;
  /** 縁を使わないと選んだ明細 (キー「明細:heri」) */
  none?: Set<string>;
}

export function planUsage(db: Database, lines: CostingLine[], date: string, spec: SpecChoice = {}, opts: PlanOptions = {}): { usages: PlannedUsage[]; unmatched: CostingLine[] } {
  const materials = new Map((db.materials ?? []).map((m) => [m.id, m]));
  const usages: PlannedUsage[] = [];
  const unmatched: CostingLine[] = [];
  const sub = ruleAt(db, "sub_material.unit_cost", date);
  // 決まった原価の明細 (ミニ畳の体験など): 品名の言葉で決め、材料構成・銘柄では数えない
  const fixedList = tatamiCostDefaults(db).fixed;
  const fixed = new Map(lines.flatMap((l) => {
    const f = findFixedCost(fixedList, l.name ?? l.label);
    return f && Number(l.qty) > 0 ? [[l.key, f] as const] : [];
  }));
  const boms = new Map(lines.map((l) => [l.key, fixed.has(l.key) ? undefined : bomFor(db, l.productId, l.label, date, l.itemCategory)]));
  // 材料構成のない畳の明細は銘柄で計算する (材料マスタに畳の材料があるとき)
  const brand = brandReady(db) ? brandContext(db, lines.filter((l) => !fixed.has(l.key)), boms, date) : undefined;
  for (const line of lines) {
    const fx = fixed.get(line.key);
    if (fx) {
      const qty = round4(Number(line.qty));
      usages.push({ lineKey: `${line.key}:fixed`, materialKind: "other", qty, itemCategory: "tatami", unitCost: fx.unitCost, costId: `fixed:${fx.word}`, amount: qtyTimesCost(qty, fx.unitCost), productLabel: line.label, sheets: line.qty, explain: `決まった原価「${fx.word}」${fx.unitCost.toLocaleString("ja-JP")} 円 × ${qty}` });
      continue;
    }
    const bom = boms.get(line.key);
    if (!bom) {
      if (line.itemCategory !== "tatami") continue;
      const r = brand ? brandUsages(db, brand, line, date, spec, sub, opts) : undefined;
      if (r) usages.push(...r);
      else if (r === undefined) unmatched.push(line);
      continue;
    }
    bom.lines.forEach((bl: BomLine, idx: number) => {
      const qty = round4(Number(line.qty) * Number(bl.qty));
      const base = { lineKey: `${line.key}:${idx}`, materialKind: bl.materialKind, qty, bomId: bom.id, productLabel: line.label, sheets: line.qty };
      if (bl.materialKind === "sub" && !bl.materialId) {
        const unit = Number(sub.value);
        usages.push({ ...base, itemCategory: line.itemCategory, unitCost: unit, costId: sub.ruleId ?? "default:sub_material.unit_cost", amount: qtyTimesCost(qty, unit), explain: `副資材 ${unit} 円 × ${qty}` });
        return;
      }
      // 製造仕様: 画面で選んだもの → 見積の明細で選んだ畳床
      // (売上確定のときに選んだ畳床 = 「明細:doko」も使う)
      const chosen = bl.materialId ? undefined : (spec[`${line.key}:${idx}`] ?? spec[line.key] ?? (bl.materialKind === "doko" ? spec[`${line.key}:doko`] : undefined) ?? (bl.materialKind === "doko" && line.dokoMaterialId ? { materialId: line.dokoMaterialId } : undefined));
      let m: Material | undefined = bl.materialId ? materials.get(bl.materialId) : chosen ? materials.get(chosen.materialId) : undefined;
      // 仕様を選んでいない行: 畳床は品名・製造の予定から判定 → 既定の畳床。ほかの種類は既定の材料
      let inferred: string | undefined;
      let assumed = false;
      const typedDoko = !m && !bl.materialId && bl.materialKind === "doko" ? opts.pending?.[`${line.key}:doko`] : undefined;
      if (typedDoko) {
        // 売上確定のときに書いた・選んだ畳床が原価表にない: 読み替え・同じ名前・仕様で 1 つに決まれば使う。決まらなければ原価未設定 (要確認)
        m = resolveDokoText(db, typedDoko, date);
        inferred = m ? `売上確定のときの入力「${typedDoko}」` : `原価表にない畳床「${typedDoko}」(本部・管理者が原価を設定すると計算します)`;
      } else if (!m && !bl.materialId) {
        if (bl.materialKind === "doko") {
          const pick = pickDoko(db, dokoHints(`${line.label} / ${opts.hintText ?? ""}`), bl.defaultMaterialId, { date });
          m = pick.material;
          inferred = pick.reason;
          assumed = pick.assumed;
        } else if (bl.defaultMaterialId && materials.get(bl.defaultMaterialId)) {
          m = materials.get(bl.defaultMaterialId);
          inferred = `仕様の指定がないため、既定の材料「${m!.name}」で計算`;
          assumed = true;
        }
      }
      if (!m) {
        usages.push({ ...base, itemCategory: line.itemCategory, needsReview: true, reviewNote: bl.materialId ? "材料構成の材料が材料マスタにありません" : inferred ?? `${MATERIAL_KIND_LABEL[bl.materialKind]}の仕様 (種類・厚み・規格) を選んでください`, explain: "要確認 (原価に入れていません)" });
        return;
      }
      const c = costAt(db, m.id, date);
      if (!c) {
        usages.push({ ...base, materialId: m.id, itemCategory: m.itemCategory || line.itemCategory, needsReview: true, reviewNote: `${m.name}の ${date} 時点の単価がありません`, explain: "要確認 (単価なし)" });
        return;
      }
      usages.push({
        ...base,
        materialId: m.id,
        itemCategory: m.itemCategory || line.itemCategory,
        unitCost: c.unitCost,
        costId: c.id,
        amount: qtyTimesCost(qty, c.unitCost),
        spec: chosen ? { dokoType: chosen.dokoType ?? m.spec, thickness: chosen.thickness ?? m.thickness, size: chosen.size ?? m.size } : inferred ? { dokoType: m.spec, thickness: m.thickness, size: m.size, inferred } : undefined,
        assumed: assumed || undefined,
        explain: `${m.name} ${c.unitCost.toLocaleString("ja-JP")} 円${c.kind === "provisional" ? " (仮原価)" : ""} × ${qty}${Number(bl.qty) !== 1 ? ` (係数 ${bl.qty})` : ""}${inferred ? ` — ${inferred}` : ""}`,
      });
    });
  }
  return { usages, unmatched };
}

/* ---------------- 材料構成のない畳の明細 (銘柄で計算) ---------------- */

const TATAMI_MATERIAL_KINDS: MaterialKind[] = ["omote", "chem_omote", "heri", "doko"];

/** 銘柄で計算できるか (材料マスタに単価のある畳の材料がある) */
export function brandReady(db: Pick<Database, "materials" | "materialCosts">): boolean {
  const priced = new Set((db.materialCosts ?? []).map((c) => c.materialId));
  return (db.materials ?? []).some((m) => m.active && TATAMI_MATERIAL_KINDS.includes(m.kind) && priced.has(m.id));
}

/** 材料原価を自動で計算できるか (材料構成があるか、銘柄で計算できるか、決まった原価がある) */
export function costingReady(db: Pick<Database, "boms" | "materials" | "materialCosts"> & Partial<Pick<Database, "settings">>): boolean {
  return (db.boms ?? []).length > 0 || brandReady(db) || Boolean(db.settings && tatamiCostDefaults({ settings: db.settings }).fixed?.length);
}

interface BrandCtx {
  index: BrandIndex;
  materials: Map<string, Material>;
  heriDefault?: Material;
  dokoDefault?: Material;
  /** 畳縁の明細がある (畳の行では縁を数えない) */
  heriLines: boolean;
  /** 材料構成で縁を数えた (畳縁の明細を数えない) */
  bomHeri: boolean;
  aliases: TatamiAlias[];
  /** 受注のほかの畳の行の畳表が 1 種類だけ (銘柄の書いていない「半帖」の行に使う) */
  orderOmote?: Material;
  /** 移行した明細: 床だけの行 (「古床処分」「建材床」) がある = 畳の行は新調 */
  ledgerNew: boolean;
  /** 移行した明細: 床だけの行のほかに畳の行がある */
  ledgerTatami: boolean;
  /** 移行した明細: 床だけの行の品名 (畳床の種類を読む) */
  ledgerDokoText: string;
}

/**
 * 明細 1 行の畳の材料の数え方。"none" = 材料を使わない行 (加工・値引き・畳でない工事)、"unknown" = 畳表の銘柄だけの行など (要確認)。
 * 「縁」の言葉がなくても畳縁の銘柄だけの行 (「アラベスク570」) は畳縁の行、仕様にマイトスタットとある加工の行はマイトスタットの行
 */
function lineInfoOf(index: BrandIndex, line: CostingLine): TatamiLineInfo | "doko" | "doko_fee" | "none" | "unknown" {
  if (line.ledger) return ledgerLineInfo(index, ledgerItemName(line.label), Number(line.qty));
  const name = line.name ?? line.label;
  const specText = line.name ? line.spec : undefined;
  const qty = Number(line.qty);
  const info = tatamiLineInfo(name, specText, qty, line.heriOnly ? { kind: "heri" } : undefined);
  if (info) return info;
  if (!(qty > 0)) return "none";
  const text = `${name} ${specText ?? ""}`;
  // 「防虫加工 / マイトスタット まきこみ」(品名が加工の言葉で、仕様にマイトスタット)
  const mite = miteKindOf(text);
  if (mite) return { kind: "mite", mite, pieces: Number.isInteger(qty) ? qty : Math.ceil(qty), equiv: qty };
  if (lineKind(name, specText)) return "none";
  if (findBrand(index, "heri", text).material) return { kind: "heri", pieces: Number.isInteger(qty) ? qty : Math.ceil(qty), equiv: qty };
  if (findBrand(index, "omote", text).material) return "unknown";
  return "none";
}

function brandContext(db: Database, lines: CostingLine[], boms: Map<string, Bom | undefined>, date: string): BrandCtx {
  const materials = new Map((db.materials ?? []).map((m) => [m.id, m]));
  const d = tatamiCostDefaults(db);
  const active = (id: string | undefined, kind: MaterialKind) => {
    const m = id ? materials.get(id) : undefined;
    return m && materialUsableOn(m, date) && m.kind === kind ? m : undefined;
  };
  const index = brandIndex(db, date);
  let heriLines = false;
  let bomHeri = false;
  let ledgerNew = false;
  let ledgerTatami = false;
  const dokoTexts: string[] = [];
  const omotes = new Map<string, Material>();
  for (const l of lines) {
    const b = boms.get(l.key);
    if (b) {
      if (b.lines.some((x) => x.materialKind === "heri")) bomHeri = true;
      continue;
    }
    if (l.itemCategory !== "tatami") continue;
    const info = lineInfoOf(index, l);
    if (info === "doko" || info === "doko_fee") {
      ledgerNew = true;
      dokoTexts.push(ledgerItemName(l.label));
    }
    if (typeof info !== "object") continue;
    if (l.ledger && info.kind === "tatami") ledgerTatami = true;
    if (info.kind === "heri") heriLines = true;
    if (info.kind === "tatami" && info.tatami !== "ura" && !l.ledger) {
      const m = findBrand(index, "omote", `${l.name ?? l.label} ${l.name ? (l.spec ?? "") : ""}`).material;
      if (m) omotes.set(m.id, m);
    }
  }
  return { index, materials, heriDefault: active(d.heriId, "heri"), dokoDefault: active(d.dokoId, "doko"), heriLines, bomHeri, aliases: d.aliases ?? [], orderOmote: omotes.size === 1 ? [...omotes.values()][0] : undefined, ledgerNew, ledgerTatami, ledgerDokoText: dokoTexts.join(" / ") };
}

/** 製造仕様・明細で選んだ材料 (種類が合うものだけ) */
function chosenMaterial(ctx: BrandCtx, id: string | undefined, kinds: MaterialKind[]): Material | undefined {
  const m = id ? ctx.materials.get(id) : undefined;
  return m && kinds.includes(m.kind) ? m : undefined;
}

/**
 * 材料構成のない畳の明細 1 行の材料 (undefined = 材料が分からない明細 → 要確認の一覧、[] = 材料を使わない明細)
 */
function brandUsages(db: Database, ctx: BrandCtx, line: CostingLine, date: string, spec: SpecChoice, sub: ReturnType<typeof ruleAt>, opts: PlanOptions): PlannedUsage[] | undefined {
  const hintText = opts.hintText ?? "";
  const pendingOf = (part: string) => opts.pending?.[`${line.key}:${part}`];
  const name = line.ledger ? ledgerItemName(line.label) : (line.name ?? line.label);
  const specText = line.name && !line.ledger ? line.spec : undefined;
  const qty = Number(line.qty);
  let info = lineInfoOf(ctx.index, line);
  if (info === "none" || info === "doko_fee") return [];
  // 移行した明細の床だけの行: 同じ受注の畳の行を新調にする印 (行そのものは材料なし)。畳の行がなければ材料が分からない
  if (info === "doko") return ctx.ledgerTatami ? [] : undefined;
  if (info === "unknown") return undefined;
  if (line.ledger && ctx.ledgerNew && info.kind === "tatami" && info.tatami === "omote") info = { ...info, tatami: "new" };
  const text = `${name} ${specText ?? ""}`;
  const hints = dokoHints(applyDokoAliases(`${text} / ${line.ledger && ctx.ledgerDokoText ? `${ctx.ledgerDokoText} / ` : ""}${hintText}`, ctx.aliases));
  const out: PlannedUsage[] = [];
  const base = (part: string) => ({ lineKey: `${line.key}:${part}`, bomId: undefined, productLabel: line.label, sheets: line.qty });
  const pick = (part: string, kinds: MaterialKind[]) => chosenMaterial(ctx, spec[`${line.key}:${part}`]?.materialId, kinds);
  /** 材料 1 つの行 (材料がなければ要確認) */
  const push = (part: string, kind: MaterialKind, q: number, m: Material | undefined, why: { assumed?: boolean; inferred?: string; review?: string }) => {
    const n = round4(q);
    if (!m) {
      out.push({ ...base(part), materialKind: kind, qty: n, itemCategory: line.itemCategory, needsReview: true, reviewNote: why.review ?? `${MATERIAL_KIND_LABEL[kind]}を選んでください`, explain: "要確認 (原価に入れていません)" });
      return;
    }
    const c = costAt(db, m.id, date);
    if (!c) {
      out.push({ ...base(part), materialKind: m.kind, materialId: m.id, qty: n, itemCategory: m.itemCategory || line.itemCategory, needsReview: true, reviewNote: `${m.name}の ${date} 時点の単価がありません`, explain: "要確認 (単価なし)" });
      return;
    }
    out.push({
      ...base(part),
      materialKind: m.kind,
      materialId: m.id,
      qty: n,
      itemCategory: m.itemCategory || line.itemCategory,
      unitCost: c.unitCost,
      costId: c.id,
      amount: qtyTimesCost(n, c.unitCost),
      ...(m.kind === "doko" ? { spec: { dokoType: m.spec, thickness: m.thickness, size: m.size, ...(why.inferred ? { inferred: why.inferred } : {}) } } : why.inferred ? { spec: { inferred: why.inferred } } : {}),
      assumed: why.assumed || undefined,
      explain: `${m.name} ${c.unitCost.toLocaleString("ja-JP")} 円${c.kind === "provisional" ? " (仮原価)" : ""} × ${n}${why.inferred ? ` — ${why.inferred}` : ""}`,
    });
  };
  const subRow = (pieces: number) => {
    const n = round4(pieces);
    const unit = Number(sub.value);
    out.push({ ...base("sub"), materialKind: "sub", qty: n, itemCategory: line.itemCategory, unitCost: unit, costId: sub.ruleId ?? "default:sub_material.unit_cost", amount: qtyTimesCost(n, unit), explain: `副資材 ${unit} 円 × ${n} 枚` });
  };
  const mainKind: MaterialKind = info.kind === "heri" ? "heri" : info.kind === "mite" ? "sub" : "omote";
  if (!isSheetUnit(line.unit, qty)) {
    out.push({ ...base(mainKind), materialKind: mainKind, qty: round4(qty), itemCategory: line.itemCategory, needsReview: true, reviewNote: `単位が「${line.unit}」のため枚数が分かりません (材料原価の画面で材料と数量を確かめてください)`, explain: "要確認 (原価に入れていません)" });
    return out;
  }
  /** 縁: 選んだ材料 → 売上確定のときに入力した品番 → 文の銘柄 → 既定の縁 */
  const heriOf = (search: string): { m?: Material; why: { assumed?: boolean; inferred?: string; review?: string } } => {
    const chosen = pick("heri", ["heri"]);
    if (chosen) return { m: chosen, why: {} };
    const typed = pendingOf("heri");
    if (typed) {
      // 入力した品番が原価表 (読み替えを含む) にあればその材料。なければ原価未設定 (本部・管理者が原価を設定するまで原価に入れない)
      const typedHit = resolveHeriIn(ctx.index, typed);
      if (typedHit) return { m: typedHit, why: { inferred: `売上確定のときの入力「${typed}」` } };
      return { why: { review: `原価表にない縁の品番「${typed}」(本部・管理者が原価を設定すると計算します)` } };
    }
    const hit = findBrand(ctx.index, "heri", search);
    if (hit.material) return { m: hit.material, why: {} };
    if (hit.ambiguous) return { why: { review: `畳縁の名前が 2 つ以上の材料に当たります (${hit.ambiguous.map((m) => m.name).join("・")})` } };
    if (ctx.heriDefault) return { m: ctx.heriDefault, why: { assumed: true, inferred: `明細に畳縁の銘柄がないため、既定の縁「${ctx.heriDefault.name}」で計算` } };
    return { why: { review: "明細に畳縁の銘柄がありません (材料マスタの畳縁から選んでください)" } };
  };
  if (info.kind === "mite") {
    const m = pick("mite", ["sub", "other"]) ?? findBrand(ctx.index, "mite", "マイトスタット").material;
    push("mite", "sub", info.pieces, m, { review: "材料マスタにマイトスタットがありません" });
    return out;
  }
  const noHeri = opts.none?.has(`${line.key}:heri`) ?? false;
  if (info.kind === "heri") {
    if (ctx.bomHeri || noHeri) return out;
    const h = heriOf(text);
    push("heri", "heri", info.pieces, h.m, h.why);
    return out;
  }
  // 畳の行: 畳表 (表替え・新調)
  if (info.tatami !== "ura") {
    const chosen = pick("omote", ["omote", "chem_omote"]);
    const found = chosen ? { material: chosen } : findBrand(ctx.index, "omote", text, hints.sizeClass);
    // 銘柄の書いていない行 (「畳表替え 半帖」) は、同じ受注の畳表が 1 種類ならその畳表
    const same = !found.material && !found.ambiguous && !line.ledger ? ctx.orderOmote : undefined;
    const hit = same ? { material: same } : found;
    push("omote", hit.material?.kind ?? "omote", info.equiv, hit.material, {
      ...(same ? { inferred: `同じ受注の畳表「${same.name}」で計算` } : {}),
      ...("assumedSize" in hit && hit.assumedSize ? { assumed: true, inferred: `寸法が分からないため「${hit.material?.name}」で計算` } : {}),
      review: "ambiguous" in hit && hit.ambiguous ? `畳表の名前が 2 つ以上の材料に当たります (${hit.ambiguous.map((m) => m.name).join("・")})` : "明細に畳表の銘柄がありません (材料マスタの畳表から選んでください)",
    });
  }
  // 畳縁 (縁無と、畳縁の明細がある受注は数えない)
  if (!info.herinashi && !ctx.heriLines && !noHeri) {
    const h = heriOf(heriText(text));
    push("heri", "heri", info.pieces, h.m, h.why);
  }
  // 畳床 (新調): 選んだ材料 → 見積の明細で選んだ畳床 → 品名・手書きのサイズ・畳の仕様から判定 → 既定の畳床
  if (info.tatami === "new") {
    const chosen = pick("doko", ["doko"]) ?? chosenMaterial(ctx, line.dokoMaterialId, ["doko"]);
    const typed = chosen ? undefined : pendingOf("doko");
    if (chosen) push("doko", "doko", info.equiv, chosen, {});
    else if (typed) {
      // 売上確定のときに選んだ・書いた畳床が原価表にない (選択肢にない組み合わせ・自由記述): 読み替え・同じ名前・仕様で 1 つに決まれば使う
      const m = resolveDokoText(db, typed, date);
      push("doko", "doko", info.equiv, m, m ? { inferred: `売上確定のときの入力「${typed}」` } : { review: `原価表にない畳床「${typed}」(本部・管理者が原価を設定すると計算します)` });
    } else {
      const p = pickDoko(db, hints, ctx.dokoDefault?.id, { near: true, date });
      push("doko", "doko", info.equiv, p.material, { assumed: p.assumed, inferred: p.material ? p.reason : undefined, review: p.reason });
    }
  }
  subRow(info.pieces);
  return out;
}

export interface UnresolvedWord {
  /** 明細の品名・仕様 */
  label: string;
  /** 決まらなかった材料 (畳表・畳縁・畳床・材料の分からない明細) */
  part: string;
  count: number;
  /** 例の受注 (最大 3 件) */
  orders: { id: string; number: string }[];
}

/**
 * 明細の書き方で材料が決まらなかったもの (材料マスタの「読み替え」に登録すれば次から自動)。
 * 新システムの受注 (取消を除く) のうち、売上日が since 以降か、まだ売上になっていないもの。
 * factOf (売上の分析の明細 facts.ts) を渡すと、移行した受注 (売上日が「自動計算を始める月」から・since 以降) の明細も入れる
 */
export function unresolvedTatamiWords(db: Database, since: string, limit = 30, factOf?: (orderId: string) => Pick<OrderFact, "items" | "itemSource" | "total"> | undefined): UnresolvedWord[] {
  if (!brandReady(db)) return [];
  const notes = productionNoteIndex(db);
  const defaults = tatamiCostDefaults(db);
  const today = new Date().toISOString().slice(0, 10);
  const out = new Map<string, UnresolvedWord>();
  const add = (label: string, part: string, o: Order) => {
    const k = `${part}\u0000${label}`;
    const w = out.get(k) ?? out.set(k, { label, part, count: 0, orders: [] }).get(k)!;
    w.count++;
    if (w.orders.length < 3 && !w.orders.some((x) => x.id === o.id)) w.orders.push({ id: o.id, number: o.number });
  };
  const usedOrders = new Set((db.materialUsages ?? []).map((u) => u.orderId));
  for (const o of db.orders) {
    if (o.status === "cancelled" || o.deleted) continue;
    const migrated = o.source === "import";
    if (migrated ? !factOf || !o.salesDate || !autoCostsOrder(defaults, o) : !o.quoteId) continue;
    if (o.salesDate && o.salesDate < since) continue;
    if (usedOrders.has(o.id)) continue;
    const r = autoUsage(db, o, migrated ? factOf!(o.id) : undefined, o.salesDate ?? today, notes.get(o.id) ?? "");
    for (const u of r.usages) {
      if (!(u.needsReview || u.amount === undefined)) continue;
      if (u.materialKind === "doko" && !/銘柄|2 つ以上/.test(u.reviewNote ?? "")) add(u.productLabel ?? "", "畳床の仕様", o);
      else if (/銘柄|2 つ以上/.test(u.reviewNote ?? "")) add(u.productLabel ?? "", MATERIAL_KIND_LABEL[u.materialKind] ?? u.materialKind, o);
    }
    for (const l of r.unmatched) add(l.label, "材料の分からない明細", o);
  }
  return [...out.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ja")).slice(0, limit);
}

/**
 * 原価の行を登録していない受注の材料原価を、売上明細の商品・数量と材料構成 (なければ明細の銘柄) から自動で計算する (保存はしない。元帳・画面で使う)。
 * 材料構成も畳の材料の単価もない間は計算しない (畳のすべての受注が「要確認」にならないように)。
 * hintText = 製造の予定のメモ (doko.ts の productionNoteIndex)。手書きの見積書のサイズと人が入れた畳の仕様 (部屋ごと) も足す
 */
export function autoUsage(db: Database, order: Pick<Order, "quoteId" | "category" | "total" | "siteInfo" | "tatamiRooms"> & Partial<Pick<Order, "tatamiMaterials">>, fact: Pick<OrderFact, "items" | "itemSource" | "total"> | undefined, date: string, hintText = "", opts: { ignoreNone?: boolean } = {}): { usages: PlannedUsage[]; unmatched: CostingLine[] } {
  if (!costingReady(db)) return { usages: [], unmatched: [] };
  const lines = costingLines(db, order, fact);
  if (!lines.length) return { usages: [], unmatched: [] };
  // 売上確定のときに選んだ縁の品番・畳床 (src/lib/mgmt/tatami-choice.ts)。ignoreNone = 「縁を使わない」を選んだ明細も縁の行を出す (売上確定の画面の欄を作るとき)
  const c = choiceSpec(order.tatamiMaterials);
  return planUsage(db, lines, date, c.spec, { hintText: [hintText, tatamiSpecHint(db, order)].filter(Boolean).join(" / "), pending: c.pending, none: opts.ignoreNone ? undefined : c.none });
}

/**
 * 見積の明細で畳床を選べるようにするための情報: 畳床の材料の一覧と、材料が決まっていない畳床の行を持つ材料構成
 * (商品で決まるもの = productIds、品名で決まるもの = matchNames。品名は空白を除いて比べる)
 */
export function dokoChoiceInfo(db: Pick<Database, "boms" | "materials" | "materialCosts">, date: string): { options: { id: string; label: string }[]; productIds: string[]; matchNames: string[] } {
  const options = (db.materials ?? [])
    .filter((m) => materialUsableOn(m) && m.kind === "doko")
    .map((m) => ({ id: m.id, label: `${m.name}${m.thickness ? ` ${m.thickness}mm` : ""}${m.size ? ` ${SIZE_LABEL[m.size] ?? m.size}` : ""}${costAt(db, m.id, date) ? "" : " (単価なし)"}` }));
  if (!options.length) return { options, productIds: [], matchNames: [] };
  const boms = (db.boms ?? []).filter((b) => activeBom(b, date) && b.lines.some((l) => l.materialKind === "doko" && !l.materialId));
  return {
    options,
    productIds: boms.flatMap((b) => (b.productId ? [b.productId] : [])),
    matchNames: boms.flatMap((b) => (b.matchName ? [b.matchName.replace(/[\s　]/g, "")] : [])),
  };
}

/** 受注の原価に数える使用の行 (一番進んだ段階の、有効な行) */
export function countedUsages(db: Pick<Database, "materialUsages">, orderId: string): MaterialUsage[] {
  const rows = (db.materialUsages ?? []).filter((u) => u.orderId === orderId && u.status === "active");
  if (!rows.length) return [];
  const top = Math.max(...rows.map((u) => STAGE_RANK[u.stage]));
  return rows.filter((u) => STAGE_RANK[u.stage] === top);
}

/** 受注ごとの数える使用の行 (全件を 1 回で) */
export function countedUsageIndex(db: Pick<Database, "materialUsages">): Map<string, MaterialUsage[]> {
  const byOrder = new Map<string, MaterialUsage[]>();
  for (const u of db.materialUsages ?? []) if (u.status === "active") (byOrder.get(u.orderId) ?? byOrder.set(u.orderId, []).get(u.orderId)!).push(u);
  const out = new Map<string, MaterialUsage[]>();
  for (const [id, rows] of byOrder) {
    const top = Math.max(...rows.map((u) => STAGE_RANK[u.stage]));
    out.set(id, rows.filter((u) => STAGE_RANK[u.stage] === top));
  }
  return out;
}

/**
 * 使用の行を登録する (mutate の中で呼ぶ)。同じ受注の、同じか前の段階の有効な行は superseded にする
 * (実績の行を入れ直すときは前の実績の行を reversed にする)。行は消さない
 */
export function recordUsages(db: Database, order: Pick<Order, "id" | "storeId">, storeId: Order["storeId"], stage: MaterialUsage["stage"], planned: PlannedUsage[], input: { userId: string; now: string; date: string; source: MaterialUsage["source"]; makeId: () => string }): MaterialUsage[] {
  for (const u of db.materialUsages) {
    if (u.orderId !== order.id || u.status !== "active") continue;
    if (STAGE_RANK[u.stage] < STAGE_RANK[stage]) u.status = "superseded";
    else if (u.stage === stage) u.status = stage === "actual" ? "reversed" : "superseded";
  }
  const rows: MaterialUsage[] = planned.map((p) => ({
    id: input.makeId(),
    orderId: order.id,
    storeId,
    materialId: p.materialId,
    materialKind: p.materialKind,
    itemCategory: p.itemCategory,
    qty: p.qty,
    unitCost: p.unitCost,
    costId: p.costId,
    amount: p.amount,
    stage,
    source: input.source,
    bomId: p.bomId,
    productLabel: p.productLabel,
    sheets: p.sheets,
    spec: p.spec,
    needsReview: p.needsReview,
    reviewNote: p.reviewNote,
    status: "active",
    date: input.date,
    createdBy: input.userId,
    createdAt: input.now,
    ...(stage === "actual" ? { confirmedBy: input.userId, confirmedAt: input.now } : {}),
  }));
  db.materialUsages.push(...rows);
  return rows;
}
