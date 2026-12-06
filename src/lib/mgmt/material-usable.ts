import type { Material } from "@/lib/db/types";

/**
 * 原価表から削除した材料の扱い (お客様のご要望 2026-12-06「原価の削除・復元」)。import なし (costing.ts・tatami-auto.ts・doko.ts・画面から読む)
 * 削除した材料は、一覧・選択肢・新しい案件の照合から外す。削除した日までの売上日の案件では、その材料のまま計算する
 * (「原価表から削除した場合でも、過去に売上確定した案件の原価や集計結果には影響しない」)
 */

/** ISO の日時 → 日本時間の日付 */
export function jstDay(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 9 * 3600_000).toISOString().slice(0, 10) : iso.slice(0, 10);
}

/** 原価表から削除した材料か */
export const isDeletedMaterial = (m: Pick<Material, "deletedAt">): boolean => Boolean(m.deletedAt);

/**
 * その日の原価の計算・照合に使える材料: 「使う」の材料で、原価表から削除していないか、削除した日までの日付
 * (削除した日に売上確定した案件も変えない)。date がなければ (新しい選択肢・一覧) 削除した材料は使わない
 */
export function materialUsableOn(m: Pick<Material, "active" | "deletedAt">, date?: string): boolean {
  if (!m.active) return false;
  if (!m.deletedAt) return true;
  return Boolean(date) && date! <= jstDay(m.deletedAt);
}

/** 一覧・選択肢に出す材料 (「使う」で、原価表から削除していない) */
export const isLiveMaterial = (m: Pick<Material, "active" | "deletedAt">): boolean => m.active && !m.deletedAt;
