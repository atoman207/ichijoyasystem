import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { Card, CardHeader, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { canConfirmCashDeposit } from "@/lib/auth/permissions";
import { awaitsDeposit } from "@/lib/payment-status";
import { confirmCashDeposits, postCashReceipts } from "@/lib/actions/payments";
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
  const expectedTotal = expected.reduce((a, e) => a + e.amount, 0);
  const last = latestCount(cashCountsOf(db.settings), storeId, today);
  const book = cashBalance(db.cashEntries, storeId, today);
  // 日ごとの増減 (金種表の画面で、数えた日までの帳簿の残高をその場で出す。cashBalance と同じく繰越の日より前の記帳は数えない)
  const start = bookStartOf(db.cashEntries, storeId);
  const byDay = new Map<string, number>();
  for (const c of db.cashEntries) if (c.storeId === storeId && inBook(c, start)) byDay.set(c.date, (byDay.get(c.date) ?? 0) + signed(c));
  const deltas = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lastVerdict = last ? countVerdict(last.total, last.book) : undefined;
  return (
    <div className="mb-4 grid grid-cols-1 gap-4 @4xl:grid-cols-5">
      <Card id="cash-expected" className="@4xl:col-span-2">
        <CardHeader
          title={`現金の入金予定${expected.length ? ` (${expected.length} 件 ${yen(expectedTotal)})` : ""}`}
          description="現金払いの予定・領収書を発行した現金は、まだ入金予定です。お預かりした現金を確かめて「記帳して入金を確定」を押すと、現金出納帳に記帳し、入金が確定して売掛金が消し込まれます (1 件 1 行)"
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
          <form action={postCashReceipts} className="space-y-2" data-testid="cash-expected-form">
            <input type="hidden" name="returnTo" value={`${returnTo}#cash-expected`} />
            <ul className="divide-y divide-line rounded-lg border border-line text-sm">
              {expected.map((e) => {
                const customer = db.customers.find((c) => c.id === e.customerId)?.name ?? "";
                return (
                  <li key={e.invoiceId} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2" data-testid="cash-expected-row">
                    {canConfirm && <input type="checkbox" name="invoiceId" value={e.invoiceId} aria-label={`${e.number} の現金を記帳する`} />}
                    <div className="min-w-0 flex-1">
                      <Link href={`/invoices/${e.invoiceId}`} className="font-medium text-ink hover:underline">
                        {customer} 様 <span className="text-xs font-normal text-ink-3">{e.number}</span>
                      </Link>
                      <div className="text-[11px] text-ink-3">
                        {e.basis === "receipt" ? (
                          <span className="text-warn-ink">
                            領収書を発行済み ({e.receipts.map((r) => `${r.number} ${fmtDate(r.issueDate)}・${name(r.createdBy)}`).join(" / ")})
                          </span>
                        ) : (
                          <span>現金払いの予定 (領収書はまだ)</span>
                        )}
                        {e.remaining !== e.amount && ` · 請求の残り ${yen(e.remaining)}`}
                      </div>
                    </div>
                    {canConfirm ? (
                      <label className="flex items-center gap-1 text-xs text-ink-3">
                        受け取った額
                        <input name={`amount:${e.invoiceId}`} inputMode="numeric" defaultValue={e.amount} className="field w-28 text-right tnum" aria-label={`${e.number} の受け取った額`} />
                      </label>
                    ) : (
                      <span className="font-semibold tnum">{yen(e.amount)}</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {canConfirm && (
              <div className="flex flex-wrap items-end gap-2">
                <label className="block">
                  <span className="label">記帳の日 (現金を受け取った日)</span>
                  <input type="date" name="date" defaultValue={today} max={today} className="field w-auto" />
                </label>
                <PendingButton type="submit" className={buttonClass("primary", "sm")}>
                  選んだ現金を記帳して入金を確定
                </PendingButton>
              </div>
            )}
            <p className="text-[11px] leading-relaxed text-ink-3">
              受け取った分だけ選びます (後日集金・集金できなかった分はそのまま残ります)。一部だけ受け取ったときは額を直してください。カード・振込などに変わったときは、請求書の画面の「入金を登録」でその方法を登録すると、この一覧から消えます
              (領収書を発行済みなら、領収書の内訳も直してください)。
            </p>
          </form>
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
        <CashCountForm storeId={storeId} today={today} returnTo={returnTo} deltas={deltas} initial={last?.counts ?? {}} heldTotal={heldTotal + expected.filter((e) => e.basis === "receipt").reduce((a, e) => a + e.amount, 0)} />
      </Card>
    </div>
  );
}
