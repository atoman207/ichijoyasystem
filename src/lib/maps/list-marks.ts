import type { Customer, Database, Inquiry, MapDocument } from "@/lib/db/types";
import { isPlaceText, normalizeAddress, sameAddressText } from "./address";
import { mapIndex, placeOfCustomer, placeOfOrder, placeOfQuote, type MapIndex } from "./resolve";

/**
 * 一覧の「住宅地図あり」の印 (お客様のご要望 2026-11-29: 問い合わせ一覧・顧客一覧でゼンリン住宅地図が登録されているかを一目で)
 * ------------------------------------------------------------
 * 場所の決め方は詳細の画面の地図の欄と同じ (src/lib/maps/resolve.ts)。一覧に出す行だけを計算する。
 * - 顧客: お客様の住所の地図。なければ、お客様の見積・受注の施工場所 (お客様の住所と別の場所) の地図 = site
 * - 問い合わせ: 施工現場の住所 (問い合わせで聞いた住所) の地図。住所がない・お客様の住所と同じならお客様の住所の地図
 * 画面・API・テストから使う (サーバー専用の import をしない)
 */

export interface MapMark {
  /** 一覧から開く地図 (いちばん新しいもの) */
  doc: MapDocument;
  count: number;
  /** customer = お客様の住所の地図 / site = 施工場所 (お客様の住所と別) の地図 */
  where: "customer" | "site";
}

const mark = (docs: MapDocument[], where: MapMark["where"]): MapMark | undefined => (docs.length ? { doc: docs[0], count: docs.length, where } : undefined);

/** 顧客の一覧の印 */
export function customerMapMark(db: Database, c: Customer, idx: MapIndex = mapIndex(db)): MapMark | undefined {
  const own = mark(placeOfCustomer(db, c, idx).documents, "customer");
  if (own) return own;
  // お客様の住所と別の施工場所 (見積・受注) の地図
  const docs = new Map<string, MapDocument>();
  for (const q of db.quotes) if (q.customerId === c.id && isPlaceText(q.siteAddress)) for (const d of placeOfQuote(db, q, idx).documents) docs.set(d.id, d);
  for (const o of db.orders) if (o.customerId === c.id && isPlaceText(o.siteAddress)) for (const d of placeOfOrder(db, o, idx).documents) docs.set(d.id, d);
  return mark([...docs.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)), "site");
}

/** 問い合わせの一覧の印 */
export function inquiryMapMark(db: Database, i: Inquiry, idx: MapIndex = mapIndex(db)): MapMark | undefined {
  const c = i.customerId ? db.customers.find((x) => x.id === i.customerId) : undefined;
  const text = (i.siteAddress?.trim() || i.intake?.address?.trim() || "").trim();
  if (isPlaceText(text) && !(c && sameAddressText(text, c.address))) {
    const norm = normalizeAddress(text);
    // 問い合わせの住所は場所の結び付けを持たないので、住所のキー (番地まで) で探す
    const loc = norm.precision === "house" ? idx.byKey.get(norm.key) : undefined;
    const site = mark(loc ? (idx.docsByLocation.get(loc.id) ?? []) : [], "site");
    if (site) return site;
    // 施工現場がお客様の住所と同じ場所 (住所のキーが同じ) なら、お客様の住所の地図
    if (c && norm.precision === "house" && normalizeAddress(c.address).key === norm.key) return mark(placeOfCustomer(db, c, idx).documents, "customer");
    return undefined;
  }
  return c ? mark(placeOfCustomer(db, c, idx).documents, "customer") : undefined;
}
