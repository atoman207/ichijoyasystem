import type { AuditLog, User } from "@/lib/db/types";
import { DEMO_EMAIL_DOMAIN } from "@/lib/auth/permissions";

/**
 * アカウントの変更の停止 (設定 → ユーザーと権限・社員管理・アカウント画面)。ふだんは止めない。
 * サーバーの設定 ACCOUNT_EDIT_LOCK=on のときだけ止める (再起動で反映。社員の一斉の入れ替えなど、変更を止めたいとき)
 * - 止めるもの: 氏名・ログイン ID・電話の変更、有効と無効の切り替え、追加、削除、パスワードの変更・再設定、店長の役職の変更
 * - 止めないもの: 本人の顔写真、通知の受け取り方、新規登録の申請と、その承認・却下 (止めていると申請した社員がいつまでもログインできないため)、
 *   管理者によるロール・所属・役職の変更 (permissions.ts の canChangeUserRole)
 * 画面のボタンは押すとこの文言を出し (AccountLockButton)、サーバーの処理 (actions/accounts.ts・auth.ts) も同じ文言で断る
 */
export const ACCOUNT_LOCK_MESSAGE = "現在、アカウントの情報の変更を停止しています。管理者に連絡してください。";
export const PASSWORD_LOCK_MESSAGE = "現在、パスワードの変更・再設定を停止しています。管理者に連絡してください。";
export const LOGIN_ID_LOCK_MESSAGE = "現在、ログイン ID (メールアドレス) の変更を停止しています。管理者に連絡してください。";

export function accountEditLocked(): boolean {
  return /^(on|true|1|yes)$/i.test(process.env.ACCOUNT_EDIT_LOCK?.trim() ?? "");
}

/** 変更履歴に残すパスワードの操作 (credentialStatus がこの文言で判定する。変えるときは両方そろえる) */
export const PASSWORD_AUDIT = { changed: "パスワードを変更", reset: "パスワードを再設定" } as const;

export interface CredentialStatus {
  /** initial = 管理者などが決めたパスワード (アカウントの追加・再設定) のまま / own = 本人が決めた (変更・新規登録の申請) / unknown = 記録なし (移行したアカウントなど) */
  password: "initial" | "own" | "unknown";
  passwordAt?: string;
  /** 最後にログイン ID が変わった日時と変更前の ID (本人の変更・管理者の変更) */
  loginIdChangedAt?: string;
  loginIdBefore?: string;
  loginIdChangedBySelf?: boolean;
}

/**
 * パスワードとログイン ID の状態を変更履歴から求める (パスワードはハッシュで保存しており、誰も中身を見られないため)
 * - パスワードを決める操作: アカウントの追加 (create)・パスワードの変更・再設定。最後の操作を本人がしたら own
 */
export function credentialStatus(logs: Pick<AuditLog, "at" | "userId" | "action" | "entity" | "entityId" | "summary" | "changes">[], userId: string): CredentialStatus {
  const out: CredentialStatus = { password: "unknown" };
  for (const l of logs) {
    if (l.entity !== "user" || l.entityId !== userId) continue;
    if (l.action === "create" || l.summary === PASSWORD_AUDIT.changed || l.summary === PASSWORD_AUDIT.reset) {
      if (!out.passwordAt || l.at >= out.passwordAt) {
        out.password = l.userId === userId ? "own" : "initial";
        out.passwordAt = l.at;
      }
    }
    const email = l.changes?.find((c) => c.field === "email");
    if (email && (!out.loginIdChangedAt || l.at >= out.loginIdChangedAt)) {
      out.loginIdChangedAt = l.at;
      out.loginIdBefore = typeof email.before === "string" ? email.before : undefined;
      out.loginIdChangedBySelf = l.userId === userId;
    }
  }
  return out;
}

/** ログイン ID (メールアドレスまたは社員ごとの ID) の形式の問題。問題がなければ undefined */
export function loginIdProblem(id: string): string | undefined {
  if (!id) return "ログイン ID を入力してください。";
  if (id.length > 120) return "ログイン ID は 120 文字以内にしてください。";
  if (/\s/.test(id)) return "ログイン ID に空白は使えません。";
  if (!/^[\w.+\-@]+$/.test(id)) return "ログイン ID は半角の英数字と . _ - + @ で入力してください。";
  return undefined;
}

/** 新規登録・本人の変更で使えないログイン ID (デモ用アカウントの予約ドメイン) */
export function reservedLoginId(id: string): boolean {
  return id.toLowerCase().endsWith(DEMO_EMAIL_DOMAIN);
}

/**
 * 顔写真の URL (登録していない・「表示しない」にしているときは undefined = 名前の 1 文字の丸。
 * 変更したら URL が変わり、ブラウザーのキャッシュを使わない)
 */
export function avatarUrl(u: Pick<User, "id" | "avatarKey" | "avatarUpdatedAt"> & { avatarHidden?: boolean }): string | undefined {
  if (!u.avatarKey || u.avatarHidden) return undefined;
  return `/api/avatars/${encodeURIComponent(u.id)}?v=${encodeURIComponent(u.avatarUpdatedAt ?? "")}`;
}
