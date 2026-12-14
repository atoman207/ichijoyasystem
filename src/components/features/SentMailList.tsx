import { Paperclip } from "lucide-react";
import Link from "@/components/ui/Link";
import { Badge, EmptyState } from "@/components/ui";
import { DELIVERY_STATUS } from "@/lib/constants";
import { SENT_MAIL_KIND_LABEL, sentMailHref, type SentMailRow } from "@/lib/sent-mails";

const time = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });

/** 送ったメールの一覧 (お客様のご要望 2026-12-14「■11」)。件名を押すと内容と添付ファイル。案件の画面・「送ったメール」・メールの作成の画面で共通 */
export function SentMailList({ rows, userName, returnTo, showCase = true, empty = "送ったメールはありません" }: { rows: SentMailRow[]; userName: (id?: string) => string; returnTo: string; showCase?: boolean; empty?: string }) {
  if (!rows.length) return <EmptyState title={empty} />;
  return (
    <ul className="divide-y divide-line" data-testid="sent-mail-list">
      {rows.map((r) => (
        <li key={r.d.id} className="py-2.5" data-testid="mail-sent-row">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={DELIVERY_STATUS[r.d.status].tone} dot={false}>{DELIVERY_STATUS[r.d.status].label}</Badge>
            <Badge tone="neutral" dot={false}>{SENT_MAIL_KIND_LABEL[r.kind]}</Badge>
            <Link href={sentMailHref(r.d.id, returnTo)} className="min-w-0 font-medium text-accent hover:underline [overflow-wrap:anywhere]">{r.d.subject || "(件名なし)"}</Link>
            <span className="ml-auto text-[11px] text-ink-3 tnum">{time(r.d.createdAt)} · {userName(r.d.userId) || "システム"}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-2">
            <span className="[overflow-wrap:anywhere]">宛先: {r.d.recipientLabel && r.d.recipientLabel !== r.d.recipient ? `${r.d.recipientLabel} (${r.d.recipient})` : r.d.recipient}</span>
            {showCase && r.customer && <Link href={`/customers/${r.customer.id}`} className="text-accent hover:underline">{r.customer.name}</Link>}
            {showCase && r.ref && <Link href={r.ref.href} className="text-accent hover:underline">{r.ref.label}</Link>}
            {r.d.attachments?.length ? <span className="inline-flex items-center gap-0.5"><Paperclip className="h-3 w-3" aria-hidden />{r.d.attachments.length}</span> : null}
            {r.d.error && <span className="text-critical-ink">{r.d.error}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}
