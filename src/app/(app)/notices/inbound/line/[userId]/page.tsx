import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores, canSeeInboundMessage } from "@/lib/auth/permissions";
import { inboundForUser } from "@/lib/inbound/feed";
import { isPendingReception, receptionHref } from "@/lib/reception";
import { lineConversationHref, lineReceptionDocId, lineUserKey } from "@/lib/line-reception";
import { Badge, Card, CardHeader, Flash, LinkButton, Note, PageHeader } from "@/components/ui";
import { fmtDateTime } from "@/lib/format";

export const metadata: Metadata = { title: "LINE のやり取り" };
export const dynamic = "force-dynamic";

/**
 * 同じお客様との LINE のやり取りを一つの会話として確認する (お客様のご要望 2026-12-23「■5」)。
 * メッセージごとに紐づけなくても、この画面で全体を見て、確認待ちなら問合せ登録へ進む
 */
export default async function LineTalkPage({ params, searchParams }: { params: Promise<{ userId: string }>; searchParams: Promise<{ msg?: string; err?: string }> }) {
  const { userId: raw } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const userId = lineUserKey(decodeURIComponent(raw));
  if (!userId) notFound();
  const href = lineConversationHref(userId);
  const customer = db.customers.find((c) => c.lineId && lineUserKey(c.lineId) === userId);
  const reception = db.documents.find((d) => d.id === lineReceptionDocId(userId) && d.kind === "reception");
  const pending = reception && isPendingReception(reception) ? reception : undefined;
  const inquiry = db.inquiries.find((i) => i.sourceRef?.startsWith(`line:${userId}`) && (i.status === "new" || i.status === "in_progress")) ?? db.inquiries.find((i) => reception?.linkedId && i.id === reception.linkedId);
  const items = inboundForUser(db, user, { includeBulk: true })
    .filter((i) => i.channel === "line" && (i.lineUserId === userId || i.href === href || i.href?.startsWith(`${href}?`) || (inquiry && (i.href === `/inquiries/${inquiry.id}` || i.ref === `問い合わせ ${inquiry.number}`))))
    .sort((a, b) => a.at.localeCompare(b.at));
  const stores = new Set(items.map((i) => i.storeId));
  if (customer) stores.add(customer.storeId);
  if (inquiry) stores.add(inquiry.storeId);
  if (pending) stores.add(pending.storeId);
  const allowed = canSeeAllStores(user) || [...stores].some((s) => canSeeInboundMessage(user, s)) || items.length > 0;
  if (!allowed && !pending && !inquiry && !customer) redirect("/notices/inbound?err=" + encodeURIComponent("このやり取りを閲覧する権限がありません。"));
  const title = customer ? `${customer.name} 様との LINE` : inquiry ? `${inquiry.contactName || "LINE のお客様"} とのやり取り` : "LINE のお客様とのやり取り";

  return (
    <div className="max-w-3xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title={title} description="同じお客様から届いた LINE を、トークのようにまとめて表示します。メッセージごとに紐づけする必要はありません。" back={{ href: "/notices/inbound?channel=line", label: "届いたメッセージ" }} />
      {pending && (
        <div className="mb-4">
          <Note tone="warn">
            このお客様からの LINE は、まだ問い合わせとして登録されていません。担当店舗を選んで登録してください。
            <Link href={receptionHref(pending.id)} className="ml-1 font-medium underline">
              問合せ登録の確認画面へ
            </Link>
          </Note>
        </div>
      )}
      {inquiry && (
        <div className="mb-4">
          <Note tone="accent">
            問い合わせ {inquiry.number} にまとめています。
            <Link href={`/inquiries/${inquiry.id}`} className="ml-1 font-medium underline">
              問い合わせを開く
            </Link>
            {inquiry.storeId === "hq" && " 担当店舗は問い合わせの画面で選べます。"}
          </Note>
        </div>
      )}
      {customer && (
        <p className="mb-3 text-sm">
          <LinkButton href={`/customers/${customer.id}`} size="sm" variant="secondary">
            お客様の画面
          </LinkButton>
        </p>
      )}
      <Card>
        <CardHeader title="やり取り" description={`${items.length} 件`} />
        {items.length === 0 ? (
          <p className="text-sm text-ink-3">表示できるメッセージはありません。</p>
        ) : (
          <ol className="space-y-2" data-testid="line-talk">
            {items.map((i) => (
              <li key={i.id} className="rounded-xl border border-line bg-subtle/40 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
                  <span className="tnum">{fmtDateTime(i.at)}</span>
                  <span>{i.from}</span>
                  {i.ref && <Badge dot={false}>{i.ref}</Badge>}
                </div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{i.text}</p>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
