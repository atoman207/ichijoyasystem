import { Mail, Phone, UsersRound } from "lucide-react";
import type { Customer, CustomerContact, Database } from "@/lib/db/types";
import { personsOf, phoneDigits, PERSON_NO_NAME } from "@/lib/customer-contacts";
import { usedPersonIds } from "@/lib/case-person";
import { saveCustomerPerson, setCustomerPersonState } from "@/lib/actions/customer-persons";
import { Badge, Button, Card, CardHeader, Field, Input } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 顧客の画面の「先方の担当者」(法人・施設。お客様のご要望 2026-12-03)。氏名・部署役職・携帯・メール・メモと、担当の案件の数。
 * ここから登録・変更・使わない・削除 (顧客の編集の画面でもまとめて直せる)
 */
function PersonFields({ p }: { p?: CustomerContact }) {
  return (
    <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
      <Field label="氏名">
        <Input name="personName" defaultValue={p?.name} maxLength={60} placeholder="例: 山田 太郎" />
      </Field>
      <Field label="フリガナ (任意)">
        <Input name="personKana" defaultValue={p?.kana} maxLength={60} />
      </Field>
      <Field label="部署・役職 (任意)">
        <Input name="personTitle" defaultValue={p?.title} maxLength={60} placeholder="例: 工事部" />
      </Field>
      <Field label="携帯電話番号">
        <Input name="personPhone" type="tel" defaultValue={p?.phone} maxLength={40} placeholder="090-0000-0000" />
      </Field>
      <Field label="メールアドレス">
        <Input name="personEmail" type="email" defaultValue={p?.email} maxLength={120} />
      </Field>
      <Field label="メモ (任意)">
        <Input name="personNote" defaultValue={p?.note} maxLength={120} />
      </Field>
    </div>
  );
}

export function CustomerPersonsCard({ db, customer, canEdit, returnTo }: { db: Database; customer: Customer; canEdit: boolean; returnTo: string }) {
  const persons = personsOf(customer);
  if (customer.type !== "corporate" && !persons.length) return null;
  const used = usedPersonIds(db, customer.id);
  return (
    <Card id="persons">
      <CardHeader icon={<UsersRound className="h-4 w-4" />} title={`先方の担当者 (${persons.filter((p) => !p.inactive).length} 人)`} description="案件 (問い合わせ・見積・受注) ごとに、この中から該当する担当者を選べます" />
      {persons.length === 0 ? (
        <p className="text-xs text-ink-3">担当者はまだ登録されていません</p>
      ) : (
        <ul className="divide-y divide-line">
          {persons.map((p) => (
            <li key={p.id} className={`py-2 ${p.inactive ? "opacity-70" : ""}`} data-person={p.id}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <span className={p.name ? "font-medium text-ink" : "text-ink-3"}>{p.name ? `${p.name} 様` : PERSON_NO_NAME}</span>
                {p.title && <span className="text-xs text-ink-2">{p.title}</span>}
                {p.inactive && <Badge tone="neutral">使わない</Badge>}
                {used.get(p.id) ? <span className="text-[11px] text-ink-3">案件の記録 {used.get(p.id)} 件</span> : null}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                {p.phone && (
                  <a href={`tel:${phoneDigits(p.phone)}`} className="inline-flex items-center gap-1 text-accent tnum hover:underline">
                    <Phone className="h-3 w-3" aria-hidden />
                    {p.phone}
                  </a>
                )}
                {p.email && (
                  <a href={`mailto:${p.email}`} className="inline-flex min-w-0 items-center gap-1 break-all text-accent hover:underline">
                    <Mail className="h-3 w-3 shrink-0" aria-hidden />
                    {p.email}
                  </a>
                )}
                {p.note && <span className="text-ink-3">{p.note}</span>}
              </div>
              {canEdit && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-accent">{p.name ? "変更する" : "氏名を入れる・変更する"}</summary>
                  <form action={saveCustomerPerson.bind(null, customer.id)} className="mt-2 rounded-lg border border-line p-2">
                    <NoEnterSubmit />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <input type="hidden" name="personId" value={p.id} />
                    <PersonFields p={p} />
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button type="submit" size="sm">
                        保存する
                      </Button>
                    </div>
                  </form>
                  <form action={setCustomerPersonState.bind(null, customer.id, p.id)} className="mt-2 flex flex-wrap gap-2">
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <Button type="submit" name="op" value={p.inactive ? "active" : "inactive"} variant="ghost" size="sm">
                      {p.inactive ? "使うに戻す" : "使わない (退職・異動など)"}
                    </Button>
                    {!used.has(p.id) && (
                      <Button type="submit" name="op" value="remove" variant="ghost" size="sm" className="text-critical">
                        削除
                      </Button>
                    )}
                  </form>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <details className="mt-2" open={persons.length === 0}>
          <summary className="cursor-pointer text-sm font-medium text-accent">担当者を追加する</summary>
          <form action={saveCustomerPerson.bind(null, customer.id)} className="mt-2 rounded-lg border border-line p-2">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <PersonFields />
            <Button type="submit" size="sm" variant="secondary" className="mt-2">
              登録する
            </Button>
          </form>
        </details>
      )}
    </Card>
  );
}
