import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCreateMinutes, canImportMinutes, canViewMinutes } from "@/lib/auth/permissions";
import type { MeetingKind } from "@/lib/db/types";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";
import { MEETING_KINDS, MEETING_KIND_LABEL, meetingDateLabel, meetingYears, meetingsOf, searchMeetings } from "@/lib/minutes";
import { findTerms } from "@/lib/text-find";
import { Highlighted } from "@/components/knowledge/Highlighted";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, EmptyState, Field, Flash, Input, LinkButton, PageHeader, Pager, Select, paginate } from "@/components/ui";

/**
 * 議事録の一覧 (1 回の会議 = 1 件。新しい順)。年・種類で絞り、言葉で探すと当たった箇所を出す。
 * 議事録は社内資料 (分類「議事録・決定事項」) として保存し、AI アシスタントの回答にも使う
 */
export default async function MinutesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const meetings = meetingsOf(db.knowledge.filter((k) => k.meeting?.key && canViewMinutes(user, k)));
  const years = meetingYears(meetings);
  const year = Number(sp.year) || undefined;
  const kind = (MEETING_KINDS as string[]).includes(sp.kind ?? "") ? (sp.kind as MeetingKind) : undefined;
  const q = (sp.q ?? "").trim();
  const terms = findTerms(q);
  const hits = searchMeetings(meetings, { q, year, kind });
  const paged = paginate(hits, sp.page, 50);
  const filtered = Boolean(year || kind || q);

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="議事録"
        description="会議ごとの議題・決定事項・宿題 (担当・期限) と内容です。社内資料にも入り、AI アシスタントに「先月の店長会議で決まったことは？」のように聞けます"
        actions={
          <>
            {canImportMinutes(user) && (
              <LinkButton href="/minutes/import" variant="secondary" size="sm">以前の議事録を取り込む</LinkButton>
            )}
            {canCreateMinutes(user) && (
              <LinkButton href="/minutes/new" size="sm">議事録を作る</LinkButton>
            )}
          </>
        }
      />

      <form method="get" className="mb-4 flex flex-wrap items-end gap-2" data-testid="minutes-filter">
        <Field label="言葉で探す" className="min-w-[14rem] flex-1">
          <Input name="q" defaultValue={q} placeholder="例) 年末 配達 / チラシ" />
        </Field>
        <Field label="年">
          <Select name="year" defaultValue={year ? String(year) : ""}>
            <option value="">すべての年</option>
            {years.map((y) => (
              <option key={y} value={y}>{y} 年</option>
            ))}
          </Select>
        </Field>
        <Field label="種類">
          <Select name="kind" defaultValue={kind ?? ""}>
            <option value="">すべての種類</option>
            {MEETING_KINDS.map((k) => (
              <option key={k} value={k}>{MEETING_KIND_LABEL[k]}</option>
            ))}
          </Select>
        </Field>
        <Button type="submit" size="sm">絞り込む</Button>
        {filtered && <Link href="/minutes" className="pb-2 text-xs text-accent hover:underline">条件を外す</Link>}
      </form>

      {!meetings.length ? (
        <EmptyState
          title="まだ議事録がありません"
          description={canCreateMinutes(user) ? "「議事録を作る」から、会議ごとに議題・決定事項・宿題を残せます。会議のメモや録音から下書きも作れます。" : "店長・本部スタッフ・管理者が議事録を作ると、ここに出ます。"}
        />
      ) : !hits.length ? (
        <EmptyState title="条件に当たる議事録はありません" description="言葉を短くするか、年・種類の条件を外してください。" />
      ) : (
        <>
          <p className="mb-2 text-xs text-ink-3" data-testid="minutes-count">
            {filtered ? `${hits.length} 件の会議が当たりました (全部で ${meetings.length} 件)` : `${meetings.length} 件の会議`}
          </p>
          <ul className="space-y-2" data-testid="minutes-list">
            {paged.items.map(({ meeting: m, snippet, hits: n }) => (
              <li key={m.key}>
                <Card>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link href={`/minutes/${m.id}${q ? `?q=${encodeURIComponent(q)}` : ""}`} className="text-[15px] font-semibold text-accent hover:underline">
                        {m.name}
                      </Link>
                      <span className="ml-2 text-sm text-ink-2 tnum">{meetingDateLabel(m.date, m.endDate) || "日付なし"}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="info" dot={false}>{MEETING_KIND_LABEL[m.kind]}</Badge>
                      {m.visibility !== "all" && <Badge tone="warn" dot={false}>{KNOWLEDGE_VISIBILITY_LABEL[m.visibility]}</Badge>}
                      {m.tasks.length > 0 && <Badge tone="neutral" dot={false}>宿題 {m.tasks.length}</Badge>}
                      {terms.length > 0 && <Badge tone="good" dot={false}>{n} か所</Badge>}
                    </div>
                  </div>
                  {(m.place || m.attendees) && (
                    <p className="mt-1 text-xs text-ink-3">
                      {m.place && <>場所: {m.place}</>}
                      {m.place && m.attendees && "　"}
                      {m.attendees && <>参加者: {m.attendees.length > 80 ? `${m.attendees.slice(0, 80)}…` : m.attendees}</>}
                    </p>
                  )}
                  {snippet && (
                    <p className="mt-2 text-sm leading-relaxed whitespace-pre-wrap text-ink-2" data-testid="minutes-snippet">
                      <Highlighted text={snippet} terms={terms} />
                    </p>
                  )}
                </Card>
              </li>
            ))}
          </ul>
          <Pager paged={paged} path="/minutes" sp={sp} />
        </>
      )}
    </div>
  );
}
