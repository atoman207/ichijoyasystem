import "server-only";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { initialReview, reviewSettings } from "@/lib/knowledge-review";
import { knowledgeVersionsReady } from "@/lib/knowledge-versions-ready";
import { addRun, setKnowledgeIds, type MaterialsSqlite } from "./materials-db";
import { knowledgeSelectionOf, promoteFromMaterials, saveKnowledgeSelection, type KnowledgeSelection } from "./promote";

/**
 * 資料庫の節を社内資料にそろえる (保存・変更履歴・資料庫の knowledge_ids までを 1 回で)。
 * データ台帳の画面・議事録の取込・開発担当の data-fix (knowledge-promote) が使う。
 * select を渡すと、資料を選んで登録した指定 (settings の knowledge_selection) を変えてから同じ保存でそろえる
 */
export async function runPromote(
  userId: string,
  mdb: MaterialsSqlite,
  opts: { docIds?: string[]; label: string; select?: (sel: KnowledgeSelection) => KnowledgeSelection; ownerId?: string; runBy?: string },
) {
  const versions = await knowledgeVersionsReady();
  const r = await mutate((db) => {
    const now = nowIso();
    let sel = knowledgeSelectionOf(db);
    let selectionChanged = false;
    if (opts.select) {
      const next = opts.select(sel);
      selectionChanged = JSON.stringify(next) !== JSON.stringify(sel);
      sel = next;
      if (selectionChanged) saveKnowledgeSelection(db, sel, userId, now);
    }
    const rs = reviewSettings(db);
    const x = promoteFromMaterials(
      db,
      mdb,
      { userId, now, newId: () => newId("kn"), versionId: () => newId("kv"), versions, review: (d) => initialReview(rs, d.category, { ownerId: opts.ownerId }) },
      { docIds: opts.docIds, selections: sel },
    );
    if (x.added || x.updated || x.removed || selectionChanged) {
      addAudit(db, {
        userId,
        action: "import",
        entity: "knowledge",
        entityId: opts.docIds?.length === 1 ? opts.docIds[0] : "registry",
        entityLabel: opts.label,
        summary: `データ台帳から社内資料をそろえる (${opts.label}: 追加 ${x.added}・更新 ${x.updated}・削除 ${x.removed}${x.kept ? `・画面で直したため残した ${x.kept}` : ""})`,
      });
    }
    return x;
  });
  for (const [id, ids] of r.perDoc) setKnowledgeIds(mdb, id, ids);
  if (opts.runBy) addRun(mdb, { kind: "promote", by: opts.runBy, summary: { label: opts.label, added: r.added, updated: r.updated, removed: r.removed, kept: r.kept } });
  return r;
}
