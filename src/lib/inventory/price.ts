import type { Database, Material, MaterialCost, PurchaseInvoice } from "@/lib/db/types";
import { billFields, billMeta } from "@/lib/bills/inbox";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { listStocktakes, nameKey, nameSimilarity, round2, storeLabel, type PriceRule, type Stocktake, type StocktakeItem, type StocktakeLine, type StocktakePrice } from "./model";

/**
 * 棚卸の単価 (税抜) を決める (棚卸 → 単価の出どころを画面に出す)
 * ------------------------------------------------------------
 * 優先順:
 * 1. 手で直した単価 (本部スタッフ・管理者)
 *    → 棚卸表に手書きした単価 (writtenPrice。請求書の明細と違えば note で知らせる)
 * 2. 棚卸日までの仕入先の請求書の明細: 品目の名前・別表記・覚えた名前 (priceKeys) と明細の名前 (または 名前 + 仕様) が
 *    同じもの (nameKey で比べる) のうち一番新しいもの。品目に仕入先が決まっていれば同じ仕入先の請求書だけ。
 *    登録した仕入請求書と、受信箱・書類取込で読み取ってまだ登録していない請求書 (取込書類 kind = supplier_invoice) の両方。
 *    同じ日なら登録した仕入請求書が先。明細の単価が税込か税抜かは明細の合計と請求書の合計で決め (lineTaxBasis)、
 *    税込なら請求書の消費税の割合 (10% / 8%) で税抜にする
 *    覚えた明細 (priceRules) は 仕入先・数え方の単位 (1 反 = 10 など) も決めて使う。覚えのない名前だけの一致で、前回の単価の
 *    3 倍より高い・1/3 より安い明細は、数え方の単位 (反・箱) が違うことが多いため自動では使わず note で知らせる
 * 3. 管理会計の原価表 (material_costs。棚卸日に有効な単価。品目の材料、なければ同じ名前の材料)
 * 4. 前回の確定した棚卸の単価 (同じ品目。旧・新の単価で 2 行あるときは後の行。前回にない品目はその前の棚卸)
 * 5. ほかの店舗の一番新しい確定した棚卸の、同じ分類・同じ名前の単価 (はじめて棚卸表に書いた品目)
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
  /** 税抜の単価 (覚えの per があれば棚卸の数え方 1 つ分) */
  unitPrice: number;
  /** 覚えの数え方の単位 (明細の 1 単位 = いくつ分。1 なら空) */
  per?: number;
  /** 書かれた単価 × 数量 が金額と合わず、金額 ÷ 数量 を単価にした (立米の単価など) */
  fromAmount?: boolean;
  /** 請求日が読めず、請求書を受け取った日を使った */
  dateUnsure?: boolean;
  /** 同じ請求書に同じ名前で単価の違う明細がある */
  mixed?: boolean;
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
  /** 明細 1 行 = 1 件 (仕入単価を調べる画面。hits は 名前・名前 + 仕様 の 2 つのキー) */
  lines: PurchaseHit[];
  stores: Pick<Database["stores"][number], "id" | "name" | "shortName">[];
  materials: Material[];
  costs: Database["materialCosts"];
  /** 店舗 → これまでの確定した棚卸 (この棚卸日より前・新しい順) */
  previous: Map<string, Stocktake[]>;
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

/** 明細 1 行の金額 (金額の欄、なければ 数量 × 単価) */
const lineSum = (i: LineLike) => (typeof i.amount === "number" && Number.isFinite(i.amount) ? i.amount : (Number(i.qty) || 0) * (Number(i.unitPrice) || 0));

/**
 * 明細の単価が税込か税抜か: 明細の合計が 請求書の税抜の合計 (請求金額 − 消費税) に合えば税抜、請求金額に合えば税込。
 * どちらにも合わない (前回の繰越を含む請求書など) ときは、消費税の額と比べる: 合計 × 10% (8%) = 消費税 なら税抜、
 * 合計の中の消費税 (10/110・8/108) = 消費税 なら税込。それでも決まらなければ仕入の明細の決まり (税込) のまま、sure = false。
 * 消費税のない請求書は税込と税抜が同じ (included = false)。rate = 消費税の額から分かった税率
 */
export function lineTaxBasis(total: number | undefined, tax: number | undefined, items: LineLike[]): { included: boolean; sure: boolean; rate?: number } {
  const t = Number(tax) || 0;
  const amt = Number(total) || 0;
  if (t <= 0 || amt <= 0) return { included: false, sure: true };
  const sum = items.reduce((s, i) => s + lineSum(i), 0);
  const excl = amt - t;
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.005);
  if (near(sum, excl)) return { included: false, sure: true };
  if (near(sum, amt)) return { included: true, sure: true };
  const nearTax = (a: number) => Math.abs(a - t) <= Math.max(2, t * 0.01);
  for (const rate of [0.1, 0.08]) {
    if (nearTax(sum * rate)) return { included: false, sure: true, rate };
    if (nearTax((sum * rate) / (1 + rate))) return { included: true, sure: true, rate };
  }
  return { included: true, sure: false };
}

type HitBase = Omit<PurchaseHit, "key" | "name" | "spec" | "qty" | "unit" | "unitPriceIncl" | "unitPrice" | "fromAmount" | "mixed" | "per">;

function pushLines(idx: { hits: PurchaseHit[]; lines: PurchaseHit[] }, base: HitBase, items: { name?: string; spec?: string; qty?: number; unit?: string; unitPrice?: number; amount?: number }[]): void {
  const prices = new Map<string, Set<number>>();
  const made: PurchaseHit[] = [];
  for (const it of items) {
    if (!it.name) continue;
    let price = Number(it.unitPrice) || 0;
    const qty = Number(it.qty) || 0;
    const amount = Number(it.amount) || 0;
    // 単価 × 数量 が金額と合わない (立米・坪の単価、単価の欄が空) ときは 金額 ÷ 数量。消費税の分 (8〜10%) の違いは単価のまま
    const fromAmount = qty > 0 && amount > 0 && (price <= 0 || Math.abs(price * qty - amount) > Math.max(1, amount * 0.12));
    if (fromAmount) price = amount / qty;
    if (!Number.isFinite(price) || price <= 0) continue;
    const unitPrice = base.taxIncluded ? round2(price / (1 + base.rate)) : round2(price);
    const spec = it.spec?.trim() || undefined;
    const key = nameKey(it.name);
    made.push({ ...base, key, name: it.name, spec, qty, unit: it.unit ?? "", unitPriceIncl: round2(price), unitPrice, ...(fromAmount ? { fromAmount: true } : {}) });
    prices.set(key, (prices.get(key) ?? new Set()).add(unitPrice));
  }
  for (const h of made) {
    const mixed = (prices.get(h.key)?.size ?? 0) > 1;
    idx.lines.push(h);
    idx.hits.push(mixed ? { ...h, mixed: true } : h);
    if (h.spec) idx.hits.push({ ...h, key: nameKey(`${h.name}${h.spec}`) });
  }
}

/** 単価の計算に使う表 (documents = 読み取ってまだ登録していない請求書。なければ使わない) */
export type PriceDb = Pick<Database, "purchases" | "suppliers" | "materials" | "materialCosts" | "settings" | "stores"> & Partial<Pick<Database, "documents">>;

export function buildPriceIndex(db: PriceDb, date: string): PriceIndex {
  const supplierName = new Map((db.suppliers ?? []).map((s) => [s.id, s.name]));
  const acc = { hits: [] as PurchaseHit[], lines: [] as PurchaseHit[] };
  for (const p of db.purchases ?? []) {
    if (!p.invoiceDate || p.invoiceDate > date || EXCLUDED_STATUS.has(p.status) || isOpeningPurchase(p)) continue;
    const basis = lineTaxBasis(p.amount, p.taxAmount, p.items ?? []);
    const rate = basis.rate ?? invoiceTaxRate(p);
    pushLines(acc, { via: "purchase", purchaseId: p.id, number: p.supplierInvoiceNo || p.number, supplierId: p.supplierId, supplierName: supplierName.get(p.supplierId) ?? "", date: p.invoiceDate, createdAt: p.createdAt ?? "", rate, taxIncluded: basis.included && rate > 0, ...(basis.sure ? {} : { basisUnsure: true }) }, p.items ?? []);
  }
  // 読み取ってまだ仕入請求書にしていない請求書 (登録した書類は linkedId があり、上の仕入請求書で数える)
  for (const d of db.documents ?? []) {
    if (d.kind !== "supplier_invoice" || d.status === "discarded" || d.linkedId) continue;
    const f = billFields(d);
    // 請求日の読めない請求書 (毎日の納品書をまとめた請求書など) は受け取った日
    const invoiceDate = f.invoiceDate ?? (d.uploadedAt ?? "").slice(0, 10);
    if (!invoiceDate || invoiceDate > date || !f.items.length) continue;
    const supplierId = billMeta(d)?.supplierId ?? "";
    const basis = lineTaxBasis(f.amount, f.taxAmount, f.items);
    const rate = basis.rate ?? invoiceTaxRate({ amount: f.amount ?? 0, taxAmount: f.taxAmount ?? 0 });
    pushLines(acc, { via: "inbox", purchaseId: d.id, number: f.invoiceNo || d.fileName, supplierId, supplierName: (supplierId && supplierName.get(supplierId)) || f.supplierName || "", date: invoiceDate, ...(f.invoiceDate ? {} : { dateUnsure: true }), createdAt: d.uploadedAt ?? "", rate, taxIncluded: basis.included && rate > 0, ...(basis.sure ? {} : { basisUnsure: true }) }, f.items);
  }
  const byKey = new Map<string, PurchaseHit[]>();
  for (const h of acc.hits) {
    if (!h.key) continue;
    const list = byKey.get(h.key) ?? [];
    list.push(h);
    byKey.set(h.key, list);
  }
  const stocktakes = listStocktakes(db);
  return { date, byKey, hits: acc.hits, lines: acc.lines, stores: db.stores ?? [], materials: db.materials ?? [], costs: db.materialCosts ?? [], previous: new Map(), stocktakes };
}

/** 新しい順 (同じ日なら登録した仕入請求書が先) */
const latest = (a: PurchaseHit, b: PurchaseHit) => b.date.localeCompare(a.date) || (a.via === b.via ? 0 : a.via === "purchase" ? -1 : 1) || b.createdAt.localeCompare(a.createdAt) || b.purchaseId.localeCompare(a.purchaseId);

/** 品目 (または行) の照合のキー: 名前・別表記・覚えた名前 */
export function priceKeysOf(line: Pick<StocktakeLine, "name">, item?: Pick<StocktakeItem, "name" | "aliases" | "priceKeys">): string[] {
  const all = [line.name, item?.name, ...(item?.aliases ?? []), ...(item?.priceKeys ?? [])].map((s) => nameKey(s ?? "")).filter(Boolean);
  return [...new Set(all)];
}

type PriceItem = Pick<StocktakeItem, "name" | "aliases" | "priceKeys" | "priceRules" | "supplierId">;
type PriceLine = Pick<StocktakeLine, "name"> & Partial<Pick<StocktakeLine, "supplierId">>;

const ruleOf = (item: Pick<StocktakeItem, "priceRules"> | undefined, key: string): PriceRule | undefined => item?.priceRules?.find((r) => nameKey(r.key) === key);

/** 棚卸日までの一番新しい仕入の明細 (known = 覚えた名前の明細。名前だけの一致と区別する) */
export function purchasePrice(idx: PriceIndex, line: PriceLine, item?: PriceItem): (PurchaseHit & { known?: boolean }) | undefined {
  const found: (PurchaseHit & { known?: boolean })[] = [];
  const remembered = new Set((item?.priceKeys ?? []).map(nameKey));
  const supplierId = line.supplierId ?? item?.supplierId;
  for (const k of priceKeysOf(line, item)) {
    const rule = ruleOf(item, k);
    for (const h of idx.byKey.get(k) ?? []) {
      if (supplierId && h.supplierId !== supplierId) continue;
      if (rule?.supplierId && h.supplierId !== rule.supplierId) continue;
      const per = rule?.per && rule.per > 0 ? rule.per : 1;
      found.push({ ...h, ...(per !== 1 ? { per, unitPrice: round2(h.unitPrice / per) } : {}), ...(remembered.has(k) ? { known: true } : {}) });
    }
  }
  // 人が覚えさせた明細を、名前だけの一致より先に
  return found.sort((a, b) => Number(Boolean(b.known)) - Number(Boolean(a.known)) || latest(a, b))[0];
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

type PrevPrice = { st: Stocktake; line: StocktakeLine; prices: number[]; otherStore?: boolean };

/** 前回の確定した棚卸の単価 (同じ品目 → 同じ名前。2 行あれば在庫のある後の行。前回にない品目はその前の棚卸までさかのぼる) */
export function previousPrice(idx: PriceIndex, storeId: string, line: Pick<StocktakeLine, "name" | "itemId"> & Partial<Pick<StocktakeLine, "supplier" | "supplierId">>): PrevPrice | undefined {
  if (!idx.previous.has(storeId)) idx.previous.set(storeId, idx.stocktakes.filter((s) => s.storeId === storeId && s.status === "confirmed" && s.date < idx.date));
  const key = nameKey(line.name);
  for (const prev of idx.previous.get(storeId) ?? []) {
    let same = prev.lines.filter((l) => l.unitPrice !== undefined && (line.itemId ? l.itemId === line.itemId : nameKey(l.name) === key));
    if (!same.length) continue;
    // 仕入先ごとに分けた行は、同じ仕入先の行の単価
    const own = line.supplier ? same.filter((l) => nameKey(l.supplier) === nameKey(line.supplier)) : [];
    if (own.length) same = own;
    const live = same.filter((l) => (l.qty ?? 0) > 0);
    const use = live.length ? live : same;
    return { st: prev, line: use[use.length - 1], prices: [...new Set(use.map((l) => l.unitPrice!))] };
  }
  return undefined;
}

/** ほかの店舗の一番新しい確定した棚卸の単価 (同じ分類・同じ名前。はじめて棚卸表に書いた品目の参考) */
export function otherStorePrice(idx: PriceIndex, storeId: string, line: Pick<StocktakeLine, "name" | "category">): PrevPrice | undefined {
  const key = nameKey(line.name);
  for (const st of idx.stocktakes) {
    if (st.storeId === storeId || st.status !== "confirmed" || st.date > idx.date) continue;
    const l = st.lines.filter((x) => !x.oneOff && x.category === line.category && (x.unitPrice ?? 0) > 0 && nameKey(x.name) === key).pop();
    if (l) return { st, line: l, prices: [l.unitPrice!], otherStore: true };
  }
  return undefined;
}

const yenText = (n: number) => `${n.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} 円`;
const slash = (d: string) => d.replaceAll("-", "/");

export interface ResolvedPrice {
  unitPrice: number;
  price: StocktakePrice;
}

/** 覚えのない名前だけの一致で使ってよい単価の幅 (前回の単価の 1/3〜3 倍) */
export const PRICE_JUMP = 3;

const hitLabel = (p: PurchaseHit): string => {
  const tax = p.taxIncluded ? ` 税込 ${yenText(p.unitPriceIncl)} → 税抜` : p.rate ? " 税抜" : "";
  const per = p.per ? `・1${p.unit || "単位"} = ${p.per.toLocaleString("ja-JP")} で計算` : "";
  const calc = p.fromAmount ? "・金額 ÷ 数量" : "";
  const unsure = p.basisUnsure ? " (明細の合計が請求書の合計と合わないため税込として計算。請求書で確かめてください)" : "";
  return `${p.number} ${slash(p.date)}${p.dateUnsure ? " (請求日が読めないため受け取った日)" : ""}${p.supplierName ? ` ${p.supplierName}` : ""} 「${p.name}${p.spec ? ` ${p.spec}` : ""}」${tax}${per}${calc}${unsure}`;
};

/** 行の単価と出どころ (記入中・確認中の棚卸。確定した棚卸は effectivePrice を使う) */
export function resolvePrice(idx: PriceIndex, storeId: string, line: StocktakeLine, item?: StocktakeItem): ResolvedPrice | undefined {
  if (line.manualPrice !== undefined) return { unitPrice: line.manualPrice, price: { source: "manual", ref: line.manualBy, label: "手で入力した単価" } };
  const hit = line.lot && !line.lot.last ? undefined : purchasePrice(idx, line, item);
  if (line.writtenPrice !== undefined) {
    const diff = hit && Math.abs(hit.unitPrice - line.writtenPrice) > 0.5 ? `請求書の明細は ${yenText(hit.unitPrice)} です (${hitLabel(hit)})` : undefined;
    return { unitPrice: line.writtenPrice, price: { source: "written", ...(line.supplier ? { supplier: line.supplier } : {}), ...(line.supplier ? { label: line.supplier } : {}), ...(diff ? { note: diff } : {}) } };
  }
  if (line.lot && !line.lot.last) return { unitPrice: line.lot.prevPrice, price: { source: "previous", label: `前回の棚卸の旧単価の行 (${yenText(line.lot.prevPrice)})` } };
  const prev = previousPrice(idx, storeId, line);
  const before = line.lot?.prevPrice ?? prev?.line.unitPrice;
  let note: string | undefined;
  if (hit) {
    const jump = !hit.known && before !== undefined && before > 0 && (hit.unitPrice > before * PRICE_JUMP || hit.unitPrice < before / PRICE_JUMP);
    const mixed = hit.mixed ? "同じ請求書に、同じ名前で単価の違う明細があります" : undefined;
    if (!jump) return { unitPrice: hit.unitPrice, price: { source: hit.via === "inbox" ? "inbox" : "purchase", ref: hit.purchaseId, date: hit.date, supplier: hit.supplierName || undefined, label: hitLabel(hit), ...(mixed ? { note: mixed } : {}) } };
    note = `請求書の明細 ${yenText(hit.unitPrice)} (${hitLabel(hit)}) は前回の単価 ${yenText(before!)} と大きく違うため使っていません。数え方の単位 (反・箱など) を確かめてください`;
  }
  const withNote = (p: StocktakePrice): StocktakePrice => (note ? { ...p, note } : p);
  const m = materialPrice(idx, line, item);
  if (m) return { unitPrice: round2(m.cost.unitCost), price: withNote({ source: "material", ref: m.material.id, date: m.cost.validFrom, label: `${m.material.name} (${slash(m.cost.validFrom)} から${m.cost.kind === "provisional" ? "・仮原価" : ""})` }) };
  if (line.lot) return { unitPrice: line.lot.prevPrice, price: withNote({ source: "previous", label: `前回の棚卸の新単価の行 (${yenText(line.lot.prevPrice)})` }) };
  if (prev) return { unitPrice: prev.line.unitPrice!, price: withNote({ source: "previous", ref: prev.st.date, date: prev.st.date, label: `${slash(prev.st.date)} の棚卸${prev.prices.length > 1 ? ` (単価 ${prev.prices.map(yenText).join("・")} の ${prev.prices.length} 行。後の行の単価)` : ""}` }) };
  const other = line.oneOff ? undefined : otherStorePrice(idx, storeId, line);
  if (other) return { unitPrice: other.line.unitPrice!, price: { source: "previous", ref: other.st.date, date: other.st.date, label: `${storeLabel(idx.stores, other.st.storeId)} の ${slash(other.st.date)} の棚卸`, note: "ほかの店舗の棚卸の単価です" } };
  return undefined;
}

/** 行の単価 (確定した棚卸は行に写した単価。そのほかは計算) */
export function effectivePrice(idx: PriceIndex, st: Pick<Stocktake, "status" | "storeId">, line: StocktakeLine, item?: StocktakeItem): ResolvedPrice | undefined {
  if (st.status === "confirmed" || line.via === "import") return line.unitPrice !== undefined ? { unitPrice: line.unitPrice, price: line.price ?? { source: "manual" } } : undefined;
  return resolvePrice(idx, st.storeId, line, item);
}

/** 名前を区切った言葉 (「やすらぎ　山内（E）」→ やすらぎ・山内・E)。1 文字の言葉は 2 つ以上の言葉のときの決め手だけに使う */
function nameWords(s: string): string[] {
  return [...new Set(s.normalize("NFKC").split(/[\s()（）・,、/／\[\]［］]+/).map(nameKey).filter(Boolean))];
}

/** どの商品にもある言葉 (一致しても同じ商品の決め手にしない) */
const GENERIC = new Set(["引手", "引き手", "障子", "襖", "襖紙", "畳", "畳表", "畳床", "縁", "畳縁", "戸車", "丁番", "テープ", "柄", "無地", "総柄", "柄入", "総模様", "共通無地", "丈長", "幅広", "半畳", "本間", "五八", "六一", "国産", "中国"].map(nameKey));

/**
 * 品番・型番・番号 (S-686 → s686・703・K-7 → k7)。言葉ごとに読む (仕様の最後の数字と次の言葉をつなげない)。
 * 「4-32」のような色数・「100代」のような番号の範囲は品番にしない
 */
function modelsOf(text: string): string[] {
  const out = new Set<string>();
  for (const w of nameWords(text)) {
    const t = w.replace(/([a-z])-(?=\d)/g, "$1").replace(/(^|[^a-z0-9-])\d{1,2}-\d{1,2}(?![\d-])/g, "$1").replace(/\d+代/g, "");
    for (const m of t.match(/[a-z]+\d+(?:-\d+)*|\d{2,}(?:\.\d+)?/g) ?? []) out.add(m.replace(/-/g, ""));
  }
  return [...out];
}

/**
 * 商品名と明細の近さ (0〜1)。
 * - 品番のある商品 (引手 Ｓ-６８６・いぶき 703) は品番が同じ明細だけを高くする (品番が違う同じシリーズは参考として低く・ほかは 0)
 * - 農家・産地・シリーズの言葉 (棚卸「やすらぎ　山内」⇄ 明細「本間綿々 / E 山内」) の一致。会社だけの商品名 (やすらぎ など) は
 *   請求書に書かれていないため、後ろの言葉が明細にあれば候補にする
 */
export function lineLikeness(name: string, hit: Pick<PurchaseHit, "name" | "spec">): number {
  const text = `${hit.name} ${hit.spec ?? ""}`;
  const base = Math.max(nameSimilarity(name, text), nameSimilarity(name, hit.name));
  if (base >= 0.999) return 1;
  const words = nameWords(name);
  const target = nameWords(text);
  const isNumber = (w: string) => /^[\d.×x*-]+$/.test(w);
  const inText = (w: string) => target.some((t) => t === w || (!isNumber(w) && w.length >= 2 && t.includes(w)) || (!isNumber(t) && t.length >= 2 && t.length * 2 >= w.length && !GENERIC.has(t) && w.includes(t)));
  const strong = words.some((w) => w.length >= 2 && !isNumber(w) && !GENERIC.has(w) && modelsOf(w).length === 0 && inText(w));
  const ratio = words.length ? words.filter(inText).length / words.length : 0;
  const mine = modelsOf(name);
  if (mine.length) {
    const theirs = new Set(modelsOf(text));
    const shared = mine.filter((m) => theirs.has(m));
    // 英字のつく品番は決め手。数字だけの番号は、名前の言葉も合うときだけ
    if (shared.some((m) => /[a-z]/.test(m)) || (shared.length && (strong || base >= 0.5))) return 0.6 + 0.3 * ratio + 0.1 * base;
    return strong || base >= 0.5 ? 0.4 + 0.05 * base : 0;
  }
  return strong ? 0.5 + 0.4 * ratio + 0.1 * base : base >= 0.5 ? base * 0.9 : 0;
}

export interface PriceCandidate extends PurchaseHit {
  score: number;
  /** 覚えさせる名前 (仕様で単価の違う明細は 名前 + 仕様) */
  remember: string;
  /** 数え方の単位の案 (前回の単価のほぼ整数倍のとき。1 反 = 10 など) */
  perHint?: number;
}

const PACK_UNIT = /反|箱|ケース|巻|袋|束|cs|c\/s|セット|組|缶|ロール/i;

/** 前回の単価と比べた「明細の 1 単位 = いくつ分」の案 (きりのよい数か、箱・反などの単位で整数倍に近いときだけ) */
export function perHintOf(unitPrice: number, before: number | undefined, unit = ""): number | undefined {
  if (!before || before <= 0 || unitPrice <= 0) return undefined;
  const r = unitPrice / before;
  if (r < PRICE_JUMP) return undefined;
  const round = [10, 12, 20, 24, 25, 30, 40, 50, 60, 100, 120, 144, 150, 200, 250, 300, 500, 1000].filter((n) => Math.abs(r / n - 1) <= 0.15).sort((a, b) => Math.abs(r / a - 1) - Math.abs(r / b - 1))[0];
  if (round) return round;
  const n = Math.round(r);
  return PACK_UNIT.test(unit) && Math.abs(r / n - 1) <= 0.1 ? n : undefined;
}

/**
 * 明細の覚えさせる名前。仕様 (品番・農家・等級・大きさ) が商品を決めている明細は 名前 + 仕様、
 * 仕様が色番・ロット番号だけ (同じ名前ならどれも同じ単価) の明細は名前だけ (次の請求書で色番が変わっても使えるように)
 */
export function rememberNameOf(idx: PriceIndex, h: Pick<PurchaseHit, "name" | "spec" | "supplierId">, lineName = ""): string {
  if (!h.spec) return h.name;
  const full = `${h.name} ${h.spec}`;
  const inName = new Set([...nameWords(h.name), ...modelsOf(h.name)]);
  const inSpec = new Set([...nameWords(h.spec), ...modelsOf(h.spec)]);
  if ([...nameWords(lineName), ...modelsOf(lineName)].some((w) => inSpec.has(w) && !inName.has(w))) return full;
  const same = (idx.byKey.get(nameKey(h.name)) ?? []).filter((x) => x.supplierId === h.supplierId && nameKey(x.name) === nameKey(h.name));
  return new Set(same.map((x) => x.unitPrice)).size > 1 ? full : h.name;
}

const candidateOf = (idx: PriceIndex, h: PurchaseHit, score: number, before: number | undefined, lineName = ""): PriceCandidate => {
  const perHint = score >= 0.5 ? perHintOf(h.unitPrice, before, h.unit) : undefined;
  return { ...h, score, remember: rememberNameOf(idx, h, lineName), ...(perHint ? { perHint } : {}) };
};

/**
 * 仕入の明細の候補 (自動で決まらない行に、似た名前・同じ農家の明細を出す。選ぶと名前を覚えて次から自動)。
 * 行・品目に仕入先が決まっていれば同じ仕入先だけ。同じ名前・仕様の明細は一番新しいもの 1 つ
 */
export function priceCandidates(idx: PriceIndex, line: PriceLine, item?: PriceItem, limit = 8, before?: number): PriceCandidate[] {
  const names = [line.name, item?.name, ...(item?.aliases ?? [])].filter((s): s is string => Boolean(s));
  const supplierId = line.supplierId ?? item?.supplierId;
  const best = new Map<string, { h: PurchaseHit; score: number }>();
  for (const h of idx.lines) {
    if (supplierId && h.supplierId !== supplierId) continue;
    const score = Math.max(...names.map((n) => lineLikeness(n, h)));
    if (score < 0.4) continue;
    const key = `${h.supplierId || h.supplierName}|${nameKey(`${h.name}${h.spec ?? ""}`)}`;
    const cur = best.get(key);
    if (!cur || latest(cur.h, h) > 0) best.set(key, { h, score });
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || latest(a.h, b.h))
    .slice(0, limit)
    .map(({ h, score }) => candidateOf(idx, h, score, before, line.name));
}

/**
 * 仕入単価を調べる: 仕入先の請求書の明細 (登録した仕入請求書と、読み取ってまだ登録していない請求書) を
 * 商品名・仕様・仕入先・請求書番号の言葉 (空白で区切ってすべて) で探す。新しい順
 */
export function searchPurchaseLines(idx: PriceIndex, q: string, opts: { supplierId?: string; limit?: number; before?: number; lineName?: string } = {}): { total: number; rows: PriceCandidate[] } {
  const words = nameWords(q);
  const list = idx.lines.filter((h) => {
    if (opts.supplierId && h.supplierId !== opts.supplierId) return false;
    const text = nameKey(`${h.name}${h.spec ?? ""}${h.supplierName}${h.number}`);
    return words.every((w) => text.includes(w));
  });
  list.sort(latest);
  return { total: list.length, rows: list.slice(0, opts.limit ?? 100).map((h) => candidateOf(idx, h, 1, opts.before, opts.lineName)) };
}

/** これまでの棚卸の単価 (確定した棚卸の行を商品名で探す。新しい順・同じ店舗の同じ名前と単価は 1 つ) */
export function searchStocktakePrices(idx: PriceIndex, q: string, limit = 60): { date: string; storeId: string; category: string; name: string; supplier?: string; unitPrice: number; source?: StocktakePrice }[] {
  const words = nameWords(q);
  if (!words.length) return [];
  const seen = new Set<string>();
  const out: ReturnType<typeof searchStocktakePrices> = [];
  for (const st of idx.stocktakes) {
    if (st.status !== "confirmed") continue;
    for (const l of st.lines) {
      if (l.oneOff || !l.unitPrice) continue;
      const text = nameKey(`${l.name}${l.supplier ?? ""}`);
      if (!words.every((w) => text.includes(w))) continue;
      const key = `${st.storeId}|${nameKey(l.name)}|${nameKey(l.supplier)}|${l.unitPrice}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ date: st.date, storeId: st.storeId, category: l.category, name: l.name, supplier: l.supplier, unitPrice: l.unitPrice, source: l.price });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
