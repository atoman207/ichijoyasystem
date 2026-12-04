import { importCashless } from "@/lib/actions/cashless";
import { cashlessImports, PROVIDER_LABEL } from "@/lib/cashless/model";
import { STATEMENT_KIND_LABEL } from "@/lib/cashless/parse";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Note, Select, Table, Td, Th, Tr } from "@/components/ui";
import type { CashlessCtx } from "./ctx";

const KIND_LABEL: Record<string, string> = { ...STATEMENT_KIND_LABEL, mail: "PayPay のお知らせのメール" };

/** 取込: 決済会社の明細のファイルを選ぶ・これまでの取込 */
export function ImportTab({ db, hq }: CashlessCtx) {
  const imports = cashlessImports(db).slice(0, 50);
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="決済会社の明細を取り込む" description="PayPay の取引明細・タイムズペイの利用明細・入金 (振込) の明細の CSV か Excel を選んでください。何個でも、同じ期間を何回取り込んでも、同じ取引は増えません。取り込んだファイルは証憑として保存します" />
        <form action={importCashless} encType="multipart/form-data" className="grid grid-cols-1 gap-3 @3xl:grid-cols-[1fr_16rem_auto] @3xl:items-end" data-testid="cashless-import">
          <Field label="明細のファイル (CSV・Excel。複数選べます)">
            <input type="file" name="files" multiple required accept=".csv,.txt,.tsv,.xlsx,.xlsm,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="field py-1.5" />
          </Field>
          <Field label="決済会社" hint="入金 (振込) の明細はファイルの名前で決められないことがあります">
            <Select name="provider" defaultValue="">
              <option value="">ファイルから決める</option>
              <option value="paypay">{PROVIDER_LABEL.paypay}</option>
              <option value="card">{PROVIDER_LABEL.card}</option>
            </Select>
          </Field>
          <Button type="submit">取り込む</Button>
        </form>
        <div className="mt-3 space-y-2">
          <Note>取り込んだあと、入金の記録 (支払方法 カード・電子決済) と 金額・日付 (前後 2 日)・店舗 が 1 つに決まる決済は自動でひも付けます。入金の記録のない決済は「取引の照合」で、同じ金額の未入金の請求書を候補に出します。</Note>
          <Note>PayPay のお知らせのメール (決済・入金) は、会社のメールに届くと自動で取り込みます。メールで受け取った決済も、あとで明細を取り込むと 1 件にまとまります。</Note>
        </div>
      </Card>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-ink">これまでの取込 (新しい 50 件)</h2>
        <Table minWidth="min-w-[860px]">
          <thead>
            <tr>
              <Th>取り込んだ日時</Th>
              <Th>ファイル</Th>
              <Th>種類</Th>
              <Th align="right">行</Th>
              <Th align="right">新しい取引</Th>
              <Th align="right">取込済み</Th>
              <Th align="right">入金 (振込)</Th>
              <Th>確かめること</Th>
            </tr>
          </thead>
          <tbody>
            {imports.length === 0 && <EmptyRow colSpan={8}>まだ取り込んでいません</EmptyRow>}
            {imports.flatMap((imp) =>
              imp.files.map((f, i) => (
                <Tr key={`${imp.id}-${i}`}>
                  <Td className="text-xs tnum">
                    {i === 0 ? (
                      <>
                        {fmtDateTime(imp.at)}
                        <div className="text-ink-3">{imp.by === "system" ? "メールから自動" : userName(imp.by)}</div>
                        {imp.linked > 0 && <div className="text-good-ink">自動でひも付け {imp.linked} 件</div>}
                        {(imp.recorded ?? 0) > 0 && <div className="text-good-ink">予定の案件に自動で記録 {imp.recorded} 件</div>}
                        {(imp.held ?? 0) > 0 && <div className="text-good-ink">受注の入金として予約 {imp.held} 件</div>}
                        {(imp.applied ?? 0) > 0 && <div className="text-good-ink">予約を請求書の入金に記録 {imp.applied} 件</div>}
                      </>
                    ) : null}
                  </Td>
                  <Td className="text-xs">
                    {f.evidenceId && hq ? (
                      <a href={`/api/evidence/${f.evidenceId}/0`} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                        {f.name}
                      </a>
                    ) : (
                      f.name
                    )}
                    {f.period && <div className="text-ink-3">{fmtDate(f.period.from)} 〜 {fmtDate(f.period.to)}</div>}
                  </Td>
                  <Td className="text-xs">
                    <Badge tone={f.kind === "unknown" ? "critical" : f.kind === "mail" ? "warn" : "info"}>{KIND_LABEL[f.kind] ?? f.kind}</Badge>
                    {f.provider && <div className="mt-0.5 text-ink-3">{PROVIDER_LABEL[f.provider]}</div>}
                  </Td>
                  <Td align="right" className="tnum">{f.rows}</Td>
                  <Td align="right" className="tnum font-medium">{f.added}</Td>
                  <Td align="right" className="tnum text-ink-3">{f.same + f.merged}</Td>
                  <Td align="right" className="tnum">{f.payouts}</Td>
                  <Td className="text-xs text-warn-ink">{f.problems.length ? f.problems.map((p, j) => <div key={j}>{p}</div>) : <span className="text-ink-3">なし</span>}</Td>
                </Tr>
              )),
            )}
          </tbody>
        </Table>
      </div>
    </div>
  );
}
