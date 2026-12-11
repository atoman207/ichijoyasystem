import type { Metadata } from "next";
import { Mail } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { customerAccess } from "@/lib/case-access";
import { mailConfig } from "@/lib/notify/config";
import { isEmail } from "@/lib/notify/channels";
import { inboundForUser } from "@/lib/inbound/feed";
import { documentSettings } from "@/lib/doc-settings";
import { storePhone } from "@/lib/store-contact";
import { personsOf } from "@/lib/customer-contacts";
import { isSitePath } from "@/lib/site-path";
import { DELIVERY_STATUS } from "@/lib/constants";
import { mailSignature, replyQuote, replySubject } from "@/lib/mail-compose";
import { MailComposeForm } from "@/components/features/MailComposeForm";
import { Badge, Card, CardHeader, EmptyState, Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "メールを作成" };
export const dynamic = "force-dynamic";

const time = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });

/**
 * 通常のメールの作成・送信 (お客様のご質問 2026-12-11「■14」)。
 * ?reply=<届いたメッセージの ID> = そのメールへの返信 / ?to= / ?customer= / ?supplier= = 宛先 / ?subject= / ?returnTo=
 * 送るのは src/lib/actions/mail.ts の sendOrdinaryMail。この画面の下に送ったメール (自分の分。本部・管理者は全員の分)
 */
export default async function MailNewPage({ searchParams }: { searchParams: Promise<{ reply?: string; to?: string; customer?: string; supplier?: string; subject?: string; returnTo?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const cfg = mailConfig();
  const ds = documentSettings(db);
  const store = db.stores.find((s) => s.id === user.storeId);
  const hq = db.stores.find((s) => s.kind === "hq");
  const signature = mailSignature({ company: ds.companyName, store: store?.name, name: user.name, phone: storePhone(store) || storePhone(hq) || undefined, email: cfg ? cfg.from.replace(/^.*<([^>]+)>.*$/, "$1") : undefined });

  let to = "";
  let subject = (sp.subject ?? "").slice(0, 150);
  let body = `\n\n${signature}\n`;
  let replyId: string | undefined;
  let replyFrom = "";
  if (sp.reply) {
    const item = inboundForUser(db, user, { includeBulk: true }).find((i) => i.id === sp.reply && i.channel === "email");
    if (item && isEmail(item.fromDetail)) {
      replyId = item.id;
      to = item.fromDetail ?? "";
      replyFrom = item.from;
      subject = replySubject(item.subject);
      body = `\n\n${signature}\n\n${replyQuote(item)}\n`;
    }
  } else if (sp.customer) {
    // お客様の情報は顧客の閲覧の範囲の中だけ (見られないお客様のアドレスは入れない)
    const found = db.customers.find((x) => x.id === sp.customer);
    const c = found && customerAccess(db, user, found) !== "none" ? found : undefined;
    to = (c ? (isEmail(c.email) ? c.email : personsOf(c).find((p) => isEmail(p.email))?.email) : undefined) ?? "";
  } else if (sp.supplier) {
    const s = db.suppliers.find((x) => x.id === sp.supplier);
    to = isEmail(s?.email) ? (s?.email ?? "") : "";
  } else if (sp.to) to = sp.to.slice(0, 300);
  const returnTo = sp.returnTo && isSitePath(sp.returnTo) ? sp.returnTo : "/mail/new";

  const all = canSeeAllStores(user);
  const sent = db.deliveries
    .filter((d) => d.channel === "email" && d.purpose === "message" && (all || d.userId === user.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 30);
  const userName = (id: string) => db.users.find((u) => u.id === id)?.name ?? "";

  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader title="メールを作成" description="お客様・仕入先・取引先などへ、会社のメールアドレスから通常のメールを送ります (見積書・請求書・発注書は、それぞれの画面の「送信」から)。届いたメールへの返信は「届いたメッセージ」の「返信する」から" />
      {!cfg && <Note tone="warn">メールの送信設定がないため、いまは送れません (設定 → 外部連携・AI)。</Note>}
      <Card>
        <CardHeader title={replyId ? `${replyFrom} さんへの返信` : "新しいメール"} icon={<Mail />} />
        <MailComposeForm from={cfg?.from ?? "(未設定)"} to={to} subject={subject} body={body} replyId={replyId} returnTo={returnTo} />
      </Card>
      <Note>
        送ったメールはメールソフト・Web メールの「送信済み」には入りません。この画面の「送ったメール」と、お客様・仕入先のやりとり履歴でご確認ください。相手からの返信は「届いたメッセージ」に表示します。
      </Note>
      <Card padded={false}>
        <div className="px-5 pt-5">
          <CardHeader title="送ったメール (新しい順・30 件)" description={all ? "全員の分です (お客様のやりとり履歴の「相手に送信する」で送ったメールも含みます)" : "あなたが送った分です"} />
        </div>
        {sent.length === 0 ? (
          <EmptyState title="送ったメールはありません" />
        ) : (
          <ul className="divide-y divide-line">
            {sent.map((d) => (
              <li key={d.id} className="px-5 py-3" data-testid="mail-sent-row">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge tone={DELIVERY_STATUS[d.status].tone} dot={false}>{DELIVERY_STATUS[d.status].label}</Badge>
                  <span className="font-medium text-ink">{d.subject ?? "(件名なし)"}</span>
                  <span className="ml-auto text-[11px] text-ink-3 tnum">
                    {time(d.createdAt)}
                    {all && <> · {userName(d.userId)}</>}
                  </span>
                </div>
                <div className="mt-0.5 text-xs text-ink-2">
                  宛先: {d.recipientLabel && d.recipientLabel !== d.recipient ? `${d.recipientLabel} (${d.recipient})` : d.recipient}
                  {d.attachments?.length ? ` · 添付: ${d.attachments.join("、")}` : ""}
                  {d.error && <span className="ml-1 text-critical-ink">({d.error})</span>}
                </div>
                <details className="mt-1">
                  <summary className="cursor-pointer text-[11px] text-ink-3">本文を見る</summary>
                  <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{d.body}</p>
                </details>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
