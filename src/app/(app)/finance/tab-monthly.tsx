import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canSeeAllStores } from "@/lib/auth/permissions";
import { arMonthly } from "@/lib/ar-monthly";
import { UNCOLLECTED_LABEL, type UncollectedKind } from "@/lib/payment-status";
import { batchCount, batchDeposit, batchGrossAll } from "@/lib/settlements";
import { fmtDate, fmtMonth, toDateKey, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Card, CardHeader, EmptyRow, Field, Input, LinkButton, Note, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";

/**
 * 月次の売掛金・未収入金 (税理士に提出する表。お客様のご要望 2026-12-02「■6」「■7」)。
 * 前月残高・当月売上・当月入金・当月末残高と、未収入金 (カード・電子決済・商品券) の内訳・銀行への入金 (対象額・手数料・入金額)、
 * 「計算した月末残高」と「一覧の月末残高」が合っているか (src/lib/ar-monthly.ts)
 */
export function MonthlyTab({ db, user, sp }: { db: Database; user: User; sp: Record<string, string | undefined> }) {
  const all = canSeeAllStores(user);
  const month = /^\d{4}-\d{2}$/.test(sp.month ?? "") ? sp.month! : toDateKey(new Date()).slice(0, 7);
  const store = all && db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const inScope = (id: StoreId) => canAccessStore(user, id) && (!store || id === store);
  const r = arMonthly(db, month, inScope);
  const name = (id: string) => db.customers.find((c) => c.id === id)?.name ?? "";
  const kinds = Object.keys(UNCOLLECTED_LABEL) as UncollectedKind[];
  const qs = new URLSearchParams({ kind: "ar_monthly", month, ...(store ? { store } : {}) }).toString();
  const row = (label: string, value: number, opts: { sign?: "+" | "−"; strong?: boolean; sub?: boolean } = {}) => (
    <tr className={`border-t border-line ${opts.strong ? "bg-subtle font-semibold" : ""}`}>
      <td className={`px-3 py-1.5 ${opts.sub ? "pl-8 text-xs text-ink-2" : ""}`}>{label}</td>
      <td className="px-3 py-1.5 text-right tnum">{opts.sign ? `${opts.sign} ` : ""}{yen(value)}</td>
    </tr>
  );
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/finance" key={`${month}:${store ?? ""}`} className="flex flex-wrap items-end gap-2" label="月次の表の月と店舗" testId="monthly-filter">
        <input type="hidden" name="tab" value="monthly" />
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        {all && (
          <Field label="店舗">
            <Select name="store" defaultValue={store ?? ""}>
              <option value="">全店舗</option>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
        )}
        <button type="submit" className="sr-only">表示</button>
        <span className="flex gap-2 pb-2">
          <LinkButton href={`/api/finance?${qs}`} size="sm" download>月次の表 CSV (UTF-8)</LinkButton>
          <LinkButton href={`/api/finance?${qs}&encoding=sjis`} variant="secondary" size="sm" download>同 (Shift_JIS)</LinkButton>
        </span>
      </AutoApplyForm>

      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label={`${fmtMonth(month)}末の売掛金`} value={yen(r.closing.receivable)} />
        <Stat label={`${fmtMonth(month)}末の未収入金`} value={yen(r.closing.uncollected)} sub="カード・電子決済・商品券の入金待ち" />
        <Stat label="当月売上" value={yen(r.sales)} />
        <Stat label="残高の確認" value={r.diff === 0 ? "一致" : `不一致 ${yen(r.diff)}`} tone={r.diff === 0 ? undefined : "critical"} sub={r.diff === 0 ? "計算した月末残高 = 一覧の月末残高" : "下の「一致しないお客様」を確かめてください"} />
      </div>

      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Card>
          <CardHeader title="売掛金・未収入金の動き" description={`${fmtDate(r.from)} 〜 ${fmtDate(r.to)}。売掛金から未収入金へ振り替えただけのものは入金に数えず、銀行に入金されたときに 1 回だけ数えます`} />
          <table className="w-full text-sm" data-testid="ar-monthly">
            <tbody>
              {row("前月末の残高 (売掛金 + 未収入金)", r.opening.total, { strong: true })}
              {row("売掛金", r.opening.receivable, { sub: true })}
              {row("未収入金", r.opening.uncollected, { sub: true })}
              {row("当月売上", r.sales, { sign: "+" })}
              {row("当月入金 (実際の入金)", r.receipts.total, { sign: "−" })}
              {row("現金 (現金出納帳)", r.receipts.cash, { sub: true })}
              {row("お客様からの振込", r.receipts.transfer, { sub: true })}
              {row("その他", r.receipts.other, { sub: true })}
              {row("商品券の販売 (現金)", r.receipts.voucherCash, { sub: true })}
              {row("決済会社などからの銀行入金 (手数料を引いたあと)", r.receipts.settled, { sub: true })}
              {row("調整", r.adjust.total, { sign: "−" })}
              {row("決済手数料など (対象額 − 銀行入金額)", r.adjust.fee, { sub: true })}
              {row("販売済みの自社の商品券の充当", r.adjust.voucherUsed, { sub: true })}
              {row("商品券のプレミアム分 (入金待ちにしないもの)", r.adjust.premium, { sub: true })}
              {r.adjust.legacy !== 0 && row("以前の売上 (12/1 より前のカード・PayPay の決済) の入金", r.adjust.legacy, { sub: true })}
              {r.adjust.deduction !== 0 && row("振込のときに差し引かれた額 (回収値引・会費)", r.adjust.deduction, { sub: true })}
              {(r.advance.received > 0 || r.advance.applied > 0) && row("前受金: 当月に受け取った売上計上前の入金", r.advance.received, { sign: "+" })}
              {(r.advance.received > 0 || r.advance.applied > 0) && row("前受金: 当月の売上に充当", r.advance.applied, { sign: "−" })}
              {row("計算した月末残高", r.expected, { strong: true })}
              {row("一覧の月末残高 (売掛一覧 + 未収入金)", r.closing.total, { strong: true })}
              {row("売掛金 (売掛一覧)", r.closing.receivable, { sub: true })}
              {row("未収入金", r.closing.uncollected, { sub: true })}
            </tbody>
          </table>
          <div className={`mt-3 rounded-lg border px-3 py-2 text-sm font-semibold ${r.diff === 0 ? "border-good/50 bg-good-soft text-good-ink" : "border-critical/50 bg-critical-soft text-critical-ink"}`} data-testid="ar-monthly-verdict">
            {r.diff === 0 ? "一致しています (計算した月末残高 = 一覧の月末残高)" : `不一致: 一覧の月末残高が ${yen(Math.abs(r.diff))} ${r.diff > 0 ? "多い" : "少ない"}`}
          </div>
          <p className="mt-2 text-[11px] text-ink-3">
            売掛金の明細は <Link href={`/finance?tab=ar&asOf=${r.to}${store ? `&store=${store}` : ""}`} className="text-accent hover:underline">売掛一覧 ({fmtDate(r.to)} 時点)</Link> で確かめられます。
          </p>
        </Card>

        <Card>
          <CardHeader title="未収入金の内訳" description="お客様の支払いは済み、あとで銀行口座に入金されるもの" />
          <table className="w-full text-sm">
            <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-3 py-1.5 text-left font-medium">種類</th><th className="px-3 py-1.5 text-right font-medium">当月に発生</th><th className="px-3 py-1.5 text-right font-medium">当月に銀行へ入金</th><th className="px-3 py-1.5 text-right font-medium">月末の残高</th></tr></thead>
            <tbody>
              {kinds.map((k) => (
                <tr key={k} className="border-t border-line"><td className="px-3 py-1.5">{UNCOLLECTED_LABEL[k]}</td><td className="px-3 py-1.5 text-right tnum">{yen(r.uncollected.added[k])}</td><td className="px-3 py-1.5 text-right tnum">{yen(r.uncollected.settledGross[k])}</td><td className="px-3 py-1.5 text-right font-medium tnum">{yen(r.uncollected.closing[k])}</td></tr>
              ))}
              <tr className="border-t border-line bg-subtle font-semibold"><td className="px-3 py-1.5">合計</td><td className="px-3 py-1.5 text-right tnum">{yen(kinds.reduce((a, k) => a + r.uncollected.added[k], 0))}</td><td className="px-3 py-1.5 text-right tnum">{yen(kinds.reduce((a, k) => a + r.uncollected.settledGross[k], 0))}</td><td className="px-3 py-1.5 text-right tnum">{yen(r.closing.uncollected)}</td></tr>
            </tbody>
          </table>
          <h3 className="mb-1 mt-4 text-xs font-semibold text-ink-2">当月の銀行への入金 (1 回の振込ごと)</h3>
          <table className="w-full text-sm">
            <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-3 py-1.5 text-left font-medium">入金日</th><th className="px-3 py-1.5 text-left font-medium">種類</th><th className="px-3 py-1.5 text-right font-medium">対象額</th><th className="px-3 py-1.5 text-right font-medium">手数料など</th><th className="px-3 py-1.5 text-right font-medium">銀行入金額</th></tr></thead>
            <tbody>
              {r.batches.length === 0 && <tr><td colSpan={5} className="px-3 py-3 text-center text-xs text-ink-3">この月の銀行への入金の記録はありません</td></tr>}
              {r.batches.map((b) => (
                <tr key={b.id} className="border-t border-line"><td className="px-3 py-1.5 text-xs tnum">{fmtDate(b.date)}</td><td className="px-3 py-1.5 text-xs">{b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・")} ({batchCount(b)} 件){b.legacy ? ` · うち以前の売上 ${b.legacy.count} 件` : ""}</td><td className="px-3 py-1.5 text-right tnum">{yen(batchGrossAll(b))}</td><td className="px-3 py-1.5 text-right tnum">{yen(b.fee)}</td><td className="px-3 py-1.5 text-right font-medium tnum">{yen(batchDeposit(b))}</td></tr>
              ))}
            </tbody>
          </table>
          {r.looseSettled > 0 && <p className="mt-1 text-[11px] text-ink-3">ほかに、以前の方法で 1 件ずつ確認した入金 {yen(r.looseSettled)} (手数料の記録なし。対象額 = 入金額として数えています)。</p>}
          <p className="mt-2 text-[11px] text-ink-3">
            消込は <Link href="/finance?tab=settlement" className="text-accent hover:underline">決済会社・商品券の入金待ち (消込)</Link> で行います。
          </p>
        </Card>
      </div>

      {r.mismatches.length > 0 && (
        <Card className="border-critical/40">
          <CardHeader title={`一致しないお客様 (${r.mismatches.length} 件)`} description="計算した残高 (前月末 + 当月売上 − 入金) と、月末の一覧の残高が違うお客様です。請求書の金額と受注の金額の違い・入金の過不足・取り消した請求書の入金などが原因です" />
          <Table minWidth="min-w-[560px]">
            <thead><tr><Th>お客様</Th><Th align="right">計算した残高</Th><Th align="right">一覧の残高</Th><Th align="right">差</Th></tr></thead>
            <tbody>
              {r.mismatches.slice(0, 50).map((m) => (
                <Tr key={m.customerId}><Td><Link href={`/customers/${m.customerId}#billing`} className="font-medium hover:text-accent">{m.name}</Link></Td><Td align="right">{yen(m.expected)}</Td><Td align="right">{yen(m.actual)}</Td><Td align="right" className="font-medium text-critical">{yen(m.diff)}</Td></Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      <Card>
        <CardHeader title={`月末の未収入金の明細 (${r.uncollected.closingItems.length} 件 ${yen(r.closing.uncollected)})`} description={`${fmtDate(r.to)} の時点で、まだ銀行口座に入金されていないもの`} />
        <Table minWidth="min-w-[560px]">
          <thead><tr><Th>受領日</Th><Th>種類</Th><Th>請求番号</Th><Th>お客様</Th><Th align="right">金額</Th></tr></thead>
          <tbody>
            {r.uncollected.closingItems.length === 0 && <EmptyRow colSpan={5}>月末の未収入金はありません</EmptyRow>}
            {r.uncollected.closingItems.map((x) => (
              <Tr key={x.payment.id}><Td className="text-xs tnum">{fmtDate(x.payment.date)}</Td><Td className="text-xs">{UNCOLLECTED_LABEL[x.kind]}</Td><Td className="font-mono text-xs"><Link href={`/invoices/${x.invoiceId}`} className="text-accent hover:underline">{x.invoiceNumber}</Link></Td><Td>{name(x.customerId)}</Td><Td align="right">{yen(x.amount)}</Td></Tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Note>店舗で絞ったときの「銀行への入金」は、1 回の振込に複数の店舗の入金が入っていると、その振込の全額を数えます (全店舗の表で確かめてください)。</Note>
    </div>
  );
}
