import { Fragment } from "react";
import Link from "@/components/ui/Link";
import type { Database, StoreId } from "@/lib/db/types";
import { DEPOSIT_KIND_LABEL, depositReport, type Deposit, type DepositDetail, type DepositKind } from "@/lib/accountant/deposits";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { Badge, EmptyRow, LinkButton, LinkTabs, Note, Stat, Table, Td, Th, Tr } from "@/components/ui";

const KINDS = Object.keys(DEPOSIT_KIND_LABEL) as DepositKind[];
const TONE: Record<DepositKind, "accent" | "warn" | "neutral" | "good"> = { transfer: "accent", settle: "warn", opening: "neutral", cash: "good" };

const Person = ({ d }: { d: DepositDetail }) => (d.customerId ? <Link href={`/customers/${d.customerId}`} className="text-accent hover:underline">{d.customer || "(お名前なし)"}</Link> : <span>{d.customer}</span>);
const Case = ({ d }: { d: DepositDetail }) => (
  <>
    {d.invoiceId ? <Link href={`/invoices/${d.invoiceId}`} className="mr-1 whitespace-nowrap text-accent hover:underline">{d.invoiceNumber}</Link> : null}
    {d.orderId ? <Link href={`/orders/${d.orderId}`} className="text-ink-2 hover:underline">{d.orders}</Link> : <span className="text-ink-2">{d.orders}</span>}
  </>
);

/** 入金の内訳: 通帳の入金ごとに、どのお客様・どの案件か、手数料はいくらか (src/lib/accountant/deposits.ts) */
export function DepositsTab({ db, month, inScope, kind, href, xlsx, csv }: { db: Database; month: string; inScope: (id: StoreId) => boolean; kind?: string; href: (extra: Record<string, string>) => string; xlsx: string; csv: string }) {
  const r = depositReport(db, month, inScope);
  const only = KINDS.includes(kind as DepositKind) ? (kind as DepositKind) : undefined;
  const list: Deposit[] = only ? r.list.filter((d) => d.kind === only) : r.list;
  const stores = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="銀行への入金" value={yen(r.total.deposit)} sub={`${r.total.count} 件`} />
        <Stat label="振込" value={yen(r.byKind.transfer.deposit + r.byKind.opening.deposit)} sub={`${r.byKind.transfer.count + r.byKind.opening.count} 件`} />
        <Stat label="カード・PayPay・商品券など" value={yen(r.byKind.settle.deposit)} sub={`対象額 ${yen(r.byKind.settle.gross)} · 手数料 ${yen(r.byKind.settle.fee)}`} />
        <Stat label="店舗の現金の預け入れ" value={yen(r.byKind.cash.deposit)} sub={`${r.byKind.cash.count} 件`} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <LinkButton href={xlsx} size="sm" download>Excel</LinkButton>
        <LinkButton href={csv} variant="secondary" size="sm" download>CSV</LinkButton>
      </div>
      <LinkTabs current={href(only ? { kind: only } : {})} items={[{ href: href({}), label: "すべて", count: r.total.count }, ...KINDS.map((k) => ({ href: href({ kind: k }), label: DEPOSIT_KIND_LABEL[k], count: r.byKind[k].count }))]} />
      <Table minWidth="min-w-[900px]">
        <thead><tr><Th>入金日</Th><Th>種類</Th><Th align="right">対象額</Th><Th align="right">手数料</Th><Th align="right">実際の入金額</Th><Th>お客様</Th><Th>請求書・案件</Th><Th>店舗</Th></tr></thead>
        <tbody data-testid="deposit-rows">
          {list.length === 0 && <EmptyRow colSpan={8}>{fmtMonth(month)}の入金の記録はありません</EmptyRow>}
          {list.map((d) => {
            const one = d.details.length === 1 ? d.details[0] : undefined;
            return (
              <Fragment key={d.id}>
                <Tr>
                  <Td className="whitespace-nowrap">{fmtDate(d.date)}</Td>
                  <Td><Badge tone={TONE[d.kind]} dot={false}>{d.label}</Badge>{d.note && <span className="mt-0.5 block text-xs text-ink-3">{d.note}</span>}</Td>
                  <Td align="right">{yen(d.gross)}</Td>
                  <Td align="right">{d.fee ? yen(d.fee) : "-"}</Td>
                  <Td align="right" className="font-semibold">{yen(d.deposit)}</Td>
                  <Td>{one ? <Person d={one} /> : d.details.length ? `${d.details.length} 件` : "-"}{one && one.date !== d.date && <span className="block text-xs text-ink-3">お支払い {fmtDate(one.date)}</span>}</Td>
                  <Td>{one ? <Case d={one} /> : "-"}</Td>
                  <Td>{one?.storeId ? stores.get(one.storeId) : "-"}</Td>
                </Tr>
                {!one && d.details.map((x, i) => (
                  <Tr key={`${d.id}-${i}`}>
                    <Td className="pl-6 text-xs text-ink-3">お支払い {fmtDate(x.date)}</Td>
                    <Td className="text-xs text-ink-2">{x.kind}</Td>
                    <Td align="right" className="text-xs text-ink-2">{yen(x.amount)}</Td>
                    <Td />
                    <Td />
                    <Td className="text-xs"><Person d={x} /></Td>
                    <Td className="text-xs"><Case d={x} /></Td>
                    <Td className="text-xs">{x.storeId ? stores.get(x.storeId) : ""}</Td>
                  </Tr>
                ))}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
      {r.other.count > 0 && <Note>支払方法が「その他」の入金 {r.other.count} 件・{yen(r.other.amount)} は、銀行への入金か分からないため入れていません。</Note>}
      <Note>振込は入金の記録 1 件ごと、カード・PayPay・商品券などは銀行への振込 1 回ごと (請求・入金 → 未収入金の消込で記録した対象額・手数料・実際の入金額) です。1 回の振込で複数の請求書が支払われたときは、同じ日の行を足した額が通帳の入金と合います。</Note>
    </div>
  );
}
