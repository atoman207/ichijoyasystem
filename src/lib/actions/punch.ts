"use server";

import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { mutate, syncDb } from "@/lib/db/store";
import { LeaveError } from "@/lib/hr/apply";
import { issuePunchCode, registerByCode, registerThisDevice, renamePunchDevice, revokePunchDevice } from "@/lib/hr/devices";
import { clearPunchCookie, currentPunchDevice, setPunchCookie } from "@/lib/hr/punch-cookie";
import { punchBoardResult, punchStamp, punchUndo, type PunchResult } from "@/lib/hr/punch-ops";
import { fail, requireActionUser, safeReturn, str, withErr, withMsg } from "./guards";

/**
 * 店舗の打刻端末の操作 (画面 /punch と 勤怠 → 設定 →「打刻端末」。お客様のご要望 2026-12-01「■5」)
 * ------------------------------------------------------------
 * /punch の打刻はログインなし。登録した端末の Cookie (src/lib/hr/punch-cookie.ts) を毎回サーバーで確かめる。
 * 登録番号の入力は、続けて間違えたらしばらく止める (総当たりを防ぐ)
 */

export type { PunchResult } from "@/lib/hr/punch-ops";

/**
 * 画面を開いているあいだの更新・打刻・取消し。いまの画面は /api/punch を使う (版を公開しても呼び方が変わらない。お客様のご要望 2026-12-11「■4」)。
 * ここは公開の前に開いていた画面のために残す (src/lib/hr/punch-ops.ts と同じ処理)
 */
export async function punchBoard(): Promise<PunchResult> {
  return punchBoardResult();
}

export async function punch(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  return punchStamp(userId, kind);
}

export async function undoPunch(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  return punchUndo(userId, kind);
}

/* ---------------- 端末の登録 ---------------- */

const tries = new Map<string, { n: number; at: number }>();
const MAX_TRIES = 8;
const TRY_WINDOW = 15 * 60_000;

/** 登録番号の間違いの回数 (端末の IP ごと)。多すぎるときはしばらく断る */
function blocked(ip: string): boolean {
  const t = tries.get(ip);
  return Boolean(t && Date.now() - t.at < TRY_WINDOW && t.n >= MAX_TRIES);
}

function missed(ip: string): void {
  const t = tries.get(ip);
  const fresh = !t || Date.now() - t.at >= TRY_WINDOW;
  tries.set(ip, { n: fresh ? 1 : t!.n + 1, at: fresh ? Date.now() : t!.at });
  if (tries.size > 2000) tries.clear();
}

/** 端末で登録番号を入れて登録する (/punch) */
export async function registerPunchDevice(formData: FormData) {
  await syncDb();
  const h = await headers();
  // 端末の IP: nginx が付ける X-Real-IP (= 接続元)。X-Forwarded-For の先頭は端末が自由に書けるため使わない (書き換えると回数の制限を逃れられた)
  const ip = (h.get("x-real-ip") || h.get("x-forwarded-for")?.split(",").pop() || "local").trim();
  if (blocked(ip)) redirect(withErr("/punch", "登録番号の間違いが続いたため、しばらく登録できません。15 分ほどたってから、もう一度入れてください。"));
  let token = "";
  let name = "";
  try {
    const r = await mutate((db) => registerByCode(db, str(formData, "code"), h.get("user-agent") ?? undefined));
    token = r.token;
    name = r.device.name;
  } catch (e) {
    if (!(e instanceof LeaveError)) throw e;
    missed(ip);
    redirect(withErr("/punch", e.message));
  }
  await setPunchCookie(token);
  revalidatePath("/attendance");
  redirect(withMsg("/punch", `この端末を打刻端末「${name}」として登録しました。`));
}

/** 登録番号を出す (勤怠 → 設定) */
export async function createPunchCode(formData: FormData): Promise<void> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/attendance?tab=setup#devices");
  let code = "";
  try {
    code = (await mutate((db) => issuePunchCode(db, user, { name: str(formData, "name"), storeId: str(formData, "storeId") }))).code;
  } catch (e) {
    if (e instanceof LeaveError) fail(back, e.message);
    throw e;
  }
  revalidatePath("/attendance");
  redirect(withMsg(back, `登録番号は ${code.slice(0, 4)}-${code.slice(4)} です (30 分・1 回だけ使えます)。番号は下の「打刻端末」にも出ています。`));
}

/** 今使っている端末を打刻端末にする (店長 (自店舗)・本部・管理者がその端末でログインしているとき) */
export async function registerCurrentDevice(formData: FormData): Promise<void> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/attendance?tab=setup#devices");
  const h = await headers();
  let token = "";
  let name = "";
  try {
    const r = await mutate((db) => registerThisDevice(db, user, { name: str(formData, "name"), storeId: str(formData, "storeId"), userAgent: h.get("user-agent") ?? undefined }));
    token = r.token;
    name = r.device.name;
  } catch (e) {
    if (e instanceof LeaveError) fail(back, e.message);
    throw e;
  }
  await setPunchCookie(token);
  revalidatePath("/attendance");
  redirect(withMsg(back, `この端末を打刻端末「${name}」として登録しました。打刻の画面は「打刻端末の画面を開く」から開けます。`));
}

export async function updatePunchDevice(formData: FormData): Promise<void> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/attendance?tab=setup#devices");
  const id = str(formData, "id");
  const op = str(formData, "op");
  let msg = "";
  try {
    if (op === "revoke") {
      const current = await currentPunchDevice();
      const d = await mutate((db) => revokePunchDevice(db, user, id));
      if (current?.id === id) await clearPunchCookie();
      msg = `打刻端末「${d.name}」の登録を外しました。この端末からは打刻できません。`;
    } else {
      const d = await mutate((db) => renamePunchDevice(db, user, id, { name: str(formData, "name"), storeId: str(formData, "storeId") }));
      msg = `打刻端末「${d.name}」を変更しました。`;
    }
  } catch (e) {
    if (e instanceof LeaveError) fail(back, e.message);
    throw e;
  }
  revalidatePath("/attendance");
  redirect(withMsg(back, msg));
}
