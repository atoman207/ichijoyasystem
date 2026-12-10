import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * 打刻端末の画面からの申請の、本人の確認の印 (お客様のご要望 2026-12-10「■7」: キャスタイムのように打刻端末から有給・振休・打刻修正・休日出勤を申請)。
 * パスワードを確かめたあと 10 分だけ使える。社員・打刻端末・パスワードの指紋を署名する (ログインのセッションとは別の印。ほかの端末・パスワードの変更で使えない)
 */

const SECRET =
  process.env.SESSION_SECRET ||
  (process.env.SUPABASE_SECRET_KEY ? createHash("sha256").update(`ichijoya-session:${process.env.SUPABASE_SECRET_KEY}`).digest("base64url") : "ichijoya-demo-secret");

export const PUNCH_APPLY_TTL_MS = 10 * 60_000;

const sign = (v: string) => createHmac("sha256", SECRET).update(`punch-apply:${v}`).digest("base64url");

/** パスワードの指紋 (パスワードを変えると前の印は使えない) */
export function passwordPrint(u: { passwordHash?: string; password?: string }): string {
  return sign(`pw:${u.passwordHash ?? u.password ?? ""}`).slice(0, 12);
}

export function createApplyToken(userId: string, deviceId: string, print: string, now = Date.now()): string {
  const body = [userId, deviceId, print, Math.floor((now + PUNCH_APPLY_TTL_MS) / 1000).toString(36)].join("~");
  return `${body}~${sign(body)}`;
}

export function readApplyToken(token: string, now = Date.now()): { userId: string; deviceId: string; print: string } | null {
  const parts = String(token ?? "").split("~");
  if (parts.length !== 5) return null;
  const [userId, deviceId, print, exp, sig] = parts;
  const want = sign(parts.slice(0, 4).join("~"));
  if (sig.length !== want.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  } catch {
    return null;
  }
  const until = parseInt(exp, 36) * 1000;
  if (!Number.isFinite(until) || until < now) return null;
  return { userId, deviceId, print };
}
