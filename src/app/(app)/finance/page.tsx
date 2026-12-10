import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageCashless, canOpenEvidence, canSettlePayments, canPay, canRegisterPurchase, canViewExpense, canViewPayables, canViewPurchase, canViewReceivables, scopeByStore } from "@/lib/auth/permissions";
import { ReceivablesTab } from "./tab-ar";
import { MonthlyTab } from "./tab-monthly";
import { SettleBulk } from "@/components/finance/SettleBulk";
import { UNCOLLECTED_LABEL, awaitsSettlement, uncollectedAmount, uncollectedKind, type UncollectedKind } from "@/lib/payment-status";
import { batchCount, batchDeposit, batchGrossAll, settlementsOf, uncollectedAsOf } from "@/lib/settlements";
import { cancelSettlement } from "@/lib/actions/payments";
import { PayablesTab } from "./tab-ap";
import { customerName, supplierName, userName } from "@/lib/db/queries";
import { addDays, fmtDate, toDateKey, yen } from "@/lib/format";
import { EXPENSE_METHOD_LABEL, PAYMENT_METHOD_LABEL, PURCHASE_STATUS } from "@/lib/constants";
import { isOpenPurchase, payDateOf } from "@/lib/suppliers";
import { Badge, EmptyRow, Flash, LinkButton, LinkTabs, PageHeader, Stat, StatusBadge, StoreTag, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { expenseCashStore } from "@/lib/expense-cash";

/** 入出金の予定: 未入金 (お客様からの入金待ち) と支払待ち (仕入の支払・経費の精算) の一覧 */
export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const today = toDateKey(new Date());
  const week = addDays(today, 7);
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  const showPayables = canRegisterPurchase(user) || canPay(user);
  // 売掛一覧・買掛一覧 (基準日の残高。税理士事務所へ渡す一覧と CSV。src/lib/ar-ap.ts)
  const showAr = canViewReceivables(user);
  const showAp = canViewPayables(user);
  const tab = sp.tab === "payables" && showPayables ? "payables" : sp.tab === "settlement" ? "settlement" : sp.tab === "ar" && showAr ? "ar" : sp.tab === "monthly" && showAr ? "monthly" : sp.tab === "ap" && showAp ? "ap" : "receivables";

  // 未入金
  const unpaid = scopeByStore(user, db.invoices)
    .filter((i) => i.status === "issued" || i.status === "partially_paid" || i.status === "overdue")
    .map((i) => ({ i, remaining: i.total - i.paidAmount, overdue: i.dueDate < today, next: i.expectedDate ?? i.dueDate }))
    .filter((r) => r.remaining > 0)
    .sort((a, b) => a.next.localeCompare(b.next));
  const expectedWeek = unpaid.filter((r) => r.i.expectedDate && r.i.expectedDate <= week);
  // 決済会社からの入金待ち (カード・PayPay) と、自治体などの商品券の換金待ち (src/lib/payment-status.ts)
  const settlements = db.payments
    .filter((p) => awaitsSettlement(p))
    .map((p) => ({ p, inv: db.invoices.find((i) => i.id === p.invoiceId) }))
    .filter((r): r is { p: typeof r.p; inv: NonNullable<typeof r.inv> } => Boolean(r.inv) && scopeByStore(user, [r.inv!]).length > 0)
    .sort((a, b) => a.p.date.localeCompare(b.p.date));
  // 未収入金の残高 (種類ごと) と、銀行への入金の記録 (お客様のご要望 2026-12-02「■6」)
  const inMyStores = (id: string) => scopeByStore(user, [{ storeId: id }]).length > 0;
  const uncollected = uncollectedAsOf(db, today, inMyStores);
  const batches = settlementsOf(db.settings).filter((b) => b.storeIds.some(inMyStores)).sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at)).slice(0, 30);
  // 支払待ち
  const purchases = db.purchases.filter((p) => canViewPurchase(user, p) && isOpenPurchase(p) && p.status !== "disputed").sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)));
  const expenses = scopeByStore(user, db.expenses).filter((e) => e.status === "approved" && canViewExpense(user, e)).sort((a, b) => a.date.localeCompare(b.date));
  const approvedPurchases = purchases.filter((p) => p.status === "approved");
  const base = "/finance";

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="入出金の予定" description="お客様からの未入金 (入金予定日・支払期限の順) と、仕入の支払・経費の精算の支払待ちをまとめて確認します。売掛一覧・買掛一覧は基準日の残高 (税理士事務所へ渡す一覧と CSV) です" actions={<>{showAr && <LinkButton href="/finance/month">月末の確認と月次の資料</LinkButton>}{canOpenEvidence(user) && <LinkButton href="/finance/evidence" variant="ghost">証憑</LinkButton>}{showAp && <LinkButton href="/payables" variant="secondary">支払の管理</LinkButton>}</>} />
      <div className="mb-6 grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="未入金 (売掛金残高)" value={yen(unpaid.reduce((a, r) => a + r.remaining, 0))} sub={`${unpaid.length} 件`} href={`${base}?tab=receivables`} />
        <Stat label="支払期限を過ぎた未入金" value={yen(unpaid.filter((r) => r.overdue).reduce((a, r) => a + r.remaining, 0))} sub={`${unpaid.filter((r) => r.overdue).length} 件 · 督促が必要`} tone={unpaid.some((r) => r.overdue) ? "critical" : undefined} />
        <Stat label="7 日以内の入金予定" value={yen(expectedWeek.reduce((a, r) => a + (r.i.expectedAmount ?? r.remaining), 0))} sub={`${expectedWeek.length} 件`} />
        {showPayables ? (
          <Stat label="支払待ち (承認済み)" value={yen(approvedPurchases.reduce((a, p) => a + p.amount, 0) + expenses.reduce((a, e) => a + e.amount, 0))} sub={`仕入 ${approvedPurchases.length} 件 · 経費 ${expenses.length} 件`} href={`${base}?tab=payables`} tone={approvedPurchases.some((p) => payDateOf(p) < today) ? "warn" : undefined} />
        ) : (
          <Stat label="精算待ちの経費" value={yen(expenses.reduce((a, e) => a + e.amount, 0))} sub={`${expenses.length} 件`} />
        )}
      </div>
      <LinkTabs
        current={`${base}?tab=${tab}`}
        items={[
          { href: `${base}?tab=receivables`, label: "未入金", count: unpaid.length },
          { href: `${base}?tab=settlement`, label: "決済会社・商品券の入金待ち (消込)", count: settlements.length },
          ...(showPayables ? [{ href: `${base}?tab=payables`, label: "支払待ち・支払依頼中", count: purchases.length + expenses.length }] : []),
          ...(showAr ? [{ href: `${base}?tab=ar`, label: "売掛一覧 (基準日)" }] : []),
          ...(showAr ? [{ href: `${base}?tab=monthly`, label: "月次の売掛・未収入金" }] : []),
          ...(showAp ? [{ href: `${base}?tab=ap`, label: "買掛一覧 (基準日)" }] : []),
        ]}
      />

      {tab === "ar" && <ReceivablesTab db={db} user={user} sp={sp} />}
      {tab === "monthly" && <MonthlyTab db={db} user={user} sp={sp} />}
      {tab === "ap" && <PayablesTab db={db} user={user} sp={sp} />}

      {tab === "receivables" && (
        <Table minWidth="min-w-[860px]">
          <thead>
            <tr>
              <Th>入金予定日 / 支払期限</Th>
              <Th>請求番号</Th>
              <Th>お客様</Th>
              <Th>店舗</Th>
              <Th align="right">請求額</Th>
              <Th align="right">残高</Th>
              <Th align="right">入金予定額</Th>
              <Th>メモ</Th>
            </tr>
          </thead>
          <tbody>
            {unpaid.length === 0 && <EmptyRow colSpan={8}>未入金の請求書はありません</EmptyRow>}
            {unpaid.map(({ i, remaining, overdue }) => (
              <Tr key={i.id}>
                <Td className="text-xs tnum">
                  {i.expectedDate ? <span className={i.expectedDate < today ? "font-medium text-warn-ink" : "font-medium text-ink"}>予定 {fmtDate(i.expectedDate)}</span> : <span className="text-ink-3">予定なし</span>}
                  <div className={overdue ? "font-medium text-critical" : "text-ink-3"}>期限 {fmtDate(i.dueDate)}{overdue ? " (超過)" : ""}</div>
                </Td>
                <Td className="font-mono text-xs"><Link href={`/invoices/${i.id}`} className="text-accent hover:underline">{i.number}</Link></Td>
                <Td><Link href={`/customers/${i.customerId}`} className="hover:text-accent">{customerName(i.customerId)}</Link></Td>
                <Td><StoreTag store={storeMap.get(i.storeId)} short /></Td>
                <Td align="right">{yen(i.total)}</Td>
                <Td align="right" className="font-medium">{yen(remaining)}</Td>
                <Td align="right">{i.expectedDate ? yen(i.expectedAmount ?? remaining) : "-"}</Td>
                <Td className="text-xs text-ink-2">{i.expectedNote ?? ""}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}

      {tab === "settlement" && (
        <>
          <p className="mb-3 text-xs text-ink-2">お客様の支払いは済み、あとで銀行口座に入金されるもの (未収入金) です。決済会社 (カード・電子決済) からの振込・商品券の換金・商品券のプレミアム分の入金を、通帳の 1 回の入金ごとにまとめて消し込みます。支払明細の対象の入金を選び、実際に通帳に入った金額を入れると、差額を支払手数料などとして記録します。消し込むまでは「入金待ち」のままで、入金済みにはなりません。</p>
          {canManageCashless(user) && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-accent/30 bg-accent-soft/40 px-3 py-2 text-xs text-ink-2">
              <span className="min-w-0 flex-1">PayPay・カード (タイムズペイ) の明細を取り込むと、決済と入金の記録を照合し、銀行への入金ごとに手数料を確かめて消し込めます。</span>
              <LinkButton href="/finance/cashless" size="sm">PayPay・カードの照合</LinkButton>
            </div>
          )}
          <div className="mb-4 grid grid-cols-2 gap-3 @3xl:grid-cols-5" data-testid="uncollected-stats">
            <Stat label="未収入金の残高" value={yen(uncollected.total)} sub={`${uncollected.items.length} 件`} />
            {(Object.keys(UNCOLLECTED_LABEL) as UncollectedKind[]).map((k) => (
              <Stat key={k} label={UNCOLLECTED_LABEL[k]} value={yen(uncollected.byKind[k].amount)} sub={`${uncollected.byKind[k].count} 件`} />
            ))}
          </div>
          <SettleBulk
            today={today}
            returnTo={`${base}?tab=settlement`}
            rows={settlements.map(({ p, inv }) => ({
              id: p.id,
              date: p.date,
              invoiceId: inv.id,
              invoiceNumber: inv.number,
              customer: customerName(inv.customerId),
              store: storeMap.get(inv.storeId)?.shortName ?? inv.storeId,
              method: uncollectedKind(p) ?? "card",
              methodLabel: uncollectedKind(p) === "premium" ? "商品券のプレミアム分" : p.method === "voucher" ? `商品券${p.voucher?.issuer ? ` (${p.voucher.issuer})` : ""}` : PAYMENT_METHOD_LABEL[p.method],
              amount: uncollectedAmount(p),
              canSettle: canSettlePayments(user, inv.storeId),
            }))}
          />
          <h2 className="mb-2 mt-6 text-sm font-semibold text-ink">銀行への入金の記録 (最近 30 件)</h2>
          <Table minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>通帳に入った日</Th>
                <Th>種類</Th>
                <Th align="right">入金の対象額</Th>
                <Th align="right">支払手数料など</Th>
                <Th align="right">実際の銀行入金額</Th>
                <Th>記録</Th>
              </tr>
            </thead>
            <tbody>
              {batches.length === 0 && <EmptyRow colSpan={6}>まだ消込の記録はありません</EmptyRow>}
              {batches.map((b) => (
                <Tr key={b.id}>
                  <Td className="text-xs tnum">{fmtDate(b.date)}</Td>
                  <Td className="text-xs">{b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・")} ({batchCount(b)} 件){b.legacy ? <div className="text-ink-3">うち以前の売上 (12/1 より前の決済) {b.legacy.count} 件 {yen(b.legacy.gross)}</div> : null}{b.note ? <div className="text-ink-3">{b.note}</div> : null}</Td>
                  <Td align="right">{yen(batchGrossAll(b))}</Td>
                  <Td align="right" className={b.fee > 0 ? "text-warn-ink" : "text-ink-3"}>{b.deposit === undefined ? "記録なし" : yen(b.fee)}</Td>
                  <Td align="right" className="font-medium">{yen(batchDeposit(b))}</Td>
                  <Td className="text-xs">
                    {userName(b.by)}
                    {b.storeIds.every((id) => canSettlePayments(user, id)) && (
                      <details className="mt-0.5">
                        <summary className="cursor-pointer text-critical-ink">取り消す (入金待ちに戻す)</summary>
                        <form action={cancelSettlement.bind(null, b.id)} className="mt-1 flex flex-wrap items-center gap-1">
                          <NoEnterSubmit />
                          <input type="hidden" name="returnTo" value={`${base}?tab=settlement`} />
                          <input name="reason" required maxLength={200} placeholder="理由 (例: 金額の誤り)" className="field h-7 w-40 py-0.5 text-[11px]" aria-label="取り消す理由" />
                          <button type="submit" className="rounded border border-critical/40 px-1.5 py-0.5 text-critical-ink hover:bg-critical-soft">取り消す</button>
                        </form>
                      </details>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </>
      )}

      {tab === "payables" && showPayables && (
        <div className="space-y-6">
          <div>
            <div className="mb-2 text-sm font-medium text-ink">仕入の支払 (支払依頼中・支払待ち・支払依頼前)</div>
            <Table minWidth="min-w-[760px]">
              <thead><tr><Th>支払予定日</Th><Th>番号</Th><Th>仕入先</Th><Th>店舗</Th><Th align="right">金額</Th><Th>状態</Th></tr></thead>
              <tbody>
                {purchases.length === 0 && <EmptyRow colSpan={6}>支払待ちの仕入はありません</EmptyRow>}
                {purchases.map((p) => (
                  <Tr key={p.id}>
                    <Td className={`text-xs tnum ${payDateOf(p) < today ? "font-medium text-critical" : ""}`}>{fmtDate(payDateOf(p))}</Td>
                    <Td className="font-mono text-xs"><Link href={`/purchases/${p.id}`} className="text-accent hover:underline">{p.number}</Link></Td>
                    <Td>{supplierName(p.supplierId)}<div className="text-[11px] text-ink-3">{p.description}</div></Td>
                    <Td><StoreTag store={storeMap.get(p.storeId)} short /></Td>
                    <Td align="right" className="font-medium">{yen(p.amount)}</Td>
                    <Td><StatusBadge value={p.status} map={PURCHASE_STATUS} /></Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </div>
          <div>
            <div className="mb-2 text-sm font-medium text-ink">経費の精算待ち (承認済み)</div>
            <Table minWidth="min-w-[640px]">
              <thead><tr><Th>日付</Th><Th>番号</Th><Th>申請者</Th><Th>支払先</Th><Th>支払方法</Th><Th align="right">金額</Th></tr></thead>
              <tbody>
                {expenses.length === 0 && <EmptyRow colSpan={6}>精算待ちの経費はありません</EmptyRow>}
                {expenses.map((e) => (
                  <Tr key={e.id}>
                    <Td className="text-xs tnum">{fmtDate(e.date)}</Td>
                    <Td className="font-mono text-xs"><Link href={`/expenses/${e.id}`} className="text-accent hover:underline">{e.number}</Link></Td>
                    <Td className="text-xs">{userName(e.submittedBy)}</Td>
                    <Td>{e.vendor}<div className="text-[11px] text-ink-3">{e.account}</div></Td>
                    <Td className="text-xs">{EXPENSE_METHOD_LABEL[e.paymentMethod]}{e.paymentMethod === "cash" && <Badge tone="neutral" dot={false}>{storeMap.get(expenseCashStore(e)!)?.shortName ?? ""}の現金出納帳へ</Badge>}</Td>
                    <Td align="right" className="font-medium">{yen(e.amount)}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}
