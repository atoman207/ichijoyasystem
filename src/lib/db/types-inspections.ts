import type { StoreId } from "./types";

/**
 * 点検電話 (以前に施工したお客様へ点検のご案内の電話をかける。/inspections。src/lib/inspections)
 * ------------------------------------------------------------
 * 表 inspection_calls: お客様 × 回 に 1 行。電話の記録 (誰が・いつ・結果) は行の中の配列 attempts。
 * 回 (点検のご案内の期間・対象の施工時期・店舗) は settings の inspection_campaigns
 */

/** 電話の結果 (テレアポ結果入力シートの選択肢) */
export type InspectionResult = "connected" | "no_answer" | "voicemail" | "inspection" | "order" | "none";

/** 一覧の状態: 未対応 (まだかけていない) / かけ直し / 済み / 対象外 (引っ越し・番号違いなど) */
export type InspectionCallStatus = "todo" | "retry" | "done" | "excluded";

/** 電話 1 回の記録 */
export interface InspectionAttempt {
  id: string;
  /** 電話した日時 (ISO) */
  at: string;
  /** 電話した社員 */
  by: string;
  result: InspectionResult;
  /** かけた番号 (数字だけ。分かるとき) */
  phone?: string;
  note?: string;
  /** 記録した社員 (電話した人と違うとき。代わりに入力) */
  recordedBy?: string;
}

/** 点検に伺ったか (予定の日が過ぎたあとに記録。伺えなかった点検はインセンティブに数えない) */
export interface InspectionVisit {
  result: "done" | "missed";
  /** 予定の ID (結び付けた予定が変わったら記録は使わない) */
  eventId: string;
  at: string;
  by: string;
  note?: string;
}

export interface InspectionPhone {
  /** 自宅 / 携帯 / 続柄 (夫・娘…) */
  label: string;
  number: string;
}

export interface InspectionCall {
  id: string;
  /** 同じ回に同じお客様を二重に入れない印 (回の ID + お客様 / 取込の行) */
  key: string;
  campaignId: string;
  customerId?: string;
  /** 電話をかける店舗 (対象の受注の店舗) */
  storeId: StoreId;
  /** 得意先名 (一覧を作ったときの写し。お客様がいれば画面はお客様の今の登録) */
  name: string;
  kana?: string;
  address?: string;
  postalCode?: string;
  /** 電話番号 (一覧を作ったときの写し。取込の行・お客様のいない行はこれだけ) */
  phones: InspectionPhone[];
  /** 最新売上日・初回売上日 (施工時期) */
  lastSaleDate?: string;
  firstSaleDate?: string;
  lastOrderId?: string;
  /** 電話をかける担当 */
  assigneeId?: string;
  status: InspectionCallStatus;
  lastResult?: InspectionResult;
  lastCalledAt?: string;
  lastCalledBy?: string;
  attempts: InspectionAttempt[];
  /** 点検の予定 (予定表の kind = inspection。inspectionBy = 電話した社員) */
  eventId?: string;
  visit?: InspectionVisit;
  /** つなげた問い合わせ・受注 (案件) */
  inquiryId?: string;
  orderId?: string;
  /** 対象外にした理由 */
  excludedReason?: string;
  note?: string;
  source: "system" | "import";
  /** 取込のファイル・行 */
  sourceRef?: string;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
}
