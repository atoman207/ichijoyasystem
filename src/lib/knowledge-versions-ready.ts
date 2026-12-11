import "server-only";
import { BACKEND } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";

/**
 * 社内資料の版の表 (knowledge_versions) が本番のデータベースにあるか。
 * ない間は版を残さずに社内資料の保存を続ける (保存そのものは止めない)。mutate の前に呼び、結果を VersionCtx.enabled に渡す
 */
export async function knowledgeVersionsReady(): Promise<boolean> {
  if (BACKEND !== "supabase") return true;
  if (!missingTables().includes("knowledge_versions")) return true;
  return !(await recheckMissingTables()).includes("knowledge_versions");
}
