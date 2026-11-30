import type { Database, Message, Thread, User } from "@/lib/db/types";
import { isDemoAccount, isReviewAccount } from "@/lib/auth/permissions";

/**
 * 本番の運用の開始 (2026-12-01 0:00) のお知らせ: パスワードとログイン ID (メールアドレス) の変更のお願い
 * ------------------------------------------------------------
 * お客様のご要望 (2026-11-30「各社員にパスワードの変更を促すメンション通知を送ることは可能でしょうか」) と
 * ユーザーの指示 (12/1 0:00 に全社員へ、パスワードとメールアドレスを変更できることを知らせる)。
 * 社内連絡 (threads) をシステムから作り、有効な社員全員をメンションする (チャットの「要対応」・プッシュ通知・各自の通知の設定のメール)。
 * 何度呼んでも 1 回だけ (ID が決まっている)。送るのは /api/cron/golive-notice (CRON_SECRET)。
 * パスワード・ログイン ID の変更が 12/1 0:00 から使えるのは account-rules.ts の accountEditLocked (ACCOUNT_LOCK_UNTIL)。
 */

export const GOLIVE_NOTICE_ID = "th_golive_20261201_account";
export const GOLIVE_NOTICE_TITLE = "【お知らせ】パスワードとログインID（メールアドレス）の変更をお願いします";
/** 通知の書き出し (「○○ さんからメンションがありました」の代わり) */
export const GOLIVE_NOTICE_INTRO = "業務システムからのお知らせです。";

export const GOLIVE_NOTICE_BODY = [
  "本日（12月1日）から、業務システムの本番運用を開始しました。",
  "本日0:00から、パスワードとログインID（メールアドレス）を各自で変更できるようになりました。",
  "いまのパスワードはお配りした初期パスワードのため、お手数ですが、各自で変更をお願いいたします。",
  "",
  "【変更のしかた】",
  "1. 画面右上の自分のアイコン →「プロフィール」を開く",
  "2.「パスワードの変更」に、いまのパスワードと新しいパスワード（8文字以上）を入れて「パスワードを変更する」を押す",
  "3. ログインID（メールアドレス）を変えるときは、同じ画面の「ログインID（メールアドレス）の変更」で変更する（次回のログインから新しいIDを使います）",
  "",
  "※ パスワードを変えると、ほかの端末（スマートフォンなど）では、もう一度ログインが必要になります。",
  "※ 新しいパスワードは、ほかの人に知られないようにしてください。",
  "※ 通知を受け取るメールアドレスは、プロフィールの「通知の受け取り方」で設定できます。",
].join("\n");

/** お知らせを送る社員 (有効なアカウント。デモ用・確認用・承認待ちの新規登録は除く) */
export function goliveRecipients(db: Pick<Database, "users">): User[] {
  return db.users.filter((u) => u.active && !isDemoAccount(u) && !isReviewAccount(u) && u.signupStatus !== "pending" && u.signupStatus !== "rejected");
}

/** お知らせの社内連絡を足す (mutate の中で呼ぶ)。すでにあれば何もしない (null) */
export function addGoliveNotice(db: Database, now: string): { thread: Thread; message: Message } | null {
  if (db.threads.some((t) => t.id === GOLIVE_NOTICE_ID)) return null;
  const to = goliveRecipients(db).map((u) => u.id);
  if (!to.length) return null;
  const thread: Thread = {
    id: GOLIVE_NOTICE_ID,
    title: GOLIVE_NOTICE_TITLE,
    kind: "notice",
    createdBy: "system",
    participants: ["system", ...to],
    status: "open",
    createdAt: now,
    updatedAt: now,
  };
  const message: Message = { id: `${GOLIVE_NOTICE_ID}_m1`, threadId: GOLIVE_NOTICE_ID, userId: "system", body: GOLIVE_NOTICE_BODY, at: now, mentions: to };
  db.threads.push(thread);
  db.messages.push(message);
  return { thread, message };
}
