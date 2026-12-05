import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canPay, canSeeAllStores, canViewPurchase } from "@/lib/auth/permissions";
import { PREPAID_KIND_LABEL, prepaidMonthly } from "@/lib/payables/prepaid";
import { AP_SCOPE_LABEL, apMonthly, type ApScope } from "@/lib/payables/ap-monthly";
import { BOOK_AS_LABEL } from "@/lib/constants";
import { fmtMonth, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Card, CardHeader, EmptyRow, Field, Input, LinkButton, Note, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";

/** 月の買掛一覧 (仕入先 × 店舗 × 科目。src/lib/payables/ap-monthly.ts) */
export function ApTab({ db, user, month, store, scope: raw }: { db: Database; user: User; month: string; store?: StoreId; scope?: string }) {
  const scope: ApScope = raw === "payable" || raw === "accrued" || raw === "all" ? raw : "bulk";
  const a = apMonthly(db, month, { scope, storeId: store, canView: (p) => canViewPurchase(user, p) });
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const mon = Number(month.slice(5));
  const prev = mon === 1 ? 12 : mon - 1;
  // 前払金 (仕入先への前払い・過払い) は買掛金・未払金と別の欄 (合計は変えない。本部・管理者)
  const pre = canPay(user) ? prepaidMonthly(db, month, { storeId: store }) : undefined;
  const dl = (doc: string, extra = "") => `/api/finance/month?doc=${doc}&month=${month}${store ? `&store=${store}` : ""}${extra}`;
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/payables" key={`${month}:${scope}:${store ?? ""}`} className="flex flex-wrap items-end gap-2" label="買掛一覧の月" testId="ap-filter">
        <input type="hidden" name="tab" value="ap" />
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        <Field label="範囲"><Select name="scope" defaultValue={scope}>{(Object.keys(AP_SCOPE_LABEL) as ApScope[]).map((k) => <option key={k} value={k}>{AP_SCOPE_LABEL[k]}</option>)}</Select></Field>
        {canSeeAllStores(user) && <Field label="店舗"><Select name="store" defaultValue={store ?? ""}><option value="">全店舗</option>{db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>}
        <button type="submit" className="sr-only">表示</button>
        <span className="flex gap-2 pb-2"><LinkButton href={dl(scope === "bulk" ? "ap_monthly" : "ap_all")} size="sm" download>Excel</LinkButton><LinkButton href={dl(scope === "bulk" ? "ap_monthly" : "ap_all", "&format=csv")} variant="secondary" size="sm" download>CSV</LinkButton></span>
      </AutoApplyForm>
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label={`${prev}月末の残`} value={yen(a.totals.opening)} />
        <Stat label={`${mon}月の仕入`} value={yen(a.totals.purchases)} />
        <Stat label={`${mon}月の支払`} value={yen(a.totals.payments)} sub="買掛金・未払金の消込額" />
        <Stat label={`${mon}月末の残`} value={yen(a.totals.closing)} sub={a.check.diff === 0 ? "未払いの一覧と一致" : `未払いの一覧と差 ${yen(a.check.diff)}`} tone={a.check.diff === 0 ? undefined : "critical"} />
      </div>
      {a.unset > 0 && <Note tone="warn">支払方法が未設定の仕入先が {a.unset} 社あります。「いつもの支払方法」を設定すると、総合振込の分に正しく入ります。<Link href="/finance?tab=ap&method=unset" className="text-accent hover:underline">一覧を見る</Link></Note>}
      <Table minWidth="min-w-[860px]">
        <thead><tr><Th>仕入先</Th><Th>店舗</Th><Th>科目</Th><Th align="right">{prev}月残</Th><Th align="right">{mon}月仕入</Th><Th align="right">{mon}月支払</Th><Th align="right">{mon}月残</Th></tr></thead>
        <tbody>
          {a.suppliers.length === 0 && <EmptyRow colSpan={7}>この月の買掛はありません</EmptyRow>}
          {a.suppliers.flatMap((s) => [
            <Tr key={s.supplierId} className="bg-subtle/60">
              <Td className="font-semibold"><Link href={`/suppliers/${s.supplierId}`} className="hover:text-accent">{s.name}</Link>{s.nonInvoice && <span className="ml-1 text-[11px] text-warn-ink">非インボイス</span>}<span className="ml-1 text-[11px] font-normal text-ink-3">{s.books.map((b) => BOOK_AS_LABEL[b]).join("・")}</span></Td>
              <Td /><Td className="text-xs text-ink-3">計</Td>
              <Td align="right" className="font-semibold">{yen(s.opening)}</Td><Td align="right" className="font-semibold">{yen(s.purchases)}</Td><Td align="right" className="font-semibold">{yen(s.payments)}</Td><Td align="right" className="font-semibold">{yen(s.closing)}</Td>
            </Tr>,
            ...s.rows.map((r) => (
              <Tr key={`${s.supplierId}|${r.storeId}|${r.account}|${r.book}`}>
                <Td /><Td className="text-xs">{stores.get(r.storeId)?.shortName ?? r.storeId}</Td><Td className="text-xs">{r.account}</Td>
                <Td align="right">{yen(r.opening)}</Td><Td align="right">{yen(r.purchases)}</Td><Td align="right">{yen(r.payments)}</Td><Td align="right">{yen(r.closing)}</Td>
              </Tr>
            )),
          ])}
          <Tr className="bg-subtle"><Td className="font-semibold">総計</Td><Td /><Td /><Td align="right" className="font-semibold">{yen(a.totals.opening)}</Td><Td align="right" className="font-semibold">{yen(a.totals.purchases)}</Td><Td align="right" className="font-semibold">{yen(a.totals.payments)}</Td><Td align="right" className="font-semibold">{yen(a.totals.closing)}</Td></Tr>
        </tbody>
      </Table>
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        {[{ t: "科目ごと", list: a.byAccount.map((r) => ({ k: r.account, ...r })) }, { t: "計上の区分ごと (買掛金・未払金)", list: a.byBook.map((r) => ({ k: BOOK_AS_LABEL[r.book], ...r })) }, { t: "店舗ごと", list: a.byStore.map((r) => ({ k: stores.get(r.storeId)?.name ?? r.storeId, ...r })) }].map((g) => (
          <Card key={g.t}>
            <CardHeader title={g.t} />
            <div className="overflow-x-auto">
            <table className="w-full min-w-[440px] text-sm">
              <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-2 py-1 text-left" /><th className="px-2 py-1 text-right">前月残</th><th className="px-2 py-1 text-right">仕入</th><th className="px-2 py-1 text-right">支払</th><th className="px-2 py-1 text-right">当月残</th></tr></thead>
              <tbody>{g.list.map((r) => <tr key={r.k} className="border-t border-line"><td className="px-2 py-1">{r.k}</td>{[r.opening, r.purchases, r.payments, r.closing].map((v, i) => <td key={i} className="px-2 py-1 text-right tnum">{yen(v)}</td>)}</tr>)}</tbody>
            </table>
            </div>
          </Card>
        ))}
      </div>
      {pre && (pre.suppliers.length > 0 || pre.totals.opening !== 0) && (
        <Card id="prepaid">
          <CardHeader title="前払金 (仕入先への前払い・過払い)" description="買掛金・未払金とは別の資産です (上の買掛一覧の合計には入れません)。月末の残りは、まだ請求書に充当していない額です" />
          <Table minWidth="min-w-[720px]">
            <thead><tr><Th>仕入先</Th><Th>前払金</Th><Th align="right">{prev}月残</Th><Th align="right">{mon}月の前払</Th><Th align="right">{mon}月の充当</Th><Th align="right">{mon}月残</Th></tr></thead>
            <tbody data-testid="ap-prepaid">
              {pre.suppliers.flatMap((g) => [
                <Tr key={g.supplierId} className="bg-subtle/60">
                  <Td className="font-semibold"><Link href={`/suppliers/${g.supplierId}#prepaid`} className="hover:text-accent">{g.name}</Link></Td><Td className="text-xs text-ink-3">計</Td>
                  {[g.opening, g.added, g.applied, g.closing].map((v, i) => <Td key={i} align="right" className="font-semibold">{yen(v)}</Td>)}
                </Tr>,
                ...g.items.map((x) => (
                  <Tr key={x.id}>
                    <Td /><Td className="text-xs">{x.number} · {x.date} · {PREPAID_KIND_LABEL[x.kind]}</Td>
                    {[x.opening, x.added, x.applied, x.closing].map((v, i) => <Td key={i} align="right">{yen(v)}</Td>)}
                  </Tr>
                )),
              ])}
              <Tr className="bg-subtle"><Td className="font-semibold">前払金の計</Td><Td />{[pre.totals.opening, pre.totals.added, pre.totals.applied, pre.totals.closing].map((v, i) => <Td key={i} align="right" className="font-semibold">{yen(v)}</Td>)}</Tr>
            </tbody>
          </Table>
        </Card>
      )}
      <Note>{fmtMonth(month)}の買掛一覧。仕入 = 請求日がこの月の仕入請求書、支払 = 支払日がこの月のもの (請求書の金額 = 買掛金・未払金の消込額)。店舗・科目は仕入請求書の「店舗・科目の内訳」(なければ店舗と勘定科目) です。このシステムより前の未払いは、請求日が前の月の仕入請求書として登録すると前月残に入ります。</Note>
    </div>
  );
}
