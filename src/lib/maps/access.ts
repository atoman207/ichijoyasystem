import "server-only";
import type { Database, MapDocument, MapLocation, User } from "@/lib/db/types";
import { canAccessStore, canEditCaseStore, canSeeAllCustomerRecords, canSeeAllStores } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toDateKey } from "@/lib/format";
import { customerOfChain, siteChainOf } from "./case-site";
import { locationReferences, mapIndex, type MapRecordType } from "./resolve";

/**
 * 地図・住宅地図の閲覧と操作の権限
 * ------------------------------------------------------------
 * - 見る (Google マップ・住宅地図・場所の画面・PDF): 全社員 (有効なアカウント)。所属店舗・担当者・閲覧の範囲の設定に関係なく、すべての案件の地図を見られる
 *   (お客様のご要望 2026-11-27「■1 地図の閲覧権限」: 店舗をまたいで引取・納品・工事に行くため)
 * - 登録・差し替え・位置の修正 = 記録を変更できる人 (その店舗のメンバー・全店舗ロール・店長は全店舗の顧客・見積・受注 = canEditCaseStore)
 * - 予定の地図の登録: その店舗のメンバー・担当者・登録者
 * - 場所・PDF の変更 (場所の画面): その場所を参照する記録の地図を変更できる人 (canEditLocation・canEditMapDocument)。
 *   閲覧の範囲の設定は見る範囲だけを広げ、変更の判定には使わない
 */

/** 画面の記録から、その記録の地図 (場所・住宅地図) を見られるか: 全社員 (記録があれば。お客様のご要望 2026-11-27「■1」) */
export function canViewRecordMap(user: User, db: Database, type: MapRecordType, id: string): boolean {
  if (!user.active) return false;
  switch (type) {
    case "event":
      return db.schedule.some((x) => x.id === id);
    case "customer":
      return db.customers.some((x) => x.id === id);
    case "quote":
      return db.quotes.some((x) => x.id === id);
    case "order":
      return db.orders.some((x) => x.id === id);
    case "inquiry":
      return db.inquiries.some((x) => x.id === id);
  }
  return false;
}

/** 記録の店舗を扱えるか (地図の登録・差し替え・位置の修正)。顧客・見積・受注は記録を変更できる人と同じ (店長は全店舗。お客様の決定 2026-11-23) */
function canHandleRecordMap(user: User, db: Database, type: MapRecordType, id: string): boolean {
  const all = canSeeAllStores(user);
  switch (type) {
    case "customer": {
      const c = db.customers.find((x) => x.id === id);
      return Boolean(c && (all || canEditCaseStore(user, c.storeId)));
    }
    case "quote": {
      const q = db.quotes.find((x) => x.id === id);
      return Boolean(q && (all || canEditCaseStore(user, q.storeId)));
    }
    case "order": {
      const o = db.orders.find((x) => x.id === id);
      return Boolean(o && (all || canEditCaseStore(user, o.storeId)));
    }
    case "inquiry": {
      const i = db.inquiries.find((x) => x.id === id);
      return Boolean(i && !i.deleted && (all || canEditCaseStore(user, i.storeId)));
    }
    case "event": {
      const e = db.schedule.find((x) => x.id === id);
      return Boolean(e && (all || canAccessStore(user, e.storeId) || e.assigneeIds.includes(user.id) || e.createdBy === user.id));
    }
  }
  return false;
}

/** 記録の地図に住宅地図を登録・差し替え・位置を修正できるか (その店舗のメンバー・全店舗ロール・店長は全店舗の顧客・見積・受注。店舗スタッフも現場で使うため。ほかの店舗の記録は閲覧のみ) */
export function canEditRecordMap(user: User, db: Database, type: MapRecordType, id: string): boolean {
  return user.active && canHandleRecordMap(user, db, type, id);
}

/**
 * 案件の画面から、その案件のお客様の住所の住宅地図を登録できるか (お客様のご要望 2026-12-01「■1」: 鍵の受け取りなどで顧客住所の地図も要る)。
 * 案件 (受注・見積・問い合わせ) を変更できる人なら、お客様の店舗がほかの店舗でも登録できる
 */
export function canEditCustomerMapVia(user: User, db: Database, customerId: string, viaId: string): boolean {
  if (canEditRecordMap(user, db, "customer", customerId)) return true;
  const type = viaId.startsWith("o_") ? "order" : viaId.startsWith("q_") ? "quote" : viaId.startsWith("inq_") ? "inquiry" : undefined;
  return Boolean(type && canEditRecordMap(user, db, type, viaId) && customerOfChain(db, siteChainOf(db, viaId))?.id === customerId);
}

/** 場所を見られるか (場所の画面・PDF を直接開くとき): 全社員 (お客様のご要望 2026-11-27「■1」) */
export function canViewLocation(user: User, db: Database, loc: MapLocation): boolean {
  if (user.active) return true;
  if (canSeeAllStores(user)) return true;
  // 閲覧の範囲 = 全社員 (既定) なら、全店舗の場所を見られる (src/lib/access-policy.ts)
  if (canSeeAllCustomerRecords(policyReader(db, user))) return true;
  if (loc.storeId === user.storeId) return true;
  const today = toDateKey(new Date());
  // 顧客・見積・受注は記録の画面と同じ判定 (進行中の案件・閲覧の申請の承認で見られる記録の地図も開ける。地図の欄に出した地図を開けないことがないように)
  return locationReferences(db, loc, { today }).some((r) => (r.type === "event" ? (canAccessStore(user, r.storeId) || r.assigneeIds?.includes(user.id)) && (r.date ?? "") >= today : canViewRecordMap(user, db, r.type, r.id)));
}

/**
 * 場所を変更できるか (位置・現地のメモ・場所の画面からの住宅地図の登録・差し替え・共用の結び付け・外す)
 * 全店舗ロール・場所の店舗のメンバー・その場所を参照する記録の地図を変更できる人・その場所の今後の予定の担当者。
 * 閲覧の範囲の設定 (全社員に公開) では広げない (見られるだけの人は変えられない)
 */
export function canEditLocation(user: User, db: Database, loc: MapLocation): boolean {
  if (!user.active) return false;
  if (canSeeAllStores(user) || canAccessStore(user, loc.storeId)) return true;
  const today = toDateKey(new Date());
  return locationReferences(db, loc, { today }).some((r) => (r.type === "event" ? (canAccessStore(user, r.storeId) || r.assigneeIds?.includes(user.id)) && (r.date ?? "") >= today : canEditRecordMap(user, db, r.type, r.id)));
}

/** PDF を見られるか: 全社員 (お客様のご要望 2026-11-27「■1」。取り消した PDF は呼び出し側で除く) */
export function canViewMapDocument(user: User, db: Database, doc: MapDocument): boolean {
  if (user.active) return true;
  if (canSeeAllStores(user)) return true;
  const idx = mapIndex(db);
  const locIds = idx.locationsByDoc.get(doc.id) ?? [];
  if (!locIds.length) return canAccessStore(user, doc.storeId);
  return locIds.some((id) => {
    const loc = idx.locations.get(id);
    return Boolean(loc && canViewLocation(user, db, loc));
  });
}

/** PDF の情報 (表示名・版・著作権表示・許諾・用途・共用) を変更できるか: 結び付いた場所のどれかを変更できる人 (結び付きのない PDF は登録した店舗) */
export function canEditMapDocument(user: User, db: Database, doc: MapDocument): boolean {
  if (!user.active) return false;
  if (canSeeAllStores(user)) return true;
  const idx = mapIndex(db);
  const locIds = idx.locationsByDoc.get(doc.id) ?? [];
  if (!locIds.length) return canAccessStore(user, doc.storeId);
  return locIds.some((id) => {
    const loc = idx.locations.get(id);
    return Boolean(loc && canEditLocation(user, db, loc));
  });
}
