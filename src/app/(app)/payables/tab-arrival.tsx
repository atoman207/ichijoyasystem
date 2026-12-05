import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { BILL_CYCLE_LABEL, BILL_VIA_LABEL } from "@/lib/constants";
import { ARRIVAL_STATE, arrivalRows, missingBills, suggestMonthly } from "@/lib/payables/arrival";
import { addMonths } from "@/lib/payables/recurring";
import { fixedRows } from "@/lib/payables/fixed-lines";
import { markArrival } from "@/lib/actions/payables";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Card, CardHeader, EmptyRow, Field, Input, Note, Table, Td, Th, Tr } from "@/components/ui";

/** 請求書の到着チェック: 毎月届く仕入先ごとに 登録済み / 未着 / 取引なし / 確認済み (src/lib/payables/arrival.ts) */
export function ArrivalTab({ db, month, today }: { db: Database; month?: string; today: string }) {
  // 既定は先月の分 (月末締めの請求書が届く時期)
  const m = month ?? addMonths(today.slice(0, 7), -1);
  const rows = arrivalRows(db, m, today);
  const other = missingBills(db, today).filter((x) => x.month !== m);
  const suggest = suggestMonthly(db, today.slice(0, 7));
  const returnTo = `/payables?tab=arrival&month=${m}`;
  const fixed = fixedRows(db, m);
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/payables" key={m} className="flex flex-wrap items-end gap-2" label="請求書の到着チェックの月" testId="arrival-filter">
        <input type="hidden" name="tab" value="arrival" />
        <Field label="取引の月"><Input type="month" name="month" defaultValue={m} /></Field>
        <button type="submit" className="sr-only">表示</button>
        <span className="flex gap-2 pb-2 text-xs"><Link href={`/payables?tab=arrival&month=${addMonths(m, -1)}`} className="text-accent hover:underline">← 前月</Link><Link href={`/payables?tab=arrival&month=${addMonths(m, 1)}`} className="text-accent hover:underline">翌月 →</Link></span>
      </AutoApplyForm>
      {other.length > 0 && <Note tone="warn">ほかの月の未着: {other.map((x) => `${fmtMonth(x.month)} ${x.row.supplier.name}`).slice(0, 8).join("・")}{other.length > 8 ? ` ほか ${other.length - 8} 社` : ""}</Note>}
      {fixed.length > 0 && (
        <div data-testid="fixed-lines"><Card>
          <CardHeader title="毎月定額の支払 (請求書なし)" description="届いた請求書に毎月足して払う定額の分です。登録すると、同じ仕入先の請求書とまとめて支払予定表・総合振込に入ります" />
          <ul className="divide-y divide-line text-sm">
            {fixed.map((r) => (
              <li key={r.supplier.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <Badge tone={r.purchase ? "good" : "warn"}>{r.purchase ? "登録済み" : "未登録"}</Badge>
                <Link href={`/suppliers/${r.supplier.id}`} className="font-medium hover:text-accent">{r.supplier.name}</Link>
                <span className="text-xs text-ink-3">{(r.supplier.payProfile?.fixedLines ?? []).map((l) => `${l.label} ${yen(l.amount)} (${l.account})`).join("・")}</span>
                <span className="tnum ml-auto">{yen(r.total)}</span>
                {r.purchase ? <Link href={`/purchases/${r.purchase.id}`} className="font-mono text-xs text-accent hover:underline">{r.purchase.number}</Link> : <Link href={`/purchases/new?fixed=${r.supplier.id}&month=${m}`} className="text-xs text-accent hover:underline">定額分を登録</Link>}
              </li>
            ))}
          </ul>
        </Card></div>
      )}
      <Table minWidth="min-w-[900px]">
        <thead><tr><Th>状況</Th><Th>仕入先</Th><Th>受け取り方</Th><Th>届く予定</Th><Th>登録した請求書</Th><Th align="right">前の月</Th><Th>印</Th></tr></thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={7}>毎月届く仕入先がまだ登録されていません。仕入先の画面の「いつもの請求の時期」で設定してください</EmptyRow>}
          {rows.map((r) => (
            <Tr key={r.supplier.id}>
              <Td><Badge tone={ARRIVAL_STATE[r.state].tone}>{ARRIVAL_STATE[r.state].label}</Badge></Td>
              <Td><Link href={`/suppliers/${r.supplier.id}`} className="font-medium hover:text-accent">{r.supplier.name}</Link><div className="text-[11px] text-ink-3">{r.supplier.payProfile?.cycle ? BILL_CYCLE_LABEL[r.supplier.payProfile.cycle] : ""}</div></Td>
              <Td className="text-xs">{r.supplier.payProfile?.via ? BILL_VIA_LABEL[r.supplier.payProfile.via] : "-"}{r.supplier.payProfile?.viaNote && <div className="text-[11px] text-ink-3">{r.supplier.payProfile.viaNote}</div>}{r.supplier.payProfile?.billUrl && !r.purchases.length && <div><a href={r.supplier.payProfile.billUrl} target="_blank" rel="noopener noreferrer" className="text-[11px] text-accent hover:underline" data-testid="arrival-bill-url">取得するページを開く ↗</a></div>}</Td>
              <Td className="text-xs tnum">{fmtDate(r.expected)}ごろ</Td>
              <Td className="text-xs">{r.purchases.map((p) => <div key={p.id}><Link href={`/purchases/${p.id}`} className="font-mono text-accent hover:underline">{p.number}</Link> {fmtDate(p.invoiceDate)} {yen(p.amount)}</div>)}{r.arrived?.map((a) => <div key={a.id}><Link href={a.href} className="text-accent hover:underline">{a.label}</Link></div>)}{!r.purchases.length && !r.arrived?.length && <><Link href={`/purchases/new?supplierId=${r.supplier.id}`} className="text-accent hover:underline">請求書を登録</Link>{r.supplier.payProfile?.billUrl && <> · <Link href="/payables/inbox" className="text-accent hover:underline">取得した PDF を受信箱に入れる</Link></>}</>}</Td>
              <Td align="right" className="text-xs text-ink-2">{r.lastAmount !== undefined ? yen(r.lastAmount) : "-"}</Td>
              <Td className="text-xs">
                {r.mark && <div className="text-ink-2">{r.mark.note ?? ""} ({userName(r.mark.by)} {fmtDate(r.mark.at.slice(0, 10))})</div>}
                {!r.purchases.length && (
                  <form action={markArrival} className="flex flex-wrap items-center gap-1">
                    <NoEnterSubmit />
                    <input type="hidden" name="month" value={m} /><input type="hidden" name="supplierId" value={r.supplier.id} /><input type="hidden" name="returnTo" value={returnTo} />
                    {r.mark ? <button type="submit" name="status" value="" className="text-[11px] text-ink-3 hover:underline">印を外す</button> : (
                      <>
                        <input name="note" placeholder="メモ (任意)" className="field h-7 w-28 py-0.5 text-[11px]" aria-label="メモ" />
                        <button type="submit" name="status" value="none" className="rounded border border-line px-1.5 py-0.5 hover:bg-subtle">取引なし</button>
                        <button type="submit" name="status" value="confirmed" className="rounded border border-line px-1.5 py-0.5 hover:bg-subtle">確認済み</button>
                      </>
                    )}
                  </form>
                )}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {suggest.length > 0 && (
        <Card>
          <CardHeader title="毎月届いているようです (いつもの請求の時期が未設定の仕入先)" description="過去 6 か月のうち 4 か月以上に請求書がある仕入先です。仕入先の画面で「毎月」にすると、上の一覧に並びます" />
          <p className="text-sm">{suggest.slice(0, 30).map((s) => <Link key={s.id} href={`/suppliers/${s.id}`} className="mr-3 text-accent hover:underline">{s.name}</Link>)}</p>
        </Card>
      )}
      <Note>請求日が 1〜10 日の請求書は、前の月の分として数えます (月末締めの請求書が翌月の初めの日付で届くため)。Web で受け取る請求書は、仕入先の画面の「請求書を取得するページ」を登録すると「取得するページを開く」が出ます (システムは各サイトにログインしません。取得した PDF は受信箱に入れてください)。「届いた (未登録)」= 請求書の受信箱に届いて、まだ仕入請求書に登録していない (Web の請求書で取得が必要なものも)。「取引なし」= その月に取引がなかった、「確認済み」= 請求書とは別の形で確かめた、の印です。</Note>
    </div>
  );
}
