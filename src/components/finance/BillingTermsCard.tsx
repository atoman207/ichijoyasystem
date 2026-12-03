import type { Customer, User } from "@/lib/db/types";
import { canAccessStore, canIssueInvoices } from "@/lib/auth/permissions";
import { CLOSING_DAY_CHOICES, DEFAULT_BILLING_TERMS, PAY_DAY_CHOICES, PAY_MONTH_LABEL, batchTerms, normalizeTerms, termsText } from "@/lib/billing";
import { BILLING_SEND_LABEL } from "@/lib/constants";
import { updateBillingTerms } from "@/lib/actions/billing";
import { Button, Card, CardHeader, Field, Input, LinkButton, Select } from "@/components/ui";

const dayLabel = (d: number) => (d >= 31 ? "末日" : `${d}日`);

/** お客様の画面: 請求の締め (法人のお客様のまとめ請求の有無・締め日・支払期限) */
export function BillingTermsCard({ customer: c, user }: { customer: Customer; user: User }) {
  const terms = batchTerms(c);
  const form = c.billingTerms ? normalizeTerms(c.billingTerms) : { ...DEFAULT_BILLING_TERMS, batch: c.type === "corporate" };
  const canEdit = canIssueInvoices(user) && canAccessStore(user, c.storeId);
  if (!terms && !canEdit && c.type !== "corporate") return null;
  return (
    <Card>
      <CardHeader
        title="請求の締め・請求の方法"
        description={terms ? `まとめ請求: ${termsText(terms)}。完了した案件は締め日にまとめて 1 枚の請求書にします (売上計上日は各案件の施工完了日)` : "案件ごとに請求書を発行しています。法人のお客様など、締め日ごとにまとめて請求するときは「まとめ請求」にします"}
        action={terms ? <LinkButton href="/invoices/batch" variant="ghost" size="sm">まとめ請求</LinkButton> : undefined}
      />
      {(c.billingTerms?.sendBy || c.billingTerms?.sendMemo) && (
        <p className="mb-2 text-xs text-ink-2">
          {c.billingTerms.sendBy ? `請求の方法: ${BILLING_SEND_LABEL[c.billingTerms.sendBy]}` : ""}{c.billingTerms.sendTo ? ` (${c.billingTerms.sendTo})` : ""}
          {c.billingTerms.sendMemo && <span className="block text-warn-ink">手順: {c.billingTerms.sendMemo}</span>}
        </p>
      )}
      {terms?.note && <p className="mb-2 text-xs text-ink-2">{terms.note}</p>}
      {canEdit && (
        <details className="rounded-lg border border-line px-3 py-2" open={!c.billingTerms && c.type === "corporate"}>
          <summary className="cursor-pointer text-sm font-medium text-accent">{c.billingTerms ? "締め日・支払期限・請求の方法を変更する" : "まとめ請求・請求の方法を設定する"}</summary>
          <form action={updateBillingTerms.bind(null, c.id)} className="mt-3 space-y-3">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="batch" defaultChecked={form.batch} className="h-4 w-4" /> 締め日ごとにまとめて請求する (まとめ請求)</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="every5" defaultChecked={form.every5} className="h-4 w-4" /> 5 日ごとの締め (5・10・15・20・25・末日。下の締め日は使いません)</label>
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
              <Field label="締め日">
                <Select name="closingDay" defaultValue={String(form.closingDay)}>
                  {CLOSING_DAY_CHOICES.map((d) => <option key={d} value={d}>{dayLabel(d)}締め</option>)}
                </Select>
              </Field>
              <Field label="支払期限の月">
                <Select name="payMonthOffset" defaultValue={String(form.payMonthOffset)}>
                  {Object.entries(PAY_MONTH_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </Field>
              <Field label="支払期限の日">
                <Select name="payDay" defaultValue={String(form.payDay)}>
                  {PAY_DAY_CHOICES.map((d) => <option key={d} value={d}>{dayLabel(d)}</option>)}
                </Select>
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
              <Field label="請求の方法">
                <Select name="sendBy" defaultValue={form.sendBy ?? ""}>
                  <option value="">(未設定: 希望の連絡手段から)</option>
                  {(Object.keys(BILLING_SEND_LABEL) as (keyof typeof BILLING_SEND_LABEL)[]).map((k) => <option key={k} value={k}>{BILLING_SEND_LABEL[k]}</option>)}
                </Select>
              </Field>
              <Field label="送り先 (任意)" hint="メールのときは送り先のアドレス。空欄はお客様のメール"><Input name="sendTo" defaultValue={form.sendTo} maxLength={200} placeholder="例: 経理部 ○○様 / keiri@example.co.jp" /></Field>
            </div>
            <Field label="専用の請求書・Web の受付の手順 (任意)" hint="「今日の請求・送付」の一覧に出ます。パスワードは書かないでください"><Input name="sendMemo" defaultValue={form.sendMemo} maxLength={500} placeholder="例: 指定の請求書に現場名と担当者を記入して郵送" /></Field>
            <Field label="メモ (任意)" hint="例: 請求書は経理部 ○○様宛て・郵送"><Input name="note" defaultValue={form.note} maxLength={200} /></Field>
            <Button type="submit" size="sm" variant="secondary">保存する</Button>
          </form>
        </details>
      )}
    </Card>
  );
}
