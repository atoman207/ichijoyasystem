import type { Database, Invoice, ItemCategory, Order, Product, Quote, QuoteItem, ServiceCategory } from "@/lib/db/types";
import type { AmountKey, OrderFact } from "@/lib/assistant/facts";
import { apportion } from "./decimal";
import { ruleAt } from "./rules";
import { isShojiNew } from "@/lib/line-kind";
import { textSalesCategory } from "@/lib/sales-category";

/**
 * 品目 (管理会計の 7 区分) と、受注の売上の品目別の内訳
 * ------------------------------------------------------------
 * 売上シートの集計と同じ区分: 畳 / 襖 (襖・障子・網戸) / リフォーム (雑工事・クロス) / カーテン類 / 自社商品 / その他 / 諸経費。
 * 品目の名前・並び・有効は db.itemCategories で変えられる (ID は固定。行がない間は既定の名前)
 */

export const DEFAULT_CATEGORIES: ItemCategory[] = [
  { id: "tatami", name: "畳", sort: 1, active: true },
  { id: "fusuma", name: "襖 (障子・網戸を含む)", sort: 2, active: true },
  { id: "reform", name: "リフォーム", sort: 3, active: true },
  { id: "curtain", name: "カーテン類", sort: 4, active: true },
  { id: "own", name: "自社商品", sort: 5, active: true },
  { id: "other", name: "その他", sort: 6, active: true },
  { id: "misc", name: "諸経費", sort: 7, active: true },
];

export const CATEGORY_IDS = DEFAULT_CATEGORIES.map((c) => c.id);

/** 品目の一覧 (設定の行で上書き。並び順) */
export function itemCategories(db: Pick<Database, "itemCategories">): ItemCategory[] {
  const saved = new Map((db.itemCategories ?? []).map((c) => [c.id, c]));
  const extra = (db.itemCategories ?? []).filter((c) => !CATEGORY_IDS.includes(c.id));
  return [...DEFAULT_CATEGORIES.map((c) => ({ ...c, ...saved.get(c.id) })), ...extra].sort((a, b) => a.sort - b.sort);
}

export function categoryName(db: Pick<Database, "itemCategories">, id: string): string {
  return itemCategories(db).find((c) => c.id === id)?.name ?? id;
}

/** 売上台帳の内訳 (OrderAmounts) → 品目 */
export const AMOUNT_TO_CATEGORY: Record<Exclude<AmountKey, "discount">, string> = {
  tatami: "tatami",
  fusuma: "fusuma",
  shoji: "fusuma",
  amido: "fusuma",
  cloth: "reform",
  curtain: "curtain",
  own: "own",
  misc: "misc",
};

/** 受注の種別 (ServiceCategory) → 品目 (内訳がない受注) */
export const ORDER_CATEGORY_TO_ITEM: Record<Order["category"], string> = {
  tatami: "tatami",
  fusuma: "fusuma",
  shoji: "fusuma",
  amido: "fusuma",
  curtain: "curtain",
  cloth: "reform",
  reform: "reform",
  other: "other",
};

/**
 * 見積・問い合わせの種別 (ServiceCategory) → 管理会計の品目。商品・明細の品目の既定に使う
 * (「その他」は諸経費: 売上の分析 facts.ts で種別「その他」の明細を「諸経費・雑工事」に入れているのと同じ)
 */
export const SERVICE_TO_ITEM: Record<ServiceCategory, string> = { tatami: "tatami", fusuma: "fusuma", shoji: "fusuma", amido: "fusuma", curtain: "curtain", cloth: "reform", reform: "reform", other: "misc" };

/** 品目の ID として使えるか (既定の 7 区分と、設定で足した品目) */
export function isItemCategory(db: Pick<Database, "itemCategories">, id: string | undefined): id is string {
  return Boolean(id) && (CATEGORY_IDS.includes(id!) || (db.itemCategories ?? []).some((c) => c.id === id));
}

/** 商品マスタの商品の品目 (商品に登録した品目 → 種別から) */
export function productItemCategory(p: Pick<Product, "category" | "mgmtCategory">): string {
  return p.mgmtCategory || SERVICE_TO_ITEM[p.category] || "other";
}

/**
 * 見積・請求の明細 1 行の品目: 明細で選んだ品目 → 商品に登録した品目 → 障子の新調 (リフォーム) → 商品の種別 → 見積の種別。
 * 新システムで作った見積で、自社商品 (ミニ畳など) やクロス以外のリフォーム工事 (大工など) を品目どおりに数えるため。
 * 障子の新調は外注のためリフォームとして計上する (お客様のご指示 2026-12-08。網戸の新調は襖のまま)。
 * 月次確定した月の「自動」の品目は freeze.ts が固定するので、確定した月の数字は変わらない
 */
export function lineItemCategory(item: Partial<Pick<QuoteItem, "itemCategory" | "name" | "spec">>, product: Pick<Product, "category" | "mgmtCategory"> | undefined, serviceCategory: ServiceCategory): string {
  if (item.itemCategory) return item.itemCategory;
  if (product?.mgmtCategory) return product.mgmtCategory;
  if (item.name && isShojiNew(item.name, item.spec)) return "reform";
  if (product) return productItemCategory(product);
  return SERVICE_TO_ITEM[serviceCategory] ?? "other";
}

/**
 * 案件の見積の明細の材料の売上区分 (発注書の明細・材料発注の行。お客様のご要望 2026-12-08):
 * 明細で選んだ品目 → 商品に登録した品目 → 品名・仕様の言葉 (障子の新調はリフォーム・カーテンレールはカーテン) → 見積の明細の品目の決め方 (商品の種別・見積の種別)。
 * 以前の見積で明細の品目を選んでいない行も、見積の種別 (例: 障子) ではなく品名 (例: オーダーカーテン) で区分を決める
 */
export function quoteLineSalesCategory(item: Partial<Pick<QuoteItem, "itemCategory" | "name" | "spec">>, product: Pick<Product, "category" | "mgmtCategory"> | undefined, serviceCategory: ServiceCategory): string {
  if (item.itemCategory) return item.itemCategory;
  if (product?.mgmtCategory) return product.mgmtCategory;
  return textSalesCategory(item.name, item.spec, product?.category) ?? lineItemCategory(item, product, serviceCategory);
}

/**
 * 受注の売上の明細の元 (売上の分析 facts.ts と同じ順: 見積 (金額が受注と同じとき) → 請求書)。
 * 移行した受注 (売上台帳の明細) は null (品目は売上台帳の区分のまま)
 */
export function orderLineSource(db: Pick<Database, "quotes" | "invoices">, order: Pick<Order, "id" | "quoteId" | "total" | "progressNotes" | "amounts">): { kind: "quote"; record: Quote; items: QuoteItem[] } | { kind: "invoice"; record: Invoice; items: QuoteItem[] } | null {
  if (order.amounts || order.progressNotes?.some((n) => n.body.includes("明細 ("))) return null;
  const q = order.quoteId ? db.quotes.find((x) => x.id === order.quoteId) : undefined;
  if (q && q.total === order.total && q.items.length) return { kind: "quote", record: q, items: q.items };
  const inv = (db.invoices ?? []).find((i) => i.orderId === order.id && i.status !== "void" && i.items?.length);
  if (inv?.items) return { kind: "invoice", record: inv, items: inv.items };
  return null;
}

/**
 * 見積の明細の品目を、同じ受注の請求書 (見積から作った同じ明細: 行数・品名・金額が同じ) にもそろえる (mutate の中で呼ぶ)。
 * 見積の金額が受注と違うとき、売上の分析は請求書の明細を使うため。そろえた請求書の数を返す
 */
export function syncInvoiceLineCategories(db: Pick<Database, "invoices">, orderId: string | undefined, items: Pick<QuoteItem, "name" | "amount" | "itemCategory" | "dokoMaterialId">[], now: string): number {
  if (!orderId) return 0;
  let n = 0;
  for (const inv of (db.invoices ?? []).filter((i) => i.orderId === orderId && i.items?.length === items.length)) {
    if (!inv.items!.every((x, k) => x.name === items[k].name && x.amount === items[k].amount)) continue;
    if (inv.items!.every((x, k) => (x.itemCategory ?? "") === (items[k].itemCategory ?? "") && (x.dokoMaterialId ?? "") === (items[k].dokoMaterialId ?? ""))) continue;
    inv.items!.forEach((x, k) => {
      x.itemCategory = items[k].itemCategory;
      x.dokoMaterialId = items[k].dokoMaterialId;
    });
    inv.updatedAt = now;
    n++;
  }
  return n;
}

/** 見積の明細の編集画面 (QuoteEditor) に渡す品目の一覧・商品の品目・自由入力の行の既定 */
export function itemCategoryProps(db: Pick<Database, "itemCategories" | "products">, serviceCategory: ServiceCategory | undefined) {
  return {
    categories: itemCategories(db).filter((c) => c.active).map((c) => ({ id: c.id, name: c.name })),
    productCategory: Object.fromEntries((db.products ?? []).map((p) => [p.id, productItemCategory(p)])),
    serviceItemCategory: SERVICE_TO_ITEM[serviceCategory ?? "tatami"],
  };
}

/** 管理会計の品目 → 売上の分析 (facts.ts) の内訳のキー。リフォーム (クロス以外)・その他は「諸経費・雑工事」 */
export function itemToAmountKey(cat: string): Exclude<AmountKey, "discount"> {
  switch (cat) {
    case "tatami":
    case "fusuma":
    case "curtain":
    case "own":
      return cat;
    default:
      return "misc";
  }
}

/** 値引を案分する品目 (売上シートの値引案分: カーテン・諸経費には案分しない) */
const DISCOUNT_TARGETS = ["tatami", "fusuma", "reform", "own"];

/**
 * 受注 1 件の品目別の売上 (税込・円)。合計は受注の金額と一致する。
 * - 内訳は facts.ts (売上台帳の内訳 → 明細 → 見積・請求の明細の順) を使う
 * - 販売管理ソフトの「雑工事」の明細は諸経費ではなくリフォームに入れる (売上シートの「雑工事・クロス」)
 * - 品目の指定がない値引は設定 category.discount に従う
 */
export function orderCategorySales(db: Pick<Database, "mgmtRules">, order: Pick<Order, "total" | "category" | "amounts">, fact: Pick<OrderFact, "amounts" | "items" | "itemSource"> | undefined, date: string): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (k: string, v: number) => {
    if (v) out[k] = (out[k] ?? 0) + v;
  };
  if (!fact || (!order.amounts && fact.itemSource === "none")) {
    add(ORDER_CATEGORY_TO_ITEM[order.category] ?? "other", order.total);
    return out;
  }
  let discount: number;
  if (!order.amounts && (fact.itemSource === "quote" || fact.itemSource === "invoice") && fact.items.some((i) => i.mgmtCat)) {
    // 新システムの見積・請求の明細: 明細ごとの品目 (明細で選んだ品目 → 商品の品目 → 見積の種別) で数える
    discount = 0;
    for (const i of fact.items) {
      if (i.cat === "discount") discount += Math.round(i.amount);
      else add(i.mgmtCat ?? AMOUNT_TO_CATEGORY[i.cat as Exclude<AmountKey, "discount">] ?? "other", Math.round(i.amount));
    }
  } else {
    const a = fact.amounts;
    for (const [k, cat] of Object.entries(AMOUNT_TO_CATEGORY)) add(cat, Math.round(a[k as AmountKey] ?? 0));
    // 雑工事 (販売管理ソフトの明細) は諸経費からリフォームへ
    const zatsu = fact.items.filter((i) => i.cat === "misc" && i.product.startsWith("雑工事")).reduce((s, i) => s + i.amount, 0);
    const shift = Math.max(0, Math.min(zatsu, out.misc ?? 0));
    if (shift) {
      add("misc", -shift);
      add("reform", shift);
    }
    discount = Math.round(a.discount ?? 0);
  }
  if (discount) {
    const mode = ruleAt(db, "category.discount", date).value;
    const weights = DISCOUNT_TARGETS.map((c) => Math.max(0, out[c] ?? 0));
    if (mode === "share4" && weights.some((w) => w > 0)) {
      apportion(discount, weights).forEach((v, i) => add(DISCOUNT_TARGETS[i], v));
    } else add("other", discount);
  }
  // 端数の差 (内訳の合計と受注の金額の差) は一番大きい品目で調整する
  const sum = Object.values(out).reduce((s, v) => s + v, 0);
  if (sum !== order.total) {
    const main = Object.entries(out).sort((x, y) => y[1] - x[1])[0]?.[0] ?? ORDER_CATEGORY_TO_ITEM[order.category] ?? "other";
    add(main, order.total - sum);
  }
  for (const k of Object.keys(out)) if (!out[k]) delete out[k];
  return out;
}

/** 受注の主な品目 (金額の一番大きい品目) */
export function mainCategory(sales: Record<string, number>, fallback: string): string {
  return Object.entries(sales).sort((x, y) => y[1] - x[1])[0]?.[0] ?? fallback;
}
