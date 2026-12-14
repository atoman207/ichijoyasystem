import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { BOOK_AS_LABEL } from "@/lib/constants";
import { cancelTransfer, markTransferPaid, saveTransferSender } from "@/lib/actions/bulk-transfer";
import { bankClosed, bankDayOnOrBefore, isLiveBatch, transferBatches, transferCandidates, transferDrift, transferSender } from "@/lib/payables/transfer";
import { ACCOUNT_TYPE_LABEL, bankLabel, senderProblems } from "@/lib/payables/zengin";
import { fmtDate, fmtDateTime, fmtMonth, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { TransferPicker } from "@/components/finance/TransferPicker";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, Field, Input, LinkButton, Note, Select, Table, Td, Th, Tr, buttonClass } from "@/components/ui";
import { PayeeCheckCard } from "./payee-check";
import { earlyPayWarnings } from "@/lib/payables/early-pay";
import { carryIncluded } from "@/lib/payables/carryover";

/** 総合振込: 銀行に取り込むファイル (全銀協の形式) の出力 (src/lib/payables/transfer.ts。本部スタッフ・管理者) */
export function TransferTab({ db, month, today }: { db: Database; month: string; today: string }) {
  const sender = transferSender(db.settings);
  const sp = senderProblems(sender);
  const list = transferCandidates(db, month);
  const batches = transferBatches(db.settings).slice(0, 24);
  const returnTo = `/payables?tab=transfer&month=${month}`;
  const payDate = list.flatMap((c) => c.invoices.filter((i) => i.selectable && !i.late).map((i) => i.payDate)).sort().at(-1) ?? "";
  const closed = bankClosed(db);
  const minDate = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const defaultDate = payDate ? bankDayOnOrBefore(db, payDate) : "";
  const userName = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const early = list.length ? earlyPayWarnings(db, list, today) : undefined;
  const carried = list.flatMap((c) => c.invoices.flatMap((i) => {
    const p = db.purchases.find((x) => x.id === i.id);
    const inc = p ? carryIncluded(db, p) : undefined;
    return p && inc ? [{ id: p.id, number: p.number, name: c.name, amount: p.amount, carryover: inc.carryover }] : [];
  }));
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/payables" key={month} className="flex flex-wrap items-end gap-2" label="総合振込の月" testId="transfer-filter">
        <input type="hidden" name="tab" value="transfer" />
        <Field label="支払の月"><Input type="month" name="month" defaultValue={month} /></Field>
        <button type="submit" className="sr-only">表示</button>
        <span className="pb-2"><LinkButton href={`/api/finance/month?doc=transfer_detail&month=${month}`} variant="secondary" size="sm" download>総合振込の内訳 (Excel)</LinkButton></span>
      </AutoApplyForm>
      {sp.length > 0 && <Note tone="warn">ファイルを出力するには、下の「振込元の設定」を登録してください ({sp.join("・")})。会社コード (委託者コード) は、銀行から指定された 10 桁の番号です。</Note>}
      <Card>
        <CardHeader title={`${fmtMonth(month)}の総合振込を作る`} description="支払の承認が済んだ、総合振込の仕入請求書です。仕入先ごとに 1 件にまとめ、相殺・調整と先方負担の手数料を引いた額を振り込みます (支払予定表と同じ計算)" />
        {list.length === 0 ? <p className="text-sm text-ink-3">この月までに支払う総合振込の請求書はありません</p> : (
          <>
            {early && (early.stale || early.suppliers.length > 0) && (
              <div className="mb-2" data-testid="transfer-early-pay">
                <Note tone="warn">
                  {early.stale && <span className="block">銀行の明細は {early.bankUntil ? `${fmtDate(early.bankUntil)} まで` : "まだ"}しか取り込まれていません。支払条件より早く個別に振り込んだ請求書は、銀行の明細で照合すると支払完了になり、ここから外れます。総合振込を作る前に、最新の明細を取り込んで照合してください (二重払いを防ぐため)。</span>}
                  {early.suppliers.map((x) => (
                    <span key={x.supplierId} className="block">{x.name}: まだ照合していない出金 {x.lines.map((l) => `${fmtDate(l.date)} ${yen(l.amount)}「${l.text}」`).join("・")} があります。個別に振り込んだ分なら、<Link href="/finance/bank" className="underline">銀行の明細</Link>で照合してから総合振込を作ってください。</span>
                  ))}
                </Note>
              </div>
            )}
            {carried.length > 0 && (
              <div className="mb-2" data-testid="transfer-carry-included">
                <Note tone="warn">
                  前回の繰越を含む額のまま登録された請求書があります。繰越が支払済みなら二重払いになるため、請求書を開いて確かめてから総合振込を作ってください:{" "}
                  {carried.map((x, i) => <span key={x.id}>{i > 0 && "・"}<Link href={`/purchases/${x.id}`} className="underline">{x.number} {x.name} {yen(x.amount)}</Link> (うち繰越 {yen(x.carryover)})</span>)}
                </Note>
              </div>
            )}
            {payDate && closed(payDate) && <p className="mb-2 text-xs text-warn-ink">支払予定日 {fmtDate(payDate)} は銀行の休業日のため、振込指定日の初めの値を前の営業日 ({fmtDate(defaultDate)}) にしています。</p>}
            <TransferPicker key={`${month}:${list.flatMap((c) => c.invoices.filter((i) => i.selectable).map((i) => i.id)).join(",")}`} month={month} candidates={list.map(({ bank, ...c }) => ({ ...c, bankText: bankLabel(bank) }))} defaultDate={defaultDate >= minDate ? defaultDate : ""} minDate={minDate} />
          </>
        )}
      </Card>
      <div id="batches" className="space-y-4 scroll-mt-24">
        {batches.map((b) => {
          const live = isLiveBatch(b);
          const drift = live ? transferDrift(db, b, { bank: true }) : undefined;
          const fees = b.rows.filter((r) => r.feeBearer === "ours").reduce((a, r) => a + r.fee, 0);
          return (
            <Card key={b.id}>
              <CardHeader
                title={`総合振込 ${b.no}`}
                description={`振込指定日 ${fmtDate(b.date)} · ${b.count} 件 · ${yen(b.total)} · ${b.statement ? `銀行の明細から記録 (${b.statement.file})` : "作成"} ${userName(b.by)} ${fmtDateTime(b.at)}`}
                action={b.paid ? <Badge tone="good">支払完了 {fmtDate(b.paid.date)}</Badge> : b.cancelled ? <Badge tone="neutral">取り消し</Badge> : b.outputs.length ? <Badge tone="accent">ファイル出力済み</Badge> : <Badge tone="warn">ファイル未出力</Badge>}
              />
              {drift && <Note tone="warn">{drift}</Note>}
              {b.cancelled && <p className="text-xs text-ink-3">取り消し: {userName(b.cancelled.by)} {fmtDateTime(b.cancelled.at)} · {b.cancelled.reason}</p>}
              <details className="mt-1">
                <summary className="cursor-pointer text-xs text-accent">振込先の一覧 ({b.count} 件)</summary>
                <div className="mt-2">
                  <Table minWidth="min-w-[820px]">
                    <thead><tr><Th>仕入先</Th><Th>区分</Th><Th>振込先</Th><Th align="right">請求額 (消込額)</Th><Th align="right">相殺・調整</Th><Th align="right">手数料</Th><Th align="right">振込額</Th></tr></thead>
                    <tbody>
                      {b.rows.map((r, i) => (
                        <Tr key={`${r.supplierId}:${r.no ?? i}`}>
                          <Td>{r.supplierId ? <Link href={`/suppliers/${r.supplierId}`} className="hover:text-accent">{r.name}</Link> : <span>{r.name} <span className="text-[11px] text-critical">(仕入先が決まっていません)</span></span>}<div className="text-[11px]">{r.purchaseIds.map((id) => <Link key={id} href={`/purchases/${id}`} className="mr-2 font-mono text-accent hover:underline">{db.purchases.find((p) => p.id === id)?.number ?? "-"}</Link>)}</div></Td>
                          <Td className="text-xs">{r.books.map((x) => BOOK_AS_LABEL[x]).join("・")}</Td>
                          <Td className="text-[11px] text-ink-2">{bankLabel(r.bank)}</Td>
                          <Td align="right">{yen(r.invoiced)}</Td>
                          <Td align="right" className="text-xs">{r.offset || r.add ? yen(r.add - r.offset) : "-"}</Td>
                          <Td align="right" className="text-xs">{r.fee ? `${yen(r.fee)} (${r.feeBearer === "theirs" ? "先方" : "当方"})` : "-"}</Td>
                          <Td align="right" className="font-semibold">{yen(r.amount)}</Td>
                        </Tr>
                      ))}
                    </tbody>
                  </Table>
                  <p className="mt-1 text-[11px] text-ink-3">当方負担の手数料 {yen(fees)} は振込額とは別に口座から引かれます (支払手数料)。</p>
                </div>
              </details>
              {b.outputs.length > 0 && <p className="mt-2 text-[11px] text-ink-3">ファイルの出力 {b.outputs.length} 回 (最後: {userName(b.outputs.at(-1)!.by)} {fmtDateTime(b.outputs.at(-1)!.at)})。同じファイルを銀行に 2 回送信しないでください</p>}
              {live && (
                <div className="mt-3 flex flex-wrap items-end gap-4 border-t border-line pt-3">
                  {!drift && sp.length === 0 && <a href={`/api/payables/transfer?id=${b.id}`} className={buttonClass(b.outputs.length ? "secondary" : "primary", "sm")}>{b.outputs.length ? "ファイルをもう一度出力" : "ファイルを出力 (全銀協の形式)"}</a>}
                  <form action={markTransferPaid} className="flex items-end gap-2">
                    <NoEnterSubmit />
                    <input type="hidden" name="id" value={b.id} /><input type="hidden" name="returnTo" value={returnTo} />
                    <Field label="支払日 (振り込まれた日)"><Input type="date" name="paidAt" defaultValue={b.date <= today ? b.date : ""} max={today} required /></Field>
                    <Button type="submit" size="sm" variant="secondary">まとめて支払完了にする</Button>
                  </form>
                  <details>
                    <summary className="cursor-pointer text-xs text-critical">この振込を取り消す</summary>
                    <form action={cancelTransfer} className="mt-1 flex items-end gap-2">
                      <NoEnterSubmit />
                      <input type="hidden" name="id" value={b.id} /><input type="hidden" name="returnTo" value={returnTo} />
                      <Field label="理由"><Input name="reason" required maxLength={200} placeholder="例: 口座の変更のため作り直し" /></Field>
                      <Button type="submit" size="sm" variant="danger">取り消す</Button>
                    </form>
                  </details>
                </div>
              )}
            </Card>
          );
        })}
      </div>
      <Card>
        <CardHeader title="振込元の設定" description="会社コードなどは銀行との契約の内容です。変更は変更履歴に残ります" />
        <form action={saveTransferSender} className="space-y-3">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-4">
            <Field label="会社コード (委託者コード)" hint="銀行が指定した 10 桁"><Input name="clientCode" defaultValue={sender?.clientCode} inputMode="numeric" required maxLength={12} /></Field>
            <Field label="会社名 (カナ)" hint="半角カナに直して出力します (40 文字まで)"><Input name="clientName" defaultValue={sender?.clientName} required /></Field>
            <Field label="取引銀行の番号 (4 桁)"><Input name="bankCode" defaultValue={sender?.bankCode ?? "0182"} inputMode="numeric" required /></Field>
            <Field label="取引銀行名 (カナ・任意)"><Input name="bankName" defaultValue={sender?.bankName} /></Field>
            <Field label="取引支店の番号 (3 桁)"><Input name="branchCode" defaultValue={sender?.branchCode} inputMode="numeric" required /></Field>
            <Field label="取引支店名 (カナ・任意)"><Input name="branchName" defaultValue={sender?.branchName} /></Field>
            <Field label="預金種目 (任意)"><Select name="type" defaultValue={sender?.type ?? ""}><option value="">(省略)</option>{(["1", "2", "9"] as const).map((k) => <option key={k} value={k}>{ACCOUNT_TYPE_LABEL[k]}</option>)}</Select></Field>
            <Field label="口座番号 (任意)" hint="預金種目と一緒に入れます"><Input name="number" defaultValue={sender?.number} inputMode="numeric" /></Field>
            <Field label="コード区分" hint="銀行から指定がなければ 0"><Select name="codeKind" defaultValue={sender?.codeKind ?? "0"}><option value="0">0 (JIS)</option><option value="1">1 (EBCDIC)</option></Select></Field>
            <Field label="レコードの改行" hint="取り込めないときは「なし」にします"><Select name="newline" defaultValue={sender?.newline ?? "crlf"}><option value="crlf">あり (CR LF)</option><option value="none">なし (120 桁ずつ続ける)</option></Select></Field>
          </div>
          <Button type="submit" size="sm" variant="secondary">保存する</Button>
        </form>
      </Card>
      <PayeeCheckCard db={db} returnTo={returnTo} />
      <Note>手順: ① 請求書を選んで「総合振込を作成する」 → ② 「ファイルを出力」 → ③ 銀行のインターネットバンキングの「外部ファイル送受信」→「外部ファイル送信」で取り込み、件数・合計金額が同じことを確かめて承認 (振込指定日の前営業日まで) → ④ 振り込まれたら「まとめて支払完了にする」。ファイルの金額がそのまま振り込まれます (先方負担の手数料は差し引いてあります)。振込先の口座は仕入先の画面で登録します。</Note>
    </div>
  );
}
