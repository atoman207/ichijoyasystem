import "server-only";
import { BACKEND } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";

/** 共有の表のテーブル (読み込みは表がなくても空として続く。書き込みの前に確かめる) */
export const SHARED_TABLES = ["shared_tables", "shared_rows"] as const;

/** 表がデータベースにあるか (画面の注意書き用。ない間は書き込みを断る) */
export function sharedTablesReady(): boolean {
  return BACKEND !== "supabase" || !missingTables().some((t) => (SHARED_TABLES as readonly string[]).includes(t));
}

/** ないテーブルの説明 (あれば)。書き込みの前に呼ぶ */
export async function sharedTablesMissing(): Promise<string | null> {
  if (BACKEND !== "supabase") return null;
  const want = SHARED_TABLES as readonly string[];
  if (!missingTables().some((t) => want.includes(t))) return null;
  const still = (await recheckMissingTables()).filter((t) => want.includes(t));
  return still.length ? `共有の表のテーブル (${still.join("・")}) がまだデータベースにありません。システムの管理担当に連絡してください。` : null;
}
