import "server-only";
import type { Database, ScheduleEvent, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { canEditCustomerMapVia, canEditRecordMap, canViewRecordMap } from "./access";
import { casePlacesOf, eventPlacesOf, relateAddresses, type CasePlaces } from "./case-places";
import { ZENRIN_GIS } from "./purpose";
import { mapIndex, type MapRecordType, type ResolvedPlace } from "./resolve";
import type { PlaceSide, PlacesView } from "./place-view-types";

/**
 * 「現場住所・顧客住所と地図」の欄に出す内容 (案件・問い合わせ・見積・受注・予定・依頼の画面と予定表の小さな画面で共通。
 * 画面の部品は src/components/maps/CasePlaces.tsx。お客様のご要望 2026-12-01「■1」)
 */

function sideOf(key: PlaceSide["key"], label: string, p: ResolvedPlace, target: PlaceSide["target"], canEdit: boolean, hint?: string): PlaceSide {
  return {
    key,
    label,
    hint,
    address: p.addressText,
    searchText: p.searchText,
    searchUrl: p.searchUrl,
    directionsUrl: p.directionsUrl,
    incomplete: p.addressText ? p.norm.precision !== "house" : false,
    docs: p.documents.map((d) => ({ id: d.id, title: d.title })),
    target,
    canEdit: canEdit && Boolean(p.addressText),
    placeHref: p.location ? `/maps/locations/${p.location.id}` : undefined,
  };
}

const CUSTOMER_HINT = "鍵の受け取り・打ち合わせなど";

function siteEditOf(db: Database, user: User, cp: CasePlaces): PlacesView["edit"] {
  const order = cp.chain.order;
  const lock = order ? completedCaseLock(db, user, order) : undefined;
  return {
    caseId: cp.head.id,
    text: cp.siteText,
    canEdit: canEditCaseStore(user, cp.head.storeId) && !lock?.locked,
    lock: lock?.locked ? completedLockMessage(lock.reason) : undefined,
  };
}

/** 案件の現場・顧客住所の行 (違えば 2 行、同じ・登録なしなら 1 行) */
function caseSides(db: Database, user: User, cp: CasePlaces): PlaceSide[] {
  const canSite = canEditRecordMap(user, db, cp.head.type, cp.head.id);
  const siteTarget = { type: cp.head.type, id: cp.head.id };
  const custSide = () => (cp.customer && cp.customerId ? [sideOf("customer", cp.corporate ? "顧客住所 (業者)" : "顧客住所", cp.customer, { type: "customer" as MapRecordType, id: cp.customerId, via: cp.head.id }, canEditCustomerMapVia(user, db, cp.customerId, cp.head.id), CUSTOMER_HINT)] : []);
  if (cp.state === "unregistered") {
    if (!cp.site.addressText) return [];
    return [sideOf("site", cp.customer ? "顧客住所 (現場住所の登録なし)" : cp.site.heading, cp.site, siteTarget, canSite)];
  }
  if (cp.state === "same") return [sideOf("site", cp.customer ? "現場住所 (顧客住所と同じ)" : "現場住所", cp.site, siteTarget, canSite)];
  return [sideOf("site", "現場住所", cp.site, siteTarget, canSite), ...custSide()];
}

/** 案件の記録 (問い合わせ・見積・受注) の ID から */
export function casePlacesView(db: Database, user: User, recordId: string | undefined, opts: { memberIds?: string[] } = {}): PlacesView | undefined {
  const idx = mapIndex(db);
  const cp = casePlacesOf(db, recordId, idx);
  if (!cp || !canViewRecordMap(user, db, cp.head.type, cp.head.id)) return undefined;
  const sides = caseSides(db, user, cp);
  // 同じ案件のほかの受注・見積 (追加工事など) に別の現場があれば、その現場も出す
  const shown: ResolvedPlace[] = [cp.site, ...(cp.customer ? [cp.customer] : [])];
  for (const id of opts.memberIds ?? []) {
    const other = casePlacesOf(db, id, idx);
    if (!other || !other.siteText || other.state === "same") continue;
    if (other.head.id === cp.head.id || shown.some((p) => relateAddresses(other.site, p) !== "differs")) continue;
    shown.push(other.site);
    sides.push(sideOf("other", `現場住所 (${other.head.number})`, other.site, { type: other.head.type, id: other.head.id }, canEditRecordMap(user, db, other.head.type, other.head.id)));
  }
  return { state: cp.state, corporate: cp.corporate, sides, edit: siteEditOf(db, user, cp), customerAddress: cp.customer?.addressText ?? "", zenrinUrl: ZENRIN_GIS.url };
}

/** 予定から (予定表の小さな画面・予定の画面) */
export function eventPlacesView(db: Database, user: User, e: ScheduleEvent): PlacesView | undefined {
  if (!canViewRecordMap(user, db, "event", e.id)) return undefined;
  const idx = mapIndex(db);
  const ep = eventPlacesOf(db, e, idx);
  const canEvent = canEditRecordMap(user, db, "event", e.id);
  const eventTarget = { type: "event" as MapRecordType, id: e.id };
  if (ep.case) {
    const cp = ep.case;
    const sides = caseSides(db, user, cp).map((s) => (s.key === "site" && !s.canEdit && canEvent && !ep.custom && s.address ? { ...s, canEdit: true, target: eventTarget } : s));
    if (ep.custom) sides.unshift(sideOf("event", "この予定だけの場所", ep.event, eventTarget, canEvent));
    // 場所だけの予定 (お客様・現場の住所がない案件): 予定に書かれた場所
    else if (!sides.length && ep.event.addressText) sides.push(sideOf("event", "予定の場所", ep.event, eventTarget, canEvent));
    return { state: cp.state, corporate: cp.corporate, sides, edit: siteEditOf(db, user, cp), customerAddress: cp.customer?.addressText ?? "", zenrinUrl: ZENRIN_GIS.url, custom: ep.custom };
  }
  const sides: PlaceSide[] = [];
  if (ep.event.addressText && (ep.custom || !ep.customer)) sides.push(sideOf("event", "予定の場所", ep.event, eventTarget, canEvent));
  if (ep.customer && ep.customerId) sides.push(sideOf("customer", "顧客住所", ep.customer, { type: "customer", id: ep.customerId }, canEditRecordMap(user, db, "customer", ep.customerId) || (canEvent && !ep.custom), ep.custom ? CUSTOMER_HINT : undefined));
  // 案件のない予定でお客様の住所に合わせているもの: 予定の担当者も地図を登録できる (登録先は予定 = お客様の住所の場所)
  for (const s of sides) if (s.key === "customer" && !ep.custom && canEvent && !canEditRecordMap(user, db, "customer", ep.customerId!)) s.target = eventTarget;
  return { state: ep.custom ? "differs" : "unregistered", corporate: false, sides, customerAddress: ep.customer?.addressText ?? "", zenrinUrl: ZENRIN_GIS.url, custom: ep.custom };
}
