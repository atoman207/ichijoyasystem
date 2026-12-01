import type { Database } from "@/lib/db/types";
import type { ShiftBreak, ShiftDef } from "./timecard";

/**
 * 変則勤務 (イベントなど。お客様のご要望 2026-12-01「■10 イベント時などの変則的な勤務時間」)
 * ------------------------------------------------------------
 * 対象の日・対象の社員の勤務時間と休憩を前もって決めておくと、その日は通常のシフトの代わりにその時間を基準に 遅刻・早退・残業 を計算する
 * (例: イベント 1 日目 8:00〜16:30・2 日目 9:00〜17:00)。実際の出勤・退勤の時刻はそのまま記録し、1 日の出勤として数える。
 * 設定の行 settings の id = attendance_special (過ぎた日の分も残す。日ごとに 1 件・社員は複数)。登録 = actions/attendance-special.ts
 * 純粋な関数だけ (画面・計算・テストで共通)
 */

export const SPECIAL_SHIFT_ID = "attendance_special";

export interface SpecialShift {
  id: string;
  name: string;
  date: string;
  start: string;
  end: string;
  breaks: ShiftBreak[];
  userIds: string[];
  note?: string;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt?: string;
}

const HM = /^([01]\d|2[0-9]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const min = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));

function clean(raw: unknown): SpecialShift | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  if (!s(o.id) || !DATE.test(s(o.date)) || !HM.test(s(o.start)) || !HM.test(s(o.end)) || min(s(o.end)) <= min(s(o.start))) return null;
  const breaks = (Array.isArray(o.breaks) ? o.breaks : [])
    .map((b) => (b && typeof b === "object" ? (b as Record<string, unknown>) : {}))
    .filter((b) => HM.test(s(b.start)) && HM.test(s(b.end)) && min(s(b.end)) > min(s(b.start)))
    .map((b) => ({ start: s(b.start), end: s(b.end) }))
    .sort((a, b) => min(a.start) - min(b.start))
    .slice(0, 5);
  const userIds = (Array.isArray(o.userIds) ? o.userIds : []).filter((x): x is string => typeof x === "string" && Boolean(x));
  if (!userIds.length) return null;
  return { id: s(o.id), name: s(o.name).slice(0, 60) || "変則勤務", date: s(o.date), start: s(o.start), end: s(o.end), breaks, userIds: [...new Set(userIds)], note: s(o.note).slice(0, 200) || undefined, createdBy: s(o.createdBy), createdAt: s(o.createdAt), updatedBy: s(o.updatedBy) || undefined, updatedAt: s(o.updatedAt) || undefined };
}

const cache = new WeakMap<object, { list: SpecialShift[]; byKey: Map<string, SpecialShift> }>();

function load(db: Pick<Database, "settings">): { list: SpecialShift[]; byKey: Map<string, SpecialShift> } {
  const value = (db.settings ?? []).find((s) => s.id === SPECIAL_SHIFT_ID)?.value;
  if (!value || typeof value !== "object") return { list: [], byKey: new Map() };
  const hit = cache.get(value as object);
  if (hit) return hit;
  const items = Array.isArray((value as Record<string, unknown>).items) ? ((value as Record<string, unknown>).items as unknown[]) : [];
  const list = items.map(clean).filter((x): x is SpecialShift => Boolean(x)).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const byKey = new Map<string, SpecialShift>();
  for (const it of list) for (const u of it.userIds) byKey.set(`${u}|${it.date}`, it);
  const out = { list, byKey };
  cache.set(value as object, out);
  return out;
}

/** 登録した変則勤務 (日付の順) */
export const specialShifts = (db: Pick<Database, "settings">): SpecialShift[] => load(db).list;

/** その社員のその日の変則勤務 */
export const specialShiftOn = (db: Pick<Database, "settings">, userId: string, date: string): SpecialShift | undefined => load(db).byKey.get(`${userId}|${date}`);

/** 変則勤務をシフトの形に (計算・画面で共通) */
export const shiftOfSpecial = (sp: SpecialShift): ShiftDef => ({ id: `special:${sp.id}`, name: sp.name, start: sp.start, end: sp.end, breaks: sp.breaks });
