import type { Customer, Database, ScheduleEvent } from "@/lib/db/types";
import { areaMatches, isPlaceText } from "./address";
import { customerOfChain, registeredSiteOf, siteChainOf, type SiteChain } from "./case-site";
import { eventLocationMode, mapIndex, placeOfCustomer, placeOfEvent, placeOfInquiry, placeOfOrder, placeOfQuote, samePlace, type MapIndex, type MapRecordType, type ResolvedPlace } from "./resolve";

/**
 * 案件の「現場住所」と「顧客住所」(お客様のご要望 2026-12-01「■1 顧客住所と現場住所の管理」)
 * ------------------------------------------------------------
 * - differs = 顧客住所と別の場所の現場住所がある (業者からの依頼など)。両方の住所と、それぞれの地図を出す (鍵の受け取りなど)
 * - area = 現場住所 (か顧客住所) が番地のない地区だけで、もう一方の住所と同じ地区。別の場所かどうかは決められない
 * - same = 現場住所の登録があり、顧客住所と同じ場所 (書き方の違い・建物名だけの違いを含む)
 * - unregistered = 現場住所の登録がない。顧客住所を使う
 * このファイルは画面・API・テストから使う (サーバー専用の import をしない)
 */

export type CaseSiteState = "differs" | "area" | "same" | "unregistered";

export interface CasePlaces {
  state: CaseSiteState;
  /** 案件の現場 (登録がなければ顧客住所) */
  site: ResolvedPlace;
  /** 顧客住所 (お客様の情報の住所)。お客様が未登録・住所が空なら undefined */
  customer?: ResolvedPlace;
  customerId?: string;
  /** 登録された現場住所の文字 (入力欄の初期値)。登録がなければ "" */
  siteText: string;
  corporate: boolean;
  /** 案件のいちばん進んだ記録 (現場の地図の登録先) */
  head: { type: MapRecordType; id: string; number: string; storeId: string };
  chain: SiteChain;
}

/** 2 つの住所の関係 (どちらも場所の文字があるとき) */
export function relateAddresses(site: ResolvedPlace, cust: ResolvedPlace): "differs" | "area" | "same" {
  if (samePlace(site, cust)) return "same";
  const siteHouse = site.norm.precision === "house";
  const custHouse = cust.norm.precision === "house";
  // 市・区を省いて書いた同じ住所 (植木町岩野10 = 熊本市北区植木町岩野10)、番地のない地区だけの住所
  if (areaMatches(site.addressText, cust.addressText)) return siteHouse ? "same" : "area";
  if (areaMatches(cust.addressText, site.addressText)) return custHouse ? "same" : "area";
  return "differs";
}

export function casePlacesOf(db: Database, recordId: string | undefined, idx: MapIndex = mapIndex(db)): CasePlaces | undefined {
  const chain = siteChainOf(db, recordId);
  const order = chain.order && chain.order.status !== "cancelled" ? chain.order : undefined;
  const customer: Customer | undefined = customerOfChain(db, chain);
  const site = order ? placeOfOrder(db, order, idx) : chain.quote ? placeOfQuote(db, chain.quote, idx) : chain.inquiry ? placeOfInquiry(db, chain.inquiry, idx) : undefined;
  if (!site) return undefined;
  const headRec = order ?? chain.quote ?? chain.inquiry!;
  const head: CasePlaces["head"] = { type: order ? "order" : chain.quote ? "quote" : "inquiry", id: headRec.id, number: headRec.number, storeId: headRec.storeId };
  const siteText = registeredSiteOf(db, { ...chain, order }, customer?.address);
  const cp = customer ? placeOfCustomer(db, customer, idx) : undefined;
  const custPlace = cp && isPlaceText(cp.addressText) ? cp : undefined;
  const state: CaseSiteState = !siteText ? "unregistered" : custPlace ? relateAddresses(site, custPlace) : "same";
  return { state, site, customer: custPlace, customerId: customer?.id, siteText, corporate: customer?.type === "corporate", head, chain: { ...chain, order } };
}

export interface EventPlaces {
  /** 案件の現場住所・顧客住所 (案件のない予定は undefined) */
  case?: CasePlaces;
  /** 予定の場所 (予定表の町名・地図)。案件の現場か、この予定だけの場所 */
  event: ResolvedPlace;
  /** この予定だけの場所が、案件の現場・顧客住所のどちらとも違う */
  custom: boolean;
  /** 案件のない予定のお客様の住所 */
  customer?: ResolvedPlace;
  customerId?: string;
}

/** 予定から開いたときの場所: 案件の現場住所・顧客住所・(違えば) この予定だけの場所 */
export function eventPlacesOf(db: Database, e: ScheduleEvent, idx: MapIndex = mapIndex(db)): EventPlaces {
  const event = placeOfEvent(db, e, idx);
  const cp = casePlacesOf(db, e.orderId ?? e.quoteId ?? e.inquiryId, idx);
  const c = !cp && e.customerId ? db.customers.find((x) => x.id === e.customerId) : undefined;
  const own = c ? placeOfCustomer(db, c, idx) : undefined;
  const customer = cp ? cp.customer : own && isPlaceText(own.addressText) ? own : undefined;
  const known = [cp?.site, customer].filter((p): p is ResolvedPlace => Boolean(p?.addressText));
  const custom = Boolean(event.addressText) && eventLocationMode(db, e, idx) === "custom" && known.every((p) => relateAddresses(event, p) !== "same");
  return { case: cp, event, custom: custom && known.length > 0, customer, customerId: cp ? cp.customerId : c?.id };
}
