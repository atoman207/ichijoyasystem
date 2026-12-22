import "server-only";
import type { Database, Order, ScheduleEvent, User } from "./types";
import { addAudit, newId, nowIso } from "./store";
import { HANDOVER_MARK, handoverMemo } from "@/lib/site-info";
import { HANDOVER_REF_PREFIX, HANDOVER_ROLE_LABEL, HANDOVER_WORK_KEY, cleanHandovers, handoverGroups, handoverRef, handoverSpan, parseHandoverRef, type HandoverGroup } from "@/lib/handover";
import { isMatchKind, matchHandoverEvents, type GroupMatch, type MatchEvent } from "@/lib/handover-match";
import { moveBookingsWithEvent } from "@/lib/scheduling/impact";
import { replanProductionForPickup } from "@/lib/scheduling/production";
import { planTablesReady } from "@/lib/scheduling/tables";
import { toDateKey } from "@/lib/format";
import { ADOPTED_KIND, VISIT_KINDS, adoptionAudit, isAdoptedVisit, isCaseVisit, restoreVisit, type CaseKeys } from "@/lib/visit-adopt";
import { buildCaseMap, caseIdOfEvent } from "@/lib/case-group";
import { PAIR_PREFIX } from "@/lib/schedule-pair";
import { SCHEDULE_KIND } from "@/lib/constants";
import { WORK_KEYS, countsFromText, itemsInTexts, type WorkKey } from "@/lib/work-summary";

/**
 * 受注の品目ごとの引取・納品の日程 (Order.handovers) → 予定表の予定 (src/lib/handover.ts)
 * ------------------------------------------------------------
 * - 引き取り・納品は日付の日だけの予定 (間の日には出ない)。同じ日・同じ時間の品目は 1 件にまとめる。リフォームは施工期間の「施工」
 * - 予定は source = "order"・sourceRef = "handover:<役割>:<行の ID>+…"。作り直すときは同じ役割で品目の重なる予定を使い回す
 *   (予定の ID・担当者・手で書いたメモ・車両の予約・製造の予定のつながりを保つ)
 * - 以前の形 (施工期間の「施工」の予定 1 件) の予定は、日程を保存したときに置き換える
 * - 同じ案件 (この受注・見積・問い合わせ・案件に追加した記録。src/lib/case-group.ts) の引き取り・納品・施工・訪問の予定 (予定表から移行した予定・
 *   予定表や問い合わせから手で登録した予定・引取から足した納品。ほかの受注の予定は除く) は、新しく作る代わりに紐付ける
 *   (どの画面から受注を登録しても同じ予定を二重にしない。お客様のご要望 2026-11-26「二重登録の防止」・2026-12-03)。
 *   どの予定を使うかは src/lib/handover-match.ts (同じ日の予定 → 同じ日の訪問 → 違う日のこれからの予定は新しい日程に動かす)。
 *   受注の登録の画面で「同じ日程に、追加の予定として登録する」を選んだときだけ紐付けずに足す (opts.noAdopt)
 * - 作業 (引き取り・1 日の施工) の日に同じ案件の訪問 (見積・現調・現見) の予定があれば、新しい予定を足さずにその予定を「現見」に切り替える
 *   (見積の訪問がその場で現見になったとき。src/lib/visit-adopt.ts)。作業を別の日に動かす・使わなくなったときは訪問の予定に戻す (消さない)
 * - 受注の scheduledStart / scheduledEnd は日程の最初の日・最後の日 (経営ダッシュボード・案件の状態・予定の提案が使う)
 */

export const isHandoverEvent = (e: Pick<ScheduleEvent, "source" | "sourceRef">): boolean => e.source === "order" && Boolean(e.sourceRef?.startsWith(HANDOVER_REF_PREFIX));

const KIND = { pickup: "pickup", delivery: "delivery", install: "install" } as const;

function titleOf(customerName: string | undefined, g: HandoverGroup, visit = false): string {
  const who = customerName ? `${customerName} 様 ` : "";
  const what = g.labels.join("・");
  if (visit) return `${who}現見 (${what})`;
  return g.role === "install" ? `${who}${what} 施工` : `${who}${HANDOVER_ROLE_LABEL[g.role]} (${what})`;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
const timeKey = (e: Pick<ScheduleEvent, "date" | "endDate" | "startTime" | "endTime" | "slot">) => `${e.date}|${e.endDate ?? ""}|${e.startTime ?? ""}|${e.endTime ?? ""}|${e.slot ?? ""}`;

/** 予定の件名・メモ・作業内容に書いてある品目 (書いていなければ空) */
export const itemsOnEvent = (e: Pick<ScheduleEvent, "title" | "memo" | "work">): WorkKey[] => itemsInTexts([e.title, e.memo, e.work]);

/** 工程表から作った予定 (src/lib/costing/koutei-store.ts) は受注の予定にしない */
const KOUTEI_REF = "koutei:";

/** 車両の予約・製造の予定・仮押さえ・作業の内容・依頼がつながっている予定 (別の予定にまとめて消さない) */
function lockedEvents(db: Database): Set<string> {
  const out = new Set<string>();
  const add = (id: string | undefined) => id && out.add(id);
  for (const b of db.resourceBookings ?? []) add(b.eventId);
  for (const j of db.productionJobs ?? []) if (j.status !== "cancelled") [j.pickupEventId, j.deliveryEventId].forEach(add);
  for (const h of db.scheduleHolds ?? []) add(h.eventId);
  for (const x of db.jobSpecs ?? []) if (x.recordType === "event") add(x.recordId);
  for (const p of db.tatamiProduction ?? []) add(p.eventId ?? (p.sourceKey.startsWith("ev:") ? p.sourceKey.slice(3) : undefined));
  for (const t of db.threads ?? []) add(t.eventId);
  return out;
}

/**
 * 受注の予定として使える、同じ案件の登録済みの予定 (受注登録の画面の案内 quote-order-plan.ts と共通)。受注の予定・ほかの受注の予定・工程表の予定は除く。
 * お客様だけの予定 (案件のつながっていない引き取り・納品・施工) は linked = false (同じ日のときだけ使う)。
 * caseRef = 案件を決める記録 (受注、受注の前は見積)
 */
export function caseScheduleEvents(db: Database, keys: CaseKeys, caseRef: string): { e: ScheduleEvent; m: MatchEvent }[] {
  const map = buildCaseMap(db);
  const myCase = map.caseOf(caseRef);
  const out: { e: ScheduleEvent; m: MatchEvent }[] = [];
  let locked: Set<string> | undefined;
  for (const e of db.schedule) {
    if (e.source === "order" || !isMatchKind(e.kind) || (e.orderId && e.orderId !== keys.orderId) || e.sourceRef?.startsWith(KOUTEI_REF)) continue;
    let linked = true;
    if (VISIT_KINDS.includes(e.kind)) {
      if (!isCaseVisit(e, keys)) continue;
    } else if (!((e.orderId && e.orderId === keys.orderId) || (e.quoteId && e.quoteId === keys.quoteId) || (e.inquiryId && e.inquiryId === keys.inquiryId) || (myCase && caseIdOfEvent(map, e) === myCase))) {
      if (e.orderId || e.quoteId || e.inquiryId || !keys.customerId || e.customerId !== keys.customerId) continue;
      linked = false;
    }
    locked ??= lockedEvents(db);
    out.push({ e, m: { id: e.id, kind: e.kind, date: e.date, endDate: e.endDate, startTime: e.startTime, slot: e.slot, linked, deliveryColumn: Boolean(e.sourceRef?.match(/^sheet:[^|]*\|[^|]*\|shiki\|/)), locked: locked.has(e.id), items: itemsOnEvent(e) } });
  }
  return out;
}

/** 日程の時間の欄 (引き取り・施工 / 納品) */
const TIME_FIELDS = {
  pickup: ["pickupStart", "pickupEnd", "pickupSlot"],
  install: ["pickupStart", "pickupEnd", "pickupSlot"],
  delivery: ["deliveryStart", "deliveryEnd", "deliverySlot"],
} as const;

/** 同じ日の登録済みの予定に紐付けるとき、日程に時間を入れていなければ予定の時間を残す (受注の日程にも書いて、次の保存で消えないように) */
function keepEventTime(o: Order, g: HandoverGroup, e: ScheduleEvent): void {
  if (g.start || g.slot || !(e.startTime || e.slot)) return;
  const [fs, fe, fp] = TIME_FIELDS[g.role];
  const next = { [fs]: e.startTime, [fe]: e.startTime ? e.endTime : undefined, [fp]: e.startTime ? undefined : e.slot };
  // 引き取りより前の納品の時間になるなど、日程として成り立たないときは入れない
  if (cleanHandovers((o.handovers ?? []).map((r) => (g.rowIds.includes(r.id) ? { ...r, ...next } : r))).error) return;
  g.start = next[fs] as string | undefined;
  g.end = next[fe] as string | undefined;
  g.slot = next[fp] as HandoverGroup["slot"];
  for (const r of o.handovers ?? []) if (g.rowIds.includes(r.id)) Object.assign(r, next);
}

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 登録済みの予定を受注の予定にしたことの変更履歴 (訪問 → 現見は adoptionAudit) */
function linkAudit(e: ScheduleEvent, before: Pick<ScheduleEvent, "kind" | "date" | "title">, o: Order, actorId: string) {
  const label = SCHEDULE_KIND[before.kind]?.label ?? before.kind;
  return {
    userId: actorId,
    action: "update" as const,
    entity: "schedule",
    entityId: e.id,
    entityLabel: e.title,
    summary: `登録済みの予定 (${before.date} ${label}) を受注 ${o.number} の予定に紐付け${before.date !== e.date ? ` (日程を ${e.date} に変更)` : ""} (新しい予定は足していません)`,
    storeId: o.storeId,
    changes: [...(before.date !== e.date ? [{ field: "date", before: before.date, after: e.date }] : []), ...(before.kind !== e.kind ? [{ field: "kind", before: label, after: SCHEDULE_KIND[e.kind]?.label ?? e.kind }] : []), ...(before.title !== e.title ? [{ field: "title", before: before.title, after: e.title }] : [])],
  };
}

/** 別の日に残っていた同じ種類の予定を、訪問から切り替えた予定にまとめて外す (メモ・作業内容・担当者は引き継ぐ。変更履歴に残す) */
function absorbEvent(db: Database, into: ScheduleEvent, gone: ScheduleEvent, o: Order, actorId: string): void {
  if (gone.memo && !gone.memo.startsWith(HANDOVER_MARK) && !into.memo?.includes(gone.memo)) into.memo = into.memo && !into.memo.startsWith(HANDOVER_MARK) ? `${into.memo}\n${gone.memo}` : gone.memo;
  into.work ??= gone.work;
  if (!into.assigneeIds.length) into.assigneeIds = [...gone.assigneeIds];
  for (const e of db.schedule) if (e.sourceRef === `${PAIR_PREFIX}${gone.id}`) e.sourceRef = `${PAIR_PREFIX}${into.id}`;
  addAudit(db, {
    userId: actorId,
    action: "delete",
    entity: "schedule",
    entityId: gone.id,
    entityLabel: gone.title,
    summary: `予定 (${gone.date} ${SCHEDULE_KIND[gone.kind]?.label ?? gone.kind}) を、受注 ${o.number} の ${into.date} の予定にまとめました (日程を ${md(into.date)} にしたため。二重にしない)`,
    storeId: o.storeId,
    changes: [
      { field: "date", before: gone.date, after: into.date },
      ...(gone.memo ? [{ field: "memo", before: gone.memo, after: null }] : []),
    ],
  });
}

/**
 * 日程から予定表の予定を作り直す。戻り値の moved は日時が変わった予定 (車両の予約・製造の予定の作り直しに使う)。
 * prevWorkers: 受注の担当を変えたときの前の担当 (前の担当のままの予定だけ新しい担当にする。予定ごとに変えた担当は残す)
 */
export function syncHandoverEvents(db: Database, o: Order, actorId: string, opts: { prevWorkers?: string[]; noAdopt?: boolean } = {}): { moved: ScheduleEvent[] } {
  const mine = db.schedule.filter((e) => e.orderId === o.id && e.source === "order");
  const moved: ScheduleEvent[] = [];
  if (o.status === "cancelled") return { moved };
  const groups = handoverGroups(o.handovers);
  const legacy = mine.filter((e) => !isHandoverEvent(e));
  const existing = mine.filter(isHandoverEvent);
  const used = new Set<string>();
  const quote = db.quotes.find((q) => q.id === o.quoteId);
  const customer = db.customers.find((c) => c.id === o.customerId);
  const memo = handoverMemo(o.siteInfo, o.workDetails);
  const location = o.siteAddress || customer?.address || undefined;
  const now = nowIso();
  const today = toDateKey(new Date());
  const keys = { orderId: o.id, quoteId: o.quoteId, inquiryId: quote?.inquiryId, customerId: o.customerId };
  // 切り替えた訪問の予定で、作業が別の日に動いたもの (訪問の予定に戻す)
  const restore: ScheduleEvent[] = [];

  // この受注の予定 (品目の重なる予定 → 以前の形の予定)
  const own: (ScheduleEvent | undefined)[] = [];
  for (const g of groups) {
    let cand: ScheduleEvent | undefined =
      existing
        .filter((e) => !used.has(e.id))
        .map((e) => ({ e, ref: parseHandoverRef(e.sourceRef) }))
        .filter((x) => x.ref?.role === g.role)
        .map((x) => ({ e: x.e, overlap: x.ref!.rowIds.filter((id) => g.rowIds.includes(id)).length }))
        .filter((x) => x.overlap > 0)
        .sort((a, b) => b.overlap - a.overlap)[0]?.e ?? legacy.find((e) => !used.has(e.id));
    if (cand) used.add(cand.id);
    if (cand && isAdoptedVisit(cand) && cand.date !== g.date) {
      // 訪問から切り替えた予定の作業が別の日に動いた: その日の訪問の記録は残し、作業の予定は別に決める
      restore.push(cand);
      cand = undefined;
    }
    own.push(cand);
  }
  // まだ予定のない日程は、同じ案件の登録済みの予定に紐付ける (src/lib/handover-match.ts)
  const found = opts.noAdopt || own.every(Boolean) ? [] : caseScheduleEvents(db, keys, o.id).filter((x) => !used.has(x.e.id));
  const matches: (GroupMatch | undefined)[] = found.length ? matchHandoverEvents(groups, cleanHandovers(o.handovers ?? []).rows, found.map((x) => x.m), { today, skip: (i) => Boolean(own[i]) }) : [];
  const absorbed = new Set<string>();

  for (const [i, g] of groups.entries()) {
    const match = own[i] ? undefined : matches[i];
    const cand = own[i] ?? (match ? found.find((x) => x.e.id === match.eventId)?.e : undefined);
    // 作業の日に同じ案件の訪問 (見積・現調・現見) があれば、その予定を切り替える (新しい予定を足さない)
    const canVisit = g.role === "pickup" || (g.role === "install" && !g.endDate);
    const adopting = match?.how === "visit" && canVisit;
    const was = cand ? { kind: cand.kind, date: cand.date, title: cand.title } : undefined;
    if (cand && match && match.how !== "move") keepEventTime(o, g, cand);
    // 種類は「現見」のまま (訪問から切り替えた予定が同じ日のあいだ)
    const visit = canVisit && Boolean(cand) && cand!.date === g.date && (adopting || isAdoptedVisit(cand!));
    const fields = {
      title: titleOf(customer?.name, g, visit),
      kind: visit ? ADOPTED_KIND : KIND[g.role],
      date: g.date,
      endDate: g.endDate,
      startTime: g.start,
      endTime: g.start ? g.end : undefined,
      // 時刻のない午前・午後 (受注の画面の「AM」「PM」)
      slot: g.start ? undefined : g.slot,
      storeId: o.storeId,
      customerId: o.customerId,
      orderId: o.id,
      quoteId: o.quoteId,
      inquiryId: quote?.inquiryId,
      location,
      source: "order" as const,
      sourceRef: handoverRef(g),
    };
    if (cand) {
      used.add(cand.id);
      const before = JSON.stringify(cand);
      const beforeTime = timeKey(cand);
      // 担当者: はじめて受注の予定にする予定 (移行した予定・訪問・以前の形) は、担当がいなければ受注の担当。もう受注の予定になっているものは、
      // 受注の担当を変えたときだけ、担当がいない・前の担当のままの予定を新しい担当にする
      // (予定表で外した担当者が、日程を保存し直すたびに戻っていた。お客様のご要望 2026-12-03「担当者の削除」)
      const workersMoved = Boolean(opts.prevWorkers) && !sameSet(opts.prevWorkers!, o.workerIds);
      const unassigned = !cand.assigneeIds.length && (workersMoved || !existing.includes(cand));
      if (unassigned || (workersMoved && sameSet(cand.assigneeIds, opts.prevWorkers!))) cand.assigneeIds = [...o.workerIds];
      Object.assign(cand, fields);
      if (!cand.memo || cand.memo.startsWith(HANDOVER_MARK)) cand.memo = memo;
      // 品目を分けた納品の予定に、前のまとめた仕事内容 (別の品目) が残らないようにする (お客様のご連絡 2026-12-22「■5」)
      if (cand.work?.trim()) {
        const allowed = new Set(g.rowIds.flatMap((id) => {
          const row = (o.handovers ?? []).find((r) => r.id === id);
          const k = row ? HANDOVER_WORK_KEY[row.item] : undefined;
          return k ? [k] : [];
        }));
        const mentioned = countsFromText(cand.work, { shorthand: true });
        if (WORK_KEYS.some((k) => (mentioned[k] > 0 || mentioned.seen[k]) && !allowed.has(k))) cand.work = undefined;
      }
      if (JSON.stringify(cand) !== before) {
        cand.updatedBy = actorId;
        cand.updatedAt = now;
      }
      if (timeKey(cand) !== beforeTime) moved.push(cand);
      if (match && was) addAudit(db, adopting ? adoptionAudit(cand, was.kind, o, actorId) : linkAudit(cand, was, o, actorId));
      const gone = match?.absorb ? db.schedule.find((e) => e.id === match.absorb) : undefined;
      if (gone) {
        absorbEvent(db, cand, gone, o, actorId);
        absorbed.add(gone.id);
      }
      continue;
    }
    const ev: ScheduleEvent = { id: newId("ev"), ...fields, assigneeIds: [...o.workerIds], memo, createdBy: actorId, createdAt: now, updatedBy: actorId, updatedAt: now };
    db.schedule.push(ev);
    used.add(ev.id);
  }
  // 使わなくなった予定 (品目の削除・まとめ方の変更) と、置き換えた以前の「施工」の予定を外す。訪問から切り替えた予定は訪問の予定に戻す
  for (const e of mine) if (!used.has(e.id) && isAdoptedVisit(e)) restore.push(e);
  for (const e of restore) {
    restoreVisit(e, actorId, now);
    e.kind = "survey";
  }
  const drop = new Set([...mine.filter((e) => !used.has(e.id) && !isAdoptedVisit(e) && !restore.includes(e)).map((e) => e.id), ...absorbed]);
  if (drop.size) db.schedule = db.schedule.filter((e) => !drop.has(e.id));

  const span = handoverSpan(o.handovers);
  o.scheduledStart = span.start;
  o.scheduledEnd = span.start ? span.end : undefined;
  if (o.status === "confirmed" && span.start) o.status = "scheduled";
  if (o.status === "scheduled" && !span.start) o.status = "confirmed";
  return { moved };
}

/** 日時が変わった予定の後続 (車両・設備の予約を移す・引き取りが動いたら製造の予定を作り直す)。戻り値は注意の文 */
export function followMovedEvents(db: Database, user: User | undefined, moved: ScheduleEvent[]): string[] {
  if (!moved.length || !planTablesReady()) return [];
  const out: string[] = [];
  let bookings = 0;
  for (const ev of moved) {
    bookings += moveBookingsWithEvent(db, ev);
    if (ev.kind === "pickup" && user) out.push(...replanProductionForPickup(db, user, ev));
  }
  if (bookings) out.unshift("車両・設備の予約も移しました。");
  return out;
}
