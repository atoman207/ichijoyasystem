import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { Card, CardHeader, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { canConfirmCashDeposit, canSettleExpense, canViewExpense } from "@/lib/auth/permissions";
import { cashExpensesFor } from "@/lib/expense-cash";
import { settleCashExpenses } from "@/lib/actions/expenses";
import { awaitsDeposit } from "@/lib/payment-status";
import { confirmCashDeposits } from "@/lib/actions/payments";
import { CashExpectedForm } from "./CashExpectedForm";
import { accountingSettings } from "@/lib/accounting";
import { expectedCash } from "@/lib/cash-expected";
import { bookStartOf, cashBalance, inBook, signed } from "@/lib/cashbook";
import { cashCountsOf, countVerdict, latestCount } from "@/lib/cash-count";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { CashCountForm } from "./CashCountForm";

/**
 * 現金出納帳の画面の追加の欄 (お客様のご要望 2026-11-29「■1 現金の入金処理と金種管理」)
 * - 現金の入金予定 (お客様のご要望 2026-12-02「■2」): 現金払いの予定・領収書を発行した現金。お預かりした現金を「記帳して入金を確定」すると、
 *   入金の記録 + 現金出納帳の行を作り、売掛金を消し込む。以前の「現場で受け取った」現金 (入金は記録済み・現金出納帳はまだ) が残っていれば上に出す
 * - 金種表: 手元の現金を金種ごとに数え、帳簿の残高と比べる
 */
export function CashExtras({ db, user, storeId, today, returnTo }: { db: Database; user: User; storeId: StoreId; today: string; returnTo: string }) {
  const name = (id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  const held = db.payments
    .filter((p) => awaitsDeposit(p) && invById.get(p.invoiceId)?.storeId === storeId)
    .sort((a, b) => a.date.localeCompare(b.date));
  const heldTotal = held.reduce((a, p) => a + p.amount, 0);
  const canConfirm = canConfirmCashDeposit(user, storeId);
  // 現金の入金予定 (現金払いの予定・領収書を発行した現金。記帳すると入金確定 = src/lib/cash-expected.ts)
  const expected = expectedCash(db, storeId);
  const acc = accountingSettings(db);
  const expectedTotal = expected.reduce((a, e) => a + e.amount, 0);
  const last = latestCount(cashCountsOf(db.settings), storeId, today);
  const book = cashBalance(db.cashEntries, storeId, today);
  // 日ごとの増減 (金種表の画面で、数えた日までの帳簿の残高をその場で出す。cashBalance と同じく繰越の日より前の記帳は数えない)
  const start = bookStartOf(db.cashEntries, storeId);
  const byDay = new Map<string, number>();
  for (const c of db.cashEntries) if (c.storeId === storeId && inBook(c, start)) byDay.set(c.date, (byDay.get(c.date) ?? 0) + signed(c));
  const deltas = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lastVerdict = last ? countVerdict(last.total, last.book) : undefined;
  // 現金で精算する経費 (お客様のご要望 2026-12-10「経費精算と現金出納帳の連携」: 経費精算で登録した内容をそのまま現金出納帳に記帳する)
  const exp = cashExpensesFor(db, storeId);
  const canSettle = exp.ready.filter((e) => canSettleExpense(user, e));
  const storeName = (id: string) => db.stores.find((s) => s.id === id)?.shortName ?? id;
  return (
    <div className="mb-4 grid grid-cols-1 gap-4 @4xl:grid-cols-5">
      {(exp.ready.length > 0 || exp.waiting.length > 0) && (
        <Card id="cash-expenses" className="@4xl:col-span-5">
          <CardHeader
            title={`現金で精算する経費${exp.ready.length ? ` (精算待ち ${exp.ready.length} 件 ${yen(exp.ready.reduce((a, e) => a + e.amount, 0))})` : ""}`}
            description="経費精算で支払方法を「現金」、現金で精算する店舗をこの店舗にして登録した経費です。現金を渡したら選んで「精算して記帳」を押すと、経費の内容がそのまま現金出納帳に出金として記帳されます (同じ出金を手で記帳しないでください)。法人カード・振込の経費はここに出ません"
          />
          {exp.ready.length > 0 && (
            <form action={settleCashExpenses} className="space-y-2" data-testid="cash-expenses-form">
              <NoEnterSubmit />
              <input type="hidden" name="storeId" value={storeId} />
              <input type="hidden" name="returnTo" value={`${returnTo}#cash-expenses`} />
              <ul className="divide-y divide-line rounded-lg border border-line text-sm">
                {exp.ready.map((e) => {
                  const ok = canSettle.includes(e);
                  return (
                    <li key={e.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="cash-expense-row">
                      {ok && <input type="checkbox" name="expenseId" value={e.id} aria-label={`${e.number} を精算する`} />}
                      <span className="text-xs tnum text-ink-2">{fmtDate(e.date)}</span>
                      {canViewExpense(user, e) ? (
                        <Link href={`/expenses/${e.id}`} className="font-mono text-[11px] text-accent hover:underline">{e.number}</Link>
                      ) : (
                        <span className="font-mono text-[11px] text-ink-3">{e.number}</span>
                      )}
                      <span className="min-w-0 flex-1">
                        {e.vendor} <span className="text-xs text-ink-3">{e.account}{e.description ? ` · ${e.description}` : ""}</span>
                        <span className="block text-[11px] text-ink-3">申請 {name(e.submittedBy)}{e.storeId !== storeId ? ` · 経費の店舗 ${storeName(e.storeId)}` : ""}</span>
                      </span>
                      <span className="font-semibold tnum">{yen(e.amount)}</span>
                    </li>
                  );
                })}
              </ul>
              {canSettle.length > 0 ? (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="block">
                    <span className="label">精算日 (現金を渡した日)</span>
                    <input type="date" name="paidAt" defaultValue={today} max={today} className="field w-auto" />
                  </label>
                  <PendingButton type="submit" className={buttonClass("primary", "sm")}>
                    選んだ経費を精算して記帳
                  </PendingButton>
                </div>
              ) : (
                <p className="text-xs text-ink-3">精算はこの店舗の社員・本部・管理者が行います。</p>
              )}
            </form>
          )}
          {exp.waiting.length > 0 && (
            <div className={exp.ready.length ? "mt-3" : ""}>
              <div className="mb-1 text-xs font-medium text-ink-2">承認待ち ({exp.waiting.length} 件 {yen(exp.waiting.reduce((a, e) => a + e.amount, 0))}) · 承認されると上に出て、精算できます</div>
              <ul className="divide-y divide-line rounded-lg border border-line bg-subtle text-sm" data-testid="cash-expense-waiting">
                {exp.waiting.map((e) => (
                  <li key={e.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-ink-2">
                    <span className="text-xs tnum">{fmtDate(e.date)}</span>
                    <span className="font-mono text-[11px] text-ink-3">{e.number}</span>
                    <span className="min-w-0 flex-1">{e.vendor} <span className="text-xs text-ink-3">{e.account} · 申請 {name(e.submittedBy)}</span></span>
                    <span className="tnum">{yen(e.amount)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}
      <Card id="cash-expected" className="@4xl:col-span-2">
        <CardHeader
          title={`現金の入金予定${expected.length ? ` (${expected.length} 件 ${yen(expectedTotal)})` : ""}`}
          description="現金払いの予定・領収書を発行した現金と商品券は、まだ入金予定です。お預かりした現金・商品券を確かめて記帳すると、入金が確定して売掛金が消し込まれます (商品券もここで一緒に記帳します)"
        />
        <ol className="mb-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-ink-3" aria-label="現金の入金の流れ">
          <li className="rounded bg-subtle px-1.5 py-0.5">① 売上確定・請求書発行</li>
          <li aria-hidden>→</li>
          <li className="rounded bg-subtle px-1.5 py-0.5">② 領収書を発行 (入金予定)</li>
          <li aria-hidden>→</li>
          <li className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-accent">③ 現金出納帳に記帳 = 入金確定・売掛金の消込</li>
        </ol>
        {held.length > 0 && (
          <form action={confirmCashDeposits} className="mb-3 space-y-2 rounded-lg border border-warn/40 bg-warn-soft/40 p-2" data-testid="held-cash-form">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={`${returnTo}#cash-expected`} />
            <p className="text-xs text-warn-ink">以前の方法で「現場で受け取った」と記録した現金 ({held.length} 件 {yen(heldTotal)})。店舗で確かめて記帳してください。</p>
            <ul className="divide-y divide-line rounded-lg border border-line bg-surface text-sm">
              {held.map((p) => {
                const inv = invById.get(p.invoiceId)!;
                const customer = db.customers.find((c) => c.id === inv.customerId)?.name ?? "";
                return (
                  <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    {canConfirm && <input type="checkbox" name="paymentId" value={p.id} defaultChecked aria-label={`${inv.number} を確認する`} />}
                    <span className="tnum text-ink-2">{fmtDate(p.date)}</span>
                    <Link href={`/invoices/${inv.id}`} className="font-medium text-ink hover:underline">
                      {customer} 様 <span className="text-xs font-normal text-ink-3">{inv.number}</span>
                    </Link>
                    <span className="text-xs text-warn-ink">{name(p.heldBy)}さんが預かり中</span>
                    <span className="ml-auto font-semibold tnum">{yen(p.amount)}</span>
                  </li>
                );
              })}
            </ul>
            {canConfirm && (
              <div className="flex flex-wrap items-end gap-2">
                <label className="block">
                  <span className="label">店舗で確認した日</span>
                  <input type="date" name="date" defaultValue={today} className="field w-auto" />
                </label>
                <PendingButton type="submit" className={buttonClass("secondary", "sm")}>
                  選んだ現金を確認して記帳
                </PendingButton>
              </div>
            )}
          </form>
        )}
        {expected.length === 0 ? (
          <p className="text-sm text-ink-3">入金予定の現金はありません。</p>
        ) : (
          <CashExpectedForm
            today={today}
            returnTo={`${returnTo}#cash-expected`}
            canPost={canConfirm}
            accounts={{ voucher: acc.voucherOwn, voucherWait: acc.voucherReceivable, premiumOwn: acc.voucherPremium, receivable: acc.receivable }}
            rows={expected.map((e) => ({
              invoiceId: e.invoiceId,
              number: e.number,
              customer: db.customers.find((c) => c.id === e.customerId)?.name ?? "",
              basis: e.basis,
              basisText: e.basis === "receipt" ? `領収書を発行済み (${e.receipts.map((r) => `${r.number} ${fmtDate(r.issueDate)}・${name(r.createdBy)}`).join(" / ")})` : e.amount > 0 ? "現金払いの予定 (領収書はまだ)" : "商品券払いの予定 (領収書はまだ)",
              amount: e.amount,
              remaining: e.remaining,
              others: e.others,
              voucher: e.voucher,
            }))}
          />
        )}
      </Card>

      <Card id="cash-count" className="@container @4xl:col-span-3">
        <CardHeader title="金種表 (手元の現金を数える)" description={`金種ごとの枚数を入れると合計を出し、帳簿の残高 (今日まで ${yen(book)}) と比べます。記録しても帳簿は変わりません`} />
        {last && lastVerdict && (
          <div className={`mb-3 rounded-lg border px-3 py-2 ${lastVerdict.state === "match" ? "border-good/50 bg-good-soft text-good-ink" : "border-critical/50 bg-critical-soft text-critical-ink"}`} data-testid="cash-count-last">
            <div className="text-xs">
              前回の記録 {fmtDate(last.date)} ({name(last.by)} {fmtDateTime(last.at)}): 数えた現金 {yen(last.total)} / 帳簿 {yen(last.book)}
            </div>
            <div className="text-base font-bold tnum">{lastVerdict.state === "match" ? "一致" : `不一致 · 差額 ${lastVerdict.diff > 0 ? "+" : "−"}${yen(Math.abs(lastVerdict.diff))} (現金が${lastVerdict.diff > 0 ? "多い" : "少ない"})`}</div>
          </div>
        )}
        {/* key = 店舗: 店舗・月を切り替えても画面の中の移動なので、入れかけの枚数・数えた日が前の店舗のまま残り、
            ほかの店舗の枚数が出ていた (お客様のご連絡 2026-12-10「金種の数字が他店反映？」)。店舗が変われば欄を作り直す */}
        <CashCountForm key={storeId} storeId={storeId} today={today} returnTo={returnTo} deltas={deltas} initial={last?.counts ?? {}} heldTotal={heldTotal + expected.filter((e) => e.basis === "receipt").reduce((a, e) => a + e.amount, 0)} />
      </Card>
    </div>
  );
}
