import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Mail, Paperclip } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { readObject } from "@/lib/storage";
import { buildCaseMap } from "@/lib/case-group";
import { canSeeSentMail, commByDelivery, isSentMail, sentAttachmentKey, sentMailRow, SENT_MAIL_KIND_LABEL } from "@/lib/sent-mails";
import { DELIVERY_STATUS } from "@/lib/constants";
import { isSitePath } from "@/lib/site-path";
import { fmtDateTime } from "@/lib/format";
import Link from "@/components/ui/Link";
import { QuoteFileViewer } from "@/components/costing/QuoteFileViewer";
import { Badge, Card, CardHeader, EmptyState, LinkButton, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "送ったメール" };
export const dynamic = "force-dynamic";

/** 送ったメール 1 通の内容 (お客様のご要望 2026-12-14「■11」): 宛先・件名・本文・添付ファイル (送ったときのまま)・関係する案件 */
export default async function SentMailDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ returnTo?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const d = db.deliveries.find((x) => x.id === id);
  if (!d || !isSentMail(d)) notFound();
  const row = sentMailRow(db, d, commByDelivery(db));
  const back = sp.returnTo && isSitePath(sp.returnTo) ? sp.returnTo : "/mail/sent";
  if (!canSeeSentMail(db, user, row))
    return (
      <div className="max-w-4xl space-y-4">
        <PageHeader title="送ったメール" actions={<LinkButton href={back} size="sm" variant="secondary">戻る</LinkButton>} />
        <Card><EmptyState title="このメールを見る権限がありません" /></Card>
      </div>
    );
  const files = await Promise.all((d.attachments ?? []).map(async (name, n) => ({ name, n, kept: Boolean(await readObject(sentAttachmentKey(d.id, n))), pdf: /\.pdf$/i.test(name), image: /\.(jpe?g|png|webp|gif)$/i.test(name) })));
  const url = (n: number) => `/api/mail/sent/${d.id}/${n}`;
  const shown = files.filter((f) => f.kept && (f.pdf || f.image));
  const caseId = row.ref && ["quote", "order", "inquiry"].includes(row.ref.type) ? buildCaseMap(db).caseOf(row.ref.id) : undefined;
  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader
        title={d.subject || "(件名なし)"}
        description={`${fmtDateTime(d.createdAt)} · 送った人: ${db.users.find((u) => u.id === d.userId)?.name ?? "システム"}`}
        actions={<LinkButton href={back} size="sm" variant="secondary">戻る</LinkButton>}
      />
      <Card>
        <CardHeader title="送った内容" icon={<Mail />} />
        <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm text-ink-2">
          <dt className="text-ink-3">状態</dt>
          <dd className="flex flex-wrap items-center gap-2"><Badge tone={DELIVERY_STATUS[d.status].tone} dot={false}>{DELIVERY_STATUS[d.status].label}</Badge><Badge tone="neutral" dot={false}>{SENT_MAIL_KIND_LABEL[row.kind]}</Badge>{d.error && <span className="text-xs text-critical-ink">{d.error}</span>}</dd>
          <dt className="text-ink-3">宛先</dt>
          <dd className="[overflow-wrap:anywhere]">{d.recipientLabel && d.recipientLabel !== d.recipient ? `${d.recipientLabel} <${d.recipient}>` : d.recipient}</dd>
          {(row.customer || row.supplier || row.ref) && (
            <>
              <dt className="text-ink-3">関係する記録</dt>
              <dd className="flex flex-wrap gap-x-3">
                {row.customer && <Link href={`/customers/${row.customer.id}`} className="text-accent hover:underline">{row.customer.name}</Link>}
                {row.supplier && <Link href={`/suppliers/${row.supplier.id}`} className="text-accent hover:underline">{row.supplier.name}</Link>}
                {row.ref && <Link href={row.ref.href} className="text-accent hover:underline">{row.ref.label}</Link>}
                {caseId && <Link href={`/cases/${caseId}`} className="text-accent hover:underline">案件の画面</Link>}
              </dd>
            </>
          )}
        </dl>
        <p className="border-t border-line pt-3 text-sm leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="sent-mail-body">{d.body}</p>
      </Card>
      {files.length > 0 && (
        <Card id="files">
          <CardHeader title={`添付ファイル (${files.length})`} icon={<Paperclip />} />
          <ul className="mb-3 space-y-1 text-sm" data-testid="sent-mail-files">
            {files.map((f) => (
              <li key={f.n} className="[overflow-wrap:anywhere]">
                {f.kept ? <a href={url(f.n)} target="_blank" rel="noopener" className="text-accent hover:underline">{f.name}</a> : <span className="text-ink-2">{f.name} <span className="text-xs text-ink-3">(この機能の前に送ったため、ファイルの控えはありません{row.ref ? `。内容は ${row.ref.label} の画面でご確認ください` : ""})</span></span>}
              </li>
            ))}
          </ul>
          {shown.length > 0 && <QuoteFileViewer files={shown.map((f) => ({ name: f.name, url: url(f.n), pdf: f.pdf, info: f.pdf ? `${url(f.n)}?info=1` : undefined }))} />}
        </Card>
      )}
    </div>
  );
}
