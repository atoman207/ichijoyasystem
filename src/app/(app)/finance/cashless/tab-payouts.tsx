import Link from "@/components/ui/Link";
import { canManageCashless } from "@/lib/auth/permissions";
import { addCashlessPayout, cancelCashlessPayout, deleteCashlessPayout } from "@/lib/actions/cashless";
import { payoutLines, payoutSettled } from "@/lib/cashless/match";
import { cashlessPayouts, cashlessSettings, cashlessTxns, effectiveAmounts, feeRateOf, feeTaxOf, PROVIDER_LABEL, txnStore } from "@/lib/cashless/model";
import { customerName, userName } from "@/lib/db/queries";
import { batchDeposit, settlementsOf } from "@/lib/settlements";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, Select, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { CashlessPayoutPicker } from "@/components/finance/CashlessPayoutPicker";
import type { CashlessCtx } from "./ctx";

const SOURCE: Record<string, string> = { statement: "明細", mail: "メール", manual: "手入力" };

/** 入金 (振込) と手数料: 決済会社からの振込 1 回ごとに、まとめる取引を選んで消し込む */
export function PayoutsTab({ db, user, sp, set, base, hq, inScope }: CashlessCtx) {
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const payouts = cashlessPayouts(db).sort((a, b) => b.date.localeCompare(a.date));
  const sel = payouts.find((p) => p.id === sp.payout) ?? payouts.find((p) => !payoutSettled(db, p));
  const batches = new Map(settlementsOf(db.settings).map((b) => [b.id, b]));
  const here = (id?: string) => `${base}?tab=payouts${id ? `&payout=${id}` : ""}`;
  const lines = sel && !payoutSettled(db, sel) ? payoutLines(db, sel).filter((l) => inScope(l.storeId ?? "hq")) : [];
  const settledTxns = sel && payoutSettled(db, sel) ? payoutLinesSettled(db, sel.id) : [];
  const today = toDateKey(new Date());

  return (
    <div className="space-y-6">
      <Table minWidth="min-w-[900px]">
        <thead>
          <tr>
            <Th>入金日</Th>
            <Th>決済会社</Th>
            <Th align="right">売上 (明細)</Th>
            <Th align="right">手数料 (明細)</Th>
            <Th align="right">振込金額</Th>
            <Th>期間</Th>
            <Th>状況</Th>
          </tr>
        </thead>
        <tbody>
          {payouts.length === 0 && <EmptyRow colSpan={7}>入金 (振込) の記録はまだありません。入金の明細を取り込むか、下の欄で通帳の入金を登録してください</EmptyRow>}
          {payouts.map((p) => {
            const done = payoutSettled(db, p);
            return (
              <Tr key={p.id} className={sel?.id === p.id ? "bg-accent-soft/40" : undefined}>
                <Td className="text-xs tnum">
                  <Link href={here(p.id)} className="font-medium text-accent hover:underline">{fmtDate(p.date)}</Link>
                </Td>
                <Td className="text-xs">
                  {PROVIDER_LABEL[p.provider]}
                  <div className="text-ink-3">{SOURCE[p.source]}{p.evidenceIds.length && hq ? <> · <a href={`/api/evidence/${p.evidenceIds[0]}/0`} target="_blank" rel="noreferrer" className="text-accent hover:underline">証憑</a></> : null}</div>
                </Td>
                <Td align="right" className="tnum">{p.gross !== undefined ? yen(p.gross) : "-"}</Td>
                <Td align="right" className="tnum">{p.fee !== undefined ? yen(p.fee + (p.transferFee ?? 0)) : "-"}</Td>
                <Td align="right" className="font-medium tnum">{yen(p.deposit)}</Td>
                <Td className="text-xs tnum">{p.periodFrom || p.periodTo ? `${p.periodFrom ? fmtDate(p.periodFrom) : ""} 〜 ${p.periodTo ? fmtDate(p.periodTo) : ""}` : "-"}</Td>
                <Td className="text-xs">
                  {done ? <Badge tone="good">消込済み</Badge> : <Badge tone="warn">未消込</Badge>}
                  {p.needsCheck && <div className="mt-1 text-[11px] text-warn-ink">{p.needsCheck}</div>}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>

      {sel && (
        <Card id="payout">
          <CardHeader
            title={`${PROVIDER_LABEL[sel.provider]}からの入金 ${fmtDate(sel.date)} ${yen(sel.deposit)}`}
            description={payoutSettled(db, sel) ? "消し込んだ入金です。取引ごとの内訳と、手数料の記録です" : "この振込にまとめる取引を選んでください。初めは、明細の入金予定日がこの日の取引 (なければ期間の中・入金日より前の取引) を選んであります"}
          />
          {payoutSettled(db, sel) ? (
            <div className="space-y-3">
              {(() => {
                const b = batches.get(sel.settleId!);
                return b ? (
                  <dl className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-subtle p-3 text-sm @3xl:grid-cols-4">
                    <div><dt className="text-[11px] text-ink-3">入金の対象額 ({b.paymentIds.length} 件)</dt><dd className="font-medium tnum">{yen(b.gross)}</dd>{b.legacy && <dd className="text-[11px] text-ink-3">ほかに以前の売上 {b.legacy.count} 件 {yen(b.legacy.gross)}</dd>}</div>
                    <div><dt className="text-[11px] text-ink-3">支払手数料など</dt><dd className="font-medium tnum">{yen(b.fee)}</dd></div>
                    <div><dt className="text-[11px] text-ink-3">実際の銀行入金額</dt><dd className="font-medium tnum">{yen(batchDeposit(b))}</dd></div>
                    <div><dt className="text-[11px] text-ink-3">消し込んだ人</dt><dd>{userName(b.by)}</dd></div>
                  </dl>
                ) : null;
              })()}
              <Table minWidth="min-w-[640px]">
                <thead><tr><Th>決済の日時</Th><Th>店舗</Th><Th>請求書</Th><Th align="right">金額</Th></tr></thead>
                <tbody>
                  {settledTxns.map((r) => (
                    <Tr key={r.id}>
                      <Td className="text-xs tnum">{fmtDate(r.date)} {r.time ?? ""}</Td>
                      <Td className="text-xs">{r.storeId ? stores.get(r.storeId)?.shortName ?? r.storeId : "-"}</Td>
                      <Td className="text-xs">{r.invoiceId ? <Link href={`/invoices/${r.invoiceId}`} className="font-mono text-accent hover:underline">{r.invoiceNumber}</Link> : r.legacy ? <Badge tone="neutral">以前の売上</Badge> : "-"} {r.customer}</Td>
                      <Td align="right" className="tnum">{yen(r.amount)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
              {hq && (
                <details>
                  <summary className="cursor-pointer text-sm text-critical-ink">消込を取り消す (入金待ちに戻す)</summary>
                  <form action={cancelCashlessPayout} className="mt-2 flex flex-wrap items-end gap-2">
                    <NoEnterSubmit />
                    <input type="hidden" name="payout" value={sel.id} />
                    <input type="hidden" name="returnTo" value={here(sel.id)} />
                    <Field label="理由"><Input name="reason" required maxLength={200} placeholder="例: 選んだ取引の誤り" /></Field>
                    <Button type="submit" variant="danger">取り消す</Button>
                  </form>
                </details>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {(sel.gross !== undefined || sel.fee !== undefined) && (
                <p className="text-xs text-ink-2">
                  明細: 売上 {sel.gross !== undefined ? yen(sel.gross) : "-"} · 手数料 {sel.fee !== undefined ? yen(sel.fee) : "-"}
                  {sel.feeTax ? ` (うち消費税 ${yen(sel.feeTax)})` : ""}
                  {sel.transferFee ? ` · 振込手数料 ${yen(sel.transferFee)}` : ""}
                  {sel.count !== undefined ? ` · ${sel.count} 件` : ""}
                </p>
              )}
              <CashlessPayoutPicker
                payoutId={sel.id}
                deposit={sel.deposit}
                statementGross={sel.gross}
                rate={feeRateOf(set, sel.provider)}
                tax={feeTaxOf(set, sel.provider)}
                returnTo={here(sel.id)}
                rows={lines.map((l) => ({
                  txnId: l.txn.id,
                  date: l.txn.date,
                  time: l.txn.time,
                  store: l.storeId ? (stores.get(l.storeId)?.shortName ?? l.storeId) : "店舗未設定",
                  ...(l.invoice ? { invoiceId: l.invoice.id, invoiceNumber: l.invoice.number } : {}),
                  customer: l.invoice ? customerName(l.invoice.customerId) : "",
                  amount: l.amount,
                  picked: l.picked,
                  ...(l.legacy ? { legacy: true } : {}),
                  canSettle: canManageCashless(user, l.storeId ?? "hq"),
                }))}
              />
              {hq && (
                <form action={deleteCashlessPayout} className="flex justify-end">
                  <NoEnterSubmit />
                  <input type="hidden" name="payout" value={sel.id} />
                  <input type="hidden" name="returnTo" value={here()} />
                  <Button type="submit" variant="ghost" size="sm">この入金の記録を削除</Button>
                </form>
              )}
            </div>
          )}
        </Card>
      )}

      {hq && (
        <Card>
          <CardHeader title="通帳の入金を登録する" description="入金の明細がないときは、通帳に入った日と金額を入れてください。まとめる取引はこのあと選びます" />
          <form action={addCashlessPayout} className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-4">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={here()} />
            <Field label="決済会社" required>
              <Select name="provider" defaultValue="paypay">
                <option value="paypay">{PROVIDER_LABEL.paypay}</option>
                <option value="card">{PROVIDER_LABEL.card}</option>
              </Select>
            </Field>
            <Field label="通帳に入った日" required><Input type="date" name="date" defaultValue={today} required /></Field>
            <Field label="通帳に入った金額 (円)" required><Input name="deposit" inputMode="numeric" required placeholder="例: 98020" /></Field>
            <Field label="明細の売上金額 (分かれば)"><Input name="gross" inputMode="numeric" /></Field>
            <Field label="対象の期間 (はじめ)"><Input type="date" name="periodFrom" /></Field>
            <Field label="対象の期間 (おわり)"><Input type="date" name="periodTo" /></Field>
            <Field label="メモ" className="@xl:col-span-2"><Input name="note" maxLength={200} /></Field>
            <div className="@xl:col-span-2 @4xl:col-span-4 flex justify-end">
              <Button type="submit">入金を登録する</Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}

/** 消し込んだ入金の取引の内訳 */
function payoutLinesSettled(db: CashlessCtx["db"], payoutId: string) {
  const set = cashlessSettings(db);
  const txns = cashlessTxns(db);
  const eff = effectiveAmounts(txns);
  return txns
    .filter((t) => t.payoutId === payoutId)
    .map((t) => {
      const p = t.paymentId ? db.payments.find((x) => x.id === t.paymentId) : undefined;
      const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
      return { id: t.id, date: t.date, time: t.time, storeId: inv?.storeId ?? (t.legacySettleId ? txnStore(set, t) : undefined), invoiceId: inv?.id, invoiceNumber: inv?.number, customer: inv ? customerName(inv.customerId) : "", amount: p?.amount ?? eff.get(t.id) ?? t.amount, legacy: !p && Boolean(t.legacySettleId) };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? ""));
}
