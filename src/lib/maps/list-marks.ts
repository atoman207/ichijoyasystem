import type { Customer, Database, Inquiry, MapDocument, Order, Quote } from "@/lib/db/types";
import { isPlaceText } from "./address";
import { mapIndex, placeOfCustomer, placeOfInquiry, placeOfOrder, placeOfQuote, type MapIndex, type ResolvedPlace } from "./resolve";

/**
 * 一覧の「住宅地図あり」の印 (お客様のご要望 2026-11-29: 問い合わせ一覧・顧客一覧でゼンリン住宅地図が登録されているかを一目で)
 * ------------------------------------------------------------
 * 場所の決め方は詳細の画面の地図の欄と同じ (src/lib/maps/resolve.ts)。一覧に出す行だけを計算する。
 * - 顧客: お客様の住所の地図。なければ、お客様の問い合わせ・見積・受注の施工場所 (お客様の住所と別の場所) の地図 = site
 * - 問い合わせ: 問い合わせの画面と同じ場所 (placeOfInquiry: 現場住所 → 追加した先の案件の現場 → お客様の住所。お客様のない問い合わせは聞いた住所)。
 *   その場所の地図がなく、お客様の住所の地図があれば customer_only (現場がお客様の住所と別の場所でも、地図があることは分かるように)
 * お客様のご連絡 2026-12-01「■1」: 以前は問い合わせで聞いた住所 (「泗水町 豊水 3474」「梶尾」= 市・番地を省いた書き方) を
 * 施工現場として探し、お客様の住所の地図があっても印を出していなかった (問い合わせの画面の地図はお客様の住所を使う)
 * お客様のご要望 2026-12-04「■4」: 案件の一覧・受注の一覧にも、問い合わせ一覧と同じ住所と印 (`recordPlaceMark`。見積・受注の画面の地図の欄と同じ場所)
 * 画面・API・テストから使う (サーバー専用の import をしない)
 */

export interface MapMark {
  /** 一覧から開く地図 (いちばん新しいもの) */
  doc: MapDocument;
  count: number;
  /**
   * customer = お客様の住所の地図 (現場もお客様の住所) / site = 施工場所 (お客様の住所と別) の地図 /
   * customer_only = 施工場所はお客様の住所と別の場所で、その地図はない。お客様の住所の地図だけある
   */
  where: "customer" | "site" | "customer_only";
}

const mark = (docs: MapDocument[], where: MapMark["where"]): MapMark | undefined => (docs.length ? { doc: docs[0], count: docs.length, where } : undefined);

/** 顧客の一覧の印 */
export function customerMapMark(db: Database, c: Customer, idx: MapIndex = mapIndex(db)): MapMark | undefined {
  const own = mark(placeOfCustomer(db, c, idx).documents, "customer");
  if (own) return own;
  // お客様の住所と別の施工場所 (問い合わせ・見積・受注) の地図
  const docs = new Map<string, MapDocument>();
  for (const i of db.inquiries) if (!i.deleted && i.customerId === c.id && isPlaceText(i.siteAddress)) for (const d of placeOfInquiry(db, i, idx).documents) docs.set(d.id, d);
  for (const q of db.quotes) if (q.customerId === c.id && isPlaceText(q.siteAddress)) for (const d of placeOfQuote(db, q, idx).documents) docs.set(d.id, d);
  for (const o of db.orders) if (o.customerId === c.id && isPlaceText(o.siteAddress)) for (const d of placeOfOrder(db, o, idx).documents) docs.set(d.id, d);
  return mark([...docs.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)), "site");
}

/** 場所 (問い合わせ・見積・受注の画面の地図の欄と同じ) の印。現場の地図がなく、お客様の住所の地図だけあれば customer_only */
function placeMark(db: Database, place: ResolvedPlace, customerId: string | undefined, idx: MapIndex): MapMark | undefined {
  const site = mark(place.documents, place.sameAsCustomer ? "customer" : "site");
  if (site) return site;
  // 現場がお客様の住所と別の場所 (か番地のない地区だけ) で、その地図がない: お客様の住所の地図があれば知らせる
  const c = customerId ? db.customers.find((x) => x.id === customerId) : undefined;
  if (!c || place.sameAsCustomer) return undefined;
  return mark(placeOfCustomer(db, c, idx).documents, "customer_only");
}

/** 問い合わせの一覧の印 (問い合わせの画面の地図の欄と同じ場所) */
export function inquiryMapMark(db: Database, i: Inquiry, idx: MapIndex = mapIndex(db)): MapMark | undefined {
  return placeMark(db, placeOfInquiry(db, i, idx), i.customerId, idx);
}

/** 一覧の 1 行の住所 (現場住所。登録がなければお客様の住所) と住宅地図の印 */
export interface RecordPlaceMark {
  address: string;
  /** 現場住所がお客様の住所と別の場所 */
  site: boolean;
  mark?: MapMark;
}

/** 案件の一覧・受注の一覧の行 (問い合わせ・見積・受注。それぞれの画面の地図の欄と同じ場所) */
export function recordPlaceMark(
  db: Database,
  rec: { kind: "inquiry"; row: Inquiry } | { kind: "quote"; row: Quote } | { kind: "order"; row: Order },
  idx: MapIndex = mapIndex(db),
): RecordPlaceMark {
  const place = rec.kind === "inquiry" ? placeOfInquiry(db, rec.row, idx) : rec.kind === "quote" ? placeOfQuote(db, rec.row, idx) : placeOfOrder(db, rec.row, idx);
  return { address: place.addressText.trim(), site: !place.sameAsCustomer && Boolean(place.addressText.trim()), mark: placeMark(db, place, rec.row.customerId, idx) };
}
