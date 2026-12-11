import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditKnowledge, canViewKnowledge } from "@/lib/auth/permissions";
import { userName } from "@/lib/db/queries";
import { fmtDateTime } from "@/lib/format";
import { KNOWLEDGE_VISIBILITY_LABEL } from "@/lib/knowledge";
import { manualBooks, manualToc, searchManual } from "@/lib/knowledge-manual";
import { findTerms } from "@/lib/text-find";
import { saveManualPart } from "@/lib/actions/knowledge";
import { Highlighted } from "@/components/knowledge/Highlighted";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader, EmptyState, Field, Flash, Input, Note, PageHeader, Textarea } from "@/components/ui";

/**
 * 社内総合マニュアル・覚書を読む (社内資料のうち、データ台帳の資料から登録した資料)
 * - 目次: 分類 → 資料 → 節 (【共通】【事務】などはタブ)
 * - 本文: 分けて登録した部分をつないで読む。ページの中の検索 (?q=) は当たった箇所に色を付ける
 * - 編集: 社内資料を編集できる人が部分ごとに直す (?edit=<社内資料>)。前の内容は版の履歴に残り、資料の読み直しで上書きしない
 */
export default async function KnowledgeManualPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const editable = canEditKnowledge(user);
  const books = manualBooks(db.knowledge.filter((k) => canViewKnowledge(user, k)));
  const toc = manualToc(books);
  const q = (sp.q ?? "").trim();
  const terms = findTerms(q);
  const book = books.find((b) => b.name === sp.book) ?? (q ? undefined : books.length === 1 ? books[0] : undefined);
  const hits = q ? searchManual(books, q) : [];
  const bookHref = (name: string, extra: Record<string, string> = {}) => `/knowledge/manual?${new URLSearchParams({ book: name, ...(q ? { q } : {}), ...extra }).toString()}`;
  const here = book ? bookHref(book.name) : `/knowledge/manual${q ? `?q=${encodeURIComponent(q)}` : ""}`;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="マニュアル・覚書を読む"
        back={{ href: "/knowledge", label: "社内資料" }}
        description="データ台帳の資料 (社内総合マニュアル・覚書・研修の資料など) から登録した社内資料を、資料ごとに目次から読めます。分けて登録した部分は順につないで出します"
      />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        {book && <input type="hidden" name="book" value={book.name} />}
        <Field label="ページの中の検索" className="min-w-[16rem] flex-1">
          <Input name="q" defaultValue={q} placeholder="例) 請求書 締め日" />
        </Field>
        <Button type="submit" size="sm">探す</Button>
        {q && <Link href={book ? `/knowledge/manual?book=${encodeURIComponent(book.name)}` : "/knowledge/manual"} className="pb-2 text-xs text-accent hover:underline">検索をやめる</Link>}
      </form>

      {!books.length ? (
        <EmptyState title="まだマニュアル・覚書がありません" description="データ台帳から社内資料に登録すると、ここに資料ごとの目次が出ます。" />
      ) : (
        <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-4">
          <nav className="min-w-0 @4xl:col-span-1" aria-label="目次">
            <Card>
              <CardHeader title="目次" />
              <div className="space-y-3 text-sm">
                {toc.map((t) => (
                  <div key={t.category}>
                    <p className="mb-1 text-xs font-semibold text-ink-3">{t.category}</p>
                    <ul className="space-y-0.5">
                      {t.books.map((b) => (
                        <li key={b.name}>
                          <Link href={bookHref(b.name)} className={b.name === book?.name ? "font-semibold text-accent-ink" : "text-accent hover:underline"}>
                            {b.name}
                          </Link>
                          <span className="ml-1 text-xs text-ink-3">{b.sections.length} 節</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </Card>
          </nav>

          <div className="min-w-0 space-y-4 @4xl:col-span-3">
            {q && (
              <Card>
                <CardHeader title={`「${q}」の検索結果`} description={hits.length ? `${hits.length} か所 (当たった数の多い順)` : "当たる箇所がありません"} />
                {hits.length > 0 && (
                  <ul className="divide-y divide-line text-sm" data-testid="manual-hits">
                    {hits.map((h) => (
                      <li key={h.part.entry.id} className="py-2">
                        <Link href={`${bookHref(h.book)}#k-${h.part.entry.id}`} className="font-medium text-accent hover:underline">
                          {h.book} / {h.section.name}
                          {h.section.parts.length > 1 ? ` (${h.part.entry.outline?.part}/${h.section.parts.length})` : ""}
                        </Link>
                        <span className="ml-2 text-xs text-ink-3">{h.hits} か所</span>
                        <p className="mt-0.5 text-xs text-ink-2">
                          <Highlighted text={h.snippet} terms={terms} />
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}

            {book ? (
              <>
                <Card>
                  <CardHeader title={book.name} description={`${book.category} · ${book.sections.length} 節 · 最終更新 ${fmtDateTime(book.updatedAt)}${book.edited ? ` · 画面で直した部分 ${book.edited}` : ""}`} />
                  {book.groups.length > 0 && (
                    <div className="mb-3 flex flex-wrap gap-2" role="tablist" aria-label="タブ">
                      {book.groups.map((g, i) => (
                        <a key={g} href={`#g-${i}`} className="rounded-full border border-line px-3 py-1 text-xs hover:bg-subtle">
                          {g}
                        </a>
                      ))}
                    </div>
                  )}
                  <ol className="grid grid-cols-1 gap-x-4 gap-y-0.5 text-sm @xl:grid-cols-2">
                    {book.sections.map((s) => (
                      <li key={s.key}>
                        <a href={`#s-${s.order}`} className="text-accent hover:underline">{s.name}</a>
                        {s.parts.length > 1 && <span className="ml-1 text-xs text-ink-3">({s.parts.length} 部分)</span>}
                      </li>
                    ))}
                  </ol>
                </Card>
                {book.sections.map((s, si) => {
                  const firstOfGroup = s.group && book.sections.findIndex((x) => x.group === s.group) === si;
                  return (
                    <Card key={s.key} id={`s-${s.order}`}>
                      {firstOfGroup && <span id={`g-${book.groups.indexOf(s.group!)}`} />}
                      <CardHeader title={s.name} description={s.source} />
                      <div className="space-y-4">
                        {s.parts.map((p) => {
                          const e = p.entry;
                          const editing = editable && sp.edit === e.id && e.source !== "sheet";
                          return (
                            <section key={e.id} id={`k-${e.id}`} className="scroll-mt-24" data-testid="manual-part">
                              <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-ink-3">
                                {s.parts.length > 1 && <span className="font-medium text-ink-2">{e.outline?.part}/{s.parts.length}</span>}
                                {e.visibility && e.visibility !== "all" && <Badge tone="info" dot={false}>{KNOWLEDGE_VISIBILITY_LABEL[e.visibility]}</Badge>}
                                {e.editedAt && <Badge tone="warn" dot={false}>画面で直した ({fmtDateTime(e.editedAt)} {userName(e.updatedBy ?? e.createdBy)})</Badge>}
                                <Link href={`/knowledge/${e.id}#versions`} className="text-accent hover:underline">版の履歴</Link>
                                {editable && !editing && (
                                  <Link href={`${bookHref(book.name, { edit: e.id })}#k-${e.id}`} className="text-accent hover:underline">
                                    編集
                                  </Link>
                                )}
                              </div>
                              {editing ? (
                                <form action={saveManualPart.bind(null, e.id)} className="space-y-2">
                                  <input type="hidden" name="returnTo" value={`${here}#k-${e.id}`} />
                                  <Field label="タイトル" required>
                                    <Input name="title" defaultValue={e.title} required maxLength={200} />
                                  </Field>
                                  <Field label="本文" required hint="保存すると前の内容は版の履歴に残ります。データ台帳の資料を読み直しても、直した内容は上書きしません">
                                    <Textarea name="body" defaultValue={e.body} required className="min-h-[360px]" />
                                  </Field>
                                  <div className="flex flex-wrap gap-2">
                                    <Button type="submit" size="sm">保存する</Button>
                                    <Link href={`${here}#k-${e.id}`} className="self-center text-xs text-accent hover:underline">やめる</Link>
                                  </div>
                                </form>
                              ) : (
                                <div className="text-sm leading-relaxed whitespace-pre-wrap text-ink">
                                  <Highlighted text={p.text} terms={terms} />
                                </div>
                              )}
                            </section>
                          );
                        })}
                      </div>
                    </Card>
                  );
                })}
              </>
            ) : (
              !q && <Note>左の目次から資料を選んでください。</Note>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
