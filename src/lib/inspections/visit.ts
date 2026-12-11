import type { InspectionCall, ScheduleEvent } from "@/lib/db/types";

/**
 * 点検のインセンティブの数え方 (勤怠のインセンティブ src/lib/hr/incentive-month.ts と点検電話の画面で共通。import は型だけ)
 * ------------------------------------------------------------
 * 点検 1 件 = 予定表の点検の予定で「点検の電話をした人」(inspectionBy) のあるもの。お客様宅に伺って初めて発生する
 * (アポの段階では発生しない) ので、予定の日が今日までのものを数える。
 * 点検電話の記録で「伺えなかった」とした予定 (留守・お客様のご都合で中止など) は数えない。
 * 点検電話の記録のない予定は今までどおり (予定の日が過ぎれば伺ったものとする)
 */

/** 点検電話の記録で「伺えなかった」とした予定の ID (結び付けている予定の記録だけ) */
export function missedInspectionEventIds(db: { inspectionCalls?: Pick<InspectionCall, "eventId" | "visit">[] }): Set<string> {
  const out = new Set<string>();
  for (const c of db.inspectionCalls ?? []) {
    if (c.eventId && c.visit?.result === "missed" && c.visit.eventId === c.eventId) out.add(c.eventId);
  }
  return out;
}

export type InspectionVisitState = "upcoming" | "visited" | "missed";

/** 点検の予定の状態: まだ (予定の日が先) / 伺った (数える) / 伺えなかった (数えない) */
export function inspectionVisitState(e: Pick<ScheduleEvent, "id" | "date">, today: string, missed: Set<string>): InspectionVisitState {
  if (missed.has(e.id)) return "missed";
  return e.date > today ? "upcoming" : "visited";
}

/** 期間の点検の予定 (点検の電話をした人のある予定。日付の順)。数えるかどうかは state */
export function inspectionEventsIn(
  db: { schedule: Pick<ScheduleEvent, "id" | "date" | "inspectionBy" | "title" | "customerId" | "storeId" | "kind">[]; inspectionCalls?: Pick<InspectionCall, "eventId" | "visit">[] },
  from: string,
  to: string,
  today: string,
): { event: Pick<ScheduleEvent, "id" | "date" | "inspectionBy" | "title" | "customerId" | "storeId" | "kind">; state: InspectionVisitState }[] {
  const missed = missedInspectionEventIds(db);
  return db.schedule
    .filter((e) => e.inspectionBy && e.date >= from && e.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    .map((event) => ({ event, state: inspectionVisitState(event, today, missed) }));
}

/** 電話をした人ごとの伺った点検の件数 (インセンティブの件数) */
export function visitedInspectionCounts(
  db: { schedule: Pick<ScheduleEvent, "id" | "date" | "inspectionBy" | "title" | "customerId" | "storeId" | "kind">[]; inspectionCalls?: Pick<InspectionCall, "eventId" | "visit">[] },
  from: string,
  to: string,
  today: string,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const { event, state } of inspectionEventsIn(db, from, to, today)) {
    if (state !== "visited") continue;
    out.set(event.inspectionBy!, (out.get(event.inspectionBy!) ?? 0) + 1);
  }
  return out;
}
