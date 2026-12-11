import "server-only";
import { BACKEND } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";

/** 点検電話の表 (読み込みは表がなくても空として続く。書き込みの前に確かめる) */
const TABLE = "inspection_calls";

/** 表が本番のデータベースにあるか (画面の注意書き用。ない間は書き込みを断る) */
export function inspectionTablesReady(): boolean {
  return BACKEND !== "supabase" || !missingTables().includes(TABLE);
}

/** ないテーブルの説明 (あれば)。書き込みの前に呼ぶ */
export async function inspectionTablesMissing(): Promise<string | null> {
  if (BACKEND !== "supabase") return null;
  if (!missingTables().includes(TABLE)) return null;
  const still = (await recheckMissingTables()).includes(TABLE);
  return still ? `点検電話のテーブル (${TABLE}) がまだデータベースにありません。システムの管理担当に連絡してください。` : null;
}
