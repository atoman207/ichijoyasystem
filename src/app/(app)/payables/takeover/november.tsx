import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { BOOK_AS_LABEL } from "@/lib/constants";
import { applyPurchaseList, applyTransferStatement, assignStatementSuppliers, discardPurchaseList, discardTransferStatement, readPurchaseList, readTransferStatement, undoPurchaseList, undoTransferStatement, updatePurchaseList } from "@/lib/actions/ap-import";
import { linkedRefs } from "@/lib/bank/lines";
import { billMonth } from "@/lib/payables/arrival";
import { isImportedPurchase, planPurchaseImport } from "@/lib/payables/purchase-import";
import type { PurchaseImportBatch, StatementImportBatch } from "@/lib/payables/import-store";
import { isStatementBatch, MATCH_HOW_LABEL, planStatement, ROW_STATE_LABEL } from "@/lib/payables/transfer-statement";
import { transferBatches } from "@/lib/payables/transfer";
import { bankLabel } from "@/lib/payables/zengin";
import { fmtDate, fmtDateTime, fmtMonth, yen } from "@/lib/format";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, Note, Select, Stat, Table, Td, Th, Textarea, Tr } from "@/components/ui";

/**
 * 仕入先と以前の買掛残高の引き継ぎの画面の下の 2 つ: ④ 月の仕入の一括登録 (管理者) / ⑤ 銀行の総合振込の明細 (本部スタッフ・管理者)
 * (src/lib/payables/purchase-import.ts・transfer-statement.ts)
 */

const STATE = { new: { label: "登録する", tone: "accent" }, exists: { label: "登録済み", tone: "neutral" }, skip: { label: "同じ月の請求書あり", tone: "warn" }, error: { label: "直すところあり", tone: "critical" } } as const;

export function PurchaseImportSection({ db, admin, batch, today }: { db: Database; admin: boolean; batch: PurchaseImportBatch | null; today: string }) {
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const plan = batch ? planPurchaseImport(db, { rows: batch.rows, month: batch.month, exclude: batch.exclude }, today) : undefined;
  const imported = db.purchases.filter(isImportedPurchase);
  const months = [...new Set(imported.map((p) => billMonth(p)))].sort().reverse();
  const excludeText = (batch?.exclude ?? []).map((x) => `${x.supplier}, ${x.amount ?? ""}, ${x.reason}`).join("\n");
  return (
    <Card id="purchases">
      <CardHeader title="④ 月の仕入の一括登録" description="仕入先ごとの 1 か月の仕入の一覧 (CSV・Excel) から、支払承認済み (支払待ち) の仕入請求書を登録します。見出しの行に「取引先コード」か「取引先名」と「金額」(税込)、あれば「店舗」「科目」「請求日」「区分」「支払予定日」「摘要」「請求書番号」を入れてください。仕入先・日付の空いた行は、上の行と同じ請求書の店舗・科目の内訳として読みます" />
      {!admin ? (
        <p className="text-sm text-ink-3">月の仕入の一括登録は管理者が行います。</p>
      ) : !batch ? (
        <form action={readPurchaseList} className="space-y-2" data-testid="purchase-import-upload">
          <NoEnterSubmit />
          <div className="flex flex-wrap items-end gap-2">
            <Field label="仕入の一覧 (CSV・Excel。合わせて 4.3 MB まで)"><input type="file" name="files" accept=".csv,.tsv,.txt,.xlsx" multiple required className="field" /></Field>
            <Field label="仕入の月" hint="請求日の空いた行はこの月の末日にします"><Input type="month" name="month" /></Field>
          </div>
          <Field label="外す行 (任意)" hint="1 行に「取引先コードか名前, 金額 (空でもよい), 理由」。引き継いだ以前の買掛残高と同じ請求書など、登録しない行"><Textarea name="exclude" rows={2} /></Field>
          <Button type="submit" size="sm">読み込んで確かめる</Button>
        </form>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="min-w-0 flex-1">{batch.files.join("・")} <span className="text-xs text-ink-3">({batch.rows.length} 行・読み込み {fmtDateTime(batch.at)})</span></span>
            <form action={discardPurchaseList}><input type="hidden" name="pi" value={batch.id} /><Button type="submit" size="sm" variant="ghost">読み込んだ一覧を消す</Button></form>
          </div>
          {plan && (
            <>
              <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
                <Stat label="登録する請求書" value={`${plan.totals.invoices} 枚`} sub={yen(plan.totals.amount)} />
                <Stat label="登録済み・同じ月の請求書あり" value={`${plan.totals.exists + plan.totals.skip} 枚`} sub={`登録済み ${plan.totals.exists} · 同じ月 ${plan.totals.skip}`} />
                <Stat label="外す行" value={`${plan.totals.excluded} 行`} sub={yen(plan.totals.excludedAmount)} />
                <Stat label="直すところ" value={`${plan.rowProblems.length + plan.totals.errors + plan.problems.length} 件`} tone={plan.blocked && plan.totals.invoices ? "critical" : undefined} />
              </div>
              {plan.blocked && <Note tone="warn">登録できません: {plan.blocked}。</Note>}
              {(plan.problems.length > 0 || plan.rowProblems.length > 0 || batch.problems.length > 0) && (
                <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2" data-testid="purchase-import-problems">
                  {[...batch.problems, ...plan.problems, ...plan.rowProblems.map((r) => `${r.line}: ${r.text}`)].slice(0, 80).map((p) => <li key={p}>{p}</li>)}
                </ul>
              )}
              {plan.excluded.length > 0 && (
                <div className="text-sm text-ink-2">外す行: {plan.excluded.map((x) => `${x.supplier} ${yen(x.amount)} (${x.reason})`).join(" / ")}</div>
              )}
              <div className="max-h-[32rem] overflow-y-auto">
                <Table minWidth="min-w-[980px]">
                  <thead><tr><Th>コード</Th><Th>仕入先</Th><Th>請求日</Th><Th>支払予定日</Th><Th>区分</Th><Th>店舗・科目</Th><Th align="right">金額</Th><Th>状態</Th></tr></thead>
                  <tbody>
                    {plan.invoices.length === 0 && <EmptyRow colSpan={8}>請求書にできる行がありません</EmptyRow>}
                    {plan.invoices.map((i) => (
                      <Tr key={i.id}>
                        <Td>{i.code ?? "-"}</Td>
                        <Td>{i.supplierName}<span className="block text-[11px] text-ink-3">{i.lines.join("・")}</span></Td>
                        <Td>{fmtDate(i.invoiceDate)}</Td>
                        <Td>{i.dueDate ? fmtDate(i.dueDate) : "-"}</Td>
                        <Td>{BOOK_AS_LABEL[i.book]}</Td>
                        <Td className="text-xs text-ink-2">{i.splits.map((x) => `${stores.get(x.storeId) ?? x.storeId} ${x.account} ${yen(x.amount)}`).join(" / ")}</Td>
                        <Td align="right" className="font-medium">{yen(i.amount)}</Td>
                        <Td>
                          <Badge tone={STATE[i.state].tone} dot={false}>{STATE[i.state].label}</Badge>
                          {[...i.problems, ...i.warnings].map((w) => <span key={w} className={`mt-0.5 block text-[11px] ${i.problems.includes(w) ? "text-critical" : "text-warn-ink"}`}>{w}</span>)}
                        </Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </div>
              <details>
                <summary className="cursor-pointer text-xs text-accent">仕入の月・外す行を直す</summary>
                <form action={updatePurchaseList} className="mt-2 space-y-2">
                  <NoEnterSubmit />
                  <input type="hidden" name="pi" value={batch.id} />
                  <Field label="仕入の月"><Input type="month" name="month" defaultValue={batch.month ?? ""} /></Field>
                  <Field label="外す行" hint="1 行に「取引先コードか名前, 金額 (空でもよい), 理由」"><Textarea name="exclude" rows={3} defaultValue={excludeText} /></Field>
                  <Button type="submit" size="sm" variant="secondary">直して確かめ直す</Button>
                </form>
              </details>
              <form action={applyPurchaseList} className="flex flex-wrap items-center gap-3" data-testid="purchase-import-apply">
                <NoEnterSubmit />
                <input type="hidden" name="pi" value={batch.id} />
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" className="h-4 w-4" /> 仕入先・金額・店舗と科目を確かめました (支払承認済みで登録します)</label>
                <Button type="submit" disabled={Boolean(plan.blocked)}>仕入請求書を登録する</Button>
              </form>
            </>
          )}
        </div>
      )}
      {months.length > 0 && (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          <h3 className="text-sm font-semibold">一括登録した仕入請求書</h3>
          {months.map((m) => {
            const list = imported.filter((p) => billMonth(p) === m);
            const open = list.filter((p) => p.status !== "paid");
            return (
              <div key={m} className="flex flex-wrap items-end gap-3 text-sm">
                <span className="min-w-0 flex-1">{fmtMonth(m)}分 {list.length} 枚 {yen(list.reduce((a, p) => a + p.amount, 0))} <span className="text-xs text-ink-3">(支払待ち {open.length} 枚 {yen(open.reduce((a, p) => a + p.amount, 0))})</span> <Link href={`/purchases?q=${encodeURIComponent("一括登録")}`} className="text-xs text-accent hover:underline">仕入請求書の一覧</Link></span>
                {admin && open.length > 0 && (
                  <details>
                    <summary className="cursor-pointer text-xs text-critical">この月の一括登録を取り消す</summary>
                    <form action={undoPurchaseList} className="mt-1 flex flex-wrap items-end gap-2">
                      <NoEnterSubmit />
                      <input type="hidden" name="month" value={m} />
                      <Field label="理由"><Input name="reason" required maxLength={200} /></Field>
                      <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="confirm" className="h-4 w-4" /> 取り消します</label>
                      <Button type="submit" size="sm" variant="danger">取り消す</Button>
                    </form>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function StatementSection({ db, can, batch }: { db: Database; can: boolean; batch: StatementImportBatch | null }) {
  const plan = batch ? planStatement(db, batch.statement, { assign: batch.assign }) : undefined;
  const recorded = transferBatches(db.settings).filter((b) => isStatementBatch(b) && !b.cancelled);
  const linked = linkedRefs(db.settings);
  const suppliers = [...db.suppliers].sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const userName = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  return (
    <Card id="statement">
      <CardHeader title="⑤ 銀行の総合振込の明細" description="インターネットバンキングの「総合振込送信データ一覧」(文字のある PDF・CSV) から、振込先ごとの支払金額・手数料を読み、仕入先 (名前で照らし合わせ) の支払待ちの請求書を振込指定日に支払完了にします。仕入先の空の口座・振込手数料も明細の値で入れます (登録済みの口座は変えません)" />
      {!can ? (
        <p className="text-sm text-ink-3">総合振込の明細の記録は本部スタッフ・管理者が行います。</p>
      ) : !batch ? (
        <form action={readTransferStatement} className="flex flex-wrap items-end gap-2" data-testid="statement-upload">
          <NoEnterSubmit />
          <Field label="総合振込の明細 (PDF・CSV・Excel。4.2 MB まで)"><input type="file" name="files" accept=".pdf,.csv,.tsv,.txt,.xlsx" required className="field" /></Field>
          <Button type="submit" size="sm">読み込んで確かめる</Button>
        </form>
      ) : (
        plan && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="min-w-0 flex-1">{batch.file} <span className="text-xs text-ink-3">(振込指定日 {fmtDate(plan.date)}・{plan.existing ? `記録済みの ${plan.no} に追記` : `${plan.no} として記録`})</span></span>
              <form action={discardTransferStatement}><input type="hidden" name="st" value={batch.id} /><Button type="submit" size="sm" variant="ghost">読み込んだ明細を消す</Button></form>
            </div>
            <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
              <Stat label="振込" value={`${plan.totals.count} 件`} sub={`振込金額 ${yen(plan.totals.amount)}`} />
              <Stat label="支払金額 (買掛金の消込額)" value={yen(plan.totals.pay)} sub={`先方負担の手数料 ${yen(plan.totals.feeTheirs)} を含む`} />
              <Stat label="手数料" value={yen(plan.totals.fee)} sub={`当方 ${yen(plan.totals.feeOurs)} · 先方 ${yen(plan.totals.feeTheirs)}`} />
              <Stat label="支払完了にできる行" value={`${plan.totals.matched} 件`} sub={`請求書 ${plan.totals.invoices} 枚 · 仕入先の決まらない行 ${plan.totals.supplierMissing} · 請求書の決まらない行 ${plan.totals.invoiceMissing}`} tone={plan.totals.supplierMissing ? "critical" : undefined} />
            </div>
            {plan.blocked && <Note tone="warn">記録できません: {plan.blocked}。</Note>}
            {plan.problems.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2">{plan.problems.slice(0, 40).map((p) => <li key={p}>{p}</li>)}</ul>}
            <form action={assignStatementSuppliers} className="space-y-2">
              <NoEnterSubmit />
              <input type="hidden" name="st" value={batch.id} />
              <div className="max-h-[36rem] overflow-y-auto">
                <Table minWidth="min-w-[1100px]">
                  <thead><tr><Th>No.</Th><Th>受取人</Th><Th>仕入先</Th><Th>口座</Th><Th>請求書</Th><Th align="right">支払金額</Th><Th align="right">振込金額</Th><Th align="right">手数料</Th><Th>状態</Th></tr></thead>
                  <tbody>
                    {plan.rows.map((r) => (
                      <Tr key={r.row.no}>
                        <Td>{r.row.no}</Td>
                        <Td>{r.row.kana}{r.row.kanji && <span className="block text-xs text-ink-3">{r.row.kanji}</span>}</Td>
                        <Td>
                          {r.state === "recorded" ? (
                            r.supplierName
                          ) : (
                            <Select name={`sup_${r.row.no}`} defaultValue={batch.assign?.[String(r.row.no)] ?? ""} className="max-w-[14rem]">
                              <option value="">{r.supplierName ? `${r.supplierName} (${MATCH_HOW_LABEL[r.how ?? "kana"]})` : r.candidates.length ? `候補 ${r.candidates.length} 社から選ぶ` : "仕入先を選ぶ"}</option>
                              {r.candidates.length > 0 && <optgroup label="候補">{r.candidates.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>}
                              <optgroup label={r.candidates.length ? "ほかの仕入先" : "仕入先"}>{suppliers.filter((s) => !r.candidates.some((c) => c.id === s.id)).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>
                            </Select>
                          )}
                          {r.codeAgrees && <span className="block text-[11px] text-good-ink">コード 1 も取引先コードと同じ</span>}
                        </Td>
                        <Td className="text-[11px] text-ink-2">{bankLabel(r.bank)}<span className="block">{r.bankFill === "fill" ? "仕入先に登録します" : r.bankFill === "same" ? "登録済みと同じ" : r.bankFill === "conflict" ? <span className="text-critical">登録済みの口座と違います (変えません)</span> : ""}</span></Td>
                        <Td className="text-[11px]">{r.purchaseIds.map((id) => <Link key={id} href={`/purchases/${id}`} className="mr-2 font-mono text-accent hover:underline">{db.purchases.find((p) => p.id === id)?.number ?? "-"}</Link>)}{r.offset || r.add ? <span className="block text-ink-3">相殺 {yen(r.offset)} · 加算 {yen(r.add)}</span> : null}</Td>
                        <Td align="right">{yen(r.row.pay)}</Td>
                        <Td align="right">{yen(r.row.amount)}</Td>
                        <Td align="right" className="text-xs">{yen(r.row.fee)} ({r.row.feeBearer === "theirs" ? "先方" : "当方"})</Td>
                        <Td><Badge tone={ROW_STATE_LABEL[r.state].tone} dot={false}>{ROW_STATE_LABEL[r.state].label}</Badge>{r.notes.map((n) => <span key={n} className="mt-0.5 block text-[11px] text-warn-ink">{n}</span>)}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </div>
              <Button type="submit" size="sm" variant="secondary">選んだ仕入先で照らし合わせ直す</Button>
            </form>
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
              <form action={applyTransferStatement} className="flex flex-wrap items-center gap-3" data-testid="statement-apply">
                <NoEnterSubmit />
                <input type="hidden" name="st" value={batch.id} />
                <input type="hidden" name="what" value="all" />
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" className="h-4 w-4" /> 内容を確かめました (振込指定日 {fmtDate(plan.date)} に支払完了にします)</label>
                <Button type="submit" disabled={Boolean(plan.blocked)}>総合振込として記録する</Button>
              </form>
              <form action={applyTransferStatement} className="flex flex-wrap items-center gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="st" value={batch.id} />
                <input type="hidden" name="what" value="banks" />
                <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="confirm" className="h-4 w-4" /> 確かめました</label>
                <Button type="submit" size="sm" variant="secondary">仕入先の空の口座・手数料だけを入れる</Button>
              </form>
            </div>
          </div>
        )
      )}
      {recorded.length > 0 && (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          <h3 className="text-sm font-semibold">明細から記録した総合振込</h3>
          {recorded.map((b) => {
            const open = b.rows.filter((r) => !r.purchaseIds.length).length;
            const isLinked = linked.has(`transfer_batch:${b.id}`);
            return (
              <div key={b.id} className="flex flex-wrap items-end gap-3 text-sm">
                <span className="min-w-0 flex-1">{b.no} · 振込指定日 {fmtDate(b.date)} · {b.count} 件 振込金額 {yen(b.total)} · 請求書 {b.rows.reduce((a, r) => a + r.purchaseIds.length, 0)} 枚{open ? ` · 請求書の決まらない行 ${open} 件` : ""} <span className="text-xs text-ink-3">({b.statement?.file} · {userName(b.statement?.recordedBy ?? b.by)} {fmtDateTime(b.statement?.recordedAt ?? b.at)}{isLinked ? " · 銀行の明細と照合済み" : ""})</span> <Link href="/payables?tab=transfer#batches" className="text-xs text-accent hover:underline">総合振込の一覧</Link></span>
                {can && !isLinked && (
                  <details>
                    <summary className="cursor-pointer text-xs text-critical">この記録を取り消す</summary>
                    <form action={undoTransferStatement} className="mt-1 flex flex-wrap items-end gap-2">
                      <NoEnterSubmit />
                      <input type="hidden" name="id" value={b.id} />
                      <Field label="理由"><Input name="reason" required maxLength={200} /></Field>
                      <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="confirm" className="h-4 w-4" /> 取り消します</label>
                      <Button type="submit" size="sm" variant="danger">取り消す</Button>
                    </form>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
