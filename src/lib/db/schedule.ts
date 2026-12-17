import "server-only";
import type { Database, Inquiry, Order, Quote, ScheduleEvent, StoreId, User } from "./types";
import { addAudit, newId, nowIso } from "./store";
import { scopeByStore } from "@/lib/auth/permissions";
import { addDays, toDateKey } from "@/lib/format";
import { HANDOVER_MARK, handoverMemo } from "@/lib/site-info";
import { syncHandoverEvents } from "./handover-events";
import { ADOPTED_KIND, adoptionAudit, isAdoptedVisit, restoreVisit, sameDayVisit } from "@/lib/visit-adopt";

/**
 * 予定表と案件 (問い合わせ → 見積 → 受注) をつなぐサーバー側の処理
 * ------------------------------------------------------------
 * - 案件はどの段階から辿っても同じ 1 件として扱う (問い合わせ・見積・受注の ID をそろえる)
 * - 予定は案件の ID を持つので、案件に登録した予定は担当者とともに店舗のカレンダーへそのまま載る
 * - 受注の施工予定 (施工期間・施工担当・現場住所) は「施工」の予定 1 件 (source = "order") と双方向に連動する
 * - 品目ごとの引取・納品の日程 (Order.handovers) のある受注は、引き取り・納品 (・施工) の予定と連動する (./handover-events.ts)
 */

export type CaseType = "inquiry" | "quote" | "order";

export interface CaseRef {
  /** 案件の現在の段階 (最も進んだもの) */
  type: CaseType;
  id: string;
  number: string;
  title: string;
  stage: string;
  href: string;
  storeId: StoreId;
  customerId?: string;
  customerName: string;
  /** 予定の場所の初期値 (現場住所 / お客様の住所) */
  location?: string;
  /** 担当者の初期値 (施工担当 / 問い合わせ担当 / 見積作成者) */
  assigneeIds: string[];
  inquiryId?: string;
  quoteId?: string;
  orderId?: string;
  /** 進行中 (失注・期限切れ・キャンセル・入金済み以外) */
  open: boolean;
  /** 受注の契約承認待ち (施工予定は仮押さえ) */
  pending: boolean;
}

const STAGE: Record<CaseType, string> = { inquiry: "問い合わせ", quote: "見積", order: "受注・施工" };
const DONE_ORDER = ["completed", "invoiced", "paid", "cancelled"];

/** 受注の施工予定を変更できる状態か */
export function orderEditable(o: Pick<Order, "status">): boolean {
  return !DONE_ORDER.includes(o.status);
}

/**
 * 受注の引取・納品の日程 (品目ごと) を変えられるか。取消・削除の受注を除き、施工完了・請求書の発行・入金のあとも変えられる
 * (お客様のご要望 2026-12-17 夜「■4」: 現場では急な日程の変更が多く、請求書を発行したあとに納品日が後ろにずれたり前倒しになったりする。
 * 管理者に限らず、すべての社員が変更できる)。売上日 (売上計上日) と請求書は変えない
 */
export function handoverDatesEditable(o: Pick<Order, "status" | "deleted">): boolean {
  return o.status !== "cancelled" && !o.deleted;
}

/** 売上確定・請求書の発行・入金のあとの受注か (日程を変えても売上日は変わらないことを知らせる) */
export function salesSettledOrder(o: Pick<Order, "status">): boolean {
  return o.status === "completed" || o.status === "invoiced" || o.status === "paid";
}

/** 案件の参照を作る関数一式 (一覧表示で何度も引くので索引を作ってから使う) */
export function createCaseResolver(db: Database) {
  const inquiries = new Map(db.inquiries.map((i) => [i.id, i]));
  const quotes = new Map(db.quotes.map((q) => [q.id, q]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const orderByQuote = new Map(db.orders.map((o) => [o.quoteId, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));

  const orderOf = (q?: Quote): Order | undefined => (q ? ((q.orderId ? orders.get(q.orderId) : undefined) ?? orderByQuote.get(q.id)) : undefined);

  /** 進行中の案件に追加した記録: 追加した先の案件の現場住所 */
  function rootSite(caseId: string | undefined): string | undefined {
    if (!caseId) return undefined;
    const inq = inquiries.get(caseId);
    const q = inq?.quoteId ? quotes.get(inq.quoteId) : quotes.get(caseId);
    const o = orderOf(q) ?? orders.get(caseId);
    return o?.siteAddress || q?.siteAddress || inq?.siteAddress || undefined;
  }

  function build(inq?: Inquiry, q?: Quote, o?: Order): CaseRef | undefined {
    const head = o ?? q ?? inq;
    if (!head) return undefined;
    const type: CaseType = o ? "order" : q ? "quote" : "inquiry";
    const customerId = o?.customerId ?? q?.customerId ?? inq?.customerId;
    const customer = customerId ? customers.get(customerId) : undefined;
    const open = o
      ? o.status !== "cancelled" && o.status !== "paid"
      : q
        ? !["rejected", "expired"].includes(q.status)
        : !["lost", "closed"].includes(inq!.status);
    return {
      type,
      id: head.id,
      number: head.number,
      title: o?.title ?? q?.title ?? inq?.summary ?? "",
      stage: STAGE[type],
      href: `/${type === "order" ? "orders" : type === "quote" ? "quotes" : "inquiries"}/${head.id}`,
      storeId: head.storeId,
      customerId,
      customerName: customer?.name ?? inq?.contactName ?? "",
      // 現場住所 (受注 → 見積 → 問い合わせ → 追加した先の案件)。登録がなければ顧客住所
      location: o?.siteAddress || q?.siteAddress || inq?.siteAddress || rootSite(inq?.caseId ?? q?.caseId) || customer?.address || undefined,
      assigneeIds: o?.workerIds.length ? [...o.workerIds] : inq?.assignedUserId ? [inq.assignedUserId] : q ? [q.createdBy] : [],
      inquiryId: inq?.id ?? q?.inquiryId,
      quoteId: q?.id,
      orderId: o?.id,
      open,
      pending: o?.status === "pending_approval" || o?.status === "returned",
    };
  }

  function resolve(type: CaseType, id: string): CaseRef | undefined {
    if (type === "order") {
      const o = orders.get(id);
      if (!o) return undefined;
      const q = o.quoteId ? quotes.get(o.quoteId) : undefined;
      return build(q?.inquiryId ? inquiries.get(q.inquiryId) : undefined, q, o);
    }
    if (type === "quote") {
      const q = quotes.get(id);
      if (!q) return undefined;
      return build(q.inquiryId ? inquiries.get(q.inquiryId) : undefined, q, orderOf(q));
    }
    const inq = inquiries.get(id);
    if (!inq) return undefined;
    const q = inq.quoteId ? quotes.get(inq.quoteId) : undefined;
    return build(inq, q, orderOf(q));
  }

  /** 予定が紐づく案件 (最も進んだ段階で返す) */
  function ofEvent(e: Pick<ScheduleEvent, "orderId" | "quoteId" | "inquiryId">): CaseRef | undefined {
    if (e.orderId) return resolve("order", e.orderId);
    if (e.quoteId) return resolve("quote", e.quoteId);
    if (e.inquiryId) return resolve("inquiry", e.inquiryId);
    return undefined;
  }

  /** "order:o_123" 形式の値から案件を引く */
  function fromValue(value: string | undefined | null): CaseRef | undefined {
    if (!value) return undefined;
    const [type, id] = value.split(":");
    if ((type === "order" || type === "quote" || type === "inquiry") && id) return resolve(type, id);
    return undefined;
  }

  return { resolve, ofEvent, fromValue };
}

export function caseValue(ref: Pick<CaseRef, "type" | "id">): string {
  return `${ref.type}:${ref.id}`;
}

/** 案件のすべての予定 (問い合わせ段階の現地調査から受注後の納品・訪問まで) */
export function caseEvents(db: Database, ref: Pick<CaseRef, "inquiryId" | "quoteId" | "orderId">): ScheduleEvent[] {
  return db.schedule.filter(
    (e) => (ref.orderId && e.orderId === ref.orderId) || (ref.quoteId && e.quoteId === ref.quoteId) || (ref.inquiryId && e.inquiryId === ref.inquiryId),
  );
}

/** 予定を登録できる案件 (進行中の受注・見積・問い合わせ。完了直後の受注は納品・訪問のため 30 日間含める) */
export function selectableCases(db: Database, user: User): CaseRef[] {
  const resolver = createCaseResolver(db);
  const since = addDays(toDateKey(new Date()), -30);
  const out: CaseRef[] = [];
  for (const o of scopeByStore(user, db.orders)) {
    const active = ["pending_approval", "returned", "confirmed", "scheduled", "in_progress"].includes(o.status);
    const recent = ["completed", "invoiced", "paid"].includes(o.status) && (o.completedAt ?? "") >= since;
    if (active || recent) {
      const ref = resolver.resolve("order", o.id);
      if (ref) out.push(ref);
    }
  }
  for (const q of scopeByStore(user, db.quotes)) {
    if (q.orderId || !["draft", "pending_approval", "approved", "sent"].includes(q.status)) continue;
    const ref = resolver.resolve("quote", q.id);
    if (ref && ref.type === "quote") out.push(ref);
  }
  for (const i of scopeByStore(user, db.inquiries)) {
    if (i.quoteId || !["new", "in_progress"].includes(i.status)) continue;
    const ref = resolver.resolve("inquiry", i.id);
    if (ref) out.push(ref);
  }
  return out;
}

/**
 * 受注の施工予定 → 予定表 (施工の予定 1 件) へ反映する。
 * 施工開始日が未定になれば連動する予定を外す。時刻を渡さなければ既存の時刻 (新規は 9:00–15:00) を使う。
 */
export function syncOrderEvent(db: Database, o: Order, actorId: string, times?: { startTime?: string; endTime?: string }, opts: { noAdopt?: boolean } = {}): ScheduleEvent | undefined {
  // 品目ごとの引取・納品の日程のある受注 (畳・襖・障子・網戸): 引き取り・納品の日だけの予定 (src/lib/handover.ts)
  if (o.handovers?.length) {
    syncHandoverEvents(db, o, actorId, { noAdopt: opts.noAdopt });
    return db.schedule.find((e) => e.orderId === o.id && e.source === "order");
  }
  const idx = db.schedule.findIndex((e) => e.orderId === o.id && e.source === "order");
  let main = idx >= 0 ? db.schedule[idx] : undefined;
  const now0 = nowIso();
  if (!o.scheduledStart || o.status === "cancelled") {
    // 訪問から切り替えた予定 (現見) は消さずに訪問の予定に戻す (src/lib/visit-adopt.ts)
    if (main && isAdoptedVisit(main)) {
      restoreVisit(main, actorId, now0);
      main.kind = "survey";
    } else if (main) db.schedule.splice(idx, 1);
    return undefined;
  }
  // 訪問から切り替えた予定の施工の日が変わった: 訪問の記録は残し、施工の予定は新しく作る
  if (main && isAdoptedVisit(main) && main.date !== o.scheduledStart) {
    restoreVisit(main, actorId, now0);
    main.kind = "survey";
    main = undefined;
  }
  const quote = db.quotes.find((q) => q.id === o.quoteId);
  const customer = db.customers.find((c) => c.id === o.customerId);
  const now = nowIso();
  const fields = {
    date: o.scheduledStart,
    endDate: o.scheduledEnd && o.scheduledEnd > o.scheduledStart ? o.scheduledEnd : undefined,
    storeId: o.storeId,
    assigneeIds: [...o.workerIds],
    customerId: o.customerId,
    orderId: o.id,
    quoteId: o.quoteId,
    inquiryId: quote?.inquiryId,
    location: o.siteAddress || customer?.address || undefined,
  };
  if (main) {
    // 終わった受注 (施工完了・請求済・入金済) の予定は、予定表で直した担当者を残す (受注の施工担当で上書きしない。お客様のご要望 2026-12-03)
    Object.assign(main, fields, orderEditable(o) ? {} : { assigneeIds: main.assigneeIds });
    if (times) {
      main.startTime = times.startTime;
      main.endTime = times.startTime ? times.endTime : undefined;
    }
    main.updatedBy = actorId;
    main.updatedAt = now;
    return main;
  }
  // 施工の日に同じ案件の訪問 (見積・現調・現見) の予定があれば、新しい予定を足さずに「現見」に切り替える (1 日の施工だけ。お客様のご要望 2026-11-25)。
  // 「同じ日程に、追加の予定として登録する」(noAdopt) のときは切り替えずに足す
  const single = !fields.endDate && !opts.noAdopt;
  const visit = single ? sameDayVisit(db, { orderId: o.id, quoteId: o.quoteId, inquiryId: quote?.inquiryId, customerId: o.customerId }, o.scheduledStart) : undefined;
  if (visit) {
    // 担当者は訪問した人のまま (いなければ受注の施工担当)
    const beforeKind = visit.kind;
    const { assigneeIds, ...rest } = fields;
    Object.assign(visit, rest, { kind: ADOPTED_KIND, source: "order" as const, sourceRef: undefined, title: `${customer ? `${customer.name} 様 ` : ""}現見 (${o.title})` });
    if (!visit.assigneeIds.length) visit.assigneeIds = assigneeIds;
    if (times) {
      visit.startTime = times.startTime;
      visit.endTime = times.startTime ? times.endTime : undefined;
    }
    if (!visit.memo || visit.memo.startsWith(HANDOVER_MARK)) visit.memo = handoverMemo(o.siteInfo, o.workDetails);
    visit.updatedBy = actorId;
    visit.updatedAt = now;
    addAudit(db, adoptionAudit(visit, beforeKind, o, actorId));
    return visit;
  }
  const ev: ScheduleEvent = {
    id: newId("ev"),
    title: `${customer ? `${customer.name} 様 ` : ""}${o.title} 施工`,
    kind: "install",
    ...fields,
    startTime: times ? times.startTime : "09:00",
    endTime: times ? (times.startTime ? times.endTime : undefined) : "15:00",
    source: "order",
    memo: handoverMemo(o.siteInfo, o.workDetails),
    createdBy: actorId,
    createdAt: now,
    updatedBy: actorId,
    updatedAt: now,
  };
  db.schedule.push(ev);
  return ev;
}

/** 施工の予定 (予定表) のメモに、施工内容と現場情報を引継ぎとして書く (手で書いたメモは残す) */
export function syncHandoverMemo(db: Database, o: Order): void {
  const memo = handoverMemo(o.siteInfo, o.workDetails);
  for (const e of db.schedule) {
    if (e.orderId !== o.id || e.source !== "order") continue;
    if (!e.memo || e.memo.startsWith(HANDOVER_MARK)) e.memo = memo;
  }
}

/** 受注のキャンセル・契約却下: これからの予定 (今日以降) を外し、過去の予定は履歴として残す */
export function removeUpcomingOrderEvents(db: Database, orderId: string): number {
  const today = toDateKey(new Date());
  const before = db.schedule.length;
  // 訪問から切り替えた予定 (現見) は消さずに訪問の予定に戻す (src/lib/visit-adopt.ts)
  for (const e of db.schedule) {
    if (e.orderId === orderId && e.date >= today && isAdoptedVisit(e)) {
      restoreVisit(e, e.updatedBy ?? e.createdBy ?? "system", nowIso());
      e.kind = "survey";
    }
  }
  db.schedule = db.schedule.filter((e) => e.orderId !== orderId || e.date < today);
  return before - db.schedule.length;
}
