import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ClipboardCheck, FileText, Receipt, TriangleAlert } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canConfirmSales, skipsApproval } from "@/lib/auth/permissions";
import { orderAccessInfo, completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { liveInvoicesOfOrder, usesBatchBilling } from "@/lib/billing";
import { postingLabel, salesReadinessOf } from "@/lib/sales-ready";
import { salesConfirmed } from "@/lib/sales-lines";
import { pendingDateChange } from "@/lib/sales-date";
import { closedReason } from "@/lib/mgmt/close";
import { amendBlockedByInvoice } from "@/lib/invoice-sync";
import { staffChoiceGroups } from "@/lib/staff-choices";
import { WORK_ROLES, deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { taxModeOf } from "@/lib/quote-calc";
import { CHANNEL_LABEL, ORDER_STATUS, PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { paymentKindLabel } from "@/lib/payment-deduction";
import { accountingSettings } from "@/lib/accounting";
import { documentSettings } from "@/lib/doc-settings";
import { fmtDate, fmtDateTime, toDateKey, yen } from "@/lib/format";
import { changeOrderSalesDate, saveSales } from "@/lib/actions/sales";
import { Badge, Button, Card, CardHeader, Field, Flash, Input, Note, PageHeader, Select, StatusBadge, Textarea, buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PdfLink } from "@/components/features/PdfLink";
import { WorkStaffFields } from "@/components/features/WorkStaffFields";
import { PostingFields } from "@/components/features/PostingFields";
import { SalesLinesEditor } from "@/components/orders/SalesLinesEditor";
import { DocTitleInput } from "@/components/features/DocTitleInput";
import { invoiceTitleOf } from "@/lib/doc-title-sync";
import { activeReceipts } from "@/lib/receipts";
import { isSitePath } from "@/lib/site-path";
import { isDateKey } from "@/lib/calendar";
import { caseBrandOf, NO_BRAND } from "@/lib/customer-brands";
import { tatamiConfirmRows, tatamiFieldOptions, tatamiMissing } from "@/lib/mgmt/tatami-confirm";
import { TatamiMaterialsFields } from "@/components/orders/TatamiMaterialsFields";
import { LaterDeliveryConfirm } from "@/components/features/LaterDeliveryConfirm";
import { laterDeliveries } from "@/lib/later-delivery";
import { advanceHoldsOf, isOpenHold } from "@/lib/advance-holds";
import { buildCaseMap } from "@/lib/case-group";

export const metadata: Metadata = { title: "売上確定・請求書発行" };

/**
 * 売上確定・請求書発行 (お客様のご要望 2026-11-27「■1」。帳票の「売上確定・請求書発行」のボタンから)
 * 売上確定に要る 施工内容・明細と金額・作業の担当・ポスティング だけを 1 画面に出し、「売上確定・請求書発行」で施工完了 (売上計上日) と請求書の発行を 1 回で。
 * 確定のあとは同じ画面で修正 (金額は一般社員は店長の承認、店長・管理者は承認なし)。処理は src/lib/actions/sales.ts の saveSales
 *
 * 売上日 (売上計上日) と請求書の発行日は別々の欄 (お客様のご要望 2026-12-02: 前日に翌日の納品分の請求書を準備することがある)。
 * 売上日は今日より先・前の日付も選べ、確定のあとも同じ画面で直せる。
 * お客様のご指示 2026-12-02 夜: 売上日の修正は管理者・店長・一般社員とも承認なしでその場で反映 (入金済みの案件も。変更履歴に残すだけ・通知なし・月次確定した月は直せない)。
 * 確定のあとの売上日は、ほかの内容とは別の欄 (「売上日を保存」= changeOrderSalesDate) で直す: 入金済みなどでほかの内容を変えられない案件でも、
 * 作業の担当が未確定の以前の受注でも、売上日だけはその場で直せるように (「修正を保存」は担当者などがそろっていないと断るため)。src/lib/sales-date.ts
 */
export default async function SalesClosePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string; returnTo?: string; salesDate?: string; issueDate?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const o = db.orders.find((x) => x.id === id);
  if (!o) notFound();
  const info = orderAccessInfo(db, user, o);
  if (info.access === "none") redirect(`/orders?err=${encodeURIComponent("この案件を見る権限がありません。")}`);
  const returnTo = isSitePath(sp.returnTo) ? sp.returnTo : undefined;
  const back = returnTo ?? `/orders/${o.id}`;
  const self = `/orders/${o.id}/sales${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`;
  const customer = db.customers.find((c) => c.id === o.customerId);
  const caseBrand = caseBrandOf(db, o.id, customer);
  const q = o.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
  const confirmed = salesConfirmed(o);
  const open = ["confirmed", "scheduled", "in_progress"].includes(o.status);
  const lock = completedCaseLock(db, user, o);
  const canUse = canConfirmSales(user, o.storeId) && !lock.locked && (open || confirmed);
  const invoice = liveInvoicesOfOrder(db.invoices, o)[0];
  const batch = usesBatchBilling(customer);
  // ポスティングは個人のお客様の案件だけ (お客様のご連絡 2026-11-27「ポスティングは個人のみです」。法人は ④ を出さない)
  const ready = salesReadinessOf(db, o);
  const withPosting = ready.postingNeeded;
  const workStaff = workStaffOf(db, o);
  const groups = staffChoiceGroups(db, o.storeId, WORK_ROLES.flatMap((r) => workStaff[r]));
  const ownAmend = skipsApproval(user, "quote_amend");
  const amountBlock = confirmed ? amendBlockedByInvoice(db, { orderId: o.id }) : undefined;
  const linesLocked = Boolean(q?.pendingChange) || Boolean(amountBlock);
  const settings = documentSettings(db);
  const dueDefault = customer?.type === "corporate" ? Math.max(settings.paymentDays, 30) : 14;
  const title = confirmed ? "売上・請求書の修正" : "売上確定・請求書発行";
  const receipt = invoice ? activeReceipts(db, invoice.id).at(-1) : undefined;
  const receiptLabel = receipt ? `領収書 ${receipt.number} (印刷・修正)` : "領収書を発行";
  const today = toDateKey(new Date());
  // 売上確定の前: 断られて戻ったとき (担当者・ポスティングの未入力など) は、入れていた売上日・請求書の発行日を残す (今日の日付に戻さない)
  const salesDateDefault = !confirmed && isDateKey(sp.salesDate) ? sp.salesDate : today;
  const issueDateDefault = isDateKey(sp.issueDate) ? sp.issueDate : today;
  // 畳の材料 (縁の品番・畳床。お客様のご要望 2026-12-06): 見積の明細で縁・畳床を使う明細ごと。売上確定は欄がそろうまで断る (src/lib/mgmt/tatami-confirm.ts)
  const tmRows = tatamiConfirmRows(db, o, confirmed ? (o.salesDate ?? today) : salesDateDefault);
  const tmMissing = tatamiMissing(tmRows);
  const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦"];
  const tmStep = CIRCLED[withPosting ? 4 : 3];
  const step = CIRCLED[3 + (withPosting ? 1 : 0) + (tmRows.length ? 1 : 0)];
  // 売上確定のあとの売上日の修正 (承認なし・その場で反映。入金済みの案件も): 月次確定した月と、承認待ちの施工完了日の変更があるあいだは直せない
  const pendingChange = confirmed ? pendingDateChange(db, o.id) : undefined;
  const closedMonth = confirmed ? closedReason(db, o.salesDate, "売上日の変更") : null;
  const dateLocked = Boolean(pendingChange) || Boolean(closedMonth);
  // 売上日を直せる人 = この案件の売上確定ができる人 (入金済みなどでほかの内容を変えられない案件でも)
  const canDate = confirmed && o.status !== "cancelled" && canConfirmSales(user, o.storeId);
  const dateHint = closedMonth ?? (pendingChange ? "承認待ちの施工完了日の変更があるため、いまは直せません。" : "今日より先・前の日付も選べます。承認はいりません。「売上日を保存」を押すとその場で反映し、変更前後の日付・変更した人・日時を変更履歴に残します (通知はしません)。");
  // 売上確定の前に受け取った入金 (お客様のご要望 2026-12-03: 売上確定のときの前受金の充当の振替伝票を手で作らない・前受金の見落としを防ぐ)
  const acc = accountingSettings(db);
  const paidBefore = open && invoice ? db.payments.filter((p) => p.invoiceId === invoice.id).sort((a, b) => a.date.localeCompare(b.date)) : [];
  // 案件の前受金 (請求書の発行前に受け取った振込。請求書を発行したときに受け取った日の入金として記録する。src/lib/advance-holds.ts)
  const caseMap = buildCaseMap(db);
  const caseMembers = caseMap.members(caseMap.caseOf(o.id) ?? o.id);
  const caseHolds = advanceHoldsOf(db.settings, caseMembers ? [...caseMembers.inquiries, ...caseMembers.quotes, ...caseMembers.orders].map((x) => x.id) : [o.id]).filter(isOpenHold);
  // これから請求書を発行する案件 (発行日を選ぶ)
  const willIssue = !batch && !invoice;
  const laterItems = willIssue ? laterDeliveries(o, issueDateDefault) : [];

  return (
    <div className="mx-auto max-w-4xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title={title}
        icon={<ClipboardCheck />}
        badge={<StatusBadge value={o.status} map={ORDER_STATUS} />}
        description={`${o.number} · ${customer?.name ?? "-"} 様 · ${o.title}${o.siteAddress ? ` · ${o.siteAddress}` : ""}`}
        back={{ href: back, label: returnTo?.startsWith("/schedule") ? "予定表に戻る" : "受注の画面に戻る" }}
      />

      {confirmed && (
        <Card className="mb-4 border-good/40 bg-good-soft/30" data-testid="sales-confirmed">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Badge tone="good">売上確定済み</Badge>
            <span className="text-sm text-ink">売上日 {fmtDate(o.salesDate)}{invoice ? ` · 請求書の発行日 ${fmtDate(invoice.issueDate)}` : ""} · {yen(o.total)} (税込)</span>
            {invoice ? (
              <PdfLink href={`/api/pdf/invoices/${invoice.id}`} returnTo={self} className={buttonClass("primary", "sm")} testId="sales-invoice">
                <FileText />
                請求書 {invoice.number} {yen(invoice.total)}
              </PdfLink>
            ) : batch ? (
              <span className="text-xs text-ink-2">まとめ請求のお客様のため、請求書は締め日にまとめて発行します</span>
            ) : null}
            {/* 領収書 (お客様のご要望 2026-11-30「領収書ボタンも設置」。発行・宛名と内訳の修正は領収書の画面で) */}
            {invoice && (
              <Link href={`/orders/${o.id}/receipt?returnTo=${encodeURIComponent(returnTo ?? self)}`} className={buttonClass("primary", "sm")} data-testid="sales-receipt">
                <Receipt />
                {receiptLabel}
              </Link>
            )}
          </div>
          <p className="mt-2 text-[11px] text-ink-2">
            {canUse ? (
              <>
                直すときは下の内容を変えて「修正を保存」を押してください。施工内容・作業の担当{withPosting ? "・ポスティング" : ""}はすぐに反映します。明細・金額は{ownAmend ? "店長・管理者のためすぐに反映し" : "店長の承認のあとに反映し"}、受注・請求書 (入金前)・経営の集計・作業日報・インセンティブにも反映します。
              </>
            ) : null}
            {canDate ? `${canUse ? " " : ""}売上日 (売上計上日) は、すぐ下の「売上日」の欄で直せます (承認はいりません。「売上日を保存」ですぐに反映します)。` : ""}
          </p>
        </Card>
      )}

      {lock.locked && <Note tone="warn">{completedLockMessage(lock.reason)}{canDate ? " 売上日 (売上計上日) だけは、この画面の「売上日」の欄で直せます。" : ""}</Note>}
      {!canConfirmSales(user, o.storeId) && <Note tone="warn">この案件の売上確定・請求書の発行は、担当店舗の社員・本部・管理者が行えます (見るだけです)。</Note>}
      {!open && !confirmed && o.status !== "cancelled" && <Note tone="warn">{o.status === "pending_approval" || o.status === "returned" ? "契約の承認のあとに売上確定できます。" : "この状態の案件は売上確定できません。"}</Note>}
      {o.status === "cancelled" && <Note tone="warn">キャンセルした受注です。</Note>}
      {q?.pendingChange && (
        <Note tone="warn">
          明細・金額の修正が承認待ちです (¥{q.total.toLocaleString("ja-JP")} → ¥{q.pendingChange.total.toLocaleString("ja-JP")} · 申請 {db.users.find((u) => u.id === q.pendingChange?.requestedBy)?.name ?? "-"})。承認・差戻しのあとに明細を直せます。
        </Note>
      )}
      {amountBlock && <Note tone="warn">{amountBlock}</Note>}
      {paidBefore.length > 0 && (
        <div className="mb-4" data-testid="sales-advance">
          <Note tone="accent">
            売上確定の前に受け取った入金 (前受金) があります: {paidBefore.map((p) => `${fmtDate(p.date)} ${paymentKindLabel(p, PAYMENT_METHOD_LABEL)} ${yen(p.amount)}`).join("・")}。
            売上確定すると、この入金は自動で売掛金に充当されます (残り {yen(Math.max(0, (invoice?.total ?? o.total) - paidBefore.reduce((a, p) => a + p.amount, 0)))})。
            {acc.advanceAcrossMonths ? `売上日が受け取った月より後の月なら、売上日の振替伝票「${acc.advance} / ${acc.receivable}」も自動でできます (同じ月のうちの売上なら、はじめから${acc.receivable}の回収になるため振替伝票は要りません)。` : `売上日の振替伝票「${acc.advance} / ${acc.receivable}」も自動でできます。`}
          </Note>
        </div>
      )}
      {caseHolds.length > 0 && (
        <div className="mb-4" data-testid="sales-advance-hold">
          <Note tone="accent">
            請求書の発行の前に受け取った前受金があります: {caseHolds.map((h) => `${fmtDate(h.date)} 振込 ${yen(h.amount)}${h.payer ? ` (${h.payer})` : ""}`).join("・")}。
            請求書を発行すると、受け取った日の入金として自動で記録します (入金の登録は要りません)。
          </Note>
        </div>
      )}
      {pendingChange && (
        <Note tone="warn">
          施工完了日の変更が承認待ちです (申請 {db.users.find((u) => u.id === pendingChange.requestedBy)?.name ?? "-"} · {pendingChange.requiredRole === "admin" ? "管理者" : "店長"}の承認)。承認・差戻しのあとに売上日を直せます。
        </Note>
      )}

      {/* 売上確定のあとの売上日: ほかの内容とは別の欄で、その場で直す (お客様のご指示 2026-12-02 夜「承認不要・入金済みの案件も含め、その場で反映」) */}
      {canDate && (
        <form action={changeOrderSalesDate.bind(null, o.id)} className="mb-4" data-testid="sales-date-form">
          <NoEnterSubmit />
          {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
          <Card id="sales-date">
            <CardHeader title="売上日" description="売上日 (売上計上日) を直すと、経営ダッシュボード・月次の集計・売掛・会計データがこの日付に変わります。請求書の発行日は変わりません" />
            <div className="flex flex-wrap items-end gap-3">
              <Field label="売上日 (売上計上日)">
                <Input type="date" name="salesDate" defaultValue={o.salesDate ?? ""} disabled={dateLocked} required data-testid="sales-date" />
              </Field>
              {!dateLocked && (
                <Field label="売上日を直す理由 (任意)" className="min-w-0 flex-1 basis-56">
                  <Input name="salesDateReason" maxLength={200} placeholder="例: 納品が翌日になった・日付の入力の誤り" />
                </Field>
              )}
              {!dateLocked && (
                <Button type="submit" data-testid="sales-date-save">
                  売上日を保存
                </Button>
              )}
            </div>
            <p className="mt-2 text-[11px] text-ink-2">
              {dateHint}
              {!dateLocked && canUse ? " 売上日は、この欄の「売上日を保存」で保存します (下の「修正を保存」では変わりません)。" : ""}
            </p>
          </Card>
        </form>
      )}

      <form action={saveSales.bind(null, o.id)} className="space-y-4" data-testid="sales-form">
        {/* Enter キーでは売上確定・保存しない (ボタンを押したときだけ。お客様のご要望 2026-11-30) */}
        <NoEnterSubmit />
        {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
        <fieldset disabled={!canUse} className="space-y-4">
          <Card>
            <CardHeader title="① 件名・施工内容" description="件名は請求書・納品書に印字します (初期値は受注の内容)。施工内容はお客様に行った工事の内容 (請求書・受注に残ります)" />
            {/* 件名 (お客様のご要望 2026-11-30「件名を任意に変更できるように。初期値は見積・受注の内容」) */}
            <Field label="件名" className="mb-3">
              <DocTitleInput defaultValue={invoice?.title && invoice.title !== o.title ? invoice.title : invoiceTitleOf(db, o)} items={q?.items} />
            </Field>
            <Textarea name="workDetails" aria-label="施工内容" rows={3} maxLength={2000} defaultValue={o.workDetails ?? q?.workDetails ?? ""} placeholder="例: 和室6畳 表替え (さくら)・襖 2 枚 張替え" />
            {/* 会社の事業名 (請求書に明記。事業名を登録した会社の案件だけ。お客様のご要望 2026-12-03「■1」) */}
            {caseBrand.brands.length > 0 && (
              <Field label="請求書に明記する事業名" className="mt-3" hint="請求書・納品書の「現場」に事業名を印字します">
                <Select name="caseBrand" defaultValue={caseBrand.source === "chosen" ? (caseBrand.brand ?? NO_BRAND) : "auto"} data-testid="sales-brand">
                  <option value="auto">自動 ({caseBrand.auto ?? "事業名なし"})</option>
                  {caseBrand.brands.map((b) => (
                    <option key={b.name} value={b.name}>{b.name}</option>
                  ))}
                  <option value={NO_BRAND}>事業名なし (会社の案件)</option>
                </Select>
              </Field>
            )}
          </Card>

          <Card>
            <CardHeader
              title="② 明細・金額"
              description={
                q
                  ? confirmed
                    ? `直すと見積の新しい版になります (前の版は残ります)。${ownAmend ? "店長・管理者のためすぐに反映します" : "一般社員の修正は店長の承認のあとに反映します"}`
                    : "当日の追加・取りやめがあれば直してください。直すと見積の新しい版になります (前の版は残ります)"
                  : "見積から作っていない受注のため、金額は受注の画面の「契約内容の変更」で直します"
              }
            />
            {q ? (
              <>
                <SalesLinesEditor initial={q.items.map((i) => ({ id: i.id, name: i.name, spec: i.spec, qty: i.qty, unit: i.unit, unitPrice: i.unitPrice }))} discount={q.discount} taxMode={taxModeOf(q)} original={q.total} disabled={linesLocked || !canUse} />
                {!linesLocked && canUse && (
                  <Field label="金額を直す理由 (直したときだけ)" className="mt-2">
                    <Input name="reason" maxLength={200} placeholder={confirmed ? "例: 請求金額の入力の誤り・追加の工事" : "例: 現場で襖 1 枚を追加"} />
                  </Field>
                )}
              </>
            ) : (
              <p className="text-lg font-semibold text-ink tnum">{yen(o.total)} <span className="text-xs font-normal text-ink-3">(税込)</span></p>
            )}
          </Card>

          <Card id="work-staff">
            <CardHeader title="③ 担当者" description="作業ごとに実際に作業した人 (複数可。いなければ「なし」)。インセンティブ・作業日報に使います" />
            <WorkStaffFields groups={groups} value={workStaff} require />
          </Card>

          {withPosting && (
            <Card>
              <CardHeader title="④ ポスティング実績" description="誰が何枚配ったか (配っていなければ「配れてない」)。作業日報に出ます" />
              {/* 現場の担当者が予定表・案件の画面で先に入れた枚数はそのまま入る (お客様のご要望 2026-12-01「■2」) */}
              {o.posting && (
                <p className="mb-2 rounded-lg bg-good-soft/60 px-2 py-1 text-xs text-good-ink" data-testid="sales-posting-entered">
                  入力済み: {postingLabel(o.posting, (id) => db.users.find((u) => u.id === id)?.name ?? "-")} (入力: {db.users.find((u) => u.id === o.posting?.updatedBy)?.name ?? "-"} {fmtDateTime(o.posting.updatedAt)})。このまま確定できます。
                </p>
              )}
              <PostingFields groups={groups} value={o.posting} defaultDate={o.posting?.date ?? o.salesDate ?? toDateKey(new Date())} defaultUserIds={o.posting ? [] : deliveryStaffOf(workStaff).slice(0, 3)} />
            </Card>
          )}

          {tmRows.length > 0 && (
            <Card id="tatami-materials">
              <CardHeader
                title={`${tmStep} 畳の材料 (縁の品番・畳床)`}
                description="畳の材料原価の自動計算に使います。縁は品番 (縁を使わなければ「縁なし」)、新調は畳床の種別 → サイズ → 厚み を選んでください。原価表にないものは書いて登録すると、本部・管理者が原価を設定し、以降は自動で計算します"
              />
              <TatamiMaterialsFields rows={tmRows} choices={tatamiFieldOptions(db)} disabled={!canUse} />
            </Card>
          )}

          {!confirmed && open && (
            <Card>
              <CardHeader
                title={`${step} 売上確定・請求書発行`}
                description={
                  batch
                    ? "売上日 (売上計上日) を選んで売上を確定します。今日より先・前の日付も選べます。このお客様はまとめ請求のため、請求書は締め日にまとめて発行します"
                    : invoice
                      ? "売上日 (売上計上日) を選んで売上を確定します。今日より先・前の日付も選べます"
                      : "売上日 (売上計上日) と請求書の発行日は別々に選べます。翌日の納品分の請求書を前日に準備するときは、売上日に納品の日を入れてください"
                }
              />
              <div className="flex flex-wrap items-start gap-3">
                <Field label="売上日 (売上計上日)" hint="売上の集計・月次の集計に入る日">
                  <Input type="date" name="salesDate" defaultValue={salesDateDefault} data-testid="sales-date" />
                </Field>
                {willIssue && (
                  <Field label="請求書の発行日" hint="請求書に印字する日付">
                    <Input type="date" name="issueDate" defaultValue={issueDateDefault} data-testid="sales-issue-date" />
                  </Field>
                )}
                {tmMissing.length > 0 && <p className="w-full text-[11px] text-warn-ink" data-testid="sales-tatami-missing">{tmStep} 畳の材料 (縁の品番・畳床) を入れてから確定してください。</p>}
                {!ready.ok && <p className="w-full text-[11px] text-warn-ink">{withPosting ? "③ 担当者と ④ ポスティングを入れてから確定してください (作業ごとに担当者か「なし」、ポスティングは枚数か「配れてない」)。" : "③ 担当者を入れてから確定してください (作業ごとに担当者か「なし」)。"}</p>}
              </div>
              {!batch && !invoice && (
                <details className="mt-2 text-xs">
                  <summary className="cursor-pointer text-ink-2">請求書の設定 (支払期限・お渡しの方法・備考。ふだんはそのまま)</summary>
                  <div className="mt-2 grid grid-cols-1 gap-2 @xl:grid-cols-3">
                    <Field label="支払期限 (日後)">
                      <Input type="number" name="dueDays" min={1} max={180} defaultValue={dueDefault} />
                    </Field>
                    <Field label="お渡しの方法">
                      <Select name="sentVia" defaultValue="visit">
                        {(["visit", "mail", "email", "line", "chatwork"] as const).map((c) => (
                          <option key={c} value={c}>
                            {CHANNEL_LABEL[c]}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="備考 (請求書に印字)">
                      <Input name="notes" maxLength={200} />
                    </Field>
                  </div>
                </details>
              )}
              {invoice && <p className="mt-2 text-[11px] text-ink-2">請求書 {invoice.number} は発行済みです (売上確定で請求済みになります)。</p>}
            </Card>
          )}

          {confirmed && o.status === "completed" && willIssue && (
            <Card>
              <CardHeader title={`${step} 請求書の発行`} description="これから発行する請求書の発行日を選べます (売上日とは別の日付にできます)。下の「請求書を発行」で発行します" />
              <Field label="請求書の発行日" hint="請求書に印字する日付" className="max-w-xs">
                <Input type="date" name="issueDate" defaultValue={issueDateDefault} data-testid="sales-issue-date" />
              </Field>
            </Card>
          )}

          {canUse && willIssue && laterItems.length > 0 && <LaterDeliveryConfirm items={laterItems} />}
          {canUse && (
            <div className="flex flex-wrap items-center gap-2">
              {!confirmed ? (
                <>
                  <Button type="submit" name="intent" value="confirm" data-testid="sales-confirm">
                    <ClipboardCheck />
                    {batch || invoice ? "売上確定" : "売上確定・請求書発行"} ({yen(o.total)})
                  </Button>
                  <Button type="submit" name="intent" value="save" variant="ghost" size="sm">
                    確定せずに保存
                  </Button>
                </>
              ) : (
                <>
                  <Button type="submit" name="intent" value="save" data-testid="sales-save">
                    修正を保存
                  </Button>
                  {o.status === "completed" && !invoice && !batch && (
                    <Button type="submit" name="intent" value="invoice" variant="secondary" data-testid="sales-invoice-issue">
                      <FileText />
                      請求書を発行 ({yen(o.total)})
                    </Button>
                  )}
                </>
              )}
              {!confirmed && ready.ok === false && (
                <span className="inline-flex items-center gap-1 text-[11px] text-ink-3">
                  <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
                  {withPosting ? "担当者・ポスティングが未入力のときは確定できません" : "担当者が未入力のときは確定できません"}
                </span>
              )}
            </div>
          )}
        </fieldset>
      </form>
    </div>
  );
}
