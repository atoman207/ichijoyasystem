import { canSeeAllStores } from "@/lib/auth/permissions";
import { LEAVE_TYPE } from "@/lib/hr/leave";
import { KIND_LABEL } from "@/lib/hr/timecard";
import type { Database, StoreId, User } from "@/lib/db/types";

/**
 * 店長が承認した休暇・打刻修正・休日出勤の申請のお知らせ (お客様のご要望 2026-12-11「■2」:
 * 店舗スタッフの申請は店長の承認だけで完了。本部・管理者には「承認した」ことを知らせる (確認のためで、承認の操作はいらない))。
 * 本部スタッフ・管理者のベルに、直近 MANAGER_DECIDED_DAYS 日の承認を出す (記録 1 件ごとのキー atd:<申請の ID>。勤怠の申請・承認の画面を開くと確認済み)
 */
export const MANAGER_DECIDED_DAYS = 7;

export interface DecidedHr {
  /** 申請の ID (休暇 = lv_…、打刻修正・休日出勤 = 勤怠の申請の ID) */
  key: string;
  kind: "lv" | "at";
  userId: string;
  storeId: StoreId;
  date: string;
  label: string;
  decidedBy: string;
  decidedAt: string;
}

export function managerDecidedHr(db: Pick<Database, "users" | "leaveRequests" | "attendanceRequests">, user: User, now: Date): DecidedHr[] {
  if (!user.active || !canSeeAllStores(user)) return [];
  const since = new Date(now.getTime() - MANAGER_DECIDED_DAYS * 86_400_000).toISOString();
  const managers = new Set(db.users.filter((u) => u.role === "store_manager").map((u) => u.id));
  const byManager = (r: { status: string; decidedBy?: string; decidedAt?: string; userId: string }) => r.status === "approved" && Boolean(r.decidedBy && managers.has(r.decidedBy)) && r.decidedBy !== user.id && r.userId !== user.id && (r.decidedAt ?? "") >= since;
  const rows: DecidedHr[] = [
    ...(db.leaveRequests ?? []).filter(byManager).map((r) => ({ key: r.id, kind: "lv" as const, userId: r.userId, storeId: r.storeId, date: r.date, label: LEAVE_TYPE[r.leaveType]?.label ?? "休暇", decidedBy: r.decidedBy!, decidedAt: r.decidedAt! })),
    ...(db.attendanceRequests ?? []).filter(byManager).map((r) => ({ key: r.id, kind: "at" as const, userId: r.userId, storeId: r.storeId, date: r.date, label: KIND_LABEL[r.kind] ?? "勤怠", decidedBy: r.decidedBy!, decidedAt: r.decidedAt! })),
  ];
  return rows.sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}
