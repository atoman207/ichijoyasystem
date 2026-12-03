import Link from "@/components/ui/Link";
import type { BookAs, Database, PurchasePayMethod, StoreId, User } from "@/lib/db/types";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { BOOK_AS_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { PAY_KIND_LABEL, PAY_STATE, filterPayRows, payLedger, type PayKind, type PayState } from "@/lib/payables/ledger";
import { addMonths } from "@/lib/payables/recurring";
import { fmtDate, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Badge, EmptyRow, Field, Input, Note, Pager, Select, Table, Td, Th, Tr, paginate } from "@/components/ui";

const has = <T extends string>(t: Record<T, unknown>, v: string | undefined): v is T => Boolean(v && Object.prototype.hasOwnProperty.call(t, v));

/** 支払の台帳: 仕入請求書・経費精算・定期の支払・現金出納帳の支払を 1 つの一覧に (src/lib/payables/ledger.ts) */
export function LedgerTab({ db, user, sp, today, store }: { db: Database; user: User; sp: Record<string, string | undefined>; today: string; store?: StoreId }) {
  const state = sp.state === "all" ? undefined : sp.state === "open" || has(PAY_STATE, sp.state) ? (sp.state as "open" | PayState) : "open";
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month : undefined;
  const thisMonth = today.slice(0, 7);
  const rows = payLedger(db, user, today, { storeId: store, months: month ? { from: month, to: month } : { from: addMonths(thisMonth, -1), to: addMonths(thisMonth, 1) } });
  const method = sp.method === "unset" || has(PURCHASE_PAY_METHOD_LABEL, sp.method) ? (sp.method as PurchasePayMethod | "unset") : undefined;
  const book = has(BOOK_AS_LABEL, sp.book) ? (sp.book as BookAs) : undefined;
  const kind = has(PAY_KIND_LABEL, sp.kind) ? (sp.kind as PayKind) : undefined;
  const list = filterPayRows(rows, { q: sp.q, method, book, kind, state, month, supplierId: sp.supplier });
  const paged = paginate(list, sp.page);
  const total = list.reduce((a, r) => a + r.amount, 0);
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  return (
    <div className="space-y-3">
      <AutoApplyForm action="/payables" key={JSON.stringify([sp.q, method, book, kind, state, month, store])} className="flex flex-wrap items-end gap-2" label="支払の台帳の絞り込み" testId="ledger-filter">
        <input type="hidden" name="tab" value="ledger" />
        {sp.supplier && <input type="hidden" name="supplier" value={sp.supplier} />}
        <Field label="検索"><Input name="q" defaultValue={sp.q} placeholder="支払先・番号・請求書番号・金額" /></Field>
        <Field label="支払の区分">
          <Select name="method" defaultValue={method ?? ""}>
            <option value="">すべて</option>
            {(Object.keys(PURCHASE_PAY_METHOD_LABEL) as PurchasePayMethod[]).map((m) => <option key={m} value={m}>{m === "cash" ? "店舗の現金" : PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
            <option value="unset">未設定</option>
          </Select>
        </Field>
        <Field label="状況">
          <Select name="state" defaultValue={state ?? "all"}>
            <option value="open">未払い (支払予定・承認待ち・期限超過)</option>
            <option value="all">すべて</option>
            {(Object.keys(PAY_STATE) as PayState[]).map((k) => <option key={k} value={k}>{PAY_STATE[k].label}</option>)}
          </Select>
        </Field>
        <Field label="計上の区分">
          <Select name="book" defaultValue={book ?? ""}>
            <option value="">すべて</option>
            {(Object.keys(BOOK_AS_LABEL) as BookAs[]).map((k) => <option key={k} value={k}>{BOOK_AS_LABEL[k]}</option>)}
          </Select>
        </Field>
        <Field label="種類">
          <Select name="kind" defaultValue={kind ?? ""}>
            <option value="">すべて</option>
            {(Object.keys(PAY_KIND_LABEL) as PayKind[]).map((k) => <option key={k} value={k}>{PAY_KIND_LABEL[k]}</option>)}
          </Select>
        </Field>
        <Field label="支払の月"><Input type="month" name="month" defaultValue={month} /></Field>
        {canSeeAllStores(user) && (
          <Field label="店舗"><Select name="store" defaultValue={store ?? ""}><option value="">全店舗</option>{db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        )}
        <button type="submit" className="sr-only">表示</button>
      </AutoApplyForm>
      <p className="text-sm text-ink-2" data-testid="ledger-total">{list.length} 件 · 合計 <span className="font-semibold tnum">{yen(total)}</span></p>
      <Table minWidth="min-w-[980px]">
        <thead><tr><Th>支払予定日 / 支払日</Th><Th>支払先・内容</Th><Th>種類</Th><Th>店舗・科目</Th><Th>支払の区分</Th><Th>計上</Th><Th align="right">請求金額</Th><Th>状況</Th></tr></thead>
        <tbody>
          {list.length === 0 && <EmptyRow colSpan={8}>条件に合う支払はありません</EmptyRow>}
          {paged.items.map((r) => (
            <Tr key={r.key}>
              <Td className={`text-xs tnum ${r.state === "late" ? "font-medium text-critical" : ""}`}>{fmtDate(r.paidAt ?? r.payDate)}<div className="text-[11px] text-ink-3">請求 {fmtDate(r.date)}</div></Td>
              <Td><Link href={r.href} className="font-medium hover:text-accent">{r.payee || "(相手先なし)"}</Link><div className="text-[11px] text-ink-3"><span className="font-mono">{r.number}</span> {r.description}{r.invoiceNo ? ` · 請求書 ${r.invoiceNo}` : ""}{r.reference ? ` · ${r.reference}` : ""}</div></Td>
              <Td className="text-xs">{PAY_KIND_LABEL[r.kind]}</Td>
              <Td className="text-xs">{r.storeIds.map((id) => storeMap.get(id)?.shortName ?? id).join("・")}<div className="text-[11px] text-ink-3">{r.accounts.join("・")}</div></Td>
              <Td className="text-xs">{r.method ? (r.method === "cash" ? "店舗の現金" : PURCHASE_PAY_METHOD_LABEL[r.method]) : <span className="text-warn-ink">未設定</span>}</Td>
              <Td className="text-xs">{BOOK_AS_LABEL[r.bookAs]}</Td>
              <Td align="right" className="font-medium">{r.amount ? yen(r.amount) : "未定"}</Td>
              <Td><Badge tone={PAY_STATE[r.state].tone}>{PAY_STATE[r.state].label}</Badge></Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <Pager paged={paged} path="/payables" sp={sp} />
      <Note>仕入請求書・経費精算・定期の支払・現金出納帳に直接記帳した支払を集めた一覧です。支払の登録・訂正は、それぞれの記録の画面で行います (行を押すと開きます)。月を選ばないときの定期の支払は、先月から来月までの分です。</Note>
    </div>
  );
}
