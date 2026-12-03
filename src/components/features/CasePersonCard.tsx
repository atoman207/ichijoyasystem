import { Mail, Phone, UserRound } from "lucide-react";
import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { casePersonOf } from "@/lib/case-person";
import { personName, personOption, phoneDigits } from "@/lib/customer-contacts";
import { saveCasePerson } from "@/lib/actions/customer-persons";
import { Badge, Button, Card, CardHeader } from "@/components/ui";
import { PersonSelect } from "@/components/features/PersonPicker";

/**
 * 案件の先方の担当者 (法人・施設。お客様のご要望 2026-12-03「案件ごとに該当する先方の担当者を選択」)。問い合わせ・見積・受注・案件の画面。
 * whole = 案件の画面 (案件のすべての記録をそろえる)
 */
export function CasePersonCard({ db, recordId, canEdit, returnTo, whole }: { db: Database; recordId: string | undefined; canEdit: boolean; returnTo: string; whole?: boolean }) {
  if (!recordId) return null;
  const { customer, persons, person } = casePersonOf(db, recordId);
  if (!customer || (customer.type !== "corporate" && !persons.length && !person)) return null;
  const choices = person?.inactive ? [person, ...persons] : persons;
  return (
    <Card id="case-person">
      <CardHeader
        icon={<UserRound className="h-4 w-4" />}
        title="先方の担当者"
        description={`${customer.name} 様の、この案件の担当者`}
        action={person ? <Badge tone="info">{personName(person)}</Badge> : <Badge tone="neutral">未選択</Badge>}
      />
      {person ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="case-person-current">
          <span className="font-medium text-ink">{personName(person)}</span>
          {person.phone && (
            <a href={`tel:${phoneDigits(person.phone)}`} className="inline-flex items-center gap-1 text-accent tnum hover:underline">
              <Phone className="h-3.5 w-3.5" aria-hidden />
              {person.phone}
            </a>
          )}
          {person.email && (
            <a href={`mailto:${person.email}`} className="inline-flex min-w-0 items-center gap-1 break-all text-accent hover:underline">
              <Mail className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {person.email}
            </a>
          )}
          {person.note && <span className="text-xs text-ink-3">{person.note}</span>}
        </div>
      ) : (
        <p className="text-xs text-ink-3">まだ選ばれていません{persons.length ? ` (登録済みの担当者 ${persons.length} 人)` : ""}</p>
      )}
      {canEdit && (
        <details className="mt-2" open={!person}>
          <summary className="cursor-pointer text-sm font-medium text-accent">{person ? "担当者を変更する" : "担当者を選ぶ"}</summary>
          <form action={saveCasePerson.bind(null, recordId)} className="mt-2 flex flex-col gap-2">
            <input type="hidden" name="returnTo" value={returnTo} />
            {whole && <input type="hidden" name="whole" value="1" />}
            <PersonSelect persons={choices.map((p) => ({ id: p.id, label: personOption(p) }))} defaultValue={person?.id ?? ""} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" variant="secondary" size="sm">
                保存する
              </Button>
              <Link href={`/customers/${customer.id}#persons`} className="text-xs text-accent hover:underline">
                担当者の一覧・登録 (顧客の画面)
              </Link>
            </div>
          </form>
        </details>
      )}
    </Card>
  );
}
