import Link from "@/components/ui/Link";
import { canManageCashless } from "@/lib/auth/permissions";
import { ignoreCashlessTxn, restoreCashlessTxn } from "@/lib/actions/cashless";
import { PROVIDER_LABEL } from "@/lib/cashless/model";
import { customerName, userName } from "@/lib/db/queries";
import { fmtDate, yen } from "@/lib/format";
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
                  {(v.state === "candidate" || v.state === "none") && (
                    <Link href={`${base}?tab=match&state=open&month=${v.txn.date.slice(0, 7)}`} className="text-accent hover:underline">取引の照合で候補を見る</Link>
                  )}
                  {canAct(v.storeId) && !v.payment && (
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
