import type { Database, User } from "@/lib/db/types";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { isCommonStaff } from "@/lib/staff-choices";

/**
 * 予定表の初期表示の店舗 (お客様のご要望 2026-11-24「予定表の初期表示」・2026-12-01「■2」)
 * ------------------------------------------------------------
 * - 合志店・中央店・西店・玉名店の所属 → その店舗
 * - 本部・管理者 (ロールが管理者・本部スタッフ、所属が本部の店舗、所属の店舗なし) → 設定の店舗 (既定 = 店舗の並びの最初の店舗 = 合志店)
 * - 社員ごとの指定 (設定 → 予定表 → 仕事量と提案の設定 →「初期表示の店舗」。例: 本部の事務の社員は本部) が最優先
 * 設定は settings の id = "schedule_default" ({ hq?: 店舗 ID | "all", users?: { 社員 ID: 店舗 ID | "all" } })。社員の名前・ID はコードに書かない。
 * あくまで初期表示で、予定表の店舗のタブでほかの店舗・全社に切り替えられる (URL の store が優先)
 */

export const SCHEDULE_DEFAULT_ID = "schedule_default";

export interface ScheduleDefaultSettings {
  /** 本部・管理者の初期表示 (店舗 ID か "all" = 全社)。なければ店舗の並びの最初の店舗 */
  hq?: string;
  /** 社員ごとの初期表示 (社員 ID → 店舗 ID か "all") */
  users: Record<string, string>;
}

/** 店舗 ID か "all" として使える値か */
export function validScheduleStore(db: Pick<Database, "stores">, v: unknown): v is string {
  return v === "all" || (typeof v === "string" && db.stores.some((s) => s.id === v));
}

/** 保存した設定 (読めない値は捨てる) */
export function scheduleDefaultSettings(db: Pick<Database, "settings" | "stores">): ScheduleDefaultSettings {
  const v = ((db.settings ?? []).find((s) => s.id === SCHEDULE_DEFAULT_ID)?.value ?? {}) as Record<string, unknown>;
  const users: Record<string, string> = {};
  if (v.users && typeof v.users === "object") for (const [id, store] of Object.entries(v.users as Record<string, unknown>)) if (validScheduleStore(db, store)) users[id] = store;
  return { ...(validScheduleStore(db, v.hq) ? { hq: v.hq } : {}), users };
}

/** 本部・管理者の初期表示の既定 = 店舗の並びの最初の店舗 (本部を除く。src/lib/store-order.ts の並び = 合志店) */
export function firstStoreId(db: Pick<Database, "stores">): string {
  return db.stores.find((s) => s.kind !== "hq")?.id ?? db.stores[0]?.id ?? "all";
}

/** 本部・管理者の初期表示 (設定がなければ最初の店舗) */
export function hqDefaultStore(db: Pick<Database, "settings" | "stores">): string {
  return scheduleDefaultSettings(db).hq ?? firstStoreId(db);
}

/** 本部・管理者として扱う人 (所属の店舗がない・見つからない人も) */
export function usesHqDefault(db: Pick<Database, "stores">, user: User): boolean {
  if (canSeeAllStores(user)) return true;
  if (!user.storeId || !db.stores.some((s) => s.id === user.storeId)) return true;
  return isCommonStaff(db, user);
}

/** 社員ごとの指定がないときの初期表示 (決まり) */
export function ruleScheduleStore(db: Pick<Database, "settings" | "stores">, user: User): string {
  return usesHqDefault(db, user) ? hqDefaultStore(db) : user.storeId;
}

export function defaultScheduleStore(db: Pick<Database, "stores" | "settings">, user: User): string {
  return scheduleDefaultSettings(db).users[user.id] ?? ruleScheduleStore(db, user);
}

/** 設定を書く (mutate の中で呼ぶ) */
export function writeScheduleDefault(db: Database, next: ScheduleDefaultSettings, by: string, now: string): void {
  const value = { ...(next.hq ? { hq: next.hq } : {}), users: next.users };
  const row = db.settings.find((s) => s.id === SCHEDULE_DEFAULT_ID);
  if (row) {
    row.value = value;
    row.updatedBy = by;
    row.updatedAt = now;
  } else db.settings.push({ id: SCHEDULE_DEFAULT_ID, value, updatedBy: by, updatedAt: now });
}

/** 変更履歴の変更前・変更後 (店舗の名前で) */
export function scheduleDefaultChanges(db: Pick<Database, "stores" | "users">, before: ScheduleDefaultSettings, after: ScheduleDefaultSettings): { field: string; before: unknown; after: unknown }[] {
  const name = (v?: string) => (v === undefined ? "(決まりどおり)" : v === "all" ? "全社" : (db.stores.find((s) => s.id === v)?.name ?? v));
  const out: { field: string; before: unknown; after: unknown }[] = [];
  if ((before.hq ?? "") !== (after.hq ?? "")) out.push({ field: "本部・管理者の初期表示", before: name(before.hq ?? firstStoreId(db)), after: name(after.hq ?? firstStoreId(db)) });
  const ids = new Set([...Object.keys(before.users), ...Object.keys(after.users)]);
  for (const id of ids) {
    if (before.users[id] === after.users[id]) continue;
    const who = db.users.find((u) => u.id === id)?.name ?? id;
    out.push({ field: `${who} さんの初期表示`, before: name(before.users[id]), after: name(after.users[id]) });
  }
  return out;
}
