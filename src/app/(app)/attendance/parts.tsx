import type { Database, User } from "@/lib/db/types";
import { canViewAttendanceOf } from "@/lib/auth/permissions";
import type { PunchDevice } from "@/lib/hr/devices";
import { attendanceEmployees, attendanceMonthOf, shiftMonth, type AttendanceSettings, type DayCalc } from "@/lib/hr/timecard";
import { Badge } from "@/components/ui";

export interface Ctx {
  db: Database;
  user: User;
  sp: Record<string, string | undefined>;
  today: string;
  settings: AttendanceSettings;
  clerks: string[];
  ready: boolean;
  /** 今の端末が店舗の打刻端末か */
  device?: PunchDevice;
}

/** 見られる社員 (本人が先頭) */
export function visibleEmployees(ctx: Pick<Ctx, "db" | "user">): User[] {
  const list = attendanceEmployees(ctx.db).filter((u) => canViewAttendanceOf(ctx.user, u));
  if (!list.some((u) => u.id === ctx.user.id)) list.unshift(ctx.user);
  return [list.find((u) => u.id === ctx.user.id)!, ...list.filter((u) => u.id !== ctx.user.id)];
}

/**
 * 選べる勤怠の月 (次の月から。打刻を使い始めた月と、勤務表のある一番古い月まで = 法定の保存期間 (5 年。当分の間 3 年) の記録をいつでも開ける。
 * 少なくとも 13 か月前まで・最大 10 年)
 */
export function monthChoices(ctx: Pick<Ctx, "db" | "today" | "settings">): string[] {
  const cur = attendanceMonthOf(ctx.db, ctx.today);
  const starts = [...(ctx.db.attendanceMonths ?? []).map((m) => m.yearMonth), ...(ctx.settings.startDate ? [attendanceMonthOf(ctx.db, ctx.settings.startDate)] : [])].sort();
  const oldest = starts[0] && starts[0] < shiftMonth(cur, -12) ? starts[0] : shiftMonth(cur, -12);
  const out: string[] = [];
  for (let m = shiftMonth(cur, 1); m >= oldest && out.length < 122; m = shiftMonth(m, -1)) out.push(m);
  return out;
}

export const ymLabel = (ym: string) => `${Number(ym.slice(0, 4))}年${Number(ym.slice(5, 7))}月分`;
export const mdw = (d: string) => {
  const wd = ["日", "月", "火", "水", "木", "金", "土"][new Date(`${d}T00:00:00Z`).getUTCDay()];
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} (${wd})`;
};

export function DayTypeBadge({ d }: { d: DayCalc }) {
  if (d.dayType === "legal_off") return <Badge tone="critical" dot={false}>法定休日</Badge>;
  if (d.dayType === "scheduled_off") return <Badge tone="warn" dot={false}>所定休日</Badge>;
  return null;
}
