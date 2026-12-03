import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canManageFinance, canPay } from "@/lib/auth/permissions";
import { PURCHASE_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { EVERY_LABEL, addMonths, recurringOf, recurringRows } from "@/lib/payables/recurring";
import { markRecurring, saveRecurring } from "@/lib/actions/payables";
import { isActiveSupplier } from "@/lib/suppliers";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, Note, Select, Table, Td, Th, Tr } from "@/components/ui";

/** 定期の支払 (口座振替など): 登録と、月ごとの引落の予定・記録 (src/lib/payables/recurring.ts) */
export function RecurringTab({ db, user, month, today, store, edit }: { db: Database; user: User; month: string; today: string; store?: StoreId; edit?: string }) {
  const inScope = (id: StoreId) => canAccessStore(user, id) && (!store || id === store);
  const rows = recurringRows(db, month, month, inScope);
  const ahead = recurringRows(db, addMonths(today.slice(0, 7), 1), addMonths(today.slice(0, 7), 3), inScope).filter((r) => r.status === "planned");
  const items = recurringOf(db.settings).items.filter((x) => inScope(x.storeId)).sort((a, b) => Number(b.active) - Number(a.active) || a.day - b.day);
  const manage = canManageFinance(user);
  const pay = canPay(user);
  const returnTo = `/payables?tab=recurring&month=${month}${store ? `&store=${store}` : ""}`;
  const editing = edit ? items.find((x) => x.id === edit) : undefined;
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  return (
    <div className="space-y-4">
      <AutoApplyForm action="/payables" key={month} className="flex flex-wrap items-end gap-2" label="定期の支払の月" testId="recurring-filter">
        <input type="hidden" name="tab" value="recurring" />
        {store && <input type="hidden" name="store" value={store} />}
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        <button type="submit" className="sr-only">表示</button>
      </AutoApplyForm>
      <Card>
        <CardHeader title={`${fmtMonth(month)} の引落・支払`} description={`予定 ${rows.filter((r) => r.status === "planned" && !r.purchase).length} 件 · 支払済み ${rows.filter((r) => r.status === "paid").length} 件 · 合計 ${yen(rows.filter((r) => r.status !== "skip" && !r.purchase).reduce((a, r) => a + r.amount, 0))}`} />
        <Table minWidth="min-w-[860px]">
          <thead><tr><Th>日付</Th><Th>名前</Th><Th>店舗・科目</Th><Th>方法</Th><Th align="right">金額</Th><Th>状況・記録</Th></tr></thead>
          <tbody>
            {rows.length === 0 && <EmptyRow colSpan={6}>この月の定期の支払はありません</EmptyRow>}
            {rows.map((r) => (
              <Tr key={r.key}>
                <Td className={`text-xs tnum ${r.status === "planned" && !r.purchase && r.date < today ? "font-medium text-critical" : ""}`}>{fmtDate(r.date)}</Td>
                <Td>{r.item.name}{r.item.supplierId && <div className="text-[11px] text-ink-3">{db.suppliers.find((s) => s.id === r.item.supplierId)?.name}</div>}</Td>
                <Td className="text-xs">{storeMap.get(r.item.storeId)?.shortName} · {r.item.account}</Td>
                <Td className="text-xs">{PURCHASE_PAY_METHOD_LABEL[r.item.method]}</Td>
                <Td align="right" className="font-medium">{r.amount ? yen(r.amount) : "毎回"}</Td>
                <Td className="text-xs">
                  {r.purchase ? <>請求書 <Link href={`/purchases/${r.purchase.id}`} className="font-mono text-accent hover:underline">{r.purchase.number}</Link> に登録済み ({yen(r.purchase.amount)})</> : r.status !== "planned" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={r.status === "paid" ? "good" : "neutral"}>{r.status === "paid" ? "支払済み" : "取引なし"}</Badge>
                      <span className="text-ink-3">{userName(r.done?.by)} {r.done?.note ?? ""}</span>
                      {pay && <form action={markRecurring}><input type="hidden" name="key" value={r.key} /><input type="hidden" name="returnTo" value={returnTo} /><button type="submit" name="status" value="" className="text-[11px] text-ink-3 hover:underline">取り消す</button></form>}
                    </div>
                  ) : pay ? (
                    <form action={markRecurring} className="flex flex-wrap items-center gap-1">
                      <NoEnterSubmit />
                      <input type="hidden" name="key" value={r.key} /><input type="hidden" name="returnTo" value={returnTo} />
                      <input type="date" name="date" defaultValue={r.date <= today ? r.date : today} max={today} className="field h-7 w-auto py-0.5 text-xs" aria-label="引き落とされた日" />
                      <input name="amount" defaultValue={r.amount || ""} inputMode="numeric" placeholder="金額" className="field h-7 w-24 py-0.5 text-right text-xs" aria-label="引き落とされた金額" />
                      <button type="submit" name="status" value="paid" className="rounded border border-accent/40 px-1.5 py-0.5 text-accent hover:bg-accent-soft">支払済み</button>
                      <button type="submit" name="status" value="skip" className="rounded border border-line px-1.5 py-0.5 hover:bg-subtle">取引なし</button>
                    </form>
                  ) : <span className="text-ink-3">予定</span>}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Card>
          <CardHeader title="これからの引落の予定 (来月から 3 か月)" description={`合計 ${yen(ahead.reduce((a, r) => a + r.amount, 0))}`} />
          <ul className="divide-y divide-line text-sm">
            {ahead.length === 0 && <li className="py-3 text-xs text-ink-3">予定はありません</li>}
            {ahead.map((r) => <li key={r.key} className="flex flex-wrap items-center gap-2 py-1.5"><span className="w-24 text-xs tnum">{fmtDate(r.date)}</span><span className="min-w-0 flex-1">{r.item.name} <span className="text-xs text-ink-3">{storeMap.get(r.item.storeId)?.shortName} · {PURCHASE_PAY_METHOD_LABEL[r.item.method]}</span></span><span className="tnum">{r.amount ? yen(r.amount) : "毎回"}</span></li>)}
          </ul>
        </Card>
        <Card>
          <CardHeader title="登録した定期の支払" />
          <ul className="divide-y divide-line text-sm">
            {items.length === 0 && <li className="py-3 text-xs text-ink-3">まだ登録がありません</li>}
            {items.map((x) => <li key={x.id} className={`flex flex-wrap items-center gap-2 py-1.5 ${x.active ? "" : "text-ink-3"}`}><span className="min-w-0 flex-1">{x.name} <span className="text-xs text-ink-3">{storeMap.get(x.storeId)?.shortName} · {x.account} · {PURCHASE_PAY_METHOD_LABEL[x.method]} · {EVERY_LABEL[x.every] ?? ""}{x.day >= 31 ? "末日" : `${x.day}日`}{x.active ? "" : " · 停止"}</span></span><span className="tnum">{x.amount ? yen(x.amount) : "毎回"}</span>{manage && <Link href={`${returnTo}&edit=${x.id}#recurring-form`} className="text-xs text-accent hover:underline">変更</Link>}</li>)}
          </ul>
        </Card>
      </div>
      {manage && (
        <Card id="recurring-form">
          <CardHeader title={editing ? `「${editing.name}」を変更` : "定期の支払を登録"} description="リース・複合機・水道光熱・電話・保険など、口座振替やカードで毎月 (決まった月に) 支払うもの" action={editing ? <Link href={returnTo} className="text-xs text-ink-3 hover:underline">閉じる</Link> : undefined} />
          <form action={saveRecurring} className="grid grid-cols-1 gap-3 @xl:grid-cols-3" key={editing?.id ?? "new"}>
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            {editing && <input type="hidden" name="id" value={editing.id} />}
            <Field label="名前" required><Input name="name" defaultValue={editing?.name} required placeholder="例: 複合機リース" /></Field>
            <Field label="仕入先・支払先 (任意)" hint="請求書も届く支払は選ぶと、請求書を登録した月は二重に並びません">
              <Select name="supplierId" defaultValue={editing?.supplierId ?? ""}><option value="">(選ばない)</option>{db.suppliers.filter((s) => isActiveSupplier(s) || s.id === editing?.supplierId).sort((a, b) => a.name.localeCompare(b.name, "ja")).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
            </Field>
            <Field label="店舗"><Select name="storeId" defaultValue={editing?.storeId ?? store ?? "hq"}>{db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field label="勘定科目"><Select name="account" defaultValue={editing?.account ?? "リース料"}>{PURCHASE_ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}</Select></Field>
            <Field label="支払の方法"><Select name="method" defaultValue={editing?.method ?? "debit"}>{Object.entries(PURCHASE_PAY_METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
            <Field label="金額 (税込)" hint="毎回変わるものは空欄"><Input name="amount" inputMode="numeric" defaultValue={editing?.amount || undefined} /></Field>
            <Field label="引落・支払の日" hint="31 = 末日"><Input name="day" type="number" min={1} max={31} required defaultValue={editing?.day ?? 27} /></Field>
            <Field label="間隔"><Select name="every" defaultValue={String(editing?.every ?? 1)}>{Object.entries(EVERY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
            <Field label="始まりの月" required><Input type="month" name="from" required defaultValue={editing?.from ?? today.slice(0, 7)} /></Field>
            <Field label="終わりの月 (任意)"><Input type="month" name="to" defaultValue={editing?.to} /></Field>
            <Field label="メモ" className="@xl:col-span-2"><Input name="note" defaultValue={editing?.note} maxLength={200} placeholder="例: 契約番号・引落の口座" /></Field>
            {editing && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" value="on" defaultChecked={editing.active} className="h-4 w-4" /> 使っている (外すと停止)</label>}
            <div className="@xl:col-span-3"><Button type="submit">{editing ? "変更する" : "登録する"}</Button></div>
          </form>
        </Card>
      )}
      <Note>ここに記録した定期の支払は、会計データの仕訳と買掛一覧には入りません (口座振替などは通帳から仕訳しているため)。支払の台帳と支払予定表には並びます。</Note>
    </div>
  );
}
