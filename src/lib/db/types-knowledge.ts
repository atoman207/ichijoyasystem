import type { KnowledgeVisibility } from "./types";

/**
 * 社内資料の版・社内総合マニュアル・議事録の型 (2026-12-11)
 * ------------------------------------------------------------
 * 版の履歴: 社内資料 (knowledge) の内容を保存するたびに、変える前の内容を 1 版として knowledge_versions に残す
 *   (画面での編集・資料庫からの登録・スプレッドシートの同期・議事録・元に戻す・削除)。処理は src/lib/knowledge-versions.ts
 * マニュアル: 資料庫から登録した社内総合マニュアルなどの「どの資料のどの節の何番目の部分か」を KnowledgeEntry.outline に持ち、
 *   画面 (/knowledge/manual) で節ごとに部分をつなげて読む
 * 議事録: 1 回の会議 = 社内資料 1 件 (長い会議は部分に分け、同じ meeting.key でつなぐ)。処理は src/lib/minutes.ts、画面は /minutes
 */

/** 版を残した理由 */
export type KnowledgeVersionReason = "edit" | "promote" | "sheet" | "minutes" | "restore" | "delete";

/** 社内資料の以前の版 (保存する前の内容) */
export interface KnowledgeVersion {
  id: string;
  knowledgeId: string;
  /** 版の番号 (その資料で 1 から) */
  version: number;
  title: string;
  body: string;
  category: string;
  tags: string[];
  visibility?: KnowledgeVisibility;
  recordDate?: string;
  meeting?: KnowledgeMeeting;
  outline?: KnowledgeOutline;
  /** この内容を保存した人・日時 (= 以前の updatedBy・updatedAt) */
  savedBy: string;
  savedAt: string;
  /** この内容を置き換えた人・日時・理由 */
  replacedBy: string;
  replacedAt: string;
  reason: KnowledgeVersionReason;
}

/** 会議の種類 (会議名から決める) */
export type MeetingKind = "general" | "managers" | "store" | "training" | "other";

/** 宿題 (担当・期限) */
export interface MeetingTask {
  task: string;
  owner?: string;
  due?: string;
}

/** 議事録 1 件の項目 (1 回の会議。長い会議は部分 part / parts に分かれ、同じ key を持つ) */
export interface KnowledgeMeeting {
  /** 同じ会議の部分をつなぐ印 (minutes_<ID>) */
  key: string;
  name: string;
  /** 会議の日 (YYYY-MM-DD。何日かにわたる会議は始めの日) */
  date?: string;
  /** 何日かにわたる会議の終わりの日 */
  endDate?: string;
  kind: MeetingKind;
  place?: string;
  attendees?: string;
  agenda?: string;
  decisions?: string;
  tasks?: MeetingTask[];
  /** 本文 (話し合った内容) */
  text?: string;
  /** 部分の番号 (1 から) と部分の数 */
  part: number;
  parts: number;
  /** 資料庫から取り込んだ議事録の元 (資料の ID と節の番号) */
  origin?: string;
}

/** マニュアル・覚書の部分の位置 (資料庫から登録した社内資料) */
export interface KnowledgeOutline {
  /** 資料の名前 (例: 社内総合マニュアル) */
  book: string;
  /** 節・タブの名前 (例: 【事務】11：通常業務) */
  section: string;
  /** 資料の中の並び (節の番号) */
  order: number;
  /** 同じ節の何番目の部分か (1 から) と部分の数 */
  part: number;
  parts: number;
}
