"use server";

import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { getDb, mutate, syncDb } from "@/lib/db/store";
import { canStampAttendance } from "@/lib/auth/permissions";
import { attendanceTablesMissing } from "@/lib/hr/tables";
import { LeaveError } from "@/lib/hr/apply";
import { stamp, undoDeviceStamp } from "@/lib/hr/timecard-apply";
import { punchEmployees } from "@/lib/hr/timecard";
import { issuePunchCode, registerByCode, registerThisDevice, renamePunchDevice, revokePunchDevice, touchPunchDevice } from "@/lib/hr/devices";
import { clearPunchCookie, currentPunchDevice, extendPunchCookie, setPunchCookie } from "@/lib/hr/punch-cookie";
import { punchBoardRows, type PunchRow } from "@/lib/hr/punch-board";
import { runTrialResetIfDue } from "@/lib/hr/trial-reset-run";
import { fail, requireActionUser, safeReturn, str, withErr, withMsg } from "./guards";

/**
 * 店舗の打刻端末の操作 (画面 /punch と 勤怠 → 設定 →「打刻端末」。お客様のご要望 2026-12-01「■5」)
 * ------------------------------------------------------------
 * /punch の打刻はログインなし。登録した端末の Cookie (src/lib/hr/punch-cookie.ts) を毎回サーバーで確かめる。
 * 登録番号の入力は、続けて間違えたらしばらく止める (総当たりを防ぐ)
 */

export interface PunchResult {
  ok: boolean;
  message: string;
  rows?: PunchRow[];
  now?: string;
  /** 端末の登録が外れている */
  unregistered?: boolean;
}

const NOT_REGISTERED: PunchResult = { ok: false, unregistered: true, message: "この端末は打刻端末として登録されていません。店長・本部・管理者に登録を依頼してください。" };

/** 画面を開いているあいだの更新 (全社員の今日の出退勤) */
export async function punchBoard(): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return NOT_REGISTERED;
  // 勤怠の確認の期間が過ぎていれば、先にその期間の記録を消す (src/lib/hr/trial-reset.ts)
  await runTrialResetIfDue();
  const now = new Date();
  return { ok: true, message: "", rows: punchBoardRows(getDb(), now), now: now.toISOString() };
}

/** 選んだ社員の出勤・退勤を打刻する */
export async function punch(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return NOT_REGISTERED;
  const missing = await attendanceTablesMissing();
  if (missing) return { ok: false, message: missing };
  await runTrialResetIfDue();
  const target = punchEmployees(getDb()).find((u) => u.id === String(userId));
  if (!target || !canStampAttendance(target)) return { ok: false, message: "社員が見つかりません。画面を読み直してください。" };
  if (kind !== "in" && kind !== "out") return { ok: false, message: "出勤か退勤を選んでください。" };
  try {
    const r = await mutate((db) => {
      const u = db.users.find((x) => x.id === target.id && x.active);
      if (!u) throw new LeaveError("社員が見つかりません。");
      const out = stamp(db, u, kind, new Date(), { id: device.id, name: device.name });
      touchPunchDevice(db, device.id);
      return out;
    });
    await extendPunchCookie();
    revalidatePath("/attendance");
    const now = new Date();
    return { ok: true, message: `${target.name} さんの${r.message}`, rows: punchBoardRows(getDb(), now), now: now.toISOString() };
  } catch (e) {
    if (e instanceof LeaveError) return { ok: false, message: e.message, rows: punchBoardRows(getDb(), new Date()) };
    throw e;
  }
}

/** 押し間違いの取消し (同じ端末・数分のうち) */
export async function undoPunch(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return NOT_REGISTERED;
  const target = punchEmployees(getDb()).find((u) => u.id === String(userId));
  if (!target || (kind !== "in" && kind !== "out")) return { ok: false, message: "社員が見つかりません。画面を読み直してください。" };
  try {
    await mutate((db) => undoDeviceStamp(db, db.users.find((x) => x.id === target.id)!, kind, { id: device.id, name: device.name }));
    revalidatePath("/attendance");
    const now = new Date();
    return { ok: true, message: `${target.name} さんの${kind === "in" ? "出勤" : "退勤"}の打刻を取り消しました。`, rows: punchBoardRows(getDb(), now), now: now.toISOString() };
  } catch (e) {
    if (e instanceof LeaveError) return { ok: false, message: e.message, rows: punchBoardRows(getDb(), new Date()) };
    throw e;
  }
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
