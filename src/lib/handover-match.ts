/**
 * 受注の引取・納品 (施工) の日程と、同じ案件の登録済みの予定の対応 (お客様のご要望 2026-12-03「予定・作業数量の二重登録」)
 * ------------------------------------------------------------
 * 受注を登録するとき、既定 (チェックなし) では登録済みの予定に紐付け、新しい予定を足さない:
 *  ① 同じ日の同じ種類の予定 (引き取り・納品・施工。過ぎた日も): その予定を受注の予定にする (same。何件かあれば時間・品目の合うものから)
 *  ② 同じ日の訪問 (見積・現調・現見): 引き取り・1 日の施工は「現見」に (visit)。納品は、現見で、引き取りより後の日か予定表の納品の欄から移行したものを納品に (visit)
 *  ③ 違う日の同じ種類のこれからの予定 (案件にひも付いたもの): 新しい日程に動かす (move。前の日には残さない)。
 *    別の品目だけが書いてある予定 (畳の引き取りの予定と、襖の日程) は動かさない
 *  ④ どれもなければ新しい予定
 * ② で訪問を使ったのに、別の日に同じ種類のこれからの予定が残るときは、訪問にまとめる (absorb。すべての品目の日程が決まっているときだけ)。
 * 過ぎた日の予定は別の日に動かさない (行った記録を残す)。
 * サーバー (src/lib/db/handover-events.ts) と受注登録の画面の案内 (QuoteToOrderForm) で共通。import は型と純粋関数だけ
 */
import type { HandoverSlot, OrderHandover, ScheduleKind } from "@/lib/db/types";
import { HANDOVER_WORK_KEY, isInstall, type HandoverGroup, type HandoverRole } from "@/lib/handover";

export interface MatchEvent {
  id: string;
  kind: ScheduleKind;
  date: string;
  endDate?: string;
  startTime?: string;
  slot?: HandoverSlot;
  /** 案件 (受注・見積・問い合わせ) にひも付いている予定。false = お客様だけの予定 (同じ日のときだけ使う) */
  linked: boolean;
  /** 予定表 (スプレッドシート) の納品の欄から移行した予定 */
  deliveryColumn?: boolean;
  /** 車両の予約・製造の予定・依頼などがつながっている (別の予定にまとめて消さない) */
  locked?: boolean;
  /** 件名・メモ・作業内容に書いてある品目 (tatami・fusuma・shoji・amido・curtain)。書いていなければ空 */
  items?: string[];
}

/** same = 同じ日の予定に紐付け / visit = 同じ日の訪問の予定を使う / move = 別の日の予定を新しい日程に動かす */
export type MatchHow = "same" | "visit" | "move";

export interface GroupMatch {
  eventId: string;
  how: MatchHow;
  /** この予定にまとめて外す、別の日の同じ種類の予定 */
  absorb?: string;
}

const VISITS: readonly ScheduleKind[] = ["survey", "site_survey", "onsite_quote"];
const KINDS: Record<HandoverRole, readonly ScheduleKind[]> = { pickup: ["pickup"], delivery: ["delivery"], install: ["install", "reform"] };

export const matchKinds = (role: HandoverRole): readonly ScheduleKind[] => KINDS[role];
export const isMatchKind = (kind: ScheduleKind): boolean => VISITS.includes(kind) || Object.values(KINDS).some((ks) => ks.includes(kind));

const half = (x: { startTime?: string; start?: string; slot?: HandoverSlot }): HandoverSlot | undefined => {
  const t = x.startTime ?? x.start;
  return t ? (t < "12:00" ? "am" : "pm") : x.slot;
};
/** 時間の近さ (0 = 同じ時刻・同じ午前午後 / 1 = 同じ午前午後 / 2 = どちらかに時間の指定がない / 3 = 違う) */
function timeScore(g: HandoverGroup, e: MatchEvent): number {
  if ((g.start ?? "") === (e.startTime ?? "") && (g.start ? true : (g.slot ?? "") === (e.slot ?? ""))) return 0;
  const a = half(g);
  const b = half(e);
  if (!a || !b) return 2;
  return a === b ? 1 : 3;
}
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b));
const at = (e: MatchEvent) => e.startTime ?? (e.slot === "am" ? "09:00" : e.slot === "pm" ? "13:00" : "99:99");
const single = (e: MatchEvent) => !e.endDate || e.endDate === e.date;

/**
 * 日程の予定 (handoverGroups の並び) ごとに、使う登録済みの予定。skip = もう決まっている予定 (受注の予定を使い回すもの)
 * @param rows 受注の日程のすべての行 (引取日の前後・未定の品目を見る)
 */
export function matchHandoverEvents(groups: HandoverGroup[], rows: OrderHandover[], events: MatchEvent[], opts: { today: string; skip?: (index: number) => boolean }): (GroupMatch | undefined)[] {
  const out: (GroupMatch | undefined)[] = groups.map(() => undefined);
  const open = groups.map((_, i) => i).filter((i) => !opts.skip?.(i));
  const used = new Set<string>();
  const take = (i: number, e: MatchEvent, how: MatchHow) => {
    out[i] = { eventId: e.id, how };
    used.add(e.id);
  };
  const free = (i: number) => out[i] === undefined;
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  // 別の品目だけが書いてある予定か (どちらかの品目が分からなければ別とはしない)
  const keysOf = groups.map((g) => g.rowIds.map((id) => HANDOVER_WORK_KEY[rowOf.get(id)?.item ?? "other"]));
  const otherItems = (i: number, e: MatchEvent) => Boolean(e.items?.length) && keysOf[i].length > 0 && keysOf[i].every((k) => k !== undefined && !e.items!.includes(k));

  // ① 同じ日の同じ種類の予定 (時間の近い組から。案件にひも付いた予定を先に)
  const pairs = open.flatMap((i) => events.filter((e) => e.date === groups[i].date && KINDS[groups[i].role].includes(e.kind)).map((e) => ({ i, e, s: timeScore(groups[i], e) + (otherItems(i, e) ? 5 : 0) + (e.linked ? 0 : 10) })));
  pairs.sort((a, b) => a.s - b.s || a.i - b.i || at(a.e).localeCompare(at(b.e)));
  for (const p of pairs) if (free(p.i) && !used.has(p.e.id)) take(p.i, p.e, "same");

  // ② 同じ日の訪問 (1 日だけの予定。現見を先・早い時間を先)
  const visitOf = (date: string, ok: (e: MatchEvent) => boolean) =>
    events.filter((e) => VISITS.includes(e.kind) && !used.has(e.id) && e.date === date && single(e) && ok(e)).sort((a, b) => Number(b.kind === "onsite_quote") - Number(a.kind === "onsite_quote") || at(a).localeCompare(at(b)))[0];
  for (const i of open) {
    const g = groups[i];
    if (!free(i) || !(g.role === "pickup" || (g.role === "install" && !g.endDate))) continue;
    const v = visitOf(g.date, () => true);
    if (v) take(i, v, "visit");
  }
  for (const i of open) {
    const g = groups[i];
    if (!free(i) || g.role !== "delivery") continue;
    // 引き取りより後の日の現見・予定表の納品の欄の現見 = その日に納める予定
    const pickups = g.rowIds.map((id) => rowOf.get(id)?.pickupDate);
    const after = pickups.every((d) => d !== undefined && d < g.date);
    const v = visitOf(g.date, (e) => e.kind === "onsite_quote" && (after || Boolean(e.deliveryColumn)));
    if (v) take(i, v, "visit");
  }

  // ③ 違う日の同じ種類のこれからの予定 (近い日から)
  const movable = (role: HandoverRole) => events.filter((e) => e.linked && !used.has(e.id) && e.date >= opts.today && KINDS[role].includes(e.kind));
  const moves = open.filter((i) => free(i) && groups[i].role !== "install").flatMap((i) => movable(groups[i].role).filter((e) => !otherItems(i, e)).map((e) => ({ i, e, d: days(e.date, groups[i].date) })));
  moves.sort((a, b) => a.d - b.d || a.i - b.i || a.e.date.localeCompare(b.e.date));
  for (const m of moves) if (free(m.i) && !used.has(m.e.id)) take(m.i, m.e, "move");
  // 施工は、日程も予定も 1 つずつのときだけ (工事は何日かに分けて予定を入れることがあるため)
  const installs = groups.flatMap((g, i) => (g.role === "install" ? [i] : []));
  if (installs.length === 1 && open.includes(installs[0]) && free(installs[0])) {
    const c = movable("install");
    if (c.length === 1) take(installs[0], c[0], "move");
  }

  // 訪問を使ったのに別の日に残る同じ種類のこれからの予定は、訪問にまとめる (日程の未定の品目があれば、その品目の予定かもしれないので残す)
  for (const i of open) {
    const g = groups[i];
    const m = out[i];
    if (m?.how !== "visit" || g.role === "install") continue;
    const side = g.role === "pickup" ? "pickupDate" : "deliveryDate";
    if (rows.some((r) => !isInstall(r) && !r[side])) continue;
    const left = movable(g.role)
      .filter((e) => !e.locked && e.date !== g.date && !otherItems(i, e))
      .sort((a, b) => days(a.date, g.date) - days(b.date, g.date))[0];
    if (!left) continue;
    m.absorb = left.id;
    used.add(left.id);
  }
  return out;
}

export interface EventOutcome {
  event: MatchEvent;
  /** 使う: same 紐付け / visit 現見 (納品) にする / move 日程を変えて使う / absorb まとめる。使わない: keep そのまま残す */
  how: MatchHow | "absorb" | "keep";
  group?: HandoverGroup;
}

/** 受注登録の画面の案内: 登録済みの予定がそれぞれどうなるか + 新しく作る予定 (addNew = 「追加の予定として登録する」) */
export function matchOutcomes(groups: HandoverGroup[], rows: OrderHandover[], events: MatchEvent[], opts: { today: string; addNew?: boolean }): { events: EventOutcome[]; added: HandoverGroup[] } {
  const m = opts.addNew ? groups.map(() => undefined) : matchHandoverEvents(groups, rows, events, opts);
  const byEvent = new Map<string, EventOutcome>();
  m.forEach((x, i) => {
    if (!x) return;
    byEvent.set(x.eventId, { event: events.find((e) => e.id === x.eventId)!, how: x.how, group: groups[i] });
    if (x.absorb) byEvent.set(x.absorb, { event: events.find((e) => e.id === x.absorb)!, how: "absorb", group: groups[i] });
  });
  return { events: events.map((e) => byEvent.get(e.id) ?? { event: e, how: "keep" as const }), added: groups.filter((_, i) => !m[i]) };
}
