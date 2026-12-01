import Link from "@/components/ui/Link";
import { Pencil } from "lucide-react";
import { CATEGORY_LABEL } from "@/lib/constants";
import type { ContentEdit } from "@/lib/case-content";
import { saveInquiryContent, saveOrderContent } from "@/lib/actions/case-content";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Field, Input, Select, Textarea, buttonClass } from "@/components/ui";

/**
 * 問い合わせ・案件の内容を、その場で開いて直す欄 (お客様のご要望 2026-12-01「■1」)。
 * 問い合わせの画面・案件の画面・チャットから開く依頼の画面で同じ部品。保存は actions/case-content.ts
 */
export function CaseContentEditor({ edit, returnTo, open }: { edit: ContentEdit; returnTo: string; open?: boolean }) {
  return (
    <details className="group mt-2" open={open} data-testid="content-edit">
      <summary className={`${buttonClass("secondary", "sm")} w-fit cursor-pointer list-none`}>
        <Pencil aria-hidden /> 内容を編集
      </summary>
      <form action={edit.type === "inquiry" ? saveInquiryContent : saveOrderContent} className="mt-2 space-y-2 rounded-xl border border-accent/40 bg-accent-soft/20 p-3">
        <NoEnterSubmit />
        <input type="hidden" name="id" value={edit.id} />
        <input type="hidden" name="returnTo" value={returnTo} />
        {edit.type === "inquiry" ? (
          <>
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-[minmax(0,1fr)_10rem]">
              <Field label="要件 (要約)" required>
                <Input name="summary" defaultValue={edit.summary} required maxLength={200} />
              </Field>
              <Field label="種別">
                <Select name="category" defaultValue={edit.category}>
                  {(Object.keys(CATEGORY_LABEL) as (keyof typeof CATEGORY_LABEL)[]).map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY_LABEL[c]}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="内容">
              <Textarea name="detail" defaultValue={edit.detail} rows={Math.min(14, Math.max(5, edit.detail.split("\n").length + 1))} />
            </Field>
            {edit.siteLocked ? (
              <p className="text-xs text-ink-3">見積・受注のある案件の施工現場の住所は、画面の上の「現場住所を登録」「現場住所を変更」のボタンで直します (見積・受注・予定表の場所もそろいます)。</p>
            ) : (
              <Field label="施工現場の住所 (依頼主の住所と違うとき)" hint="町名から書いても、市・郡を補って保存します">
                <Input name="siteAddress" defaultValue={edit.siteAddress} />
              </Field>
            )}
            {edit.contact && (
              <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
                <Field label="お名前">
                  <Input name="contactName" defaultValue={edit.contact.name} />
                </Field>
                <Field label="電話番号">
                  <Input name="contactPhone" defaultValue={edit.contact.phone} inputMode="tel" />
                </Field>
                <Field label="住所">
                  <Input name="contactAddress" defaultValue={edit.contact.address} />
                </Field>
              </div>
            )}
          </>
        ) : (
          <>
            <Field label="件名">
              <Input name="title" defaultValue={edit.title} maxLength={120} />
            </Field>
            <Field label="施工内容">
              <Textarea name="workDetails" defaultValue={edit.workDetails} rows={Math.min(14, Math.max(4, edit.workDetails.split("\n").length + 1))} />
            </Field>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <PendingButton type="submit" className={buttonClass("primary", "sm")}>
            内容を保存
          </PendingButton>
          {edit.type === "inquiry" && edit.customerId && (
            <Link href={`/customers/${edit.customerId}/edit?returnTo=${encodeURIComponent(returnTo)}`} className={buttonClass("ghost", "sm")}>
              お名前・電話・住所を直す (お客様の情報)
            </Link>
          )}
        </div>
      </form>
    </details>
  );
}
