import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { Card, CardHeader, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { canConfirmCashDeposit } from "@/lib/auth/permissions";
import { awaitsDeposit } from "@/lib/payment-status";
import { confirmCashDeposits } from "@/lib/actions/payments";
import { bookStartOf, cashBalance, inBook, signed } from "@/lib/cashbook";
import { cashCountsOf, countVerdict, latestCount } from "@/lib/cash-count";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { CashCountForm } from "./CashCountForm";

/**
 * 現金出納帳の画面の追加の欄 (お客様のご要望 2026-11-29「■1 現金の入金処理と金種管理」)
 * - 店舗での確認待ちの現金: 現場で受け取った現金 (入金は記録済み・現金出納帳はまだ)。店舗に持ち帰って数えたら「確認して記帳」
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
      <Card id="held-cash" className="@4xl:col-span-2">
        <CardHeader
          title={`店舗での確認待ちの現金${held.length ? ` (${held.length} 件 ${yen(heldTotal)})` : ""}`}
          description="現場で受け取り、入金は記録したが、まだ店舗で確認していない現金。持ち帰った現金を数えて「確認して記帳」すると、確認した日に現金出納帳へ記帳します (1 件の入金につき 1 回だけ)"
        />
        {held.length === 0 ? (
          <p className="text-sm text-ink-3">確認待ちの現金はありません。</p>
        ) : (
          <form action={confirmCashDeposits} className="space-y-2" data-testid="held-cash-form">
            <input type="hidden" name="returnTo" value={`${returnTo}#held-cash`} />
            <ul className="divide-y divide-line rounded-lg border border-line text-sm">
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
                <PendingButton type="submit" className={buttonClass("primary", "sm")}>
                  選んだ現金を確認して記帳
                </PendingButton>
              </div>
            )}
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
        <CashCountForm storeId={storeId} today={today} returnTo={returnTo} deltas={deltas} initial={last?.counts ?? {}} heldTotal={heldTotal} />
      </Card>
    </div>
  );
}
