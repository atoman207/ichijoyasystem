import { CATEGORY_LABEL, CHANNEL_LABEL, EXPENSE_METHOD_LABEL, BILLING_SEND_LABEL, BILL_CYCLE_LABEL, BILL_VIA_LABEL, BOOK_AS_LABEL, PAY_PLAN_SECTION_LABEL, PURCHASE_PAY_METHOD_LABEL, ROLE_LABEL, SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { MEDIA_LABEL } from "@/lib/media";
import { handoverText } from "@/lib/handover";
import { roomsText } from "@/lib/tatami-spec";

/**
 * 変更履歴 (監査ログ) の項目名と値の表示
 * ------------------------------------------------------------
 * 監査ログの changes は項目のフィールド名 (英字) で保存する。画面と CSV ではここで日本語にする。
 * 対象 (entity) ごとの名前を優先し、なければ共通の名前、それもなければフィールド名のまま出す
 */

const COMMON: Record<string, string> = {
  name: "名前",
  kana: "フリガナ",
  phone: "電話",
  email: "メール",
  postalCode: "郵便番号",
  address: "住所",
  title: "件名",
  brand: "請求書に明記する事業名",
  brands: "事業名",
  persons: "先方の担当者",
  customerPersonId: "先方の担当者",
  mergeInto: "まとめ先",
  deletedRecord: "削除の前の登録内容",
  notes: "備考",
  note: "備考",
  description: "内容",
  storeId: "担当店舗",
  status: "状態",
  amount: "金額",
  total: "合計",
  taxAmount: "消費税",
  date: "日付",
  dueDate: "期限",
  category: "種別",
  memo: "メモ",
  attachment: "写真・資料",
  fileName: "写真・資料のファイル名",
  caption: "写真・資料のメモ",
  rotation: "写真の向き (大きさ)",
  attachmentFolder: "写真・資料のフォルダ",
};

const BY_ENTITY: Record<string, Record<string, string>> = {
  customer: { representative: "代表者", fax: "FAX 番号", name: "氏名", kana: "フリガナ", type: "顧客区分", lineId: "LINE ID", area: "地区", assignedUserId: "担当者", preferredChannel: "希望連絡手段", tags: "タグ", notes: "メモ", contacts: "ほかの連絡先", tradeStopped: "取引停止", tradeStopNote: "取引停止の理由", "billingTerms.batch": "まとめ請求", "billingTerms.closingDay": "請求の締め日", "billingTerms.payMonthOffset": "支払期限の月", "billingTerms.payDay": "支払期限の日", "billingTerms.note": "請求のメモ", "billingTerms.every5": "5 日ごとの締め", "billingTerms.sendBy": "請求の方法", "billingTerms.sendTo": "請求書の送り先", "billingTerms.sendMemo": "専用の請求書の手順", "billingTerms.duesRate": "差し引かれる会費の率 (%)", "billingTerms.prepay": "前払いのお取引先", mergeInto: "統合先のお客様", mergedFrom: "統合したお客様", deletedRecord: "削除の前の登録内容" },
  inquiry: { siteAddress: "施工現場の住所", contactName: "お客様名", contactPhone: "電話", channel: "受付経路", summary: "要件", detail: "詳細", assignedUserId: "担当者", nextAction: "次の対応", nextActionDue: "次の対応の期限", receivedAt: "受付日時", customerId: "顧客", media: "媒体 (当社を知ったきっかけ)", promotionId: "きっかけの販促", addKind: "追加の内容 (note = 連絡・注意事項 / change = 施工内容の変更 / schedule = 日程の変更 / extra = 別の日の追加工事)", inquiryOnly: "問い合わせのみ・対応済み (未対応に含めない)", scheduleHold: "日程未定 (お客様都合)" },
  quote: { copiedFrom: "複製元の見積", total: "見積金額 (税込)", title: "件名", items: "明細", validUntil: "有効期限", workDetails: "施工内容", siteAddress: "施工場所", receiptName: "領収書の宛名", tatamiRooms: "畳の仕様 (部屋ごと)", tatamiMaterials: "畳の材料 (縁の品番・畳床)" },
  order: { "workStaff.survey": "作業の担当 (見積)", "workStaff.pickup": "作業の担当 (引取)", "workStaff.delivery": "作業の担当 (納品)", "workStaff.install": "作業の担当 (施工)", posting: "ポスティング", total: "契約金額 (税込)", contractDate: "契約日", siteAddress: "施工場所 (現場住所)", receiptName: "領収書の宛名", workDetails: "施工内容", scheduledStart: "施工開始日", scheduledEnd: "施工終了日", workerIds: "施工担当", billing: "請求書の発行", plannedPayment: "入金の予定方法", receiptWanted: "領収書の発行", specStatus: "仕様", scheduleStatus: "工事日程", completedAt: "施工完了日", salesDate: "売上日 (売上計上日)", handovers: "引取・納品の日程", tatamiRooms: "畳の仕様 (部屋ごと)" },
  invoice: { dueDate: "支払期限", expectedDate: "入金予定日", expectedAmount: "入金予定額", expectedNote: "入金予定のメモ", title: "件名", notes: "備考", orderIds: "対象の案件", periodFrom: "締めの期間 (から)", periodTo: "締め日" },
  expense: { vendor: "支払先", date: "日付", amount: "金額 (税込)", taxAmount: "うち消費税", account: "勘定科目", paymentMethod: "支払方法", description: "内容・用途", cashStoreId: "現金で精算する店舗" },
  purchase: { supplierId: "仕入先", invoiceDate: "請求日", dueDate: "支払期限", scheduledPayDate: "支払予定日", amount: "金額 (税込)", taxAmount: "うち消費税", account: "勘定科目", items: "仕入内容", orderId: "案件", supplierInvoiceNo: "請求書番号", payMethod: "支払方法", payReference: "支払の記録", bookAs: "計上の区分", splits: "店舗・科目の内訳", paidAt: "支払日", allocPending: "店舗・科目の振り分け", status: "状態" },
  ai: { question: "質問", answer: "回答", disabled: "無効" },
  knowledge: { body: "内容", category: "分類", tags: "タグ", active: "AI に使う", visibility: "見られる人", recordDate: "日付", ownerId: "担当者", reviewDue: "次に確かめる日", reviewIntervalDays: "確かめる間隔 (日)", reviewedAt: "最後に確かめた日時", reviewedBy: "最後に確かめた人", url: "シートの URL", label: "名前", reviewIntervals: "分類ごとの確かめる間隔", defaultOwnerId: "既定の担当者", soonDays: "期限が近いとみなす日数", defaultDays: "既定の間隔 (日)", meeting: "議事録の項目", editedAt: "画面で直した日時", title: "タイトル", meetingName: "会議名", kind: "会議の種類", endDate: "終わりの日", place: "場所", attendees: "参加者", agenda: "議題", decisions: "決定事項", tasks: "宿題", text: "本文" },
  registry: { action: "扱い", visibility: "見られる人", category: "分類", note: "メモ" },
  quality: { kind: "区分", points: "点数", occurredOn: "発生日", description: "内容", cause: "原因", countermeasure: "対策", status: "状態", responsible: "担当者", attribution: "ポイントの単位", category: "カテゴリー", counted: "集計の対象", order: "案件", siteName: "現場名", origin: "発生のきっかけ", sheet: "スプレッドシートの内容" },
  settings: { reviewerIds: "施工事例の投稿を確認する人", tidyItems: "整理整頓チェックの項目", tidySheet: "整理整頓チェックシート (店舗の項目)", linePhotos: "LINE の写真", lineGroup: "LINE グループのひも付け (受注 / 協力業者 / 呼び名)", linePurpose: "LINE グループの用途 (用途 / 店舗 / 問い合わせを知らせる / 呼び名)", sheetUrl: "スプレッドシートの URL", tabUrls: "タブごとの共有リンクの数", autoSync: "定期の同期", startYear: "口コミの最初の行の年", aliases: "担当者の名前の対応", mode: "AI アシスタントの閲覧範囲 (permission = 権限どおり / all_stores = 全店舗)", until: "全店舗にする最終日", hiredOn: "雇い入れ日", baseDate: "有給の基準日", weeklyDays: "週の所定労働日数", compLimit: "振休のため込みの上限", consumeOrder: "有給の消化の順番", autoGrant: "付与日に有給を自動で付与する", noAutoGrant: "有給を自動で付与しない", fiscalStartMonth: "年度の始まりの月", closingDay: "勤怠の締め日", amStart: "午前休の開始", amEnd: "午前休の終了", pmStart: "午後休の開始", pmEnd: "午後休の終了", condolenceViewers: "慶弔リストを見られる人 (all = 全社員 / office = 事務担当・本部・管理者)", "accessPolicy.figures": "閲覧の範囲: 経営の数字 (all = 全社員 / store = 自店舗・店長以上)", "accessPolicy.customers": "閲覧の範囲: 顧客情報 (all = 全社員 / approval = 承認制 / open = 進行中の案件だけ)", "accessPolicy.grantDays": "閲覧の申請の承認のあと見られる日数", paymentMethods: "会計データに出す仕入の支払の方法", nonBulkPurchases: "ほかの方法で払う仕入の計上を会計データに出す", accounts: "現金出納帳の勘定科目の数" },
  supplier: { formalName: "正式名称 (発注書の宛名)", poSendVia: "発注書の送り方", kind: "区分", category: "取扱品目", contactName: "担当者", fax: "FAX", paymentTerms: "支払条件 (文章)", closingDay: "締め日", payMonthOffset: "支払月", payDay: "支払日", bankInfo: "振込先", registrationNumber: "登録番号", lineId: "LINE ユーザー ID", chatworkRoomId: "Chatwork ルーム ID", active: "取引中", payMethod: "いつもの支払方法", "payProfile.code": "取引先コード", "payProfile.cycle": "いつもの請求の時期", "payProfile.arriveDay": "請求書が届く日", "payProfile.baseMonth": "請求の基準の月", "payProfile.via": "請求書の受け取り方", "payProfile.viaNote": "受け取り方のメモ", "payProfile.feeBearer": "振込手数料の負担", "payProfile.fee": "振込手数料", "payProfile.nonInvoice": "非インボイス", "payProfile.bookAs": "計上の区分", "payProfile.planGroup": "支払予定表の欄", "payProfile.planOrder": "支払予定表の並び", "payProfile.bank": "総合振込の振込先の口座", "payProfile.fixedLines": "毎月定額の支払 (請求書なし)", "payProfile.bankFeeBearer": "銀行の登録の手数料区分", "payProfile.billSenders": "請求書・領収書を送ってくるメールアドレス", "payProfile.billUrl": "請求書を取得するページ" },
  accounting: { materialTatami: "畳原価", materialItems: "品目と単価" },
  cash: { direction: "入出金", account: "科目", counterparty: "相手", description: "摘要", burdenStoreId: "店番 (負担する店舗)", reducedTax: "税率 8% (軽減)", nonInvoice: "非インボイス" },
  /** 施工店舗の変更の申請 (承認の画面の変更内容) */
  store_change: { storeId: "施工店舗", internalOrder: "内部受注" },
  schedule: { kind: "種別", startTime: "開始時刻", endTime: "終了時刻", endDate: "終了日", assigneeIds: "担当者", location: "場所", memo: "メモ", work: "仕事内容", storeId: "店舗" },
  user: { role: "ロール", title: "役職", active: "有効", notifyEmail: "通知用メール", notifyByEmail: "メール通知", chatworkAccountId: "Chatwork アカウント ID", email: "ログイン ID", kana: "フリガナ", phone: "個人の携帯電話", companyPhone: "会社支給の携帯電話", avatarKey: "顔写真", avatarHidden: "顔写真を表示しない", signupStatus: "新規登録の申請" },
  thread: { assigneeIds: "依頼先", dueDate: "期限", taskStatus: "依頼の状態" },
  purchase_order: { supplierId: "仕入先", issuedOn: "発注日", desiredDate: "希望納期", deliveryPlace: "納品先", deliveryAddress: "納品先の住所", faxTo: "送信先の FAX", showCustomer: "お客様の情報を載せる", lines: "明細", version: "版" },
  fax: { triage: "仕分け", supplierId: "仕入先", customerId: "顧客", purchaseOrderId: "発注書", orderIds: "案件", assignedUserId: "担当者" },
  fax_number: { kind: "種類", label: "名前" },
  store: { name: "店舗名", shortName: "略称", phone: "電話", address: "住所", managerUserId: "責任者" },
  map_location: { lat: "緯度", lng: "経度", placeId: "Google の場所 ID", coordStatus: "位置の確認", coordSource: "位置の出どころ", note: "現地のメモ", locationId: "場所", mergedInto: "まとめ先", document: "住宅地図", mode: "場所の指定" },
  map_document: { title: "表示名", edition: "版・発行年", copyrightNotice: "著作権表示", licenseRef: "契約・許諾の番号", licenseNote: "許諾のメモ", shareable: "複数の場所で共用", usePurpose: "出力したときの用途", nameplate: "表札の情報", status: "状態", location: "場所", file: "ファイル" },
  leave: { leaveType: "種類", slot: "区分", days: "日数", dates: "日付", endDate: "終了日", reason: "理由", status: "状態", holidayWorkId: "充てる休日出勤" },
  holiday_work: { slot: "区分", days: "日数", kind: "種類" },
  leave_grant: { grantDate: "付与日", baseDate: "もとの付与日", expiresOn: "有効期限", days: "日数" },
  attendance_month: { yearMonth: "対象月", payLabel: "支給日", status: "状態", note: "メモ", sourceLabel: "取込元" },
  attendance_line: { kind: "区分", employeeNo: "No", name: "氏名", workDays: "出勤日数", absenceDays: "欠勤", lateEarly: "遅刻・早退", overtime: "残業", workHours: "出勤時間", hourlyRate: "時給", paidLeaveDays: "有給", note: "備考" },
  attendance: { clockIn: "出勤", clockOut: "退勤", skipBreaks: "外した休憩", note: "メモ" },
  attendance_request: { kind: "種類", date: "日付", clockIn: "出勤", clockOut: "退勤", skipBreaks: "外す休憩", slot: "区分", reason: "理由", status: "状態" },
  work_report: { visitors: "来店数", flyers: "チラシの配布 (配布人・枚数・地域)", note: "メモ" },
  material_order: { status: "発注状況", qty: "発注数量", supplierName: "発注先", neededBy: "必要な日", note: "メモ", name: "材料名", code: "品番", unit: "単位", spec: "寸法・施工箇所" },
  production: { date: "製造日", undecided: "製造日未定", status: "状態", title: "案件・内容", spec: "仕様", qty: "畳数", herinashi: "へり無し畳", rooms: "畳の仕様 (部屋ごと)", note: "メモ" },
  holiday: { label: "休業日の名前", closed: "休業日", holiday: "祝日", dates: "日付" },
  promotion: { kind: "販促の種類", title: "名前", startDate: "配布日・開始日", endDate: "終了日", areas: "地域と部数", copies: "部数・件数", cost: "費用", media: "媒体", vendor: "配布業者・依頼先", note: "メモ", status: "状態" },
  office_improvement: { year: "年", date: "日付", staffName: "担当", staffId: "担当 (社員)", item: "項目", content: "内容", cause: "原因", measure: "具体的改善策" },
  condolence: { date: "年月日", category: "区分", kind: "内容", name: "名前", relation: "関係", amount: "金額", attendee: "担当 (参列者)", note: "備考" },
  material: { code: "コード", name: "名前", series: "シリーズ", supplierCode: "品番", unit: "単位", supplierId: "発注先", reorderLevel: "規定量", lineup: "通常ヘリ (ラインナップ)", active: "使う", note: "メモ", deletedAt: "原価表から削除", unitCost: "単価", validFrom: "適用開始日", kind: "種類" },
  stock_move: { status: "状態" },
  review: { userId: "担当者", staffBy: "担当者の決め方", hasPhoto: "写真あり", points: "ポイント", storeId: "店舗" },
  setting: { heriId: "既定の縁 (畳の材料原価)", dokoId: "既定の畳床 (畳の材料原価)", aliases: "読み替え (畳の材料原価)", fixed: "決まった原価 (畳の材料原価)", migratedFrom: "移行した受注を自動計算にする月 (畳の材料原価)", stockItems: "在庫品一覧 (前 = 外した品目 / 後 = 足した品目)", deliveryRules: "発注書の納品先のきまり", curtainSewingSupplier: "カーテンの縫製の発注先", unit: "発注単位", supplierName: "発注先", countFrom: "口コミの集計を始める日", unrepliedDays: "口コミに返信がないことを知らせる日数" },
  product: { unitPrice: "単価 (税抜)", active: "販売中", mgmtCategory: "品目 (管理会計)" },
  doc_draft: { title: "名前", subject: "件名", body: "本文", status: "状態", version: "版", refs: "関係する記録", channel: "送信方法", recipient: "宛先", recipientLabel: "宛先の名前" },
  survey: { postcardNo: "はがき No.", answeredOn: "回答日", countMonth: "集計月 (KPI)", phoneScore: "① 電話対応", salesScore: "② 営業対応", craftsmanScore: "③ 職人対応", finishScore: "④ 工事の仕上がり", priorities: "⑤ 重視したこと", media: "⑥ 依頼のきっかけ", wouldUseAgain: "⑦ 次回も依頼したいか", comment: "⑧ ご意見", clerkUserId: "① の事務担当", salesUserId: "営業担当", salesUserIds: "営業担当", deliveryUserIds: "工事担当", orderId: "案件" },
  kpi_basis: { denominator: "返信率・ポイント率の分母", average: "①〜④ の平均の計算", requireStaffNames: "担当の名前が未記入のはがきを数えない", autoSites: "施工件数を売上台帳の取込から自動で出す", individualSource: "個人件数の決め方", repeatDays: "リピートを 1 件にまとめる日数 (以前の設定)", repeatMonths: "追加工事として返信率の分母から除く月数", casesSource: "全案件数の数え方" },
  case_post: { title: "見出し", photoIds: "使う写真", products: "商品名", workContent: "施工内容", area: "地域 (町名まで)", channels: "投稿先", text: "投稿文", hashtags: "ハッシュタグ", consent: "お客様の掲載の了承", status: "状態", postings: "投稿の記録" },
  tidy_check: { date: "チェックした日", storeId: "店舗", checkedBy: "チェックした人", place: "場所", comment: "全体のコメント", photos: "写真", fixStatus: "要改善の対応", dueDate: "直す期限" },
  // 点検電話 (src/lib/inspections)
  inspection_call: { attempts: "電話の記録", status: "状態", lastResult: "最後の結果", eventId: "点検の予定", visit: "点検に伺えたか", inquiryId: "問い合わせ", orderId: "受注", assigneeId: "電話の担当", excludedReason: "対象外の理由", note: "メモ" },
  inspection_campaign: { name: "回の名前", callFrom: "電話の期間 (始め)", callTo: "電話の期間 (終わり)", salesFrom: "対象の施工時期 (始め)", salesTo: "対象の施工時期 (終わり)", storeIds: "店舗", note: "メモ", status: "状態", targets: "対象の件数", deletedRecord: "削除の前の登録内容" },
};

const KPI_STORE_LABEL: Record<string, string> = { koshi: "合志", chuo: "中央", nishi: "西", tamana: "玉名", hq: "本部" };
const KPI_VALUE_LABEL: Record<string, string> = { individual: "個人件数", sites: "全案件数", note: "メモ" };

export function fieldLabel(entity: string, field: string): string {
  // 見積・請求書の明細の品目 (管理会計): items.<行>.itemCategory
  const line = field.match(/^items\.(\d+)\.(itemCategory|dokoMaterialId)$/);
  if (line) return `明細 ${line[1]} 行目の${line[2] === "itemCategory" ? "品目" : "畳床"} (管理会計)`;
  // 整理整頓チェックの項目ごとの結果: item:<項目の名前>
  if (entity === "tidy_check" && field.startsWith("item:")) return `項目「${field.slice(5)}」`;
  // KPI の分母 (店舗 × 月): individual.<店舗>.<YYYY-MM> など (src/lib/kpi-basis.ts)
  const kb = entity === "kpi_basis" ? field.match(/^(individual|sites|note)\.([a-z]+)\.(\d{4})-(\d{2})$/) : null;
  if (kb) return `${KPI_VALUE_LABEL[kb[1]]} (${KPI_STORE_LABEL[kb[2]] ?? kb[2]}・${Number(kb[3])}年${Number(kb[4])}月)`;
  return BY_ENTITY[entity]?.[field] ?? COMMON[field] ?? field;
}

/** 管理会計の品目 (src/lib/mgmt/categories.ts の既定の 7 区分。設定で名前を変えた品目は ID のまま) */
const ITEM_CATEGORY_LABEL: Record<string, string> = { tatami: "畳", fusuma: "襖 (障子・網戸を含む)", reform: "リフォーム", curtain: "カーテン類", own: "自社商品", other: "その他", misc: "諸経費" };

const VALUE_LABEL: Record<string, Record<string, string>> = {
  channel: CHANNEL_LABEL,
  preferredChannel: CHANNEL_LABEL,
  // 慶弔リストの区分 (弔事・慶事) も同じ category の名前で保存する
  category: { ...CATEGORY_LABEL, condolence: "弔事", celebration: "慶事" },
  paymentMethod: EXPENSE_METHOD_LABEL,
  payMethod: PURCHASE_PAY_METHOD_LABEL,
  bookAs: BOOK_AS_LABEL,
  "payProfile.bookAs": BOOK_AS_LABEL,
  "payProfile.planGroup": PAY_PLAN_SECTION_LABEL,
  "payProfile.via": BILL_VIA_LABEL,
  "payProfile.cycle": BILL_CYCLE_LABEL,
  "payProfile.feeBearer": { ours: "当方負担", theirs: "先方負担" },
  "billingTerms.sendBy": BILLING_SEND_LABEL,
  role: ROLE_LABEL,
  kind: SUPPLIER_KIND_LABEL,
  type: { individual: "個人", corporate: "法人" },
  direction: { in: "入金", out: "出金" },
  storeId: { koshi: "合志店", chuo: "中央店", nishi: "西店", tamana: "玉名店", hq: "本部" },
  burdenStoreId: { koshi: "合志店", chuo: "中央店", nishi: "西店", tamana: "玉名店", hq: "本部" },
  cashStoreId: { koshi: "合志店", chuo: "中央店", nishi: "西店", tamana: "玉名店", hq: "本部" },
  triage: { auto: "登録済みの番号", review: "要確認", accepted: "取り込み済み", junk: "不要" },
  leaveType: { paid: "有給休暇", comp: "振休", special: "特別休暇" },
  slot: { day: "終日", am: "午前", pm: "午後" },
  media: MEDIA_LABEL,
  // 施工事例の投稿: 投稿先・お客様の掲載の了承 (src/lib/case-posts.ts)
  channels: { instagram: "Instagram", website: "ホームページ", google: "Google ビジネスプロフィール", facebook: "Facebook", line: "LINE 公式アカウント", other: "その他" },
  consent: { unconfirmed: "未確認", obtained: "了承をいただいた", not_needed: "不要" },
  usePurpose: { internal: "社内の資料 (内部利用)", official: "官公署への届出", contractor: "工事関係者への配布", neighbors: "近隣住民への説明" },
  // 点検電話の結果・伺えたか (src/lib/inspections/model.ts)
  lastResult: { connected: "電話がつながった", no_answer: "電話がつながらなかった", voicemail: "留守番電話にメッセージを残した", inspection: "点検につながった", order: "受注につながった", none: "特に対応なし" },
  visit: { done: "伺った", missed: "伺えなかった" },
};

/** 値の表示 (空・配列・金額・真偽値・選択肢のラベル) */
export function fieldValue(field: string, v: unknown, names?: Map<string, string>): string {
  if (v === undefined || v === null || v === "") return "(空)";
  // 受注の品目ごとの引取・納品の日程 (src/lib/handover.ts)
  if (field === "handovers") return handoverText(v);
  // 畳の仕様 (部屋ごと。src/lib/tatami-spec.ts)
  if (field === "tatamiRooms" || field === "rooms") return roomsText(v as never);
  // 問い合わせのみ (src/lib/inquiry-flow.ts)。誰・いつ は変更履歴の行に出るので、ここはメモだけ
  if (field === "inquiryOnly" && typeof v === "object" && (v as { done?: boolean }).done) return "対応済み";
  if (field === "inquiryOnly" && typeof v === "object") return `問い合わせのみ${(v as { note?: string }).note ? ` (${(v as { note?: string }).note})` : ""}`;
  if (field === "internalOrder") return v === "yes" || v === "1" ? "する" : "しない";
  if (typeof v === "boolean") return v ? "はい" : "いいえ";
  if (Array.isArray(v)) {
    if (v.length === 0) return "(空)";
    if (v.every((x) => typeof x === "string")) return v.map((x) => names?.get(x) ?? x).join("、");
    return `${v.length} 行`;
  }
  if (typeof v === "object") return JSON.stringify(v).slice(0, 200);
  if (typeof v === "number" && /amount|total|price|Amount|Total|Threshold/.test(field)) return `¥${v.toLocaleString("ja-JP")}`;
  const s = String(v);
  if (/(^|\.)(itemCategory|mgmtCategory)$/.test(field) && ITEM_CATEGORY_LABEL[s]) return ITEM_CATEGORY_LABEL[s];
  const opts = VALUE_LABEL[field];
  if (opts && opts[s]) return opts[s];
  return names?.get(s) ?? s;
}
