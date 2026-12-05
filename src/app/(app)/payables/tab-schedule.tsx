import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canPay, canSeeAllStores, canViewPurchase } from "@/lib/auth/permissions";
import { BOOK_AS_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { clearedOf, payMonthSettings, payPlan } from "@/lib/payables/schedule";
import { savePayAdjust, savePayFee } from "@/lib/actions/payables";
import { isActiveSupplier } from "@/lib/suppliers";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { OpenPrepaidsCard } from "@/components/finance/ApAdjustCards";
import { Button, Card, CardHeader, EmptyRow, Field, Input, LinkButton, Note, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";

/** 支払予定表 (支払方法別。手数料・相殺・調整と、実際の支払額と買掛金の消込額の関係。src/lib/payables/schedule.ts) */
export function ScheduleTab({ db, user, month, store }: { db: Database; user: User; month: string; store?: StoreId }) {
  const p = payPlan(db, month, { storeId: store, canView: (x) => canViewPurchase(user, x), inScope: (id) => canAccessStore(user, id) });
  const pay = canPay(user);
  const returnTo = `/payables?tab=schedule&month=${month}${store ? `&store=${store}` : ""}`;
  const st = payMonthSettings(db.settings, month);
  const dl = (extra = "", doc = "pay_plan") => `/api/finance/month?doc=${doc}&month=${month}${store ? `&store=${store}` : ""}${extra}`;
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/payables" key={`${month}:${store ?? ""}`} className="flex flex-wrap items-end gap-2" label="支払予定表の月" testId="schedule-pay-filter">
        <input type="hidden" name="tab" value="schedule" />
        <Field label="支払の月"><Input type="month" name="month" defaultValue={month} /></Field>
        {canSeeAllStores(user) && <Field label="店舗"><Select name="store" defaultValue={store ?? ""}><option value="">全店舗</option>{db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>}
        <button type="submit" className="sr-only">表示</button>
        <span className="flex gap-2 pb-2"><LinkButton href={dl()} size="sm" download>Excel</LinkButton><LinkButton href={dl("&format=csv")} variant="secondary" size="sm" download>CSV</LinkButton><LinkButton href={dl("", "transfer_detail")} variant="secondary" size="sm" download>総合振込の内訳</LinkButton></span>
      </AutoApplyForm>
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-5">
        <Stat label="請求額 (消込額)" value={yen(p.totals.invoiced)} />
        <Stat label="相殺・調整" value={yen(p.totals.add - p.totals.offset)} />
        <Stat label="振込手数料" value={yen(p.totals.fee)} />
        <Stat label="口座などから出る額" value={yen(p.totals.outflow)} sub={`うち支払済みの請求 ${yen(p.totals.paid)}`} />
        <Stat label="定期の支払 · 店舗の現金" value={yen(p.totals.recurring + p.totals.cash)} sub={`定期 ${yen(p.totals.recurring)} · 現金 ${yen(p.totals.cash)}`} />
      </div>
      {p.groups.length === 0 && <Card><p className="text-sm text-ink-3">{fmtMonth(month)}に支払う請求書はありません</p></Card>}
      {p.groups.map((g) => (
        <Card key={g.method}>
          <CardHeader title={`${g.method === "unset" ? "支払方法が未設定" : PURCHASE_PAY_METHOD_LABEL[g.method]} (${g.rows.filter((r) => r.purchases.length).length} 社)`} description={`請求 ${yen(g.invoiced)} − 相殺 ${yen(g.offset)} + 調整 ${yen(g.add)} → 振込・支払 ${yen(g.transfer)} · 手数料 ${yen(g.fee)} · 口座から出る額 ${yen(g.outflow)}`} />
          <Table minWidth="min-w-[980px]">
            <thead><tr><Th>仕入先</Th><Th align="right">前月残</Th><Th align="right">請求額 (消込額)</Th><Th align="right">相殺</Th><Th align="right">調整</Th><Th align="right">手数料</Th><Th align="right">振込・支払額</Th><Th align="right">口座から出る額</Th><Th>請求書</Th></tr></thead>
            <tbody>
              {g.rows.map((r) => (
                <Tr key={r.supplierId}>
                  <Td><Link href={`/suppliers/${r.supplierId}`} className="font-medium hover:text-accent">{r.name}</Link>{r.nonInvoice && <span className="ml-1 text-[11px] text-warn-ink">非インボイス</span>}{r.books.some((b) => b !== "payable") && <div className="text-[11px] text-ink-3">{r.books.map((b) => BOOK_AS_LABEL[b]).join("・")}</div>}</Td>
                  <Td align="right">{r.opening ? yen(r.opening) : "-"}</Td>
                  <Td align="right" className="font-medium">{yen(clearedOf(r))}</Td>
                  <Td align="right">{r.offset ? yen(r.offset) : "-"}</Td>
                  <Td align="right">{r.add ? yen(r.add) : "-"}</Td>
                  <Td align="right" className="text-xs">
                    {r.fee ? yen(r.fee) : "-"}{r.fee ? <span className="text-ink-3"> ({r.feeBearer === "theirs" ? "先方" : "当方"})</span> : null}
                    {pay && !store && (r.method === "bulk_transfer" || r.method === "transfer") && r.purchases.length > 0 && (
                      <details><summary className="cursor-pointer text-[11px] text-accent">変更</summary><form action={savePayFee} className="mt-1 flex items-center gap-1"><NoEnterSubmit /><input type="hidden" name="month" value={month} /><input type="hidden" name="supplierId" value={r.supplierId} /><input type="hidden" name="returnTo" value={returnTo} /><input name="fee" defaultValue={st.fees[r.supplierId] ?? r.fee} inputMode="numeric" className="field h-7 w-16 py-0.5 text-right text-xs" aria-label="振込手数料" /><button type="submit" className="rounded border border-line px-1.5 py-0.5 text-[11px] hover:bg-subtle">保存</button></form></details>
                    )}
                  </Td>
                  <Td align="right" className="font-medium">{yen(r.transfer)}</Td>
                  <Td align="right">{yen(r.outflow)}</Td>
                  <Td className="text-xs">{r.purchases.map((x) => <div key={x.id}><Link href={`/purchases/${x.id}`} className="font-mono text-accent hover:underline">{x.number}</Link> {fmtDate(x.invoiceDate)} {yen(x.amount)}{x.status === "paid" ? " 支払済み" : x.status === "approved" ? "" : " (承認前)"}</div>)}{r.adjusts.map((a) => <div key={a.id} className="text-warn-ink">{a.kind === "offset" ? "相殺" : "調整"} {yen(a.amount)} {a.memo}</div>)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      ))}
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Card>
          <CardHeader title="定期の支払" description="口座振替など (予定・支払済み)" action={<LinkButton href={`/payables?tab=recurring&month=${month}`} variant="ghost" size="sm">記録する</LinkButton>} />
          <ul className="divide-y divide-line text-sm">{p.recurring.length === 0 && <li className="py-2 text-xs text-ink-3">ありません</li>}{p.recurring.map((r) => <li key={r.key} className="flex gap-2 py-1.5"><span className="w-24 text-xs tnum">{fmtDate(r.date)}</span><span className="min-w-0 flex-1">{r.item.name}</span><span className="tnum">{r.status === "skip" ? "取引なし" : r.amount ? yen(r.amount) : "毎回"}</span></li>)}</ul>
        </Card>
        <Card>
          <CardHeader title="店舗の現金の支払" description="現金出納帳に直接記帳した出金 (銀行への預け入れなどを除く)" />
          <ul className="divide-y divide-line text-sm">{p.cash.length === 0 && <li className="py-2 text-xs text-ink-3">ありません</li>}{p.cash.map((c) => <li key={c.storeId} className="flex gap-2 py-1.5"><Link href={`/cashbook?store=${c.storeId}&month=${month}`} className="min-w-0 flex-1 hover:text-accent">{db.stores.find((s) => s.id === c.storeId)?.name}</Link><span className="text-xs text-ink-3">{c.count} 件</span><span className="tnum">{yen(c.amount)}</span></li>)}</ul>
        </Card>
      </div>
      {pay && !store && (
        <Card>
          <CardHeader title="相殺・調整" description="売掛金との相殺・値引き・過払いの調整など。買掛金の消込額 (請求額) は変わらず、実際に支払う額だけが変わります" />
          <Table minWidth="min-w-[560px]">
            <thead><tr><Th>仕入先</Th><Th>種類</Th><Th align="right">金額</Th><Th>理由</Th><Th /></tr></thead>
            <tbody>
              {st.adjusts.length === 0 && <EmptyRow colSpan={5}>この月の相殺・調整はありません</EmptyRow>}
              {st.adjusts.map((a) => <Tr key={a.id}><Td>{db.suppliers.find((s) => s.id === a.supplierId)?.name}</Td><Td className="text-xs">{a.kind === "offset" ? "相殺 (支払を減らす)" : "調整 (支払を増やす)"} · {PURCHASE_PAY_METHOD_LABEL[a.method]}</Td><Td align="right">{yen(a.amount)}</Td><Td className="text-xs">{a.memo}</Td><Td><form action={savePayAdjust}><input type="hidden" name="month" value={month} /><input type="hidden" name="remove" value={a.id} /><input type="hidden" name="returnTo" value={returnTo} /><button type="submit" className="text-xs text-critical hover:underline">取り消す</button></form></Td></Tr>)}
            </tbody>
          </Table>
          <form action={savePayAdjust} className="mt-3 flex flex-wrap items-end gap-2">
            <NoEnterSubmit />
            <input type="hidden" name="month" value={month} /><input type="hidden" name="returnTo" value={returnTo} />
            <Field label="仕入先"><Select name="supplierId" required><option value="">選んでください</option>{db.suppliers.filter(isActiveSupplier).sort((a, b) => a.name.localeCompare(b.name, "ja")).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field label="種類"><Select name="kind"><option value="offset">相殺 (支払を減らす)</option><option value="add">調整 (支払を増やす)</option></Select></Field>
            <Field label="支払方法"><Select name="method" defaultValue="bulk_transfer">{Object.entries(PURCHASE_PAY_METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
            <Field label="金額"><Input name="amount" inputMode="numeric" className="w-28" required /></Field>
            <Field label="理由"><Input name="memo" required maxLength={200} placeholder="例: 10 月分の売掛金と相殺" /></Field>
            <Button type="submit" size="sm">登録する</Button>
          </form>
        </Card>
      )}
      {pay && !store && <OpenPrepaidsCard db={db} />}
      <Note>相殺・調整は支払う額だけを変えます (請求書は請求額のまま消し込む)。請求額の一部だけを払い残りを支払待ちに残すときは仕入請求書の画面の「一部支払」、請求書の前に払った・多く払ったお金は仕入先の画面の「前払金」で記録し、届いた請求書に充当します。</Note>
      <Note>振込手数料の負担と金額は仕入先の画面で登録します。先方負担 = 振込額から手数料を引く (買掛金は請求額で消えます) / 当方負担 = 請求額をそのまま振り込み、手数料は別に支払います。口座から出る額 = 振込額 + 手数料。</Note>
    </div>
  );
}
