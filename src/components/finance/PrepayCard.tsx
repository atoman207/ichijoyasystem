import { Check, Wallet } from "lucide-react";
import Link from "@/components/ui/Link";
import type { Database, Order, User } from "@/lib/db/types";
import { canAccessStore, canConfirmSales } from "@/lib/auth/permissions";
import { isPrepayCustomer, isPrepayOrder, prepayDueDate, prepayIssueBlock, prepayView, PREPAY_NOTE, PREPAY_STATE } from "@/lib/prepay";
import { SEND_STATE } from "@/lib/invoice-send";
import { CHANNEL_LABEL } from "@/lib/constants";
import { invoiceTitleOf } from "@/lib/doc-title-sync";
import { issuePrepayInvoice } from "@/lib/actions/prepay";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import { Badge, Button, Card, CardHeader, Field, Input, LinkButton, Note, buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PdfLink } from "@/components/features/PdfLink";
import { DocTitleInput } from "@/components/features/DocTitleInput";
import { LaterDeliveryConfirm } from "@/components/features/LaterDeliveryConfirm";
import { laterDeliveries } from "@/lib/later-delivery";

/**
 * 前払いの流れ (お客様のご要望 2026-12-14「■10」): ① 請求書の発行 → ② 送る → ③ 入金の確認 → ④ 納品・施工・売上確定 を 1 つの枠で。
 * 受注の画面・案件の画面に出す。前払いの案件 (お客様の請求の条件か、案件の支払い方法が「前払い」) は開いたまま、
 * ほかの案件は「納品・施工の前に請求書を発行する (前払い)」を押したときだけ開く。計算は src/lib/prepay.ts
 */
export function PrepayCard({ db, user, order: o, returnTo, id = "prepay", className }: { db: Database; user: User; order: Order; returnTo: string; id?: string; className?: string }) {
  const today = toDateKey(new Date());
  const prepay = isPrepayOrder(db, o);
  const v = prepayView(db, o, today);
  if (v.state === "done" || o.deleted) return null;
  // 前払いでない案件で、もう請求書がある (納品の日にお渡しする請求書など) ときは出さない
  if (!prepay && v.invoice) return null;
  const can = canConfirmSales(user, o.storeId);
  if (!prepay && !can) return null;
  const customer = db.customers.find((c) => c.id === o.customerId);
  const quote = o.quoteId ? db.quotes.find((q) => q.id === o.quoteId) : undefined;
  const block = v.state === "issue" ? prepayIssueBlock(db, o) : undefined;
  const inv = v.invoice;
  const back = `${returnTo.replace(/#.*$/, "")}#${id}`;
  const sendHref = inv ? `/docs/send?doc=i:${inv.id}&back=${encodeURIComponent(back)}` : "";
  const payments = inv ? db.payments.filter((p) => p.invoiceId === inv.id).sort((a, b) => a.date.localeCompare(b.date)) : [];
  const last = payments.at(-1)?.date;
  const sentOk = v.sent === "sent" || v.sent === "handed" || v.sent === "legacy";
  const at = { issue: 0, send: 1, pay: 2, work: 3, done: 4 }[v.state];

  const form = block ? (
    <Note tone="warn">{block}</Note>
  ) : !can ? (
    <Note>この案件の請求書の発行は、担当店舗の社員・本部・管理者が行えます。</Note>
  ) : (
    <form action={issuePrepayInvoice.bind(null, o.id)} className="grid grid-cols-1 gap-3 @xl:grid-cols-2" data-testid="prepay-form">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      <Field label="件名 (請求書に印字)" className="@xl:col-span-2"><DocTitleInput defaultValue={invoiceTitleOf(db, o)} items={quote?.items} /></Field>
      <Field label="請求書の発行日"><Input type="date" name="issueDate" defaultValue={today} required /></Field>
      <Field label="お支払期限" hint={o.scheduledStart ? `納品・施工の予定 ${fmtDate(o.scheduledStart)} に合わせて入れています` : "納品・施工の日より前の日付にしてください"}><Input type="date" name="dueDate" defaultValue={prepayDueDate(o, today)} required /></Field>
      <Field label="備考 (請求書に印字)" className="@xl:col-span-2"><Input name="notes" defaultValue={PREPAY_NOTE} maxLength={200} /></Field>
      <div className="@xl:col-span-2">
        <LaterDeliveryConfirm items={laterDeliveries(o, today)} />
      </div>
      <div className="flex flex-wrap items-center gap-2 @xl:col-span-2">
        <Button type="submit" name="then" value="send">請求書を発行して、送る画面へ進む ({yen(o.total)})</Button>
        <Button type="submit" name="then" value="stay" variant="secondary">発行だけする</Button>
      </div>
      <p className="text-[11px] text-ink-3 @xl:col-span-2">
        作業の担当・ポスティングなどは、納品・施工のあとの「売上確定」で入れます (ここでは聞きません)。売上は売上確定の日に計上し、それまでに受け取った入金は前受金として扱います。
      </p>
    </form>
  );

  if (!prepay) {
    return (
      <Card id={id} className={className}>
        <details data-testid="prepay-optional">
          <summary className="cursor-pointer text-sm font-medium text-accent">納品・施工の前に請求書を発行する (前払い)</summary>
          <p className="mb-3 mt-1 text-xs text-ink-3">発行すると、この案件の支払い方法に「前払い」が付き、送付・入金の進み具合がここに出ます。いつも前払いのお取引先は、顧客の画面の「請求の締め・請求の方法」で「前払いのお取引先」にすると、初めからこの枠が開きます。</p>
          {form}
        </details>
      </Card>
    );
  }

  const steps: { label: string; detail?: string }[] = [
    { label: "請求書の発行", detail: inv ? `${inv.number} · ${fmtDate(inv.issueDate)}` : "まだ" },
    { label: "お客様へ送る", detail: inv ? (sentOk ? (inv.sentAt ? `${fmtDate(toDateKey(new Date(inv.sentAt)))} ${inv.sentVia ? CHANNEL_LABEL[inv.sentVia] : ""}` : SEND_STATE[v.sent!].label) : v.paid > 0 ? "送付の記録なし" : "まだ") : undefined },
    { label: "入金の確認", detail: inv ? (v.remaining <= 0 ? `${last ? fmtDate(last) : ""} ${yen(v.paid)}` : v.paid > 0 ? `残り ${yen(v.remaining)}` : `期限 ${fmtDate(inv.dueDate)}`) : undefined },
    { label: "納品・施工 → 売上確定", detail: o.scheduledStart ? `予定 ${fmtDate(o.scheduledStart)}` : "日程未定" },
  ];
  const st = v.overdue ? { label: "入金待ち (支払期限を過ぎています)", tone: "critical" as const } : PREPAY_STATE[v.state];
  return (
    <Card id={id} className={className}>
      <div data-testid="prepay-card" data-state={v.state}>
        <CardHeader
          title="前払いの流れ"
          icon={<Wallet />}
          description={`${isPrepayCustomer(customer) ? "前払いのお取引先です" : "支払い方法が「前払い」の案件です"}。納品・施工の前に請求書を発行して送り、入金を確認してから進めます`}
          action={<Badge tone={st.tone}>{st.label}</Badge>}
        />
        <ol className="mb-3 grid grid-cols-1 gap-2 @xl:grid-cols-4">
          {steps.map((s, i) => {
            const done = i < at && !(i === 1 && !sentOk);
            const current = i === at;
            return (
              <li key={s.label} className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${current ? "border-accent bg-accent-soft/40" : done ? "border-good/30 bg-good-soft/40" : "border-line"}`} aria-current={current ? "step" : undefined}>
                <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${done ? "bg-good text-white" : current ? "bg-accent text-white" : "bg-subtle text-ink-3"}`}>{done ? <Check className="h-3 w-3" aria-label="済み" /> : i + 1}</span>
                <span className="min-w-0"><span className="block font-medium text-ink">{s.label}</span>{s.detail && <span className="block text-xs text-ink-2 tnum">{s.detail}</span>}</span>
              </li>
            );
          })}
        </ol>
        {v.state === "issue" && form}
        {inv && (
          <div className="flex flex-wrap items-center gap-2">
            {v.state === "send" && can && <LinkButton href={sendHref} size="sm">請求書を送る (FAX・メール・LINE)</LinkButton>}
            {v.state === "send" && <span className="text-xs text-ink-3">郵送・手渡しのときは、<Link href={`/invoices/${inv.id}#send`} className="text-accent hover:underline">請求書の画面の「送付の記録」</Link>で記録すると、次の段階に進みます。</span>}
            {v.state === "pay" && canAccessStore(user, inv.storeId) && <LinkButton href={`/invoices/${inv.id}#payment`} size="sm">入金を登録する (残り {yen(v.remaining)})</LinkButton>}
            {v.state === "pay" && can && <LinkButton href={sendHref} size="sm" variant="secondary">請求書をもう一度送る</LinkButton>}
            {v.state === "work" && can && <LinkButton href={`/orders/${o.id}/sales?returnTo=${encodeURIComponent(returnTo)}`} size="sm">納品・施工が終わったら売上確定</LinkButton>}
            <PdfLink href={`/api/pdf/invoices/${inv.id}`} returnTo={back} className={buttonClass("ghost", "sm")}>請求書 PDF</PdfLink>
            <Link href={`/invoices/${inv.id}`} className="text-xs text-accent hover:underline">請求書の画面を開く</Link>
          </div>
        )}
        {v.state === "pay" && <p className="mt-2 text-xs text-ink-3">銀行の入出金明細の照合で振込をこの請求書に結び付けても、入金済みになります。</p>}
        {v.state === "work" && <p className="mt-2 text-xs text-ink-3">ご入金が済んでいます。納品・施工のあとに売上確定をすると、前受金が売上に充当されます。</p>}
      </div>
    </Card>
  );
}
