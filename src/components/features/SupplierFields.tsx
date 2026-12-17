import type { Supplier } from "@/lib/db/types";
import { BILL_CYCLE_LABEL, BILL_VIA_LABEL, BOOK_AS_LABEL, PAY_PLAN_SECTION_LABEL, PURCHASE_PAY_METHOD_LABEL, SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { ACCOUNT_TYPE_LABEL } from "@/lib/payables/zengin";
import { fixedLinesText } from "@/lib/payables/fixed-lines";
import { Field, Input, Select, Textarea } from "@/components/ui";

/** 仕入先・協力業者の入力欄 (登録・変更で共通) */
export function SupplierFields({ s, formalCandidates = [] }: { s?: Partial<Supplier>; formalCandidates?: string[] }) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
        <Field label="名前 (社内の呼び名)" required><Input name="name" defaultValue={s?.name} required /></Field>
        <Field
          label="正式名称 (発注書の宛名)"
          hint={`${formalCandidates.length ? `請求書の発行元: ${formalCandidates.join(" / ")}。` : ""}請求書に書かれた正式名称を入れてください。発注書には「株式会社」などの法人格を省いて印字します。空欄なら「名前」を印字します`}
          className="@xl:col-span-2"
        >
          <Input name="formalName" defaultValue={s?.formalName ?? ""} list={formalCandidates.length ? "supplier-formal-candidates" : undefined} placeholder="例: 株式会社○○" maxLength={120} />
          {formalCandidates.length > 0 && (
            <datalist id="supplier-formal-candidates">
              {formalCandidates.map((n) => <option key={n} value={n} />)}
            </datalist>
          )}
        </Field>
        <Field label="フリガナ"><Input name="kana" defaultValue={s?.kana} /></Field>
        <Field label="区分">
          <Select name="kind" defaultValue={s?.kind ?? "supplier"}>
            {(Object.keys(SUPPLIER_KIND_LABEL) as (keyof typeof SUPPLIER_KIND_LABEL)[]).map((k) => <option key={k} value={k}>{SUPPLIER_KIND_LABEL[k]}</option>)}
          </Select>
        </Field>
        <Field label="取扱品目・業種"><Input name="category" defaultValue={s?.category === "未分類" ? "" : s?.category} placeholder="例: 畳表 / クロス工事" /></Field>
        <Field label="先方の担当者"><Input name="contactName" defaultValue={s?.contactName} /></Field>
        <Field label="電話"><Input name="phone" defaultValue={s?.phone} /></Field>
        <Field label="FAX"><Input name="fax" defaultValue={s?.fax} /></Field>
        <Field label="メール"><Input name="email" type="email" defaultValue={s?.email} /></Field>
        <Field label="郵便番号"><Input name="postalCode" defaultValue={s?.postalCode} /></Field>
      </div>
      <Field label="住所"><Input name="address" defaultValue={s?.address} /></Field>
      <fieldset className="rounded-lg border border-line p-3">
        <legend className="px-1 text-xs font-medium text-ink">支払条件 (仕入請求書の支払期限を自動で計算します)</legend>
        <div className="grid grid-cols-2 gap-3 @xl:grid-cols-4">
          <Field label="締め日" hint="31 = 末日"><Input name="closingDay" type="number" min={1} max={31} defaultValue={s?.closingDay ?? 31} /></Field>
          <Field label="支払月">
            <Select name="payMonthOffset" defaultValue={s?.payMonthOffset != null ? String(s.payMonthOffset) : s ? "" : "1"}>
              <option value="">(文章から読む / 都度払い)</option>
              <option value="0">当月</option>
              <option value="1">翌月</option>
              <option value="2">翌々月</option>
              <option value="3">3 か月後</option>
            </Select>
          </Field>
          <Field label="支払日" hint="31 = 末日"><Input name="payDay" type="number" min={1} max={31} defaultValue={s ? s.payDay : 31} /></Field>
          <Field label="支払条件 (文章)" hint="例: 月末締め 翌月末払い / 都度払い"><Input name="paymentTerms" defaultValue={s?.paymentTerms} /></Field>
          <Field label="いつもの支払方法" hint="総合振込の仕入先は、税理士に渡す買掛一覧と会計データの支払の仕訳に入ります" className="col-span-2 @xl:col-span-4">
            <Select name="payMethod" defaultValue={s?.payMethod ?? ""}>
              <option value="">(未設定)</option>
              {(Object.keys(PURCHASE_PAY_METHOD_LABEL) as (keyof typeof PURCHASE_PAY_METHOD_LABEL)[]).map((m) => <option key={m} value={m}>{PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
            </Select>
          </Field>
        </div>
      </fieldset>
      <fieldset className="rounded-lg border border-line p-3">
        <legend className="px-1 text-xs font-medium text-ink">請求書の届き方・振込手数料 (請求書の到着チェックと支払予定表に使います)</legend>
        <div className="grid grid-cols-2 gap-3 @xl:grid-cols-4">
          <Field label="いつもの請求の時期" hint="毎月・2 か月ごとの仕入先は「請求書の到着チェック」に並びます">
            <Select name="cycle" defaultValue={s?.payProfile?.cycle ?? ""}>
              <option value="">(未設定)</option>
              {(Object.keys(BILL_CYCLE_LABEL) as (keyof typeof BILL_CYCLE_LABEL)[]).map((k) => <option key={k} value={k}>{BILL_CYCLE_LABEL[k]}</option>)}
            </Select>
          </Field>
          <Field label="届く日 (翌月の)" hint="空欄は 10 日"><Input name="arriveDay" type="number" min={1} max={31} defaultValue={s?.payProfile?.arriveDay} /></Field>
          <Field label="2 か月ごとの基準の月" hint="例: 偶数の月 = 2"><Input name="baseMonth" type="number" min={1} max={12} defaultValue={s?.payProfile?.baseMonth} /></Field>
          <Field label="受け取り方">
            <Select name="via" defaultValue={s?.payProfile?.via ?? ""}>
              <option value="">(未設定)</option>
              {(Object.keys(BILL_VIA_LABEL) as (keyof typeof BILL_VIA_LABEL)[]).map((k) => <option key={k} value={k}>{BILL_VIA_LABEL[k]}</option>)}
            </Select>
          </Field>
          <Field label="受け取り方のメモ" hint="ログインする画面の場所など。パスワードは書かないでください" className="col-span-2"><Input name="viaNote" defaultValue={s?.payProfile?.viaNote} maxLength={200} /></Field>
          <Field label="請求書・領収書を送ってくるメールアドレス" hint="1 行 1 件。ドメインだけなら「@example.co.jp」。上の「メール」と違うアドレス (Bill One・Park Direct などのお知らせ) も。このアドレスから info@ に届いた請求書は、この仕入先として受信箱に入ります" className="col-span-2">
            <Textarea name="billSenders" defaultValue={(s?.payProfile?.billSenders ?? []).join("\n")} rows={2} placeholder={"billing@example.co.jp\n@example.co.jp"} />
          </Field>
          <Field label="請求書を取得するページ (Web)" hint="ZAC・Web 帳票などのダウンロードのページ。毎月の請求書の到着チェックにリンクを出します (システムはログインしません。ID・パスワードは入れないでください)" className="col-span-2"><Input name="billUrl" type="url" defaultValue={s?.payProfile?.billUrl} maxLength={300} placeholder="https://" /></Field>
          <Field label="振込手数料の負担" hint={s?.payProfile?.bankFeeBearer ? `銀行の受取人マスタの登録: ${s.payProfile.bankFeeBearer === "theirs" ? "先方負担" : "当方負担"}${s.payProfile.feeBearer && s.payProfile.feeBearer !== s.payProfile.bankFeeBearer ? " (この欄と違います。確認できたら直してください)" : ""}` : "確認できていなければ空欄のままにしてください"}>
            <Select name="feeBearer" defaultValue={s?.payProfile?.feeBearer ?? ""}>
              <option value="">(未設定 = 当方)</option>
              <option value="ours">当方負担</option>
              <option value="theirs">先方負担 (振込額から引く)</option>
            </Select>
          </Field>
          <Field label="振込手数料 (円)"><Input name="fee" type="number" min={0} max={10000} defaultValue={s?.payProfile?.fee} placeholder="例: 165" /></Field>
          <Field label="計上の区分" hint="未設定は支払方法から (総合振込 = 買掛金、都度振込・口座振替・カード・現金 = 支払時に計上)。総合振込で未払金にする仕入先は、ここで未払金を選びます" className="col-span-2">
            <Select name="bookAs" defaultValue={s?.payProfile?.bookAs ?? ""}>
              <option value="">(支払方法から自動)</option>
              {(Object.keys(BOOK_AS_LABEL) as (keyof typeof BOOK_AS_LABEL)[]).map((k) => <option key={k} value={k}>{BOOK_AS_LABEL[k]}</option>)}
            </Select>
          </Field>
          <Field label="支払予定表の欄" hint="未設定は取扱品目・科目・支払方法から自動">
            <Select name="planGroup" defaultValue={s?.payProfile?.planGroup ?? ""}>
              <option value="">(自動)</option>
              {(Object.keys(PAY_PLAN_SECTION_LABEL) as (keyof typeof PAY_PLAN_SECTION_LABEL)[]).map((k) => <option key={k} value={k}>{PAY_PLAN_SECTION_LABEL[k]}</option>)}
            </Select>
          </Field>
          <Field label="取引先コード" hint="買掛一覧の番号"><Input name="supplierCode" defaultValue={s?.payProfile?.code} maxLength={10} /></Field>
          <Field label="欄の中の並び" hint="小さい順。空欄は名前の順"><Input name="planOrder" type="number" min={1} max={999} defaultValue={s?.payProfile?.planOrder} /></Field>
          <label className="col-span-2 flex items-center gap-2 self-end pb-2 text-sm text-ink"><input type="checkbox" name="nonInvoice" defaultChecked={s?.payProfile?.nonInvoice} className="h-4 w-4" /> 非インボイス (適格請求書発行事業者ではない)</label>
        </div>
      </fieldset>
      <Field label="毎月定額の支払 (請求書なし)" hint="届く請求書に毎月足して払う定額の分 (例: 一般賦課金, 35000, 諸会費)。1 行 1 件「名前, 金額 (税込), 勘定科目[, 店舗]」。請求書の到着チェックの「定額分を登録」で仕入請求書にします">
        <Textarea name="fixedLines" defaultValue={fixedLinesText(s?.payProfile?.fixedLines)} rows={2} placeholder={"一般賦課金, 35000, 諸会費\n固定資産税, 4676, 租税公課"} />
      </Field>
      <fieldset className="rounded-lg border border-line p-3">
        <legend className="px-1 text-xs font-medium text-ink">総合振込の振込先の口座 (銀行に取り込むファイルに使います)</legend>
        <div className="grid grid-cols-2 gap-3 @xl:grid-cols-4">
          <Field label="銀行コード (4 桁)"><Input name="bankCode" defaultValue={s?.payProfile?.bank?.bankCode} inputMode="numeric" /></Field>
          <Field label="銀行名"><Input name="bankName" defaultValue={s?.payProfile?.bank?.bankName} maxLength={40} /></Field>
          <Field label="支店コード (3 桁)"><Input name="branchCode" defaultValue={s?.payProfile?.bank?.branchCode} inputMode="numeric" /></Field>
          <Field label="支店名"><Input name="branchName" defaultValue={s?.payProfile?.bank?.branchName} maxLength={40} /></Field>
          <Field label="預金種目"><Select name="accountType" defaultValue={s?.payProfile?.bank?.type ?? "1"}>{(Object.keys(ACCOUNT_TYPE_LABEL) as (keyof typeof ACCOUNT_TYPE_LABEL)[]).map((k) => <option key={k} value={k}>{ACCOUNT_TYPE_LABEL[k]}</option>)}</Select></Field>
          <Field label="口座番号"><Input name="accountNumber" defaultValue={s?.payProfile?.bank?.number} inputMode="numeric" /></Field>
          <Field label="口座名義 (カナ)" hint="半角カナに直します。例: カ)タタミヤ" className="col-span-2"><Input name="accountHolder" defaultValue={s?.payProfile?.bank?.holder} maxLength={100} /></Field>
        </div>
      </fieldset>
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
        <Field label="振込先 (メモ)" hint="銀行・支店・種別・口座番号・名義。総合振込のファイルには上の口座を使います"><Input name="bankInfo" defaultValue={s?.bankInfo} /></Field>
        <Field label="登録番号 (適格請求書)" hint="T + 13 桁"><Input name="registrationNumber" defaultValue={s?.registrationNumber} placeholder="T1234567890123" /></Field>
        <Field label="LINE ユーザー ID" hint="LINE で連絡するとき (U で始まる 33 文字)"><Input name="lineId" defaultValue={s?.lineId} /></Field>
        <Field label="Chatwork ルーム ID" hint="この取引先とのやりとりのルーム (数字)"><Input name="chatworkRoomId" defaultValue={s?.chatworkRoomId} /></Field>
      </div>
      <Field label="メモ"><Textarea name="notes" defaultValue={s?.notes} rows={2} /></Field>
      <label className="flex items-center gap-2 text-sm text-ink">
        <input type="hidden" name="active" value="off" />
        <input type="checkbox" name="active" value="on" defaultChecked={s?.active !== false} className="h-4 w-4" /> 取引中 (外すと一覧・選択肢に出しません)
      </label>
    </div>
  );
}
