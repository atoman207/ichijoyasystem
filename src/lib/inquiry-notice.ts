import type { Database, Inquiry } from "@/lib/db/types";

/**
 * 新しい問い合わせを知らせるか (お客様のご要望 2026-11-29: 新規の問い合わせでも、日程がすでに決まっているもの・
 * 次の対応が不要なものはメンション・通知をしない。担当者の対応が必要な問い合わせだけを知らせる)
 * ------------------------------------------------------------
 * 知らせる = 状態が「新規」・削除していない・この問い合わせの予定がまだない (日程が決まっていない)。
 * 次の対応が不要なもの = 登録の画面の「次の対応は不要」で「完了」として登録した問い合わせ (状態が新規でないので知らせない)。
 * 使うところ: ヘッダーのベル・メニューの数字 (db/queries.ts の notificationsFor)、店舗の LINE グループ (新しい問い合わせ)、
 * 問合せ登録の担当者への引き継ぎ (業務依頼のメンション)。担当者へ自分で依頼する (「担当へ依頼」) のはこれまでどおり
 * import は型だけ (画面・サーバー・テストで共通)
 */

/** 予定のある問い合わせの ID (予定表の予定の inquiryId) */
export function inquiriesWithSchedule(db: Pick<Database, "schedule">): Set<string> {
  const out = new Set<string>();
  for (const e of db.schedule) if (e.inquiryId) out.add(e.inquiryId);
  return out;
}

export function inquiryNeedsNotice(db: Pick<Database, "schedule">, inq: Pick<Inquiry, "id" | "status" | "deleted">, scheduled: Set<string> = inquiriesWithSchedule(db)): boolean {
  return inq.status === "new" && !inq.deleted && !scheduled.has(inq.id);
}

/** 「次の対応は不要」で登録した問い合わせの状態と、詳細に残す文 */
export const NO_ACTION_STATUS = "closed" as const;
export const NO_ACTION_NOTE = "[次の対応は不要として登録 (担当者への通知・メンションなし)]";
