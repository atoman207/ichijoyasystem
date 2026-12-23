/**
 * ドメインモデル定義
 * ------------------------------------------------------------
 * 社内のあらゆる情報を「一つの基盤」に集約するための型定義。
 * 外部との入口 (Channel) は複数あっても、ここで定義した
 * エンティティ同士が ID で関連付き、1 か所の更新が全画面に反映される。
 */

import type { AllocationRun, Bom, ExpenseClass, ItemCategory, Material, MaterialCost, MaterialTransfer, MaterialUsage, MgmtEntry, MgmtRule, OrderAttribution, OrderTatamiMaterials, PeriodClose, PurchaseLineAlloc, SalesAdjustment, SalesArea, StockMove } from "./types-mgmt";
export type * from "./types-mgmt";
import type { JobSpec, ProductionJob, ResourceBooking, ScheduleHold } from "./types-plan";
import type { AvatarPhoto } from "../avatar-photos";
import type { PayeeBank } from "../payables/zengin";
export type * from "./types-plan";
import type { AttendanceDay, AttendanceLine, AttendanceMonth, AttendanceRequest, HolidayWork, LeaveGrant, LeaveRequest } from "./types-hr";
export type * from "./types-hr";
import type { Condolence, OfficeImprovement } from "./types-office";
export type * from "./types-office";
import type { MaterialOrder, MediaKey, Promotion, TatamiProduction, WorkReportDay } from "./types-ops";
export type * from "./types-ops";
import type { DocDraft } from "./types-drafts";
export type * from "./types-drafts";
import type { CasePost, TidyCheck } from "./types-posts";
export type * from "./types-posts";
import type { DocOutput, Receipt } from "./types-docs";
export type * from "./types-docs";
import type { InspectionCall } from "./types-inspections";
export type * from "./types-inspections";
import type { KnowledgeMeeting, KnowledgeOutline, KnowledgeVersion } from "./types-knowledge";
export type * from "./types-knowledge";
import type { SharedRow, SharedTable } from "./types-shared";
export type * from "./types-shared";

export type Role = "admin" | "store_manager" | "store_staff" | "hq_staff";

/** 店舗 ID (4 店舗 + 本部・ショールーム (坪井)) */
/**
 * 店舗 ID。開設時の 4 店舗と本部のほか、管理者が設定 → 店舗 で追加した店舗 (半角英小文字の ID) も入る。
 * 店舗の一覧・名前・色は db.stores から読む (ID の並びをコードに書かない)
 */
export type StoreId = "koshi" | "chuo" | "nishi" | "tamana" | "hq" | (string & {});

export interface Store {
  id: StoreId;
  code: string;
  name: string;
  shortName: string;
  kind: "store" | "hq";
  postalCode: string;
  address: string;
  phone: string;
  managerUserId?: string;
  /** グラフ・バッジ用の系列色 (固定順・入れ替えない) */
  color: string;
  /** 管理部門としての開設日・閉鎖日・統合先 (管理会計。閉鎖・統合後も過去の数字は残る) */
  openedOn?: string;
  closedOn?: string;
  mergedInto?: StoreId;
}

export interface User {
  id: string;
  name: string;
  kana: string;
  /** ログイン ID (メールアドレスまたは社員ごとの ID) */
  email: string;
  /** デモ (サンプルデータ) 用の平文パスワード。本番データでは使わない */
  password?: string;
  /** 本番データのパスワード (scrypt ハッシュ) */
  passwordHash?: string;
  role: Role;
  storeId: StoreId;
  title: string;
  /** 個人の携帯電話 (以前の「電話」) */
  phone?: string;
  /** 会社支給の携帯電話 (お客様のご要望 2026-12-15「■7」) */
  companyPhone?: string;
  active: boolean;
  /** 入社日 */
  hiredOn?: string;
  /** 通知を受け取るメールアドレス (ログイン ID がメールアドレスでない社員も設定できる) */
  notifyEmail?: string;
  /** メールで通知を受け取る (承認依頼・承認結果・メンション・業務依頼) */
  notifyByEmail?: boolean;
  /** Chatwork のアカウント ID (社内ルームへの通知で [To] に使う) */
  chatworkAccountId?: string;
  /** 顔写真 (VPS のファイルのパス。src/lib/storage.ts)。画面では /api/avatars/<ID>?v=<avatarUpdatedAt> で表示する */
  avatarKey?: string;
  avatarUpdatedAt?: string;
  /** 顔写真を表示しない (写真のファイルと記録は残す。本人・管理者がいつでも表示に戻せる。src/lib/avatar-photos.ts。2026-11-26) */
  avatarHidden?: boolean;
  /** これまでに登録したすべての顔写真 (新しい順。写真は削除しない = 以前の写真にいつでも戻せる。src/lib/avatar-photos.ts) */
  avatarPhotos?: AvatarPhoto[];
  /** 新規登録の申請中 (承認されるまで active = false。承認すると消える) */
  signupStatus?: "pending";
  signupRequestedAt?: string;
  /** 申請時の連絡事項 (所属・入社予定など) */
  signupNote?: string;
}

/** 情報の入口 / 出口 */
export type Channel =
  | "phone"
  | "ai_phone"
  /** AI テキスト相談 (既存の AI チャット相談からの連携) */
  | "ai_chat"
  /** AI 音声相談 (既存の AI 音声相談からの連携) */
  | "ai_voice"
  | "web"
  | "email"
  | "line"
  | "chatwork"
  /** FAX (やりとりの記録・帳票の FAX 送信。お客様のご要望 2026-12-13) */
  | "fax"
  | "visit"
  /** 担当者・店舗の携帯電話に直接かかってきた電話 */
  | "mobile"
  | "mail"
  | "event"
  | "referral"
  | "unknown";

/** 取込データの出どころ (app = システムで登録 / import = 既存の台帳・スプレッドシートから移行) */
export type RecordSource = "app" | "import";

export type CustomerType = "individual" | "corporate";

/**
 * 顧客の連絡先 (本人以外の家族・勤務先など。1 人のお客様に電話番号を複数登録する)。
 * 主の電話番号は Customer.phone。電話番号での照合 (着信・Web フォーム・重複の確認・検索) はここも見る (src/lib/customer-contacts.ts)
 */
export interface CustomerContact {
  id: string;
  /** 続柄・種類 (例: 本人 携帯 / 夫 / 姉 / 祖母 / 勤務先) */
  relation: string;
  /** その人の名前 (任意) */
  name?: string;
  phone: string;
  note?: string;
  /**
   * 法人・施設の先方の担当者 (お客様のご要望 2026-12-03: 1 社に複数の担当者。src/lib/customer-contacts.ts の personsOf)。
   * 電話番号での照合・検索はほかの連絡先と同じ。携帯電話番号 = phone (空も可。メールだけの担当者)
   */
  person?: boolean;
  kana?: string;
  /** 部署・役職 (例: 工事部 主任) */
  title?: string;
  email?: string;
  /** 退職・異動などで使わない (案件の選択に出さない。過去の案件の表示には残る) */
  inactive?: boolean;
}

export interface Customer {
  id: string;
  code: string;
  name: string;
  kana: string;
  type: CustomerType;
  phone: string;
  email?: string;
  lineId?: string;
  /**
   * FAX 番号 (お客様のご要望 2026-12-13「■5」: 以前は固定電話の欄に「FAX」と書いて登録していた)。
   * 帳票を FAX で送るときの送信先の初期値・受信した FAX の送信元の照合に使う。0 から始まる 10〜11 桁を「096-123-4567」の形で持つ
   */
  fax?: string;
  postalCode: string;
  address: string;
  /** 地区 (売上台帳・予定表の「地区」欄) */
  area?: string;
  storeId: StoreId;
  assignedUserId?: string;
  preferredChannel: Channel;
  firstContactChannel: Channel;
  tags: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
  /** 本人以外の連絡先 (夫・姉・祖母など。電話番号が誰のものかを続柄で持つ) */
  contacts?: CustomerContact[];
  /** 取引停止 (見積・受注の登録時に警告する) と、その理由 */
  tradeStopped?: boolean;
  tradeStopNote?: string;
  /** 法人・施設の代表者 (社長など) のお名前 (お客様のご質問 2026-11-23「法人登録の社長名はどこに入力すれば良いですか」) */
  representative?: string;
  /** 請求の締め (法人のお客様のまとめ請求。src/lib/billing.ts)。未設定・batch = false は案件ごとの請求 */
  billingTerms?: CustomerBillingTerms;
}

/** まとめ請求の条件: 締め日 (31 = 末日) ごとに、完了した案件を 1 枚の請求書にまとめる。支払期限は 締め日の月 + payMonthOffset か月の payDay 日 (31 = 末日) */
export interface CustomerBillingTerms {
  batch: boolean;
  closingDay: number;
  payMonthOffset: number;
  payDay: number;
  note?: string;
  /** 5 日ごとの締め (5・10・15・20・25・末日)。true のとき closingDay は使わない */
  every5?: boolean;
  /** 請求の方法: 郵送・メール・取引先の専用の請求書・Web の受付・手渡し (経理の第 1 段階) */
  sendBy?: BillingSendBy;
  /** 送り先 (メールアドレス・宛先の部署など) */
  sendTo?: string;
  /** 専用の請求書・Web の受付の手順のメモ */
  sendMemo?: string;
  /** 振込のときに差し引かれる会費 (安全協力会費など) の率 = 請求額の %。銀行の明細の照合で 回収値引 + 会費 の候補を出す (src/lib/payment-deduction.ts) */
  duesRate?: number;
  /** 前払いのお取引先 (納品・施工の前に請求書を発行し、入金を確認してから進める。お客様のご要望 2026-12-14「■10」。src/lib/prepay.ts) */
  prepay?: boolean;
}

export type BillingSendBy = "mail" | "email" | "form" | "web" | "visit";

export type ServiceCategory =
  | "tatami"
  | "fusuma"
  | "shoji"
  | "amido"
  | "curtain"
  | "cloth"
  /** リフォーム (お客様のご要望 2026-11-27「■2」) */
  | "reform"
  | "other";

export type InquiryStatus =
  | "new"
  | "in_progress"
  | "quoted"
  | "won"
  | "lost"
  | "closed";

/** 作業の担当 (実績。お客様のご要望 2026-11-25「④」。src/lib/work-staff.ts) */
export interface OrderWorkStaff {
  /** 現地見積 (見積り・現地調査・現場見積・採寸) */
  survey: string[];
  /** 引取 */
  pickup: string[];
  /** 納品 */
  delivery: string[];
  /** 施工 (リフォーム・取付など) */
  install: string[];
  /** 「なし」を選んだ作業 (お客様のご要望 2026-11-27「■2」。その作業はしていない = 担当を決めた)。以前の保存にはない */
  none?: ("survey" | "pickup" | "delivery" | "install")[];
  /** 施工完了・売上確定のときに確かめた日時・人 */
  confirmedAt?: string;
  confirmedBy?: string;
  updatedAt?: string;
  updatedBy?: string;
}

/** ポスティング (チラシの配布) の実績 (受注ごと。誰が何枚。配れなかったときは none) */
export interface OrderPosting {
  /** done = 配った / none = 配れてない */
  status: "done" | "none";
  /** 配った人と枚数 (複数人) */
  entries: { userId: string; count: number }[];
  /** 配った日 (作業日報の日。空 = 売上計上日、なければ登録した日) */
  date?: string;
  /** 配った地域 (町名) */
  area?: string;
  updatedAt: string;
  updatedBy: string;
}

/** 見積時・引取時・納品時のポスティング (お客様のご要望 2026-12-22「■4」。src/lib/posting-stages.ts) */
export interface CasePostingStages {
  quote?: OrderPosting;
  pickup?: OrderPosting;
  delivery?: OrderPosting;
}

export interface InquiryDeleted {
  at: string;
  /** 削除した人 (店舗スタッフの申請は申請した人) */
  by: string;
  /** 承認した人 (店舗スタッフの申請を店長が承認したとき) */
  approvedBy?: string;
  approvalId?: string;
  reason?: string;
  prevStatus: InquiryStatus;
  /** あわせて削除した予定の件数 */
  events?: number;
}

export interface Inquiry {
  /** 先方の担当者 (法人・施設の担当者の ID = お客様の contacts。お客様のご要望 2026-12-03。空なら案件のほかの記録の担当者。src/lib/case-person.ts) */
  customerPersonId?: string;
  id: string;
  number: string;
  customerId?: string;
  contactName: string;
  contactPhone?: string;
  channel: Channel;
  storeId: StoreId;
  category: ServiceCategory;
  summary: string;
  detail: string;
  status: InquiryStatus;
  assignedUserId?: string;
  receivedAt: string;
  nextAction?: string;
  nextActionDue?: string;
  quoteId?: string;
  /** 案件 (お客様のご要望 2026-11-26「■4」)。ほかの案件に追加した記録だけ、その案件の最初の記録 (問い合わせ・見積・受注) の ID。空 = つながり (問い合わせ ← 見積 ← 受注) で決める。src/lib/case-group.ts */
  caseId?: string;
  /**
   * 進行中の案件に追加した問い合わせの種類 (お客様のご要望 2026-11-28「■5」。src/lib/case-additions.ts の ADD_KIND):
   * note = 連絡・要望・注意事項 / change = 施工内容の追加・変更・一部キャンセル / schedule = 時間・日程の変更 (予定表の日時で対応。現場情報の「追加問い合わせ」に出さない) / extra = 別の日の追加工事
   */
  addKind?: "note" | "change" | "schedule" | "extra";
  /** 現場情報 (見積の前の案件。予定表の小さな画面で入れた荷物・支払い方法など。見積・受注があればそちらを先に使う。src/lib/case-panel.ts) */
  siteInfo?: SiteInfo;
  /** 内部受注の受注店舗 (施工店舗を変えるときに「内部受注にする」を選んだとき。受注前の案件。src/lib/internal-order-store.ts) */
  internalReceivedStoreId?: StoreId;
  /** 見積時・引取時・納品時のポスティング (受注前。お客様のご要望 2026-12-22「■4」) */
  postingStages?: CasePostingStages;
  createdBy: string;
  updatedAt: string;
  area?: string;
  /** TEL待ちリストの「結果」欄 (施工・キャンセルなど) */
  result?: string;
  source?: RecordSource;
  /** 取込元 (ファイル#シート!行) */
  sourceRef?: string;
  /**
   * 媒体 (お客様が当社を知ったきっかけ。全社共通の分類 src/lib/media.ts)。画面の登録・更新では必須 (わからなければ「不明」)。
   * 移行・自動受付の問い合わせは空 (分析では見積・受注の媒体欄・顧客の媒体から対応表で読み替え、なければ「未分類」)
   */
  media?: MediaKey;
  /** この問い合わせのきっかけになった販促 (チラシ・イベントなど。promotions) */
  promotionId?: string;
  /** 既存の AI システム (AI テキスト相談・AI 音声相談・AI 電話受付) から受け取った項目 (src/lib/ai-intake.ts)。顧客の登録・重複の確認に使う */
  intake?: InquiryIntake;
  /**
   * 削除 (誤って登録した問い合わせ。お客様のご要望 2026-11-25)。記録は残し、通常の一覧・集計に出さない (検索では「削除済み」と出す)。
   * 状態は「完了」にし、削除の前の状態は prevStatus に残す (管理者が元に戻せる)。src/lib/inquiry-delete.ts
   */
  deleted?: InquiryDeleted;
  /** お客様都合で日程未定 (お客様のご要望 2026-11-24「⑤」。次回の連絡予定日。予定を登録すると外す。src/lib/inquiry-flow.ts) */
  scheduleHold?: InquiryScheduleHold;
  /**
   * 問い合わせのみ (お客様のご要望 2026-12-02 夜「■4」: 見積・訪問などの対応がいらない問い合わせ)。履歴として残し、未対応・件数の知らせに含めない。
   * 状態は「完了」にし、前の状態は prevStatus に残す (「対応を再開する」で戻す)。登録のときに選ぶか、問い合わせの画面の「問い合わせのみ」で。src/lib/inquiry-flow.ts の isInquiryOnly
   */
  inquiryOnly?: InquiryOnly;
  /**
   * 施工現場の住所 (依頼主 = お客様の住所と違うとき。業者からの依頼の現場・ご実家など)。空 = お客様の住所。
   * 見積・受注の施工場所に引き継ぎ、予定表の町名・地図 (Google マップ・住宅地図) はこの住所を使う (お客様のご要望 2026-11-25「⑨」)
   */
  siteAddress?: string;
}

export interface InquiryOnly {
  at: string;
  by: string;
  /** メモ (任意。例: 価格の問い合わせだけ) */
  note?: string;
  /** 問い合わせのみにする前の状態 (登録のときに選んだときは空) */
  prevStatus?: InquiryStatus;
  /** 対応済み (問い合わせ一覧の「対応済み」のボタン。お客様のご要望 2026-12-03「■10」)。問い合わせのみ ではなく、対応が終わった印 */
  done?: boolean;
}

export interface InquiryScheduleHold {
  at: string;
  by: string;
  /** 理由 (既定「お客様都合により日程未定」) */
  reason: string;
  /** 次回の連絡予定日 (YYYY-MM-DD) */
  nextContact?: string;
  /** 連絡予定日の知らせを送った日 */
  remindedOn?: string;
}

/** AI 受付で受け取った項目 (受け取ったまま。電話番号だけ国内の形にそろえる) */
export interface InquiryIntake {
  /** お客様が名乗ったお名前 (顧客にひも付いたときも残す) */
  name?: string;
  kana?: string;
  phone?: string;
  callbackPhone?: string;
  email?: string;
  postalCode?: string;
  address?: string;
  desiredDate?: string;
  urgency?: "high" | "normal" | "low";
  /** AI が「担当者への引き継ぎが必要」とした */
  handoffRequested?: boolean;
  handoffReason?: string;
  /** 録音・会話の画面 (https のみ) */
  recordingUrl?: string;
  /** AI システムの受付 ID */
  externalId?: string;
  /** 当社を知ったきっかけ (受け取った言葉。対応表で媒体に読み替えられたときは Inquiry.media) */
  mediaText?: string;
  /** 電話番号ではない送信元 (チャットの利用者 ID など) */
  senderId?: string;
  /** 電話番号・メールが一致したお客様の件数 (2 件以上なら最近更新したお客様にひも付けた) */
  matchedCount?: number;
}

export interface Product {
  id: string;
  category: ServiceCategory;
  name: string;
  grade?: string;
  unit: string;
  unitPrice: number;
  sizeLabel?: string;
  description?: string;
  active: boolean;
  /**
   * 管理会計の品目 (畳・襖・リフォーム・カーテン類・自社商品・その他・諸経費。src/lib/mgmt/categories.ts の ID)。
   * 空なら種別から決める (畳 → 畳、襖・障子・網戸 → 襖、カーテン → カーテン類、クロス → リフォーム、その他 → 諸経費)
   */
  mgmtCategory?: string;
}

export interface QuoteItem {
  id: string;
  productId?: string;
  name: string;
  spec?: string;
  qty: number;
  unit: string;
  unitPrice: number;
  amount: number;
  /** 管理会計の品目 (明細ごとに選んだもの)。空なら商品の品目 → 見積の種別から決める (src/lib/mgmt/categories.ts の lineItemCategory) */
  itemCategory?: string;
  /** 畳床 (管理会計の材料マスタの畳床)。選べば材料原価はこの畳床で計算する (空なら品名・製造の予定から判定。src/lib/mgmt/doko.ts) */
  dokoMaterialId?: string;
}

export type QuoteStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "sent"
  | "accepted"
  | "rejected"
  | "expired";

export interface QuoteChange {
  items: QuoteItem[];
  discount: number;
  subtotal: number;
  tax: number;
  total: number;
  /** 単価が税込 */
  taxIncluded?: boolean;
  /** 非課税 */
  taxExempt?: boolean;
  /** 件名・施工内容・備考の変更 (省略時は変更なし) */
  title?: string;
  workDetails?: string;
  notes?: string;
  reason: string;
  requestedBy: string;
  requestedAt: string;
}

/** 見積の改訂前の版 (金額・内容の変更が承認されるたびに、変更前の内容を残す) */
export interface QuoteRevision {
  version: number;
  title: string;
  items: QuoteItem[];
  taxIncluded?: boolean;
  taxExempt?: boolean;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  workDetails?: string;
  notes?: string;
  validUntil?: string;
  approvedBy?: string;
  approvedAt?: string;
  /** この版から次の版への変更の理由・申請者・承認者・日時 */
  changeReason?: string;
  changeRequestedBy?: string;
  changeApprovedBy?: string;
  replacedAt: string;
}

/**
 * 現場情報・引継ぎ事項 (手書き見積書の 引取・納品日時、支払い方法、備考欄以下の項目)。
 * 見積 → 受注へ引き継ぎ、受注・施工の画面と予定表で施工担当者と共有する
 */
export interface SiteInfo {
  /** 引取日時 (書かれたとおり。例: 11/21 8:00-8:30) */
  pickupAt?: string;
  /** 納品日時 (例: 畳翌日 11/26PM 襖・障子) */
  deliveryAt?: string;
  /** 支払い方法 (納品時)。以前の 1 つだけの登録。paymentMethods があれば その 1 つ目 */
  paymentMethod?: string;
  /** 支払い方法 (併用は最大 3 つ。src/lib/site-info.ts の PAYMENT_OPTIONS。お客様のご要望 2026-11-28「■3」) */
  paymentMethods?: string[];
  /** 表替えのときの畳床の状態 (ワラA / ワラB / 建材A / 建材B。以前の straw・material から) */
  doko?: string;
  /** 道具の数・そのほかの道具 (例: 脚立 2) */
  equipmentNote?: string;
  /** 支払い方法の補足 (VISA など) */
  paymentNote?: string;
  /** 備考 */
  remarks?: string;
  /** 荷物 (ベッド・タンスなど) */
  baggage?: string;
  /** 1 人で作業 OK / NG */
  oneOk?: string;
  /** かえ畳 (枚) */
  spareTatami?: number;
  /** 戸建て・階 (例: 戸建て 2F) */
  floor?: string;
  /** サイズ */
  sizes?: string;
  /** わら A / B */
  straw?: string;
  /** 建材 A / B */
  material?: string;
  /** 必要な道具 (脚立・ローラー・ジャッキ・台車・ジン) */
  equipment?: string[];
  /** 紙カーテン */
  paperCurtain?: string;
  /** 搬出 遠 / 近 */
  carryOut?: string;
  /** 雨天 OK / NG */
  rain?: string;
  /** 媒体 (○が付いたもの) */
  media?: string[];
  mediaOther?: string;
  /** 襖紙 */
  fusumaPaper?: string;
  /** 欄外の書き込み */
  otherNotes?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface Quote {
  /** 先方の担当者 (法人・施設の担当者の ID = お客様の contacts。お客様のご要望 2026-12-03。空なら案件のほかの記録の担当者。src/lib/case-person.ts) */
  customerPersonId?: string;
  /** 案件の削除 (誤って登録した案件。記録は残し、一覧・集計・案件の画面に出さない。受注は取消にする。src/lib/case-delete.ts) */
  deleted?: CaseRecordDeleted;
  id: string;
  number: string;
  version: number;
  customerId: string;
  inquiryId?: string;
  /** 案件 (お客様のご要望 2026-11-26「■4」)。ほかの案件に追加した記録だけ、その案件の最初の記録 (問い合わせ・見積・受注) の ID。空 = つながり (問い合わせ ← 見積 ← 受注) で決める。src/lib/case-group.ts */
  caseId?: string;
  storeId: StoreId;
  title: string;
  category: ServiceCategory;
  items: QuoteItem[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  status: QuoteStatus;
  validUntil: string;
  issuedAt?: string;
  sentVia?: Channel;
  createdBy: string;
  approvedBy?: string;
  approvedAt?: string;
  notes?: string;
  source: "manual" | "ocr" | "ai_phone";
  documentId?: string;
  orderId?: string;
  /** 承認待ちの変更案 (確定後の金額変更フロー) */
  pendingChange?: QuoteChange;
  createdAt: string;
  updatedAt: string;
  /** 施工内容 (工事の説明。見積書に載せ、受注に引き継ぐ) */
  workDetails?: string;
  /** 改訂前の版 (古い順) */
  revisions?: QuoteRevision[];
  /** 単価・小計が税込 (手書き見積書の「税込」)。消費税は合計から内税で計算する */
  taxIncluded?: boolean;
  /** 非課税 (消費税 0。業者様への見積など。お客様のご要望 2026-11-24「①」。src/lib/quote-calc.ts) */
  taxExempt?: boolean;
  /** 現場情報・引継ぎ事項 */
  siteInfo?: SiteInfo;
  /** 畳の製造の仕様 (部屋ごと。src/lib/tatami-spec.ts)。空なら見積の明細から自動で作る */
  tatamiRooms?: TatamiRoom[];
  /** 手書き見積書の No. */
  paperNo?: string;
  /** 現場でお客様に手書きの見積書を渡し済み (承認されたら「送付済」にする) */
  handedOver?: boolean;
  /** 打合せ中 (仕様・金額をお客様と調整中) */
  specStatus?: "discussing";
  /** 見積担当 (現場で見積をした社員) */
  estimatorId?: string;
  /** 施工場所の住所 (お客様の住所と違うとき。例: お子様・ご両親の家)。受注に引き継ぐ */
  siteAddress?: string;
  /** 領収書の宛名 (お客様名と違うとき。例: 会社名義)。受注に引き継ぐ */
  receiptName?: string;
  /** 内部受注の受注店舗 (施工店舗を変えるときに「内部受注にする」を選んだとき。受注前。src/lib/internal-order-store.ts) */
  internalReceivedStoreId?: StoreId;
  /** 見積時・引取時・納品時のポスティング (お客様のご要望 2026-12-22「■4」) */
  postingStages?: CasePostingStages;
}

export type OrderStatus =
  | "pending_approval"
  /** 契約の承認が差し戻された (内容を見直して再申請する) */
  | "returned"
  | "confirmed"
  | "scheduled"
  | "in_progress"
  | "completed"
  | "invoiced"
  | "paid"
  | "cancelled";

export type ProgressKind =
  | "note"
  | "survey"
  | "production"
  | "install"
  | "complete"
  | "change";

export interface ProgressNote {
  id: string;
  at: string;
  userId: string;
  kind: ProgressKind;
  body: string;
}

/** 売上台帳の内訳 (税込) */
export interface OrderAmounts {
  tatami: number;
  fusuma: number;
  shoji: number;
  amido: number;
  curtain: number;
  cloth: number;
  own: number;
  misc: number;
  discount: number;
}

export interface Order {
  /** 先方の担当者 (法人・施設の担当者の ID = お客様の contacts。お客様のご要望 2026-12-03。空なら案件のほかの記録の担当者。src/lib/case-person.ts) */
  customerPersonId?: string;
  /** 案件の削除 (誤って登録した案件。記録は残し、一覧・集計・案件の画面に出さない。受注は取消にする。src/lib/case-delete.ts) */
  deleted?: CaseRecordDeleted;
  id: string;
  number: string;
  /** 見積から受注した場合の見積 ID (売上台帳から移行した過去の受注にはない) */
  quoteId?: string;
  /** 案件 (お客様のご要望 2026-11-26「■4」)。ほかの案件に追加した記録だけ、その案件の最初の記録 (問い合わせ・見積・受注) の ID。空 = つながり (問い合わせ ← 見積 ← 受注) で決める。src/lib/case-group.ts */
  caseId?: string;
  customerId: string;
  storeId: StoreId;
  title: string;
  category: ServiceCategory;
  contractDate: string;
  total: number;
  status: OrderStatus;
  scheduledStart?: string;
  scheduledEnd?: string;
  workerIds: string[];
  siteAddress: string;
  completedAt?: string;
  /** 売上計上日 (施工完了時に自動設定) */
  salesDate?: string;
  progressNotes: ProgressNote[];
  createdBy: string;
  approvedBy?: string;
  invoiceId?: string;
  createdAt: string;
  updatedAt: string;
  /** アンケートハガキ番号 (売上台帳の「ハガキ」欄) */
  postcardNo?: string;
  amounts?: OrderAmounts;
  /** 畳原価合計 */
  tatamiCost?: number;
  /** 使用した襖紙 */
  fusumaPaper?: string;
  source?: RecordSource;
  sourceRef?: string;
  /** 施工内容 (見積から引き継ぎ。受注・施工の画面で変更できる) */
  workDetails?: string;
  /** 現場情報・引継ぎ事項 (見積から引き継ぎ) */
  siteInfo?: SiteInfo;
  /** 畳の製造の仕様 (部屋ごと。src/lib/tatami-spec.ts)。空なら見積の明細から自動で作る */
  tatamiRooms?: TatamiRoom[];
  /** 売上確定のときに決めた畳の材料 (明細ごとの縁の品番・畳床。原価の自動計算に使う。src/lib/mgmt/tatami-choice.ts) */
  tatamiMaterials?: OrderTatamiMaterials;
  /**
   * 販売管理ソフト (コンパス) の伝票の「売上媒体名」(案件ごとの媒体。移行した受注。お客様のご要望 2026-12-11「■17」)。
   * 書かれたままの文字で、全社共通の分類には対応表で読み替える (src/lib/media.ts の orderMedia)
   */
  slipMedia?: string;
  /**
   * 作業の担当 (実績。現地見積・引取・納品・施工をした社員。複数可)。空のあいだは予定表の予定の担当者から自動 (src/lib/work-staff.ts)。
   * 施工完了・売上確定のときに確かめて保存し、この値をインセンティブ (アンケートの ②③ の担当) と経営ダッシュボードの担当に使う (お客様のご要望 2026-11-25「④」)
   */
  workStaff?: OrderWorkStaff;
  /** ポスティング (チラシの配布) の実績 (お客様のご要望 2026-11-27「■3」。売上登録・請求書の発行の前に登録。作業日報に出す。src/lib/sales-ready.ts) */
  posting?: OrderPosting;
  /** 見積時・引取時・納品時のポスティング (お客様のご要望 2026-12-22「■4」。まとめた結果が posting) */
  postingStages?: CasePostingStages;
  /** 内部受注の受注店舗 (施工店舗と違うとき。src/lib/internal-order-store.ts) */
  internalReceivedStoreId?: StoreId;
  /** 仕様: pending = 一部の仕様が未確定 */
  specStatus?: "pending" | "fixed";
  specNote?: string;
  /** 工事日程: adjusting = 調整中 (日程は scheduledStart があれば確定) */
  scheduleStatus?: "adjusting";
  /** 領収書の宛名 (お客様名と違うとき。例: 個人のお客様の依頼で会社名義の領収書)。空のときは顧客名 */
  receiptName?: string;
  /**
   * 領収書: true = 発行する / false = 発行しない / 未設定 = 入金の予定方法から自動 (現金・訪問集金は発行する、カード・電子決済はご希望があれば)。
   * お客様のご要望 2026-11-25「⑦」(src/lib/receipts.ts の receiptWanted)
   */
  receiptWanted?: boolean;
  /** 請求書の発行: required = 必要 (業者・後日振込など) / not_required = 不要 (現場で集金など)。未設定は自動判定 */
  billing?: "required" | "not_required";
  /** 入金の予定方法 (cash / transfer / visit / card / epay / trade) */
  plannedPayment?: string;
  /** 案件の全処理完了 (請求・入金・その他の事務処理まで済んだ) */
  closedAt?: string;
  closedBy?: string;
  /**
   * 品目ごとの引取日・納品日 (畳・襖・障子・網戸。リフォームは施工期間)。src/lib/handover.ts。
   * あるときは予定表の受注の予定 (引き取り・納品・施工) をここから作り、scheduledStart / scheduledEnd は最初の日・最後の日になる
   * (お客様のご要望 2026-11-23「■ 予定表への反映方法」「■ 引取日・納品日の登録・変更」)
   */
  handovers?: OrderHandover[];
}

/**
 * 畳の製造の仕様 (部屋ごと。src/lib/tatami-spec.ts。お客様のご要望 2026-11-23「畳製造予定: 畳表・畳縁・畳床・寸法を部屋ごとに」)。
 * 空の項目は未確定 (画面では「寸法未確認」など)。見積の明細から自動で作り、見積・受注・畳製造予定の画面であとから入れ・直せる
 */
export interface TatamiRoom {
  id: string;
  /** 部屋 (例: 1階 和室・仏間)。空なら「部屋 1」… */
  room?: string;
  /** 作業: omote = 表替え / ura = 裏返し / new = 新調 */
  work: "omote" | "ura" | "new";
  /** 畳数 (半畳は 0.5)。0 = 未確認 */
  qty: number;
  /** 畳表 (品名。例: きずな・銀白 100A) */
  omote?: string;
  /** 畳縁 (品名。例: マス菊・アラベスク510)。縁無なら空 */
  heri?: string;
  /** 縁無 (へり無し畳) */
  herinashi?: boolean;
  /** 畳床の種類 (本ワラ床・建材床・床暖房用畳床 など。表替え・裏返しは今の床) */
  doko?: string;
  /** 畳床の厚み (例: 55mm) */
  dokoThickness?: string;
  /** 寸法 (例: 本間・江戸間 (五八)・六一・880×1760)。寸法が 1 種類のとき */
  size?: string;
  /**
   * 寸法が 2 種類以上の部屋の寸法ごとの枚数 (例: 630×290 を 4 枚・580×630 を 2 枚。お客様のご要望 2026-11-26「1部屋の中に複数の畳サイズ」)。
   * あれば size は使わない (src/lib/tatami-spec.ts の roomSizes)
   */
  sizes?: TatamiSize[];
  /** マイトスタット巻き込み (防ダニシートを畳床に巻き込む製造の加工)。敷き込み (現場で敷く) は製造に関係ないので持たない */
  mite?: boolean;
  /** メモ (半畳・炉あり など) */
  note?: string;
}

/** 部屋の寸法 1 種類と枚数 */
export interface TatamiSize {
  /** 寸法 (例: 630×290・本間) */
  size: string;
  /** 枚数 (分からなければ空) */
  qty?: number;
}

/** 引取・納品の品目 (src/lib/handover.ts の HANDOVER_ITEM)。reform は施工期間 (開始日〜終了日) で予定表に載せる */
export type HandoverItem = "tatami_omote" | "tatami_ura" | "tatami_new" | "fusuma" | "shoji" | "amido" | "other" | "reform";

/** 時刻を決めずに午前 (AM) / 午後 (PM) だけ決めた時間帯 (予定表の ScheduleEvent.slot と同じ) */
export type HandoverSlot = "am" | "pm";

/**
 * 受注の 1 品目の引取・納品の日程。日付は YYYY-MM-DD、時刻は HH:MM、時間帯は午前・午後 (どちらもなければ時間未定)。
 * 時刻と時間帯は同時に持たない (時刻があれば時刻)。
 * 品目が reform (施工) のときは pickupDate = 施工開始日・pickupStart / pickupEnd / pickupSlot = 各日の時間帯・deliveryDate = 施工終了日
 */
export interface OrderHandover {
  id: string;
  item: HandoverItem;
  /** 予定表の件名に出す名前 (例: 畳 表替え 16枚)。空なら品目の名前 */
  label?: string;
  pickupDate?: string;
  pickupStart?: string;
  pickupEnd?: string;
  pickupSlot?: HandoverSlot;
  deliveryDate?: string;
  deliveryStart?: string;
  deliveryEnd?: string;
  deliverySlot?: HandoverSlot;
}

export type InvoiceStatus =
  | "draft"
  | "issued"
  | "partially_paid"
  | "paid"
  | "overdue"
  | "void";

export interface Invoice {
  id: string;
  number: string;
  orderId: string;
  customerId: string;
  storeId: StoreId;
  issueDate: string;
  dueDate: string;
  subtotal: number;
  tax: number;
  total: number;
  paidAmount: number;
  status: InvoiceStatus;
  sentVia?: Channel;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** 発行時の件名・明細・備考 (明細は税抜。Phase 2 以前の請求書にはない → 見積・受注から組み立てる) */
  title?: string;
  items?: QuoteItem[];
  notes?: string;
  /** 明細が税込 (税込の見積から発行) */
  taxIncluded?: boolean;
  /** 非課税 (非課税の見積から発行。消費税 0) */
  taxExempt?: boolean;
  /** 入金予定日 (お客様と約束した日) */
  expectedDate?: string;
  /** 入金予定額 (分割・一部の入金のときは今回の予定額。空は残高の全額) */
  expectedAmount?: number;
  /** 入金予定のメモ (例: 月末に振込予定と電話あり) */
  expectedNote?: string;
  /**
   * まとめ請求 (締め日ごとに複数の案件を 1 枚にまとめた請求書。src/lib/billing.ts): 対象の受注すべて (orderId はその 1 件目)・締めの期間・案件ごとの行。
   * 案件の行は items には入れない (items は案件の明細として売上の分析・管理会計が使うため)
   */
  orderIds?: string[];
  periodFrom?: string;
  periodTo?: string;
  orderLines?: InvoiceOrderLine[];
  /** 送付の状況 (src/lib/invoice-send.ts): お客様に送った日時・送った人 (方法は sentVia)。unsentAt = 人が「未送付」に戻した日時 */
  sentAt?: string;
  sentBy?: string;
  unsentAt?: string;
}

/** まとめ請求の案件ごとの行 (発行時の内容。金額は税込 = 受注の金額) */
export interface InvoiceOrderLine {
  orderId: string;
  number: string;
  title: string;
  site?: string;
  completedAt?: string;
  salesDate?: string;
  amount: number;
  /** 消費税の対象外の案件 (見積・請求の消費税が 0) */
  noTax?: boolean;
}

/** voucher = 商品券 (自社で販売したプレミアム商品券・自治体などの商品券。お客様のご要望 2026-11-29「■1」「■3」) */
export type PaymentMethod = "cash" | "transfer" | "card" | "paypay" | "voucher" | "other";

/**
 * お客様が振込のときに請求額から差し引いた額 (お客様のご指示 2026-12-07: 振込手数料は「回収値引」、それを超える安全協力会費などは「会費」で消し込む)。
 * 入金の記録 (method = other) の印。src/lib/payment-deduction.ts
 */
export type PaymentDeduction = "collect_discount" | "dues";

/**
 * 商品券で受け取った入金の内容 (src/lib/payment-status.ts・accounting.ts)
 * - own = 自社で事前に販売した商品券 (プレミアム付き)。会計上の金額 bookAmount = 販売した額 (例: 額面 12 万円を 10 万円で販売)。換金はない
 * - external = 自治体・他社の商品券。発行元に換金する (換金した日 = Payment.settledOn)
 */
export interface PaymentVoucher {
  kind: "own" | "external";
  /** 会計上の金額 (自社の商品券を販売した額。額面との差 = プレミアム分) */
  bookAmount?: number;
  /** 商品券の名前・発行元 (例: 〇〇市プレミアム商品券) */
  issuer?: string;
  /**
   * その場で販売して現金で受け取った自社の商品券 (お客様のご説明 2026-12-02「■5」: 5 万円で 6 万円分を販売し、その場で使用)。
   * 販売した額 (bookAmount) を現金出納帳に「商品券」の入金として記帳する (入金の記録 1 件につき 1 行)
   */
  soldCash?: boolean;
  /** プレミアム分 (額面 − 販売した額) は後日、銀行口座に入金される (入金待ち = 未収入金。入金を確認した日 = Payment.settledOn) */
  premiumWait?: boolean;
}

export interface Payment {
  id: string;
  invoiceId: string;
  date: string;
  amount: number;
  method: PaymentMethod;
  memo?: string;
  /** カード・電子決済の入金 (決済会社からの振込) を確認した日・自治体などの商品券を換金した日。未設定は「決済入金待ち」「換金待ち」 */
  settledOn?: string;
  /** まとめて消し込んだ入金の記録 (src/lib/settlements.ts の SettlementBatch.id。入金の対象額・手数料・通帳の入金額) */
  settleId?: string;
  /** 決済会社からの入金の消込のメモ (まとめて消し込んだ入金の日・金額。手数料は通帳でまとめて仕訳するので案件には付けない) */
  settleNote?: string;
  /** 商品券の内容 (method = voucher) */
  voucher?: PaymentVoucher;
  /** 差し引かれた額の消込 (method = other。回収値引 = 振込手数料 / 会費 = 安全協力会費など)。お金は受け取っていない */
  deduction?: PaymentDeduction;
  /** 現場で受け取った現金を持っている社員 (店舗に持ち帰って確認するまで現金出納帳に入れない。お客様のご要望 2026-11-29「■1 現金の入金処理」) */
  heldBy?: string;
  /** 店舗で現金を確認した日時・確認した人 (この時点で現金出納帳に記帳する) */
  depositedAt?: string;
  depositedBy?: string;
  recordedBy: string;
  createdAt: string;
}

/** rejected = 差戻し (修正して再申請できる) / denied = 却下 (再申請しない) */
export type ExpenseStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "denied"
  | "paid";

export type ExpensePaymentMethod = "cash" | "card" | "transfer";

export interface Expense {
  id: string;
  number: string;
  storeId: StoreId;
  submittedBy: string;
  date: string;
  vendor: string;
  amount: number;
  taxAmount: number;
  /** 勘定科目 */
  account: string;
  paymentMethod: ExpensePaymentMethod;
  description: string;
  status: ExpenseStatus;
  source: "manual" | "ocr";
  documentId?: string;
  approvedBy?: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** 精算日 (精算済みにした日) と処理した人 */
  paidAt?: string;
  paidBy?: string;
  /**
   * 現金で精算する店舗 (お客様のご要望 2026-12-10「経費精算と現金出納帳の連携」: 所属店舗と違う店舗のレジから精算することがある)。
   * 支払方法が現金のときだけ。精算するとこの店舗の現金出納帳に出金として記帳する。空 = 経費の店舗 (src/lib/expense-cash.ts の expenseCashStore)
   */
  cashStoreId?: StoreId;
}

/** 取引先の区分: supplier = 仕入先 (材料・商品) / partner = 協力業者 (外注・施工の協力会社) */
export type SupplierKind = "supplier" | "partner";

export interface Supplier {
  id: string;
  /** 社内の呼び名 (一覧・選択肢に出す短い名前。例: TAKEDA) */
  name: string;
  /**
   * 正式名称 (発注書・FAX・メールの宛名に印字する名前。例: 株式会社竹田コーポレーション)。空なら name。
   * お客様のご要望 2026-12-17「■2 材料発注時に、発注先の正式名称が発注書に印字されるように」
   */
  formalName?: string;
  category: string;
  phone?: string;
  email?: string;
  /** 支払条件 (文章。例: 月末締め 翌月末払い)。締め日・支払月・支払日が未設定のときはここから読み取る */
  paymentTerms: string;
  /** 締め日 (31 = 末日) */
  closingDay: number;
  kind?: SupplierKind;
  kana?: string;
  /** 先方の担当者 */
  contactName?: string;
  postalCode?: string;
  address?: string;
  fax?: string;
  /** 支払月 (締め日の月から 0 = 当月 / 1 = 翌月 / 2 = 翌々月) */
  payMonthOffset?: number;
  /** 支払日 (31 = 末日) */
  payDay?: number;
  /** 振込先 (銀行・支店・種別・口座番号・名義) */
  bankInfo?: string;
  /** 適格請求書発行事業者の登録番号 */
  registrationNumber?: string;
  /** LINE のユーザー ID (協力業者へ LINE で連絡するとき) */
  lineId?: string;
  /** Chatwork のルーム ID (協力業者とのやりとりのルーム) */
  chatworkRoomId?: string;
  notes?: string;
  /** false = 取引終了 (一覧・選択肢に出さない) */
  active?: boolean;
  createdAt?: string;
  updatedAt?: string;
  /** いつもの支払方法 (総合振込・都度振込・口座振替など)。支払完了の既定と買掛一覧の絞り込み・会計データの出力に使う */
  payMethod?: PurchasePayMethod;
  /** 支払の管理の設定 (請求書の届き方・いつもの時期・手数料の負担・計上の区分。src/lib/payables/profile.ts) */
  payProfile?: SupplierPayProfile;
}

/** 計上の区分: payable = 買掛金 (買掛一覧に載せる) / accrued = 未払金 / expense = 支払時に計上 (支払の内容の科目で直接仕訳) */
export type BookAs = "payable" | "accrued" | "expense";

/** 請求書の受け取り方 */
export type BillVia = "mail" | "email" | "fax" | "zac" | "billone" | "web" | "hand";

/** 支払予定表の欄 */
export type PayPlanSection = "tatami" | "reform" | "fusuma" | "ad" | "accrued" | "other" | "cash" | "danchi";

export interface SupplierPayProfile {
  /** 取引先コード (買掛一覧の番号) */
  code?: string;
  /** いつもの請求の時期: monthly = 毎月 / bimonthly = 2 か月ごと / irregular = 取引があったとき */
  cycle?: "monthly" | "bimonthly" | "irregular";
  /** 請求書がいつも届く日 (翌月の何日ごろ。1〜31) */
  arriveDay?: number;
  /** 2 か月ごとのときの基準の月 (1〜12) */
  baseMonth?: number;
  via?: BillVia;
  /** 受け取り方のメモ (Web のログインの場所・担当者など。パスワードは書かない) */
  viaNote?: string;
  /** 請求書・領収書を送ってくるメールアドレス (「@ドメイン」も可。届いたメールの仕入先を決める。src/lib/bills/senders.ts) */
  billSenders?: string[];
  /** 請求書を取得するページ (Web で受け取る請求書。システムはログインしない。毎月の到着チェックにリンクを出す) */
  billUrl?: string;
  /** 振込手数料の負担: ours = 当方 / theirs = 先方 (振込額から差し引く) */
  feeBearer?: "ours" | "theirs";
  /** 振込手数料 (円) */
  fee?: number;
  /** 銀行の受取人マスタに登録された手数料区分 (取込のときの写し。feeBearer と違えば確認を促す。src/lib/payables/payee-master.ts) */
  bankFeeBearer?: "ours" | "theirs";
  /** 適格請求書発行事業者ではない (非インボイス) */
  nonInvoice?: boolean;
  bookAs?: BookAs;
  /** 支払予定表の欄 (空 = 取扱品目・科目・支払方法から自動) と、欄の中の並び (小さい順) */
  planGroup?: PayPlanSection;
  planOrder?: number;
  /** 振込先の口座 (総合振込のファイルに使う。src/lib/payables/zengin.ts) */
  bank?: PayeeBank;
  /** 毎月定額で請求書のない支払 (栄工業団地の一般賦課金・固定資産税など。届いた請求書に足して同じ月に払う。src/lib/payables/fixed-lines.ts) */
  fixedLines?: SupplierFixedLine[];
  /**
   * この仕入先の請求書を振り分ける店舗 × 科目の組み合わせ (買掛一覧の行。src/lib/bills/allocate.ts)。
   * 届いた請求書の明細は、この中から店舗・科目を決める (行が 1 つなら請求書の全額をその行に)。alloc = 買掛一覧の「本部按分」の行
   */
  billRows?: SupplierBillRow[];
}

/** 仕入先の請求書の振り分けの行 (店舗 × 科目。仕入先の payProfile.billRows) */
export interface SupplierBillRow {
  storeId: StoreId;
  account: string;
  /** 本部按分 (店舗に按分する本部の経費。経営管理では案分経費) */
  alloc?: boolean;
  /** この仕入先の請求額のうち、この行の割合 (0〜1。買掛一覧の月ごとの仕入から。同じ店舗に科目が 2 つ以上あるとき、主な科目を決める) */
  share?: number;
}

/** 毎月定額の支払の 1 行 (仕入先の payProfile.fixedLines) */
export interface SupplierFixedLine {
  label: string;
  /** 税込の金額 (円) */
  amount: number;
  account: string;
  /** 空 = 仕入請求書の店舗 */
  storeId?: StoreId;
}

/** 仕入請求書の店舗 × 科目の内訳 (合計 = 請求書の金額。1 枚の請求書を複数の店舗・科目に分けるとき) */
export interface PurchaseAccountSplit {
  storeId: StoreId;
  account: string;
  amount: number;
}

/** rejected = 支払の却下 / disputed = 照会中 (差戻し。内容を確認して再申請できる) */
export type PurchaseStatus =
  | "received"
  | "pending_approval"
  | "approved"
  | "paid"
  | "disputed"
  | "rejected";

/** 仕入の明細 (品名・数量・単価・金額は税込) */
export interface PurchaseItem {
  id: string;
  name: string;
  spec?: string;
  qty: number;
  unit: string;
  unitPrice: number;
  amount: number;
}

/** transfer = 都度振込 (その都度の銀行振込。以前の「銀行振込」) / bulk_transfer = 総合振込 (月に 1 回まとめて振り込む分。税理士に渡す買掛一覧の対象) */
export type PurchasePayMethod = "transfer" | "bulk_transfer" | "cash" | "card" | "debit" | "other";

export interface PurchaseInvoice {
  id: string;
  number: string;
  supplierId: string;
  storeId: StoreId;
  invoiceDate: string;
  /** 支払期限 (請求書に書かれた期限。仕入先の締め日・支払日から自動で計算) */
  dueDate: string;
  amount: number;
  taxAmount: number;
  description: string;
  status: PurchaseStatus;
  source: "manual" | "ocr";
  documentId?: string;
  registeredBy: string;
  approvedBy?: string;
  /** 支払日 (支払完了の日) */
  paidAt?: string;
  createdAt: string;
  updatedAt: string;
  /** 仕入内容 (明細) */
  items?: PurchaseItem[];
  /** 勘定科目 (仕入高・外注費・材料費など) */
  account?: string;
  /** 関連する案件 (受注) */
  orderId?: string;
  /** 仕入先の請求書番号 */
  supplierInvoiceNo?: string;
  /** 支払予定日 (支払う日。既定は支払期限) */
  scheduledPayDate?: string;
  /** 支払方法と記録 (支払完了のとき) */
  payMethod?: PurchasePayMethod;
  payReference?: string;
  paidBy?: string;
  /** 計上の区分 (空 = 仕入先の設定 → 支払方法から自動。src/lib/payables/book.ts) */
  bookAs?: BookAs;
  /** 店舗 × 科目の内訳 (空 = 全額を storeId・account) */
  splits?: PurchaseAccountSplit[];
}

/** 見積・受注の削除 (案件の削除。src/lib/case-delete.ts) */
export interface CaseRecordDeleted {
  at: string;
  by: string;
  approvedBy?: string;
  approvalId?: string;
  reason?: string;
  /** 削除の前の状態 */
  prevStatus: string;
  /** 削除した案件 (最初の記録の ID) */
  caseId: string;
}

export type ApprovalType =
  | "quote"
  | "quote_amend"
  | "order"
  | "expense"
  | "purchase"
  /** 受注 (契約) の重要な情報 (契約金額・契約日) の変更 */
  | "order_change"
  /** 顧客の重要な情報 (氏名・住所・電話など) の変更 */
  | "customer_change"
  /** ほかの店舗の完了した案件のお客様の閲覧の申請 (閲覧の範囲 = 承認制のとき。承認から決まった日数だけ閲覧のみで見られる。src/lib/case-access.ts) */
  | "record_view"
  /** 受注の引取日・納品日 (品目ごと) の変更。はじめて入れる日程は承認なし、登録済みの日程の変更だけ (src/lib/handover.ts) */
  | "handover_change"
  /** 案件の施工店舗 (= 売上の店舗) の変更。予定表から申請し、今の施工店舗の店長が承認する (src/lib/case-store.ts) */
  | "store_change"
  /** 問い合わせの削除 (店舗スタッフの申請。所属店舗の店長が承認。店長以上は承認なしで削除。src/lib/inquiry-delete.ts) */
  | "inquiry_delete"
  /** 顧客の削除 (二重登録・誤って登録したお客様。店舗スタッフの申請。所属店舗の店長が承認。changes の mergeInto = 記録を移す統合先。src/lib/customer-delete.ts) */
  | "customer_delete"
  /** 案件の削除 (お客様のご要望 2026-11-28「■1」: 見積・受注のある案件は管理者の承認、問い合わせだけの案件は店長は承認なし・一般社員は店長の承認。src/lib/case-delete.ts) */
  | "case_delete"
  /** 案件のお客様の付け替え (同じ決まり。changes の customerId = 付け替え先・scope = case / inquiry。src/lib/customer-link.ts) */
  | "case_relink";

/** returned = 差戻し (修正して再申請) / rejected = 却下 / cancelled = 取下げ */
export type ApprovalStatus = "pending" | "approved" | "returned" | "rejected" | "cancelled";

export interface Approval {
  id: string;
  type: ApprovalType;
  targetId: string;
  title: string;
  amount: number;
  storeId: StoreId;
  requestedBy: string;
  requiredRole: "store_manager" | "admin";
  status: ApprovalStatus;
  requestComment?: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionComment?: string;
  createdAt: string;
  /** 変更の申請 (order_change / customer_change) の内容。承認すると after の値を反映する */
  changes?: AuditChange[];
}

export type AuditAction =
  | "create"
  | "update"
  | "delete"
  | "approve"
  | "reject"
  | "submit"
  | "send"
  | "status"
  | "login"
  | "logout"
  | "export"
  | "import"
  /** 閲覧 (住宅地図の PDF など、閲覧の記録が必要なもの) */
  | "view";

export interface AuditChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface AuditLog {
  id: string;
  at: string;
  userId: string;
  action: AuditAction;
  entity: string;
  entityId: string;
  entityLabel: string;
  summary: string;
  changes?: AuditChange[];
  storeId?: StoreId;
}

export type RelatedType =
  | "inquiry"
  | "quote"
  | "order"
  | "invoice"
  | "expense"
  | "purchase"
  | "customer"
  | "supplier";

/**
 * 外部とのやりとり (お客様・協力業者・仕入先との連絡の記録)。
 * お客様とのやりとりは customerId、協力業者・仕入先とのやりとりは supplierId を持つ (両方を持つこともある。例: 協力業者と案件の打合せ)
 */
export interface CommLog {
  id: string;
  customerId?: string;
  channel: Channel;
  direction: "inbound" | "outbound";
  subject: string;
  body: string;
  at: string;
  userId: string;
  relatedType?: RelatedType;
  relatedId?: string;
  /** 協力業者・仕入先 */
  supplierId?: string;
  /** 閲覧範囲の店舗 (登録時に案件・お客様の店舗から決める) */
  storeId?: StoreId;
  /** 相手の担当者名 */
  contactName?: string;
  /** 送信履歴 (メール・LINE・Chatwork で送ったとき) */
  deliveryId?: string;
}

export type ThreadKind = "request" | "report" | "question" | "notice";

/** 業務依頼の進み方: 依頼 → 確認 (受付) → 報告 → 依頼者の確認 (完了) */
export type TaskStatus = "requested" | "acknowledged" | "reported" | "confirmed";

export interface Thread {
  id: string;
  title: string;
  kind: ThreadKind;
  storeId?: StoreId;
  createdBy: string;
  participants: string[];
  relatedType?: RelatedType;
  relatedId?: string;
  relatedLabel?: string;
  status: "open" | "done";
  createdAt: string;
  updatedAt: string;
  /** 業務依頼の担当者 (依頼先) */
  assigneeIds?: string[];
  /** 業務依頼の期限 */
  dueDate?: string;
  /** 期限の日時 (本日 12 時まで・本日中・明日中・日時を指定。src/lib/inquiry-flow.ts)。過ぎたら自動で再通知する */
  dueAt?: string;
  /** 依頼先の店舗 (担当者を決めずに店舗へ依頼したとき。依頼先 assigneeIds は店舗のメンバー) */
  assigneeStoreId?: StoreId;
  /** 依頼の種類 (schedule = 訪問日程の打ち合わせ / contact = お客様へ連絡 / other) */
  purpose?: "schedule" | "contact" | "other";
  /** 期限を過ぎたときの自動の再通知 (最後の日時・回数) */
  remindedAt?: string;
  remindCount?: number;
  taskStatus?: TaskStatus;
  acknowledgedAt?: string;
  reportedAt?: string;
  confirmedAt?: string;
  confirmedBy?: string;
  /** 案件への依頼 (メンション) の種類 (予定表・案件の画面から。お客様のご要望 2026-11-25「⑪」。src/lib/case-requests.ts) */
  caseRequest?: CaseRequestKind;
  /** 依頼を送った予定 (予定表の小さな画面から送ったとき) */
  eventId?: string;
}

/** 案件への依頼の種類: 日程変更依頼 / 仕様変更依頼 / クレーム・手直し / その他 */
export type CaseRequestKind = "schedule_change" | "spec_change" | "claim" | "other";

/**
 * 案件の変更のお知らせ (お客様のご要望 2026-11-25「⑥ 変更時の通知・履歴」。src/lib/change-notices.ts)
 * 予定の変更・削除、明細・仕様・金額、作業の担当、お客様の付け替え、施工店舗・現場の住所などを変えたときに、
 * 担当店舗のメンバー (と設定により本部・管理者) に届ける。どの案件の・何を (変更前 → 変更後)・いつ・誰が。案件ごとの履歴にもなる
 */
export interface ChangeNotice {
  id: string;
  at: string;
  /** 変更した人 */
  actorId: string;
  /** 案件の担当店舗 (知らせる店舗) */
  storeId: StoreId;
  /** 案件のいちばん進んだ記録 (受注 → 見積 → 問い合わせ)。案件のない予定は schedule、お客様だけのときは customer */
  targetType: "order" | "quote" | "inquiry" | "schedule" | "customer";
  targetId: string;
  /** 案件の記録の ID (問い合わせ・見積・受注。案件ごとの履歴を引く) */
  caseIds: string[];
  /** 案件番号 (O-2026-0012 など) */
  number?: string;
  /** お客様と件名 (例: 山田 花子 様 · 和室6畳 表替え) */
  title: string;
  customerId?: string;
  /** 何の変更か (例: 予定の変更 / 予定の削除 / 明細・金額の変更 / 作業の担当の変更) */
  topic: string;
  /** 変更の内容 (項目・変更前・変更後) */
  lines: ChangeNoticeLine[];
  /** 開く画面 */
  href: string;
  /** 知らせる人 (変更した人を除く) */
  recipients: string[];
  /** 読んだ人 */
  readBy: string[];
}

export interface ChangeNoticeLine {
  label: string;
  before?: string;
  after?: string;
}

/** 業務依頼の操作を記録した投稿 (ack = 確認・受付 / report = 報告 / confirm = 依頼者の確認 / reopen = 差し戻し) */
/** keep = 予定の登録で依頼を完了にしなかった (依頼は対応中のまま。自動の完了 src/lib/request-autoclose.ts はこの時刻より後の記録だけを見る) */
export type MessageEvent = "ack" | "report" | "confirm" | "reopen" | "keep";

export interface Message {
  id: string;
  threadId: string;
  userId: string;
  body: string;
  at: string;
  mentions: string[];
  event?: MessageEvent;
}

/** 現金出納 (店舗の手元現金の入出金) */
/** payment_void = 入金の取消し (記帳した現金の入金を逆の行で打ち消す) */
export type CashSource = "manual" | "opening" | "payment" | "payment_void" | "expense" | "purchase";

export interface CashEntry {
  id: string;
  number: string;
  storeId: StoreId;
  date: string;
  direction: "in" | "out";
  amount: number;
  /** 科目・区分 (例: 売掛金回収・消耗品費・銀行預入・小口現金補充) */
  account: string;
  /** 相手 (お客様・支払先) */
  counterparty?: string;
  description: string;
  /** manual = 手入力 / opening = 繰越 (期首の残高) / payment・expense・purchase = 入金・経費精算・仕入の支払から自動で記帳 */
  source: CashSource;
  /** 自動で記帳した元の記録 (入金・経費・仕入請求書の ID) */
  sourceId?: string;
  /** 店番: 出金の経費を負担する店舗 (税理士に渡す現金出納帳の「店番」と、会計データの部門。空 = 店番を書かない。src/lib/cash-marks.ts) */
  burdenStoreId?: StoreId;
  /** 軽減税率 8% の支払 (現金出納帳の「税率」) */
  reducedTax?: boolean;
  /** 適格請求書発行事業者でない相手への支払 (現金出納帳の「インボイス」= 非) */
  nonInvoice?: boolean;
  recordedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 社内資料 (ナレッジ) の出どころ: 画面で登録 / Google スプレッドシートから同期 / ファイルから取込 */
export type KnowledgeSource = "manual" | "sheet" | "file";

/** 社内資料 (ナレッジ)。AI アシスタントが回答の根拠に使う (商品・価格の目安、施工の手順、社内ルール、よくある質問など) */
export interface KnowledgeEntry {
  id: string;
  title: string;
  body: string;
  /** 分類 (例: 商品・価格 / 施工 / 社内ルール / よくある質問) */
  category: string;
  tags: string[];
  source: KnowledgeSource;
  /** 取込元 (sheet:<シートの設定 ID>:<行の見出し> / ファイル名) */
  sourceRef?: string;
  /** false = AI の回答に使わない (一時的に止める) */
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
  /**
   * 閲覧できる人 (AI の回答にも同じ範囲で使う): all = 全員 (既定) / manager = 店長・本部・管理者 / hq = 本部・管理者 / admin = 管理者のみ
   * 判定は permissions.ts の canViewKnowledge
   */
  visibility?: KnowledgeVisibility;
  /** 日付 (議事録の会議の日・決定事項の日など。AI が「いつ決まったか」を答えるのに使う) */
  recordDate?: string;
  /**
   * 内容の管理 (2026-11。src/lib/knowledge-review.ts):
   * 担当者 (内容に責任を持ち、定期的に確かめる社員の ID)・次に確かめる日・確かめる間隔 (日)・最後に確かめた日時と人。
   * 次に確かめる日を過ぎると「確認期限切れ」(担当者への通知・AI は古い可能性を添える)
   */
  ownerId?: string;
  reviewDue?: string;
  reviewIntervalDays?: number;
  reviewedAt?: string;
  reviewedBy?: string;
  /** 議事録の項目 (会議名・日付・種類・場所・参加者・議題・決定事項・宿題・本文。src/lib/minutes.ts) */
  meeting?: KnowledgeMeeting;
  /** マニュアル・覚書の部分の位置 (資料庫から登録した資料の名前・節・何番目の部分か) */
  outline?: KnowledgeOutline;
  /** 資料庫から登録した内容を画面で直した日時 (あれば資料の読み直しで上書き・削除しない) */
  editedAt?: string;
}

export type KnowledgeVisibility = "all" | "manager" | "hq" | "admin";

export type DeliveryChannel = "email" | "line" | "chatwork";
/** sent = 送信 / failed = 送信失敗 / skipped = 送信の設定がないため記録のみ */
export type DeliveryStatus = "sent" | "failed" | "skipped";

/** 送信履歴 (メール・LINE・Chatwork で外部へ送った通知・帳票・連絡) */
export interface Delivery {
  id: string;
  channel: DeliveryChannel;
  /** 宛先 (メールアドレス・LINE のユーザー ID・Chatwork のルーム ID) */
  recipient: string;
  /** 宛先の名前 (お客様・社員・協力業者) */
  recipientLabel?: string;
  subject?: string;
  body: string;
  /** 添付したファイル名 */
  attachments?: string[];
  status: DeliveryStatus;
  error?: string;
  /** notify = 社内通知 / document = 見積書・請求書の送付 / message = 個別の連絡 / test = 接続の確認 */
  purpose: "notify" | "document" | "message" | "test" | "schedule_offer";
  relatedType?: RelatedType | "approval" | "thread" | "purchase_order";
  relatedId?: string;
  /** 送信した人 (自動の通知は操作した人) */
  userId: string;
  createdAt: string;
}

/**
 * 予定の種別
 * - 案件の予定: 問い合わせ・見積・受注に紐づけて登録する (現地調査〜顧客訪問)
 * - 社内・その他の予定: 案件と関係なく自由に登録する (会議〜その他)
 */
export type ScheduleKind =
  /** 見積り (お客様のお宅で見積もり。お客様の言い方の「見積」「見積予定」) */
  | "survey"
  /** 現地調査 (現調。工事の前に現場を調べる。お客様のご要望 2026-11-24「■ 問い合わせ受付後の業務フロー ③」= 見積・現見・現調を分ける) */
  | "site_survey"
  /** 現場見積 (現見): 現場で見積もりをして、そのまま工事に移る (お客様のご要望 2026-11-24「■2」。通常の見積り・現地調査と分けて表示) */
  | "onsite_quote"
  | "measure"
  | "pickup"
  | "delivery"
  | "install"
  /** リフォーム (リフォーム工事。お客様のご要望 2026-11-27「■1 予定の種別にもリフォーム」。施工と同じ扱い = 作業の担当の施工・作業日報の施工) */
  | "reform"
  | "visit"
  /** 点検 (施工のあとのお客様宅の点検。お客様のご要望 2026-12-04「■5 予定表のアイコンに『点検』」。点検の電話をした人は inspectionBy) */
  | "inspection"
  /** 来店 (お客様が店舗・ショールームに来られる予定。お客様のご要望 2026-12-07「■3 予定表に来店アイコン」) */
  | "store_visit"
  /** 持込 (お客様が品物 (襖・障子・網戸・畳など) を店舗に持ち込む予定。お客様のご要望 2026-12-17「■9 予定表のアイコンに『持込』」) */
  | "carry_in"
  /** 引上げ (品物を引き上げる予定。お客様のご要望 2026-12-17「■9 予定表のアイコンに『引上げ』」) */
  | "pull_back"
  /** 現場管理 (工事・施工の現場の確認・立ち会い。お客様のご要望 2026-11-23「予定表のアイコン: 見積り・現場管理」) */
  | "site"
  /** 発注 (材料・外注の発注の予定。お客様のご要望 2026-11-28「■2 予定表のアイコンに『発注』」) */
  | "purchase"
  | "meeting"
  | "gathering"
  | "company"
  | "event"
  | "leave"
  | "other";

export interface ScheduleEvent {
  id: string;
  title: string;
  kind: ScheduleKind;
  /** 開始日 (YYYY-MM-DD) */
  date: string;
  /** 終了日。複数日にわたる予定のみ (単日は省略) */
  endDate?: string;
  /** 開始・終了時刻 (HH:MM)。省略時は終日。複数日の予定では「各日の時間帯」 */
  startTime?: string;
  endTime?: string;
  /** 時刻未定で午前 / 午後だけ決まっている予定 (予定表スプレッドの AM / PM 欄) */
  slot?: "am" | "pm";
  /** 予定を管理する店舗 (どの店舗のカレンダーに載るか) */
  storeId: StoreId;
  /** 全社共通の予定 (全店舗のカレンダーに表示。社内行事・全社会議など) */
  companyWide?: boolean;
  /** 担当者・参加者 (店舗をまたいで指定可) */
  assigneeIds: string[];
  /** 案件 (問い合わせ → 見積 → 受注) とお客様への紐づけ。登録時に案件の連鎖をたどって埋める */
  customerId?: string;
  inquiryId?: string;
  quoteId?: string;
  orderId?: string;
  /** order: 受注の施工予定 (施工期間・施工担当・現場住所) と双方向に連動する予定 / import: 予定表スプレッドから移行 */
  source?: "manual" | "order" | "import";
  /** 取込元 (ファイル#シート!行) */
  sourceRef?: string;
  /** 繰り返し登録した予定のまとまり */
  seriesId?: string;
  location?: string;
  memo?: string;
  /**
   * 仕事内容を手で決めたもの (予定表のチップの「タ12 フ6 シ4 ア2」。お客様のご要望 2026-11-24)。
   * 空なら自動 (見積の明細・件名・メモから。src/lib/schedule-work.ts)
   */
  work?: string;
  /**
   * 点検の予定: 点検の電話をした社員 (点検インセンティブ = 点検 1 件 × 500 円。お客様宅に行って初めて発生 = 予定の日が過ぎたもの。
   * src/lib/hr/incentive-month.ts)。空 = 点検ではない
   */
  inspectionBy?: string;
  createdBy?: string;
  createdAt?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export type DocumentKind =
  | "handwritten_quote"
  | "drawing"
  | "site_document"
  | "supplier_invoice"
  | "receipt"
  | "contract"
  | "survey_postcard"
  /** 受付 (問い合わせの手書きメモの写真・話して入力・通話の文字起こし。src/lib/reception.ts。画面は /inquiries/reception) */
  | "reception"
  | "other";

/** failed = AI の読取に失敗 (手入力で登録するか、読み取り直す) */
export type DocumentStatus = "uploaded" | "extracted" | "failed" | "confirmed" | "discarded";

export interface CapturedDocument {
  id: string;
  kind: DocumentKind;
  fileName: string;
  uploadedBy: string;
  storeId: StoreId;
  uploadedAt: string;
  status: DocumentStatus;
  /** AI/OCR による読取結果 (構造化 JSON) */
  extracted?: Record<string, unknown>;
  confidence?: number;
  /** 登録先 (見積・経費・仕入請求書、または図面・施工資料を保存した受注・問い合わせ・顧客) */
  linkedType?: "quote" | "expense" | "purchase" | "order" | "inquiry" | "customer" | "survey";
  linkedId?: string;
}

/** 設定 (id ごとに 1 行。値は JSON。例: "documents" = 帳票に載せる会社情報・登録番号・振込先) */
export interface AppSetting {
  id: string;
  value: Record<string, unknown>;
  updatedBy?: string;
  updatedAt: string;
}

/** 添付ファイルの登録先 (document = 書類取込の元画像。見積・経費・仕入に登録すると、その記録へ付け替える) */
export type AttachmentParent = "customer" | "inquiry" | "quote" | "order" | "expense" | "purchase" | "document";

/**
 * 添付ファイル (資料・写真)。本体はこのサーバー (VPS) のディスク (src/lib/storage.ts。本番: /srv/ichijoya/data/uploads) に置き、
 * ここには台帳 (どの記録の添付か・誰がいつ登録したか) だけを持つ
 */
/** 資料の種類 (src/lib/attachment-category.ts) */
export type AttachmentCategory = "site_plan" | "measure" | "site_photo" | "before" | "after" | "doc";

export interface Attachment {
  id: string;
  parentType: AttachmentParent;
  parentId: string;
  /** 顧客 360 に集めるための顧客 ID (登録先から自動で設定) */
  customerId?: string;
  /** 閲覧権限の判定に使う店舗 (登録先の店舗) */
  storeId: StoreId;
  kind: "photo" | "file";
  fileName: string;
  contentType: string;
  size: number;
  storageKey: string;
  /** 一覧用の縮小画像 (写真のみ) */
  thumbKey?: string;
  width?: number;
  height?: number;
  caption?: string;
  /** 資料の種類 (現場図面・採寸図・現場の写真・施工前・施工後・資料。src/lib/attachment-category.ts)。お客様のご要望 2026-11-25「⑤」 */
  category?: AttachmentCategory;
  /** 書き込みをして保存した写真の元の写真 (元の写真は残す) */
  derivedFrom?: string;
  /** 撮影日時 (写真の Exif、なければファイルの更新日時) */
  takenAt?: string;
  uploadedBy: string;
  uploadedAt: string;
  /** フォルダの名前 (空 = 未分類。お客様のご要望 2026-12-13「■6」。src/lib/attachment-folders.ts) */
  folder?: string;
}

/** 会社の休業日 (休日カレンダー) */
export interface CompanyHoliday {
  id: string;
  date: string;
  label: string;
}

/** お客様アンケート (アンケートハガキの回答) */
export interface SurveyResponse {
  id: string;
  receivedAt: string;
  postcardNo?: string;
  storeId: StoreId;
  orderId?: string;
  customerId?: string;
  phoneScore?: number;
  salesName?: string;
  salesUserId?: string;
  /** ② 営業担当 (複数のことがある。お客様のご要望 2026-12-23「■2」。1 人目は salesUserId にも入れる) */
  salesUserIds?: string[];
  salesScore?: number;
  craftsmanName?: string;
  craftsmanUserId?: string;
  craftsmanScore?: number;
  finishScore?: number;
  priorities?: string;
  media?: string;
  wouldUseAgain?: string;
  sourceRef?: string;
  /** はがきに書かれた回答日 (写真の取込では使わない。手入力・移行データ) */
  answeredOn?: string;
  /** KPI の集計月 (YYYY-MM。スプレッドシートの「月」の列・取込で選んだ郵便の消印の月)。空 = 回答日 → 登録日の月 (src/lib/kpi-core.ts の surveyKpiDate) */
  countMonth?: string;
  /** ① 電話対応の評価対象 (事務担当) */
  clerkUserId?: string;
  /** ②③ の評価対象 (納品担当。複数のことがある。salesUserId・craftsmanUserId を含む) */
  deliveryUserIds?: string[];
  /** ⑤ ご利用にあたって重視されたこと (複数回答) */
  priorityList?: string[];
  /** ⑥ 何を見てご依頼いただいたか (複数回答) */
  mediaList?: string[];
  /** ⑧ ご指摘・お褒めの言葉 (自由記述) */
  comment?: string;
  /** ⑧ の分類 (AI またはルールで付ける。例: 仕上がり・職人の対応・説明・提案) */
  commentTags?: string[];
  /** ⑧ の内容の種類 */
  commentTone?: "praise" | "request" | "complaint" | "neutral";
  /** 取込書類 (はがきの写真) */
  documentId?: string;
  /** import = スプレッドシートから移行 / capture = はがきの写真から登録 / manual = 画面で入力 */
  source?: "import" | "capture" | "manual";
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** クレーム・手直し (手直し 1 点 / クレーム 2 点 / クレーム＋手直し 3 点) */
export type QualityKind = "rework" | "claim" | "claim_rework";

export interface QualityIssue {
  id: string;
  number: string;
  /** 案件 (受注)。スプレッドシートから取り込んだ記録・LINE の報告から登録した記録は、案件が決まるまで空 (現場名 siteName で分かる) */
  orderId?: string;
  customerId?: string;
  /** 現場名 (案件にひも付く前の記録。例: （滑石）坂西邸) */
  siteName?: string;
  /** 発生のきっかけ (点検 DM・点検電話・アンケート・電話・LINE・現場 など) */
  origin?: string;
  /** 取り込んだ元 (sheet:claims:… = スプレッドシート「お客様アンケート集計表」の行。画面で登録した記録は空) */
  sourceRef?: string;
  /** 集計する店舗 (登録時の案件の担当店舗) */
  storeId: StoreId;
  kind: QualityKind;
  /** 登録時のポイント (ルールを後で変えても、登録済みの点数は変わらない) */
  points: number;
  /** 発生日 (集計期間の判定に使う) */
  occurredOn: string;
  /** 対象の担当者 (納品担当など) */
  responsibleUserIds: string[];
  /** 内容 */
  description: string;
  /** 原因 */
  cause?: string;
  /** 対策 (再発防止) */
  countermeasure?: string;
  status: "open" | "resolved";
  resolvedOn?: string;
  /** ポイントを付ける単位 (原因で決める): store = 案件の店舗 / office = 事務 */
  attribution?: "store" | "office";
  /** カテゴリー (精度・確認不足・説明不足・その他) */
  category?: string;
  /** false = 記録のみで集計しない (点検 DM・点検電話から分かったもの、お客様が原因のものなど) */
  counted?: boolean;
  reportedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Google の口コミ (口コミをいただいた担当者にポイント。月ごとに集計し、翌月末に支給) */
export interface GoogleReview {
  id: string;
  /** 口コミの投稿日 (集計月の判定に使う) */
  postedOn: string;
  storeId: StoreId;
  /** ポイントの対象の担当者 (空 = 担当者未確定。Google から取り込んだ口コミは返信の文の名前で決める。src/lib/review-staff.ts) */
  userId: string;
  reviewerName?: string;
  /** 星の数 (1〜5) */
  rating?: number;
  comment?: string;
  /** 写真つきの口コミ (Google の API には写真の有無がないため、Google から取り込んだ口コミも人が一覧で決める) */
  hasPhoto?: boolean;
  /** 登録時のポイント (星の評価・コメント・写真 で 1 点ずつ) */
  points: number;
  orderId?: string;
  customerId?: string;
  note?: string;
  /** 取り込んだ元 (sheet:reviews:… = スプレッドシート「お客様アンケート集計表」の Google口コミ集計 の行。画面で登録した口コミは空) */
  sourceRef?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Google の口コミの名前 (accounts/…/locations/…/reviews/…)。Google から取り込んだ口コミ・取り込みで結び付けた口コミ (お客様のご要望 2026-12-11「■12」。src/lib/google-reviews.ts) */
  googleId?: string;
  /** コメントあり (コメントの文を残さない口コミも) */
  hasComment?: boolean;
  /** 当社の返信の文 (空 = 返信なし) */
  reply?: string;
  repliedAt?: string;
  /** 返信の文で名乗った名前 (社員に当たらないときも残す) */
  staffName?: string;
  /** 担当者の決め方 (reply = 返信の名前から自動 / manual = 人が選んだ。manual は取り込みで変えない) */
  staffBy?: "reply" | "manual";
  /** Google の更新日時 (変わったときだけ取り込み直す) */
  googleUpdatedAt?: string;
  /** 返信がないことを店舗に知らせた (業務依頼の ID) */
  unrepliedNotice?: { at: string; threadId: string };
  /** google = Google から取り込んで作った口コミ (手入力・スプレッドシートの口コミに結び付けたものは空) */
  source?: "google";
  /** 集計に入れない理由 (before_count = 集計を始める日より前に投稿された、Google から取り込んだ口コミ。src/lib/google-reviews.ts の isCountedReview) */
  uncounted?: "before_count";
  /** Google で消えた口コミ (1 日 1 回の読み直しで見つからなかった日時。集計に入れない。記録は残す) */
  removedAt?: string;
}

/**
 * アンケートの過去の集計 (スプレッドシート「お客様アンケート集計表」の H26〜R4 の集計表)。
 * はがき 1 枚ごとの回答がない年度の、店舗 × 設問 × 回答 の件数 (期間の合計)。システムの回答 (surveys) と年度ごとに比べる
 */
export interface SurveyHistoryRow {
  id: string;
  /** 年度の表示 (シートの見出し。H26・R2 など) */
  fiscalLabel: string;
  /** 集計の始まりの年 (西暦。H26 = 2014、R2 = 2020) */
  startYear: number;
  /** 集計した期間 (シートの列の見出し。例: 2020年7月〜2021年6月) */
  period: string;
  /** 店舗 (店舗別の表。全社の表は空) */
  storeId?: StoreId;
  /** 設問 (回答数・電話応対・営業担当者・職人の対応・工事の仕上り・重視したこと・情報媒体・次回) */
  question: string;
  /** 回答 (大変満足・チラシ など。回答数の行は空) */
  answer: string;
  count: number;
  /** 取り込んだ元 (sheet:history:<シート>:<店舗>:<設問>:<回答>) */
  sourceRef: string;
  importedAt: string;
}

/** 資料台帳 (Google ドライブで共有された業務資料 1 ファイル) */
export interface SourceFile {
  id: string;
  folder: string;
  folderName: string;
  path: string;
  name: string;
  ext: string;
  kind: "spreadsheet" | "document" | "pdf" | "image" | "media" | "other";
  bytes?: number;
  modifiedOn?: string;
  driveUrl?: string;
  status: string;
  /** システムのどのデータに取り込んだか (未設定 = 台帳に記録のみ) */
  importedTo?: string;
}

/** 現場写真台帳 (現場ごとの写真フォルダ。画像は Google ドライブに置いたまま) */
export interface PhotoAlbum {
  id: string;
  title: string;
  date?: string;
  area?: string;
  customerName?: string;
  customerId?: string;
  storeId: StoreId;
  photoCount: number;
  driveUrl?: string;
  sampleFiles: string[];
}

/* ---------------- 発注書・FAX (仕入先への発注と、クラウド FAX の送受信) ---------------- */

/**
 * 発注書の状態
 * draft = 下書き / issued = 発行済み (送信待ち。印刷して FAX 機で送ることもできる) / sent = 送信済み /
 * completed = 完了 (納品・回答まで済み。返信 FAX のひも付け候補から外れる) / cancelled = 取消
 */
export type PurchaseOrderStatus = "draft" | "issued" | "sent" | "completed" | "cancelled";

/** 発注書の明細。1 枚の発注書に、別の案件 (受注) の明細を混ぜられる */
export interface PurchaseOrderLine {
  id: string;
  /** 案件 (受注) の ID と番号 (番号は明細を作ったときの控え。発注書・返信 FAX の照合に使う) */
  orderId?: string;
  orderNumber?: string;
  /** 商品マスタから選んだとき */
  productId?: string;
  /** 商品名 */
  name: string;
  /** 品番 */
  code?: string;
  /** 仕様 (等級・サイズ・色など) */
  spec?: string;
  qty: number;
  unit: string;
  /** 希望納期 (明細ごと。空のときは発注書の希望納期) */
  dueDate?: string;
  notes?: string;
  /** 単価 (任意。入れた明細があるときだけ、発注書に単価・金額を載せる) */
  unitPrice?: number;
  /** 材料発注の行の印 (材料発注から作った明細。auto:… / mo:…。発注書を送ったら材料を「発注済み」にする) */
  materialKey?: string;
  /**
   * 売上区分 (管理会計の品目の ID: tatami 畳 / fusuma 襖 (障子・網戸を含む) / curtain カーテン / reform リフォーム / own 自社商品 / misc 諸経費)。
   * 発注書に印字し、仕入先の請求書の明細の材料費の区分・店舗の振り分けに使う (お客様のご要望 2026-12-08。src/lib/sales-category.ts)
   */
  itemCategory?: string;
}

export interface PurchaseOrder {
  id: string;
  /** 発注番号 (例: PO-2026-0001)。返信 FAX の照合に使うため、発注書の上部に大きく載せる */
  number: string;
  supplierId: string;
  /** 発注元の店舗 (閲覧・操作の範囲) */
  storeId: StoreId;
  status: PurchaseOrderStatus;
  /** 発注日 */
  issuedOn: string;
  /** 希望納期 (発注書全体) */
  desiredDate?: string;
  /** 納品先 (名称。例: 合志店 / 現場直送) と住所 */
  deliveryPlace: string;
  deliveryAddress?: string;
  lines: PurchaseOrderLine[];
  /** 明細の案件 (受注) の ID (明細から自動で作る。検索・FAX のひも付け用) */
  orderIds: string[];
  notes?: string;
  /** お客様の氏名・電話番号を発注書に載せる (現場直送などで必要なときだけ。既定は載せない) */
  showCustomer?: boolean;
  /** 送信先の FAX 番号 (空のときは仕入先の FAX 番号) */
  faxTo?: string;
  /** 版 (送信したあとに内容を直すたびに +1。発注書に「第2版 (訂正)」と載せる) */
  version: number;
  /** 複製元の発注書 */
  copiedFrom?: string;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
  issuedAt?: string;
  sentAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  /** 発注書の様式 (お客様のご要望 2026-12-09。空 = 通常の材料発注書)。カーテン縫製原票の項目・手書きの発注書の取り込み */
  formSheet?: PoFormSheet;
}

/**
 * 発注書の様式 (お客様のご要望 2026-12-09「カーテン縫製・その他の発注書」)
 * standard = 通常の材料発注書 / curtain = カーテン縫製原票 (A4 横) / freehand = フリーハンド用の発注書 (A4 縦・手書き) /
 * tategu = 建具注文表 (A4 横・手書き)。手書きの様式は印刷 → 手書き → 撮影・スキャンして取り込み (scans) → FAX で送る
 */
export type PoFormKind = "standard" | "curtain" | "freehand" | "tategu";

/** カーテン縫製原票の 1 行 (イ〜タ。寸法は mm の文字のまま) */
export interface PoCurtainRow {
  /** 品名 (生地の品番) */
  item: string;
  repeat?: string;
  /** 出来上り寸法 巾 (W)・丈 (H) */
  w?: string;
  h?: string;
  /** 両開き・片開き */
  sides?: "両" | "片";
  /** 裁切り寸法 巾 (W)・丈 (H) (縫製所が書くことが多い) */
  cutW?: string;
  cutH?: string;
  /** タッセル (本) */
  tassel?: string;
  /** ヒダ取り (倍率) */
  pleat?: string;
  /** 芯地巾 */
  shin?: string;
  /** フック (A・B / AJ A・B) */
  hook?: string;
  /** パーマネント加工 */
  permanent?: "有" | "無";
  /** 窓数 */
  windows?: string;
  /** 取付場所 */
  place?: string;
}

/** 取り込んだ手書きの発注書 (撮影・スキャン。本体は storage.ts の purchase-orders/<発注書>/) */
export interface PoScan {
  key: string;
  name: string;
  contentType: string;
  size: number;
  pages: number;
  at: string;
  by: string;
}

export interface PoFormSheet {
  kind: PoFormKind;
  /** カーテン縫製原票 */
  curtain?: {
    rows: PoCurtainRow[];
    /** タッセル個数・レール m 数・備考 (縫製の指示) */
    tassels?: string;
    railM?: string;
    remarks?: string;
  };
  /** フリーハンド・建具注文表: 件名 (例: 網戸新調) と、枠の中に先に印字しておく文 (例: 枠: / ネット: / モヘア:) */
  subject?: string;
  body?: string;
  /** 取り込んだ手書きの発注書 (選んだ順に 1 つの PDF にして送る) */
  scans?: PoScan[];
  /** カーテン縫製原票: 引き継いだ生地の発注書 (お客様のご要望 2026-12-21「■5」。src/lib/curtain-sewing.ts) */
  fabricPoIds?: string[];
}

export type FaxDirection = "inbound" | "outbound";

/**
 * FAX の状態
 * - 送信: queued = 受付済み / sending = 処理中 / sent = 成功 / failed = 失敗 /
 *         unknown = 要確認 (通信が途中で切れ、FAX サービスが受け付けたか分からない。自動では再送しない) / manual = FAX 機で送信 (記録のみ)
 * - 受信: received
 */
export type FaxStatus = "queued" | "sending" | "sent" | "failed" | "unknown" | "manual" | "received";

/**
 * 受信 FAX の仕分け
 * auto = 登録済みの番号 (仕入先・顧客) からの FAX。自動で業務の一覧に入る /
 * review = 要確認 (未登録の番号。担当者が「取り込む」「不要」を選ぶ) / accepted = 担当者が取り込んだ /
 * junk = 不要 (通常の一覧から外す。削除はしない。「戻す」で復旧できる)
 */
export type FaxTriage = "auto" | "review" | "accepted" | "junk";

/** AI の判定: business = 業務関連 / ad = 広告・営業 / unknown = 判定不能 */
export type FaxAiLabel = "business" | "ad" | "unknown";

/** 受信 FAX の AI 判定・読み取りの結果 (担当者の判断で上書きしない。判断は triage・decidedBy に残す) */
export interface FaxAiResult {
  label: FaxAiLabel;
  /** 信頼度 0〜1 */
  confidence: number;
  reason: string;
  /** 書類に書かれた送信元の名前・FAX 番号 */
  senderName?: string;
  senderFax?: string;
  /** 書類の種類 (例: 注文請書・納期回答・請求書・広告) */
  documentType?: string;
  summary?: string;
  /** 読み取った発注番号・案件番号 (書かれたとおりを正規化したもの。システムにない番号も含む) */
  poNumbers: string[];
  orderNumbers: string[];
  /** 書類に書かれた宛先 (当社の店舗名・部署。例: 一畳屋 玉名店 御中)。届いた番号で店舗が決まらないときの店舗の判別に使う */
  addressee?: string;
  provider: string;
  model?: string;
  at: string;
  error?: string;
}

/**
 * 受信 FAX の店舗をどう決めたか (お客様のご要望 2026-12-08「■8」)。
 * line = 届いた番号 (店舗の FAX 番号) / upload = 店舗の社員が画面から登録 / po = 発注書の店舗 / order = 案件の店舗 /
 * customer = 送信元のお客様の店舗 / addressee = 書類に書かれた宛先 (AI の読み取り) / manual = 本部・管理者が振り分けた。
 * 空 (かつ店舗が本部) = 店舗を判別できない「振り分け待ち」
 */
export type FaxStoreBy = "line" | "upload" | "po" | "order" | "customer" | "addressee" | "manual";

/** FAX の処理の記録 (送信の受付・状態の変化・再送・エラー・AI 判定・ひも付け・仕分け) */
export interface FaxEvent {
  at: string;
  kind: "queued" | "submit" | "accepted" | "status" | "retry" | "error" | "received" | "ai" | "link" | "triage" | "manual" | "check" | "store" | "notify";
  status?: FaxStatus;
  note: string;
  userId?: string;
  /** notify = プッシュ通知を送った店舗 (振り分け待ちのときは "sort")。同じ FAX を同じ店舗に二度知らせない */
  storeId?: string;
}

/** FAX の送受信履歴。PDF の本体は VPS のディスク (src/lib/storage.ts) に置き、ここにはパスだけを持つ */
export interface FaxMessage {
  id: string;
  /** 番号 (例: FX-2026-0001) */
  number: string;
  direction: FaxDirection;
  status: FaxStatus;
  /** 受信の仕分け (送信は持たない) */
  triage?: FaxTriage;
  /** 相手の FAX 番号 (数字だけ。受信は送信元、送信は送信先) */
  remoteNumber: string;
  /** 相手の名前 (送信時の宛先・受信の発信元の表示) */
  remoteName?: string;
  /** 自社の FAX 番号 */
  localNumber?: string;
  /** 受信日時・送信の操作日時 */
  at: string;
  /** 送信が完了した日時 */
  completedAt?: string;
  pages?: number;
  /** PDF (または画像) のパス・ファイル名 */
  fileKey?: string;
  fileName: string;
  size?: number;
  contentType: string;
  /** mock = 模擬 (サンプルデータの検証環境のみ) / upload = 画面から登録 / manual = FAX 機で送信 / ほかは FAX サービスの名前 */
  provider: string;
  /** FAX サービスでの ID と、重複登録を防ぐ一意の参照 (provider:ID) */
  providerId?: string;
  providerRef?: string;
  /** 送信の操作ごとのキー (二重送信の防止。同じキーの送信は 1 回だけ) */
  idempotencyKey?: string;
  supplierId?: string;
  customerId?: string;
  purchaseOrderId?: string;
  /** 送信した発注書の版 */
  poVersion?: number;
  /** 関連する案件 (受注)。発注書の明細の案件・読み取った案件番号 */
  orderIds: string[];
  /** 閲覧範囲の店舗 (受信は届いた番号の店舗・発注書・案件・顧客の店舗。店舗を判別できない受信 FAX は本部 = 振り分け待ち) */
  storeId: StoreId;
  /** 受信 FAX の店舗の決め方 (空 + 本部 = 振り分け待ち) */
  storeBy?: FaxStoreBy;
  /** 送信の件名・メモ (発注書以外の FAX。例: 栄工業団地 会合の出欠のご回答) */
  subject?: string;
  /** 担当者 */
  assignedUserId?: string;
  /** 送信した人・登録した人 (FAX サービスからの受信は system) */
  userId: string;
  ai?: FaxAiResult;
  /** AI の判定待ち (受信の直後。失敗したときは定期実行で読み直す) */
  aiPending?: boolean;
  /** 送信を試みた回数と、次の自動再送の時刻 (通信エラーのとき) */
  attempts: number;
  nextRetryAt?: string;
  lastError?: string;
  events: FaxEvent[];
  /** 仕分け (取り込む・不要・戻す) をした人と日時 */
  decidedBy?: string;
  decidedAt?: string;
  /** 対応済み (店舗の誰か 1 人が押すと、ほかの社員の未対応の通知も消える。返信 FAX の確認を含む) */
  checkedBy?: string;
  checkedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * FAX 番号の台帳: blocked = 不要 (届いた FAX を自動で「不要」にする) / customer・supplier = 顧客・仕入先の FAX 番号
 * (仕入先は仕入先の台帳の FAX 番号でも判別する。ここには仕入先の 2 つ目以降の番号・顧客の FAX 番号を登録する)
 */
export type FaxNumberKind = "blocked" | "customer" | "supplier";

export interface FaxNumber {
  id: string;
  /** 数字だけ (一意) */
  number: string;
  kind: FaxNumberKind;
  customerId?: string;
  supplierId?: string;
  /** 名前 (例: ○○不動産 (広告)) */
  label: string;
  note?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/* ---------------- 地図・住宅地図 (顧客・案件・予定の場所と、許諾を確認した住宅地図の PDF) ---------------- */

/**
 * 場所 (地図上の 1 か所。複数の顧客・案件・予定が同じ場所を参照する)。
 * 顧客・見積・受注・予定の住所の文字は書き換えず、照合用のキー (src/lib/maps/address.ts) で結び付ける。
 * 番地のない住所の場所は自動では結び付けず、記録ごとの参照 (MapLocationRef) で結び付ける
 */
export interface MapLocation {
  id: string;
  /** 照合用のキー (都道府県 + 市区町村・町名 + 番地) */
  addressKey: string;
  /** 表示用の住所 (正規化した文字。元の住所は各記録に残る) */
  address: string;
  postalCode?: string;
  /** house = 番地まで / area = 番地なし・地区まで (自動では結び付けない) / none = 住所なし */
  precision: "house" | "area" | "none";
  /** 緯度経度 (Google マップのリンクに使うのは確認済み (coordStatus = verified) のときだけ) */
  lat?: number;
  lng?: number;
  /** Google の Place ID */
  placeId?: string;
  /** 位置の出どころ: manual = 人が地図で合わせた / geocode = 住所から自動で求めた / import = 取込 */
  coordSource?: "manual" | "geocode" | "import";
  /** unverified = 未確認 / needs_review = 要確認 (候補が複数・おおよその位置) / verified = 確認済み */
  coordStatus?: "unverified" | "needs_review" | "verified";
  coordVerifiedBy?: string;
  coordVerifiedAt?: string;
  /** 自動で位置を求めたときの結果の説明 (候補の数・精度) */
  geocodeNote?: string;
  /** 現地のメモ (例: 駐車場は裏・入口は北側) */
  note?: string;
  /** active / merged = 重複のため別の場所にまとめた (mergedInto へ参照を移した。行は残す) */
  status: "active" | "merged";
  mergedInto?: string;
  /** 登録元: app = 画面 / batch = 一括の正規化・取込 */
  source: "app" | "batch";
  /** 閲覧範囲の目安の店舗 (最初に登録した記録の店舗。参照する記録が他店舗にあれば、その店舗のメンバーも見られる) */
  storeId: StoreId;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
}

/** 場所の参照の対象 (顧客の住所・見積と受注の施工場所・予定の場所) */
export type MapRefType = "customer" | "quote" | "order" | "event";

/**
 * 記録と場所の明示的な結び付け (1 記録 1 行。ID は mlr_<type>_<recordId>)
 * - 顧客・見積・受注: mode = manual (番地のない住所を、人が選んだ場所に結び付けた)。住所の文字が変わったら外れる (addressSnapshot で判定)
 * - 予定: mode = follow (案件・お客様の場所に合わせる) / custom (この予定だけ別の場所。お客様の住所を変えても上書きしない)
 */
export interface MapLocationRef {
  id: string;
  recordType: MapRefType;
  recordId: string;
  mode: "manual" | "follow" | "custom";
  locationId?: string;
  /** 結び付けたときの記録の住所の文字 (変わったら結び付けを使わない) */
  addressSnapshot?: string;
  linkedBy: string;
  linkedAt: string;
}

/** 住宅地図などの地図の PDF (本体は VPS のディスク。ここには台帳とライセンスの情報だけ) */
/** 住宅地図を出力したときの用途 (ゼンリンの利用条件。src/lib/maps/purpose.ts) */
export type MapUsePurpose = "internal" | "official" | "contractor" | "neighbors";

export interface MapDocument {
  id: string;
  /** residential = 住宅地図 / other = その他の地図・案内図 */
  kind: "residential" | "other";
  /** 地図の提供元: zenrin = ゼンリン / other */
  provider: "zenrin" | "other";
  /** 表示名 (例: ゼンリン住宅地図 合志市 2025 p.123) */
  title: string;
  fileName: string;
  contentType: string;
  size: number;
  /** ファイルの SHA-256 (同じファイルの二重登録を防ぐ) */
  sha256: string;
  pageCount?: number;
  /** 保存先のキー (src/lib/storage.ts)。取り消し (removed) で本体を消したときは空 */
  storageKey?: string;
  /** active = 使用中 / replaced = 差し替え済み (古い版。台帳と本体は残す) / removed = 取り消し (台帳は残し、本体は消す) */
  status: "active" | "replaced" | "removed";
  /** 差し替えの前後 */
  replacesId?: string;
  replacedById?: string;
  /** upload = 画面から / bulk_import = 一括取込 / provider_api = 提供元の公式 API */
  source: "upload" | "bulk_import" | "provider_api";
  /** 取込元 (一括取込のフォルダー・ファイル名) */
  sourceRef?: string;
  /** 版・発行年 (例: 2025年版) */
  edition?: string;
  /** 著作権表示 (例: © ZENRIN CO., LTD.)。PDF の表示・ダウンロードでも消さない */
  copyrightNotice: string;
  /** 契約・許諾の番号やメモ */
  licenseRef?: string;
  licenseNote?: string;
  /** 「契約で社内サーバーへの保存と社内の複数人での閲覧が認められている」ことを確認した人と日時 */
  licenseConfirmedBy: string;
  licenseConfirmedAt: string;
  /** 複数の場所 (同じ地図の範囲の近所の場所) から参照してよい */
  shareable?: boolean;
  /**
   * 地図を出力したときの用途 (ゼンリン GIS の「印刷」「画像出力」で選ぶもの。src/lib/maps/purpose.ts)。
   * internal = 社内の資料 (契約部署の中だけ) / official = 官公署への届出 / contractor = 工事関係者への配布 / neighbors = 近隣住民への説明
   */
  usePurpose?: MapUsePurpose;
  /** 表札 (居住者名) の情報を含む地図 */
  nameplate?: boolean;
  /** 閲覧範囲の目安の店舗 (登録した記録の店舗) */
  storeId: StoreId;
  uploadedBy: string;
  uploadedAt: string;
  updatedAt: string;
  removedBy?: string;
  removedAt?: string;
  removeReason?: string;
}

/** 地図の PDF と場所の結び付け (1 つの PDF を複数の場所から参照できる。ID は mdl_<documentId>_<locationId>) */
export interface MapDocumentLink {
  id: string;
  documentId: string;
  locationId: string;
  linkedBy: string;
  linkedAt: string;
}

export interface Database {
  meta: { version: number; seededAt: string; source?: string; importedAt?: string; revision?: number };
  stores: Store[];
  users: User[];
  customers: Customer[];
  inquiries: Inquiry[];
  products: Product[];
  quotes: Quote[];
  orders: Order[];
  invoices: Invoice[];
  payments: Payment[];
  expenses: Expense[];
  suppliers: Supplier[];
  purchases: PurchaseInvoice[];
  approvals: Approval[];
  auditLogs: AuditLog[];
  commLogs: CommLog[];
  threads: Thread[];
  messages: Message[];
  /** 案件の変更のお知らせ (src/lib/change-notices.ts) */
  changeNotices: ChangeNotice[];
  schedule: ScheduleEvent[];
  documents: CapturedDocument[];
  holidays: CompanyHoliday[];
  surveys: SurveyResponse[];
  qualityIssues: QualityIssue[];
  reviews: GoogleReview[];
  /** アンケートの過去の集計 (H26〜R4。後から追加) */
  surveyHistory: SurveyHistoryRow[];
  sourceFiles: SourceFile[];
  photoAlbums: PhotoAlbum[];
  settings: AppSetting[];
  attachments: Attachment[];
  cashEntries: CashEntry[];
  deliveries: Delivery[];
  knowledge: KnowledgeEntry[];
  purchaseOrders: PurchaseOrder[];
  faxMessages: FaxMessage[];
  faxNumbers: FaxNumber[];
  mapLocations: MapLocation[];
  mapLocationRefs: MapLocationRef[];
  mapDocuments: MapDocument[];
  mapDocumentLinks: MapDocumentLink[];
  /* 管理会計 (types-mgmt.ts) */
  mgmtRules: MgmtRule[];
  itemCategories: ItemCategory[];
  salesAreas: SalesArea[];
  orderAttributions: OrderAttribution[];
  salesAdjustments: SalesAdjustment[];
  materials: Material[];
  materialCosts: MaterialCost[];
  boms: Bom[];
  materialUsages: MaterialUsage[];
  stockMoves: StockMove[];
  materialTransfers: MaterialTransfer[];
  purchaseLineAllocs: PurchaseLineAlloc[];
  expenseClasses: ExpenseClass[];
  mgmtEntries: MgmtEntry[];
  allocationRuns: AllocationRun[];
  periodCloses: PeriodClose[];
  /* 予定の計画 (types-plan.ts) */
  jobSpecs: JobSpec[];
  productionJobs: ProductionJob[];
  resourceBookings: ResourceBooking[];
  scheduleHolds: ScheduleHold[];
  /* 有給・休日出勤・勤怠月次 (types-hr.ts) */
  leaveRequests: LeaveRequest[];
  leaveGrants: LeaveGrant[];
  holidayWorks: HolidayWork[];
  attendanceMonths: AttendanceMonth[];
  attendanceLines: AttendanceLine[];
  /* 打刻・勤務表 (types-hr.ts・src/lib/hr/timecard.ts) */
  attendanceDays: AttendanceDay[];
  attendanceRequests: AttendanceRequest[];
  /* 作業日報・販促の記録 (types-ops.ts) */
  workReportDays: WorkReportDay[];
  promotions: Promotion[];
  /* 畳製造予定 (types-ops.ts。src/lib/production) */
  tatamiProduction: TatamiProduction[];
  /* 材料発注 (types-ops.ts。src/lib/material-orders) */
  materialOrders: MaterialOrder[];
  /* 事務 (types-office.ts。事務改善シート・慶弔リスト) */
  officeImprovements: OfficeImprovement[];
  condolences: Condolence[];
  /* 文書の下書き (types-drafts.ts。AI アシスタントの「文書の作成」の保存・確認・承認・送信) */
  docDrafts: DocDraft[];
  /* 帳票の出力記録・領収書の発行台帳 (types-docs.ts。src/lib/doc-outputs.ts・src/lib/receipts.ts) */
  receipts: Receipt[];
  docOutputs: DocOutput[];
  /* 施工事例の投稿・整理整頓チェック (types-posts.ts。src/lib/case-posts.ts・src/lib/tidy.ts) */
  casePosts: CasePost[];
  tidyChecks: TidyCheck[];
  /* 点検電話 (types-inspections.ts。src/lib/inspections) */
  inspectionCalls: InspectionCall[];
  /* 社内資料の以前の版 (types-knowledge.ts。src/lib/knowledge-versions.ts) */
  knowledgeVersions: KnowledgeVersion[];
  /* 共有の表 (types-shared.ts。src/lib/shared-tables・/tables) */
  sharedTables: SharedTable[];
  sharedRows: SharedRow[];
}

export type CollectionName = Exclude<keyof Database, "meta">;
