import Link from "@/components/ui/Link";
import { canManageCashless, canRecordCardSlip } from "@/lib/auth/permissions";
import { cancelCardSlipHold, ignoreCashlessTxn, restoreCashlessTxn } from "@/lib/actions/cashless";
import { cashlessSlipHolds, PROVIDER_LABEL } from "@/lib/cashless/model";
import { customerName, userName } from "@/lib/db/queries";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { Button, EmptyRow, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { TxnAmount, TxnCell } from "./tab-match";
import type { CashlessCtx } from "./ctx";

/** 合わない取引: 入金の記録・請求書の見つからない決済、明細に決済のない入金の記録、返金の元が分からない決済 など */
export function IssuesTab({ db, user, views, unmatchedPayments, base, hq }: CashlessCtx) {
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const here = `${base}?tab=issues`;
  const issues = views.filter((v) => v.issues.length > 0 && v.state !== "ignored");
  const ignored = views.filter((v) => v.state === "ignored");
  const canAct = (sid?: string) => (sid ? canManageCashless(user, sid) : hq);
  // 請求書の発行の前に撮影したカードの控え (請求書を発行したときに入金として記録する)
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const slipHolds = cashlessSlipHolds(db)
    .filter((h) => !h.paymentId && !h.cancelled && (canManageCashless(user, h.storeId) || canRecordCardSlip(user, h.storeId)))
    .sort((a, b) => a.date.localeCompare(b.date));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="mb-2 text-sm font-semibold text-ink">決済会社の取引で合わないもの ({issues.length} 件)</h2>
        <Table minWidth="min-w-[900px]">
          <thead>
            <tr>
              <Th>決済</Th>
              <Th align="right">金額</Th>
              <Th>理由</Th>
              <Th>対応</Th>
            </tr>
          </thead>
          <tbody>
            {issues.length === 0 && <EmptyRow colSpan={4}>合わない取引はありません</EmptyRow>}
            {issues.map((v) => (
              <Tr key={v.txn.id}>
                <Td className="align-top text-xs"><TxnCell v={v} stores={stores} /></Td>
                <Td align="right" className="align-top text-xs"><TxnAmount v={v} /></Td>
                <Td className="align-top text-xs text-warn-ink">
                  {v.issues.map((m, i) => (
                    <div key={i}>{m}</div>
                  ))}
                  {v.invoice && (
                    <div className="mt-1 text-ink-2">
                      入金の記録: <Link href={`/invoices/${v.invoice.id}#payment`} className="font-mono text-accent hover:underline">{v.invoice.number}</Link> {customerName(v.invoice.customerId)}
                    </div>
                  )}
                </Td>
                <Td className="align-top text-xs">
                  {(v.state === "candidate" || v.state === "none" || v.state === "held") && (
                    <Link href={`${base}?tab=match&state=open&month=${v.txn.date.slice(0, 7)}`} className="text-accent hover:underline">{v.state === "held" ? "取引の照合で予約を見る" : "取引の照合で候補を見る"}</Link>
                  )}
                  {canAct(v.storeId) && !v.payment && v.state !== "held" && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-ink-3">対応不要にする</summary>
                      <form action={ignoreCashlessTxn} className="mt-1 flex flex-wrap items-center gap-1">
                        <NoEnterSubmit />
                        <input type="hidden" name="txn" value={v.txn.id} />
                        <input type="hidden" name="returnTo" value={here} />
                        <input name="reason" required maxLength={200} placeholder="理由 (例: 店頭の物販の決済)" className="field h-7 w-48 py-0.5 text-[11px]" aria-label="対応不要にする理由" />
                        <Button type="submit" variant="secondary" size="sm">対応不要にする</Button>
                      </form>
                    </details>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </div>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-ink">明細に決済のない入金の記録 ({unmatchedPayments.length} 件)</h2>
        <p className="mb-2 text-xs text-ink-2">取り込んだ明細の期間の中で、支払方法がカード・電子決済の入金の記録なのに、同じ金額の決済が明細にないものです。支払方法・金額・日付の誤りか、ほかの決済会社の決済かもしれません。</p>
        <Table minWidth="min-w-[760px]">
          <thead>
            <tr>
              <Th>入金日</Th>
              <Th>請求書</Th>
              <Th>店舗</Th>
              <Th align="right">金額</Th>
              <Th>理由</Th>
            </tr>
          </thead>
          <tbody>
            {unmatchedPayments.length === 0 && <EmptyRow colSpan={5}>ありません</EmptyRow>}
            {unmatchedPayments.map((u) => (
              <Tr key={u.payment.id}>
                <Td className="text-xs tnum">{fmtDate(u.payment.date)}</Td>
                <Td className="text-xs">
                  <Link href={`/invoices/${u.invoice.id}#payment`} className="font-mono text-accent hover:underline">{u.invoice.number}</Link> {customerName(u.invoice.customerId)}
                  <div className="text-ink-3">{PROVIDER_LABEL[u.provider]}{u.payment.memo ? ` · ${u.payment.memo}` : ""}</div>
                </Td>
                <Td className="text-xs">{stores.get(u.invoice.storeId)?.shortName ?? u.invoice.storeId}</Td>
                <Td align="right" className="tnum">{yen(u.payment.amount)}</Td>
                <Td className="text-xs text-warn-ink">{u.reason}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </div>

      <div data-testid="cashless-slip-holds">
        <h2 className="mb-2 text-sm font-semibold text-ink">請求書の発行を待っているカードの控え ({slipHolds.length} 件)</h2>
        <p className="mb-2 text-xs text-ink-2">請求書を発行する前に撮影した加盟店控えです。受注の請求書を発行すると、カードの入金 (決済会社からの入金待ち) として自動で記録します。</p>
        <Table minWidth="min-w-[760px]">
          <thead>
            <tr>
              <Th>決済の日時</Th>
              <Th>受注</Th>
              <Th align="right">金額</Th>
              <Th>撮影</Th>
              <Th>対応</Th>
            </tr>
          </thead>
          <tbody>
            {slipHolds.length === 0 && <EmptyRow colSpan={5}>ありません</EmptyRow>}
            {slipHolds.map((h) => {
              const o = orders.get(h.orderId);
              return (
                <Tr key={h.id}>
                  <Td className="align-top text-xs tnum">
                    {fmtDate(h.date)} {h.time ?? ""}
                    <div className="text-ink-3">{stores.get(h.storeId)?.shortName ?? h.storeId}</div>
                  </Td>
                  <Td className="align-top text-xs">
                    {o ? <Link href={`/orders/${o.id}`} className="font-mono text-accent hover:underline">{o.number}</Link> : h.orderId} {o ? customerName(o.customerId) : ""}
                    {o && <div><Link href={`/orders/${o.id}/sales`} className="text-accent hover:underline">売上確定・請求書の発行へ</Link></div>}
                  </Td>
                  <Td align="right" className="align-top text-xs">
                    <div className="font-medium tnum">{yen(h.amount)}</div>
                    <div className="text-[11px] text-ink-3">{[h.brand, h.cardLast4 ? `下4桁 ${h.cardLast4}` : "", h.approvalNo ? `承認 ${h.approvalNo}` : ""].filter(Boolean).join(" · ")}</div>
                  </Td>
                  <Td className="align-top text-xs">
                    {userName(h.by)}
                    <div className="text-ink-3">{fmtDateTime(h.at)}</div>
                    <Link href={`/finance/evidence/${h.evidenceId}`} className="text-accent hover:underline">控えの写真</Link>
                  </Td>
                  <Td className="align-top text-xs">
                    <details>
                      <summary className="cursor-pointer text-ink-3">記録をやめる</summary>
                      <form action={cancelCardSlipHold} className="mt-1 flex flex-wrap items-center gap-1">
                        <NoEnterSubmit />
                        <input type="hidden" name="hold" value={h.id} />
                        <input type="hidden" name="returnTo" value={here} />
                        <input name="reason" required maxLength={200} placeholder="理由 (例: 撮影の誤り)" className="field h-7 w-48 py-0.5 text-[11px]" aria-label="記録をやめる理由" />
                        <Button type="submit" variant="danger" size="sm">記録をやめる</Button>
                      </form>
                    </details>
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </div>

      {ignored.length > 0 && (
        <div>
          <h2 className="mb-2 text-sm font-semibold text-ink">対応不要にした取引 ({ignored.length} 件)</h2>
          <Table minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>決済</Th>
                <Th align="right">金額</Th>
                <Th>理由</Th>
                <Th>対応</Th>
              </tr>
            </thead>
            <tbody>
              {ignored.map((v) => (
                <Tr key={v.txn.id}>
                  <Td className="align-top text-xs"><TxnCell v={v} stores={stores} /></Td>
                  <Td align="right" className="align-top text-xs"><TxnAmount v={v} /></Td>
                  <Td className="align-top text-xs">
                    {v.txn.ignored?.reason}
                    <div className="text-ink-3">{userName(v.txn.ignored?.by)} · {fmtDate(v.txn.ignored?.at)}</div>
                  </Td>
                  <Td className="align-top text-xs">
                    {canAct(v.storeId) && (
                      <form action={restoreCashlessTxn}>
                        <NoEnterSubmit />
                        <input type="hidden" name="txn" value={v.txn.id} />
                        <input type="hidden" name="returnTo" value={here} />
                        <Button type="submit" variant="secondary" size="sm">照合の対象に戻す</Button>
                      </form>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
