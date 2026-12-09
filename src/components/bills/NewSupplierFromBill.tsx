import { Button, Card, CardHeader, Field, Input, Note, Select } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PURCHASE_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL, SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { ACCOUNT_TYPE_LABEL } from "@/lib/payables/zengin";
import { registerSupplierFromBill } from "@/lib/actions/bill-supplier";
import type { SupplierDraft } from "@/lib/bills/new-supplier";

/**
 * 仕入先マスタにない請求書の発行元を、読み取った内容を初期値にして新しく登録する欄 (お客様のご要望 2026-12-09「■1」)。
 * 仕入請求書の登録の画面 (/purchases/new?documentId=) で、仕入先が決まらないとき・本部と管理者に出す
 */
export function NewSupplierFromBill({ documentId, draft }: { documentId: string; draft: SupplierDraft }) {
  return (
    <Card className="mt-4" id="new-supplier">
      <CardHeader title="この請求書の仕入先を登録する" description="仕入先マスタにない請求元です。請求書から読み取った内容を入れています。確かめて「仕入先マスタに登録」を押すと、この仕入先を選んだ状態で仕入請求書の登録に進みます。" />
      {draft.found.length > 0 ? (
        <Note tone="accent">請求書から入れた項目: {draft.found.join("・")}。空の項目は請求書に見つからなかったものです (分かれば入れてください。あとから仕入先の画面でも直せます)。</Note>
      ) : (
        <Note>請求書から連絡先・振込先を読み取れませんでした。請求書を見ながら入れてください (受信箱の「読み取り直す」で読み取り直すこともできます)。</Note>
      )}
      <form action={registerSupplierFromBill} className="mt-3 space-y-3" data-testid="new-supplier-form">
        <NoEnterSubmit />
        <input type="hidden" name="documentId" value={documentId} />
        <input type="hidden" name="source" value={draft.source} />
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          <Field label="仕入先の名前" required>
            <Input name="name" defaultValue={draft.name} required maxLength={100} placeholder="例: ○○実業 株式会社" />
          </Field>
          <Field label="フリガナ" hint="カタカナで保存します">
            <Input name="kana" defaultValue={draft.kana} maxLength={100} />
          </Field>
          <Field label="種類">
            <Select name="kind" defaultValue={draft.kind}>
              {Object.entries(SUPPLIER_KIND_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
          </Field>
          <Field label="いつもの勘定科目" hint="明細の品名からの案です">
            <Select name="category" defaultValue={draft.category}>
              {[...new Set(PURCHASE_ACCOUNTS)].map((a) => <option key={a} value={a}>{a}</option>)}
            </Select>
          </Field>
          <Field label="支払方法">
            <Select name="payMethod" defaultValue={draft.payMethod}>
              {Object.entries(PURCHASE_PAY_METHOD_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
          </Field>
          <Field label="適格請求書の登録番号" hint="T と 13 桁の数字">
            <Input name="registrationNumber" defaultValue={draft.registrationNumber} maxLength={20} placeholder="T1234567890123" />
          </Field>
          <label className="flex items-center gap-2 text-sm @xl:col-span-2">
            <input type="checkbox" name="nonInvoice" value="1" defaultChecked={draft.nonInvoice} className="h-4 w-4" />
            登録番号のない仕入先 (非インボイス)
          </label>
          <Field label="郵便番号">
            <Input name="postalCode" defaultValue={draft.postalCode} maxLength={10} placeholder="123-4567" />
          </Field>
          <Field label="住所">
            <Input name="address" defaultValue={draft.address} maxLength={200} />
          </Field>
          <Field label="電話">
            <Input name="phone" defaultValue={draft.phone} maxLength={20} inputMode="tel" />
          </Field>
          <Field label="FAX">
            <Input name="fax" defaultValue={draft.fax} maxLength={20} inputMode="tel" />
          </Field>
          <Field label="メール" hint="請求書を送ってくるアドレス">
            <Input name="email" type="email" defaultValue={draft.email} maxLength={120} />
          </Field>
        </div>
        <fieldset className="rounded-lg border border-line p-3">
          <legend className="px-1 text-xs font-medium text-ink-2">振込先</legend>
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            <Field label="銀行名">
              <Input name="bankName" defaultValue={draft.bankName} maxLength={40} />
            </Field>
            <Field label="銀行コード (4 桁)" hint="総合振込に使います。分からなければ空欄">
              <Input name="bankCode" defaultValue={draft.bankCode} maxLength={4} inputMode="numeric" />
            </Field>
            <Field label="支店名">
              <Input name="bankBranch" defaultValue={draft.bankBranch} maxLength={40} />
            </Field>
            <Field label="支店コード (3 桁)" hint="分からなければ空欄">
              <Input name="branchCode" defaultValue={draft.branchCode} maxLength={3} inputMode="numeric" />
            </Field>
            <Field label="預金種目">
              <Select name="bankType" defaultValue={draft.bankType}>
                {Object.entries(ACCOUNT_TYPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </Select>
            </Field>
            <Field label="口座番号">
              <Input name="bankNumber" defaultValue={draft.bankNumber} maxLength={8} inputMode="numeric" />
            </Field>
            <Field label="口座名義 (カナ)" className="@xl:col-span-2">
              <Input name="bankHolder" defaultValue={draft.bankHolder} maxLength={60} />
            </Field>
          </div>
          <p className="mt-2 text-[11px] text-ink-3">銀行コード・支店コードまで入れると、総合振込のデータに使える口座として登録します。コードがなければ、振込先の文として残します (総合振込の前に仕入先の画面でコードを入れてください)。</p>
        </fieldset>
        <p className="text-xs text-ink-3">支払条件は「月末締め・翌月末払い」で登録します (違えば仕入先の画面で変えてください)。同じ名前の仕入先がすでにあれば新しく作らず、その仕入先を選びます。</p>
        <Button type="submit" data-testid="new-supplier-submit">仕入先マスタに登録</Button>
      </form>
    </Card>
  );
}
