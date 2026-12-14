import type { Metadata } from "next";
import { MailTabs } from "@/components/features/MailTabs";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import Link from "@/components/ui/Link";
import { SENT_MAIL_KIND_LABEL, sentMails, type SentMailKind } from "@/lib/sent-mails";
import { SentMailList } from "@/components/features/SentMailList";
import { Button, Card, LinkButton, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "送ったメール" };
export const dynamic = "force-dynamic";
const PAGE = 50;

/**
 * システムから送ったメールの一覧 (お客様のご要望 2026-12-14「■11」。src/lib/sent-mails.ts)。
 * 見積書・請求書などの帳票の送信・発注書・候補日のご案内・通常のメール。社内の自動の通知は出さない
 */
export default async function SentMailPage({ searchParams }: { searchParams: Promise<{ q?: string; kind?: string; mine?: string; customer?: string; page?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const kind = sp.kind && sp.kind in SENT_MAIL_KIND_LABEL ? (sp.kind as SentMailKind) : undefined;
  const q = (sp.q ?? "").slice(0, 100);
  const mine = sp.mine === "1";
  const rows = sentMails(db, user, { q, kind, mine, customerId: sp.customer });
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(sp.page)) || 1));
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q: q || undefined, kind, mine: mine ? "1" : undefined, customer: sp.customer, page: page > 1 ? String(page) : undefined, ...patch })) if (v) p.set(k, v);
    const s = p.toString();
    return `/mail/sent${s ? `?${s}` : ""}`;
  };
  const customer = sp.customer ? db.customers.find((c) => c.id === sp.customer) : undefined;
  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader
        title="送ったメール"
        description="システムから送ったメールです。件名を押すと、送った内容と添付ファイルを確認できます。"
        actions={<LinkButton href="/mail/new?returnTo=/mail/sent" size="sm">メールを作成</LinkButton>}
      />
      <MailTabs user={user} active="sent" />
      <form action="/mail/sent" className="flex flex-wrap items-center gap-2">
        {sp.customer && <input type="hidden" name="customer" value={sp.customer} />}
        <input name="q" defaultValue={q} placeholder="件名・本文・宛先・お客様のお名前・番号" className="field w-72" aria-label="検索" />
        <select name="kind" defaultValue={kind ?? ""} className="field w-auto" aria-label="種類">
          <option value="">すべての種類</option>
          {Object.entries(SENT_MAIL_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <label className="inline-flex items-center gap-1.5 text-sm text-ink-2"><input type="checkbox" name="mine" value="1" defaultChecked={mine} />自分が送ったメールだけ</label>
        <Button type="submit" size="sm" variant="secondary">絞り込む</Button>
        {(q || kind || mine || sp.customer) && <Link href="/mail/sent" className="text-xs text-accent hover:underline">絞り込みを外す{customer && rows.length ? ` (${customer.name})` : ""}</Link>}
      </form>
      <Card>
        <p className="mb-1 text-xs text-ink-3 tnum">{rows.length} 通</p>
        <SentMailList rows={rows.slice((page - 1) * PAGE, page * PAGE)} userName={(id) => db.users.find((u) => u.id === id)?.name ?? ""} returnTo={qs({})} />
        {pages > 1 && (
          <div className="mt-3 flex items-center justify-center gap-4 text-sm">
            {page > 1 && <Link href={qs({ page: page > 2 ? String(page - 1) : undefined })} className="text-accent hover:underline">前の {PAGE} 通</Link>}
            <span className="text-ink-3 tnum">{page} / {pages}</span>
            {page < pages && <Link href={qs({ page: String(page + 1) })} className="text-accent hover:underline">次の {PAGE} 通</Link>}
          </div>
        )}
      </Card>
    </div>
  );
}
