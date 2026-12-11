import type { Database, Material, MaterialCost, PurchaseInvoice } from "@/lib/db/types";
import { billFields, billMeta } from "@/lib/bills/inbox";
import { listStocktakes, nameKey, nameSimilarity, round2, type Stocktake, type StocktakeItem, type StocktakeLine, type StocktakePrice } from "./model";

/**
 * 棚卸の単価 (税抜) を決める (棚卸 → 単価の出どころを画面に出す)
 * ------------------------------------------------------------
 * 優先順:
 * 1. 手で直した単価 (本部スタッフ・管理者)
 * 2. 棚卸日までの仕入先の請求書の明細: 品目の名前・別表記・覚えた名前 (priceKeys) と明細の名前 (または 名前 + 仕様) が
 *    同じもの (nameKey で比べる) のうち一番新しいもの。品目に仕入先が決まっていれば同じ仕入先の請求書だけ。
 *    登録した仕入請求書と、受信箱・書類取込で読み取ってまだ登録していない請求書 (取込書類 kind = supplier_invoice) の両方。
 *    同じ日なら登録した仕入請求書が先。明細の単価が税込か税抜かは明細の合計と請求書の合計で決め (lineTaxBasis)、
 *    税込なら請求書の消費税の割合 (10% / 8%) で税抜にする
 * 3. 管理会計の原価表 (material_costs。棚卸日に有効な単価。品目の材料、なければ同じ名前の材料)
 * 4. 前回の確定した棚卸の単価 (同じ品目。旧・新の単価で 2 行あるときは後の行)
 * 確定した棚卸は行に写した単価のまま (ここでは計算し直さない)
 */

export interface PurchaseHit {
  key: string;
  /** purchase = 登録した仕入請求書 / inbox = 読み取ってまだ登録していない請求書 (取込書類) */
  via: "purchase" | "inbox";
  /** 仕入請求書の ID (via = inbox は取込書類の ID) */
  purchaseId: string;
  number: string;
  supplierId: string;
  supplierName: string;
  date: string;
  createdAt: string;
  name: string;
  spec?: string;
  qty: number;
  unit: string;
  /** 明細に書かれた単価 */
  unitPriceIncl: number;
  /** 税抜の単価 */
  unitPrice: number;
  rate: number;
  /** 明細の単価が税込 (= rate で割った) */
  taxIncluded: boolean;
  /** 明細の合計が請求書の税込・税抜のどちらの合計とも合わない (税込として計算。画面で確かめる) */
  basisUnsure?: boolean;
}

export interface PriceIndex {
  date: string;
  byKey: Map<string, PurchaseHit[]>;
  hits: PurchaseHit[];
  materials: Material[];
  costs: Database["materialCosts"];
  /** 店舗 → 前回の確定した棚卸 (この棚卸日より前で一番新しいもの) */
  previous: Map<string, Stocktake | undefined>;
  stocktakes: Stocktake[];
}

/** 請求書の消費税の割合 (8% に近ければ 8%、ほかは 10%。消費税 0 円 = 税込と税抜が同じ) */
export function invoiceTaxRate(p: Pick<PurchaseInvoice, "amount" | "taxAmount">): number {
  const tax = Number(p.taxAmount) || 0;
  const base = (Number(p.amount) || 0) - tax;
  if (tax <= 0 || base <= 0) return 0;
  const r = tax / base;
  return Math.abs(r - 0.08) < 0.012 ? 0.08 : 0.1;
}

const EXCLUDED_STATUS = new Set(["rejected", "disputed"]);

type LineLike = { qty?: number; unitPrice?: number; amount?: number };

/**
 * 明細の単価が税込か税抜か: 明細の合計が 請求書の税抜の合計 (請求金額 − 消費税) に合えば税抜、請求金額に合えば税込。
 * どちらにも合わない (一部の明細だけ登録・繰越や値引きを含む請求書) ときは仕入の明細の決まり (税込) のまま、sure = false。
 * 消費税のない請求書は税込と税抜が同じ (included = false)
 */
export function lineTaxBasis(total: number | undefined, tax: number | undefined, items: LineLike[]): { included: boolean; sure: boolean } {
  const t = Number(tax) || 0;
  const amt = Number(total) || 0;
  if (t <= 0 || amt <= 0) return { included: false, sure: true };
  const sum = items.reduce((s, i) => s + (typeof i.amount === "number" && Number.isFinite(i.amount) ? i.amount : (Number(i.qty) || 0) * (Number(i.unitPrice) || 0)), 0);
  const excl = amt - t;
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.005);
  if (near(sum, excl)) return { included: false, sure: true };
  if (near(sum, amt)) return { included: true, sure: true };
  return { included: true, sure: false };
}

type HitBase = Omit<PurchaseHit, "key" | "name" | "spec" | "qty" | "unit" | "unitPriceIncl" | "unitPrice">;

function pushLines(hits: PurchaseHit[], base: HitBase, items: { name?: string; spec?: string; qty?: number; unit?: string; unitPrice?: number }[]): void {
  for (const it of items) {
    const price = Number(it.unitPrice);
    if (!it.name || !Number.isFinite(price) || price <= 0) continue;
    const unitPrice = base.taxIncluded ? round2(price / (1 + base.rate)) : round2(price);
    const hit = { ...base, name: it.name, spec: it.spec, qty: Number(it.qty) || 0, unit: it.unit ?? "", unitPriceIncl: price, unitPrice };
    hits.push({ ...hit, key: nameKey(it.name) });
    if (it.spec?.trim()) hits.push({ ...hit, key: nameKey(`${it.name}${it.spec}`) });
  }
}

/** 単価の計算に使う表 (documents = 読み取ってまだ登録していない請求書。なければ使わない) */
export type PriceDb = Pick<Database, "purchases" | "suppliers" | "materials" | "materialCosts" | "settings" | "stores"> & Partial<Pick<Database, "documents">>;

export function buildPriceIndex(db: PriceDb, date: string): PriceIndex {
  const supplierName = new Map((db.suppliers ?? []).map((s) => [s.id, s.name]));
  const hits: PurchaseHit[] = [];
  for (const p of db.purchases ?? []) {
    if (!p.invoiceDate || p.invoiceDate > date || EXCLUDED_STATUS.has(p.status)) continue;
    const rate = invoiceTaxRate(p);
    const basis = lineTaxBasis(p.amount, p.taxAmount, p.items ?? []);
    pushLines(hits, { via: "purchase", purchaseId: p.id, number: p.supplierInvoiceNo || p.number, supplierId: p.supplierId, supplierName: supplierName.get(p.supplierId) ?? "", date: p.invoiceDate, createdAt: p.createdAt ?? "", rate, taxIncluded: basis.included && rate > 0, ...(basis.sure ? {} : { basisUnsure: true }) }, p.items ?? []);
  }
  // 読み取ってまだ仕入請求書にしていない請求書 (登録した書類は linkedId があり、上の仕入請求書で数える)
  for (const d of db.documents ?? []) {
    if (d.kind !== "supplier_invoice" || d.status === "discarded" || d.linkedId) continue;
    const f = billFields(d);
    if (!f.invoiceDate || f.invoiceDate > date || !f.items.length) continue;
    const supplierId = billMeta(d)?.supplierId ?? "";
    const rate = invoiceTaxRate({ amount: f.amount ?? 0, taxAmount: f.taxAmount ?? 0 });
    const basis = lineTaxBasis(f.amount, f.taxAmount, f.items);
    pushLines(hits, { via: "inbox", purchaseId: d.id, number: f.invoiceNo || d.fileName, supplierId, supplierName: (supplierId && supplierName.get(supplierId)) || f.supplierName || "", date: f.invoiceDate, createdAt: d.uploadedAt ?? "", rate, taxIncluded: basis.included && rate > 0, ...(basis.sure ? {} : { basisUnsure: true }) }, f.items);
  }
  const byKey = new Map<string, PurchaseHit[]>();
  for (const h of hits) {
    if (!h.key) continue;
    const list = byKey.get(h.key) ?? [];
    list.push(h);
    byKey.set(h.key, list);
  }
  const stocktakes = listStocktakes(db);
  return { date, byKey, hits, materials: db.materials ?? [], costs: db.materialCosts ?? [], previous: new Map(), stocktakes };
}

/** 新しい順 (同じ日なら登録した仕入請求書が先) */
const latest = (a: PurchaseHit, b: PurchaseHit) => b.date.localeCompare(a.date) || (a.via === b.via ? 0 : a.via === "purchase" ? -1 : 1) || b.createdAt.localeCompare(a.createdAt) || b.purchaseId.localeCompare(a.purchaseId);

/** 品目 (または行) の照合のキー: 名前・別表記・覚えた名前 */
export function priceKeysOf(line: Pick<StocktakeLine, "name">, item?: Pick<StocktakeItem, "name" | "aliases" | "priceKeys">): string[] {
  const all = [line.name, item?.name, ...(item?.aliases ?? []), ...(item?.priceKeys ?? [])].map((s) => nameKey(s ?? "")).filter(Boolean);
  return [...new Set(all)];
}

/** 棚卸日までの一番新しい仕入の明細 */
export function purchasePrice(idx: PriceIndex, line: Pick<StocktakeLine, "name">, item?: Pick<StocktakeItem, "name" | "aliases" | "priceKeys" | "supplierId">): PurchaseHit | undefined {
  const found: PurchaseHit[] = [];
  for (const k of priceKeysOf(line, item)) for (const h of idx.byKey.get(k) ?? []) found.push(h);
  const list = item?.supplierId ? found.filter((h) => h.supplierId === item.supplierId) : found;
  return list.sort(latest)[0];
}

function costOn(costs: MaterialCost[], materialId: string, date: string): MaterialCost | undefined {
  return costs
    .filter((c) => c.materialId === materialId && c.validFrom <= date && (!c.validTo || date <= c.validTo))
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom) || b.createdAt.localeCompare(a.createdAt))[0];
}

/** 管理会計の原価表の単価 (品目の材料、なければ名前が同じ材料。削除した材料は削除した日まで) */
export function materialPrice(idx: PriceIndex, line: Pick<StocktakeLine, "name">, item?: Pick<StocktakeItem, "name" | "aliases" | "priceKeys" | "materialId">): { material: Material; cost: MaterialCost } | undefined {
  const usable = (m: Material) => m.active && (!m.deletedAt || idx.date <= m.deletedAt.slice(0, 10));
  const cands: Material[] = [];
  if (item?.materialId) {
    const m = idx.materials.find((x) => x.id === item.materialId);
    if (m) cands.push(m);
  } else {
    const keys = new Set(priceKeysOf(line, item));
    for (const m of idx.materials) if (usable(m) && (keys.has(nameKey(m.name)) || (m.supplierCode && keys.has(nameKey(m.supplierCode))))) cands.push(m);
  }
  for (const m of cands) {
    const cost = costOn(idx.costs, m.id, idx.date);
    if (cost && cost.unitCost >= 0) return { material: m, cost };
  }
  return undefined;
}

/** 前回の確定した棚卸の単価 (同じ品目 → 同じ名前。2 行あれば後の行) */
export function previousPrice(idx: PriceIndex, storeId: string, line: Pick<StocktakeLine, "name" | "itemId">): { st: Stocktake; line: StocktakeLine; prices: number[] } | undefined {
  if (!idx.previous.has(storeId)) idx.previous.set(storeId, idx.stocktakes.find((s) => s.storeId === storeId && s.status === "confirmed" && s.date < idx.date));
  const prev = idx.previous.get(storeId);
  if (!prev) return undefined;
  const key = nameKey(line.name);
  const same = prev.lines.filter((l) => l.unitPrice !== undefined && (line.itemId ? l.itemId === line.itemId : nameKey(l.name) === key));
  if (!same.length) return undefined;
  return { st: prev, line: same[same.length - 1], prices: [...new Set(same.map((l) => l.unitPrice!))] };
}

const yenText = (n: number) => `${n.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} 円`;
const slash = (d: string) => d.replaceAll("-", "/");

export interface ResolvedPrice {
  unitPrice: number;
  price: StocktakePrice;
}

/** 行の単価と出どころ (記入中・確認中の棚卸。確定した棚卸は effectivePrice を使う) */
export function resolvePrice(idx: PriceIndex, storeId: string, line: StocktakeLine, item?: StocktakeItem): ResolvedPrice | undefined {
  if (line.manualPrice !== undefined) return { unitPrice: line.manualPrice, price: { source: "manual", ref: line.manualBy, label: "手で入力した単価" } };
  if (line.lot && !line.lot.last) return { unitPrice: line.lot.prevPrice, price: { source: "previous", label: `前回の棚卸の旧単価の行 (${yenText(line.lot.prevPrice)})` } };
  const p = purchasePrice(idx, line, item);
  if (p) {
    const tax = p.taxIncluded ? ` 税込 ${yenText(p.unitPriceIncl)} → 税抜` : p.rate ? " 税抜" : "";
    const unsure = p.basisUnsure ? " (明細の合計が請求書の合計と合わないため税込として計算。請求書で確かめてください)" : "";
    return { unitPrice: p.unitPrice, price: { source: p.via === "inbox" ? "inbox" : "purchase", ref: p.purchaseId, date: p.date, supplier: p.supplierName || undefined, label: `${p.number} ${slash(p.date)}${p.supplierName ? ` ${p.supplierName}` : ""} 「${p.name}${p.spec ? ` ${p.spec}` : ""}」${tax}${unsure}` } };
  }
  const m = materialPrice(idx, line, item);
  if (m) return { unitPrice: round2(m.cost.unitCost), price: { source: "material", ref: m.material.id, date: m.cost.validFrom, label: `${m.material.name} (${slash(m.cost.validFrom)} から${m.cost.kind === "provisional" ? "・仮原価" : ""})` } };
  if (line.lot) return { unitPrice: line.lot.prevPrice, price: { source: "previous", label: `前回の棚卸の新単価の行 (${yenText(line.lot.prevPrice)})` } };
  const prev = previousPrice(idx, storeId, line);
  if (prev) return { unitPrice: prev.line.unitPrice!, price: { source: "previous", ref: prev.st.date, date: prev.st.date, label: `${slash(prev.st.date)} の棚卸${prev.prices.length > 1 ? ` (単価 ${prev.prices.map(yenText).join("・")} の ${prev.prices.length} 行。後の行の単価)` : ""}` } };
  return undefined;
}

/** 行の単価 (確定した棚卸は行に写した単価。そのほかは計算) */
export function effectivePrice(idx: PriceIndex, st: Pick<Stocktake, "status" | "storeId">, line: StocktakeLine, item?: StocktakeItem): ResolvedPrice | undefined {
  if (st.status === "confirmed" || line.via === "import") return line.unitPrice !== undefined ? { unitPrice: line.unitPrice, price: line.price ?? { source: "manual" } } : undefined;
  return resolvePrice(idx, st.storeId, line, item);
}

/**
 * 仕入の明細の候補 (自動で決まらない行に、似た名前の明細を出す。選ぶと名前を覚えて次から自動)。
 * 品目に仕入先が決まっていれば同じ仕入先だけ。同じ明細の名前は一番新しいもの 1 つ
 */
export function priceCandidates(idx: PriceIndex, line: Pick<StocktakeLine, "name">, item?: Pick<StocktakeItem, "name" | "aliases" | "priceKeys" | "supplierId">, limit = 8): (PurchaseHit & { score: number })[] {
  const names = [line.name, item?.name, ...(item?.aliases ?? [])].filter((s): s is string => Boolean(s));
  const best = new Map<string, PurchaseHit & { score: number }>();
  for (const h of idx.hits) {
    if (item?.supplierId && h.supplierId !== item.supplierId) continue;
    const text = `${h.name}${h.spec ?? ""}`;
    const score = Math.max(...names.map((n) => Math.max(nameSimilarity(n, text), nameSimilarity(n, h.name))));
    if (score < 0.35) continue;
    const cur = best.get(h.key);
    if (!cur || latest(cur, h) > 0 || (cur.purchaseId === h.purchaseId && score > cur.score)) best.set(h.key, { ...h, score: Math.max(score, cur?.score ?? 0) });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || latest(a, b)).slice(0, limit);
}
