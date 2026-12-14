import type { Metadata } from "next";
import { MailTabs } from "@/components/features/MailTabs";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageMailSenders } from "@/lib/auth/permissions";
import { inboundMailState } from "@/lib/inbound/feed";
import { MAIL_SENDER_KINDS, MAIL_SENDER_KIND_LABEL, blockedSenders, seenSenders, triageOfSeen, type SeenSender } from "@/lib/inbound/senders";
import type { MailTriage } from "@/lib/inbound/triage";
import { blockMailSender, clearSeenSenders, receptionFromMail, saveMailSender, unblockMailSender } from "@/lib/actions/inbound";
import { fmtDateTime } from "@/lib/format";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader, EmptyState, Input, PageHeader, Select } from "@/components/ui";

export const metadata: Metadata = { title: "メールの確認" };
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BACK = "/notices/inbound/check";
const viewHref = (id: string) => `/notices/inbound/mail/${id}`;

/**
 * メールの確認 = 登録のない差出人のメールの振り分け (お客様のご要望 2026-12-14「■2」。見分け方は src/lib/inbound/triage.ts)。本部・管理者
 * 業務のメールの可能性があるものを上に、広告・迷惑メールの疑いは下に閉じて並べる。1 人の差出人について 1 回決めれば、次からは自動
 */
export default async function MailCheckPage() {
  const user = await requireUser();
  if (!canManageMailSenders(user)) redirect("/notices/inbound");
  const db = getDb();
  const rows = seenSenders(db).map((x) => ({ x, ...triageOfSeen(db, x) }));
  const of = (t: MailTriage) => rows.filter((r) => r.triage === t);
  const check = of("check");
  const other = of("other");
  const suspect = of("suspect");
  const blocked = [...blockedSenders(db)].reverse();
  const last = inboundMailState(db).lastOkAt;
  const back = <input type="hidden" name="returnTo" value={BACK} />;
  const stores = db.stores.filter((s) => s.kind !== "hq");
  const waiting = new Set(db.documents.filter((d) => d.kind === "reception").map((d) => d.id));

  const mailsOf = (x: SeenSender) => (
    <ul className="mt-1 space-y-0.5">
      {(x.mails?.length ? x.mails : [{ id: "", at: x.lastAt, subject: x.subject, files: 0 }]).map((m, i) => (
        <li key={m.id || i} className="flex flex-wrap items-baseline gap-x-2 text-sm">
          {m.id ? <Link href={viewHref(m.id)} className="min-w-0 text-accent hover:underline [overflow-wrap:anywhere]" data-testid="mail-open">{m.subject || "(件名なし)"}</Link> : <span className="text-ink">{m.subject || "(件名なし)"}</span>}
          <span className="text-[11px] text-ink-3 tnum">{fmtDateTime(m.at)}{m.files ? ` · 添付 ${m.files}` : ""}</span>
        </li>
      ))}
    </ul>
  );
  const registerForm = (x: SeenSender) => (
    <form action={saveMailSender} className="flex flex-wrap items-center gap-1.5">
      {back}
      <input type="hidden" name="address" value={x.address} />
      <Input name="name" defaultValue={x.name ?? ""} placeholder="名前" className="h-9 w-44 py-0 text-sm" aria-label={`${x.address} の名前`} maxLength={80} />
      <Select name="kind" defaultValue="business" className="h-9 w-40 py-0 text-sm" aria-label={`${x.address} の種類`}>{MAIL_SENDER_KINDS.map((k) => <option key={k} value={k}>{MAIL_SENDER_KIND_LABEL[k]}</option>)}</Select>
      <Select name="storeId" defaultValue="" className="h-9 w-40 py-0 text-sm" aria-label={`${x.address} を知らせる店舗`}>
        <option value="">本部・管理者に知らせる</option>
        {stores.map((s) => <option key={s.id} value={s.id}>{s.name}に知らせる</option>)}
      </Select>
      <Button type="submit" size="sm">今後も表示する</Button>
    </form>
  );
  const compact = (r: (typeof rows)[number]) => (
    <li key={r.x.address} className="flex flex-wrap items-start gap-2 px-3 py-2" data-testid="mail-check-row" data-triage={r.triage}>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink-2 [overflow-wrap:anywhere]">{r.x.name && <span className="font-medium text-ink">{r.x.name} </span>}<span className="font-mono">{r.x.address}</span> · {r.x.count} 通</div>
        {mailsOf({ ...r.x, mails: r.x.mails?.slice(0, 1) })}
        {r.reasons.length > 0 && <div className="text-[11px] text-ink-3">{r.reasons.join("・")}</div>}
      </div>
      {r.triage !== "suspect" && (
        <details>
          <summary className="cursor-pointer list-none rounded-lg px-2 py-1 text-xs text-accent hover:bg-subtle">表示する</summary>
          <div className="mt-1">{registerForm(r.x)}</div>
        </details>
      )}
      <form action={blockMailSender}>{back}<input type="hidden" name="address" value={r.x.address} /><Button type="submit" size="sm" variant="secondary">今後表示しない</Button></form>
    </li>
  );
  const clearForm = (group: MailTriage, label: string) => (
    <form action={clearSeenSenders} className="mt-2">{back}<input type="hidden" name="group" value={group} /><Button type="submit" size="sm" variant="secondary">{label}</Button></form>
  );

  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader
        title="メールの確認"
        description="会社のメールに届いた、登録のない差出人のメールです。業務のメールの可能性があるものを上に並べています。差出人ごとに 1 回だけ選ぶと、次のメールからは自動で振り分けます。"
      />
      <MailTabs user={user} active="check" />
      <Card id="check">
        <CardHeader title={`業務のメールの可能性 (${check.length})`} description="件名を押すと、メールの全文と添付ファイルを見られます。" />
        {check.length === 0 ? (
          <EmptyState title="確認が必要なメールはありません" />
        ) : (
          <ul className="space-y-3">
            {check.map((r) => {
              const latest = r.x.mails?.[0];
              const doc = latest ? `doc_${latest.id}`.slice(0, 80) : "";
              return (
                <li key={r.x.address} className="rounded-xl border border-line p-3" data-testid="mail-check-row" data-triage="check">
                  <div className="flex flex-wrap items-center gap-2">
                    {r.x.name && <span className="text-sm font-semibold text-ink">{r.x.name}</span>}
                    <span className="font-mono text-xs break-all text-ink-2">{r.x.address}</span>
                    <span className="text-[11px] text-ink-3">{r.x.count} 通</span>
                  </div>
                  {mailsOf(r.x)}
                  {r.reasons.length > 0 && <div className="mt-1 flex flex-wrap gap-1">{r.reasons.map((t) => <Badge key={t} tone="info" dot={false}>{t}</Badge>)}</div>}
                  <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
                    {registerForm(r.x)}
                    {latest && !waiting.has(doc) && (
                      <form action={receptionFromMail}>{back}<input type="hidden" name="id" value={latest.id} /><Button type="submit" size="sm" variant="secondary">問い合わせとして登録</Button></form>
                    )}
                    <form action={clearSeenSenders}>{back}<input type="hidden" name="address" value={r.x.address} /><Button type="submit" size="sm" variant="secondary">確認済み (一覧から外す)</Button></form>
                    <form action={blockMailSender}>{back}<input type="hidden" name="address" value={r.x.address} /><Button type="submit" size="sm" variant="secondary" className="text-critical">今後表示しない</Button></form>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card id="other">
        <details>
          <summary className="cursor-pointer text-sm font-semibold text-ink">広告・お知らせなど ({other.length})</summary>
          {other.length > 0 && <><ul className="mt-2 divide-y divide-line rounded-xl border border-line">{other.map(compact)}</ul>{clearForm("other", "この一覧を空にする")}</>}
        </details>
      </Card>
      <Card id="suspect">
        <details>
          <summary className="cursor-pointer text-sm font-semibold text-ink">迷惑メール・なりすましの疑い ({suspect.length})</summary>
          <p className="mt-1 text-xs text-ink-3">社員の名前を名乗るメール・見えない文字の入ったメール・海外のドメインのメールなどです。リンクや添付ファイルは開かないでください。</p>
          {suspect.length > 0 && <><ul className="mt-2 divide-y divide-line rounded-xl border border-line">{suspect.map(compact)}</ul>{clearForm("suspect", "この一覧を空にする")}</>}
        </details>
      </Card>
      <Card id="how">
        <CardHeader title="振り分けのしかた" />
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2">
          <li><span className="font-medium text-ink">今後も表示する</span>: 差出人を登録します。届いていたメールも「届いたメッセージ」に入り、次からは自動で表示してベルでお知らせします。</li>
          <li><span className="font-medium text-ink">問い合わせとして登録</span>: 内容を読み取って問合せ登録の画面を開きます。お客様とご用件を確かめて登録してください。</li>
          <li><span className="font-medium text-ink">確認済み</span>: 一覧から外します。同じ差出人から次のメールが届くと、また並びます。</li>
          <li><span className="font-medium text-ink">今後表示しない</span>: 同じ差出人のメールを、この画面に並べません。メールソフトにはこれまでどおり届きます。</li>
          <li>Outlook などで作ったフォルダに分けたメールも確認します。フォルダの設定はそのままお使いいただけます (送信済み・下書き・ごみ箱は確認しません)。</li>
        </ul>
        {last && <p className="mt-2 text-xs text-ink-3">最後にメールを確認した日時: {fmtDateTime(last)} (2〜5 分ごとに自動で確認します)</p>}
      </Card>
      {blocked.length > 0 && (
        <Card id="blocked">
          <details>
            <summary className="cursor-pointer text-sm font-semibold text-ink">今後表示しない差出人 ({blocked.length})</summary>
            <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
              {blocked.slice(0, 200).map((b) => (
                <li key={b.address} className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{b.name && `${b.name} `}<span className="font-mono">{b.address}</span></span>
                  <form action={unblockMailSender}>{back}<input type="hidden" name="address" value={b.address} /><Button type="submit" size="sm" variant="secondary">取り消す</Button></form>
                </li>
              ))}
            </ul>
          </details>
        </Card>
      )}
    </div>
  );
}
