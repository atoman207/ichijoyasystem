import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditMinutes, canRestoreKnowledgeVersion, canViewKnowledgeVersions, canViewMinutes } from "@/lib/auth/permissions";
import { userName } from "@/lib/db/queries";
import { fmtDateTime } from "@/lib/format";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";
import { versionsOf } from "@/lib/knowledge-versions";
import { MEETING_KIND_LABEL, meetingDateLabel, meetingsOf } from "@/lib/minutes";
import { findTerms } from "@/lib/text-find";
import { deleteMinutes } from "@/lib/actions/minutes";
import { HistoryCard } from "@/components/features/History";
import { Highlighted } from "@/components/knowledge/Highlighted";
import { VersionsCard } from "@/components/knowledge/VersionsCard";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader, Dl, Flash, Input, LinkButton, Note, PageHeader, Table, Td, Th, Tr } from "@/components/ui";

const SOURCE_LINE = /\n\n(出典: [^\n]*)$/;

/** 議事録 1 件 (1 回の会議)。長い会議は分けて保存した部分をつないで出す */
export default async function MinutesDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const k = db.knowledge.find((x) => x.id === id);
  if (!k?.meeting?.key) notFound();
  if (!canViewMinutes(user, k)) redirect("/minutes?err=" + encodeURIComponent("この議事録を見る権限がありません。"));
  const m = meetingsOf(db.knowledge.filter((x) => x.meeting?.key === k.meeting!.key && canViewMinutes(user, x)))[0];
  if (!m) notFound();
  const editable = canEditMinutes(user, { visibility: m.visibility, createdBy: m.createdBy });
  const q = (sp.q ?? "").trim();
  const terms = findTerms(q);
  const source = SOURCE_LINE.exec(m.entries[0].body)?.[1];
  const shownPart = m.entries.find((x) => x.id === sp.part) ?? (sp.v ? m.entries[0] : undefined);
  const label = meetingDateLabel(m.date, m.endDate);

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title={m.name}
        back={{ href: `/minutes${q ? `?q=${encodeURIComponent(q)}` : ""}`, label: "議事録" }}
        badge={
          <>
            <Badge tone="info" dot={false}>{MEETING_KIND_LABEL[m.kind]}</Badge>
            {m.visibility !== "all" && <Badge tone="warn" dot={false}>{KNOWLEDGE_VISIBILITY_LABEL[m.visibility]}</Badge>}
          </>
        }
        description={label ? `${label} の会議` : "日付の分からない会議"}
        actions={editable ? <LinkButton href={`/minutes/${m.id}/edit`} size="sm">直す</LinkButton> : undefined}
      />

      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        <Input name="q" defaultValue={q} placeholder="この議事録の中を探す" className="max-w-xs" aria-label="この議事録の中を探す" />
        <Button type="submit" size="sm" variant="secondary">探す</Button>
        {q && <Link href={`/minutes/${m.id}`} className="pb-2 text-xs text-accent hover:underline">検索をやめる</Link>}
      </form>

      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <div className="min-w-0 space-y-4 @4xl:col-span-2" data-testid="minutes-detail">
          <Card>
            <Dl
              items={[
                ["日付", label || "-"],
                ["種類", MEETING_KIND_LABEL[m.kind]],
                ["場所", m.place || "-"],
                ["参加者", m.attendees ? <Highlighted key="a" text={m.attendees} terms={terms} /> : "-"],
                ["見られる人", KNOWLEDGE_VISIBILITY_LABEL[m.visibility]],
                ["作成", `${fmtDateTime(m.createdAt)} ${userName(m.createdBy)}`],
                ["最後の更新", `${fmtDateTime(m.updatedAt)}${m.updatedBy ? ` ${userName(m.updatedBy)}` : ""}`],
              ]}
            />
          </Card>

          {m.agenda && (
            <Card>
              <CardHeader title="議題" />
              <p className="text-sm leading-relaxed whitespace-pre-wrap text-ink"><Highlighted text={m.agenda} terms={terms} /></p>
            </Card>
          )}

          <Card>
            <CardHeader title="決定事項" />
            {m.decisions ? (
              <p className="text-sm leading-relaxed whitespace-pre-wrap text-ink" data-testid="minutes-decisions"><Highlighted text={m.decisions} terms={terms} /></p>
            ) : (
              <p className="text-sm text-ink-3">決定事項の記録はありません。</p>
            )}
          </Card>

          <Card>
            <CardHeader title="宿題 (担当・期限)" />
            {m.tasks.length ? (
              <Table minWidth="min-w-[480px]">
                <thead>
                  <tr>
                    <Th>内容</Th>
                    <Th>担当</Th>
                    <Th>期限</Th>
                  </tr>
                </thead>
                <tbody>
                  {m.tasks.map((t, i) => (
                    <Tr key={i}>
                      <Td><Highlighted text={t.task} terms={terms} /></Td>
                      <Td>{t.owner || "-"}</Td>
                      <Td>{t.due || "-"}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="text-sm text-ink-3">宿題の記録はありません。</p>
            )}
          </Card>

          <Card>
            <CardHeader title="内容" description={m.entries.length > 1 ? `長い議事録のため ${m.entries.length} つに分けて保存しています (つないで表示)` : undefined} />
            {m.text ? (
              <div className="text-sm leading-relaxed whitespace-pre-wrap text-ink" data-testid="minutes-text"><Highlighted text={m.text} terms={terms} /></div>
            ) : (
              <p className="text-sm text-ink-3">内容の記録はありません。</p>
            )}
          </Card>

          {(source || m.fromMaterials) && (
            <Note>
              {source ?? "データ台帳の資料から取り込んだ議事録です。"}
              {m.entries.some((x) => x.editedAt) ? " (画面で直したため、資料を読み直しても上書きしません)" : ""}
            </Note>
          )}
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader title="社内資料として" description="議事録は社内資料 (分類「議事録・決定事項」) として保存し、AI アシスタントの回答に使います" />
            <ul className="space-y-1 text-sm">
              {m.entries.map((x) => (
                <li key={x.id}>
                  <Link href={`/knowledge/${x.id}`} className="text-accent hover:underline">{x.title}</Link>
                </li>
              ))}
            </ul>
          </Card>
          {canViewKnowledgeVersions(user, { visibility: m.visibility }) &&
            m.entries.map((x, i) => (
              <VersionsCard
                key={x.id}
                entry={x}
                versions={versionsOf(db, x.id)}
                shown={shownPart?.id === x.id ? Number(sp.v) || undefined : undefined}
                basePath={`/minutes/${m.id}?part=${x.id}`}
                canRestore={canRestoreKnowledgeVersion(user, x)}
                title={m.entries.length > 1 ? `版の履歴 (${i + 1}/${m.entries.length})` : "版の履歴"}
                anchor={`versions-${i + 1}`}
              />
            ))}
          <HistoryCard db={db} user={user} targets={m.entries.map((x) => ({ entity: "knowledge", id: x.id }))} />
          {editable && (
            <Card>
              <details>
                <summary className="cursor-pointer text-sm font-medium text-critical">この議事録を削除する</summary>
                <form action={deleteMinutes.bind(null, m.id)} className="mt-3 space-y-2">
                  <p className="text-xs text-ink-2">本当に削除しますか？ 消した内容は版の履歴に残り、管理者が確かめられます。</p>
                  <Button type="submit" size="sm" variant="danger">削除する</Button>
                </form>
              </details>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
