import Link from "@/components/ui/Link";
import { canManageCashless } from "@/lib/auth/permissions";
import { holdCashlessTxn, linkCashlessTxn, markCashlessLegacy, recordCashlessBulk, recordCashlessTxn, releaseCashlessHold, runCashlessMatch, unlinkCashlessTxn, unmarkCashlessLegacy } from "@/lib/actions/cashless";
import type { TxnView } from "@/lib/cashless/match";
import { CASHLESS_START, PROVIDER_LABEL, TXN_KIND_LABEL, TXN_SOURCE_LABEL, type CashlessProvider } from "@/lib/cashless/model";
import { customerName, userName } from "@/lib/db/queries";
import type { Store } from "@/lib/db/types";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { Badge, Button, Card, CardHeader, EmptyRow, Pager, StoreTag, Table, Td, Th, Tr, paginate } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import type { CashlessCtx } from "./ctx";

const STATE: Record<TxnView["state"], { label: string; tone: "good" | "warn" | "critical" | "neutral" | "info" }> = {
  linked: { label: "入金の記録とひも付け済み", tone: "good" },
  candidate: { label: "候補あり", tone: "warn" },
  none: { label: "候補なし", tone: "critical" },
  cancelled: { label: "取消済み", tone: "neutral" },
  refund: { label: "返金・取消", tone: "info" },
  ignored: { label: "対応不要", tone: "neutral" },
  held: { label: "受注の入金として予約", tone: "info" },
  legacy: { label: "以前の売上 (12/1 より前)", tone: "neutral" },
};

const LINKED_BY: Record<string, string> = { auto: "自動", manual: "手で選択", record: "この画面で記録", slip: "加盟店控え", auto_record: "その日の予定の案件に自動で記録", hold: "予約 → 請求書の発行のときに記録" };

export function TxnCell({ v, stores }: { v: TxnView; stores: Map<string, Store> }) {
  const t = v.txn;
  return (
    <>
      <div className="tnum">
        {fmtDate(t.date)} {t.time ?? ""}
      </div>
      <div className="text-ink-3">
        {PROVIDER_LABEL[t.provider]} · {t.sources.map((s) => TXN_SOURCE_LABEL[s]).join("・")}
      </div>
      <div className="mt-0.5">{v.storeId ? <StoreTag store={stores.get(v.storeId)} short /> : <span className="text-warn-ink">店舗未設定 ({t.storeName ?? "名前なし"})</span>}</div>
    </>
  );
}

export function TxnAmount({ v }: { v: TxnView }) {
  const t = v.txn;
  return (
    <>
      <div className="font-medium tnum">{yen(t.kind === "sale" ? v.effective : t.amount)}</div>
      {t.kind === "sale" && v.effective !== t.amount && <div className="text-[11px] text-ink-3">決済 {yen(t.amount)} から返金・取消</div>}
      {t.kind !== "sale" && <div className="text-[11px] text-ink-3">{TXN_KIND_LABEL[t.kind]}</div>}
      <div className="text-[11px] text-ink-3">{[t.brand, t.cardLast4 ? `下4桁 ${t.cardLast4}` : "", t.approvalNo ? `承認 ${t.approvalNo}` : "", t.payDetail, t.txnNo ? `取引番号 ${t.txnNo}` : ""].filter(Boolean).join(" · ")}</div>
    </>
  );
}

/** 取引の照合: 自動でひも付けた決済・入金の記録のない決済の候補 (請求書) */
export function MatchTab({ db, user, sp, views, base }: CashlessCtx) {
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const prov = sp.prov === "paypay" || sp.prov === "card" ? (sp.prov as CashlessProvider) : undefined;
  const state = sp.state === "linked" || sp.state === "all" ? sp.state : "open";
  const month = /^\d{4}-\d{2}$/.test(sp.month ?? "") ? sp.month : undefined;
  const months = [...new Set(views.map((v) => v.txn.date.slice(0, 7)))].sort().reverse();
  const rows = views.filter((v) => v.txn.kind === "sale" && v.state !== "ignored" && (!prov || v.txn.provider === prov) && (!month || v.txn.date.startsWith(month)) && (state === "all" || (state === "linked" ? v.state === "linked" : v.state === "candidate" || v.state === "none" || v.state === "held")));
  const paged = paginate(rows, sp.page, 100);
  const bulk = views.filter((v) => v.best && canManageCashless(user, v.best.storeId));
  const here = `${base}?tab=match${prov ? `&prov=${prov}` : ""}&state=${state}${month ? `&month=${month}` : ""}${paged.page > 1 ? `&page=${paged.page}` : ""}`;
  const q = (k: string, v: string | undefined) => {
    const p = new URLSearchParams({ tab: "match", state, ...(prov ? { prov } : {}), ...(month ? { month } : {}) });
    if (v) p.set(k, v);
    else p.delete(k);
    return `${base}?${p}`;
  };
  const chip = (href: string, on: boolean, label: string) => (
    <Link href={href} className={`h-8 rounded-full border px-3 text-xs font-medium leading-8 ${on ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink hover:bg-subtle"}`}>
      {label}
    </Link>
  );

  return (
    <div className="space-y-6">
      {bulk.length > 0 && (
        <Card>
          <CardHeader title={`候補どおりにまとめて記録 (${bulk.length} 件)`} description="入金の記録のない決済のうち、候補の請求書が 1 つに決まるもの (同じ店舗・請求の残りが同じ金額。支払予定方法・その日の納品・施工の予定で確かめた順) です。印を外した決済は記録しません。記録すると、決済会社からの入金待ちになります" />
          <form action={recordCashlessBulk} data-testid="cashless-bulk">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={here} />
            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[760px] text-sm">
                <thead className="bg-subtle text-left text-xs text-ink-3">
                  <tr>
                    <th className="px-3 py-2">記録</th>
                    <th className="px-3 py-2">決済</th>
                    <th className="px-3 py-2 text-right">金額</th>
                    <th className="px-3 py-2">請求書 (候補)</th>
                    <th className="px-3 py-2">理由</th>
                  </tr>
                </thead>
                <tbody>
                  {bulk.map((v) => (
                    <tr key={v.txn.id} className="border-t border-line/60 align-top">
                      <td className="px-3 py-2">
                        <input type="checkbox" name="pick" value={v.txn.id} defaultChecked aria-label="この決済を記録する" className="h-4 w-4" />
                        <input type="hidden" name={`inv_${v.txn.id}`} value={v.best!.invoiceId} />
                      </td>
                      <td className="px-3 py-2 text-xs"><TxnCell v={v} stores={stores} /></td>
                      <td className="px-3 py-2 text-right text-xs"><TxnAmount v={v} /></td>
                      <td className="px-3 py-2 text-xs">
                        <Link href={`/invoices/${v.best!.invoiceId}`} className="font-mono text-accent hover:underline">{v.best!.number}</Link>
                        <div>{customerName(v.best!.customerId)}</div>
                      </td>
                      <td className="px-3 py-2 text-xs text-ink-2">{v.best!.reasons.join("・")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex justify-end">
              <Button type="submit">印を付けた決済を候補どおりに記録する</Button>
            </div>
          </form>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {chip(q("state", "open"), state === "open", "入金の記録のない決済")}
        {chip(q("state", "linked"), state === "linked", "ひも付け済み")}
        {chip(q("state", "all"), state === "all", "すべて")}
        <span className="mx-1 h-5 w-px bg-line" aria-hidden />
        {chip(q("prov", undefined), !prov, "すべての会社")}
        {chip(q("prov", "paypay"), prov === "paypay", PROVIDER_LABEL.paypay)}
        {chip(q("prov", "card"), prov === "card", PROVIDER_LABEL.card)}
        {months.length > 0 && (
          <>
            <span className="mx-1 h-5 w-px bg-line" aria-hidden />
            {chip(q("month", undefined), !month, "全期間")}
            {months.slice(0, 6).map((m) => chip(q("month", m), month === m, `${Number(m.slice(5))}月`))}
          </>
        )}
        <form action={runCashlessMatch} className="ml-auto">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={here} />
          <Button type="submit" variant="secondary" size="sm">照合し直す</Button>
        </form>
      </div>

      <Table minWidth="min-w-[980px]">
        <thead>
          <tr>
            <Th>決済</Th>
            <Th align="right">金額</Th>
            <Th>状況</Th>
            <Th>入金の記録・候補</Th>
          </tr>
        </thead>
        <tbody>
          {paged.items.length === 0 && <EmptyRow colSpan={4}>{state === "open" ? "入金の記録のない決済はありません" : "該当する決済はありません"}</EmptyRow>}
          {paged.items.map((v) => (
            <Tr key={v.txn.id}>
              <Td className="align-top text-xs"><TxnCell v={v} stores={stores} /></Td>
              <Td align="right" className="align-top text-xs"><TxnAmount v={v} /></Td>
              <Td className="align-top text-xs">
                <Badge tone={STATE[v.state].tone}>{STATE[v.state].label}</Badge>
                {v.issues.map((m, i) => (
                  <div key={i} className="mt-1 text-[11px] text-warn-ink">{m}</div>
                ))}
              </Td>
              <Td className="align-top text-xs">
                <Candidates v={v} here={here} canAct={(sid) => canManageCashless(user, sid)} />
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <Pager paged={paged} path={base} sp={{ ...sp, tab: "match", state }} />
    </div>
  );
}

function Candidates({ v, here, canAct }: { v: TxnView; here: string; canAct: (storeId: string) => boolean }) {
  const t = v.txn;
  if (v.state === "linked" && v.payment && v.invoice) {
    return (
      <div>
        <Link href={`/invoices/${v.invoice.id}#payment`} className="font-mono text-accent hover:underline">{v.invoice.number}</Link> {customerName(v.invoice.customerId)}
        <div className="text-ink-3">
          入金 {fmtDate(v.payment.date)} {yen(v.payment.amount)} · {LINKED_BY[t.linkedBy ?? "auto"] ?? ""}
          {v.payment.settledOn ? ` · 銀行への入金 ${fmtDate(v.payment.settledOn)}` : " · 決済会社からの入金待ち"}
        </div>
        {canAct(v.invoice.storeId) && !t.payoutId && (
          <details className="mt-1">
            <summary className="cursor-pointer text-ink-3">ひも付けを外す</summary>
            <form action={unlinkCashlessTxn} className="mt-1">
              <NoEnterSubmit />
              <input type="hidden" name="txn" value={t.id} />
              <input type="hidden" name="returnTo" value={here} />
              <Button type="submit" variant="danger" size="sm">ひも付けを外す (入金の記録は残す)</Button>
            </form>
          </details>
        )}
      </div>
    );
  }
  if (v.state === "legacy") {
    return (
      <div className="text-ink-2" data-testid="cashless-legacy">
        このシステムを使い始める前 (12/1 より前) の決済です。以前のシステムで売上・売掛金を計上しているため、入金の記録は作りません。
        {v.legacySettle ? (
          <div className="text-ink-3">銀行への入金 {fmtDate(v.legacySettle.date)} で消込済み</div>
        ) : (
          <div className="text-ink-3">決済会社からの入金 (振込) は「入金と手数料」のタブで、ほかの取引と一緒に消し込みます。</div>
        )}
        {t.legacyBy && (
          <div className="mt-1 text-ink-3" data-testid="cashless-legacy-by">
            {userName(t.legacyBy.by)} が以前の売上にしました ({fmtDateTime(t.legacyBy.at)}) · 理由: {t.legacyBy.reason}
            {!v.legacySettle && (!v.storeId || canAct(v.storeId)) && (
              <form action={unmarkCashlessLegacy} className="mt-1">
                <NoEnterSubmit />
                <input type="hidden" name="txn" value={t.id} />
                <input type="hidden" name="returnTo" value={here} />
                <Button type="submit" variant="secondary" size="sm">照合の対象に戻す</Button>
              </form>
            )}
          </div>
        )}
        {v.legacyOrders && v.legacyOrders.length > 0 && (
          <div className="mt-1 text-ink-3">
            参考: 同じ日・同じ金額の受注{" "}
            {v.legacyOrders.map((o) => (
              <span key={o.id} className="mr-2">
                <Link href={`/orders/${o.id}`} className="font-mono text-accent hover:underline">{o.number}</Link> {customerName(o.customerId)}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (v.state === "held") {
    const o = v.holdOrder;
    return (
      <div>
        {o ? (
          <>
            受注 <Link href={`/orders/${o.id}`} className="font-mono text-accent hover:underline">{o.number}</Link> {customerName(o.customerId)}
          </>
        ) : (
          <span className="text-warn-ink">予約した受注が見つかりません</span>
        )}
        <div className="text-ink-3">
          {t.hold?.by === "auto" ? "その日に予定のある同じ金額の受注が 1 件だけのため、自動で予約" : `${t.hold ? userName(t.hold.userId) : ""} が予約`}
          {t.hold?.at ? ` (${fmtDateTime(t.hold.at)})` : ""} · 請求書を発行したときに入金として記録します
        </div>
        {(o ? canAct(o.storeId) : true) && (
          <details className="mt-1">
            <summary className="cursor-pointer text-ink-3">予約を外す</summary>
            <form action={releaseCashlessHold} className="mt-1">
              <NoEnterSubmit />
              <input type="hidden" name="txn" value={t.id} />
              <input type="hidden" name="returnTo" value={here} />
              <Button type="submit" variant="danger" size="sm">予約を外す (自動ではもう記録しません)</Button>
            </form>
          </details>
        )}
      </div>
    );
  }
  if (v.state !== "candidate" && v.state !== "none") return <span className="text-ink-3">-</span>;
  return (
    <div className="space-y-2">
      {v.paymentCands.map((c) => (
        <form key={c.paymentId} action={linkCashlessTxn} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-2 py-1.5">
          <NoEnterSubmit />
          <input type="hidden" name="txn" value={t.id} />
          <input type="hidden" name="payment" value={c.paymentId} />
          <input type="hidden" name="returnTo" value={here} />
          <span>
            入金の記録 <Link href={`/invoices/${c.invoiceId}#payment`} className="font-mono text-accent hover:underline">{c.invoiceNumber}</Link> {fmtDate(c.date)} {yen(c.amount)}
            {c.slip ? <span className="ml-1 text-good-ink">(控えと一致)</span> : null}
            {c.otherStore ? <span className="ml-1 text-warn-ink">(ほかの店舗の請求書)</span> : null}
            {c.late ? <span className="ml-1 text-warn-ink">(決済の {c.late} 日後の日付で記録)</span> : null}
          </span>
          <Button type="submit" variant="secondary" size="sm">この入金とひも付ける</Button>
        </form>
      ))}
      {v.invoiceCands.slice(0, 5).map((c) => (
        <form key={c.invoiceId} action={recordCashlessTxn} className={`flex flex-wrap items-center gap-2 rounded-lg border px-2 py-1.5 ${v.best?.invoiceId === c.invoiceId ? "border-accent/50 bg-accent-soft/40" : "border-line"}`}>
          <NoEnterSubmit />
          <input type="hidden" name="txn" value={t.id} />
          <input type="hidden" name="invoice" value={c.invoiceId} />
          <input type="hidden" name="returnTo" value={here} />
          <span className="min-w-0 flex-1">
            <Link href={`/invoices/${c.invoiceId}`} className="font-mono text-accent hover:underline">{c.number}</Link> {customerName(c.customerId)} · 残り {yen(c.remaining)}
            <div className="text-[11px] text-ink-3">{c.reasons.join("・")}</div>
          </span>
          {canAct(c.storeId) && <Button type="submit" size="sm">この案件の入金として記録</Button>}
        </form>
      ))}
      {v.orderCands.map((o) => (
        <form key={o.orderId} action={holdCashlessTxn} className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-line px-2 py-1.5">
          <NoEnterSubmit />
          <input type="hidden" name="txn" value={t.id} />
          <input type="hidden" name="order" value={o.orderId} />
          <input type="hidden" name="returnTo" value={here} />
          <span className="min-w-0 flex-1">
            受注 <Link href={`/orders/${o.orderId}`} className="font-mono text-accent hover:underline">{o.number}</Link> {customerName(o.customerId)} {yen(o.total)}
            {o.event ? " · その日に予定あり" : ""}
            {o.plan === "same" ? " · 支払予定方法が同じ" : o.plan === "other" ? " · 支払予定方法が違う" : ""}
            <div className="text-[11px] text-ink-3">請求書がまだありません。予約すると、請求書を発行したときに入金 (決済会社からの入金待ち) として記録します</div>
          </span>
          {canAct(o.storeId) && <Button type="submit" variant="secondary" size="sm">この受注の入金として予約</Button>}
        </form>
      ))}
      {!v.paymentCands.length && !v.invoiceCands.length && !v.orderCands.length && <span className="text-ink-3">同じ金額の入金の記録・未入金の請求書がありません</span>}
      {t.date < CASHLESS_START && (!v.storeId || canAct(v.storeId)) && (v.paymentCands.length > 0 || v.invoiceCands.length > 0 || v.orderCands.length > 0) && (
        <details className="rounded-lg border border-dashed border-line px-2 py-1.5" data-testid="cashless-mark-legacy">
          <summary className="cursor-pointer text-ink-3">どの候補でもない (以前の売上にする)</summary>
          <form action={markCashlessLegacy} className="mt-1 flex flex-wrap items-center gap-2">
            <NoEnterSubmit />
            <input type="hidden" name="txn" value={t.id} />
            <input type="hidden" name="returnTo" value={here} />
            <input name="reason" required maxLength={200} placeholder="理由 (例: 請求書は現金で入金済み・受注の契約より前の決済)" className="min-w-[16rem] flex-1 rounded-md border border-line px-2 py-1 text-sm" />
            <Button type="submit" variant="secondary" size="sm">以前の売上にする</Button>
          </form>
          <div className="mt-1 text-[11px] text-ink-3">12/1 より前の決済で、同じ金額の請求書・受注は別の売上のとき。以前のシステムで計上した売上として、決済会社からの入金 (振込) のときにまとめて消し込みます。</div>
        </details>
      )}
    </div>
  );
}
