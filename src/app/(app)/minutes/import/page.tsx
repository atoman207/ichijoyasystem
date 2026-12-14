import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canImportMinutes, canViewKnowledge } from "@/lib/auth/permissions";
import type { KnowledgeVisibility } from "@/lib/db/types";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";
import { MINUTES_CATEGORY, meetingDateLabel } from "@/lib/minutes";
import { allDocs, effCategory, openMaterials, type MaterialDoc } from "@/lib/registry/materials-db";
import { knowledgeSelectionOf, previewPromote, type MaterialSelection } from "@/lib/registry/promote";
import { importMinutes } from "@/lib/actions/minutes";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader, EmptyState, Field, Flash, Note, PageHeader, Select, Table, Td, Th, Tr } from "@/components/ui";

const VIS_KEYS = Object.keys(KNOWLEDGE_VISIBILITY_LABEL) as KnowledgeVisibility[];

/** 議事録らしい資料 (名前・場所・分類に「議事録」「会議」) */
function isMinutesDoc(d: MaterialDoc): boolean {
  if (d.duplicateOf || d.status !== "ok" || !d.chars) return false;
  return /議事録|会議/.test(`${d.name} ${d.path}`) || effCategory(d) === MINUTES_CATEGORY;
}

/**
 * 以前の議事録の取り込み: データ台帳の資料庫にある議事録の資料を、見出し (「全体会議　2026.7.1」など) で会議ごとに分けて議事録にする。
 * 取り込む前に、会議の数・社内資料の追加 / 更新 / 削除の数と、取り込まない節を確かめる
 */
export default async function MinutesImportPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canImportMinutes(user)) {
    return (
      <div>
        <PageHeader title="以前の議事録を取り込む" back={{ href: "/minutes", label: "議事録" }} />
        <EmptyState title="取り込む権限がありません" description="以前の議事録の取り込みは本部スタッフ・管理者が行います。" />
      </div>
    );
  }
  const db = getDb();
  const mdb = openMaterials();
  const docs = mdb ? allDocs(mdb).filter(isMinutesDoc) : [];
  const selection = knowledgeSelectionOf(db);
  const doc = docs.find((d) => d.id === sp.doc);
  const prev = doc ? selection.docs[doc.id] : undefined;
  // 既定は全社員 (お客様の決定 2026-12-14「■8」: 議事録の閲覧は全社員)
  const vis = VIS_KEYS.find((v) => v === (sp.vis ?? prev?.visibility ?? "all") && canViewKnowledge(user, { visibility: v }));
  const sel: MaterialSelection | undefined = doc ? { ...(prev ?? {}), minutes: true, ...(vis ? { visibility: vis, widen: true } : {}) } : undefined;
  const preview = doc && mdb && sel ? previewPromote(db, mdb, doc.id, sel) : null;
  const meetings = (preview?.drafts ?? []).filter((d) => d.meeting && d.meeting.part === 1);

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="以前の議事録を取り込む"
        back={{ href: "/minutes", label: "議事録" }}
        description="データ台帳に登録した議事録の資料を、見出しの会議名と日付ごとに分けて議事録にします。取り込んだあとに画面で直した議事録は、資料を読み直しても上書きしません"
      />
      {!mdb ? (
        <EmptyState title="資料庫が見つかりません" description="データ台帳の資料庫を用意すると、ここから取り込めます。" />
      ) : !docs.length ? (
        <EmptyState title="議事録らしい資料がありません" description="データ台帳に、名前に「議事録」「会議」のある資料を登録すると、ここに出ます。" />
      ) : (
        <div className="space-y-4">
          <Card>
            <CardHeader title="議事録の資料" description="資料を選ぶと、取り込む会議の一覧と数を確かめられます (まだ何も変わりません)" />
            <Table minWidth="min-w-[640px]">
              <thead>
                <tr>
                  <Th>資料</Th>
                  <Th>場所</Th>
                  <Th align="right">節</Th>
                  <Th>状態</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <Tr key={d.id}>
                    <Td className="font-medium">{d.name}</Td>
                    <Td className="text-xs text-ink-3">{d.folder ? `${d.folder}/` : ""}{d.path}</Td>
                    <Td align="right" className="tnum">{d.sections}</Td>
                    <Td>{selection.docs[d.id]?.minutes ? <Badge tone="good">議事録として取り込み済み</Badge> : <Badge tone="neutral">まだ</Badge>}</Td>
                    <Td>
                      <Link href={`/minutes/import?doc=${encodeURIComponent(d.id)}`} className="text-accent hover:underline">
                        {d.id === doc?.id ? "表示中" : "確かめる"}
                      </Link>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </Card>

          {doc && preview && (
            <Card id="preview">
              <CardHeader title={`「${doc.name}」の取り込みの確認`} description={preview.path} />
              <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
                <input type="hidden" name="doc" value={doc.id} />
                <Field label="見られる人">
                  <Select name="vis" defaultValue={vis ?? "all"}>
                    {VIS_KEYS.filter((v) => canViewKnowledge(user, { visibility: v })).map((v) => (
                      <option key={v} value={v}>{KNOWLEDGE_VISIBILITY_LABEL[v]}</option>
                    ))}
                  </Select>
                </Field>
                <Button type="submit" size="sm" variant="secondary">確認し直す</Button>
              </form>
              <p className="mb-3 text-sm text-ink" data-testid="minutes-import-counts">
                会議 {preview.minutes?.meetings ?? meetings.length} 件 → 社内資料 {preview.drafts.length} 件 (追加 {preview.counts.added}・更新 {preview.counts.updated}・削除 {preview.counts.removed}
                {preview.counts.skipped ? `・登録済みの会議のため足さない ${preview.counts.skipped}` : ""}
                {preview.counts.kept ? `・画面で直したため残す ${preview.counts.kept}` : ""})
              </p>
              {meetings.length > 0 ? (
                <Table minWidth="min-w-[560px]">
                  <thead>
                    <tr>
                      <Th>日付</Th>
                      <Th>会議名</Th>
                      <Th align="right">部分</Th>
                      <Th>見られる人</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {meetings.map((d) => (
                      <Tr key={d.sourceRef}>
                        <Td className="tnum">{meetingDateLabel(d.meeting!.date, d.meeting!.endDate) || "-"}</Td>
                        <Td>{d.meeting!.name}</Td>
                        <Td align="right" className="tnum">{d.meeting!.parts}</Td>
                        <Td>{KNOWLEDGE_VISIBILITY_LABEL[d.visibility]}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              ) : (
                <p className="text-sm text-ink-3">会議の見出しが見つかりませんでした。</p>
              )}
              {preview.drafts.some((d) => /途中まで\)/.test(d.body)) && (
                <div className="mt-3">
                  <Note tone="warn">資料が長いため、最後まで読めていません。古い会議が抜けている可能性があります。シートを分けてから追加し直してください。</Note>
                </div>
              )}
              {(preview.minutes?.skipped.length ?? 0) > 0 && (
                <div className="mt-3">
                  <Note tone="warn">
                    取り込まない節: {preview.minutes!.skipped.map((s) => `「${s.section || `節 ${s.seq}`}」(${s.reason})`).join("、")}
                  </Note>
                </div>
              )}
              <form action={importMinutes} className="mt-4 flex flex-wrap items-center gap-2">
                <input type="hidden" name="doc" value={doc.id} />
                {vis && <input type="hidden" name="visibility" value={vis} />}
                <input type="hidden" name="returnTo" value={`/minutes/import?doc=${encodeURIComponent(doc.id)}${vis ? `&vis=${vis}` : ""}`} />
                <Button type="submit" disabled={!meetings.length}>この内容で取り込む</Button>
                <span className="text-xs text-ink-3">何度取り込んでも同じ内容なら変わりません</span>
              </form>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
