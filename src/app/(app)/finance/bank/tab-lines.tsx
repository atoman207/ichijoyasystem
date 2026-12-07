import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { yen } from "@/lib/format";
import { accountLabel, MANUAL_CATEGORIES, MANUAL_CATEGORY_LABEL, type BankAccount, type BankLine } from "@/lib/bank/lines";
import { BULK_MAX, confidenceOf, lineCandidates, manualChoices, payeeOf, type BulkPick, type MatchContext } from "@/lib/bank/match";
import { BANK_PURCHASE_METHODS } from "@/lib/bank/apply";
import { recordBankBulk, recordBankMatch } from "@/lib/actions/bank";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { nameScore } from "@/lib/statements/read";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyState, Field, Input, Note, Pager, Select, paginate } from "@/components/ui";
import { CandidateRow, LineHead, MatchedBox } from "./parts";

/** 入金の照合・出金の照合・合わない明細 (行ごとに一番の候補。「くわしく」で全部の候補と手で選ぶ欄) */
export function LinesTab({ db, ctx, lines, bulk, accounts, here, detailHref, selected, page, path, sp, empty }: {
  db: Database;
  ctx: MatchContext;
  lines: BankLine[];
  /** まとめて照合できる行 (入金の照合・出金の照合の画面) */
  bulk?: BulkPick[];
  accounts: BankAccount[];
  here: string;
  detailHref: (lineId: string) => string;
  selected?: string;
  page?: string;
  path: string;
  sp: Record<string, string | undefined>;
  empty: string;
}) {
  if (!lines.length) return <EmptyState title={empty} description="「明細の取込」で銀行の画面から保存した入出金明細のファイルを取り込みます。" />;
  const paged = paginate(lines, page, 50);
  const label = new Map(accounts.map((a) => [a.id, accountLabel(a)]));
  const many = accounts.length > 1;
  return (
    <div className="space-y-3">
      {bulk && bulk.length > 0 && <BulkCard bulk={bulk} back={here} label={label} many={many} />}
      {paged.items.map((l) => {
        const open = selected === l.id;
        const cands = l.match ? [] : lineCandidates(ctx, l, open ? 8 : 1);
        return (
          <Card key={l.id} id={`line-${l.id}`}>
            <div data-testid={`line-${l.id}`}>
              <LineHead l={l} account={many ? label.get(l.accountId) : undefined} />
              {l.match ? (
                <MatchedBox db={db} l={l} back={here} />
              ) : (
                <div className="mt-2 space-y-2">
                  {cands.length ? (
                    cands.map((c, i) => <CandidateRow key={c.key} db={db} l={l} c={c} back={open ? detailHref(l.id) : here} top={i === 0} />)
                  ) : (
                    <div className="text-xs text-ink-3">合いそうな記録が見つかりません。{open ? "下の欄から手で選ぶか、分類してください。" : ""}</div>
                  )}
                  {!open && <Link href={`${detailHref(l.id)}#line-${l.id}`} className="inline-block text-xs text-accent hover:underline">くわしく (ほかの候補・手で選ぶ)</Link>}
                  {open && <ManualForms ctx={ctx} l={l} back={detailHref(l.id)} />}
                </div>
              )}
            </div>
          </Card>
        );
      })}
      <Pager paged={paged} path={path} sp={sp} />
    </div>
  );
}

/**
 * 候補どおりにまとめて照合 (一番の候補が「確か」で、2 番目の候補と離れていて、注意・請求書のない残りがなく、ほかの行と同じ記録を使わない行)。
 * 印を外した行は照合しない。記録の前にサーバーで同じ候補かを確かめ直す
 */
function BulkCard({ bulk, back, label, many }: { bulk: BulkPick[]; back: string; label: Map<string, string>; many: boolean }) {
  const list = bulk.slice(0, BULK_MAX);
  const total = list.reduce((a, b) => a + b.line.amount, 0);
  return (
    <Card>
      <CardHeader title={`候補どおりにまとめて照合 (${list.length} 行 · ${yen(total)})`} description="一番の候補が「確か」で、ほかの候補と点数が離れていて、差額などの注意がない明細です。確かめて、違うものは印を外してください。照合はあとから理由をつけて取り消せます" />
      <form action={recordBankBulk} data-testid="bank-bulk">
        <NoEnterSubmit />
        <input type="hidden" name="returnTo" value={back} />
        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-subtle text-left text-xs text-ink-3">
              <tr>
                <th className="px-3 py-2">照合</th>
                <th className="px-3 py-2">明細</th>
                <th className="px-3 py-2 text-right">金額</th>
                <th className="px-3 py-2">候補</th>
              </tr>
            </thead>
            <tbody>
              {list.map((b) => {
                const conf = confidenceOf(b.cand.score);
                return (
                  <tr key={b.line.id} className="border-t border-line/60 align-top">
                    <td className="px-3 py-2">
                      <input type="checkbox" name="pick" value={`${b.line.id}|${b.cand.key}`} defaultChecked aria-label="この明細を照合する" className="h-4 w-4" />
                    </td>
                    <td className="px-3 py-2 text-xs">
                      <div className="tnum">{b.line.date}</div>
                      <div className="text-ink-2">{payeeOf(b.line) || b.line.description}</div>
                      {many && <div className="text-ink-3">{label.get(b.line.accountId)}</div>}
                    </td>
                    <td className="px-3 py-2 text-right text-xs tnum">{yen(b.line.amount)}</td>
                    <td className="px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={conf.tone}>{conf.label}</Badge>
                        <span className="font-medium">{b.cand.title}</span>
                      </div>
                      <div className="mt-0.5 text-ink-3">{b.cand.reasons.join("・")}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {bulk.length > BULK_MAX && <p className="mt-2 text-xs text-ink-3">一度に照合できるのは {BULK_MAX} 行までです。照合したあと、残りがここに並びます。</p>}
        <div className="mt-3 flex justify-end">
          <Button type="submit">印を付けた明細を候補どおりに照合する</Button>
        </div>
      </form>
    </Card>
  );
}

/** 手で選ぶ欄 (候補にないとき) */
function ManualForms({ ctx, l, back }: { ctx: MatchContext; l: BankLine; back: string }) {
  const choices = manualChoices(ctx);
  const payee = payeeOf(l);
  // 名前の近いもの・金額の近いものを先に (多すぎると選べないので 40 件まで)
  const rank = <T extends { label: string; amount?: number; remaining?: number }>(xs: T[]) =>
    xs
      .map((x) => ({ x, s: nameScore(payee, x.label) * 2 + ((x.remaining ?? x.amount) === l.amount ? 1 : 0) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 40)
      .map((v) => v.x);
  const hidden = (
    <>
      <NoEnterSubmit />
      <input type="hidden" name="line" value={l.id} />
      <input type="hidden" name="returnTo" value={back} />
    </>
  );
  return (
    <div className="mt-3 space-y-3 border-t border-line pt-3">
      {l.dir === "in" && (
        <>
          <Card>
            <CardHeader title="請求書を選んで入金を登録" description={`チェックした請求書に、通帳の入金 ${yen(l.amount)} を振込の入金として登録します (入金日 = 通帳の日付)。金額の合計を通帳の金額に合わせてください。お客様が差し引いて振り込んだ額は、下の「回収値引」「会費」に入れると請求書の残りを消し込みます`} />
            {choices.invoices.length ? (
              <form action={recordBankMatch} className="space-y-2">
                {hidden}
                <input type="hidden" name="action" value="payment" />
                <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {rank(choices.invoices).map((x) => (
                    <li key={x.id} className="flex flex-wrap items-center gap-2">
                      <label className="flex min-w-0 flex-1 items-center gap-2"><input type="checkbox" name="inv" value={x.id} /> <span className="min-w-0 break-words">{x.label}</span></label>
                      <Input name={`amt:${x.id}`} defaultValue={String(x.remaining)} inputMode="numeric" className="w-32" aria-label="入金額" />
                    </li>
                  ))}
                </ul>
                <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
                  <Field label="請求書のない額 (多く振り込まれた分など)"><Input name="rest" inputMode="numeric" placeholder="0" /></Field>
                  <Field label="メモ・理由" className="@xl:col-span-2"><Input name="note" /></Field>
                </div>
                <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2" data-testid="bank-deductions">
                  <Field label="回収値引 (お客様が差し引いた振込手数料)" hint="請求の残りより少なく振り込まれた分のうち振込手数料"><Input name="dedFee" inputMode="numeric" placeholder="例: 440" /></Field>
                  <Field label="会費 (安全協力会費などで差し引かれた分)" hint="振込手数料を超えて差し引かれた分"><Input name="dedDues" inputMode="numeric" placeholder="例: 495" /></Field>
                </div>
                <Button type="submit" size="sm">入金を登録</Button>
              </form>
            ) : (
              <Note>入金待ちの請求書はありません。</Note>
            )}
          </Card>
          {(choices.awaiting.length > 0 || choices.legacy.length > 0) && (
            <Card>
              <CardHeader title="カード・PayPay・商品券の入金待ちを選んで消込" description={`チェックした入金待ちの合計 − 通帳の入金 ${yen(l.amount)} = 手数料として記録します`} />
              <form action={recordBankMatch} className="space-y-2">
                {hidden}
                <input type="hidden" name="action" value="settle" />
                <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {choices.awaiting.slice(0, 200).map((x) => (
                    <li key={x.id}><label className="flex items-center gap-2"><input type="checkbox" name="pay" value={x.id} /> {x.label}</label></li>
                  ))}
                  {choices.legacy.slice(0, 200).map((x) => (
                    <li key={x.id}><label className="flex items-center gap-2"><input type="checkbox" name="lgc" value={x.id} /> {x.label}</label></li>
                  ))}
                </ul>
                <Field label="メモ"><Input name="note" /></Field>
                <Button type="submit" size="sm">まとめて消込</Button>
              </form>
            </Card>
          )}
        </>
      )}
      {l.dir === "out" && (
        <>
          <Card>
            <CardHeader title="仕入請求書を選んで支払完了" description="支払承認済み (支払待ち) の請求書だけを選べます。請求額と通帳の金額の差は振込手数料 (¥1,000 まで) として扱います。請求額より少なく払った・多く払ったときは「金額が合わないとき」で選びます" />
            {choices.purchases.length ? (
              <form action={recordBankMatch} className="space-y-2">
                {hidden}
                <input type="hidden" name="action" value="pay_purchase" />
                <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {rank(choices.purchases).map((x) => (
                    <li key={x.id}><label className="flex items-center gap-2"><input type="checkbox" name="purchase" value={x.id} /> {x.label}</label></li>
                  ))}
                </ul>
                <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
                  <Field label="支払方法">
                    <Select name="method" defaultValue="transfer">
                      {BANK_PURCHASE_METHODS.map((m) => <option key={m} value={m}>{PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
                    </Select>
                  </Field>
                  <Field label="金額が合わないとき">
                    <Select name="mode" defaultValue="">
                      <option value="">合わせる (差は振込手数料 ¥1,000 まで)</option>
                      <option value="partial">一部支払として記録 (残りは支払待ち)</option>
                      <option value="over">多い分を前払金として記録</option>
                    </Select>
                  </Field>
                  <Field label="メモ"><Input name="note" /></Field>
                </div>
                <Button type="submit" size="sm">支払完了にする</Button>
              </form>
            ) : (
              <Note>支払待ちの仕入請求書はありません。</Note>
            )}
          </Card>
          {choices.expenses.length > 0 && (
            <Card>
              <CardHeader title="振込で精算する経費を選んで精算済み" />
              <form action={recordBankMatch} className="space-y-2">
                {hidden}
                <input type="hidden" name="action" value="pay_expense" />
                <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
                  {rank(choices.expenses).map((x) => (
                    <li key={x.id}><label className="flex items-center gap-2"><input type="checkbox" name="expense" value={x.id} /> {x.label}</label></li>
                  ))}
                </ul>
                <Button type="submit" size="sm">精算済みにする</Button>
              </form>
            </Card>
          )}
        </>
      )}
      {l.dir === "out" && ctx.db.suppliers.length > 0 && (
        <Card>
          <CardHeader title="仕入先への前払金として記録" description={`請求書が届く前に払ったお金 (${yen(l.amount)}) を前払金として残します。請求書が届いたら、仕入先の画面の「前払金」で請求書に充当します`} />
          <form action={recordBankMatch} className="grid grid-cols-1 gap-2 @xl:grid-cols-4">
            {hidden}
            <input type="hidden" name="action" value="prepay" />
            <Field label="仕入先" className="@xl:col-span-2">
              <Select name="supplier" defaultValue={rank(ctx.db.suppliers.filter((s) => s.active !== false).map((s) => ({ id: s.id, label: s.name })))[0]?.id ?? ""} required>
                {[...ctx.db.suppliers].filter((s) => s.active !== false).sort((a, b) => (a.kana ?? a.name).localeCompare(b.kana ?? b.name, "ja")).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="店舗 (会計データの部門)">
              <Select name="store" defaultValue={ctx.db.stores.find((s) => s.kind === "hq")?.id ?? ""}>
                {ctx.db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="支払方法">
              <Select name="method" defaultValue="transfer">
                {BANK_PURCHASE_METHODS.map((m) => <option key={m} value={m}>{PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
              </Select>
            </Field>
            <Field label="内容 (何のための支払か)" className="@xl:col-span-3"><Input name="note" placeholder="例: 工事の着手金" /></Field>
            <div className="flex items-end"><Button type="submit" size="sm" variant="secondary">前払金として記録</Button></div>
          </form>
        </Card>
      )}
      <Card>
        <CardHeader title="分類する" description="記録のない入出金 (利息・口座間の振替・振込手数料・借入の返済・税金など) は区分を選んで照合済みにします" />
        <form action={recordBankMatch} className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
          {hidden}
          <input type="hidden" name="action" value="classify" />
          <Field label="区分">
            <Select name="category" defaultValue={MANUAL_CATEGORIES[l.dir][0]}>
              {MANUAL_CATEGORIES[l.dir].map((c) => <option key={c} value={c}>{MANUAL_CATEGORY_LABEL[c]}</option>)}
            </Select>
          </Field>
          <Field label="内容 (「その他」は必ず)" className="@xl:col-span-2"><Input name="note" /></Field>
          <div><Button type="submit" size="sm" variant="secondary">分類する</Button></div>
        </form>
      </Card>
    </div>
  );
}
