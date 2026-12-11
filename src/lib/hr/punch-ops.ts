import "server-only";
import { revalidatePath } from "next/cache";
import { getDb, mutate, syncDb } from "@/lib/db/store";
import { canStampAttendance } from "@/lib/auth/permissions";
import { attendanceTablesMissing } from "@/lib/hr/tables";
import { LeaveError } from "@/lib/hr/apply";
import { stamp, undoDeviceStamp } from "@/lib/hr/timecard-apply";
import { punchEmployees } from "@/lib/hr/timecard";
import { touchPunchDevice } from "@/lib/hr/devices";
import { currentPunchDevice, extendPunchCookie } from "@/lib/hr/punch-cookie";
import { punchBoardRows, type PunchRow } from "@/lib/hr/punch-board";
import { runTrialResetIfDue } from "@/lib/hr/trial-reset-run";
import { buildId } from "@/lib/build-id";

/**
 * 店舗の打刻端末の読み込み・打刻・取消し (画面 /punch の Server Action と /api/punch で共通)。
 * 端末の Cookie (src/lib/hr/punch-cookie.ts) を毎回確かめる。build = 動いているアプリの版 (画面が古ければ読み込み直す)
 */

export interface PunchResult {
  ok: boolean;
  message: string;
  rows?: PunchRow[];
  now?: string;
  /** 端末の登録が外れている */
  unregistered?: boolean;
  /** 動いているアプリの版 (src/lib/build-id.ts) */
  build?: string;
}

const NOT_REGISTERED: PunchResult = { ok: false, unregistered: true, message: "この端末は打刻端末として登録されていません。店長・本部・管理者に登録を依頼してください。" };

const withBuild = (r: PunchResult): PunchResult => ({ ...r, build: buildId() });

/** 画面を開いているあいだの更新 (全社員の今日の出退勤) */
export async function punchBoardResult(): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return withBuild(NOT_REGISTERED);
  // 勤怠の確認の期間が過ぎていれば、先にその期間の記録を消す (src/lib/hr/trial-reset.ts)
  await runTrialResetIfDue();
  const now = new Date();
  return withBuild({ ok: true, message: "", rows: punchBoardRows(getDb(), now), now: now.toISOString() });
}

/** 選んだ社員の出勤・退勤を打刻する */
export async function punchStamp(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return withBuild(NOT_REGISTERED);
  const missing = await attendanceTablesMissing();
  if (missing) return withBuild({ ok: false, message: missing });
  await runTrialResetIfDue();
  const target = punchEmployees(getDb()).find((u) => u.id === String(userId));
  if (!target || !canStampAttendance(target)) return withBuild({ ok: false, message: "社員が見つかりません。画面を読み直してください。" });
  if (kind !== "in" && kind !== "out") return withBuild({ ok: false, message: "出勤か退勤を選んでください。" });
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
    return withBuild({ ok: true, message: `${target.name} さんの${r.message}`, rows: punchBoardRows(getDb(), now), now: now.toISOString() });
  } catch (e) {
    if (e instanceof LeaveError) return withBuild({ ok: false, message: e.message, rows: punchBoardRows(getDb(), new Date()) });
    throw e;
  }
}

/** 押し間違いの取消し (同じ端末・数分のうち) */
export async function punchUndo(userId: string, kind: "in" | "out"): Promise<PunchResult> {
  await syncDb();
  const device = await currentPunchDevice();
  if (!device) return withBuild(NOT_REGISTERED);
  const target = punchEmployees(getDb()).find((u) => u.id === String(userId));
  if (!target || (kind !== "in" && kind !== "out")) return withBuild({ ok: false, message: "社員が見つかりません。画面を読み直してください。" });
  try {
    await mutate((db) => undoDeviceStamp(db, db.users.find((x) => x.id === target.id)!, kind, { id: device.id, name: device.name }));
    revalidatePath("/attendance");
    const now = new Date();
    return withBuild({ ok: true, message: `${target.name} さんの${kind === "in" ? "出勤" : "退勤"}の打刻を取り消しました。`, rows: punchBoardRows(getDb(), now), now: now.toISOString() });
  } catch (e) {
    if (e instanceof LeaveError) return withBuild({ ok: false, message: e.message, rows: punchBoardRows(getDb(), new Date()) });
    throw e;
  }
}
