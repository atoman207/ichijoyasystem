import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canIssueInvoices, canSeeAllStores } from "@/lib/auth/permissions";
import { todayBilling } from "@/lib/billing-today";
import { billingMail } from "@/lib/billing-mail";
import { isBatchInvoice, termsText } from "@/lib/billing";
import { billingEmailOf } from "@/lib/invoice-send";
import { canIssueFor } from "@/lib/invoice-rules";
import { PREPAY_STATE } from "@/lib/prepay";
import { issueClosings, issueUninvoiced, saveBillingMail } from "@/lib/actions/billing-today";
import { logInvoiceContact } from "@/lib/actions/invoices";
import { mailConfig } from "@/lib/notify/config";
import { BILLING_SEND_LABEL } from "@/lib/constants";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import type { StoreId } from "@/lib/db/types";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { SendBulk, type SendRow } from "@/components/invoices/SendBulk";
import { LaterDeliveryConfirm } from "@/components/features/LaterDeliveryConfirm";
import { laterDeliveries } from "@/lib/later-delivery";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, Note, PageHeader, Select, Stat, StoreTag, Table, Td, Textarea, Th, Tr } from "@/components/ui";

/** PDF を作ってまとめて送るため */
export const maxDuration = 60;

/** 今日の請求・送付 (経理の第 1 段階): 締め日を過ぎた取引先・請求書のない案件・未送付・督促を 1 つの画面で (src/lib/billing-today.ts) */
export default async function TodayBillingPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const today = toDateKey(new Date());
  const all = canSeeAllStores(user);
  const store = all && db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const t = todayBilling(db, today, (id) => canAccessStore(user, id) && (!store || id === store));
  const can = canIssueInvoices(user);
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  const returnTo = `/invoices/today${store ? `?store=${store}` : ""}`;
  const mail = billingMail(db.settings);
  const rows: SendRow[] = t.unsent.map(({ invoice: i, customer: c, by }) => ({
    id: i.id,
    number: i.number,
    customer: c?.name ?? "(顧客不明)",
    customerId: i.customerId,
    store: storeMap.get(i.storeId)?.shortName ?? i.storeId,
    issueDate: i.issueDate,
    total: i.total,
    remaining: i.total - i.paidAmount,
    by: BILLING_SEND_LABEL[by.by],
    byKey: by.by,
    email: billingEmailOf(c),
    sendTo: by.to,
    memo: by.memo,
    batch: isBatchInvoice(i),
  }));
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="今日の請求・送付" description="請求書の発行・送付・督促の漏れを防ぐ一覧です。上から順に片付けると、今日の請求の仕事が終わります" back={{ href: "/invoices", label: "請求・入金" }} actions={<LinkButton href="/invoices/batch" variant="secondary">締め日のまとめ請求</LinkButton>} />
      {all && (
        <AutoApplyForm action="/invoices/today" key={store ?? ""} className="mb-4 flex flex-wrap items-end gap-2" label="今日の請求・送付の店舗" testId="today-billing-filter">
          <Field label="店舗">
            <Select name="store" defaultValue={store ?? ""}>
              <option value="">全店舗</option>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <button type="submit" className="sr-only">表示</button>
        </AutoApplyForm>
      )}
      <div className="mb-6 grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="① 締め日を過ぎた取引先" value={`${t.counts.closings} 件`} sub={yen(t.closings.reduce((a, g) => a + g.total, 0))} tone={t.counts.closings ? "warn" : undefined} href="#closings" />
        <Stat label="② 請求書のない完了案件" value={`${t.counts.uninvoiced} 件`} sub={yen(t.uninvoiced.reduce((a, r) => a + r.order.total, 0))} tone={t.counts.uninvoiced ? "warn" : undefined} href="#uninvoiced" />
        <Stat label="③ 未送付の請求書" value={`${t.counts.unsent} 件`} sub={yen(t.unsent.reduce((a, r) => a + r.invoice.total, 0))} tone={t.counts.unsent ? "warn" : undefined} href="#unsent" />
        <Stat label="④ 支払期限を過ぎた未入金" value={`${t.counts.overdue} 件`} sub={yen(t.overdue.reduce((a, r) => a + r.remaining, 0))} tone={t.counts.overdue ? "critical" : undefined} href="#overdue" />
      </div>
      {/* 前払いの案件 (お客様のご要望 2026-12-14「■10」): 納品・施工の前に請求書を発行して送り、入金を確認する */}
      {t.prepay.length > 0 && (
        <Card id="prepay" className="mb-6">
          <CardHeader title={`前払いの案件 (${t.prepay.length} 件)`} description="納品・施工の前に請求書を発行して送り、入金を確認してから進める案件です (前払いのお取引先・支払い方法が「前払い」の案件)" action={t.counts.prepay ? <Badge tone="warn">対応が必要 {t.counts.prepay} 件</Badge> : undefined} />
          <ul className="divide-y divide-line rounded-lg border border-line text-sm">
            {t.prepay.slice(0, 100).map((r) => {
              const c = db.customers.find((x) => x.id === r.order.customerId);
              const st = r.overdue ? { label: "入金待ち (期限超過)", tone: "critical" as const } : PREPAY_STATE[r.state];
              const href = r.state === "send" ? `/docs/send?doc=i:${r.invoice!.id}&back=${encodeURIComponent(`${returnTo}#prepay`)}` : r.state === "pay" ? `/invoices/${r.invoice!.id}#payment` : r.state === "work" ? `/orders/${r.order.id}/sales` : `/orders/${r.order.id}#prepay`;
              return (
                <li key={r.order.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="prepay-row">
                  <Badge tone={st.tone}>{st.label}</Badge>
                  <Link href={`/orders/${r.order.id}`} className="font-mono text-xs text-accent hover:underline">{r.order.number}</Link>
                  <span className="min-w-0 flex-1 truncate">{c?.name ?? "(顧客不明)"} <span className="text-xs text-ink-3">{r.order.title}</span></span>
                  <StoreTag store={storeMap.get(r.order.storeId)} short />
                  <span className="text-xs text-ink-2">{r.invoice ? `${r.invoice.number} · 支払期限 ${fmtDate(r.invoice.dueDate)}` : "請求書なし"}{r.workDate ? ` · 予定 ${fmtDate(r.workDate)}` : ""}</span>
                  <span className="font-medium tnum">{yen(r.order.total)}</span>
                  <LinkButton href={href} size="sm" variant={r.state === "issue" || r.state === "send" ? "primary" : "secondary"}>{r.state === "issue" ? "請求書を発行" : r.state === "send" ? "送る" : r.state === "pay" ? "入金を登録" : "売上確定"}</LinkButton>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {t.excluded.settled + t.excluded.advance > 0 && (
        <div className="mb-4"><Note>自動で外した請求書: 支払い済み (現金・カード・PayPay など) {t.excluded.settled} 件 / 施工完了の前にお渡しする請求書・前受 {t.excluded.advance} 件</Note></div>
      )}

      <Card id="closings" className="mb-6">
        <CardHeader title={`① 締め日を過ぎた取引先 (${t.counts.closings} 件)`} description="「まとめ請求」のお客様で、締め日までに施工が完了し、まだ請求書のない案件です。発行日は締め日、支払期限は「請求の締め」の条件で発行します。案件を選んで発行するときは「締め日のまとめ請求」の画面から" />
        {t.closings.length === 0 ? <p className="text-sm text-ink-3">締め日を過ぎた請求はありません</p> : (
          <form action={issueClosings}>
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <ul className="divide-y divide-line rounded-lg border border-line text-sm">
              {t.closings.map((g) => (
                <li key={g.key} className="px-3 py-2" data-testid="closing-row">
                  <div className="flex flex-wrap items-center gap-2">
                    {can && <input type="checkbox" name="keys" value={g.key} defaultChecked className="h-4 w-4" aria-label={`${g.customer.name} を発行する`} />}
                    <Link href={`/customers/${g.customer.id}`} className="font-medium hover:text-accent">{g.customer.name}</Link>
                    <StoreTag store={storeMap.get(g.storeId)} short />
                    <Badge tone="info" dot={false}>{termsText(g.terms)}</Badge>
                    {g.terms.sendBy && <Badge tone={g.terms.sendBy === "form" ? "warn" : "neutral"} dot={false}>{BILLING_SEND_LABEL[g.terms.sendBy]}</Badge>}
                    <span className="text-xs text-ink-2">締め {fmtDate(g.closingDate)} · 支払期限 {fmtDate(g.dueDate)} · {g.orders.length} 件</span>
                    <span className="ml-auto font-semibold tnum">{yen(g.total)}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 pl-6 text-[11px] text-ink-3">
                    {g.orders.map(({ order: o }) => <Link key={o.id} href={`/orders/${o.id}`} className="hover:text-accent">{o.number} {o.title} ({fmtDate(o.salesDate)}) {yen(o.total)}</Link>)}
                  </div>
                  {(g.terms.note || g.terms.sendMemo) && <div className="mt-0.5 pl-6 text-[11px] text-warn-ink">{[g.terms.sendMemo, g.terms.note].filter(Boolean).join(" / ")}</div>}
                </li>
              ))}
            </ul>
            {can && <Button type="submit" className="mt-3">選んだ取引先のまとめ請求書を発行</Button>}
          </form>
        )}
      </Card>

      <Card id="uninvoiced" className="mb-6">
        <CardHeader title={`② 施工完了したのに請求書がない案件 (${t.counts.uninvoiced} 件)`} description="案件ごとに請求するお客様の案件です。作業の担当・ポスティングが未確定の案件は、売上確定・請求書発行の画面で確定してから発行します" />
        {t.uninvoiced.length === 0 ? <p className="text-sm text-ink-3">請求書のない完了案件はありません</p> : (
          <form action={issueUninvoiced}>
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <ul className="divide-y divide-line rounded-lg border border-line text-sm">
              {t.uninvoiced.slice(0, 100).map(({ order: o, customer: c, days }) => {
                const ok = canIssueFor(db, o);
                return (
                  <li key={o.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="uninvoiced-row">
                    {can && <input type="checkbox" name="orderIds" value={o.id} disabled={!ok.ok} className="h-4 w-4" aria-label={`${o.number} の請求書を発行する`} />}
                    <Link href={`/orders/${o.id}`} className="font-mono text-xs text-accent hover:underline">{o.number}</Link>
                    <span className="min-w-0 flex-1 truncate">{c?.name ?? "(顧客不明)"} <span className="text-xs text-ink-3">{o.title}</span></span>
                    <StoreTag store={storeMap.get(o.storeId)} short />
                    <span className={`text-xs ${days > 30 ? "font-medium text-critical-ink" : "text-ink-2"}`}>完了 {fmtDate(o.salesDate)} ({days} 日)</span>
                    <span className="font-medium tnum">{yen(o.total)}</span>
                    {!ok.ok && <Link href={`/orders/${o.id}/sales`} className="basis-full pl-6 text-[11px] text-warn-ink hover:underline">{ok.reason}</Link>}
                  </li>
                );
              })}
            </ul>
            {can && <LaterDeliveryConfirm items={t.uninvoiced.flatMap(({ order: o }) => laterDeliveries(o, toDateKey(new Date())))} />}
            {can && <Button type="submit" className="mt-3" variant="secondary">選んだ案件の請求書を発行</Button>}
          </form>
        )}
      </Card>

      <Card id="unsent" className="mb-6">
        <CardHeader title={`③ 発行したが未送付の請求書 (${t.counts.unsent} 件)`} description="メールで送ると自動で「送付済み」になります。郵送・専用の請求書・手渡しは、送ったら「送付済みにする」を押してください。請求の方法・送り先はお客様の画面の「請求の締め・請求の方法」で登録します" />
        <SendBulk rows={rows} returnTo={returnTo} mailReady={Boolean(mailConfig())} today={today} />
        {can && (
          <details className="mt-3 rounded-lg border border-line px-3 py-2">
            <summary className="cursor-pointer text-sm text-accent">まとめて送るメールの件名・本文</summary>
            <form action={saveBillingMail} className="mt-2 space-y-2">
              <NoEnterSubmit />
              <input type="hidden" name="returnTo" value={returnTo} />
              <Field label="件名"><Input name="subject" defaultValue={mail.subject} maxLength={150} /></Field>
              <Field label="本文" hint="{お客様} {請求番号} {金額} {期限} {件名} は、請求書ごとの内容に置き換わります"><Textarea name="body" defaultValue={mail.body} rows={8} /></Field>
              <Button type="submit" size="sm" variant="secondary">保存する</Button>
            </form>
          </details>
        )}
      </Card>

      <Card id="overdue">
        <CardHeader title={`④ 支払期限を過ぎた未入金 (${t.counts.overdue} 件)`} description="督促をしたら記録してください。入金の約束があるときは請求書の画面の「入金予定」に登録すると、下に移ります" />
        <Table minWidth="min-w-[820px]">
          <thead><tr><Th>請求番号</Th><Th>お客様</Th><Th>店舗</Th><Th>支払期限</Th><Th align="right">残高</Th><Th>入金予定・督促</Th><Th>督促の記録</Th></tr></thead>
          <tbody>
            {t.overdue.length === 0 && <EmptyRow colSpan={7}>支払期限を過ぎた未入金はありません</EmptyRow>}
            {t.overdue.map((r) => (
              <Tr key={r.invoice.id}>
                <Td className="font-mono text-xs"><Link href={`/invoices/${r.invoice.id}`} className="text-accent hover:underline">{r.invoice.number}</Link></Td>
                <Td><Link href={`/customers/${r.invoice.customerId}`} className="hover:text-accent">{r.customer?.name ?? "(顧客不明)"}</Link>{r.customer?.phone && <div className="text-[11px]"><a href={`tel:${r.customer.phone}`} className="text-accent">{r.customer.phone}</a></div>}</Td>
                <Td><StoreTag store={storeMap.get(r.invoice.storeId)} short /></Td>
                <Td className="text-xs tnum text-critical-ink">{fmtDate(r.invoice.dueDate)} ({r.days} 日超過)</Td>
                <Td align="right" className="font-medium">{yen(r.remaining)}</Td>
                <Td className="text-xs">{r.promised ? <span className="text-ink">入金予定 {fmtDate(r.promised)}</span> : <span className="text-ink-3">予定なし</span>}{r.lastReminder && <div className="text-ink-3">督促 {fmtDate(r.lastReminder.slice(0, 10))}</div>}</Td>
                <Td>
                  <form action={logInvoiceContact.bind(null, r.invoice.id)} className="flex items-center gap-1">
                    <NoEnterSubmit />
                    <input type="hidden" name="kind" value="reminder" />
                    <input type="hidden" name="returnTo" value={`${returnTo}#overdue`} />
                    <select name="channel" defaultValue="phone" className="field h-7 w-auto py-0.5 text-xs" aria-label="督促の手段"><option value="phone">電話</option><option value="email">メール</option><option value="mail">郵送</option><option value="line">LINE</option></select>
                    <button type="submit" className="rounded border border-line px-2 py-0.5 text-xs hover:bg-subtle">督促した</button>
                  </form>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
