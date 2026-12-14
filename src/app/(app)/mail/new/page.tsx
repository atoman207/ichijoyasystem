import type { Metadata } from "next";
import { MailTabs } from "@/components/features/MailTabs";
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
import { caseCommAnchor } from "@/lib/case-comms";
import { casePersonOf } from "@/lib/case-person";
import { sentMails } from "@/lib/sent-mails";
import { SentMailList } from "@/components/features/SentMailList";
import { mailSignature, replyQuote, replySubject } from "@/lib/mail-compose";
import { MailComposeForm } from "@/components/features/MailComposeForm";
import { Card, CardHeader, LinkButton, Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "メールを作成" };
export const dynamic = "force-dynamic";

/**
 * 通常のメールの作成・送信 (お客様のご質問 2026-12-11「■14」)。
 * ?reply=<届いたメッセージの ID> = そのメールへの返信 / ?to= / ?customer= / ?supplier= = 宛先 / ?subject= / ?returnTo=
 * 送るのは src/lib/actions/mail.ts の sendOrdinaryMail。?case=<案件> = 案件のメール。この画面の下に最近送ったメール
 */
export default async function MailNewPage({ searchParams }: { searchParams: Promise<{ case?: string; reply?: string; to?: string; customer?: string; supplier?: string; subject?: string; returnTo?: string }> }) {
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

  const anchor = sp.case ? caseCommAnchor(db, sp.case) : null;
  if (anchor && !sp.reply && !to) {
    // 案件の先方の担当者 → お客様のメール (見られないお客様のアドレスは入れない)
    const c = anchor.rec.customerId ? db.customers.find((x) => x.id === anchor.rec.customerId) : undefined;
    if (c && customerAccess(db, user, c) !== "none") {
      const person = casePersonOf(db, anchor.rec.id);
      to = [person.person?.email, c.email, ...personsOf(c).map((p) => p.email)].find((x) => isEmail(x)) ?? "";
    }
  }
  const sent = sentMails(db, user, { mine: !canSeeAllStores(user) }).slice(0, 10);

  const userName = (id?: string) => db.users.find((u) => u.id === id)?.name ?? "";

  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader title="メールを作成" description="お客様・仕入先・取引先などへ、会社のメールアドレスから通常のメールを送ります (見積書・請求書・発注書は、それぞれの画面の「送信」から)。届いたメールへの返信は「届いたメッセージ」の「返信する」から" />
      <MailTabs user={user} active="new" />
      {!cfg && <Note tone="warn">メールの送信設定がないため、いまは送れません (設定 → 外部連携・AI)。</Note>}
      <Card>
        <CardHeader title={replyId ? `${replyFrom} さんへの返信` : "新しいメール"} icon={<Mail />} description={anchor ? `案件 ${anchor.rec.number} のメールとして送ります (案件の画面の「送ったメール」とやりとりに残ります)` : undefined} />
        <MailComposeForm from={cfg?.from ?? "(未設定)"} to={to} subject={subject} body={body} replyId={replyId} returnTo={returnTo} caseId={anchor?.caseId} />
      </Card>
      <Note>
        送ったメールはメールソフト・Web メールの「送信済み」には入りません。「送ったメールの一覧」と、案件・お客様・仕入先の画面でご確認ください。相手からの返信は「届いたメッセージ」に表示します。
      </Note>
      <Card padded={false}>
        <div className="px-5 pt-5">
          <CardHeader title="最近送ったメール" action={<LinkButton href="/mail/sent" size="sm" variant="secondary">送ったメールの一覧</LinkButton>} />
        </div>
        <div className="px-5 pb-5"><SentMailList rows={sent} userName={userName} returnTo="/mail/new" /></div>
      </Card>
    </div>
  );
}
