import "server-only";
import { cookies, headers } from "next/headers";
import { getDb } from "@/lib/db/store";
import { PUNCH_COOKIE, PUNCH_COOKIE_MAX_AGE, deviceOfToken, type PunchDevice } from "./devices";

/** 今の端末 (打刻端末の Cookie)。登録されていなければ undefined。先に syncDb() しておく */
export async function currentPunchDevice(): Promise<PunchDevice | undefined> {
  const store = await cookies();
  return deviceOfToken(getDb(), store.get(PUNCH_COOKIE)?.value);
}

/** 打刻端末の Cookie を置く (Server Action・Route Handler の中)。登録・打刻のたびに期限を延ばす */
export async function setPunchCookie(token: string): Promise<void> {
  const h = await headers();
  const secure = (h.get("x-forwarded-proto") ?? "").split(",")[0].trim() === "https" || process.env.VERCEL === "1";
  (await cookies()).set(PUNCH_COOKIE, token, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: PUNCH_COOKIE_MAX_AGE });
}

export async function extendPunchCookie(): Promise<void> {
  const token = (await cookies()).get(PUNCH_COOKIE)?.value;
  if (token) await setPunchCookie(token);
}

export async function clearPunchCookie(): Promise<void> {
  (await cookies()).delete(PUNCH_COOKIE);
}
