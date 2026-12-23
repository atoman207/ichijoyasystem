import type { Metadata } from "next";
import { MailTabs } from "@/components/features/MailTabs";
import { Mail, MessageCircle, MessagesSquare, Hash } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageIntegrations, canManageMailSenders, canSeeAllStores } from "@/lib/auth/permissions";
import { isEmail } from "@/lib/notify/channels";
import { isMailId } from "@/lib/inbound/mail-access";
import { INBOUND_CHANNELS, INBOUND_CHANNEL_LABEL, INBOUND_PARTIES, INBOUND_PARTY_LABEL, groupInboundTalks, inboundForUser, type InboundChannel, type InboundItem, type InboundParty } from "@/lib/inbound/feed";
import { Badge, Button, Card, EmptyState, Flash, LinkButton, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "届いたメッセージ" };
export const dynamic = "force-dynamic";

const ICON: Record<InboundChannel, typeof Mail> = { line: MessageCircle, email: Mail, slack: Hash, chatwork: MessagesSquare };
const TONE: Record<InboundChannel, string> = { line: "bg-[#06c755]/12 text-[#047a35]", email: "bg-info-soft text-info-ink", slack: "bg-[#4a154b]/10 text-[#4a154b]", chatwork: "bg-critical-soft text-critical-ink" };

const time = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "long", day: "numeric", weekday: "short" });

/**
 * 外部から届いたメッセージ (LINE・メール・Slack・Chatwork) の一覧 (お客様のご要望 2026-11-26。src/lib/inbound/feed.ts)。
 * 見られるのは届いた店舗の社員と本部・管理者 (permissions.ts の canSeeInboundMessage)。この画面を開くとベルの数字が消える (notify-seen.ts の in)。
 * メールは登録した差出人のメールだけ (src/lib/inbound/senders.ts。お客様のご質問 2026-12-10「■15」)。自動送信・メールマガジンは印をつけて並べる (ベルには出さない)
 */
export default async function InboundPage({ searchParams }: { searchParams: Promise<{ channel?: string; party?: string; q?: string; store?: string; bulk?: string; msg?: string; err?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const channel = INBOUND_CHANNELS.includes(sp.channel as InboundChannel) ? (sp.channel as InboundChannel) : undefined;
  const party = INBOUND_PARTIES.includes(sp.party as InboundParty) ? (sp.party as InboundParty) : undefined;
  const q = (sp.q ?? "").trim();
  const all = inboundForUser(db, user, { includeBulk: true });
  const partyOf = (i: InboundItem): InboundParty | undefined => i.party ?? (i.ref === "お客様" || i.href?.startsWith("/customers/") || i.href?.startsWith("/inquiries/") || i.href?.startsWith("/notices/inbound/line/") ? "customer" : i.ref === "協力業者・仕入先" ? "supplier" : undefined);
  let list = all.filter((i) => (!channel || i.channel === channel) && (!party || partyOf(i) === party));
  if (sp.store) list = list.filter((i) => i.storeId === sp.store);
  if (q) list = list.filter((i) => [i.from, i.fromDetail, i.subject, i.text, i.ref].join(" ").includes(q));
  list = list.slice(0, 300);
  const grouped = groupInboundTalks(list);
  const countOf = (c?: InboundChannel) => all.filter((i) => !c || i.channel === c).length;
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const next = { channel, party, q: q || undefined, store: sp.store, ...patch };
    for (const [k, v] of Object.entries(next)) if (v) p.set(k, v);
    const s = p.toString();
    return `/notices/inbound${s ? `?${s}` : ""}`;
  };
  const byDay = new Map<string, typeof grouped>();
  for (const row of grouped) {
    const at = row.kind === "talk" ? row.talk.latest.at : row.item.at;
    byDay.set(day(at), [...(byDay.get(day(at)) ?? []), row]);
  }
  /** メールへの返信 (お客様のご質問 2026-12-11「■14」。/mail/new?reply=)。自動送信・メールマガジンには出さない */
  const canReply = (i: InboundItem) => i.channel === "email" && !i.bulk && isEmail(i.fromDetail);
  const storeName = (id: string) => (id === "hq" ? "本部・管理者" : (db.stores.find((s) => s.id === id)?.name ?? id));
  const tabs: { id?: InboundChannel; label: string }[] = [{ label: "すべて" }, ...INBOUND_CHANNELS.map((c) => ({ id: c, label: INBOUND_CHANNEL_LABEL[c] }))];

  return (
    <div className="max-w-5xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="届いたメッセージ"
        description="LINE・メール・Slack・Chatwork で届いたメッセージです (30 日分)。お客様・仕入先・協力業者・関係先を分けて表示します。メールは登録した差出人のメールだけです (迷惑メール・広告は表示しません)。お客様・案件・取引先にひも付いたものは「開く」でその画面へ。届いた店舗の社員と本部・管理者に、右上のベルとトーストで知らせます (仕入先様からの発注の返信は、発注した社員だけ。自動送信・メールマガジンはベルに出しません)"
        actions={
          <span className="flex flex-wrap gap-2">
            <LinkButton href="/mail/new?returnTo=/notices/inbound" size="sm">メールを作成</LinkButton>
            <LinkButton href="/mail/sent" size="sm" variant="secondary">送ったメール</LinkButton>
            <LinkButton href="/notices" size="sm" variant="secondary">変更のお知らせ</LinkButton>
            {canManageMailSenders(user) && <LinkButton href="/notices/inbound/check" size="sm" variant="secondary">メールの確認 (登録のない差出人)</LinkButton>}
            {canManageMailSenders(user) && <LinkButton href="/notices/inbound/senders" size="sm" variant="secondary">メールを表示する差出人</LinkButton>}
            {canManageIntegrations(user) && <LinkButton href="/settings?tab=integrations#inbound" size="sm" variant="secondary">受信の設定</LinkButton>}
          </span>
        }
      />
      {channel === "email" && <div className="mb-3"><MailTabs user={user} active="inbox" /></div>}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="inline-flex flex-wrap rounded-xl border border-line bg-subtle/70 p-1" role="tablist">
          {tabs.map((t) => (
            <Link key={t.label} href={qs({ channel: t.id })} role="tab" aria-selected={channel === t.id} className={`rounded-lg px-3 py-1.5 text-sm ${channel === t.id ? "bg-panel font-medium text-ink shadow-xs" : "text-ink-2 hover:text-ink"}`}>
              {t.label} ({countOf(t.id)})
            </Link>
          ))}
        </div>
        <div className="inline-flex flex-wrap rounded-xl border border-line bg-subtle/70 p-1" role="tablist" aria-label="相手">
          {([undefined, ...INBOUND_PARTIES] as (InboundParty | undefined)[]).map((p) => (
            <Link key={p ?? "all"} href={qs({ party: p })} role="tab" aria-selected={party === p} className={`rounded-lg px-3 py-1.5 text-sm ${party === p ? "bg-panel font-medium text-ink shadow-xs" : "text-ink-2 hover:text-ink"}`}>
              {p ? INBOUND_PARTY_LABEL[p] : "すべての相手"}
            </Link>
          ))}
        </div>
        <form action="/notices/inbound" className="flex flex-wrap items-center gap-2">
          {channel && <input type="hidden" name="channel" value={channel} />}
          {party && <input type="hidden" name="party" value={party} />}
          {canSeeAllStores(user) && (
            <select name="store" defaultValue={sp.store ?? ""} className="field w-auto" aria-label="店舗">
              <option value="">全店舗</option>
              {db.stores.map((s) => (
                <option key={s.id} value={s.id}>{s.kind === "hq" ? "本部・管理者 (お店の決まらないもの)" : s.name}</option>
              ))}
            </select>
          )}
          <input name="q" defaultValue={q} placeholder="送り主・件名・内容で絞り込み" className="field w-56" />
          <Button type="submit" size="sm" variant="secondary">絞り込む</Button>
        </form>
      </div>
      {list.length === 0 ? (
        <Card>
          <EmptyState title="届いたメッセージはありません" description="LINE・メール・Slack・Chatwork でメッセージが届くと、ここに並び、右上のベルでも知らせます。" />
        </Card>
      ) : (
        <div className="space-y-4">
          {[...byDay.entries()].map(([d, items]) => (
            <section key={d}>
              <h2 className="mb-1.5 text-xs font-semibold text-ink-2">{d}</h2>
              <ul className="space-y-2">
                {items.map((row) => {
                  if (row.kind === "talk") {
                    const i = row.talk.latest;
                    const href = `/notices/inbound/line/${encodeURIComponent(row.talk.key)}`;
                    const Icon = ICON.line;
                    return (
                      <li key={`talk-${row.talk.key}`} className="rounded-xl border border-line bg-panel p-3" data-testid="inbound-item" data-channel="line" data-talk={row.talk.key}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${TONE.line}`}>
                            <Icon className="h-3.5 w-3.5" aria-hidden />
                            {INBOUND_CHANNEL_LABEL.line}
                          </span>
                          {partyOf(i) && <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-semibold text-accent-ink" data-testid="inbound-party">{INBOUND_PARTY_LABEL[partyOf(i)!]}</span>}
                          <span className="min-w-0 text-sm font-semibold text-ink">{i.from}</span>
                          <Badge dot={false}>{row.talk.items.length} 件のやり取り</Badge>
                          {i.ref && <Badge dot={false}>{i.ref}</Badge>}
                          <span className="ml-auto text-[11px] text-ink-3 tnum">
                            {time(i.at)}
                            {canSeeAllStores(user) && <> · {storeName(i.storeId)}</>}
                          </span>
                        </div>
                        <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{i.text}</p>
                        <div className="mt-1.5 flex justify-end">
                          <Link href={href} className="text-xs font-medium text-accent hover:underline">やり取りを開く →</Link>
                        </div>
                      </li>
                    );
                  }
                  const i = row.item;
                  const Icon = ICON[i.channel];
                  return (
                    <li key={i.id} className="rounded-xl border border-line bg-panel p-3" data-testid="inbound-item" data-channel={i.channel}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${TONE[i.channel]}`}>
                          <Icon className="h-3.5 w-3.5" aria-hidden />
                          {INBOUND_CHANNEL_LABEL[i.channel]}
                        </span>
                        {partyOf(i) && <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${partyOf(i) === "supplier" ? "bg-warn-soft text-warn-ink" : partyOf(i) === "other" ? "bg-neutral-soft text-ink-2" : "bg-accent-soft text-accent-ink"}`} data-testid="inbound-party">{INBOUND_PARTY_LABEL[partyOf(i)!]}</span>}
                        <span className="min-w-0 text-sm font-semibold text-ink">{i.from}</span>
                        {i.fromDetail && <span className="min-w-0 truncate text-[11px] text-ink-3">{i.fromDetail}</span>}
                        {i.ref && <Badge dot={false}>{i.ref}</Badge>}
                        {i.bulk && <Badge tone="neutral" dot={false}>{i.ref?.includes("営業") ? "ベルなし" : "自動送信・メールマガジン (ベルなし)"}</Badge>}
                        {i.unverified && (
                          <span title="転送されたメールや、送信元の設定のない会社のメールです。なりすましの可能性もあるため、振込先の変更・リンクなどにご注意ください">
                            <Badge tone="warn" dot={false}>送信元を確認できません</Badge>
                          </span>
                        )}
                        {i.junk && (
                          <span title="メールサーバーの迷惑メールフィルタで「迷惑メール」フォルダに振り分けられたメールです。登録した差出人なので表示しています。メールソフト・Web メールの迷惑メールフォルダでご確認ください">
                            <Badge tone="warn" dot={false}>迷惑メールフォルダに届きました</Badge>
                          </span>
                        )}
                        <span className="ml-auto text-[11px] text-ink-3 tnum">
                          {time(i.at)}
                          {canSeeAllStores(user) && <> · {storeName(i.storeId)}</>}
                        </span>
                      </div>
                      {i.subject && <div className="mt-1 text-sm font-medium text-ink">{i.subject}</div>}
                      <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{i.text}</p>
                      {(i.href || canReply(i) || isMailId(i.id)) && (
                        <div className="mt-1.5 flex justify-end gap-4">
                          {isMailId(i.id) && i.fromDetail?.includes("@") && (
                            <Link href={`/notices/inbound/mail/${i.id}`} className="text-xs font-medium text-accent hover:underline" data-testid="inbound-full">
                              全文・添付を見る
                            </Link>
                          )}
                          {isMailId(i.id) && i.fromDetail?.includes("@") && (
                            <Link href={`/notices/inbound/mail/${i.id}#case`} className="text-xs font-medium text-accent hover:underline" data-testid="inbound-to-case">
                              案件へ登録
                            </Link>
                          )}
                          {canReply(i) && (
                            <Link href={`/mail/new?reply=${encodeURIComponent(i.id)}&returnTo=${encodeURIComponent("/notices/inbound")}`} className="text-xs font-medium text-accent hover:underline" data-testid="inbound-reply">
                              返信する
                            </Link>
                          )}
                          {i.href && (
                            <Link href={i.href} className="text-xs font-medium text-accent hover:underline">
                              {i.channel === "line" && i.party !== "supplier" ? "やり取りを開く →" : "開く →"}
                            </Link>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
