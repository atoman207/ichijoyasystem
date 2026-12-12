import type { Customer, Store, User } from "@/lib/db/types";
import { CHANNEL_LABEL } from "@/lib/constants";
import { Button, Field, FormActions, Input, LinkButton, Select, Textarea } from "@/components/ui";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { checkCustomerDuplicates } from "@/lib/actions/customers";
import { DuplicateWatcher } from "./DuplicateWatcher";
import { ContactsEditor } from "./ContactsEditor";
import { PostalAddressFields } from "./PostalAddressFields";
import { PersonsEditor } from "@/components/customers/PersonsEditor";
import { otherPhonesOf, personsOf } from "@/lib/customer-contacts";
import { customerFaxOf } from "@/lib/customer-fax";

export function CustomerForm({
  action,
  customer,
  stores,
  users,
  user,
  cancelHref,
  returnTo,
  changeNote,
  noticeNote,
}: {
  action: (formData: FormData) => Promise<void>;
  returnTo?: string;
  /** 重要情報の変更に承認が必要なときの案内 (編集の画面) */
  changeNote?: string;
  /** 承認なしで反映し、重要な情報の変更を知らせるときの案内 (編集の画面。お客様のご要望 2026-12-01「■4」) */
  noticeNote?: string;
  customer?: Partial<Customer>;
  stores: Store[];
  users: User[];
  user: User;
  cancelHref: string;
}) {
  const allStores = canSeeAllStores(user);
  const storeId = customer?.storeId ?? user.storeId;
  return (
    <form action={action} className="space-y-5">
      {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
      <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
        <Field label="氏名 / 会社名" required>
          <Input name="name" defaultValue={customer?.name} required placeholder="例: 山田 花子 / 株式会社○○" />
        </Field>
        <Field label="フリガナ">
          <Input name="kana" defaultValue={customer?.kana} placeholder="ヤマダ ハナコ" />
        </Field>
        <Field label="区分">
          <Select name="type" defaultValue={customer?.type ?? "individual"}>
            <option value="individual">個人</option>
            <option value="corporate">法人・施設</option>
          </Select>
        </Field>
        <Field label="代表者 (法人・施設の社長など)" hint="法人・施設のお客様のとき。個人のお客様は空欄">
          <Input name="representative" defaultValue={customer?.representative} placeholder="例: 代表取締役 山田 太郎" />
        </Field>
        <Field label="担当店舗" hint={allStores ? undefined : "店舗ロールは自店舗に固定されます"}>
          <Select name="storeId" defaultValue={storeId} disabled={!allStores}>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="電話番号 (主な番号)" hint="携帯と自宅など 2 つ目からは下の「ほかの電話番号」に">
          <Input name="phone" defaultValue={customer?.phone} placeholder="090-0000-0000" type="tel" />
        </Field>
        {/* FAX 番号 (お客様のご要望 2026-12-13「■5」)。帳票を FAX で送るときの送信先に自動で入る */}
        <Field label="FAX 番号" hint="帳票を FAX で送るときの送信先に自動で入ります (携帯電話の番号は登録できません)">
          <Input name="fax" defaultValue={customer?.fax ?? customerFaxOf(customer)?.fax ?? ""} placeholder="096-000-0000" type="tel" data-testid="customer-fax" />
        </Field>
        {/* 電話番号の複数登録 (お客様のご要望 2026-11-24「②」): 本人の携帯・自宅 (固定)・ご家族・勤務先など。どの番号からでも検索・紐付け・着信の照合ができる */}
        <Field label="ほかの電話番号 (携帯・自宅の固定電話・ご家族・勤務先など)" hint="何件でも登録できます。登録したどの番号からでも、顧客の検索・問い合わせの紐付け・着信の照合ができます" className="@xl:col-span-2">
          <ContactsEditor initial={otherPhonesOf(customer)} />
        </Field>
        {/* 法人・施設の先方の担当者 (氏名・携帯・メールなど。何人でも。お客様のご要望 2026-12-03) */}
        <div className="empty:hidden @xl:col-span-2">
          <PersonsEditor initial={personsOf(customer)} corporate={customer?.type === "corporate"} />
        </div>
        <Field label="メールアドレス">
          <Input name="email" type="email" defaultValue={customer?.email} />
        </Field>
        <Field label="LINE ID / 表示名">
          <Input name="lineId" defaultValue={customer?.lineId} />
        </Field>
        <Field label="希望する連絡手段">
          <Select name="preferredChannel" defaultValue={customer?.preferredChannel ?? "phone"}>
            {(["phone", "line", "email", "fax", "chatwork", "mail", "visit"] as const).map((c) => (
              <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>
            ))}
          </Select>
        </Field>
        {/* 住所を入れると郵便番号が自動で入る (お客様のご要望 2026-11-24「①」) */}
        <PostalAddressFields defaultAddress={customer?.address ?? ""} defaultPostal={customer?.postalCode ?? ""} />
        <Field label="担当者">
          <Select name="assignedUserId" defaultValue={customer?.assignedUserId ?? user.id}>
            {/* お客様の店舗の社員も選べる (店長がほかの店舗のお客様を編集するとき) */}
            {users.filter((u) => allStores || u.storeId === user.storeId || u.storeId === storeId || u.id === customer?.assignedUserId).map((u) => (
              <option key={u.id} value={u.id}>{u.name} ({u.title})</option>
            ))}
          </Select>
        </Field>
        {!customer && (
          <Field label="初回接点 (入口)">
            <Select name="firstContactChannel" defaultValue="phone">
              {(Object.keys(CHANNEL_LABEL) as (keyof typeof CHANNEL_LABEL)[]).map((c) => (
                <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="タグ" hint="カンマ区切り (例: リピーター, LINE登録)">
          <Input name="tags" defaultValue={customer?.tags?.join(", ")} />
        </Field>
      </div>
      <DuplicateWatcher check={checkCustomerDuplicates} excludeId={customer?.id} requireConfirm={!customer?.id} />
      <Field label="備考 (駐車・訪問時の注意など)">
        <Textarea name="notes" defaultValue={customer?.notes} />
      </Field>
      <div className="rounded-lg border border-line px-3 py-2.5">
        <label className="inline-flex items-center gap-2 text-sm text-ink">
          <input type="checkbox" name="tradeStopped" value="1" defaultChecked={Boolean(customer?.tradeStopped)} className="h-4 w-4" />
          取引停止 (見積・受注の登録時に警告を表示します)
        </label>
        <Input name="tradeStopNote" defaultValue={customer?.tradeStopNote} placeholder="理由 (例: 未払いのため 2024-03 から取引停止)" className="mt-2" aria-label="取引停止の理由" />
      </div>
      {noticeNote && !changeNote && (
        <div className="rounded-lg border border-line bg-subtle/60 px-3 py-2 text-xs text-ink-2" data-testid="customer-notice-note">
          <p>{noticeNote}</p>
          <Field label="変更の理由 (任意。お知らせに書きます)" className="mt-2">
            <Input name="changeReason" placeholder="例: 現場でお客様に確かめて電話番号を変更" />
          </Field>
        </div>
      )}
      {changeNote && (
        <div className="rounded-lg border border-warn/40 bg-warn-soft/40 px-3 py-2 text-xs text-ink-2">
          <p>{changeNote}</p>
          <Field label="重要情報を変更する理由 (承認者に伝わります)" className="mt-2">
            <Input name="changeReason" placeholder="例: お客様から電話番号の変更の連絡あり" />
          </Field>
        </div>
      )}
      <FormActions>
        <LinkButton href={cancelHref} variant="secondary">キャンセル</LinkButton>
        <Button type="submit">{customer?.id ? "更新する" : "登録する"}</Button>
      </FormActions>
    </form>
  );
}
