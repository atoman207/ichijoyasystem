import type { Database, KnowledgeVisibility, User } from "@/lib/db/types";
import { canViewKnowledge } from "@/lib/auth/permissions";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";

/** 議事録の入力の「見られる人」(自分が見られる範囲だけ) と担当の候補 (有効な社員の名前) */
export function minutesFormOptions(db: Database, user: User): { visibilityOptions: { value: KnowledgeVisibility; label: string }[]; staffNames: string[] } {
  const visibilityOptions = (Object.keys(KNOWLEDGE_VISIBILITY_LABEL) as KnowledgeVisibility[])
    .filter((v) => canViewKnowledge(user, { visibility: v }))
    .map((v) => ({ value: v, label: KNOWLEDGE_VISIBILITY_LABEL[v] }));
  const staffNames = db.users.filter((u) => u.active).map((u) => u.name);
  return { visibilityOptions, staffNames };
}
