import type { AppSetting, Database, LeaveGrant, User } from "@/lib/db/types";
import { AUTO_GRANT_ID, addYearsKey, autoGrantDates, autoGrantMarks, daysBetweenKeys, fmtDays, grantExpiry, hrSettings, leaveEmployees, suggestGrant } from "./leave";
import { attendanceSettings, staffCategory } from "./timecard";

/**
 * 有給の自動の付与 (お客様のご要望 2026-12-24「各社員の付与日に自動で反映される形に」。キャスタイムと同じ)
 * ------------------------------------------------------------
 * - 付与日と日数は「次の付与の目安」(leave.ts の suggestGrant = 基準日・雇い入れ日・週の所定労働日数から法定の日数) と同じ
 * - 1 人・1 つの付与日に 1 回だけ。付与した印を settings の id = `leave_auto_grant` に残すので、
 *   本部・管理者が削除した付与 (出勤率 8 割未満など) を自動で付け直さない
 * - 日数を決められない・これまでの付与が分からない・付与日から 31 日より経った社員は自動では付けず、一覧で知らせる
 * - 役員 (勤怠の区分 officer) と、「自動で付与しない」にした社員 (LeaveProfile.noAutoGrant。出勤率 8 割未満など) は対象外。設定 autoGrant (hr_leave) で全員分を止められる
 * 書き込みは mutate の中で applyAutoGrants。動かすのは leave-auto-grant-run.ts
 */
/** 付与日からこの日数までは、あとからでも自動で付ける (サーバーが止まっていた日・休みの日のため) */
export const AUTO_GRANT_CATCH_UP_DAYS = 31;

type Db = Pick<Database, "users" | "stores" | "settings" | "leaveGrants">;
const keyOf = (userId: string, date: string) => `${userId}|${date}`;

export interface AutoGrantPlan {
  due: { user: User; date: string; days: number }[];
  /** 付与日を過ぎているが、自動では付けない社員と理由 */
  hold: { user: User; date: string; reason: string }[];
}

export function planAutoGrants(db: Db, today: string): AutoGrantPlan {
  const out: AutoGrantPlan = { due: [], hold: [] };
  const att = attendanceSettings(db);
  for (const user of leaveEmployees(db)) {
    if (staffCategory(att, user) === "officer" || hrSettings(db).profiles[user.id]?.noAutoGrant) continue;
    const next = suggestGrant(db, user, today);
    if (!next?.due) continue;
    const { date } = next;
    const known = db.leaveGrants.some((g) => g.userId === user.id) || Boolean(hrSettings(db).profiles[user.id]?.openingBase) || autoGrantDates(db, user.id).length > 0;
    const hold = (reason: string) => out.hold.push({ user, date, reason });
    if (!next.days) hold(next.months === undefined ? "雇い入れ日が未登録のため日数が決まりません" : "付与日の時点で勤続 6 か月未満です");
    else if (!known && (next.months ?? 0) >= 18) hold("これまでの付与・残日数が登録されていません");
    else if (daysBetweenKeys(date, today) > AUTO_GRANT_CATCH_UP_DAYS) hold(`付与日から ${AUTO_GRANT_CATCH_UP_DAYS} 日より経っています`);
    else out.due.push({ user, date, days: next.days });
  }
  return out;
}

/** 付与日の来た社員に付与する (mutate の中で呼ぶ)。付与した行を返す */
export function applyAutoGrants(db: Database, today: string, by: string, now: string, makeId: (prefix: string) => string): LeaveGrant[] {
  if (!hrSettings(db).autoGrant) return [];
  const { due } = planAutoGrants(db, today);
  if (!due.length) return [];
  const grants = due.map((d): LeaveGrant => ({ id: makeId("lg"), userId: d.user.id, kind: "grant", grantDate: d.date, expiresOn: grantExpiry(d.date), days: d.days, note: "自動で付与", createdBy: by, createdAt: now }));
  db.leaveGrants = [...db.leaveGrants, ...grants];
  // 3 年より前の印は残さない (付与日が過ぎた古い付与は、もともと自動で付けない)
  const oldest = addYearsKey(today, -3);
  const done = Object.fromEntries(Object.entries(autoGrantMarks(db)).filter(([k]) => k.slice(k.lastIndexOf("|") + 1) >= oldest));
  for (const g of grants) done[keyOf(g.userId, g.grantDate)] = { at: now, days: g.days, grantId: g.id };
  const row: AppSetting = { id: AUTO_GRANT_ID, value: { done }, updatedBy: by, updatedAt: now };
  const cur = db.settings.find((s) => s.id === AUTO_GRANT_ID);
  if (cur) Object.assign(cur, row);
  else db.settings.push(row);
  return grants;
}

export const autoGrantSummary = (g: Pick<LeaveGrant, "days" | "expiresOn">) => `有給を自動で ${fmtDays(g.days)} 付与 (期限 ${g.expiresOn})`;
