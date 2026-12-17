import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageFinance, canRecordCardSlip } from "@/lib/auth/permissions";
import { aiEnabled } from "@/lib/ai/provider";
import { cancelCardSlipHold, discardCardSlip, recordCardSlipAction } from "@/lib/actions/cashless";
import { readSlipDraft } from "@/lib/cashless/slip-store";
import { cashlessSlipHolds } from "@/lib/cashless/model";
import { HOLDABLE_ORDER } from "@/lib/cashless/match";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { slipLessCardPayments } from "@/lib/cashless/slip-link";
import { customerName, userName } from "@/lib/db/queries";
import { isSitePath } from "@/lib/site-path";
import { fmtDate, fmtDateTime, toDateKey, yen } from "@/lib/format";
import type { Invoice, Order } from "@/lib/db/types";
import { Button, Card, CardHeader, Field, Input, LinkButton, Note, PageHeader } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { CardSlipCapture } from "@/components/finance/CardSlipCapture";

/** AI の読み取りのため */
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const OPEN = new Set(["issued", "partially_paid", "overdue"]);

/**
 * カードの加盟店控えの撮影 → AI の読み取り → 確かめて入金 (カード・決済会社からの入金待ち) として記録。控えの写真は証憑として保存する。
 * 請求書の画面・受注の画面・予定表の小さな画面から開く (?invoice= / ?order=)。
 * 請求書のまだない受注 (納品の日にカードでお支払い → あとで売上確定・請求書の発行) は、控えを保存して予約し、請求書を発行したときに入金として記録する
 */
export default async function CardSlipPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const returnTo = sp.returnTo && isSitePath(sp.returnTo) ? sp.returnTo : undefined;
  const draft = sp.slip ? await readSlipDraft(sp.slip) : null;
  let inv: Invoice | undefined = db.invoices.find((i) => i.id === (draft?.invoiceId ?? sp.invoice));
  const orderInvoices = !inv && sp.order ? db.invoices.filter((i) => OPEN.has(i.status) && (i.orderId === sp.order || (i.orderIds ?? []).includes(sp.order!)) && i.total > i.paidAmount) : [];
  if (!inv && orderInvoices.length === 1) inv = orderInvoices[0];
  // 入金済みの請求書でも、控えの写真のないカードの入金があれば控えを付けられる (お客様のご連絡 2026-12-17 夜「■7」)
  if (!inv && sp.order && !orderInvoices.length) {
    const ord = db.orders.find((x) => x.id === sp.order && !x.deleted);
    const withCard = ord ? liveInvoicesOfOrder(db.invoices, ord).filter((i) => i.status !== "void" && i.status !== "draft" && slipLessCardPayments(db, [i.id]).length) : [];
    if (withCard.length === 1) inv = withCard[0];
  }
  // 請求書のまだない受注 (契約の承認のあと・取消でない)
  const orderId = draft?.orderId ?? sp.order;
  const o0 = !inv && orderId ? db.orders.find((x) => x.id === orderId && !x.deleted) : undefined;
  const order: Order | undefined = o0 && !liveInvoicesOfOrder(db.invoices, o0).length && HOLDABLE_ORDER.has(o0.status) ? o0 : undefined;
  if (inv && !canRecordCardSlip(user, inv.storeId)) redirect(`/invoices/${inv.id}?err=` + encodeURIComponent("この店舗の入金を記録する権限がありません。"));
  if (order && !canRecordCardSlip(user, order.storeId)) redirect(`/orders/${order.id}?err=` + encodeURIComponent("この店舗の入金を記録する権限がありません。"));
  if (draft && draft.by !== user.id && !canManageFinance(user) && !(inv && canRecordCardSlip(user, inv.storeId)) && !(order && canRecordCardSlip(user, order.storeId))) redirect("/finance?err=" + encodeURIComponent("撮影した控えが見つかりません。"));
  const back = returnTo ?? (inv ? `/invoices/${inv.id}#payment` : orderId ? `/orders/${orderId}` : "/finance");
  const remaining = inv ? inv.total - inv.paidAmount : order ? order.total - cashlessSlipHolds(db).filter((h) => h.orderId === order.id && !h.cancelled && !h.paymentId).reduce((a, h) => a + h.amount, 0) : 0;
  const holds = order ? cashlessSlipHolds(db).filter((h) => h.orderId === order.id && !h.cancelled && !h.paymentId) : [];
  const here = `/finance/card-slip?order=${order?.id ?? ""}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`;
  const read = draft?.read;
  // 控えの写真のない、記録済みのカードの入金 (領収書・入金の登録で先に記録したもの)
  const attachable = inv ? slipLessCardPayments(db, [inv.id]) : [];
  const attachDefault = attachable.find((p) => read?.amount !== undefined && p.amount === read.amount)?.id ?? (remaining > 0 ? "new" : attachable[0]?.id ?? "new");
  const today = toDateKey(new Date());

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="カードの加盟店控えから入金を記録" description="お客様にお渡しした控えとは別の、加盟店控え (売上票) を撮影してください。読み取った内容を確かめて、カードの入金 (決済会社からの入金待ち) として記録します。控えの写真は証憑として保存します" back={{ href: back, label: "元の画面に戻る" }} />

      {!inv && !order && (
        <Card>
          {orderInvoices.length > 1 ? (
            <>
              <CardHeader title="どの請求書の入金ですか" />
              <ul className="space-y-2">
                {orderInvoices.map((i) => (
                  <li key={i.id}>
                    <Link href={`/finance/card-slip?invoice=${i.id}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`} className="text-accent hover:underline">
                      {i.number} {customerName(i.customerId)} · 残り {yen(i.total - i.paidAmount)}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <Note tone="warn">
              入金を記録する請求書がありません。先に売上確定・請求書の発行をしてから、請求書の画面の「カードの控えを撮影」から開いてください。
              {sp.order && (
                <>
                  {" "}
                  <Link href={`/orders/${sp.order}/sales`} className="text-accent hover:underline">売上確定・請求書の発行へ</Link>
                </>
              )}
            </Note>
          )}
        </Card>
      )}

      {inv && (
        <Card className="mb-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <div>
              <Link href={`/invoices/${inv.id}`} className="font-mono text-accent hover:underline">{inv.number}</Link> {customerName(inv.customerId)}
            </div>
            <div className="tnum">
              請求 {yen(inv.total)} · 入金済み {yen(inv.paidAmount)} · <span className="font-semibold">残り {yen(remaining)}</span>
            </div>
          </div>
        </Card>
      )}

      {order && (
        <Card className="mb-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <div>
              受注 <Link href={`/orders/${order.id}`} className="font-mono text-accent hover:underline">{order.number}</Link> {customerName(order.customerId)}
            </div>
            <div className="tnum">
              受注の金額 {yen(order.total)}
              {holds.length > 0 && <> · 撮影済みの控え {yen(order.total - remaining)}</>}
            </div>
          </div>
          <p className="mt-2 text-xs text-ink-2" data-testid="card-slip-order-note">
            この受注の請求書はまだありません。控えを撮影して確かめると、控えの写真を証憑として保存し、売上確定・請求書の発行のときにカードの入金 (決済会社からの入金待ち) として記録します。
          </p>
          {holds.length > 0 && (
            <ul className="mt-3 space-y-2 text-xs">
              {holds.map((h) => (
                <li key={h.id} className="rounded-lg border border-line px-3 py-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="tnum">
                      {fmtDate(h.date)} {h.time ?? ""} · <span className="font-medium">{yen(h.amount)}</span>
                      {[h.brand, h.cardLast4 ? `下4桁 ${h.cardLast4}` : "", h.approvalNo ? `承認 ${h.approvalNo}` : ""].filter(Boolean).map((x) => ` · ${x}`).join("")}
                    </span>
                    <span className="text-ink-3">{userName(h.by)} · {fmtDateTime(h.at)} · 請求書の発行を待っています</span>
                  </div>
                  <details className="mt-1">
                    <summary className="cursor-pointer text-ink-3">記録をやめる</summary>
                    <form action={cancelCardSlipHold} className="mt-1 flex flex-wrap items-center gap-1">
                      <NoEnterSubmit />
                      <input type="hidden" name="hold" value={h.id} />
                      <input type="hidden" name="returnTo" value={here} />
                      <input name="reason" required maxLength={200} placeholder="理由 (例: 撮影の誤り)" className="field h-7 w-48 py-0.5 text-[11px]" aria-label="記録をやめる理由" />
                      <Button type="submit" variant="danger" size="sm">記録をやめる</Button>
                    </form>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {order && !draft && (
        <Card>
          <CardHeader title="控えを撮影する" description={aiEnabled() ? "金額・日時・承認番号・カードの下 4 桁を AI で読み取ります。読み取った内容はこのあと確かめて直せます" : "控えの写真を保存して、内容は控えを見ながら入力します"} />
          {remaining > 0 ? <CardSlipCapture orderId={order.id} returnTo={returnTo} ai={aiEnabled()} /> : <Note>この受注の金額の分の控えは、もう撮影してあります。</Note>}
        </Card>
      )}

      {inv && !draft && (
        <Card>
          <CardHeader title="控えを撮影する" description={aiEnabled() ? "金額・日時・承認番号・カードの下 4 桁を AI で読み取ります。読み取った内容はこのあと確かめて直せます" : "控えの写真を保存して、内容は控えを見ながら入力します"} />
          {remaining > 0 || attachable.length > 0 ? (
            <>
              {attachable.length > 0 && (
                <p className="mb-3 text-xs text-ink-2" data-testid="card-slip-attach-note">
                  この請求書には、控えの写真のないカードの入金が {attachable.length} 件あります ({attachable.map((p) => `${fmtDate(p.date)} ${yen(p.amount)}`).join("、")})。撮影した控えは、記録済みの入金に付けることも、新しい入金として記録することもできます。
                </p>
              )}
              <CardSlipCapture invoiceId={inv.id} returnTo={returnTo} ai={aiEnabled()} />
            </>
          ) : (
            <Note>この請求書は入金済みで、カードの入金にはすべて控えが付いています。</Note>
          )}
        </Card>
      )}

      {(inv || order) && draft && (
        <Card>
          <CardHeader title="読み取った内容を確かめる" description="控えの写真と見比べて、違っていれば直してください" />
          <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
            <div>
              <a href={`/api/cashless/slip/${draft.id}`} target="_blank" rel="noreferrer">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/cashless/slip/${draft.id}`} alt="撮影した加盟店控え" className="max-h-[480px] w-full rounded-xl border border-line object-contain" />
              </a>
              {draft.readError && <p className="mt-2 text-xs text-warn-ink">{draft.readError}</p>}
              {read?.note && <p className="mt-2 text-xs text-warn-ink">読み取りの注意: {read.note}</p>}
            </div>
            <form action={recordCardSlipAction} className="space-y-3" data-testid="card-slip-form">
              <NoEnterSubmit />
              <input type="hidden" name="slip" value={draft.id} />
              <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
                <Field label="金額 (円)" required>
                  <Input name="amount" inputMode="numeric" required defaultValue={read?.amount !== undefined ? String(read.amount) : ""} placeholder={`残り ${remaining.toLocaleString("ja-JP")}`} />
                </Field>
                <Field label="決済の日付" required>
                  <Input type="date" name="date" required defaultValue={read?.date ?? today} max={today} />
                </Field>
                <Field label="時刻">
                  <Input name="time" defaultValue={read?.time ?? ""} placeholder="例: 14:05" />
                </Field>
                <Field label="承認番号">
                  <Input name="approvalNo" defaultValue={read?.approvalNo ?? ""} />
                </Field>
                <Field label="カードの種類">
                  <Input name="brand" defaultValue={read?.brand ?? ""} placeholder="例: VISA" />
                </Field>
                <Field label="カード番号の下 4 桁">
                  <Input name="cardLast4" inputMode="numeric" maxLength={4} defaultValue={read?.cardLast4 ?? ""} />
                </Field>
                <Field label="端末番号">
                  <Input name="terminal" defaultValue={read?.terminal ?? ""} />
                </Field>
                <Field label="加盟店名">
                  <Input name="merchant" defaultValue={read?.merchant ?? ""} />
                </Field>
              </div>
              {attachable.length > 0 && (
                <fieldset className="space-y-1 rounded-lg border border-line px-3 py-2 text-sm" data-testid="card-slip-attach">
                  <legend className="px-1 text-xs font-medium text-ink-2">この控えの記録のしかた</legend>
                  {attachable.map((p) => (
                    <label key={p.id} className="flex items-start gap-2">
                      <input type="radio" name="attach" value={p.id} defaultChecked={attachDefault === p.id} className="mt-0.5 h-4 w-4" />
                      <span>
                        記録済みのカードの入金に控えを付ける ({fmtDate(p.date)} · <span className="tnum font-medium">{yen(p.amount)}</span>{p.memo ? ` · ${p.memo}` : ""})
                      </span>
                    </label>
                  ))}
                  {remaining > 0 && (
                    <label className="flex items-start gap-2">
                      <input type="radio" name="attach" value="new" defaultChecked={attachDefault === "new"} className="mt-0.5 h-4 w-4" />
                      <span>新しいカードの入金として記録する (残り {yen(remaining)})</span>
                    </label>
                  )}
                  <p className="text-xs text-ink-3">記録済みの入金に付けるときは、入金は増えません。控えの金額は記録済みの入金と同じ金額にしてください。</p>
                </fieldset>
              )}
              {read?.amount !== undefined && read.amount !== remaining && !read.cancel && !attachable.some((p) => p.amount === read.amount) && <p className="text-xs text-warn-ink">読み取った金額 ({yen(read.amount)}) が{inv ? "請求の残り" : "受注の金額 (撮影済みの控えを除く)"} ({yen(remaining)}) と違います。一部だけカードでお支払いの場合はそのままで構いません。</p>}
              {read?.date && read.date !== today && <p className="text-xs text-ink-3">控えの日付: {fmtDate(read.date)}</p>}
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="cancel" defaultChecked={read?.cancel === true} className="mt-0.5 h-4 w-4" />
                <span>取消・返品の控え (入金は記録せず、控えを保存するだけ)</span>
              </label>
              <label className="flex items-start gap-2 text-sm font-medium">
                <input type="checkbox" name="confirm" required className="mt-0.5 h-4 w-4" />
                <span>控えと見比べて確かめました</span>
              </label>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="submit">{inv ? (attachable.length > 0 ? "記録する" : "入金として記録する") : "控えを保存する (請求書の発行のときに記録)"}</Button>
              </div>
            </form>
          </div>
          <form action={discardCardSlip} className="mt-3 flex justify-end">
            <input type="hidden" name="slip" value={draft.id} />
            <Button type="submit" variant="ghost" size="sm">撮り直す (この写真を消す)</Button>
          </form>
        </Card>
      )}

      <div className="mt-4 flex justify-end">
        <LinkButton href={back} variant="secondary">元の画面に戻る</LinkButton>
      </div>
    </div>
  );
}
