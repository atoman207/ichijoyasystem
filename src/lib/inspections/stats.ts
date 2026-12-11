import type { InspectionAttempt, InspectionCall, InspectionResult, ScheduleEvent, StoreId } from "@/lib/db/types";
import { ANSWERED_RESULTS, jstDay } from "./model";
import { inspectionVisitState, missedInspectionEventIds } from "./visit";

/**
 * 点検電話の集計 (テレアポ結果入力シートと同じ数え方。画面・印刷・Excel・テストで共通。import は型と model・visit だけ)
 * ------------------------------------------------------------
 * 電話件数 = 電話 1 回ずつ (かけ直しも数える) / 出た件数 = お客様と話せた電話 / 点検・受注 = 結果が点検・受注の電話。
 * つながった率 = 出た件数 ÷ 電話件数、点検・受注率 = 点検・受注 ÷ 出た件数 (シートの率)。
 * 点検の予定 = 点検の予定を入れた行、伺った = 予定の日が過ぎた点検 (「伺えなかった」は除く = インセンティブと同じ)
 */

export interface CallStat {
  /** 電話件数 */
  calls: number;
  /** 出た件数 (お客様と話せた) */
  answered: number;
  noAnswer: number;
  voicemail: number;
  connected: number;
  inspection: number;
  order: number;
  none: number;
}

export const emptyStat = (): CallStat => ({ calls: 0, answered: 0, noAnswer: 0, voicemail: 0, connected: 0, inspection: 0, order: 0, none: 0 });

export function addAttempt(s: CallStat, r: InspectionResult): void {
  s.calls++;
  if (ANSWERED_RESULTS.includes(r)) s.answered++;
  if (r === "no_answer") s.noAnswer++;
  else if (r === "voicemail") s.voicemail++;
  else if (r === "connected") s.connected++;
  else if (r === "inspection") s.inspection++;
  else if (r === "order") s.order++;
  else if (r === "none") s.none++;
}

/** 率 (%。分母 0 は null) */
export const rate = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
export const rateText = (n: number, d: number): string => {
  const r = rate(n, d);
  return r === null ? "-" : `${r.toFixed(1)}%`;
};
/** つながった率 (出た件数 ÷ 電話件数) */
export const answeredRate = (s: CallStat) => rate(s.answered, s.calls);
/** 点検・受注率 (点検・受注 ÷ 出た件数) */
export const bookedRate = (s: CallStat) => rate(s.inspection + s.order, s.answered);

export interface TargetCounts {
  targets: number;
  todo: number;
  retry: number;
  done: number;
  excluded: number;
  /** 点検の予定を入れた行 */
  booked: number;
  /** 伺った点検 */
  visited: number;
  /** 伺えなかった点検 */
  missed: number;
  /** 問い合わせ・受注につなげた行 */
  linked: number;
}

const emptyCounts = (): TargetCounts => ({ targets: 0, todo: 0, retry: 0, done: 0, excluded: 0, booked: 0, visited: 0, missed: 0, linked: 0 });

export interface DayRow {
  day: string;
  storeId: StoreId;
  userId: string;
  stat: CallStat;
}

export interface InspectionStats {
  total: CallStat;
  byStore: Map<string, CallStat>;
  byUser: Map<string, CallStat>;
  /** 電話した日 × 店舗 × 電話した人 (シートの行と同じ) */
  byDay: DayRow[];
  counts: TargetCounts;
  countsByStore: Map<string, TargetCounts>;
  /** 電話した人ごとの点検の予定・伺った件数 (点検の予定の「点検の電話をした人」) */
  visitsByUser: Map<string, { booked: number; visited: number; missed: number }>;
}

export interface StatsFilter {
  /** 電話した日の範囲 (日本時間) */
  from?: string;
  to?: string;
  storeIds?: Set<string>;
}

/** 電話の行の集計。events = 予定表 (点検の予定の日・電話した人) */
export function inspectionStats(
  calls: Pick<InspectionCall, "storeId" | "attempts" | "status" | "eventId" | "visit" | "inquiryId" | "orderId">[],
  events: Pick<ScheduleEvent, "id" | "date" | "inspectionBy">[],
  today: string,
  f: StatsFilter = {},
): InspectionStats {
  const total = emptyStat();
  const byStore = new Map<string, CallStat>();
  const byUser = new Map<string, CallStat>();
  const dayMap = new Map<string, DayRow>();
  const counts = emptyCounts();
  const countsByStore = new Map<string, TargetCounts>();
  const visitsByUser = new Map<string, { booked: number; visited: number; missed: number }>();
  const evs = new Map(events.map((e) => [e.id, e]));
  const missed = missedInspectionEventIds({ inspectionCalls: calls });
  const inDay = (a: InspectionAttempt) => {
    const d = jstDay(a.at);
    return (!f.from || d >= f.from) && (!f.to || d <= f.to);
  };
  for (const c of calls) {
    if (f.storeIds && !f.storeIds.has(c.storeId)) continue;
    const sc = countsByStore.get(c.storeId) ?? emptyCounts();
    countsByStore.set(c.storeId, sc);
    const bump = (k: keyof TargetCounts) => {
      counts[k]++;
      sc[k]++;
    };
    bump("targets");
    bump(c.status);
    if (c.inquiryId || c.orderId) bump("linked");
    const ev = c.eventId ? evs.get(c.eventId) : undefined;
    if (ev) {
      bump("booked");
      const state = inspectionVisitState(ev, today, missed);
      if (state === "visited") bump("visited");
      if (state === "missed") bump("missed");
      if (ev.inspectionBy) {
        const v = visitsByUser.get(ev.inspectionBy) ?? { booked: 0, visited: 0, missed: 0 };
        v.booked++;
        if (state === "visited") v.visited++;
        if (state === "missed") v.missed++;
        visitsByUser.set(ev.inspectionBy, v);
      }
    }
    for (const a of c.attempts) {
      if (!inDay(a)) continue;
      addAttempt(total, a.result);
      const s = byStore.get(c.storeId) ?? emptyStat();
      addAttempt(s, a.result);
      byStore.set(c.storeId, s);
      const u = byUser.get(a.by) ?? emptyStat();
      addAttempt(u, a.result);
      byUser.set(a.by, u);
      const day = jstDay(a.at);
      const key = `${day}|${c.storeId}|${a.by}`;
      const row = dayMap.get(key) ?? { day, storeId: c.storeId, userId: a.by, stat: emptyStat() };
      addAttempt(row.stat, a.result);
      dayMap.set(key, row);
    }
  }
  const byDay = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day) || a.storeId.localeCompare(b.storeId) || a.userId.localeCompare(b.userId));
  return { total, byStore, byUser, byDay, counts, countsByStore, visitsByUser };
}
