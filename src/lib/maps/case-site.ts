import type { Customer, Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { areaMatches, isPlaceText, normalizeAddress, sameFullAddress } from "./address";

/**
 * 案件の現場住所 (お客様のご要望 2026-12-01「■1 顧客住所と現場住所の管理」)
 * ------------------------------------------------------------
 * 顧客住所 (お客様の情報の住所) と現場住所 (施工する場所。案件ごと) を分けて持つ。
 * - 現場住所は 受注 → 見積 → 問い合わせ の順に見る。どれにもなければ、追加した先の案件 (caseId) の現場住所
 * - 登録がない・顧客住所と同じ文字なら「登録なし」= 顧客住所を使う (registeredSiteOf は "")
 * - 受注・見積に場所の文字があれば、それが今の現場住所 (顧客住所と同じ文字なら「登録なし」と同じ)
 * - 追加した先が移行した受注で、施工場所が番地のない地区だけ (売上台帳の地区「田崎」など)、顧客住所がその地区の番地までの住所なら、
 *   引き継がずに顧客住所を使う (お客様のご連絡 2026-12-03)
 * このファイルは画面・API・テストから使う (サーバー専用の import をしない)
 */

type SiteDb = Pick<Database, "inquiries" | "quotes" | "orders">;

export interface SiteChain {
  inquiry?: Inquiry;
  quote?: Quote;
  order?: Order;
}

/** 受注の位置の索引 (受注は 4 万件を超えるため。一覧の長さが変わったら作り直し、当たった位置の受注が同じかを毎回確かめる) */
const orderIndexes = new WeakMap<object, { n: number; byId: Map<string, number>; byQuote: Map<string, number> }>();
function orderIndex(orders: Order[]) {
  const hit = orderIndexes.get(orders);
  if (hit && hit.n === orders.length) return hit;
  const byId = new Map<string, number>();
  const byQuote = new Map<string, number>();
  orders.forEach((o, i) => {
    byId.set(o.id, i);
    if (o.quoteId && !byQuote.has(o.quoteId)) byQuote.set(o.quoteId, i);
  });
  const ix = { n: orders.length, byId, byQuote };
  orderIndexes.set(orders, ix);
  return ix;
}
export function orderById(orders: Order[], id: string): Order | undefined {
  const i = orderIndex(orders).byId.get(id);
  const o = i === undefined ? undefined : orders[i];
  return o?.id === id ? o : orders.find((x) => x.id === id);
}
function orderOfQuote(orders: Order[], q: Quote): Order | undefined {
  if (q.orderId) return orderById(orders, q.orderId);
  const i = orderIndex(orders).byQuote.get(q.id);
  const o = i === undefined ? undefined : orders[i];
  return o === undefined || o.quoteId === q.id ? o : orders.find((x) => x.quoteId === q.id);
}

/** 記録の ID → 案件のつながり (受注 ⇄ 見積 ⇄ 問い合わせ)。src/lib/case-store.ts の caseChainOf と同じ決め方 */
export function siteChainOf(db: SiteDb, id: string | undefined): SiteChain {
  if (!id) return {};
  let order: Order | undefined;
  let quote: Quote | undefined;
  let inquiry: Inquiry | undefined;
  const orderOf = (q: Quote | undefined) => (q ? orderOfQuote(db.orders, q) : undefined);
  if (id.startsWith("o_")) {
    order = orderById(db.orders, id);
    quote = order?.quoteId ? db.quotes.find((q) => q.id === order!.quoteId) : undefined;
  } else if (id.startsWith("q_")) {
    quote = db.quotes.find((q) => q.id === id);
    order = orderOf(quote);
  } else if (id.startsWith("inq_")) {
    inquiry = db.inquiries.find((i) => i.id === id);
    quote = inquiry?.quoteId ? db.quotes.find((q) => q.id === inquiry!.quoteId) : undefined;
    order = orderOf(quote);
  }
  if (!inquiry && quote?.inquiryId) inquiry = db.inquiries.find((i) => i.id === quote!.inquiryId);
  return { inquiry, quote, order };
}

/** 案件に登録された現場住所 (顧客住所と違う場所の文字)。登録がなければ "" = 顧客住所を使う */
export function registeredSiteOf(db: SiteDb, chain: SiteChain, customerAddress: string | undefined, depth = 0): string {
  const order = chain.order && chain.order.status !== "cancelled" ? chain.order : undefined;
  for (const rec of [order, chain.quote, chain.inquiry]) {
    const t = rec?.siteAddress?.trim() ?? "";
    if (isPlaceText(t)) return customerAddress && sameFullAddress(t, customerAddress) ? "" : t;
    // 受注の施工場所が空 = 顧客住所
    if (rec && rec === order) return "";
  }
  // 進行中の案件に追加した問い合わせ・見積は、その案件の現場住所
  const caseId = chain.quote?.caseId ?? chain.inquiry?.caseId;
  if (!caseId || depth > 3 || caseId === chain.quote?.id || caseId === chain.inquiry?.id) return "";
  const parent = siteChainOf(db, caseId);
  const site = registeredSiteOf(db, parent, customerAddress, depth + 1);
  return site && parent.order?.source === "import" && isAreaOf(site, customerAddress) ? "" : site;
}

/** 番地のない地区だけの文字が、番地まである顧客住所の地区か */
function isAreaOf(site: string, customerAddress: string | undefined): boolean {
  return normalizeAddress(site).precision !== "house" && normalizeAddress(customerAddress).precision === "house" && areaMatches(site, customerAddress);
}

/** 記録の ID から (顧客住所は記録のお客様から) */
export function caseSiteText(db: SiteDb & Pick<Database, "customers">, id: string | undefined): string {
  const chain = siteChainOf(db, id);
  return registeredSiteOf(db, chain, customerOfChain(db, chain)?.address);
}

export function customerOfChain(db: Pick<Database, "customers">, chain: SiteChain): Customer | undefined {
  const id = chain.order?.customerId ?? chain.quote?.customerId ?? chain.inquiry?.customerId;
  return id ? db.customers.find((c) => c.id === id) : undefined;
}
