/**
 * 共有の表 (/tables。スプレッドシートの代わりに、専用の画面のない一覧・確認・管理の表をシステムの中で扱う)
 * ------------------------------------------------------------
 * 表の定義 (列・見られる人・編集できる人・保存した表示・期限のお知らせ・取込の記録) = shared_tables、
 * 行 (セルの値・版・店舗・取込の元の行) = shared_rows。計算・確かめは src/lib/shared-tables/
 */

/** 列の種類 */
export type SharedColumnType =
  | "text" // 文字
  | "longtext" // 長い文
  | "number" // 数値
  | "money" // 金額 (円)
  | "date" // 日付
  | "choice" // 選択肢 (1 つ)
  | "multi" // 選択肢 (複数)
  | "check" // チェック
  | "user" // 社員
  | "store" // 店舗
  | "record" // お客様・案件
  | "file" // 写真・ファイル
  | "url"; // URL

/** 合計の欄 (列ごと) */
export type SharedTotal = "sum" | "count" | "avg";

export interface SharedColumn {
  id: string;
  name: string;
  type: SharedColumnType;
  /** 入力のきまり: 必ず入れる */
  required?: boolean;
  /** 入力のきまり: 数値・金額の下限・上限 */
  min?: number;
  max?: number;
  /** 選択肢 (choice・multi) */
  choices?: string[];
  /** 選択肢の書き方の違い (書き方 → 選択肢)。取込・貼り付けで読み替える */
  aliases?: Record<string, string>;
  /** 列の幅 (px) */
  width?: number;
  /** 列の説明 (入力の欄に出す) */
  note?: string;
}

/** 見られる人・編集できる人 (全員 / 店長以上 / 本部以上 / 管理者のみ / 特定の店舗) */
export type SharedAccess = "all" | "manager" | "hq" | "admin" | "stores";

export type SharedFilterOp = "contains" | "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "empty" | "notEmpty";

export interface SharedFilter {
  col: string;
  op: SharedFilterOp;
  value?: string;
}

export interface SharedSort {
  col: string;
  dir: "asc" | "desc";
}

/** 保存した表示 (並べ替え・絞り込み・隠す列・合計) */
export interface SharedView {
  id: string;
  name: string;
  sort: SharedSort[];
  filters: SharedFilter[];
  search?: string;
  hidden: string[];
  totals: Record<string, SharedTotal>;
  /** 全員に見せる (表の設定ができる人が作る)。false = 作った本人だけ */
  shared: boolean;
  createdBy: string;
  createdAt: string;
}

/** 期限のお知らせ: 日付の列 × 社員の列 → 前日と当日に、その社員に知らせる */
export interface SharedReminder {
  enabled: boolean;
  dateCol: string;
  personCol: string;
  /** 前日にも知らせる */
  dayBefore: boolean;
  /** チェックの列が入っている行は知らせない (済みの印) */
  doneCol?: string;
}

/** 取込の記録 (元のファイルはストレージ shared-tables/imports/<ID>/) */
export interface SharedImport {
  id: string;
  fileName: string;
  /** ストレージのキー (元のファイルの控え) */
  fileKey?: string;
  source: "xlsx" | "csv" | "google";
  sheet?: string;
  headerRow: number;
  rows: number;
  rejected: number;
  at: string;
  by: string;
  undoneAt?: string;
  undoneBy?: string;
}

export interface SharedTable {
  id: string;
  name: string;
  description?: string;
  /** 表の担当者 (表の設定ができる) */
  ownerId: string;
  columns: SharedColumn[];
  /** 削除した列 (セルの値は行に残す。表の設定から元に戻せる) */
  removedColumns: SharedColumn[];
  viewLevel: SharedAccess;
  viewStores: string[];
  editLevel: SharedAccess;
  editStores: string[];
  /** 店舗の列があるとき、自店舗の行だけ編集できる (本部・管理者は全店舗) */
  ownStoreRows: boolean;
  /** 行の店舗に使う列 (店舗の列) */
  storeCol?: string;
  views: SharedView[];
  reminder?: SharedReminder;
  imports: SharedImport[];
  /** 削除 (行は残す。管理者が元に戻せる) */
  deletedAt?: string;
  deletedBy?: string;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
}

/** 写真・ファイルの列の 1 件 (本体はストレージ shared-tables/files/<表>/<ID>.<拡張子>) */
export interface SharedFile {
  id: string;
  key: string;
  thumbKey?: string;
  fileName: string;
  contentType: string;
  size: number;
  uploadedBy: string;
  uploadedAt: string;
}

/** お客様・案件の列の値 (案件 = 問い合わせ・見積・受注の ID。案件の画面 /cases/<ID> へ) */
export interface SharedRecordRef {
  kind: "customer" | "case";
  id: string;
}

/** セルの値 (文字・長い文・URL・選択肢 1 つ・社員・店舗 = 文字 / 数値・金額 = 数 / 日付 = YYYY-MM-DD / 複数の選択肢 = 文字の配列 / チェック = true / お客様・案件 / 写真・ファイル) */
export type SharedValue = string | number | boolean | string[] | SharedRecordRef | SharedFile[] | null;

/** セルの変更の記録 (行ごと。新しい 200 件) */
export interface SharedRowChange {
  at: string;
  by: string;
  /** create = 行の追加・update = セルの変更・delete = 削除・restore = 元に戻す・import = 取込 */
  action: "create" | "update" | "delete" | "restore" | "import";
  col?: string;
  colName?: string;
  before?: SharedValue;
  after?: SharedValue;
}

export interface SharedRow {
  id: string;
  tableId: string;
  cells: Record<string, SharedValue>;
  /** 版 (保存のたびに +1。同じ行を 2 人が同時に変えたときの上書きを防ぐ) */
  version: number;
  /** 並び (追加した順) */
  seq: number;
  /** 行の店舗 (表の店舗の列の値。自店舗の行だけ編集できる表で使う) */
  storeId?: string;
  /** 取込の元 (取込の ID・ファイル名・シート・行の番号) */
  importRef?: { importId: string; file: string; sheet?: string; row: number };
  history: SharedRowChange[];
  deletedAt?: string;
  deletedBy?: string;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
}
