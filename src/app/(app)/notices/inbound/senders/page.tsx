import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageIntegrations, canManageMailSenders } from "@/lib/auth/permissions";
import { formMailOn, inboundSettings } from "@/lib/inbound/feed";
import { MAIL_SENDER_KINDS, MAIL_SENDER_KIND_LABEL, mailSenders, seenSenders, type MailSender } from "@/lib/inbound/senders";
import { normSender } from "@/lib/bills/senders";
import { addMailSendersPaste, removeMailSender, saveMailSender } from "@/lib/actions/inbound";
import { fmtDateTime } from "@/lib/format";
import Link from "@/components/ui/Link";
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, LinkButton, Note, PageHeader, Select, Textarea } from "@/components/ui";

export const metadata: Metadata = { title: "メールを表示する差出人" };
export const dynamic = "force-dynamic";

const BACK = "/notices/inbound/senders";

/**
 * メールを表示する差出人 (お客様のご質問 2026-12-10「■15 メールの取り込み」。src/lib/inbound/senders.ts)。本部・管理者
 * - 会社のメール (info@) に届いたメールのうち、システムに表示するのは登録した差出人のメールだけ。その仕組みの説明・登録・最近届いた登録のない差出人
 */
export default async function MailSendersPage() {
  const user = await requireUser();
  if (!canManageMailSenders(user)) redirect("/notices/inbound");
  const db = getDb();
  const list = mailSenders(db);
  const seen = seenSenders(db);
  const set = inboundSettings(db);
  const stores = db.stores.filter((s) => s.kind !== "hq");
  const suppliers = db.suppliers.filter((s) => s.active !== false).sort((a, b) => (a.kana ?? a.name).localeCompare(b.kana ?? b.name, "ja"));
  const supplierName = (id?: string) => (id ? db.suppliers.find((s) => s.id === id)?.name : undefined);
  const storeName = (id?: string) => (id ? (db.stores.find((s) => s.id === id)?.name ?? id) : "本部・管理者");
  // 仕入先マスタ・顧客・社員で自動で表示するアドレス
  const supplierMails = db.suppliers
    .filter((s) => s.active !== false)
    .map((s) => ({ s, addrs: [...new Set([normSender(s.email), ...(s.payProfile?.billSenders ?? []).map(normSender)].filter(Boolean) as string[])] }))
    .filter((x) => x.addrs.length);
  const customerMails = db.customers.filter((c) => (c.email ?? "").trim() || (c.contacts ?? []).some((p) => p.person && (p.email ?? "").trim())).length;
  const staffCount = db.users.filter((u) => u.active).length;
  const byKind = MAIL_SENDER_KINDS.map((k) => ({ k, rows: list.filter((x) => x.kind === k).sort((a, b) => a.name.localeCompare(b.name, "ja")) })).filter((g) => g.rows.length);
  const back = <input type="hidden" name="returnTo" value={BACK} />;
  const kindOptions = MAIL_SENDER_KINDS.map((k) => <option key={k} value={k}>{MAIL_SENDER_KIND_LABEL[k]}</option>);
  const storeOptions = (
    <>
      <option value="">本部・管理者</option>
      {stores.map((s) => <option key={s.id} value={s.id}>{s.name} (と本部・管理者)</option>)}
    </>
  );
  const supplierOptions = (
    <>
      <option value="">つなげない</option>
      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </>
  );

  const editForm = (x: MailSender) => (
    <form action={saveMailSender} className="mt-2 grid grid-cols-1 gap-2 rounded-xl border border-line bg-subtle/50 p-3 @3xl:grid-cols-3">
      {back}
      <input type="hidden" name="original" value={x.address} />
      <Field label="名前"><Input name="name" defaultValue={x.name} maxLength={80} /></Field>
      <Field label="メールアドレス・ドメイン"><Input name="address" defaultValue={x.address} required /></Field>
      <Field label="種類"><Select name="kind" defaultValue={x.kind}>{kindOptions}</Select></Field>
      <Field label="知らせる店舗"><Select name="storeId" defaultValue={x.storeId ?? ""}>{storeOptions}</Select></Field>
      <Field label="仕入先マスタの会社" hint="選ぶと、発注のトーク・やりとり履歴にも残します"><Select name="supplierId" defaultValue={x.supplierId ?? ""}>{supplierOptions}</Select></Field>
      <Field label="メモ"><Input name="note" defaultValue={x.note ?? ""} maxLength={200} /></Field>
      <div className="@3xl:col-span-3"><Button type="submit" size="sm">変更を保存</Button></div>
    </form>
  );

  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader
        title="メールを表示する差出人"
        description="会社のメール (info@) に届いたメールのうち、ここに登録した差出人とお客様・仕入先のメールだけをシステムに表示します。迷惑メール・広告など、登録のない差出人のメールはシステムに表示しません (メールソフトにはこれまでどおり届きます)。"
        actions={
          <span className="flex flex-wrap gap-2">
            <LinkButton href="/notices/inbound?channel=email" size="sm" variant="secondary">届いたメール</LinkButton>
            {canManageIntegrations(user) && <LinkButton href="/settings?tab=integrations#inbound" size="sm" variant="secondary">受信の設定</LinkButton>}
          </span>
        }
      />

      <Card id="rules">
        <CardHeader title="メールの振り分けの仕組み" />
        <ol className="list-decimal space-y-1.5 pl-5 text-sm text-ink-2" data-testid="mail-rules">
          <li><span className="font-medium text-ink">登録した差出人のメール</span>: 「届いたメッセージ」に表示し、右上のベルで知らせます。お客様のメールはその店舗に、仕入先・協力業者のメールは発注した社員に、ここに登録した差出人のメールは「知らせる店舗」(空欄は本部・管理者) に知らせます。</li>
          <li><span className="font-medium text-ink">協力業者様の見積書・仕入先の請求書・PayPay のお知らせ</span>: 差出人の登録に関係なく、それぞれの画面 (届いた見積書・請求書の受信箱・PayPay・カードの照合) に取り込みます。</li>
          <li><span className="font-medium text-ink">ホームページのお問い合わせ</span>: {formMailOn(set) ? "問合せ登録の確認待ちに自動で入ります (AI が内容を読み取り、営業・広告は「営業」と表示します)。" : "取り込みはオフです (受信の設定でオンにできます)。"}</li>
          <li><span className="font-medium text-ink">登録のない差出人のメール (迷惑メール・広告・メールマガジン)</span>: システムには残しません。一斉送信でないものは、下の「最近届いた、登録のない差出人」に件数と件名だけを表示しますので、必要な差出人はそこから登録できます。</li>
          <li><span className="font-medium text-ink">一畳屋のアドレスを名乗る偽のメール</span>: メールサーバーの送信元の確認に通らないものは表示しません。</li>
        </ol>
        <p className="mt-2 text-xs text-ink-3">システムはメールボックスを読み取るだけで、メールの削除・移動・既読の変更はしません。システムに表示するのは本文の先頭 (600 文字) です。全文・添付ファイルはメールソフトでご覧ください。</p>
      </Card>

      <Card id="registered">
        <CardHeader title={`登録した差出人 (${list.length})`} description="メールアドレス (info@example.co.jp) か、会社のドメイン (@example.co.jp = その会社のすべてのアドレス) で登録します。" />
        {list.length === 0 ? (
          <EmptyState title="まだ登録はありません" description="下の「差出人を登録」か「一覧を貼り付けて登録」で登録してください。" />
        ) : (
          <div className="space-y-4">
            {byKind.map((g) => (
              <section key={g.k}>
                <h3 className="mb-1 text-xs font-semibold text-ink-2">{MAIL_SENDER_KIND_LABEL[g.k]} ({g.rows.length})</h3>
                <ul className="divide-y divide-line rounded-xl border border-line">
                  {g.rows.map((x) => (
                    <li key={x.address} className="px-3 py-2" data-testid="mail-sender">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-ink">{x.name}</span>
                        <span className="font-mono text-xs break-all text-ink-2">{x.address}</span>
                        {x.supplierId && <Badge tone="warn" dot={false}>仕入先: {supplierName(x.supplierId) ?? "削除済み"}</Badge>}
                        <span className="text-[11px] text-ink-3">知らせる先: {storeName(x.storeId)}</span>
                        {x.note && <span className="text-[11px] text-ink-3">· {x.note}</span>}
                        <span className="ml-auto flex items-center gap-1">
                          <details className="group">
                            <summary className="cursor-pointer list-none rounded-lg px-2 py-1 text-xs text-accent hover:bg-subtle">変更</summary>
                            <div className="mt-1">{editForm(x)}</div>
                          </details>
                          <form action={removeMailSender}>
                            {back}
                            <input type="hidden" name="address" value={x.address} />
                            <Button type="submit" size="sm" variant="secondary" className="text-critical">削除</Button>
                          </form>
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </Card>

      <div className="@container grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Card id="add">
          <CardHeader title="差出人を登録" description="1 件ずつ登録します。仕入先マスタの会社を選ぶと、そのメールは発注のトーク・やりとり履歴にも残ります。" />
          <form action={saveMailSender} className="grid grid-cols-1 gap-2">
            {back}
            <Field label="名前" hint="例: 熊本市 工事契約課・○○建設 前田様"><Input name="name" maxLength={80} /></Field>
            <Field label="メールアドレス・ドメイン" required><Input name="address" placeholder="info@example.co.jp または @example.co.jp" required /></Field>
            <Field label="種類"><Select name="kind" defaultValue="business">{kindOptions}</Select></Field>
            <Field label="知らせる店舗"><Select name="storeId" defaultValue="">{storeOptions}</Select></Field>
            <Field label="仕入先マスタの会社"><Select name="supplierId" defaultValue="">{supplierOptions}</Select></Field>
            <Field label="メモ"><Input name="note" maxLength={200} /></Field>
            <div><Button type="submit">登録する</Button></div>
          </form>
        </Card>
        <Card id="paste">
          <CardHeader title="一覧を貼り付けて登録" description="1 行に 1 件。「会社名 担当者 <アドレス>」「会社名　アドレス」のどちらの書き方でも読み取ります。登録済みのアドレスはそのままです。" />
          <form action={addMailSendersPaste} className="grid grid-cols-1 gap-2">
            {back}
            <Textarea name="text" rows={8} placeholder={"○○建設　前田　maeda@example.co.jp\n△△市 商工振興課 <syoukou@city.example.lg.jp>"} />
            <Field label="種類 (まとめて)"><Select name="kind" defaultValue="business">{kindOptions}</Select></Field>
            <div><Button type="submit" variant="secondary">まとめて登録する</Button></div>
          </form>
        </Card>
      </div>

      <Card id="auto">
        <CardHeader title="登録しなくても表示する差出人" description="次のアドレスは、ここに登録しなくても表示します (それぞれの画面で登録したメールアドレス)。" />
        <ul className="space-y-1 text-sm text-ink-2">
          <li>お客様: 顧客の画面のメールアドレス・先方の担当者のメール ({customerMails} 件のお客様)。お客様のメールはやりとり履歴にも残します。</li>
          <li>社員: アカウントのメールアドレス ({staffCount} 名)</li>
          <li>
            仕入先・協力業者: 仕入先の画面の「メール」と「請求書の受け取り方」の送ってくるアドレス ({supplierMails.length} 社)
            {supplierMails.length > 0 && (
              <span className="mt-1 block text-xs text-ink-3">
                {supplierMails.map((x) => (
                  <span key={x.s.id} className="mr-3 inline-block">
                    <Link href={`/suppliers/${x.s.id}`} className="text-accent hover:underline">{x.s.name}</Link> <span className="font-mono">{x.addrs.join(", ")}</span>
                  </span>
                ))}
              </span>
            )}
          </li>
        </ul>
      </Card>

      <Card id="seen">
        <CardHeader title={`最近届いた、登録のない差出人 (${seen.length})`} description="この 30 日に届いた、登録のない差出人のメール (一斉送信・偽のメールを除く) です。システムには表示していません。必要な差出人だけ「登録」してください (これから届くメールから表示します)。" />
        {seen.length === 0 ? (
          <p className="text-sm text-ink-3">まだありません。</p>
        ) : (
          <>
            <Note>迷惑メールが多く含まれます。件名や差出人に心当たりのないものは登録しないでください。</Note>
            <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
              {seen.map((x) => (
                <li key={x.address} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="seen-sender">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {x.name && <span className="text-sm font-medium text-ink">{x.name}</span>}
                      <span className="font-mono text-xs break-all text-ink-2">{x.address}</span>
                      <span className="text-[11px] text-ink-3">{x.count} 通 · 最後 {fmtDateTime(x.lastAt)}</span>
                    </div>
                    {x.subject && <div className="mt-0.5 truncate text-xs text-ink-2">件名: {x.subject}</div>}
                  </div>
                  <form action={saveMailSender} className="flex flex-wrap items-center gap-1">
                    {back}
                    <input type="hidden" name="address" value={x.address} />
                    <Input name="name" defaultValue={x.name ?? ""} placeholder="名前" className="h-8 w-40 py-0 text-xs" aria-label={`${x.address} の名前`} />
                    <Select name="kind" defaultValue="business" className="h-8 w-36 py-0 text-xs" aria-label={`${x.address} の種類`}>{kindOptions}</Select>
                    <Button type="submit" size="sm" variant="secondary">登録</Button>
                  </form>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </div>
  );
}
