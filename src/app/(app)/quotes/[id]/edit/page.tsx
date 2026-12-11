import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditCaseStore, skipsApproval } from "@/lib/auth/permissions";
import { completedLockMessage, quoteCompletedLock } from "@/lib/case-access";
import { updateQuote } from "@/lib/actions/quotes";
import { customerName } from "@/lib/db/queries";
import { CATEGORY_LABEL } from "@/lib/constants";
import type { ServiceCategory } from "@/lib/db/types";
import { QuoteEditor } from "@/components/features/QuoteEditor";
import { DocTitleInput } from "@/components/features/DocTitleInput";
import { titleFromItems } from "@/lib/doc-title";
import { quoteHasInquiryTitle } from "@/lib/doc-title-sync";
import { taxModeOf } from "@/lib/quote-calc";
import { itemCategoryProps } from "@/lib/mgmt/categories";
import { dokoChoiceInfo } from "@/lib/mgmt/costing";
import { toDateKey } from "@/lib/format";
import { approvalSettings, manYen } from "@/lib/approval-rules";
import { Button, Card, Field, Flash, FormActions, Input, LinkButton, Note, PageHeader, Select, Textarea } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { isSitePath } from "@/lib/site-path";

export default async function EditQuotePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ err?: string; returnTo?: string }> }) {
  const { id } = await params;
  const { err, returnTo: rawReturn } = await searchParams;
  // 案件の画面・予定表の小さな画面の「見積書を修正」から開いたときは、保存のあとその画面に戻る (お客様のご要望 2026-12-11「■10」)。
  // 入力の誤りで断られたときはこの編集の画面に戻る (errorTo。入れた内容を見直せるように)
  const returnTo = isSitePath(rawReturn) ? rawReturn : undefined;
  const errorTo = returnTo ? `/quotes/${id}/edit?returnTo=${encodeURIComponent(returnTo)}` : undefined;
  const user = await requireUser();
  /** 見積の登録 (確定) は誰でも承認不要 (permissions.ts の skipsApproval・NO_APPROVAL_TYPES)。確定のあとの変更は ownAmend */
  const own = skipsApproval(user, "quote");
  const db = getDb();
  const q = db.quotes.find((x) => x.id === id);
  if (!q) notFound();
  // 売上確定のあと (施工完了・請求済・入金済) の明細・金額の修正: 一般社員は店長の承認、店長・管理者は自分の権限で反映 (お客様のご要望 2026-11-27「■1」。
  // 差額が小さい変更の承認の省略はしない。approval-decide.ts の salesAmountCorrection)
  const confirmed = db.orders.some((o) => o.quoteId === q.id && ["completed", "invoiced", "paid"].includes(o.status));
  const ownAmend = skipsApproval(user, "quote_amend");
  // 承認なしで反映する差額 (設定 → 承認ルール。既定 1 万円。お客様のご要望 2026-11-25「⑥」)
  const small = approvalSettings(db).smallChangeLimit;
  if (!canEditCaseStore(user, q.storeId)) redirect("/quotes?err=" + encodeURIComponent("この見積を編集する権限がありません。"));
  const lock = quoteCompletedLock(db, user, q);
  if (lock.locked) redirect(`/quotes/${id}?err=` + encodeURIComponent(completedLockMessage(lock.reason)));
  const customer = db.customers.find((c) => c.id === q.customerId);
  const amend = q.status !== "draft";
  const inquiryTitle = quoteHasInquiryTitle(db, q);
  const titleFollows = inquiryTitle || (Boolean(q.title) && q.title === titleFromItems(q.items));
  if (!["draft", "approved", "sent", "accepted"].includes(q.status) || q.pendingChange) {
    redirect(`/quotes/${id}?err=` + encodeURIComponent(q.pendingChange ? "承認待ちの変更があるため編集できません。" : "この状態の見積は編集できません。"));
  }
  return (
    <div className="max-w-5xl">
      <Flash err={err} />
      <PageHeader title={`${q.number} を編集`} description={`${customerName(q.customerId)} 様 · ${q.title} · 第${q.version}版`} back={returnTo ? { href: returnTo, label: "元の画面" } : { href: `/quotes/${id}`, label: "見積詳細" }} />
      {amend ? (
        <Note tone="warn">この見積は確定済み (承認済・送付済・受注) です。変更は第{q.version + 1}版として記録され、変更前の版は「版の履歴」に残ります (PDF も出力できます)。仕様だけの変更と、変更前後の差額が{manYen(small)}以下の変更は承認なしですぐに反映し、それを超える変更は承認者 (店長または管理者) の承認後に反映されます{confirmed ? "。売上確定のあとの変更は、差額にかかわらず店長の承認 (店長・管理者は承認不要) で、受注・請求書 (入金前) にも反映します" : ""}。変更は担当店舗・本部・管理者にお知らせします。</Note>
      ) : (
        <Note>{own ? "下書きの見積です。内容を修正して保存するか、そのまま確定できます (承認不要)。" : "下書きの見積です。内容を修正して保存するか、そのまま承認を申請できます。"}</Note>
      )}
      <Card className="mt-4">
        <form action={updateQuote.bind(null, id)} className="space-y-5">
          {/* Enter キーでは保存・確定しない (ボタンを押したときだけ。お客様のご要望 2026-11-30) */}
          <NoEnterSubmit />
          {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
          {errorTo && <input type="hidden" name="errorTo" value={errorTo} />}
          <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2 @4xl:grid-cols-4">
            {/* 件名は自由に直せる。問い合わせの言葉のまま (以前の初期値)・明細から作った件名のままなら、明細に合わせて作り直す (お客様のご要望 2026-11-30) */}
            <Field label="件名" className="@4xl:col-span-2">
              <DocTitleInput defaultValue={q.title} follow={titleFollows} note={inquiryTitle ? "問い合わせの内容が件名になっていたため、明細から作った件名を入れています。書き換えると、その件名のまま保存します" : undefined} />
            </Field>
            {!amend && (
              <>
                <Field label="種別">
                  <Select name="category" defaultValue={q.category}>
                    {(Object.keys(CATEGORY_LABEL) as ServiceCategory[]).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
                  </Select>
                </Field>
                <Field label="有効期限"><Input name="validUntil" type="date" defaultValue={q.validUntil} /></Field>
              </>
            )}
          </div>
          <div>
            <div className="label">明細</div>
            <QuoteEditor products={db.products} initialItems={q.items} initialDiscount={q.discount} initialTaxMode={taxModeOf(q)} {...itemCategoryProps(db, q.category)} doko={dokoChoiceInfo(db, toDateKey(new Date()))} />
          </div>
          <Field label="施工内容 (見積書に印字し、受注に引き継ぎます)" hint="例: 和室6畳 表替え (さくら)。家具の移動・古畳の引取を含みます">
            <Textarea name="workDetails" defaultValue={q.workDetails} rows={3} />
          </Field>
          <Field label="備考 (見積書に印字)"><Textarea name="notes" defaultValue={q.notes} /></Field>
          <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
            <Field label="施工場所 (お客様の住所と違うとき)" hint="例: ご実家・お子様の家など。空欄ならお客様の住所。受注・予定表・見積書に引き継ぎます">
              <Input name="siteAddress" defaultValue={q.siteAddress} placeholder={customer?.address ? `空欄 = ${customer.address}` : "熊本県…"} />
            </Field>
            <Field label="領収書の宛名 (お客様名と違うとき)" hint="例: 株式会社○○ (会社名義の領収書)。空欄ならお客様名。受注で変更できます">
              <Input name="receiptName" defaultValue={q.receiptName} placeholder={customer?.name ? `空欄 = ${customer.name} 様` : "株式会社○○"} />
            </Field>
          </div>

          {amend && (
            <Field label="変更理由" hint={`差額が${manYen(small)}を超える変更のときは必須です (承認者と変更履歴に記録されます)。差額が${manYen(small)}以下の変更・仕様だけの変更、件名・施工場所・領収書の宛名・明細の品目だけの変更は省略できます (版も増えません)`}>
              <Textarea name="reason" placeholder="例: お客様より網戸2枚の追加依頼" />
            </Field>
          )}
          <FormActions>
            <LinkButton href={returnTo ?? `/quotes/${id}`} variant="secondary">キャンセル</LinkButton>
            {amend ? (
              <Button type="submit" name="intent" value="amend">{ownAmend ? "変更を反映する (承認不要)" : confirmed ? "変更を保存する (店長の承認を申請)" : `変更を保存する (${manYen(small)}を超える変更は承認申請)`}</Button>
            ) : (
              <>
                <Button type="submit" name="intent" value="draft" variant="secondary">下書き保存</Button>
                <Button type="submit" name="intent" value="submit">{own ? "保存して確定 (承認不要)" : "保存して承認を申請"}</Button>
              </>
            )}
          </FormActions>
        </form>
      </Card>
    </div>
  );
}
