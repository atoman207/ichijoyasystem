import { NextResponse } from "next/server";
import { faxLines, lineLabel, parseFaxLines } from "@/lib/fax/lines";
import { writeFaxLines } from "@/lib/fax/lines-save";
import { payablesSetupFix, payeeMasterFix } from "@/lib/data-fix/payables-1205";
import { mandayAllowanceFix, postingTargetsFix } from "@/lib/data-fix/kpi-1210";
import { incentivePeopleFix } from "@/lib/data-fix/kpi-1217";
import { hireDatesFix } from "@/lib/data-fix/kpi-1219";
import { leaveAutoOffFix, payThisMonthFix } from "@/lib/data-fix/leave-1224";
import { castimeRecordFix } from "@/lib/data-fix/castime-1221";
import { reviewPayFix } from "@/lib/data-fix/review-pay-1221";
import { apOpsFix } from "@/lib/data-fix/ap-1222";
import { quoteInquiryRelinkFix } from "@/lib/data-fix/quote-inquiry-relink";
import { cashlessRematchFix, duesRateFix } from "@/lib/data-fix/client-1207";
import { surveyWrittenStaffFix } from "@/lib/data-fix/survey-staff-1214";
import { surveyStoreFix } from "@/lib/data-fix/survey-store-1215";
import { mailSendersFix } from "@/lib/data-fix/mail-senders";
import { attendanceTrialFix } from "@/lib/data-fix/client-1210";
import { knowledgePromoteFix } from "@/lib/data-fix/knowledge-1211";
import { promoPlanWorkbookFix } from "@/lib/data-fix/promo-plan";
import { promoVendorFilesFix } from "@/lib/data-fix/promo-vendor-1212";
import { stocktakeImportFix } from "@/lib/data-fix/stocktake";
import { sharedTableImportFix } from "@/lib/data-fix/shared-tables-1211";
import { officeImportFix } from "@/lib/data-fix/office-1212";
import { compassStopsFix, ctiHistoryFix, slipMediaFix } from "@/lib/data-fix/compass-1211";
import { timingSafeEqual } from "node:crypto";
import { addAudit, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import { importCompassAr } from "@/lib/ar-opening-import";
import { planCsvRows } from "@/lib/ar-opening-plan";
import { toCsv } from "@/lib/csv";
import { MANUAL_SLIP_PREFIX, manualSlipError, manualSlipsOf, type ManualSlip } from "@/lib/manual-slips";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { titleFromItems } from "@/lib/doc-title";
import { followTitle, quoteHasInquiryTitle } from "@/lib/doc-title-sync";
import { categoryName } from "@/lib/mgmt/categories";
import { applyLineFixes, planLineFixes } from "@/lib/quote-line-normalize";
import { isDateKey } from "@/lib/calendar";
import { addDays, toDateKey } from "@/lib/format";
import { awaitsDeposit } from "@/lib/payment-status";
import { bookStartOf } from "@/lib/cashbook";
import { unrecordedByMethod } from "@/lib/receipts";
import { depositCash, voidPayment } from "@/lib/payments";
import { applyVoucherFix, applyVoucherRepair, planVoucherFix, planVoucherRepair, type VoucherFixInput, type VoucherRepairInput } from "@/lib/voucher-fix";
import { isOnsiteQuoteText, isSiteSurveyText, placeholderKind } from "@/lib/schedule-sheet/parse";
import { SHEET_REF_PREFIX, eventFingerprint, sheetSettings, writeSheetSettings } from "@/lib/schedule-sheet/plan";
import { applyAreaImport, planAreaImport, storeIdOfName } from "@/lib/mgmt/areas";
import { prevDay } from "@/lib/mgmt/rules";
import { POSTAL_FETCHED_AT, POSTAL_SOURCE, postalFromAddress } from "@/lib/postal/lookup";
import { areaStoreOf } from "@/lib/store-area";
import type { Database, ScheduleKind, SupplierBillRow } from "@/lib/db/types";
import { readTakeoverXlsx } from "@/lib/payables/takeover-batch";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { applyBillRows, billRowLabel, planBillRows } from "@/lib/bills/bill-rows";
import { SYSTEM_ACTOR, billAutoSettings, checkBillAuto, registerReadyBills } from "@/lib/bills/auto";
import { billDocs, billMeta, billState } from "@/lib/bills/inbox";
import { DAY_LOAD_ID, dayLoadChanges, readDayLoadSettings, writeDayLoadSettings, type DayLoadSettings } from "@/lib/day-sheet";
import { DOCUMENT_SETTINGS_ID, documentSettings, validRegistrationNumber } from "@/lib/doc-settings";
import { ADOPTED_KIND, adoptionAudit, isAdoptedVisit, sameDayVisit } from "@/lib/visit-adopt";
import { parseHandoverRef } from "@/lib/handover";
import { addAvatarPhoto } from "@/lib/avatar-photos";
import { putObject, readObject } from "@/lib/storage";
import { createHash } from "node:crypto";
import { nextTatamiDefaults, saveTatamiDefaults, tatamiDefaultsChanges, tatamiDefaultsPatchFromJson, tatamiDefaultsPreview } from "@/lib/mgmt/tatami-defaults";
import { migratedFromOf } from "@/lib/mgmt/tatami-auto";
import { isPlaceText } from "@/lib/maps/address";
import { applyAttendanceWorkbook, matchAttendanceUser, parseAttendanceWorkbook, planWorkbookSetup, workbookImportSummary } from "@/lib/hr/attendance";
import { attendanceTablesMissing } from "@/lib/hr/tables";
import { ATTENDANCE_SETTINGS_ID, attendanceEmployees, attendanceSettings, staffCategory } from "@/lib/hr/timecard";
import { monthIncentives } from "@/lib/hr/incentive-month";
import { kpiSettings } from "@/lib/kpi-settings";
import { normalizeSlip, parseSalesCsv, type SalesSlip } from "@/lib/sales-ledger";
import { applySlipRelink, planSlipRelink, relinkCsv } from "@/lib/sales-relink";
import { needsKatakana, toKatakana } from "@/lib/kana";
import { addressFixCsv, applyAddressFixTo, planAddressFix } from "@/lib/address-fix";
import { resetAddressKnowledge } from "@/lib/address-save";
import { propagateCustomerAddress, setRef } from "@/lib/maps/store";
import { SCHEDULE_DEFAULT_ID, scheduleDefaultChanges, scheduleDefaultSettings, validScheduleStore, writeScheduleDefault, type ScheduleDefaultSettings } from "@/lib/schedule-default";
import { CUSTOMER_CREATOR_LABEL, OPS_SETTINGS_ID, opsSettings, type OpsSettings } from "@/lib/ops-settings";
import { applyCorporateMerge, corporateMergeCsv, planCorporateMerge, type CorporateMergeSpec } from "@/lib/corporate-merge";
import { applyCutover, cutoverCsv, planCutover, type CutoverInput } from "@/lib/sales-cutover";
import { applySlipTax, planSlipTax, slipTaxCsv } from "@/lib/slip-tax";
import { applyFaxMobile, planFaxMobile, type FaxMobileHint } from "@/lib/fax-mobile";
import { applyCustomerFax, planCustomerFax } from "@/lib/customer-fax";
import { applyCashLink, planCashLink, type CashLinkInput } from "@/lib/cash-link";
import { applyLedgerCorrections, planLedgerCorrections, type LedgerCorrectionSpec } from "@/lib/ledger-corrections";
import { planWithdraw, withdrawCarryPurchase } from "@/lib/payables/carry-only";
import { carrySettledText } from "@/lib/payables/carryover";
import { applyPurchaseFields, planPurchaseFields, type PurchaseFieldFix } from "@/lib/data-fix/purchase-fields";
import { applyPersonMigrate, personMigrateCsv, type PersonMigrateSpec } from "@/lib/person-migrate";
import { applySupplierMaster, planSupplierMaster, type SupplierMasterSpec } from "@/lib/payables/supplier-master";
import { planFormalNames } from "@/lib/supplier-formal";
import { applyNewSuppliers, applySupplierContacts, CONTACT_FIELD_LABEL, planSupplierContacts, type SupplierContactsSpec } from "@/lib/payables/supplier-contacts";
import { payablesDataFix } from "@/lib/payables/ap-data-fix";
import { applyCashlessSetup, planCashlessSetup, type CashlessSetupSpec } from "@/lib/cashless/setup";
import { intakePayPayMail, planPayPayMail, type PayPayMailInput } from "@/lib/cashless/mail";
import { authservList, senderAuth } from "@/lib/inbound/mail-auth";
import { cashlessMatch } from "@/lib/cashless/match";
import { findTxn, markTxnLegacy, txnLabel } from "@/lib/cashless/ops";
import { cashlessSettings, txnStore } from "@/lib/cashless/model";
import { applyBankSetup, BankSetupError, planBankSetup, type BankSetupSpec } from "@/lib/bank/setup";
import { lineCandidates, matchContext } from "@/lib/bank/match";
import { applyBankAction } from "@/lib/bank/apply";
import { bankLines } from "@/lib/bank/lines";
import { MATERIAL_ITEMS_ID, materialItems, parseMaterialItems } from "@/lib/accountant/material-sheet";
import { compassCheck, compassCheckSheets, normalizeCompassData } from "@/lib/compass-check";
import { applyInquiryRehome, planInquiryRehome, type InquiryRehomeSpec } from "@/lib/inquiry-rehome";
import { readCompassData, saveCompassData } from "@/lib/compass-store";
import { writeXlsx } from "@/lib/xlsx-write";
import { SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { addAdvanceHold, cancelAdvanceHold, planAdvanceHold, type AdvanceHoldInput } from "@/lib/advance-holds-apply";
import { saveOrderAttribution } from "@/lib/mgmt/attribution-save";
import { attributionId, calcInternalOrder, wantsInternalOrder } from "@/lib/mgmt/attribution";
import { rescanBillMails } from "@/lib/bills/rescan";
import { rereadBills } from "@/lib/bills/reread";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 運用のデータの手直し (サーバーの中から 1 回だけ実行する。ログインなし・CRON_SECRET で確かめる)
 *   task = quote-line-units: 見積の明細の単位・品目を品名・仕様からそろえる (src/lib/quote-line-normalize.ts。
 *     お客様のご要望 2026-11-23「■1」の「今日登録したものも反映」)。from・to = 見積の作成日 (日本時間の日付。to を含む)
 *   既定は確認だけ (直す内容を返す)。apply=1 で書き込み、見積ごとに変更履歴を残す
 * 例: curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3300/api/cron/data-fix?task=quote-line-units&from=2026-11-23&to=2026-11-23&apply=1"
 *   task = store-name: 店舗の名前・略称を変える (id・name・short。お客様のご要望 2026-11-23「本社」→「本部」。画面では 設定 → 店舗)。
 *     既定は確認だけ、apply=1 で書き込み、変更履歴を残す
 *   task = schedule-kinds (旧 schedule-onsite): 予定表 (スプレッドシート) から取り込んだ「現見」「現調」の予定を、見積りから
 *     現場見積 (現見)・現地調査 (現調) にする (お客様のご要望 2026-11-24「■2」「業務フロー ③」。種類を足す前に取り込んだ予定)。
 *     あわせて、「襖 3」だけの引き取りで備考に見積・現調とある予定 (1 件の仕事量の目安の行。お客様のご説明 2026-11-25) を見積・現調にする。
 *     from = この日以降の予定 (既定は今日)。既定は確認だけ、apply=1 で書き込み、予定ごとに変更履歴
 *   task = sales-areas: 営業エリア (住所 → 担当店舗。お客様のご要望 2026-11-24「③」。src/lib/store-area.ts) を登録する。
 *     本文 (JSON) = { rows: [{ store, town }] (予定表の「地域一覧」), manual: [{ store, town, note? }] (地域一覧にない地域), validFrom?, sourceName? }。
 *     エリアは社外秘のためコードに書かず、ここで受け取る (画面では 管理会計 → 設定 → 営業エリア)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = postal-codes: 郵便番号が空の顧客に、住所から郵便番号を入れる (お客様のご要望 2026-11-24「①」。src/lib/postal/lookup.ts)。
 *     住所で決まらない (町名だけ・候補が 2 つ以上) 顧客は空のまま。入力済みの郵便番号は変えない。既定は確認だけ、apply=1 で書き込み、
 *     変更履歴はまとめて 1 件 (顧客ごとには残さない。試験期間の引き継ぎでは自動で入れた郵便番号を「変わった」に数えない = carryover.ts の DERIVED_FIELDS)。
 *     本番のデータベースに切り替えたあと (12/1) に本番でもう一度実行する
 *   task = day-load: 1 日の対応可能枚数の設定 (src/lib/day-sheet.ts。画面は 予定表 → 仕事量と提案の設定 →「1 日の対応可能枚数」) の
 *     店舗ごとの対象から外す社員 (お客様のご指示 2026-11-25「合志店は現段階では 2 名を対象人数から除外」)。社員の名前はコードに書かず、
 *     本文 (JSON) = { stores: { <店舗 ID>: { excludeUserIds: [社員の ID], people?: 人数 } }, perPerson?: 枚数 } で受け取る
 *     (書いた店舗だけ置き換え、ほかの店舗・項目は今の値)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = doc-bank: 請求書に印字する振込先・適格請求書発行事業者の登録番号 (設定 → 帳票。お客様のご指示 2026-11-25「⑨」・登録番号の「③」)。
 *     値はコードに書かず、本文 (JSON) = { accounts?: [{ bank, branch, type, number, holder, holderKana }], registrationNumber?: "T + 13 桁" } で受け取り、
 *     書いた項目だけ置き換える (帳票のほかの項目は今の値)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = visit-merge: 見積の訪問がその場で現見になったのに、受注の登録で同じ日に作業の予定がもう 1 件できた案件 (お客様のご連絡 2026-11-25。
 *     この日より前の版の受注の登録) を 1 件にまとめる: 訪問の予定を受注の「現見」の予定に切り替え (時間・担当者・メモは訪問のまま)、受注の作業の予定を消す
 *     (src/lib/visit-adopt.ts と同じ判定)。from = この日以降に登録した受注 (既定 2026-11-23)。既定は確認だけ、apply=1 で書き込み、予定ごとに変更履歴
 *   task = site-marks: 施工場所・予定の場所が印・記号だけ (手書き見積書の住所の欄の丸印「㋜」を AI が住所として読んだ。お客様のご連絡 2026-11-27
 *     「予定表の地域名が（ス）」) の見積・受注・問い合わせの施工場所を空にし、予定の場所を案件の住所 (受注・見積の施工場所 → お客様の住所) にする
 *     (maps/address.ts の isPlaceText。漢字 1 文字の地区「栄」などは変えない)。既定は確認だけ、apply=1 で書き込み、記録ごとに変更履歴
 *   task = attendance-workbook: 労務士へ送っている勤務表「令和○年度.xlsx」(お客様からお預かりした表) を勤怠に取り込む (画面の 勤怠 → 労務士へ送る勤務表 →
 *     以前の表の取込 と同じ処理 = src/lib/hr/attendance.ts の applyAttendanceWorkbook。締めの過ぎた月は確定、一番新しい表から社員番号・パートの時給・
 *     宛名・会社名の行・アカウントのない社員を設定に入れる)。社員の名前・番号はコードに書かず、本文 (JSON) = { file: .xlsx の base64, name: ファイル名 } で受け取る。
 *     確認のときは、表の備考のインセンティブとシステムの計算 (口コミ・点検など) の違いも返す。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = slip-customers: 売上台帳から移行した受注を、ひも付いた販売管理ソフト (コンパス) の伝票の得意先のお客様に付け替える (お客様のご連絡 2026-11-28
 *     「コンパスには売上履歴があるが新システムにはない」。同じ名字・地区の何人かの受注を持つ台帳のお客様 = src/lib/sales-relink.ts)。本文 = 売上明細の CSV
 *     (Shift_JIS か UTF-8。Content-Type: text/csv) か JSON { file: CSV の base64 }。お客様の項目は変えない・売上台帳との二重計上のまとめ (sales-reconcile) はしない。
 *     既定は確認だけ (件数・金額・例)、csv=1 で一覧の CSV、apply=1 で書き込み (受注ごと・削除した台帳のお客様ごとに変更履歴)
 *   task = address-formal: 登録済みのお客様の住所を正式な書き方 (熊本県内 = 市・郡から / 県外 = 県名から) にそろえる (お客様のご要望 2026-12-01「■3」。
 *     src/lib/address-fix.ts。1 つに決まる住所だけ。決まらない住所・会社名などの文字は変えない)。町名だけの住所に以前の自動設定で入った遠くの市町村の
 *     郵便番号も直す。既定は確認だけ (件数と例)、csv=1 で全件の一覧、apply=1 で書き込み (お客様ごとに変更履歴・番地までの住所は施工場所と今後の予定にも反映)
 *   task = schedule-default: 予定表の初期表示の店舗 (お客様のご要望 2026-12-01「■2」: 本部・管理者は合志店、社員ごとの指定。src/lib/schedule-default.ts。
 *     画面では 予定表 → 仕事量と提案の設定 →「初期表示の店舗」)。社員の名前はコードに書かず、本文 (JSON) = { hq?: 店舗 ID | "all" | "", users?: { 社員 ID: 店舗 ID | "all" | "" (= 決まりどおり) } }
 *     で受け取る (書いた社員だけ置き換え、ほかの社員の指定は今の値)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = customer-creators: 顧客の新規登録ができる人 (設定 → 運用。お客様のご要望 2026-12-01「■4」: 顧客の登録は承認不要 = 全員)。mode = all / office_and_managers / office。
 *     既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = held-cash: 以前の方法で「現場で受け取った (店舗での確認待ち)」と記録したまま、まだ現金出納帳に記帳していない現金の入金を、入金予定に戻す
 *     (お客様のご要望 2026-12-02「■2」: 現金出納帳への記帳をもって入金確定・売掛金の消込)。入金の記録を取り消し (変更履歴に内容と理由。現金出納帳の行はないので
 *     打ち消しの行は作らない)、請求書・案件の状態を戻す。領収書はそのまま = 現金出納帳の「現金の入金予定」に出る。既定は確認だけ、apply=1 で書き込み。
 *     done=<YYYY-MM-DD>&payment=<入金の ID> = 以前の現金出納帳 (スプレッドシート) で処理済みの現金 (お客様のご連絡 2026-12-10「■14」) は、入金予定に戻さず
 *     その日付で店舗での確認を済ませる (depositCash。日付は店舗の繰越の日より前だけ = 帳簿の外の行・現金出納帳の残高は変わらない。二重に数えない)
 *   task = corporate-merge: 法人の顧客の重複の統合と登録項目の修正 (お客様のご要望 2026-12-03「■1」。src/lib/corporate-merge.ts)。会社・お客様の名前はコードに書かず、
 *     本文 (JSON) = { slips: [{ no, code, site }], merges: [{ from, to, reason, site?, pairs? }], pairs: [{ ledger, slips, reason, total? }], fields, brands, skip,
 *     duplicates: [{ remove, keep, reason }] (お客様が確かめた二重登録の取り消し), stores: [{ number, store, reason }] (売上の店舗の訂正) } (顧客コード・受注番号・伝票№) で受け取る。
 *     既定は確認だけ (件数・実行できない理由)、csv=1 で全件の一覧、apply=1 で書き込み (1 回の mutate。受注・顧客ごとに変更履歴)。何度実行しても同じ
 *   task = sales-cutover: コンパスの最終の売上明細 (2026-11-30 まで) の取込 (お客様のご連絡 2026-12-03。src/lib/sales-cutover.ts)。新システムに登録済みの売上は
 *     伝票の番号だけを残し、コンパスだけの売上を登録し、以前の CSV で項目がずれていた伝票の金額・施工場所・建物名・電話を直す。本文 (JSON) = { slips, previous (以前の CSV の
 *     同じ伝票), stores?: { 伝票№: 店舗 }, customers?: { 得意先コード: お客様の ID } } (scripts/ops/sales-cutover.mjs が 2 つの CSV から作る)。
 *     既定は確認だけ (件数)、csv=1 で全件の一覧、apply=1 で書き込み (1 回の mutate。記録ごとに変更履歴)。何度実行しても同じ
 *   task = slip-tax: 移行した過去の売上の消費税の直し (お客様のご連絡 2026-12-03「■9」。税込の金額にさらに消費税を加えていた売上。src/lib/slip-tax.ts)。
 *     本文 (JSON) = { slips } (最終の CSV の伝票。scripts/ops/slip-tax.mjs が分けて送る)。既定は確認だけ (件数と差額・年ごと)、csv=1 で一覧、apply=1 で書き込み
 *     (limit = 1 回に書く件数。続きはもう一度。受注ごとに変更履歴)。何度実行しても同じ
 *   task = customer-fax: 顧客の FAX 番号の欄 (お客様のご要望 2026-12-13「■5」) に、ほかの電話番号に「FAX」として登録していた番号を移す (src/lib/customer-fax.ts)。
 *     &compass=1 のときだけ、販売管理ソフト (コンパス) の備考の「FAX:」の番号も入れる (携帯は除く)。確認 → apply=1、何度でも同じ (FAX の欄が埋まったお客様は飛ばす)
 *   task = fax-mobile: コンパスの FAX 番号の欄に入っていた携帯電話番号を携帯電話として登録し直す (「■3」。src/lib/fax-mobile.ts)。誰の携帯か (続柄・名前) はコードに書かず、
 *     本文 (JSON) = { hints?: { 顧客コード: { relation?, name?, note? } } } で受け取る。既定は確認だけ、apply=1 で書き込み、お客様ごとに変更履歴
 *   task = cash-link: 手で記帳した現金の入金の行を、入金の記録につなぐ (「■1」。src/lib/cash-link.ts)。invoice = 請求書の番号・cash = 現金出納帳の行の番号。
 *     番号・日付・金額・残高は変えない。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = ledger-corrections: お客様に確かめた売上日・入金の訂正 (お客様のご回答 2026-12-04。src/lib/ledger-corrections.ts)。本文 (JSON) = { salesDates, payments }。
 *     売上日は画面の「売上日を保存」と同じ処理、入金は請求書の「入金を登録」と同じ処理 (現金は現金出納帳を始める前の入金だけ)。既定は確認だけ、apply=1 で書き込み。何度実行しても同じ
 *   task = purchase-fields: 仕入請求書の請求日・店舗・支払期限の訂正 (受領・照会中だけ。src/lib/data-fix/purchase-fields.ts)。本文 (JSON) = { purchases: [{ purchase, invoiceDate?, storeId?, dueDate?, reason }] }。確認 → apply=1。
 *   task = carry-withdraw: 繰越だけの請求書を登録した仕入請求書の取り下げ (支払却下。二重払いを防ぐ。src/lib/payables/carry-only.ts)。本文 (JSON) = { purchases: [{ purchase (ID か番号), note? }] }。確認 → apply=1。
 *   task = survey-written-staff: 写真から登録したはがきの ③ の相手を、はがきの「工事担当」の記入にそろえる (src/lib/data-fix/survey-staff-1214.ts)。本文なし
 *   task = survey-store: 本部で登録したアンケートはがきの店舗を 案件 → はがき No. の決まり の店舗に (src/lib/data-fix/survey-store-1215.ts)。本文なし
 *   task = customer-persons: 過去の顧客情報・案件履歴の担当者名・携帯電話番号・メールアドレスを、法人の顧客の「先方の担当者」に移す
 *     (お客様のご要望 2026-12-03。src/lib/person-migrate.ts)。本文 (JSON) = { persons: [{ code, name, phone, email, title, cases, evidence }], representatives, skipNotes }
 *     (名前はコードに書かない)。既定は確認だけ、csv=1 で一覧、apply=1 で書き込み (顧客・案件ごとに変更履歴)。何度実行しても同じ
 *   task = supplier-master: 仕入先のマスター登録 (お客様のご回答 2026-12-04「仕入先64社のマスター登録」。src/lib/payables/supplier-master.ts)。
 *     本文 (JSON) = { file (従来の買掛一覧・支払予定表・買掛支払管理を読んだ内容 = takeover.ts の TakeoverFile), aliases: { 支払予定表の名前: 取引先コード },
 *     exclude: [登録しない名前], book: { 取引先コード: payable | accrued }, extra: [表にない支払先] }。仕入先の名前・条件はコードに書かない。
 *     以前の買掛残高 (請求書) は入れない。既定は確認だけ、apply=1 で書き込み (仕入先ごとに変更履歴)。何度実行しても同じ
 *   task = supplier-formal-names: 仕入先の正式名称 (発注書の宛名。お客様のご要望 2026-12-17「■2」。src/lib/supplier-formal.ts)。
 *     空の仕入先だけ、届いた請求書の発行元 (呼び名と同じ会社らしいもの) を入れる。本文 (JSON・任意) = { names: { 仕入先の ID か呼び名: 正式名称 } } (指定した仕入先はその名前)。
 *     既定は確認だけ、apply=1 で書く (変更履歴)
 *   task = bill-rows: 仕入先ごとの請求書の振り分けの行 (店舗 × 科目) を買掛一覧・買掛支払管理 (Excel。本文 { files: [{ name, file }] } で何個でも合わせる) から登録 (お客様のご要望 2026-12-17「■2」。src/lib/bills/bill-rows.ts)。
 *     本文 (JSON) = { name, file (.xlsx の base64) }。見つかった仕入先の行を置き換える (画面 /payables/bill-rules の「買掛一覧から登録」と同じ)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = bill-auto: 請求書の受信箱の未処理の請求書を、自動登録の条件で確かめる (src/lib/bills/auto.ts)。既定は確認だけ (請求書ごとの 登録できる / 要確認の理由)、
 *     apply=1 で条件を満たす請求書を登録して支払依頼 (画面の「まとめて登録」と同じ。登録した人はシステム)
 *   task = supplier-contacts: 仕入先の FAX・電話・登録番号・住所・先方の担当者を、お預かりした請求書から仕入先マスタに入れる (お客様のご依頼 2026-12-08。
 *     src/lib/payables/supplier-contacts.ts)。本文 (JSON) = { suppliers: [{ supplier (取引先コードか名前), fax?, phone?, registrationNumber?, postalCode?, address?,
 *     contactName?, email?, source (読み取った資料), note? }], ownNumbers? (自社の番号) }。番号・名前はコードに書かない。空の項目だけ入れ、違う値は変えずに知らせる。
 *     自社の番号・ほかの仕入先と同じ FAX と登録番号・検査用数字の合わない登録番号は断る。既定は確認だけ、apply=1 で書き込み (仕入先ごとに変更履歴)。何度実行しても同じ。
 *     2026-12-09 から: 項目の replace: [項目] (お客様に確かめていただいた値で置き換え)・noteDrop: [文] (古いメモの行を外す)・category (いつもの科目)・
 *     create: [{ name, kana?, kind?, category, payMethod, bookAs?, cycle?, feeBearer?, fee?, bankFeeBearer?, nonInvoice?, bank?, bankInfo?, 連絡先の項目, source, note? }]
 *     (仕入先マスタにない発行元を登録。同じ名前の仕入先があれば作らない)
 *   task = payables-takeover / purchase-import / transfer-statement: 仕入先と以前の買掛残高の引き継ぎ (残高の手直し overrides)・月の仕入の一括登録 (外す行 exclude)・
 *     銀行の総合振込の明細 (src/lib/payables/ap-data-fix.ts に本文の形)。画面 /payables/takeover と同じ処理。既定は確認だけ、apply=1 で書き込み
 *   task = material-items: 材料移動の品目と単価 (お客様のご回答 2026-12-04「材料移動の11月分の品目・単価は登録していただいて結構」)。
 *     本文 (JSON) = { text } (1 行 1 品目: 欄・品目・単価・備考のタブ区切り = 画面の「品目と単価の一覧」と同じ)。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = advance-hold: 案件の前受金 (請求書の発行前に受け取った振込。お客様のご依頼 2026-12-06。src/lib/advance-holds.ts)。
 *     本文 (JSON) = { holds: [{ record (問い合わせ・見積・受注の番号か ID), date, amount, bankLine? (銀行の明細の行の ID), payer?, memo? }], cancel?: [{ id, reason }] }。
 *     案件の受注の請求書を発行したときに、受け取った日の入金として記録する。既定は確認だけ、apply=1 で書き込み、変更履歴。何度実行しても同じ
 *   task = internal-order: 受注の売上の帰属と内部受注 (管理会計 → 売上配分 の「売上の帰属」と同じ処理。src/lib/mgmt/attribution-save.ts)。
 *     本文 (JSON) = { orders: [{ order (番号か ID), received (受注店舗), work (施工店舗), workKind? (normal | reform), reason }] }。税区分・メモは今のまま。
 *     既定は確認だけ (計上する額)、apply=1 で書き込み、変更履歴。何度実行しても同じ
 *   task = manday-allowance: KPI → インセンティブ の「月次の手当」(月間人日) の入力 (お客様のご回答 2026-12-10「■1」。src/lib/data-fix/kpi-1210.ts)。
 *     本文 (JSON) = { entries: [{ unit (店舗の ID か office), month (YYYY-MM), cleared?, people?, overtime?, payMonth? (支給する勤務表の月), value?, note?, reason }] }。
 *     送った項目だけ変える (null = 空に戻す)。既定は確認だけ (変えたあとの手当の表と、支給する勤務表の社員ごとの月次の手当)、apply=1 で書き込み、変更履歴
 *   task = posting-targets: ポスティングの目標 (KPI → ポスティング の「目標」と同じ。お客様のご回答 2026-12-10「■4」。src/lib/posting-kpi.ts)。
 *     本文 (JSON) = { from (YYYY-MM-DD。その週の月曜から), stores: { 店舗の ID: 枚数 | null }, users: { 社員の ID: 枚数 | null }, reason }。既定は確認だけ、apply=1 で書き込み、変更履歴
 *   task = incentive-people: インセンティブの支給の対象外 (設定 → KPI・インセンティブ の「集計・順位・支給から外す社員」と「点数は表示し、支給額を 0 円にする社員」。
 *   task = pay-this-month: 支払日が来月以降の請求書を今月末の支払に入れる (本文 { keys, month, on?, reason }。src/lib/data-fix/leave-1224.ts)
 *   task = leave-auto-off: 有給の自動の付与の対象から社員を外す・戻す (本文 { users, off?, reason }。src/lib/data-fix/leave-1224.ts)
 *   task = hire-dates: キャスタイムの CSV の入社日を社員の雇い入れ日 (有給の設定) に入れる (本文 { name, file (base64), reason, replace? }。空の雇い入れ日だけ。src/lib/data-fix/kpi-1219.ts)
 *   task = castime-record: キャスタイムの勤務記録表 (PDF) から 労務士へ送る勤務表 (下書き) と締めの日の有給・振休の残日数を登録する
 *     (本文 { name, file (base64), reason, parts?, replace?, edits? }。画面の取込と同じ処理。src/lib/data-fix/castime-1221.ts)
 *   task = review-pay: 口コミの集計を始める日と、勤務表の月の口コミの点の手入力 (本文 { countFrom?, yearMonth, reviews?, reason }。src/lib/data-fix/review-pay-1221.ts)
 *   task = ap-ops: 仕入請求書の勘定科目・消費税の訂正・受信箱の請求書の仕入先と破棄・Web の請求書のお知らせの対応不要 (本文 { ops }。src/lib/data-fix/ap-1222.ts)
 *   task = quote-inquiry-relink: 見積・受注・予定の問い合わせの付け替え (本文 { quote, fromInquiry, toInquiry, reason, linkSchedule? }。src/lib/data-fix/quote-inquiry-relink.ts)
 *     お客様のご要望 2026-12-17 夜「■1」。src/lib/data-fix/kpi-1217.ts)。本文 (JSON) = { excluded?: [社員の ID], zeroPay?: [社員の ID], reason }。
 *     既定は確認だけ (今年度の対象者と支給の状態)、apply=1 で書き込み、変更履歴。何度実行しても同じ
 *   task = tatami-defaults: 畳の材料原価の自動計算の設定 (管理会計 → 材料・単価の「畳の材料原価の自動計算」と同じ確かめ・保存。src/lib/mgmt/tatami-defaults.ts)。
 *     本文 (JSON) = { heriId?, dokoId? (材料の ID か名前), aliases? ([{ from, to }] か文), fixed? ([{ word, unitCost }] か文), migratedFrom? ("YYYY-MM") }。
 *     送らなかった項目は今のまま。原価の金額はコードに書かない。既定は確認だけ (変わる項目・month (既定 = 自動計算を始める月) の店舗ごとの畳原価の今 → あと・
 *     材料の決まらない明細の数)、apply=1 で保存と変更履歴。同じ内容なら何もしない
 *   task = compass-check: コンパスと新システムの売上の照合 (/data/compass-check) に使うコンパスの売上 (伝票ごとの税込の金額・月の集計表) を保存する
 *     (お客様のご要望 2026-12-04「年度別・月別・店舗別の売上を照合し、差異がある場合は、その理由が分かる状態に」。src/lib/compass-check.ts)。
 *     本文 (JSON) = { slips: [{ no, date, gross, taxGuess?, name? }], monthly: [{ month, net, gross }], source }。既定は確認だけ (年度ごとの差と理由)、
 *     apply=1 で保存、xlsx=1 で保存済みのデータの Excel
 *   task = avatars: 社員の顔写真を登録する (お客様のご要望 2026-11-26「顔写真は弊社ホームページのスタッフ紹介から」)。写真と社員はコードに書かず、
 *     本文 (JSON) = { photos: [{ userId, name (確かめ用。社員の名前と同じ), image (JPEG・PNG・WebP の base64。512 KB まで), note? }] } で受け取る。
 *     今の写真と同じ中身なら何もしない。前の写真は以前の写真に残し、ファイルは消さない (src/lib/avatar-photos.ts)。既定は確認だけ、apply=1 で書き込み、社員ごとに変更履歴
 *   task = compass-stops / slip-media / cti-history: 販売管理ソフト (コンパス) の取引停止・案件ごとの売上媒体名・CTI の着信履歴を移す
 *     (お客様のご要望 2026-12-11「■17」。本文の形は src/lib/data-fix/compass-1211.ts)。既定は確認だけ、apply=1 で書き込み。何度実行しても同じ
 *   task = attendance-trial: 勤怠の確認の期間の最後の日 (?until=YYYY-MM-DD。お客様のご連絡 2026-12-10「■7」。src/lib/data-fix/client-1210.ts・src/lib/hr/trial-reset.ts)。
 *     翌日 0:00 に確認の期間の打刻・申請を消す (移行した有給・振休の残日数と設定は残す)。既定は確認だけ、apply=1 で決める
 *   task = knowledge-promote: データ台帳の資料庫の資料を選んで社内資料に登録する (2026-12-11 社内総合マニュアル・覚書・議事録。src/lib/data-fix/knowledge-1211.ts)。
 *     本文 (JSON) = { docs: [{ doc, sections?, exclude?, category?, visibility?, widen?, minutes? }], owner?, remove?, replace? }。
 *     既定は確認だけ (資料ごとの節・社内資料の件数)、apply=1 で書く。画面で直した社内資料は上書きしない。何度実行しても同じ
 *   task = promo-plan-workbook: スプレッドシート「年間チラシ計画」の取込 (販促と媒体の分析 → エリア設定 の取込と同じ。src/lib/data-fix/promo-plan.ts)。
 *     本文 (JSON) = { files: [{ name, base64 }] } (.xlsx か タブごとの CSV「年間チラシ計画 - 町別反応率.csv」) か { file: base64, name }。
 *     既定は確認だけ (件数・町名に分けきれなかったエリア)、apply=1 で書き込み。何度実行しても同じ (画面で直した内容は残す)
 *   task = promo-vendor-files: これまでの業者の部数表のファイル (ハイコム・西日本新聞総合オリコミ・すぱいす) を年間チラシ計画に入れる = 業者と区域表の登録 +
 *     計画の行の発注エリアごとの部数 (発注済み・配布済み。src/lib/data-fix/promo-vendor-1212.ts)。本文 (JSON) = { owner, files: [{ name (フォルダーを含めて), base64 }], assign? }。
 *     promo-plan-workbook のあとに。既定は確認だけ (突き合わせの結果)、apply=1 で書く。何度送っても同じ (画面で入れた部数は変えない)。
 *     ファイルが多いときは &stage=<名前> で分けて預け (本文 { files })、&stage=<名前>&run=1 (本文 { owner, assign? }) で預けたすべてのファイルを使う
 *   task = stocktake-import: 以前の棚卸表 (紙の棚卸表と同じ形の .xlsx。試作の「棚卸入力」も) を棚卸の品目と確定した棚卸として取り込む (src/lib/data-fix/stocktake.ts・src/lib/inventory/import.ts。
 *     画面の 棚卸 →「以前の棚卸表の取込」と同じ)。本文 (JSON) = { file: ".xlsx の base64", fileName?, date?: "YYYY-MM-DD" }。既定は確認だけ、apply=1 で書く。何度送っても同じ
 *   task = shared-table-import: スプレッドシートの表を「共有の表」に取り込む (画面の 共有の表 →「Excel・CSV から作る」と同じ。src/lib/data-fix/shared-tables-1211.ts)。
 *     本文 (JSON) = { owner: 社員の ID かログイン ID, files: [{ name, base64 }], tables: [{ name, description?, file, sheets: [{ sheet, settings? }] }] }。
 *     既定は確認だけ (表ごとの列・行数・読めなかった値)、apply=1 で書く。同じ名前の表に同じファイル・シートの取込があれば取り込まない
 *   task = office-import: 事務改善シート・慶弔リストを事務の画面 (/office) と同じ取込で登録する (src/lib/data-fix/office-1212.ts)。
 *     本文 (JSON) = { owner: 社員の ID かログイン ID, files: [{ kind: kaizen | keicho, name, base64 }] }。既定は確認だけ、apply=1 で書く。登録済みと同じ行は取り込まない
 */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const task = url.searchParams.get("task");
  if (task === "store-name") return storeName(url);
  if (task === "sales-areas") return salesAreas(url, req);
  if (task === "postal-codes") return postalCodes(url);
  if (task === "schedule-onsite" || task === "schedule-kinds") return scheduleOnsite(url);
  if (task === "day-load") return dayLoadFix(url, req);
  if (task === "doc-bank") return docBankFix(url, req);
  if (task === "visit-merge") return visitMerge(url);
  if (task === "avatars") return avatarsFix(url, req);
  if (task === "user-names") return userNamesFix(url, req);
  if (task === "attendance-workbook") return attendanceWorkbookFix(url, req);
  if (task === "attendance-settings") return attendanceSettingsFix(url, req);
  if (task === "site-marks") return siteMarksFix(url);
  if (task === "slip-customers") return slipCustomersFix(url, req);
  if (task === "kana-katakana") return kanaKatakana(url);
  if (task === "test-deliveries") return testDeliveries(url);
  if (task === "doc-titles") return docTitles(url);
  if (task === "address-formal") return addressFormal(url);
  if (task === "schedule-default") return scheduleDefaultFix(url, req);
  if (task === "customer-creators") return customerCreatorsFix(url);
  if (task === "held-cash") return heldCashFix(url);
  if (task === "voucher-case") return voucherCaseFix(url);
  if (task === "voucher-repair") return voucherRepairFix(url);
  if (task === "corporate-merge") return corporateMergeFix(url, req);
  if (task === "sales-cutover") return salesCutoverFix(url, req);
  if (task === "slip-tax") return slipTaxFix(url, req);
  if (task === "fax-mobile") return faxMobileFix(url, req);
  if (task === "customer-fax") return customerFaxFix(url);
  if (task === "cash-link") return cashLinkFix(url);
  if (task === "ledger-corrections") return ledgerCorrectionsFix(url, req);
  if (task === "purchase-fields") return purchaseFieldsFix(url, req);
  if (task === "carry-withdraw") return carryWithdrawFix(url, req);
  if (task === "survey-written-staff") return surveyWrittenStaffFix(url);
  if (task === "survey-store") return surveyStoreFix(url);
  if (task === "customer-persons") return customerPersonsFix(url, req);
  if (task === "supplier-master") return supplierMasterFix(url, req);
  if (task === "supplier-contacts") return supplierContactsFix(url, req);
  if (task === "supplier-formal-names") return supplierFormalNamesFix(url, req);
  if (task === "bill-rows") return billRowsFix(url, req);
  if (task === "bill-auto") return billAutoFix(url);
  if (task === "fax-lines") return faxLinesFix(url, req);
  if (task === "material-items") return materialItemsFix(url, req);
  if (task === "compass-check") return compassCheckFix(url, req);
  if (task === "inquiry-rehome") return inquiryRehomeFix(url, req);
  if (task === "cashless-setup") return cashlessSetupFix(url, req);
  if (task === "ar-opening") return arOpeningFix(url, req);
  if (task === "manual-slips") return manualSlipsFix(url, req);
  if (task === "bank-setup") return bankSetupFix(url, req);
  if (task === "tatami-defaults") return tatamiDefaultsFix(url, req);
  if (task === "advance-hold") return advanceHoldFix(url, req);
  if (task === "bank-match") return bankMatchFix(url, req);
  if (task === "cashless-legacy") return cashlessLegacyFix(url, req);
  if (task === "paypay-mail") return paypayMailFix(url, req);
  if (task === "internal-order") return internalOrderFix(url, req);
  if (task === "dues-rate") return duesRateFix(url, req);
  if (task === "manday-allowance") return mandayAllowanceFix(url, req);
  if (task === "posting-targets") return postingTargetsFix(url, req);
  if (task === "incentive-people") return incentivePeopleFix(url, req);
  if (task === "hire-dates") return hireDatesFix(url, req);
  if (task === "pay-this-month") return payThisMonthFix(url, req);
  if (task === "leave-auto-off") return leaveAutoOffFix(url, req);
  if (task === "castime-record") return castimeRecordFix(url, req);
  if (task === "review-pay") return reviewPayFix(url, req);
  if (task === "ap-ops") return apOpsFix(url, req);
  if (task === "quote-inquiry-relink") return quoteInquiryRelinkFix(url, req);
  if (task === "cashless-rematch") return cashlessRematchFix(url);
  if (task === "mail-senders") return mailSendersFix(url, req);
  if (task === "attendance-trial") return attendanceTrialFix(url);
  if (task === "knowledge-promote") return knowledgePromoteFix(url, req);
  if (task === "promo-plan-workbook") return promoPlanWorkbookFix(url, req);
  if (task === "promo-vendor-files") return promoVendorFilesFix(url, req);
  if (task === "stocktake-import") return stocktakeImportFix(url, req);
  if (task === "shared-table-import") return sharedTableImportFix(url, req);
  if (task === "office-import") return officeImportFix(url, req);
  if (task === "compass-stops") return compassStopsFix(url, req);
  if (task === "slip-media") return slipMediaFix(url, req);
  if (task === "cti-history") return ctiHistoryFix(url, req);
  if (task === "payee-master") return payeeMasterFix(url, req);
  if (task === "payables-setup") return payablesSetupFix(url, req);
  if (task === "payables-takeover" || task === "purchase-import" || task === "transfer-statement") return payablesDataFix(task, url, req);
  if (task === "bill-mail-rescan") return billMailRescanFix(url);
  if (task === "bill-reread") return billRereadFix(url);
  if (task !== "quote-line-units") return NextResponse.json({ error: "unknown task" }, { status: 400 });
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? from;
  if (!isDateKey(from) || !isDateKey(to) || to < from) return NextResponse.json({ error: "from / to (YYYY-MM-DD) が正しくありません" }, { status: 400 });
  // 日本時間の日付 → UTC の日時の範囲
  const range = { from: new Date(`${from}T00:00:00+09:00`).toISOString(), to: new Date(`${addDays(to, 1)}T00:00:00+09:00`).toISOString() };
  const apply = url.searchParams.get("apply") === "1";

  const db0 = await syncDb();
  const plan = planLineFixes(db0, range);
  if (!apply || !plan.length) return NextResponse.json({ ok: true, applied: false, range, fixes: plan });

  const applied = await mutate((db) => {
    const fixes = planLineFixes(db, range);
    const now = nowIso();
    const byQuote = applyLineFixes(db, fixes, now);
    for (const [quoteId, list] of byQuote) {
      const q = db.quotes.find((x) => x.id === quoteId)!;
      const text = list.map((f) => `${f.line}行目 ${f.name.slice(0, 20)} ${f.field === "unit" ? "単位" : "品目"} ${f.field === "unit" ? (f.before ?? "") : f.before ? categoryName(db, f.before) : "自動"} → ${f.field === "unit" ? f.after : categoryName(db, f.after)}`);
      addAudit(db, {
        userId: SYSTEM_USER,
        action: "update",
        entity: "quote",
        entityId: q.id,
        entityLabel: q.number,
        summary: `明細の単位・品目を品名からそろえました (${list.length} か所。金額は変わりません): ${text.join(" / ").slice(0, 300)}`,
        storeId: q.storeId,
        changes: [{ field: "items", before: list.map((f) => ({ line: f.line, field: f.field, value: f.before ?? "" })), after: list.map((f) => ({ line: f.line, field: f.field, value: f.after })) }],
      });
    }
    return fixes;
  });
  return NextResponse.json({ ok: true, applied: true, range, fixes: applied });
}

/** 店舗の名前・略称 (設定 → 店舗 と同じ変更。変更履歴つき) */
async function storeName(url: URL) {
  const id = url.searchParams.get("id") ?? "";
  const name = (url.searchParams.get("name") ?? "").trim().slice(0, 30);
  const short = (url.searchParams.get("short") ?? "").trim().slice(0, 10);
  const apply = url.searchParams.get("apply") === "1";
  const db0 = await syncDb();
  const s0 = db0.stores.find((s) => s.id === id);
  if (!s0) return NextResponse.json({ error: "店舗がありません" }, { status: 404 });
  if (!name || !short) return NextResponse.json({ error: "name と short を指定してください" }, { status: 400 });
  if (db0.stores.some((s) => s.id !== id && s.name === name)) return NextResponse.json({ error: "ほかの店舗と同じ名前です" }, { status: 400 });
  const plan = { id, before: { name: s0.name, shortName: s0.shortName }, after: { name, shortName: short } };
  if (!apply || (s0.name === name && s0.shortName === short)) return NextResponse.json({ ok: true, applied: false, plan });
  await mutate((db) => {
    const s = db.stores.find((x) => x.id === id)!;
    const changes = [
      ...(s.name !== name ? [{ field: "name", before: s.name, after: name }] : []),
      ...(s.shortName !== short ? [{ field: "shortName", before: s.shortName, after: short }] : []),
    ];
    s.name = name;
    s.shortName = short;
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "store", entityId: id, entityLabel: name, summary: `店舗の名前を変更 (${plan.before.name} → ${name}・略称 ${plan.before.shortName} → ${short})`, changes });
  });
  return NextResponse.json({ ok: true, applied: true, plan, at: nowIso() });
}

/** 営業エリアの登録 (地域一覧の取込 + 手で足す地域) */
async function salesAreas(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { rows?: { store: string; town: string }[]; manual?: { store: string; town: string; note?: string }[]; validFrom?: string; sourceName?: string } | null;
  if (!body || (!body.rows?.length && !body.manual?.length)) return NextResponse.json({ error: "rows か manual を JSON で送ってください" }, { status: 400 });
  const validFrom = body.validFrom && isDateKey(body.validFrom) ? body.validFrom : toDateKey(new Date());
  const sourceName = (body.sourceName ?? "地域一覧").slice(0, 80);
  const db0 = await syncDb();
  const plan = planAreaImport(db0, (body.rows ?? []).map((r, i) => ({ store: String(r.store ?? ""), town: String(r.town ?? ""), ref: `${i + 2}行目` })));
  const manual = (body.manual ?? []).map((m) => ({ storeId: storeIdOfName(db0, String(m.store ?? "")), town: String(m.town ?? "").replace(/[\s　]/g, "").slice(0, 40), note: m.note?.slice(0, 200) }));
  const badManual = manual.filter((m) => !m.storeId || !m.town);
  if (badManual.length) return NextResponse.json({ error: "manual に店舗・地域の分からない行があります", badManual }, { status: 400 });
  const summary = { validFrom, imported: plan.rows.length, byStore: plan.byStore, problems: plan.problems, manual: manual.map((m) => `${m.town} → ${m.storeId}`), before: db0.salesAreas.length };
  if (!apply) return NextResponse.json({ ok: true, applied: false, ...summary });
  let n = 0;
  await mutate((db) => {
    const now = nowIso();
    if (plan.rows.length) n = applyAreaImport(db, plan, validFrom, SYSTEM_USER, now, () => newId("sa"), sourceName);
    for (const m of manual) {
      // 同じ地域の行は前日で閉じてから足す (履歴が残る)
      for (const a of db.salesAreas) if (a.town === m.town && (!a.validTo || a.validTo >= validFrom)) a.validTo = a.validFrom >= validFrom ? prevDay(a.validFrom) : prevDay(validFrom);
      db.salesAreas.push({ id: newId("sa"), municipality: "", town: m.town, storeId: m.storeId!, validFrom, source: "manual", note: m.note, createdBy: SYSTEM_USER, createdAt: now });
    }
    addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "sales_area", entityId: "import", entityLabel: sourceName, summary: `営業エリアを登録: 地域一覧 ${n} 件・地域一覧にない地域 ${manual.length} 件 (${validFrom} から)` });
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, at: nowIso() });
}

/** 郵便番号の自動設定 (住所から。空の顧客だけ) */
async function postalCodes(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const plan = (db: Database) => {
    const fill: { id: string; postalCode: string }[] = [];
    const reasons = { filled: 0, ambiguous: 0, not_found: 0, no_address: 0, already: 0 };
    const samples: { ambiguous: string[]; not_found: string[] } = { ambiguous: [], not_found: [] };
    for (const c of db.customers) {
      if ((c.postalCode ?? "").replace(/\D/g, "")) {
        reasons.already++;
        continue;
      }
      // 候補が 2 つ以上 (同じ町名がほかの市にもある) のときは、お客様の担当店舗の営業エリアの町を選ぶ
      const r = postalFromAddress(c.address, { prefer: (h) => areaStoreOf(db, `${h.city}${h.town}`)?.storeId === c.storeId });
      if (r.ok) {
        fill.push({ id: c.id, postalCode: r.hit.postalCode });
        reasons.filled++;
      } else {
        reasons[r.reason]++;
        if (r.reason !== "no_address" && samples[r.reason].length < 20) samples[r.reason].push(`${c.code} ${(c.address ?? "").slice(0, 20)}`);
      }
    }
    return { fill, reasons, samples };
  };
  const db0 = await syncDb();
  const p0 = plan(db0);
  const summary = { source: `${POSTAL_SOURCE} (${POSTAL_FETCHED_AT})`, ...p0.reasons, samples: p0.samples };
  if (!apply || !p0.fill.length) return NextResponse.json({ ok: true, applied: false, ...summary });
  let n = 0;
  // 2,000 件ずつ書く (本番の Supabase に一度に大量の行を送らない)
  for (let i = 0; i < p0.fill.length; i += 2000) {
    const part = p0.fill.slice(i, i + 2000);
    await mutate((db) => {
      const byId = new Map(db.customers.map((c) => [c.id, c]));
      for (const f of part) {
        const c = byId.get(f.id);
        if (!c || (c.postalCode ?? "").replace(/\D/g, "")) continue;
        c.postalCode = f.postalCode;
        n++;
      }
    });
  }
  await mutate((db) => {
    addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "customer", entityId: "postal-codes", entityLabel: "郵便番号の自動設定", summary: `住所から郵便番号を入れました: ${n} 件 (郵便番号が空の顧客だけ。住所で決まらない ${p0.reasons.ambiguous + p0.reasons.not_found} 件は空のまま。${POSTAL_SOURCE} ${POSTAL_FETCHED_AT})` });
  });
  return NextResponse.json({ ok: true, applied: true, written: n, ...summary, at: nowIso() });
}

/** 予定表から取り込んだ「現見」「現調」の予定 (見積りのまま) → 直す種類 */
const KIND_TITLE: Partial<Record<ScheduleKind, string>> = { onsite_quote: "現場見積", site_survey: "現地調査", survey: "見積", site: "現場管理" };
const KIND_WORD: Partial<Record<ScheduleKind, string>> = { onsite_quote: "現見", site_survey: "現調", survey: "見積", site: "現場管理" };
function kindFix(e: { source?: string; kind: string; sourceRef?: string; memo?: string }): ScheduleKind | undefined {
  if (e.source !== "import" || !e.sourceRef?.startsWith(SHEET_REF_PREFIX)) return undefined;
  // 印 = sheet:<日付>|<店舗>|<欄>|<…>|<書き込み>
  const raw = e.sourceRef.slice(SHEET_REF_PREFIX.length).split("|").slice(4).join("|");
  if (e.kind === "survey") return isOnsiteQuoteText(raw) ? "onsite_quote" : isSiteSurveyText(raw) ? "site_survey" : undefined;
  // 「襖 3」だけの引き取り (メモの 1 行目) で、備考に見積・現調・現場の言葉 → 1 件の仕事量の目安の行
  const lines = (e.memo ?? "").split("\n");
  if (e.kind === "pickup" && lines[0].trim() === "襖 張替3") return placeholderKind(raw, lines.slice(1).join(" "));
  return undefined;
}
function onsiteTargets(db: Pick<Database, "schedule">, from: string) {
  return db.schedule.filter((e) => e.date >= from && kindFix(e));
}

async function scheduleOnsite(url: URL) {
  const fromParam = url.searchParams.get("from") ?? "";
  const from = isDateKey(fromParam) ? fromParam : toDateKey(new Date());
  const apply = url.searchParams.get("apply") === "1";
  const db0 = await syncDb();
  const list = (db: Pick<Database, "schedule">) => onsiteTargets(db, from).map((e) => ({ id: e.id, date: e.date, title: e.title, kind: kindFix(e), ref: e.sourceRef }));
  const plan = list(db0);
  if (!apply || !plan.length) return NextResponse.json({ ok: true, applied: false, from, events: plan });
  const done = await mutate((db) => {
    const targets = onsiteTargets(db, from);
    const settings = sheetSettings(db);
    const now = nowIso();
    const out: { id: string; date: string; title: string; kind: string }[] = [];
    for (const e of targets) {
      const kind = kindFix(e)!;
      const before = { kind: e.kind, title: e.title };
      e.kind = kind;
      e.title = e.title.replace(/\s*(?:現地調査・見積|見積|引き取り)$/, ` ${KIND_TITLE[kind]}`);
      e.updatedAt = now;
      // 取込で書いた予定の印も新しい内容にする (次の取込で「新システムで変えた予定」と取り違えない)
      const written = settings.written ?? {};
      if (written[e.id]) written[e.id] = eventFingerprint(e);
      settings.written = written;
      addAudit(db, {
        userId: SYSTEM_USER,
        action: "update",
        entity: "schedule",
        entityId: e.id,
        entityLabel: e.title,
        summary:
          before.kind === "pickup"
            ? `予定表の「襖 3」(見積などの 1 件の仕事量の目安) の行を、引き取りから${KIND_TITLE[kind]}にしました (備考の「${KIND_WORD[kind]}」から)`
            : `予定表の「${kind === "onsite_quote" ? "現見" : "現調"}」の予定を、見積りから${kind === "onsite_quote" ? "現場見積 (現見)" : "現地調査 (現調)"}にしました (種類の追加にあわせて)`,
        storeId: e.storeId,
        changes: [
          { field: "kind", before: before.kind, after: e.kind },
          ...(before.title !== e.title ? [{ field: "title", before: before.title, after: e.title }] : []),
        ],
      });
      out.push({ id: e.id, date: e.date, title: e.title, kind });
    }
    if (targets.length) writeSheetSettings(db, settings, SYSTEM_USER);
    return out;
  });
  return NextResponse.json({ ok: true, applied: true, from, events: done });
}

/** 1 日の対応可能枚数の設定 (店舗ごとの対象から外す社員・人数) */
async function dayLoadFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { stores?: Record<string, { excludeUserIds?: string[]; people?: number }>; perPerson?: number } | null;
  if (!body?.stores || typeof body.stores !== "object") return NextResponse.json({ error: "stores を JSON で送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const before = readDayLoadSettings(db0);
  const next: DayLoadSettings = { ...before, stores: { ...before.stores } };
  for (const [id, v] of Object.entries(body.stores)) {
    const store = db0.stores.find((s) => s.id === id);
    if (!store || store.kind === "hq") return NextResponse.json({ error: `店舗 ${id} がありません (本部は対象外)` }, { status: 400 });
    const ex = [...new Set((v.excludeUserIds ?? []).map(String))];
    const unknown = ex.filter((u) => !db0.users.some((x) => x.id === u && x.storeId === id));
    if (unknown.length) return NextResponse.json({ error: `店舗 ${id} の社員ではない ID があります`, unknown }, { status: 400 });
    const people = v.people === undefined || v.people === null ? undefined : Number(v.people);
    if (people !== undefined && !(Number.isFinite(people) && people >= 0 && people <= 99)) return NextResponse.json({ error: "people は 0〜99" }, { status: 400 });
    next.stores[id] = { excludeUserIds: ex, people };
  }
  if (body.perPerson !== undefined) {
    const n = Number(body.perPerson);
    if (!(Number.isFinite(n) && n >= 1 && n <= 99)) return NextResponse.json({ error: "perPerson は 1〜99" }, { status: 400 });
    next.perPerson = n;
  }
  const changes = dayLoadChanges(db0, before, next);
  if (!apply || !changes.length) return NextResponse.json({ ok: true, applied: false, changes });
  await mutate((db) => {
    writeDayLoadSettings(db, next, SYSTEM_USER, nowIso());
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: DAY_LOAD_ID, entityLabel: "1 日の対応可能枚数", summary: `1 日の対応可能枚数の設定を変更 (${changes.length} 項目。お客様のご指示)`, changes });
  });
  return NextResponse.json({ ok: true, applied: true, changes, at: nowIso() });
}

/** 請求書の振込先 (設定 → 帳票の bankAccounts)・登録番号 (registrationNumber) を本文の内容に置き換える */
async function docBankFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { accounts?: Record<string, unknown>[]; registrationNumber?: string } | null;
  const hasAccounts = Array.isArray(body?.accounts);
  const reg = typeof body?.registrationNumber === "string" ? body.registrationNumber.normalize("NFKC").replace(/[\s-]/g, "").toUpperCase() : undefined;
  if (!hasAccounts && reg === undefined) return NextResponse.json({ error: "accounts か registrationNumber を JSON で送ってください" }, { status: 400 });
  if (hasAccounts && (!body!.accounts!.length || body!.accounts!.length > 3)) return NextResponse.json({ error: "accounts は 1〜3 件" }, { status: 400 });
  if (reg !== undefined && !validRegistrationNumber(reg)) return NextResponse.json({ error: "登録番号は T と 13 桁の数字" }, { status: 400 });
  const txt = (v: unknown, max: number) => (typeof v === "string" ? v.normalize("NFKC").trim().slice(0, max) : "");
  // 口座名義のカナはお客様の書いたとおり (「カ）」の全角の括弧を半角にしない)
  const raw = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const accounts = hasAccounts ? body!.accounts!.map((a) => ({ bank: txt(a.bank, 60), branch: txt(a.branch, 60), type: txt(a.type, 10) || "普通", number: txt(a.number, 20), holder: txt(a.holder, 80), ...(raw(a.holderKana, 80) ? { holderKana: raw(a.holderKana, 80) } : {}) })) : undefined;
  if (accounts?.some((a) => !a.bank || !a.number || !a.holder)) return NextResponse.json({ error: "銀行名・口座番号・口座名義は必須です" }, { status: 400 });
  const db0 = await syncDb();
  const before = documentSettings(db0);
  const changed = (accounts !== undefined && JSON.stringify(before.bankAccounts) !== JSON.stringify(accounts)) || (reg !== undefined && before.registrationNumber !== reg);
  if (!apply || !changed) return NextResponse.json({ ok: true, applied: false, changed, accounts: accounts?.length, registrationNumber: reg !== undefined ? { before: before.registrationNumber || "(未設定)", after: reg } : undefined });
  await mutate((db) => {
    const now = nowIso();
    const patch = { ...(accounts ? { bankAccounts: accounts } : {}), ...(reg !== undefined ? { registrationNumber: reg } : {}) };
    const row = db.settings.find((s) => s.id === DOCUMENT_SETTINGS_ID);
    if (row) Object.assign(row, { value: { ...(row.value ?? {}), ...patch }, updatedBy: SYSTEM_USER, updatedAt: now });
    else db.settings.push({ id: DOCUMENT_SETTINGS_ID, value: { ...documentSettings(db), ...patch }, updatedBy: SYSTEM_USER, updatedAt: now });
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: DOCUMENT_SETTINGS_ID, entityLabel: "帳票の会社情報", summary: `${[accounts ? `請求書の振込先 (${accounts.length} 件)` : "", reg !== undefined ? `登録番号 (${reg})` : ""].filter(Boolean).join("・")}を登録 (お客様のご指示)` });
  });
  return NextResponse.json({ ok: true, applied: true, at: nowIso() });
}

/** 受注の登録で同じ日にできた作業の予定を、訪問の予定 (見積・現調・現見) にまとめる */
async function visitMerge(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const from = url.searchParams.get("from") ?? "2026-11-23";
  if (!isDateKey(from)) return NextResponse.json({ error: "from (YYYY-MM-DD) が正しくありません" }, { status: 400 });
  type Pair = { orderId: string; order: string; date: string; visitId: string; visitKind: string; visitTime?: string; dupId: string; dupKind: string; dupTime?: string };
  const plan = (db: Database): Pair[] => {
    const out: Pair[] = [];
    const used = new Set<string>();
    for (const o of db.orders) {
      if (o.source === "import" || o.status === "cancelled" || o.createdAt.slice(0, 10) < from) continue;
      const quote = db.quotes.find((q) => q.id === o.quoteId);
      const keys = { orderId: o.id, quoteId: o.quoteId, inquiryId: quote?.inquiryId, customerId: o.customerId };
      for (const ev of db.schedule.filter((e) => e.orderId === o.id && e.source === "order" && (e.kind === "pickup" || e.kind === "install") && !isAdoptedVisit(e) && (!e.endDate || e.endDate === e.date))) {
        const v = sameDayVisit(db, keys, ev.date, used);
        if (!v) continue;
        used.add(v.id);
        out.push({ orderId: o.id, order: o.number, date: ev.date, visitId: v.id, visitKind: v.kind, visitTime: v.startTime ?? v.slot, dupId: ev.id, dupKind: ev.kind, dupTime: ev.startTime ?? ev.slot });
      }
    }
    return out;
  };
  const db0 = await syncDb();
  const pairs = plan(db0);
  if (!apply || !pairs.length) return NextResponse.json({ ok: true, applied: false, from, pairs });
  const done = await mutate((db) => {
    const out: Pair[] = [];
    for (const p of plan(db)) {
      const v = db.schedule.find((e) => e.id === p.visitId);
      const dup = db.schedule.find((e) => e.id === p.dupId);
      const o = db.orders.find((x) => x.id === p.orderId);
      if (!v || !dup || !o) continue;
      const beforeKind = v.kind;
      const customer = db.customers.find((c) => c.id === o.customerId);
      const keepTime = Boolean(v.startTime || v.slot);
      Object.assign(v, {
        kind: ADOPTED_KIND,
        source: "order" as const,
        sourceRef: dup.sourceRef,
        orderId: o.id,
        quoteId: dup.quoteId ?? v.quoteId,
        inquiryId: dup.inquiryId ?? v.inquiryId,
        customerId: o.customerId,
        storeId: dup.storeId,
        location: dup.location ?? v.location,
        title: `${customer ? `${customer.name} 様 ` : ""}現見 (${o.title})`,
        ...(keepTime ? {} : { startTime: dup.startTime, endTime: dup.endTime, slot: dup.slot }),
        updatedBy: SYSTEM_USER,
        updatedAt: nowIso(),
      });
      if (!v.assigneeIds.length) v.assigneeIds = [...dup.assigneeIds];
      if (!v.memo && dup.memo) v.memo = dup.memo;
      // 品目ごとの日程の予定なら、受注の日程の時間を訪問の時間にそろえる (次の保存で時間が消えないように)
      const ref = parseHandoverRef(dup.sourceRef);
      if (ref && keepTime) {
        for (const r of o.handovers ?? []) {
          if (!ref.rowIds.includes(r.id)) continue;
          r.pickupStart = v.startTime;
          r.pickupEnd = v.startTime ? v.endTime : undefined;
          r.pickupSlot = v.startTime ? undefined : v.slot;
        }
      }
      db.schedule = db.schedule.filter((e) => e.id !== dup.id);
      addAudit(db, adoptionAudit(v, beforeKind, o, SYSTEM_USER));
      addAudit(db, { userId: SYSTEM_USER, action: "delete", entity: "schedule", entityId: dup.id, entityLabel: dup.title, summary: `同じ日の訪問の予定 (${p.date}) にまとめたため、受注 ${o.number} の作業の予定を削除 (お客様のご連絡 2026-11-25)`, storeId: dup.storeId });
      out.push(p);
    }
    return out;
  });
  return NextResponse.json({ ok: true, applied: true, from, pairs: done });
}

/** 社員の顔写真を登録する (前の写真は以前の写真に残す) */
async function avatarsFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { photos?: { userId?: unknown; name?: unknown; image?: unknown; note?: unknown }[] } | null;
  if (!Array.isArray(body?.photos) || !body.photos.length || body.photos.length > 50) return NextResponse.json({ error: "photos (1〜50 件) を JSON で送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const kind = (b: Buffer): "jpg" | "png" | "webp" | undefined =>
    b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? "jpg" : b.length > 8 && b.subarray(1, 4).toString("ascii") === "PNG" ? "png" : b.length > 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP" ? "webp" : undefined;
  type Row = { userId: string; name: string; status: "same" | "set" | "error"; error?: string; from?: string; hidden?: boolean; buf?: Buffer; ext?: string; note?: string };
  const rows: Row[] = [];
  for (const p of body.photos) {
    const userId = typeof p.userId === "string" ? p.userId : "";
    const name = typeof p.name === "string" ? p.name : "";
    const u = db0.users.find((x) => x.id === userId);
    if (!u) { rows.push({ userId, name, status: "error", error: "社員が見つかりません" }); continue; }
    if (u.name !== name) { rows.push({ userId, name, status: "error", error: `名前が違います (登録: ${u.name})` }); continue; }
    const buf = typeof p.image === "string" ? Buffer.from(p.image, "base64") : Buffer.alloc(0);
    const ext = kind(buf);
    if (!ext || buf.length > 512 * 1024) { rows.push({ userId, name, status: "error", error: "写真は JPEG・PNG・WebP の 512 KB まで" }); continue; }
    const cur = u.avatarKey ? await readObject(u.avatarKey).catch(() => null) : null;
    const note = typeof p.note === "string" ? p.note.trim().slice(0, 120) : undefined;
    if (cur && sha(cur) === sha(buf) && !u.avatarHidden) rows.push({ userId, name, status: "same" });
    else rows.push({ userId, name, status: "set", from: u.avatarKey ? `${u.avatarKey}${cur ? "" : " (ファイルなし)"}` : "(写真なし)", hidden: u.avatarHidden || undefined, buf, ext, note });
  }
  const view = rows.map((r) => ({ userId: r.userId, name: r.name, status: r.status, error: r.error, from: r.from, hidden: r.hidden, note: r.note }));
  if (!apply || rows.some((r) => r.status === "error") || !rows.some((r) => r.status === "set")) return NextResponse.json({ ok: !rows.some((r) => r.status === "error"), applied: false, photos: view });
  const keys = new Map<string, string>();
  for (const r of rows) {
    if (r.status !== "set" || !r.buf) continue;
    const key = `avatars/${r.userId.replace(/[^\w-]/g, "")}/${Date.now()}.${r.ext}`;
    await putObject(key, r.buf);
    keys.set(r.userId, key);
    await new Promise((res) => setTimeout(res, 2));
  }
  await mutate((db) => {
    const at = nowIso();
    for (const r of rows) {
      const key = keys.get(r.userId);
      const u = db.users.find((x) => x.id === r.userId);
      if (!key || !u) continue;
      const before = { avatarHidden: u.avatarHidden };
      addAvatarPhoto(u, { key, at, by: SYSTEM_USER, note: r.note });
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "user", entityId: u.id, entityLabel: u.name, summary: `顔写真を登録${r.note ? ` (${r.note})` : ""}。前の写真は以前の写真に残す`, storeId: u.storeId, changes: diffChangesHidden(before, u.avatarHidden) });
    }
  });
  return NextResponse.json({ ok: true, applied: true, photos: view, at: nowIso() });
}

/**
 * 社員の名前を直す (公開サイトのスタッフ紹介に合わせたフルネームなど。お客様のご要望 2026-11-26)。
 * テスト期間はアカウントの変更を止めているため、開発担当がここから直す。本文 JSON の names = [{ userId, from (今の名前), to (新しい名前) }]。
 * 既定は確認だけ (apply=1 で書く)。今の名前が from と違えば直さない。社員の名前はコードに書かない
 */
async function userNamesFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { names?: { userId?: unknown; from?: unknown; to?: unknown }[] } | null;
  if (!Array.isArray(body?.names) || !body.names.length || body.names.length > 50) return NextResponse.json({ error: "names (1〜50 件) を JSON で送ってください" }, { status: 400 });
  const db0 = await syncDb();
  type Row = { userId: string; from: string; to: string; status: "same" | "set" | "error"; error?: string };
  const rows: Row[] = body.names.map((n) => {
    const userId = typeof n.userId === "string" ? n.userId : "";
    const from = typeof n.from === "string" ? n.from : "";
    const to = typeof n.to === "string" ? n.to.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 60) : "";
    const u = db0.users.find((x) => x.id === userId);
    if (!u) return { userId, from, to, status: "error", error: "社員が見つかりません" };
    if (!to) return { userId, from, to, status: "error", error: "新しい名前が空です" };
    if (u.name === to) return { userId, from, to, status: "same" };
    if (u.name !== from) return { userId, from, to, status: "error", error: `今の名前が違います (登録: ${u.name})` };
    return { userId, from, to, status: "set" };
  });
  if (!apply || rows.some((r) => r.status === "error") || !rows.some((r) => r.status === "set")) return NextResponse.json({ ok: !rows.some((r) => r.status === "error"), applied: false, names: rows });
  await mutate((db) => {
    for (const r of rows) {
      const u = db.users.find((x) => x.id === r.userId);
      if (r.status !== "set" || !u || u.name !== r.from) continue;
      u.name = r.to;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "user", entityId: u.id, entityLabel: r.to, summary: `社員の名前を変更: ${r.from} → ${r.to} (公開サイトのスタッフ紹介に合わせる)`, storeId: u.storeId, changes: [{ field: "name", before: r.from, after: r.to }] });
    }
  });
  return NextResponse.json({ ok: true, applied: true, names: rows, at: nowIso() });
}

function diffChangesHidden(before: { avatarHidden?: boolean }, after: boolean | undefined) {
  return Boolean(before.avatarHidden) === Boolean(after) ? [] : [{ field: "avatarHidden", before: before.avatarHidden ? "はい" : "", after: after ? "はい" : "" }];
}

/** 表の備考の「インセンティブ￥5,000（現金）」「ｲﾝｾﾝﾃｨﾌﾞ\3,000」→ 現金・成果給の円 */
function noteIncentives(note: string | undefined): { cash: number; salary: number } {
  const out = { cash: 0, salary: 0 };
  const t = (note ?? "").normalize("NFKC");
  for (const m of t.matchAll(/インセンティブ\s*[¥￥\\]\s*([\d,]+)\s*(\(現金\))?/g)) {
    const yen = Number(m[1].replace(/,/g, ""));
    if (m[2]) out.cash += yen;
    else out.salary += yen;
  }
  return out;
}

/** 令和○年度.xlsx (労務士へ送っている勤務表) を勤怠に取り込む */
/**
 * 勤怠の設定をお客様のご回答のとおりに (2026-11-30: 利用開始日・勤務時間と休憩・労務士事務所・事務の伝票件数の手当の廃止・勤務表にだけ載せる社員の終わり)。
 * 本文 JSON: { startDate?, shifts?: { <シフトの ID>: { start, end, breaks: [{ start, end }] } }, sharoushi?: { name?, address?, tel?, to? }, slipUntil?: "YYYY-MM", extraStaffUntil?: [{ employeeNo, until: "YYYY-MM" }] }。
 * 確認だけ → apply=1 で書く (変更履歴)。社員の名前はコードに書かない (社員番号で指す)
 */
async function attendanceSettingsFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  type ShiftPatch = { start?: string; end?: string; breaks?: { start: string; end: string }[] };
  const body = (await req.json().catch(() => null)) as { startDate?: string; shifts?: Record<string, ShiftPatch>; sharoushi?: Record<string, string>; slipUntil?: string; extraStaffUntil?: { employeeNo: string; until: string }[] } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "JSON の本文を送ってください" }, { status: 400 });
  const hm = (v: unknown) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const ym = (v: unknown) => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
  if (body.startDate !== undefined && !isDateKey(body.startDate)) return NextResponse.json({ error: "startDate は YYYY-MM-DD" }, { status: 400 });
  if (body.slipUntil !== undefined && body.slipUntil !== "" && !ym(body.slipUntil)) return NextResponse.json({ error: "slipUntil は YYYY-MM" }, { status: 400 });
  for (const [id, sp] of Object.entries(body.shifts ?? {})) {
    if ((sp.start && !hm(sp.start)) || (sp.end && !hm(sp.end)) || (sp.breaks ?? []).some((b) => !hm(b.start) || !hm(b.end) || b.end <= b.start)) return NextResponse.json({ error: `シフト ${id} の時刻が正しくありません (HH:MM)` }, { status: 400 });
  }
  if ((body.extraStaffUntil ?? []).some((e) => !e.employeeNo || !ym(e.until))) return NextResponse.json({ error: "extraStaffUntil は { employeeNo, until: YYYY-MM }" }, { status: 400 });

  const patch = (raw: Record<string, unknown>): { value: Record<string, unknown>; errors: string[] } => {
    const v: Record<string, unknown> = JSON.parse(JSON.stringify(raw));
    const errors: string[] = [];
    if (body.startDate !== undefined) v.startDate = body.startDate;
    if (body.shifts) {
      const cur = attendanceSettings({ settings: [{ id: ATTENDANCE_SETTINGS_ID, value: v, updatedBy: SYSTEM_USER, updatedAt: "" }] }).shifts;
      v.shifts = cur.map((sh) => {
        const sp = body.shifts![sh.id];
        return sp ? { ...sh, ...(sp.start ? { start: sp.start } : {}), ...(sp.end ? { end: sp.end } : {}), ...(sp.breaks ? { breaks: sp.breaks.map((b) => ({ start: b.start, end: b.end })) } : {}) } : sh;
      });
      for (const id of Object.keys(body.shifts)) if (!cur.some((x) => x.id === id)) errors.push(`シフト ${id} がありません`);
    }
    if (body.sharoushi) {
      const sh = { ...((v.sharoushi ?? {}) as Record<string, unknown>) };
      for (const k of ["name", "address", "tel", "to"] as const) if (typeof body.sharoushi[k] === "string") sh[k] = body.sharoushi[k].trim();
      v.sharoushi = sh;
    }
    if (body.slipUntil !== undefined) {
      const inc = { ...((v.incentives ?? {}) as Record<string, unknown>) };
      const slip = { ...attendanceSettings({ settings: [] }).incentives.slip, ...((inc.slip ?? {}) as Record<string, unknown>) };
      if (body.slipUntil) slip.until = body.slipUntil;
      else delete slip.until;
      inc.slip = slip;
      v.incentives = inc;
    }
    for (const e of body.extraStaffUntil ?? []) {
      const list = (Array.isArray(v.extraStaff) ? v.extraStaff : []) as Record<string, unknown>[];
      const hit = list.filter((x) => String(x.employeeNo ?? "") === String(e.employeeNo));
      if (hit.length !== 1) errors.push(`勤務表にだけ載せる社員で社員番号 ${e.employeeNo} の人が ${hit.length} 人です`);
      else hit[0].until = e.until;
    }
    return { value: v, errors };
  };
  const view = (value: Record<string, unknown>) => {
    const s = attendanceSettings({ settings: [{ id: ATTENDANCE_SETTINGS_ID, value, updatedBy: SYSTEM_USER, updatedAt: "" }] });
    return {
      startDate: s.startDate || "(未設定)",
      shifts: s.shifts.map((x) => `${x.name} ${x.start}〜${x.end} 休憩 ${x.breaks.map((b) => `${b.start}〜${b.end}`).join("・")}`),
      sharoushi: { name: s.sharoushi.name, address: s.sharoushi.address, tel: s.sharoushi.tel, to: s.sharoushi.to ? "(設定あり)" : "(未設定)" },
      slip: s.incentives.slip,
      extraStaff: s.extraStaff.map((x) => ({ employeeNo: x.employeeNo, until: x.until ?? "(続ける)" })),
    };
  };
  const db0 = await syncDb();
  const raw0 = (db0.settings.find((x) => x.id === ATTENDANCE_SETTINGS_ID)?.value ?? {}) as Record<string, unknown>;
  const p0 = patch(raw0);
  if (p0.errors.length) return NextResponse.json({ error: p0.errors.join(" / ") }, { status: 400 });
  const before = view(raw0);
  const after = view(p0.value);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (!apply || !changed) return NextResponse.json({ ok: true, applied: false, changed, before, after });
  await mutate((db) => {
    const now = nowIso();
    const row = db.settings.find((x) => x.id === ATTENDANCE_SETTINGS_ID);
    const p = patch((row?.value ?? {}) as Record<string, unknown>);
    if (p.errors.length) throw new Error(p.errors.join(" / "));
    if (row) Object.assign(row, { value: p.value, updatedBy: SYSTEM_USER, updatedAt: now });
    else db.settings.push({ id: ATTENDANCE_SETTINGS_ID, value: p.value, updatedBy: SYSTEM_USER, updatedAt: now });
    const b = before as Record<string, unknown>;
    const a = after as Record<string, unknown>;
    const changes = Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => ({ field: k, before: JSON.stringify(b[k]), after: JSON.stringify(a[k]) }));
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: ATTENDANCE_SETTINGS_ID, entityLabel: "勤怠の設定", summary: `勤怠の設定をお客様のご回答のとおりに変更 (${changes.map((c) => c.field).join("・")})`, changes });
  });
  return NextResponse.json({ ok: true, applied: true, before, after, at: nowIso() });
}

async function attendanceWorkbookFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { file?: unknown; name?: unknown; force?: unknown } | null;
  const buf = typeof body?.file === "string" ? Buffer.from(body.file, "base64") : Buffer.alloc(0);
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "勤怠月次.xlsx";
  if (!buf.length || buf.length > 5 * 1024 * 1024) return NextResponse.json({ error: "file (.xlsx の base64。5 MB まで) を JSON で送ってください" }, { status: 400 });
  const missing = await attendanceTablesMissing();
  if (missing) return NextResponse.json({ error: missing }, { status: 503 });
  let sheets;
  try {
    sheets = parseAttendanceWorkbook(buf);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
  if (!sheets.length) return NextResponse.json({ error: "勤怠の月次シートが見つかりません" }, { status: 400 });
  const db0 = await syncDb();
  const today = toDateKey(new Date());
  const s = attendanceSettings(db0);
  const clerks = kpiSettings(db0).clerkUserIds;
  const users = attendanceEmployees(db0).filter((u) => staffCategory(s, u, clerks) !== "officer");
  // 表の備考のインセンティブ (手計算) とシステムの計算の違い (確かめ用。書き込まない)
  const incentiveCheck = sheets.map((sh) => {
    const inc = monthIncentives(db0, sh.yearMonth, users, today, s);
    const rows = sh.lines.map((l) => {
      const u = matchAttendanceUser(db0, l.name);
      const sheet = noteIncentives(l.note);
      const p = u ? inc.persons.get(u.id) : undefined;
      return { name: l.name, account: Boolean(u), sheetCash: sheet.cash, sheetSalary: sheet.salary, systemCash: p?.cash ?? 0, systemSalary: p?.salary ?? 0, items: p?.items.map((x) => `${x.label} ${x.yen}${x.detail ? ` (${x.detail})` : ""}`) ?? [] };
    });
    return { yearMonth: sh.yearMonth, ranges: inc.ranges, differ: rows.filter((r) => r.sheetCash !== r.systemCash || r.sheetSalary !== r.systemSalary).length, rows };
  });
  const existing = sheets.map((sh) => {
    const m = db0.attendanceMonths.find((x) => x.yearMonth === sh.yearMonth);
    return { yearMonth: sh.yearMonth, sheet: sh.sheetName, payLabel: sh.payLabel, lines: sh.lines.length, staff: sh.lines.filter((l) => l.kind === "staff").length, part: sh.lines.filter((l) => l.kind === "part").length, current: m ? `${m.status} (${db0.attendanceLines.filter((l) => l.monthId === m.id).length} 行)` : "なし" };
  });
  const plan = planWorkbookSetup(db0, sheets);
  if (!apply) return NextResponse.json({ ok: true, applied: false, months: existing, setup: plan, incentiveCheck });
  let result;
  try {
    result = await mutate((db) => {
      const r = applyAttendanceWorkbook(db, sheets, { userId: SYSTEM_USER, now: nowIso(), today, makeId: newId, sourceLabel: name, force: body?.force === true, finalizePast: true });
      addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "attendance_month", entityId: "workbook", entityLabel: name.slice(0, 80), summary: workbookImportSummary(r) });
      return r;
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 409 });
  }
  return NextResponse.json({ ok: true, applied: true, result, summary: workbookImportSummary(result), at: nowIso() });
}

/** 施工場所・予定の場所の印・記号 (「㋜」など) を直す */
async function siteMarksFix(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const bad = (v?: string) => Boolean(v?.trim()) && !isPlaceText(v);
  const scan = (db: Database) => {
    const recs = [
      ...db.quotes.filter((q) => bad(q.siteAddress)).map((q) => ({ kind: "quote" as const, id: q.id, label: q.number, storeId: q.storeId, before: q.siteAddress! })),
      ...db.orders.filter((o) => bad(o.siteAddress)).map((o) => ({ kind: "order" as const, id: o.id, label: o.number, storeId: o.storeId, before: o.siteAddress! })),
      ...db.inquiries.filter((i) => bad(i.siteAddress)).map((i) => ({ kind: "inquiry" as const, id: i.id, label: i.number, storeId: i.storeId, before: i.siteAddress! })),
    ];
    const caseAddress = (e: Database["schedule"][number]) => {
      const o = e.orderId ? db.orders.find((x) => x.id === e.orderId) : undefined;
      const q = e.quoteId ? db.quotes.find((x) => x.id === e.quoteId) : o?.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
      const c = db.customers.find((x) => x.id === (e.customerId ?? o?.customerId ?? q?.customerId));
      return [o?.siteAddress, q?.siteAddress, c?.address].find((a) => a?.trim() && isPlaceText(a)) ?? "";
    };
    const events = db.schedule.filter((e) => bad(e.location)).map((e) => ({ id: e.id, date: e.date, title: e.title, storeId: e.storeId, before: e.location!, after: caseAddress(e) }));
    return { recs, events };
  };
  const db0 = await syncDb();
  const found = scan(db0);
  if (!apply || (!found.recs.length && !found.events.length)) return NextResponse.json({ ok: true, applied: false, ...found });
  const done = await mutate((db) => {
    const now = nowIso();
    const { recs, events } = scan(db);
    for (const r of recs) {
      const rec = r.kind === "quote" ? db.quotes.find((x) => x.id === r.id) : r.kind === "order" ? db.orders.find((x) => x.id === r.id) : db.inquiries.find((x) => x.id === r.id);
      if (!rec) continue;
      rec.siteAddress = r.kind === "order" ? "" : undefined;
      rec.updatedAt = now;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: r.kind, entityId: r.id, entityLabel: r.label, summary: `施工場所の「${r.before}」は住所ではないため空にしました (手書き見積書の住所の欄の印を読み取ったもの。お客様の住所で表示)`, storeId: r.storeId, changes: [{ field: "siteAddress", before: r.before, after: null }] });
    }
    for (const ev of events) {
      const e = db.schedule.find((x) => x.id === ev.id);
      if (!e) continue;
      e.location = ev.after || undefined;
      e.updatedAt = now;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "schedule", entityId: e.id, entityLabel: e.title, summary: `予定の場所の「${ev.before}」は住所ではないため、案件・お客様の住所にしました`, storeId: e.storeId, changes: [{ field: "location", before: ev.before, after: ev.after || null }] });
    }
    return { recs: recs.length, events: events.length };
  });
  return NextResponse.json({ ok: true, applied: true, ...found, done, at: nowIso() });
}

/** 売上明細の CSV (Shift_JIS・UTF-8) を本文から読む */
async function readSalesCsvBody(req: Request): Promise<string | null> {
  const type = req.headers.get("content-type") ?? "";
  let buf: Buffer;
  if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { file?: unknown } | null;
    buf = typeof body?.file === "string" ? Buffer.from(body.file, "base64") : Buffer.alloc(0);
  } else buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length || buf.length > 80 * 1024 * 1024) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("shift_jis").decode(buf);
  }
}

async function slipCustomersFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const text = await readSalesCsvBody(req);
  if (!text) return NextResponse.json({ error: "本文に販売管理ソフトの売上明細の CSV (80 MB まで) を送ってください" }, { status: 400 });
  let slips;
  try {
    slips = parseSalesCsv(text).slips.map((s) => ({ no: s.no, customerCode: s.customerCode }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
  const db0 = await syncDb();
  const plan = planSlipRelink(db0, slips);
  if (url.searchParams.get("csv") === "1") {
    const byId = new Map(db0.customers.map((c) => [c.id, c]));
    return new NextResponse(relinkCsv(plan, (id) => byId.get(id)), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  }
  const summary = {
    slips: slips.length,
    moves: plan.moves.length,
    amount: plan.moves.reduce((a, m) => a + (m.total || 0), 0),
    customersReceiving: new Set(plan.moves.map((m) => m.toId)).size,
    ledgerCustomers: new Set(plan.moves.map((m) => m.fromId)).size,
    emptied: plan.emptied.length,
    generic: plan.generic?.length ?? 0,
    ambiguous: plan.ambiguous,
    missingCustomer: plan.missingCustomer,
    sample: plan.moves.slice(0, 20),
  };
  if (!apply || !plan.moves.length) return NextResponse.json({ ok: true, applied: false, ...summary });
  const result = await mutate((db) => {
    const now = nowIso();
    const r = applySlipRelink(db, planSlipRelink(db, slips), { now, userId: SYSTEM_USER, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) });
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "data", entityId: "sales-relink", entityLabel: "売上台帳の受注の付け替え", summary: `売上台帳の受注 ${r.moved} 件を販売管理ソフトの伝票の得意先のお客様に付け替え (つながる記録 ${r.related} 件・空になった台帳のお客様 ${r.removed} 人を削除)`, storeId: "hq" });
    return r;
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, result });
}

/**
 * フリガナをカタカナにそろえる (お客様のご要望 2026-11-28「■6」。src/lib/kana.ts)。顧客・社員・仕入先・問い合わせの受付のふりがな。
 * 既定は確認だけ (件数と例)、apply=1 で書く (変更履歴はまとめて 1 件)。何度実行しても同じ
 */
async function kanaKatakana(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const plan = (db: Awaited<ReturnType<typeof syncDb>>) => ({
    customers: db.customers.filter((c) => needsKatakana(c.kana)),
    users: db.users.filter((u) => needsKatakana(u.kana)),
    suppliers: db.suppliers.filter((x) => needsKatakana(x.kana)),
    inquiries: db.inquiries.filter((i) => needsKatakana(i.intake?.kana)),
  });
  const db0 = await syncDb();
  const p0 = plan(db0);
  const summary = { customers: p0.customers.length, users: p0.users.length, suppliers: p0.suppliers.length, inquiries: p0.inquiries.length, examples: p0.customers.slice(0, 5).map((c) => ({ code: c.code, before: c.kana, after: toKatakana(c.kana ?? "") })) };
  if (!apply) return NextResponse.json({ ok: true, applied: false, ...summary });
  const n = await mutate((db) => {
    const p = plan(db);
    for (const c of p.customers) c.kana = toKatakana(c.kana ?? "");
    for (const u of p.users) u.kana = toKatakana(u.kana ?? "");
    for (const x of p.suppliers) x.kana = toKatakana(x.kana ?? "");
    for (const i of p.inquiries) if (i.intake?.kana) i.intake.kana = toKatakana(i.intake.kana);
    const total = p.customers.length + p.users.length + p.suppliers.length + p.inquiries.length;
    if (total) addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "customer", entityId: "kana-katakana", entityLabel: "フリガナのカタカナへの統一", summary: `フリガナをカタカナにそろえました: 顧客 ${p.customers.length} 件・社員 ${p.users.length} 件・仕入先 ${p.suppliers.length} 件・問い合わせ ${p.inquiries.length} 件 (ひらがな・半角カタカナ → 全角カタカナ)` });
    return total;
  });
  return NextResponse.json({ ok: true, applied: true, written: n, ...summary, at: nowIso() });
}

/**
 * 件名が問い合わせの言葉のまま (以前の見積の作成の画面の初期値) の見積を、明細から作った件名にする (お客様のご要望 2026-11-30)。
 * 同じ件名のままの受注と、その受注 1 件の入金前の請求書もそろえる (doc-title-sync.ts の followTitle)。既定は確認だけ、apply=1 で書く
 */
async function docTitles(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const plan = (db: Awaited<ReturnType<typeof syncDb>>) =>
    db.quotes
      .filter((q) => !q.deleted && quoteHasInquiryTitle(db, q))
      .map((q) => ({ q, after: titleFromItems(q.items) }))
      .filter((x) => x.after && x.after !== x.q.title);
  const db0 = await syncDb();
  const p0 = plan(db0);
  const list = p0.map(({ q, after }) => ({ number: q.number, status: q.status, before: q.title, after }));
  if (!apply || !p0.length) return NextResponse.json({ ok: true, applied: false, count: list.length, quotes: list });
  const written = await mutate((db) => {
    const now = nowIso();
    const out: { number: string; before: string; after: string; followed: string[] }[] = [];
    for (const { q, after } of plan(db)) {
      const before = q.title;
      q.title = after;
      if (q.pendingChange?.title === before) q.pendingChange.title = after;
      q.updatedAt = now;
      const followed = followTitle(db, { quoteId: q.id }, before, after, now);
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "quote", entityId: q.id, entityLabel: q.number, summary: `件名を明細から作り直しました (問い合わせの内容が件名になっていたため): ${before} → ${after}${followed.length ? ` (${followed.join("・")}も)` : ""}`, storeId: q.storeId, changes: [{ field: "title", before, after }] });
      out.push({ number: q.number, before, after, followed });
    }
    return out;
  });
  return NextResponse.json({ ok: true, applied: true, count: written.length, quotes: written, at: nowIso() });
}

/**
 * task=test-deliveries: 運用の開始の前に、確認用のアカウント (いまはいない社員) が送った接続の確認 (「テスト送信」) の送信履歴を消す。
 * 条件 = purpose が test・本文に「テスト送信」・送った人が社員にいない、のすべて。確認 → apply=1。消した内容は変更履歴に残す
 */
async function testDeliveries(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const isTarget = (db: Database, d: Database["deliveries"][number]) => d.purpose === "test" && d.body.includes("テスト送信") && !db.users.some((u) => u.id === d.userId);
  const db0 = await syncDb();
  const list = db0.deliveries.filter((d) => isTarget(db0, d)).map((d) => ({ id: d.id, at: d.createdAt, channel: d.channel, status: d.status, userId: d.userId }));
  if (!apply || !list.length) return NextResponse.json({ ok: true, applied: false, list });
  const removed = await mutate((db) => {
    const gone = db.deliveries.filter((d) => isTarget(db, d));
    db.deliveries = db.deliveries.filter((d) => !gone.includes(d));
    for (const d of gone) addAudit(db, { userId: "system", action: "delete", entity: "delivery", entityId: d.id, entityLabel: d.subject ?? "接続の確認", summary: "運用の開始の前の接続の確認の送信履歴を削除", changes: [{ field: "deletedRecord", before: JSON.stringify(d), after: null }] });
    return gone.map((d) => d.id);
  });
  return NextResponse.json({ ok: true, applied: true, removed });
}

/** 登録済みのお客様の住所を市・郡から (県外は県名から) にそろえる (src/lib/address-fix.ts) */
async function addressFormal(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const db0 = await syncDb();
  resetAddressKnowledge();
  const p0 = planAddressFix(db0);
  if (url.searchParams.get("csv") === "1") return new NextResponse(addressFixCsv(p0), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  const summary = {
    total: p0.total,
    fixes: p0.fixes.length,
    zipChanged: p0.fixes.filter((f) => f.zipBefore !== f.zipAfter).length,
    zipOnly: p0.zipOnly.length,
    unresolved: p0.unresolved.length,
    pending: p0.pending,
    maps: p0.fixes.filter((f) => f.locationId).map((f) => f.code),
  };
  if (!apply) return NextResponse.json({ ok: true, applied: false, ...summary, sample: p0.fixes.slice(0, 20).map((f) => `${f.code} ${f.before} → ${f.after}`) });
  let written = 0;
  let orders = 0;
  let events = 0;
  const all = [...p0.fixes, ...p0.zipOnly];
  // 300 件ずつ書く (お客様ごとの変更履歴も一緒に入るため)
  for (let i = 0; i < all.length; i += 300) {
    const part = all.slice(i, i + 300);
    await mutate((db) => {
      const byId = new Map(db.customers.map((c) => [c.id, c]));
      for (const f of part) {
        const c = byId.get(f.id);
        if (!c || !applyAddressFixTo(c, f)) continue;
        written++;
        if (f.locationId) setRef(db, { id: SYSTEM_USER }, { recordType: "customer", recordId: c.id, mode: "manual", locationId: f.locationId, addressSnapshot: c.address });
        if (f.house && f.before !== f.after) {
          const p = propagateCustomerAddress(db, { id: SYSTEM_USER }, c, f.before);
          orders += p.orders;
          events += p.events;
        }
        const changes = [...(f.before !== f.after ? [{ field: "address", before: f.before, after: f.after }] : []), ...(f.zipBefore !== f.zipAfter ? [{ field: "postalCode", before: f.zipBefore || undefined, after: f.zipAfter || undefined }] : [])];
        addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: f.before !== f.after ? "住所を市・郡から (県外は県名から) の書き方にそろえました" : "郵便番号を直しました (町名だけの住所で決まらないため空に)", storeId: c.storeId, changes });
      }
    });
  }
  resetAddressKnowledge();
  return NextResponse.json({ ok: true, applied: true, written, orders, events, ...summary, at: nowIso() });
}

/** 予定表の初期表示の店舗 (本部・管理者の既定・社員ごとの指定) を本文の内容にする */
async function scheduleDefaultFix(url: URL, req: Request) {
  const apply = url.searchParams.get("apply") === "1";
  const body = (await req.json().catch(() => null)) as { hq?: string; users?: Record<string, string> } | null;
  if (!body || (body.hq === undefined && !body.users)) return NextResponse.json({ error: "hq か users を JSON で送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const before = scheduleDefaultSettings(db0);
  const next: ScheduleDefaultSettings = { ...(before.hq ? { hq: before.hq } : {}), users: { ...before.users } };
  if (body.hq !== undefined) {
    if (body.hq && !validScheduleStore(db0, body.hq)) return NextResponse.json({ error: `店舗 ${body.hq} がありません` }, { status: 400 });
    if (body.hq) next.hq = body.hq;
    else delete next.hq;
  }
  for (const [id, v] of Object.entries(body.users ?? {})) {
    if (!db0.users.some((u) => u.id === id && u.active)) return NextResponse.json({ error: `有効な社員 ${id} がありません` }, { status: 400 });
    if (v && !validScheduleStore(db0, v)) return NextResponse.json({ error: `店舗 ${v} がありません` }, { status: 400 });
    if (v) next.users[id] = v;
    else delete next.users[id];
  }
  const changes = scheduleDefaultChanges(db0, before, next);
  if (!apply || !changes.length) return NextResponse.json({ ok: true, applied: false, changes });
  await mutate((db) => {
    writeScheduleDefault(db, next, SYSTEM_USER, nowIso());
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: SCHEDULE_DEFAULT_ID, entityLabel: "予定表の初期表示の店舗", summary: `予定表の初期表示の店舗を変更 (${changes.length} 件)`, changes });
  });
  return NextResponse.json({ ok: true, applied: true, changes, at: nowIso() });
}

/** 顧客の新規登録ができる人 (設定 → 運用) を mode にする */
async function customerCreatorsFix(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const mode = url.searchParams.get("mode") as OpsSettings["customerCreators"] | null;
  if (mode !== "all" && mode !== "office_and_managers" && mode !== "office") return NextResponse.json({ error: "mode = all / office_and_managers / office" }, { status: 400 });
  const db0 = await syncDb();
  const before = opsSettings(db0).customerCreators;
  const saved = (db0.settings ?? []).find((s) => s.id === OPS_SETTINGS_ID)?.value?.customerCreators;
  const changes = before === mode && saved === mode ? [] : [{ field: "顧客の新規登録ができる人", before: CUSTOMER_CREATOR_LABEL[before], after: CUSTOMER_CREATOR_LABEL[mode] }];
  if (!apply || !changes.length) return NextResponse.json({ ok: true, applied: false, saved: saved ?? null, changes });
  await mutate((db) => {
    const row = db.settings.find((s) => s.id === OPS_SETTINGS_ID);
    const now = nowIso();
    if (row) {
      row.value = { ...(row.value ?? {}), customerCreators: mode };
      row.updatedBy = SYSTEM_USER;
      row.updatedAt = now;
    } else db.settings.push({ id: OPS_SETTINGS_ID, value: { customerCreators: mode }, updatedBy: SYSTEM_USER, updatedAt: now });
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: OPS_SETTINGS_ID, entityLabel: "運用の設定", summary: `顧客の新規登録ができる人: ${CUSTOMER_CREATOR_LABEL[mode]}`, changes });
  });
  return NextResponse.json({ ok: true, applied: true, changes, at: nowIso() });
}


/** 以前の「現場で受け取った現金 (店舗での確認待ち)」を入金予定に戻す (task = held-cash) */
async function heldCashFix(url: URL) {
  const apply = url.searchParams.get("apply") === "1";
  const done0 = url.searchParams.get("done");
  if (done0) return heldCashDoneFix(url, done0, apply);
  const db0 = await syncDb();
  const rows = db0.payments
    .filter((p) => awaitsDeposit(p))
    .map((p) => {
      const inv = db0.invoices.find((i) => i.id === p.invoiceId);
      return { id: p.id, invoice: inv?.number ?? p.invoiceId, store: inv?.storeId ?? "", date: p.date, amount: p.amount, invoiceStatus: inv?.status ?? "", receiptCash: inv ? unrecordedByMethod(db0, inv.id).get("cash") ?? 0 : 0 };
    });
  if (!apply || !rows.length) return NextResponse.json({ ok: true, applied: false, count: rows.length, rows });
  const done: { invoice: string; amount: number; status: string }[] = [];
  const today = toDateKey(new Date());
  await mutate((db) => {
    for (const row of rows) {
      const p = db.payments.find((x) => x.id === row.id);
      if (!p || !awaitsDeposit(p)) continue;
      const r = voidPayment(db, SYSTEM_USER, p.id, "現金は現金出納帳への記帳で入金を確定する運用に変更 (入金予定に戻す)", today);
      if (r.error || !r.invoice) continue;
      done.push({ invoice: r.invoice.number, amount: p.amount, status: r.invoice.status });
    }
  });
  return NextResponse.json({ ok: true, applied: true, count: done.length, done, at: nowIso() });
}

/** held-cash の done: 以前の現金出納帳で処理済みの現金を、繰越の日より前の日付で店舗での確認済みにする (帳簿の外の行。残高は変わらない) */
async function heldCashDoneFix(url: URL, date: string, apply: boolean) {
  const id = url.searchParams.get("payment") ?? "";
  const db0 = await syncDb();
  const p = db0.payments.find((x) => x.id === id);
  const inv = p ? db0.invoices.find((i) => i.id === p.invoiceId) : undefined;
  const problems: string[] = [];
  if (!isDateKey(date)) problems.push(`日付 ${date} を確かめてください`);
  if (!p || !inv) problems.push(`入金 ${id} が見つかりません`);
  else if (!awaitsDeposit(p)) problems.push(`入金 ${id} は店舗での確認待ちではありません`);
  const start = inv ? bookStartOf(db0.cashEntries, inv.storeId) : undefined;
  if (inv && (!start || date >= start)) problems.push(`${inv.storeId} の繰越の日 (${start ?? "なし"}) より前の日付だけにしてください (帳簿の中に入ると残高が変わります)`);
  const row = p && inv ? { payment: p.id, invoice: inv.number, store: inv.storeId, received: p.date, amount: p.amount, date, bookStart: start } : null;
  if (!apply || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, row, problems });
  const r = await mutate((db) => depositCash(db, SYSTEM_USER, [id], date));
  return NextResponse.json({ ok: !r.error, applied: !r.error, row, result: r, at: nowIso() });
}

/**
 * 「全額を現金」で記録した入金を 現金 + その場で販売した自社の商品券 に直す (お客様のご依頼 2026-12-02。src/lib/voucher-fix.ts)。
 * ?invoice=INV-…&cash=CASH-…&sale=CASH-…&face=60000&premiumWait=1 (確認だけ) → apply=1 で反映
 */
async function voucherCaseFix(url: URL) {
  const q = url.searchParams;
  const input: VoucherFixInput = { invoice: q.get("invoice") ?? "", cashLine: q.get("cash") ?? "", saleLine: q.get("sale") ?? "", face: Number(q.get("face") ?? ""), premiumWait: q.get("premiumWait") === "1" };
  const plan = planVoucherFix(await syncDb(), input);
  if (q.get("apply") !== "1" || !plan.ok) return NextResponse.json({ ...plan, applied: false });
  const today = toDateKey(new Date());
  const done = await mutate((db) => applyVoucherFix(db, SYSTEM_USER, input, today));
  return NextResponse.json({ ...done, applied: done.ok, at: nowIso() });
}

/**
 * 商品券の入金の登録の形をそろえる (お客様のご回答 2026-12-03: 玉名店の 3 件)。繰越より前の入金だけ・現金出納帳の残高は変えない (src/lib/voucher-fix.ts の planVoucherRepair)。
 * ?task=voucher-repair&invoice=INV-…&cash=&face=&sale=&premiumWait=1 = 確認だけ → &apply=1
 */
async function voucherRepairFix(url: URL) {
  const q = url.searchParams;
  const n = (k: string) => (q.get(k) ? Number(q.get(k)) : NaN);
  const input: VoucherRepairInput = { invoice: q.get("invoice") ?? "", cash: n("cash"), face: n("face"), sale: n("sale"), premiumWait: q.get("premiumWait") === "1" };
  const plan = planVoucherRepair(await syncDb(), input);
  if (q.get("apply") !== "1" || !plan.ok) return NextResponse.json({ ...plan, applied: false });
  const today = toDateKey(new Date());
  const done = await mutate((db) => applyVoucherRepair(db, SYSTEM_USER, input, today));
  return NextResponse.json({ ...done, applied: done.ok, at: nowIso() });
}

/**
 * お客様に確かめた売上日・入金の訂正 (お客様のご回答 2026-12-04「■2」「■3」。src/lib/ledger-corrections.ts)。
 * 本文 = { salesDates: [{ order, date, reason }], payments: [{ invoice, date, amount, method, reason, memo?, replace? }] }。確認だけ → apply=1
 */
async function ledgerCorrectionsFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as LedgerCorrectionSpec | null;
  if (!spec || typeof spec !== "object") return NextResponse.json({ error: "本文 (JSON) を送ってください" }, { status: 400 });
  const plan = planLedgerCorrections(await syncDb(), spec);
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...plan });
  const today = toDateKey(new Date());
  const done = await mutate((db) => applyLedgerCorrections(db, SYSTEM_USER, spec, today));
  return NextResponse.json({ ok: true, applied: true, ...done, at: nowIso() });
}

/**
 * 仕入請求書の請求日・店舗・支払期限の訂正 (src/lib/data-fix/purchase-fields.ts。受領・照会中だけ)。
 * 本文 = { purchases: [{ purchase, invoiceDate?, storeId?, dueDate?, reason }] }。確認だけ → apply=1
 */
async function purchaseFieldsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { purchases?: PurchaseFieldFix[] } | null;
  if (!Array.isArray(body?.purchases) || !body.purchases.length) return NextResponse.json({ error: "本文 (JSON) の purchases を送ってください" }, { status: 400 });
  const plans = planPurchaseFields(await syncDb(), body.purchases);
  const problems = plans.flatMap((p) => p.problems.map((x) => `${p.purchase}: ${x}`));
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, plans, problems });
  const now = nowIso();
  const done = await mutate((db) => applyPurchaseFields(db, { id: SYSTEM_USER }, body.purchases!, now));
  return NextResponse.json({ ok: true, applied: true, done, at: now });
}

/** 繰越だけの請求書を登録した仕入請求書の取り下げ (src/lib/payables/carry-only.ts)。取り下げ済みは飛ばす */
async function carryWithdrawFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { purchases?: { purchase: string; note?: string }[] } | null;
  if (!Array.isArray(body?.purchases) || !body.purchases.length) return NextResponse.json({ error: "本文 (JSON) の purchases を送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const db0 = await syncDb();
  const plans = body.purchases.map((x) => {
    const p = planWithdraw(db0, String(x.purchase), today);
    return { purchase: x.purchase, number: p.purchase?.number, amount: p.purchase?.amount, status: p.purchase?.status, storeId: p.purchase?.storeId, addresseeStore: p.addresseeStore, done: p.purchase?.status === "rejected", problem: p.purchase?.status === "rejected" ? undefined : p.problem, settled: p.check && !p.problem ? carrySettledText(p.check) : undefined };
  });
  const problems = plans.filter((p) => p.problem).map((p) => `${p.purchase}: ${p.problem}`);
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, plans, problems });
  const now = nowIso();
  const todo = body.purchases.filter((_, i) => !plans[i].done);
  const done = todo.length ? await mutate((db) => todo.map((x) => withdrawCarryPurchase(db, SYSTEM_USER, String(x.purchase), today, now, x.note ?? "").number)) : [];
  return NextResponse.json({ ok: true, applied: true, done, at: now });
}

/** 案件の前受金 (請求書の発行前に受け取った振込。src/lib/advance-holds.ts) */
async function advanceHoldFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { holds?: AdvanceHoldInput[]; cancel?: { id: string; reason: string }[] } | null;
  if (!body || typeof body !== "object" || (!Array.isArray(body.holds) && !Array.isArray(body.cancel))) return NextResponse.json({ error: "本文 (JSON) の holds / cancel を送ってください" }, { status: 400 });
  const holds = (body.holds ?? []).map((h) => ({ ...h, amount: Number(h.amount) }));
  const db0 = await syncDb();
  const plans = holds.map((h) => ({ input: h, ...planAdvanceHold(db0, h) }));
  const problems = plans.flatMap((p) => p.problems.map((x) => `${p.input.record}: ${x}`));
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, plans, cancel: body.cancel ?? [], problems });
  const now = nowIso();
  const done = await mutate((db) => {
    const out: string[] = [];
    for (const c of body.cancel ?? []) {
      const r = cancelAdvanceHold(db, SYSTEM_USER, String(c.id), String(c.reason ?? ""), now);
      if (r.error) throw new Error(`${c.id}: ${r.error}`);
      out.push(`取消し ${c.id}`);
    }
    for (const h of holds) {
      const r = addAdvanceHold(db, SYSTEM_USER, h, now);
      if (r.error) throw new Error(`${h.record}: ${r.error}`);
      out.push(r.existed ? `${h.record}: 登録済み (${r.hold?.id})` : `${h.record}: 前受金 ${r.hold?.id} を登録${r.applied ? ` · 入金として ${r.applied} 件記録` : ""}`);
    }
    return out;
  });
  return NextResponse.json({ ok: true, applied: true, done, at: now });
}

/**
 * 銀行の明細の照合 (経理 → 銀行の明細 の「この内容で照合」と同じ処理。applyBankAction)。
 * 本文 { lines: [{ line: 明細の行の ID, key: 候補の key }] }。確認 = 行ごとの候補の一覧 → apply=1 で選んだ候補を記録 (どれかが断られたら何も書かない)
 */
async function bankMatchFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { lines?: { line: string; key?: string }[] } | null;
  if (!Array.isArray(body?.lines) || !body.lines.length) return NextResponse.json({ error: "本文 (JSON) の lines を送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const view = (db: Database) => {
    const ctx = matchContext(db);
    const all = bankLines(db.settings);
    return body.lines!.map((x) => {
      const line = all.find((l) => l.id === x.line);
      if (!line) return { line: x.line, problem: "明細の行が見つかりません" };
      if (line.match) return { line: x.line, date: line.date, amount: line.amount, problem: "もう照合しています" };
      const cands = lineCandidates(ctx, line, 200);
      const pick = x.key ? cands.find((c) => c.key === x.key) : undefined;
      return {
        line: x.line,
        date: line.date,
        dir: line.dir,
        amount: line.amount,
        payer: line.payer,
        ...(x.key && !pick ? { problem: `候補 ${x.key} がありません` } : {}),
        pick: pick ? { key: pick.key, title: pick.title, score: pick.score, reasons: pick.reasons, warn: pick.warn } : undefined,
        candidates: cands.slice(0, 6).map((c) => ({ key: c.key, title: c.title, score: c.score, warn: c.warn })),
        input: pick,
      };
    });
  };
  const db0 = await syncDb();
  const plan = view(db0);
  const problems = plan.flatMap((p) => ("problem" in p && p.problem ? [`${p.line}: ${p.problem}`] : []));
  const out = plan.map((p) => ("input" in p ? { ...p, input: undefined } : p));
  if (url.searchParams.get("apply") !== "1" || problems.length || plan.some((p) => !("pick" in p) || !p.pick)) return NextResponse.json({ ok: !problems.length, applied: false, lines: out, problems });
  const done = await mutate((db) => {
    const res: string[] = [];
    for (const p of view(db)) {
      const c = "input" in p ? p.input : undefined;
      if (!c) throw new Error(`${p.line}: 候補が変わりました`);
      const r = applyBankAction(db, SYSTEM_USER, p.line, { action: c.action, allocs: c.allocs, rest: c.rest, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, links: c.links, purchaseIds: c.purchaseIds, method: c.method, mode: c.mode, supplierId: c.supplierId, storeId: c.storeId, batchId: c.batchId, recurringKey: c.recurringKey, expenseIds: c.expenseIds, category: c.category, deductions: c.deductions, payoutId: c.payoutId, note: c.note ? `${c.note} (開発担当が照合)` : "開発担当が照合 (候補どおり)" }, today);
      if (r.error) throw new Error(`${p.line}: ${r.error}`);
      res.push(`${p.line}: ${r.summary}`);
    }
    return res;
  });
  return NextResponse.json({ ok: true, applied: true, done });
}

/**
 * PayPay の決済・入金のお知らせのメールを取り込み直す (経理のメールを読む前に届いていたメール・読み方を直す前に読み飛ばしたメール。2026-12-07)。
 * 本文 { mails: [{ sourceKey (mail_<UIDVALIDITY>_<UID>), receivedAt, fromAddress, fromName?, subject, text, authenticationResults }] } = メールボックスを読み取り専用で読んだ内容。
 * authenticationResults = メールの Authentication-Results の値 (上から順。文字 1 つか配列)。メールボックスの読み取りと同じく送信元を確かめ
 * (src/lib/inbound/mail-auth.ts)、fail (なりすましの疑い) は取り込まない・送らなかった / 確かめられないメールは要確認 (自動でひも付けない) で取り込む。
 * 確認 (読み取った内容・店舗・送信元の確認・もう取り込んだか) → apply=1 で、メールボックスの読み取りと同じ処理 (intakePayPayMail) で取り込む。同じメールは 2 回取り込まない
 */
async function paypayMailFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { mails?: (PayPayMailInput & { authenticationResults?: string | string[] })[] } | null;
  const mails = Array.isArray(body?.mails) ? body.mails : [];
  if (!mails.length || mails.length > 50) return NextResponse.json({ error: "本文 (JSON) の mails (50 通まで) を送ってください" }, { status: 400 });
  for (const m of mails) {
    if (typeof m?.sourceKey !== "string" || !/^mail_\d+_\d+$/.test(m.sourceKey)) return NextResponse.json({ error: "sourceKey は mail_<UIDVALIDITY>_<UID> の形で送ってください" }, { status: 400 });
    if (typeof m.receivedAt !== "string" || !Number.isFinite(Date.parse(m.receivedAt))) return NextResponse.json({ error: `${m.sourceKey}: receivedAt (受信の日時) を送ってください` }, { status: 400 });
    if (typeof m.text !== "string" || !m.text.trim()) return NextResponse.json({ error: `${m.sourceKey}: text (本文) を送ってください` }, { status: 400 });
  }
  const authserv = authservList(process.env.INBOUND_MAIL_AUTHSERV);
  const authOf = (m: (typeof mails)[number]) => {
    const raw = m.authenticationResults;
    const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((x): x is string => typeof x === "string");
    return senderAuth(list, m.fromAddress, authserv);
  };
  const db0 = await syncDb();
  const plan = mails.map((m) => planPayPayMail(db0, m, authOf(m)));
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, plan });
  let added = 0;
  for (const m of mails) {
    const p = plan.find((x) => x.sourceKey === m.sourceKey);
    if (!p?.accepted || p.seen || p.auth?.result === "fail") continue;
    await intakePayPayMail({ kind: "paypay", auth: authOf(m), sourceKey: m.sourceKey, receivedAt: new Date(Date.parse(m.receivedAt)).toISOString(), ...(m.fromAddress ? { fromAddress: m.fromAddress.trim().toLowerCase() } : {}), ...(m.fromName ? { fromName: m.fromName } : {}), ...(m.subject ? { subject: m.subject } : {}), text: m.text.slice(0, 20000), links: [], files: [] });
    added++;
  }
  // 取り込んだあとの状態 (照合の画面と同じ見方)
  const db1 = await syncDb();
  const keys = new Set(mails.map((m) => m.sourceKey));
  const result = cashlessMatch(db1)
    .views.filter((v) => (v.txn.mailKeys ?? []).some((k) => keys.has(k)))
    .map((v) => ({ id: v.txn.id, date: v.txn.date, time: v.txn.time, amount: v.txn.amount, storeKey: v.txn.storeKey, storeId: v.storeId, state: v.state, paymentId: v.txn.paymentId, holdOrderId: v.txn.holdOrderId, linkedBy: v.txn.linkedBy }));
  return NextResponse.json({ ok: true, applied: true, added, plan, result, at: nowIso() });
}

/**
 * 12/1 より前のカード・PayPay の決済を「以前の売上」にする (PayPay・カードの照合の画面の「どの候補でもない (以前の売上にする)」と同じ処理)。
 * 本文 { txns: [{ id, reason }] }。確認 (状態と候補の一覧) → apply=1 (1 件でも断られたら何もしない)
 */
async function cashlessLegacyFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { txns?: { id: string; reason?: string }[] } | null;
  if (!Array.isArray(body?.txns) || !body.txns.length) return NextResponse.json({ error: "本文 (JSON) の txns を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const views = new Map(cashlessMatch(db0).views.map((v) => [v.txn.id, v]));
  const problems: string[] = [];
  const plan = body.txns.map((x) => {
    const v = views.get(x.id);
    if (!v) {
      problems.push(`${x.id}: 取引が見つかりません`);
      return { id: x.id };
    }
    if (!String(x.reason ?? "").trim()) problems.push(`${x.id}: 理由 (reason) を入れてください`);
    if (v.state !== "candidate" && v.state !== "none") problems.push(`${x.id}: 状態が ${v.state} のため以前の売上にしません`);
    return {
      id: x.id,
      date: v.txn.date,
      time: v.txn.time,
      amount: v.effective,
      storeId: v.storeId,
      provider: v.txn.provider,
      state: v.state,
      invoiceCands: v.invoiceCands.map((c) => c.number),
      orderCands: v.orderCands.map((o) => o.number),
      paymentCands: v.paymentCands.map((c) => c.invoiceNumber),
      reason: x.reason,
    };
  });
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, txns: plan, problems });
  const now = nowIso();
  const done = await mutate((db) => {
    const res: string[] = [];
    for (const x of body.txns!) {
      const t = findTxn(db, x.id);
      const err = markTxnLegacy(db, SYSTEM_USER, x.id, String(x.reason ?? ""), now);
      if (err || !t) throw new Error(`${x.id}: ${err ?? "取引が見つかりません"}`);
      const sid = txnStore(cashlessSettings(db), t);
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "cashless", entityId: t.id, entityLabel: "決済の取引", summary: `${txnLabel(t)} を以前の売上 (12/1 より前に計上済み) にしました (理由: ${String(x.reason).trim()})`, ...(sid ? { storeId: sid } : {}) });
      res.push(`${x.id}: ${txnLabel(t)}`);
    }
    return res;
  });
  return NextResponse.json({ ok: true, applied: true, done });
}

/** 受注の売上の帰属と内部受注 (管理会計 → 売上配分 の「売上の帰属」と同じ処理) */
async function internalOrderFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { orders?: { order: string; received: string; work: string; workKind?: string; reason?: string }[] } | null;
  if (!Array.isArray(body?.orders) || !body.orders.length) return NextResponse.json({ error: "本文 (JSON) の orders を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const stores = new Set(db0.stores.map((x) => x.id));
  const problems: string[] = [];
  const plans = body.orders.map((x) => {
    const o = db0.orders.find((y) => y.id === x.order || y.number === x.order);
    if (!o) {
      problems.push(`${x.order}: 受注が見つかりません`);
      return { order: x.order };
    }
    if (!stores.has(x.received) || !stores.has(x.work)) problems.push(`${x.order}: 店舗 ${x.received} / ${x.work} がありません`);
    if (!String(x.reason ?? "").trim()) problems.push(`${x.order}: 理由 (reason) を入れてください`);
    const workKind = x.workKind === "reform" ? "reform" : "normal";
    const prev = db0.orderAttributions.find((a) => a.id === attributionId(o.id));
    const want = wantsInternalOrder(o, x.received, x.work, prev?.hqSpecial);
    const calc = want ? calcInternalOrder(db0, o, workKind) : undefined;
    const active = db0.salesAdjustments.filter((a) => a.orderId === o.id && a.kind === "internal_order" && a.status === "active").map((a) => ({ number: a.number, from: a.fromStoreId, to: a.toStoreId, amount: a.amount }));
    return { order: o.number, orderId: o.id, storeId: o.storeId, total: o.total, salesDate: o.salesDate, before: prev ? { received: prev.receivedStoreId, work: prev.workStoreId, workKind: prev.workKind } : null, active, after: { received: x.received, work: x.work, workKind }, internalOrder: calc ? { amount: calc.amount, explain: calc.explain, provisional: calc.provisional } : null };
  });
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, plans, problems });
  const now = nowIso();
  const today = toDateKey(new Date());
  const done = await mutate((db) => {
    const out: string[] = [];
    for (const x of body.orders!) {
      const o = db.orders.find((y) => y.id === x.order || y.number === x.order)!;
      const prev = db.orderAttributions.find((a) => a.id === attributionId(o.id));
      const r = saveOrderAttribution(db, SYSTEM_USER, { orderId: o.id, receivedStoreId: x.received, workStoreId: x.work, workKind: x.workKind === "reform" ? "reform" : "normal", hqSpecial: prev?.hqSpecial, taxCategory: prev?.taxCategory ?? "unset", note: prev?.note, reason: String(x.reason ?? "") }, now, today);
      if (r.error) throw new Error(`${o.number}: ${r.error}`);
      out.push(`${o.number}: ${r.changed ? r.msg : "変更なし"}`);
    }
    return out;
  });
  return NextResponse.json({ ok: true, applied: true, done, at: now });
}

/** 法人の顧客の重複の統合 (お客様のご要望 2026-12-03「■1」) */
async function corporateMergeFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as CorporateMergeSpec | null;
  if (!spec || typeof spec !== "object") return NextResponse.json({ error: "本文 (JSON) を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const plan = planCorporateMerge(db0, spec);
  if (url.searchParams.get("csv") === "1") return new NextResponse(corporateMergeCsv(db0, plan), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  const pairs = [...plan.pairs, ...plan.confirmed, ...plan.merges.flatMap((m) => m.pairs)];
  const summary = {
    relink: plan.relink.moves.length,
    pairs: pairs.length,
    pairsAmount: pairs.reduce((a, p) => a + p.slipTotal, 0),
    merges: plan.merges.length,
    sites: plan.sites.length,
    types: plan.types.length,
    fields: plan.fields.length,
    brands: plan.brands.length,
    totals: plan.confirmed.filter((p) => p.total !== undefined).length,
    duplicates: plan.duplicates.length,
    stores: plan.stores.length,
    left: plan.left,
    problems: plan.problems,
    customers: db0.customers.length,
    orders: db0.orders.length,
  };
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...summary });
  const result = await mutate((db) => applyCorporateMerge(db, spec, { now: nowIso(), userId: SYSTEM_USER, newId, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

/** 移行した過去の売上の消費税の直し (お客様のご連絡 2026-12-03「■9」) */
async function slipTaxFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { slips?: unknown } | null;
  const list = Array.isArray(body?.slips) && body.slips.length <= 20000 ? body.slips.map(normalizeSlip) : null;
  if (!list || list.some((s) => !s)) return NextResponse.json({ error: "本文 (JSON) の slips を読み取れません" }, { status: 400 });
  const slips = list as SalesSlip[];
  const db0 = await syncDb();
  const plan = planSlipTax(db0, slips);
  if (url.searchParams.get("csv") === "1") return new NextResponse(slipTaxCsv(db0, plan), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  const years: Record<string, { n: number; net: number }> = {};
  for (const r of plan.rows) {
    const y = (years[r.date.slice(0, 4)] ??= { n: 0, net: 0 });
    y.n++;
    y.net += r.after - r.before;
  }
  const summary = { slips: slips.length, rows: plan.rows.length, net: plan.rows.reduce((a, r) => a + r.after - r.before, 0), years, same: plan.same, undecided: plan.undecided, ledger: plan.ledger, missing: plan.missing, left: plan.left.slice(0, 200), leftCount: plan.left.length };
  if (url.searchParams.get("apply") !== "1" || !plan.rows.length) return NextResponse.json({ ok: true, applied: false, ...summary });
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 2000, 1), 5000);
  const result = await mutate((db) => applySlipTax(db, slips, { now: nowIso(), limit, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

/** コンパスの最終の売上明細の取込 (お客様のご連絡 2026-12-03) */
async function salesCutoverFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { slips?: unknown; previous?: unknown; stores?: unknown; customers?: unknown } | null;
  const read = (v: unknown): SalesSlip[] | null => {
    if (!Array.isArray(v) || v.length > 20000) return null;
    const list = v.map(normalizeSlip);
    return list.some((s) => !s) ? null : (list as SalesSlip[]);
  };
  const slips = read(body?.slips);
  const previous = read(body?.previous);
  const record = (v: unknown) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === "string")) : {}) as Record<string, string>;
  if (!slips || !previous) return NextResponse.json({ error: "本文 (JSON) の slips・previous を読み取れません" }, { status: 400 });
  const input: CutoverInput = { slips, previous, stores: record(body?.stores), customers: record(body?.customers) };
  const db0 = await syncDb();
  const bad = [...Object.values(input.stores ?? {}).filter((x) => !db0.stores.some((s) => s.id === x)), ...Object.values(input.customers ?? {}).filter((x) => !db0.customers.some((c) => c.id === x))];
  if (bad.length) return NextResponse.json({ error: `店舗・お客様が見つかりません: ${bad.join("、")}` }, { status: 400 });
  const plan = planCutover(db0, input);
  if (url.searchParams.get("csv") === "1") return new NextResponse(cutoverCsv(db0, plan), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  const sum = (list: { gross: number }[]) => list.reduce((a, x) => a + x.gross, 0);
  const summary = {
    slips: slips.length,
    same: plan.same,
    before: plan.before.length,
    links: plan.links.length,
    linksAmount: sum(plan.links),
    creates: plan.creates.length,
    createsAmount: plan.creates.reduce((a, x) => a + x.total, 0),
    newCustomers: new Set(plan.creates.filter((x) => !x.customerId).map((x) => x.code)).size,
    promote: plan.creates.filter((x) => x.promote).length,
    orderFixes: plan.orderFixes.length,
    amountFixes: plan.orderFixes.filter((x) => x.amount).length,
    notesOnly: plan.notesOnly,
    customerFixes: plan.customerFixes.length,
    left: plan.left,
    customers: db0.customers.length,
    orders: db0.orders.length,
  };
  const nothing = !plan.links.length && !plan.creates.length && !plan.orderFixes.length && !plan.notesOnly && !plan.customerFixes.length;
  if (url.searchParams.get("apply") !== "1" || nothing) return NextResponse.json({ ok: true, applied: false, ...summary });
  const result = await mutate((db) => applyCutover(db, input, { now: nowIso(), userId: SYSTEM_USER, newId, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

/** FAX 番号の欄に入っていた携帯電話番号を携帯電話として登録し直す (お客様のご連絡 2026-12-03「■3」) */
async function faxMobileFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { hints?: Record<string, FaxMobileHint> } | null;
  const hints = body?.hints && typeof body.hints === "object" ? body.hints : {};
  const plan = planFaxMobile(await syncDb(), hints);
  const list = plan.map((f) => ({ code: f.code, name: f.name, number: f.number, how: f.how, relation: f.relation, contactName: f.contactName, note: f.note }));
  if (url.searchParams.get("apply") !== "1" || !plan.length) return NextResponse.json({ ok: true, applied: false, count: plan.length, list });
  const count = await mutate((db) => applyFaxMobile(db, planFaxMobile(db, hints), { now: nowIso(), newId, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ok: true, applied: true, count, list, at: nowIso() });
}

/** 顧客の FAX 番号の欄への移し替え (お客様のご要望 2026-12-13「■5」) */
async function customerFaxFix(url: URL) {
  const compass = url.searchParams.get("compass") === "1";
  const plan = planCustomerFax((await syncDb()).customers, { compass });
  const list = plan.map((f) => ({ code: f.code, name: f.name, fax: f.fax, from: f.from, samePhone: f.samePhone ?? false }));
  const summary = { total: plan.length, contact: plan.filter((f) => f.from === "contact").length, compass: plan.filter((f) => f.from === "compass").length, samePhone: plan.filter((f) => f.samePhone).length };
  if (url.searchParams.get("apply") !== "1" || !plan.length) return NextResponse.json({ ok: true, applied: false, ...summary, list });
  const count = await mutate((db) => applyCustomerFax(db.customers, planCustomerFax(db.customers, { compass }), { now: nowIso(), audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ok: true, applied: true, count, ...summary, at: nowIso() });
}

/** 手で記帳した現金の入金の行を、入金の記録につなぐ (お客様のご連絡 2026-12-03「■1」) */
async function cashLinkFix(url: URL) {
  const input: CashLinkInput = { invoice: url.searchParams.get("invoice") ?? "", cashLine: url.searchParams.get("cash") ?? "" };
  const plan = planCashLink(await syncDb(), input);
  if (url.searchParams.get("apply") !== "1" || !plan.ok) return NextResponse.json({ ...plan, applied: false });
  const done = await mutate((db) => applyCashLink(db, input, { now: nowIso(), audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  return NextResponse.json({ ...done, applied: done.ok, at: nowIso() });
}

/** 法人の顧客の先方の担当者への移行 (お客様のご要望 2026-12-03) */
async function customerPersonsFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as PersonMigrateSpec | null;
  if (!spec || typeof spec !== "object") return NextResponse.json({ error: "本文 (JSON) を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  // 確認は写しに対して (変える表だけ写す)
  const copy = { ...db0, customers: structuredClone(db0.customers), inquiries: structuredClone(db0.inquiries), quotes: structuredClone(db0.quotes), orders: db0.orders.map((o) => ({ ...o })) } as Database;
  const plan = applyPersonMigrate(copy, spec, { now: nowIso(), newId });
  if (url.searchParams.get("csv") === "1") return new NextResponse(personMigrateCsv(plan), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  const { rows, ...summary } = plan;
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, total: rows.length, ...summary });
  const done = await mutate((db) => applyPersonMigrate(db, spec, { now: nowIso(), newId, audit: (e) => addAudit(db, { userId: SYSTEM_USER, ...e }) }));
  const { rows: doneRows, ...result } = done;
  return NextResponse.json({ ok: true, applied: true, total: doneRows.length, ...result, at: nowIso() });
}

/** 仕入先のマスター登録 (お客様のご回答 2026-12-04) */
async function supplierMasterFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as SupplierMasterSpec | null;
  if (!spec || typeof spec !== "object" || !spec.file || !Array.isArray(spec.file.suppliers)) return NextResponse.json({ error: "本文 (JSON) の file を送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const plan = planSupplierMaster(await syncDb(), spec, today);
  const count = (a: string) => plan.rows.filter((r) => r.action === a).length;
  const summary = {
    suppliers: plan.rows.length,
    create: count("create"),
    fill: count("fill"),
    same: count("same"),
    extra: plan.extra,
    book: { payable: plan.rows.filter((r) => r.bookAs === "payable").length, accrued: plan.rows.filter((r) => r.bookAs === "accrued").length },
    problems: plan.problems,
    rows: plan.rows,
  };
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...summary });
  const result = await mutate((db) => {
    const now = nowIso();
    const mp = planSupplierMaster(db, spec, today);
    const w = applySupplierMaster(db, mp, spec, () => newId("sup"), now);
    for (const s of w.created) addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `${SUPPLIER_KIND_LABEL[s.kind ?? "supplier"]}を登録 (${s.name}${s.payProfile?.code ? ` / 取引先コード ${s.payProfile.code}` : ""} / 従来の買掛一覧・支払予定表・買掛支払管理の表とお客様のご回答 2026-12-04 から)`, storeId: "hq" });
    for (const f of w.filled) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: f.supplier.id, entityLabel: f.supplier.name, summary: `従来の表から空の項目を入れました (${f.fills.join("・")})`, storeId: "hq" });
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "data", entityId: "supplier-master", entityLabel: "仕入先のマスター登録", summary: `仕入先を ${w.created.length} 社登録・${w.filled.length} 社に空の項目を入れました`, storeId: "hq" });
    return { created: w.created.length, filled: w.filled.length };
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

/** 仕入先の連絡先 (FAX・電話・登録番号・住所・先方の担当者) を請求書から入れる (本文 = { suppliers, ownNumbers }。src/lib/payables/supplier-contacts.ts) */
/**
 * 店舗の FAX 番号 (お客様のご連絡 2026-12-08「■8」の表。受信 FAX の店舗の判別・送信元の番号)。
 * 本文 = { lines: "店舗, FAX 番号" の行 (文字列) }。番号はコードに書かない。既定は確認だけ、apply=1 で保存 (変更履歴)
 */
async function faxLinesFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { lines?: unknown } | null;
  const text = Array.isArray(body?.lines) ? body!.lines.map(String).join("\n") : typeof body?.lines === "string" ? body.lines : "";
  if (!text.trim()) return NextResponse.json({ error: "本文 (JSON) の lines (「店舗, FAX 番号」の行) を送ってください" }, { status: 400 });
  const db = await syncDb();
  const parsed = parseFaxLines(text, db.stores);
  const before = faxLines(db).map((l) => ({ store: l.storeId, number: lineLabel(l) }));
  const after = parsed.lines.map((l) => ({ store: l.storeId, number: lineLabel(l) }));
  if (url.searchParams.get("apply") !== "1" || parsed.errors.length) return NextResponse.json({ ok: !parsed.errors.length, applied: false, before, after, problems: parsed.errors });
  const result = await writeFaxLines(SYSTEM_USER, parsed.lines);
  return NextResponse.json({ ok: true, applied: true, before, after, result, at: nowIso() });
}

async function supplierContactsFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as SupplierContactsSpec | null;
  if (!spec || typeof spec !== "object" || !Array.isArray(spec.suppliers) || (!spec.suppliers.length && !(Array.isArray(spec.create) && spec.create.length)))
    return NextResponse.json({ error: "本文 (JSON) の suppliers か create を送ってください" }, { status: 400 });
  const plan = planSupplierContacts(await syncDb(), spec);
  const summary = {
    suppliers: plan.rows.length,
    fill: plan.rows.filter((r) => r.fills.length || r.replaces.length || r.noteAdd || r.noteDrops.length || r.category || r.bankFeeBearer).length,
    fields: plan.rows.reduce((a, r) => a + r.fills.length + r.replaces.length + (r.category ? 1 : 0) + (r.bankFeeBearer ? 1 : 0), 0),
    replaces: plan.rows.filter((r) => r.replaces.length).map((r) => ({ supplier: r.name ?? r.supplier, replaces: r.replaces })),
    differs: plan.rows.filter((r) => r.differs.length).map((r) => ({ supplier: r.name ?? r.supplier, differs: r.differs })),
    created: plan.created.map((c) => ({ name: c.name, action: c.action, supplierId: c.supplierId })),
    problems: plan.problems,
    rows: plan.rows,
    newSuppliers: plan.created,
  };
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...summary });
  const result = await mutate((db) => {
    const now = nowIso();
    const mp = planSupplierContacts(db, spec);
    if (mp.problems.length) return { filled: 0, created: 0, problems: mp.problems };
    const made = applyNewSuppliers(db, mp, () => newId("sup"), now);
    for (const s of made) {
      const src = mp.created.find((c) => c.name === s.name)?.source ?? "";
      addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `${s.kind === "partner" ? "協力業者" : "仕入先"}を登録 (${s.name}・お客様のご依頼。${src})`, storeId: "hq" });
    }
    const w = applySupplierContacts(db, mp, now);
    for (const f of w) {
      const what = f.changes.map((c) => (c.field === "notes" ? "メモ" : c.field === "category" ? `科目 ${c.before} → ${c.after}` : c.field === "payProfile.bankFeeBearer" ? `銀行の登録の手数料区分 ${c.before ?? ""} → ${c.after}` : `${CONTACT_FIELD_LABEL[c.field as keyof typeof CONTACT_FIELD_LABEL]} ${c.before ? `${c.before} → ` : ""}${c.after}`)).join("・");
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: f.supplier.id, entityLabel: f.supplier.name, summary: `お預かりした資料から連絡先を登録 (${f.row.source}: ${what})`, storeId: "hq", changes: f.changes });
    }
    if (w.length || made.length)
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "data", entityId: "supplier-contacts", entityLabel: "仕入先の連絡先の登録", summary: `お預かりした資料から ${w.length} 社の FAX・電話・登録番号などを登録し、${made.length} 社を新しく登録しました`, storeId: "hq" });
    return { filled: w.length, created: made.length, problems: [] as string[] };
  });
  if (result.problems.length) return NextResponse.json({ ok: false, applied: false, ...summary, problems: result.problems });
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

/** 仕入先の正式名称を請求書の発行元から入れる (本文 = { names }・任意。src/lib/supplier-formal.ts) */
async function supplierFormalNamesFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { names?: Record<string, string> } | null;
  const given = body?.names && typeof body.names === "object" ? Object.fromEntries(Object.entries(body.names).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v).slice(0, 120)])) : {};
  const plan = planFormalNames(await syncDb(), given);
  const write = plan.filter((r) => r.next);
  const summary = { suppliers: plan.length, write: write.length, rows: plan };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...summary });
  const n = await mutate((db) => {
    const now = nowIso();
    let done = 0;
    for (const r of planFormalNames(db, given)) {
      if (!r.next) continue;
      const s = db.suppliers.find((x) => x.id === r.supplierId);
      if (!s) continue;
      const before = s.formalName;
      s.formalName = r.next;
      s.updatedAt = now;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `正式名称を登録 (${r.how === "given" ? "お客様のご確認" : "届いた請求書の発行元"}: ${r.next})`, storeId: "hq", changes: [{ field: "formalName", before: before ?? null, after: r.next }] });
      done++;
    }
    return done;
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, written: n, at: nowIso() });
}

/** 買掛一覧から仕入先ごとの請求書の振り分けの行を登録 (本文 = { name, file (base64) }。src/lib/bills/bill-rows.ts) */
async function billRowsFix(url: URL, req: Request) {
  const body0 = (await req.json().catch(() => null)) as { name?: string; file?: string; files?: { name?: string; file?: string }[] } | null;
  // files = 買掛一覧と買掛支払管理など何個でも (行を合わせる。お客様のご指示 2026-12-18「■2」)。以前の { name, file } も受ける
  const list = (body0?.files?.length ? body0.files : body0?.file ? [{ name: body0.name, file: body0.file }] : []).filter((f) => f.file);
  if (!list.length) return NextResponse.json({ error: "本文 (JSON) の files: [{ name, file (.xlsx の base64) }] を送ってください" }, { status: 400 });
  const body = { name: list.map((f) => f.name ?? "買掛一覧.xlsx").join("・") };
  const read = list.map((f) => readTakeoverXlsx([{ name: f.name ?? "買掛一覧.xlsx", bytes: new Uint8Array(Buffer.from(f.file!, "base64")) }]));
  const table = { lines: read.flatMap((t) => t.lines), ledgerSheet: read.map((t) => t.ledgerSheet).filter(Boolean).join("・"), problems: read.flatMap((t) => t.problems) };
  if (!table.lines.length) return NextResponse.json({ error: "買掛一覧の「仕入先 × 店舗 × 科目」の行が見つかりません", problems: table.problems }, { status: 400 });
  const label = (db: Database, rows: SupplierBillRow[]) => rows.map((r) => `${billRowLabel(db, r)} ${r.account}`).join(" / ");
  const db0 = await syncDb();
  const plan = planBillRows(db0, table.lines, PURCHASE_ACCOUNTS);
  const summary = { sheet: table.ledgerSheet, lines: table.lines.length, suppliers: plan.suppliers.map((x) => ({ supplier: x.name, before: label(db0, x.before), after: label(db0, x.rows) })), unmatched: plan.unmatched, badAccounts: plan.badAccounts };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...summary });
  const written = await mutate((db) => {
    const p = planBillRows(db, table.lines, PURCHASE_ACCOUNTS);
    const ids = applyBillRows(db, p.suppliers, nowIso());
    for (const id of ids) {
      const x = p.suppliers.find((y) => y.supplierId === id)!;
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: id, entityLabel: x.name, summary: `買掛一覧 (${body.name ?? ""}${table.ledgerSheet ? ` / ${table.ledgerSheet}` : ""}) から請求書の振り分けの行を登録`, storeId: "hq", changes: [{ field: "billRows", before: label(db, x.before) || "(なし)", after: label(db, x.rows) }] });
    }
    return ids.length;
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, written, at: nowIso() });
}

/** 請求書の受信箱の自動登録の確かめ (既定は確認だけ。apply=1 で条件を満たす請求書を登録。src/lib/bills/auto.ts) */
async function billAutoFix(url: URL) {
  const db0 = await syncDb();
  const today = toDateKey(new Date());
  const pending = billDocs(db0).filter((d) => billState(d) === "review");
  const rows = pending.map((d) => {
    const c = checkBillAuto(db0, d, today);
    return { doc: d.id, file: d.fileName, supplier: db0.suppliers.find((s) => s.id === billMeta(d)?.supplierId)?.name, ok: c.ok, reasons: c.reasons, allocation: c.alloc?.reason, amount: c.draft?.amount, splits: c.draft?.splits ?? (c.draft ? [{ storeId: c.draft.storeId, account: c.draft.account, amount: c.draft.amount }] : undefined) };
  });
  const summary = { pending: pending.length, ready: rows.filter((r) => r.ok).length, rows };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...summary });
  const r = await mutate((db) => registerReadyBills(db, pending.map((d) => d.id), SYSTEM_ACTOR, nowIso(), today, { approve: billAutoSettings(db).approve, via: "bulk" }));
  return NextResponse.json({ ok: true, applied: true, ...summary, registered: r.registered.map((x) => ({ doc: x.docId, purchase: x.purchase.number, approved: x.approved })), at: nowIso() });
}

/** PayPay・カードの照合の初めの設定: 決済会社の店舗の対応と、お預かりした明細の取込 (本文 = { stores, files }。src/lib/cashless/setup.ts) */
async function cashlessSetupFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as CashlessSetupSpec | null;
  if (!spec || typeof spec !== "object" || (!Array.isArray(spec.files) && !Array.isArray(spec.stores) && !spec.rates)) return NextResponse.json({ error: "本文 (JSON) の stores・files・rates のどれかを送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const plan = planCashlessSetup(await syncDb(), spec, today);
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...plan });
  const result = await applyCashlessSetup(spec, SYSTEM_USER, today);
  return NextResponse.json({ ok: true, applied: true, ...plan, result: { stores: result.stores, summary: result.outcome?.summary, states: result.states }, at: nowIso() });
}

/**
 * 以前の売掛残高の引き継ぎ (コンパスの売掛一覧の CSV。お客様のご依頼 2026-12-05)。本文 { file: base64, month? }。
 * 確認 (計画・確かめること) → csv=1 (お客様への報告の一覧) → apply=1 (書く)。何度でも同じ (行の ID・回収の記録は残す)
 */
async function arOpeningFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { file?: unknown; month?: unknown } | null;
  if (typeof body?.file !== "string" || !body.file) return NextResponse.json({ error: "本文 (JSON) の file (CSV の base64) を送ってください" }, { status: 400 });
  const bytes = new Uint8Array(Buffer.from(body.file, "base64"));
  if (!bytes.length || bytes.length > 4 * 1024 * 1024) return NextResponse.json({ error: "CSV が空か、大きすぎます (4 MB まで)" }, { status: 400 });
  const month = typeof body.month === "string" ? body.month : undefined;
  const apply = url.searchParams.get("apply") === "1";
  const r = await importCompassAr(bytes, { month, userId: SYSTEM_USER, apply });
  if (r.error || !r.plan) return NextResponse.json({ ok: false, applied: false, error: r.error }, { status: 400 });
  const plan = r.plan;
  if (url.searchParams.get("csv") === "1") {
    const names = new Map((await syncDb()).stores.map((s) => [s.id, s.name]));
    return new NextResponse(toCsv(planCsvRows(plan, (id) => (id ? (names.get(id) ?? id) : ""))), { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  }
  return NextResponse.json({
    ok: !plan.problems.length,
    applied: r.applied,
    rowCount: r.rowCount,
    month: plan.month,
    totals: plan.totals,
    parsedTotal: plan.parsedTotal,
    fileTotal: plan.fileTotal,
    rows: plan.rows.length,
    linked: plan.linked,
    problems: plan.problems,
    checkCount: plan.checkCount,
    shared: plan.rows.filter((x) => x.systemShare).map((x) => ({ code: x.compass.code, name: x.compass.name, balance: x.compass.amount, systemShare: x.systemShare, opening: x.opening })),
    waiting: plan.rows.filter((x) => x.waiting.length).map((x) => ({ code: x.compass.code, name: x.compass.name, waiting: x.waiting.map((w) => ({ kind: w.kind, amount: w.amount, by: w.by, txns: w.txns.length })) })),
    checks: plan.rows.filter((x) => x.checks.length).map((x) => ({ code: x.compass.code, name: x.compass.name, customer: x.customerName ?? "", checks: x.checks })),
    unassigned: plan.unassigned,
    systemOnly: plan.systemOnly,
    at: nowIso(),
  });
}

/**
 * 手で登録する振替伝票 (以前のシステムで入金処理した商品券の使用。従来の現金出納帳の商品券の行から)。本文 { slips: [{ date, storeId, voucher, face, sold?, premiumWait?, customer, memo? }] }。
 * 確認 → apply=1。同じ内容 (日付・店舗・お客様・額面) は 1 件 (何度でも同じ)
 */
async function manualSlipsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { slips?: unknown } | null;
  if (!Array.isArray(body?.slips) || !body.slips.length || body.slips.length > 300) return NextResponse.json({ error: "本文 (JSON) の slips (1〜300 件) を送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const db0 = await syncDb();
  const plan = (body.slips as Record<string, unknown>[]).map((x, i) => {
    const voucher = x.voucher === "external" ? ("external" as const) : ("own" as const);
    const slip = { date: String(x.date ?? ""), storeId: String(x.storeId ?? ""), voucher, face: Number(x.face), ...(voucher === "own" && x.sold !== undefined && x.sold !== null && x.sold !== "" ? { sold: Number(x.sold) } : {}), ...(voucher === "own" && x.premiumWait === true ? { premiumWait: true } : {}), customer: String(x.customer ?? "").slice(0, 60), ...(typeof x.memo === "string" && x.memo ? { memo: x.memo.slice(0, 60) } : {}) };
    const id = `msl_${createHash("sha1").update(`${slip.date}|${slip.storeId}|${slip.customer}|${slip.face}`).digest("hex").slice(0, 16)}`;
    const error = manualSlipError(slip, db0.stores, today);
    const exists = manualSlipsOf(db0.settings, slip.date.slice(0, 7)).some((m) => m.id === id);
    return { i, id, slip, error, exists };
  });
  const errors = plan.filter((p) => p.error).map((p) => ({ i: p.i, error: p.error }));
  const add = plan.filter((p) => !p.error && !p.exists);
  const summary = { count: plan.length, add: add.length, exists: plan.filter((p) => p.exists).length, errors, total: add.reduce((a, p) => a + p.slip.face, 0) };
  if (url.searchParams.get("apply") !== "1" || errors.length || !add.length) return NextResponse.json({ ok: !errors.length, applied: false, ...summary, slips: add.map((p) => p.slip) });
  await mutate((db) => {
    const now = nowIso();
    const months = new Map<string, ManualSlip[]>();
    for (const p of add) {
      const m = p.slip.date.slice(0, 7);
      const list = months.get(m) ?? manualSlipsOf(db.settings, m);
      if (!list.some((x) => x.id === p.id)) list.push({ id: p.id, ...p.slip, by: SYSTEM_USER, at: now });
      months.set(m, list);
    }
    for (const [m, list] of months) {
      const id = `${MANUAL_SLIP_PREFIX}${m}`;
      const row = db.settings.find((x) => x.id === id);
      if (row) Object.assign(row, { value: { list }, updatedBy: SYSTEM_USER, updatedAt: now });
      else db.settings.push({ id, value: { list } as unknown as Record<string, unknown>, updatedBy: SYSTEM_USER, updatedAt: now });
      addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "accounting", entityId: id, entityLabel: "振替伝票 (手で登録)", summary: `以前のシステムで入金処理した商品券の使用の振替伝票を登録 (${m} · ${add.filter((p) => p.slip.date.startsWith(m)).length} 件)`, changes: [{ field: "manualSlips", before: "", after: add.filter((p) => p.slip.date.startsWith(m)).map((p) => `${p.slip.date} ${p.slip.customer} ${p.slip.face}`).join("・").slice(0, 1500) }] });
    }
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, at: nowIso() });
}

/** 銀行の口座の登録と入出金明細の取込 (画面の「口座」「明細の取込」と同じ処理。確認 → apply=1、何度でも同じ。照合はしない) */
async function bankSetupFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as BankSetupSpec | null;
  if (!spec || typeof spec !== "object" || (!Array.isArray(spec.files) && !Array.isArray(spec.accounts))) return NextResponse.json({ error: "本文 (JSON) の accounts か files を送ってください" }, { status: 400 });
  const today = toDateKey(new Date());
  const plan = await planBankSetup(await syncDb(), spec, today);
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...plan });
  try {
    const result = await applyBankSetup(spec, SYSTEM_USER, today);
    return NextResponse.json({ ok: !result.files.some((f) => f.error), applied: true, ...plan, result, at: nowIso() });
  } catch (e) {
    if (e instanceof BankSetupError) return NextResponse.json({ ok: false, applied: false, error: e.message }, { status: 409 });
    throw e;
  }
}

/** 畳の材料原価の自動計算の設定 (お客様の決定 2026-12-05: 11 月から移行した受注も明細で自動計算・ミニ畳などの決まった原価) */
async function tatamiDefaultsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "本文 (JSON) を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const { patch, errors: readErrors } = tatamiDefaultsPatchFromJson(db0, body);
  const next = nextTatamiDefaults(db0, patch);
  const errors = [...readErrors, ...next.errors];
  const month = url.searchParams.get("month") || migratedFromOf(next.value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return NextResponse.json({ error: "month は YYYY-MM で指定してください" }, { status: 400 });
  const changes = errors.length ? [] : tatamiDefaultsChanges(db0, next.before, next.value);
  const summary = { errors, changes, month, preview: errors.length ? undefined : tatamiDefaultsPreview(db0, next.value, month) };
  if (url.searchParams.get("apply") !== "1" || errors.length || !changes.length) return NextResponse.json({ ok: !errors.length, applied: false, ...summary });
  let saved: ReturnType<typeof saveTatamiDefaults> | undefined;
  await mutate((db) => {
    saved = saveTatamiDefaults(db, patch, SYSTEM_USER, nowIso());
  });
  return NextResponse.json({ ok: !saved?.errors.length, applied: Boolean(saved?.changed), ...summary, errors: saved?.errors ?? [], at: nowIso() });
}

/** 材料移動の品目と単価 (お客様のご回答 2026-12-04) */
async function materialItemsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
  if (typeof body?.text !== "string" || !body.text.trim()) return NextResponse.json({ error: "本文 (JSON) の text を送ってください" }, { status: 400 });
  const { items, bad } = parseMaterialItems(body.text.slice(0, 20_000));
  const db0 = await syncDb();
  const before = materialItems(db0.settings);
  const same = JSON.stringify(before) === JSON.stringify(items);
  const summary = { items, bad, before: before.length, same };
  if (url.searchParams.get("apply") !== "1" || bad.length || !items.length || items.length > 100 || same) return NextResponse.json({ ok: !bad.length && items.length > 0 && items.length <= 100, applied: false, ...summary });
  await mutate((db) => {
    const prev = materialItems(db.settings);
    const now = nowIso();
    const row = db.settings.find((s) => s.id === MATERIAL_ITEMS_ID);
    if (row) Object.assign(row, { value: { items }, updatedBy: SYSTEM_USER, updatedAt: now });
    else db.settings.push({ id: MATERIAL_ITEMS_ID, value: { items }, updatedBy: SYSTEM_USER, updatedAt: now });
    const text = (l: typeof items) => l.map((x) => `${x.name} ${x.price}`.trim()).join("・").slice(0, 1500) || "(なし)";
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "accounting", entityId: MATERIAL_ITEMS_ID, entityLabel: "材料移動の品目と単価", summary: `材料移動の品目と単価の一覧を登録 (${prev.length} → ${items.length} 品目。お客様の材料移動の表の 2026 年 11 月分から)`, changes: [{ field: "materialItems", before: text(prev), after: text(items) }] });
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, at: nowIso() });
}

/** コンパスと新システムの売上の照合のデータ (お客様のご要望 2026-12-04) */
async function compassCheckFix(url: URL, req: Request) {
  const db0 = await syncDb();
  const names = new Map(db0.stores.map((s) => [s.id, s.name]));
  if (url.searchParams.get("xlsx") === "1") {
    const saved = await readCompassData();
    if (!saved) return NextResponse.json({ error: "コンパスの売上のデータが保存されていません" }, { status: 404 });
    const buf = writeXlsx(compassCheckSheets(compassCheck(db0, saved), (id) => names.get(id) ?? id));
    return new NextResponse(new Uint8Array(buf), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
  }
  const data = normalizeCompassData(await req.json().catch(() => null));
  if (!data) return NextResponse.json({ error: "本文 (JSON) の slips・monthly を読み取れません" }, { status: 400 });
  const check = compassCheck(db0, data);
  const summary = {
    slips: data.slips.length,
    monthly: data.monthly.length,
    totals: { system: check.totals.system, compass: check.totals.compass, diff: check.totals.diff, reasons: check.totals.reasons },
    years: check.years.map((y) => ({ label: y.label, system: y.system, compass: y.compass, diff: y.diff, reasons: y.reasons })),
    details: check.details.length,
    taxGuessed: check.taxGuessed,
    period: check.period,
  };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...summary });
  const now = nowIso();
  await saveCompassData(data, now);
  await mutate((db) => {
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "data", entityId: "compass_check", entityLabel: "コンパスとの売上の照合", summary: `コンパスの売上のデータを保存 (伝票 ${data.slips.length} 枚・月の集計 ${data.monthly.length} か月${data.source ? ` / ${data.source}` : ""})`, storeId: "hq" });
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, at: now });
}

/** 誤って別のお客様に紐付けた問い合わせを正しいお客様へ移す (お客様のご連絡 2026-12-04「■7」。本文 = spec。src/lib/inquiry-rehome.ts) */
async function inquiryRehomeFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as InquiryRehomeSpec | null;
  if (!spec || typeof spec !== "object" || !spec.from || !Array.isArray(spec.inquiries) || !spec.customer) return NextResponse.json({ error: "本文 (JSON) の from・inquiries・customer を送ってください" }, { status: 400 });
  const plan = planInquiryRehome(await syncDb(), spec);
  if (url.searchParams.get("apply") !== "1" || !plan.ok) return NextResponse.json({ ...plan, applied: false });
  const done = await mutate((db) => applyInquiryRehome(db, spec));
  return NextResponse.json({ ...done, applied: done.ok, at: nowIso() });
}

/**
 * 届いたメールを今の見分け方で請求書・Web の請求書のお知らせとして見直す (src/lib/bills/rescan.ts)。
 * ?since=YYYY-MM-DD[&until=YYYY-MM-DD] = 一覧 → &apply=1 で入れる (&keys=mail_1_2,mail_1_3 で選んだメールだけ)。記録済みのメールは入れない
 */
async function billMailRescanFix(url: URL) {
  const since = url.searchParams.get("since") ?? "";
  const until = url.searchParams.get("until") ?? undefined;
  if (!isDateKey(since) || (until && !isDateKey(until))) return NextResponse.json({ error: "since (YYYY-MM-DD) を指定してください" }, { status: 400 });
  const only = (url.searchParams.get("keys") ?? "").split(",").map((x) => x.trim()).filter((x) => /^mail_\d+_\d+$/.test(x));
  const r = await rescanBillMails({ since, until, apply: url.searchParams.get("apply") === "1", ...(only.length ? { only } : {}) });
  return NextResponse.json(r, { status: r.ok ? 200 : 500 });
}

/**
 * 受信箱の請求書を今の読み方で読み直す (src/lib/bills/reread.ts)。登録済み・破棄した請求書の元は読み直さない。
 * ?since=YYYY-MM-DD[&until=] か ?ids=doc_…,doc_… = 一覧 → &apply=1 で読み直す (応答のあと 3 通ずつ)
 */
async function billRereadFix(url: URL) {
  const since = url.searchParams.get("since") ?? "";
  const until = url.searchParams.get("until") ?? undefined;
  const ids = (url.searchParams.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!ids.length && (!isDateKey(since) || (until && !isDateKey(until)))) return NextResponse.json({ error: "since (YYYY-MM-DD) か ids を指定してください" }, { status: 400 });
  const r = await rereadBills({ since: since || "0000-00-00", until, ...(ids.length ? { ids } : {}), apply: url.searchParams.get("apply") === "1", userId: "system" });
  return NextResponse.json({ ok: !r.errors.length, ...r });
}
