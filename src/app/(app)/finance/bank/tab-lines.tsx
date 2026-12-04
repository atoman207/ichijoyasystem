import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { yen } from "@/lib/format";
import { accountLabel, MANUAL_CATEGORIES, MANUAL_CATEGORY_LABEL, type BankAccount, type BankLine } from "@/lib/bank/lines";
import { lineCandidates, manualChoices, payeeOf, type MatchContext } from "@/lib/bank/match";
import { BANK_PURCHASE_METHODS } from "@/lib/bank/apply";
import { recordBankMatch } from "@/lib/actions/bank";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { nameScore } from "@/lib/statements/read";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Button, Card, CardHeader, EmptyState, Field, Input, Note, Pager, Select, paginate } from "@/components/ui";
import { CandidateRow, LineHead, MatchedBox } from "./parts";

/** 入金の照合・出金の照合・合わない明細 (行ごとに一番の候補。「くわしく」で全部の候補と手で選ぶ欄) */
export function LinesTab({ db, ctx, lines, accounts, here, detailHref, selected, page, path, sp, empty }: {
  db: Database;
  ctx: MatchContext;
  lines: BankLine[];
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
            <CardHeader title="請求書を選んで入金を登録" description={`チェックした請求書に、通帳の入金 ${yen(l.amount)} を振込の入金として登録します (入金日 = 通帳の日付)。金額の合計を通帳の金額に合わせてください`} />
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
                <Button type="submit" size="sm">入金を登録</Button>
              </form>
            ) : (
              <Note>入金待ちの請求書はありません。</Note>
            )}
          </Card>
          {choices.awaiting.length > 0 && (
            <Card>
              <CardHeader title="カード・PayPay・商品券の入金待ちを選んで消込" description={`チェックした入金待ちの合計 − 通帳の入金 ${yen(l.amount)} = 手数料として記録します`} />
              <form action={recordBankMatch} className="space-y-2">
                {hidden}
                <input type="hidden" name="action" value="settle" />
                <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {choices.awaiting.slice(0, 200).map((x) => (
                    <li key={x.id}><label className="flex items-center gap-2"><input type="checkbox" name="pay" value={x.id} /> {x.label}</label></li>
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
            <CardHeader title="仕入請求書を選んで支払完了" description="支払承認済み (支払待ち) の請求書だけを選べます。請求額と通帳の金額の差は振込手数料 (¥1,000 まで) として扱います" />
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
                  <Field label="メモ" className="@xl:col-span-2"><Input name="note" /></Field>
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
