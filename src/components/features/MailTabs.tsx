import type { User } from "@/lib/db/types";
import { getDb } from "@/lib/db/store";
import { canManageMailSenders } from "@/lib/auth/permissions";
import { mailsToCheck } from "@/lib/inbound/senders";
import Link from "@/components/ui/Link";

export type MailTab = "inbox" | "check" | "sent" | "new" | "senders";

/** メールの画面の切り替え (お客様のご要望 2026-12-14「■2」「■11」: メールの管理をシステムの中で)。メールの確認・差出人の登録は本部・管理者 */
export function MailTabs({ user, active }: { user: User; active: MailTab }) {
  const manage = canManageMailSenders(user);
  const n = manage ? mailsToCheck(getDb(), 30).length : 0;
  const tabs: { id: MailTab; href: string; label: string }[] = [
    { id: "inbox", href: "/notices/inbound?channel=email", label: "届いたメール" },
    ...(manage ? [{ id: "check" as const, href: "/notices/inbound/check", label: `メールの確認${n ? ` (${n})` : ""}` }] : []),
    { id: "sent", href: "/mail/sent", label: "送ったメール" },
    { id: "new", href: "/mail/new", label: "メールを作成" },
    ...(manage ? [{ id: "senders" as const, href: "/notices/inbound/senders", label: "表示する差出人" }] : []),
  ];
  return (
    <nav className="inline-flex max-w-full flex-wrap rounded-xl border border-line bg-subtle/70 p-1" aria-label="メール" data-testid="mail-tabs">
      {tabs.map((t) => (
        <Link key={t.id} href={t.href} aria-current={t.id === active ? "page" : undefined} className={`rounded-lg px-3 py-1.5 text-sm ${t.id === active ? "bg-panel font-medium text-ink shadow-xs" : "text-ink-2 hover:text-ink"}`}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
