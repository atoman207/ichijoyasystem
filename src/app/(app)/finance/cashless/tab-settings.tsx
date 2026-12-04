import Link from "@/components/ui/Link";
import { saveCashlessSetup } from "@/lib/actions/cashless";
import { accountingSettings } from "@/lib/accounting";
import { documentSettings } from "@/lib/doc-settings";
import { cashlessTxns, PROVIDER_LABEL, suggestStore, type CashlessProvider } from "@/lib/cashless/model";
import { fmtDate } from "@/lib/format";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, Note, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import type { CashlessCtx } from "./ctx";

/** 設定: 決済会社の店舗 → システムの店舗・手数料率 (本部スタッフ・管理者) */
export function SettingsTab({ db, set }: CashlessCtx) {
  const company = documentSettings(db).companyName;
  const groups = new Map<string, { key: string; provider: CashlessProvider; name: string; count: number; last: string }>();
  for (const t of cashlessTxns(db)) {
    const g = groups.get(t.storeKey) ?? { key: t.storeKey, provider: t.provider, name: t.storeName ?? t.terminal ?? "名前なし", count: 0, last: "" };
    g.count += 1;
    if (t.date > g.last) g.last = t.date;
    groups.set(t.storeKey, g);
  }
  const rows = [...groups.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name, "ja"));
  const acc = accountingSettings(db);
  return (
    <form action={saveCashlessSetup} className="space-y-6">
      <NoEnterSubmit />
      <Card>
        <CardHeader title="決済会社の店舗の対応" description="決済会社の明細の店舗・端末が、システムのどの店舗の決済かを決めます。決めた店舗の請求書だけを照合の候補にします。決めていない店舗の決済は、同じ日の入金の記録だけを候補にします" />
        <Table minWidth="min-w-[720px]">
          <thead>
            <tr>
              <Th>決済会社</Th>
              <Th>明細の店舗名</Th>
              <Th align="right">取引</Th>
              <Th>最後の取引</Th>
              <Th>システムの店舗</Th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <EmptyRow colSpan={5}>明細を取り込むと、決済会社の店舗が並びます</EmptyRow>}
            {rows.map((r) => {
              const cur = set.stores[r.key];
              const sug = cur ? undefined : suggestStore(db.stores, r.name, [company]);
              return (
                <Tr key={r.key}>
                  <Td className="text-xs">{PROVIDER_LABEL[r.provider]}</Td>
                  <Td className="text-sm">{r.name}</Td>
                  <Td align="right" className="tnum">{r.count}</Td>
                  <Td className="text-xs tnum">{fmtDate(r.last)}</Td>
                  <Td>
                    <select name={`store:${r.key}`} defaultValue={cur ?? sug ?? ""} className="field h-8 w-auto py-1 text-sm" aria-label={`${r.name} のシステムの店舗`}>
                      <option value="">まだ決めない</option>
                      {db.stores.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                    {!cur && (sug ? <Badge tone="info" className="ml-2">名前からの候補 (保存すると決まります)</Badge> : <Badge tone="warn" className="ml-2">未設定</Badge>)}
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <Card>
        <CardHeader title="手数料率" description="入金 (振込) の消込のときに、選んだ取引の合計から計算した手数料と、実際の差額 (売上 − 通帳の振込金額) を比べます。手数料の仕訳は実際の差額で作ります" />
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          <div className="space-y-2">
            <Field label={`${PROVIDER_LABEL.paypay} の手数料率 (%)`} hint="PayPay の決済システム利用料 (税抜の率)">
              <Input name="paypayRate" inputMode="decimal" defaultValue={String(set.paypayRate)} />
            </Field>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="paypayTax" defaultChecked={set.paypayTax} className="mt-0.5 h-4 w-4" data-testid="paypay-tax" />
              <span>手数料に消費税 (10%) を足して比べる (例: 1.98% + 消費税 = 2.178%)</span>
            </label>
          </div>
          <div className="space-y-2">
            <Field label={`${PROVIDER_LABEL.card} の手数料率 (%)`} hint="空欄 = 率で計算しない (実際の差額だけ)">
              <Input name="cardRate" inputMode="decimal" defaultValue={set.cardRate !== undefined ? String(set.cardRate) : ""} />
            </Field>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="cardTax" defaultChecked={set.cardTax} className="mt-0.5 h-4 w-4" />
              <span>手数料に消費税 (10%) を足して比べる (カードの決済手数料は非課税のことが多いため、ふつうは外します)</span>
            </label>
          </div>
          <input type="hidden" name="taxFields" value="1" />
        </div>
        <div className="mt-3">
          <Note>
            手数料の税区分は会計データの設定のとおりです (PayPay の手数料: {acc.taxFeePaypay} / カードの手数料: {acc.taxFeeCard})。変えるときは <Link href="/accounting" className="text-accent hover:underline">会計データ</Link> の設定で。
          </Note>
        </div>
      </Card>
      <div className="flex justify-end">
        <Button type="submit">保存する</Button>
      </div>
    </form>
  );
}
