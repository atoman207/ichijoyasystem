import type { AttendanceDay, Database, User } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { avatarUrl } from "@/lib/account-rules";
import { clock, dayRecordId, leavesByDate, minutesOnDay, punchEmployees } from "./timecard";
import { shiftDays } from "./leave";
import { specialShiftOn } from "./special-shift";

/**
 * 全社員の出勤・退勤の状況 (打刻端末の画面 /punch と、勤怠 →「全員の出退勤」で共通。お客様のご要望 2026-12-01「■5」)。
 * 全社員が見られるのは 出勤・退勤の時刻と打刻した端末、休暇の日かどうかだけ (休暇の種類・残業・残日数は含めない)
 */

export interface PunchRow {
  userId: string;
  name: string;
  avatar?: string;
  storeId: string;
  /** out = 未出勤 / in = 出勤中 / done = 退勤済み / late = 退勤だけ */
  state: "none" | "in" | "done" | "outOnly";
  date: string;
  clockIn?: string;
  clockOut?: string;
  inDevice?: string;
  outDevice?: string;
  /** 休暇 (終日・午前・午後。種類は出さない) */
  off?: "day" | "am" | "pm";
  /** 変則勤務 (イベントなど) の勤務時間 */
  special?: string;
}

const hm = (iso: string | undefined, date: string) => {
  const m = minutesOnDay(iso, date);
  return m === undefined ? undefined : m >= 1440 ? `翌${clock(m - 1440)}` : clock(m);
};

/** 打刻の記録から、今の出勤・退勤を押した端末 (打刻修正で直した時刻は端末なし) */
function deviceOf(rec: AttendanceDay | undefined, kind: "in" | "out"): string | undefined {
  const i = rec?.log.findLastIndex((l) => l.kind === kind) ?? -1;
  if (!rec || i < 0) return undefined;
  const label = kind === "in" ? "出勤" : "退勤";
  const fixed = rec.log.slice(i + 1).some((l) => (l.kind === "fix" || l.kind === "clear") && l.value?.startsWith(label));
  return fixed ? undefined : rec.log[i].device;
}

type BoardDb = Pick<Database, "users" | "stores" | "attendanceDays" | "leaveRequests" | "settings">;

export function punchRow(db: BoardDb, u: User, date: string): PunchRow {
  const rec = db.attendanceDays.find((r) => r.id === dayRecordId(u.id, date));
  const leaves = leavesByDate(db.leaveRequests, u.id, date, date).get(date) ?? [];
  const am = leaves.some((l) => l.slot !== "pm");
  const pm = leaves.some((l) => l.slot !== "am");
  const sp = specialShiftOn(db, u.id, date);
  return {
    userId: u.id,
    name: u.name,
    avatar: avatarUrl(u),
    storeId: u.storeId,
    state: rec?.clockIn ? (rec.clockOut ? "done" : "in") : rec?.clockOut ? "outOnly" : "none",
    date,
    clockIn: hm(rec?.clockIn, date),
    clockOut: hm(rec?.clockOut, date),
    inDevice: deviceOf(rec, "in"),
    outDevice: deviceOf(rec, "out"),
    off: am && pm ? "day" : am ? "am" : pm ? "pm" : undefined,
    special: sp ? `${sp.name} ${sp.start}〜${sp.end}` : undefined,
  };
}

/** 1 日の全社員 (店舗の順。役員 = 打刻の対象外は出さない)。朝 5 時までは、退勤がまだの前の日の勤務を今の状態として出す */
export function punchBoardRows(db: BoardDb, now: Date): PunchRow[] {
  const today = toDateKey(now);
  const yesterday = shiftDays(today, -1);
  return punchEmployees(db).map((u) => {
    if (now.getHours() < 5) {
      const prev = db.attendanceDays.find((r) => r.id === dayRecordId(u.id, yesterday));
      const cur = db.attendanceDays.find((r) => r.id === dayRecordId(u.id, today));
      if (prev?.clockIn && !prev.clockOut && !cur?.clockIn) return punchRow(db, u, yesterday);
    }
    return punchRow(db, u, today);
  });
}

/** 期間の全社員の出退勤 (社員 × 日) */
export function punchTable(db: BoardDb, from: string, days: number): { dates: string[]; rows: { user: User; cells: PunchRow[] }[] } {
  const dates = Array.from({ length: days }, (_, i) => shiftDays(from, i));
  return { dates, rows: punchEmployees(db).map((user) => ({ user, cells: dates.map((d) => punchRow(db, user, d)) })) };
}
