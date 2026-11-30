import type { Database } from "@/lib/db/types";
import { ORDER_STATUS } from "@/lib/constants";
import { addDays, type KoteiSourceItem, type KoteiState } from "./koutei";
import { closedDates, kouteiEvents, kouteiOrders, kouteiQuoteId, kouteiSourceItems, otherWorkEvents, type KoteiConfirmed, type KoteiSheet } from "./koutei-store";

/** 画面に渡す工程表 (版は中身を渡さず、戻すときにサーバーで読む) */
export interface KoteiSheetView {
  id: string;
  title: string;
  site: string;
  staffName: string;
  storeId: string;
  customerId: string;
  customerName: string;
  caseId?: string;
  costingId?: string;
  quoteId?: string;
  quoteNumber?: string;
  state: KoteiState;
  notes: string[];
  via?: "ai" | "rules";
  items: KoteiSourceItem[];
  /** 休業日 (着工日の 60 日前から) */
  closed: string[];
  closedFrom: string;
  closedTo: string;
  orders: { id: string; number: string; status: string; title: string }[];
  confirmed?: KoteiConfirmed & { orderNumber?: string; byName: string };
  /** この工程表から登録した予定の数 */
  events: number;
  /** 確定に選ぶ受注のほかの工事の予定 (重なりの注意) */
  others: { orderId: string; date: string; endDate?: string; title: string; work?: string }[];
  versions: { index: number; at: string; byName: string; note: string }[];
  updatedAt: string;
  updatedByName: string;
}

export function kouteiView(db: Database, s: KoteiSheet, today: string): KoteiSheetView {
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const from = addDays(s.state.start < today ? s.state.start : today, -60);
  const days = 500;
  const orders = kouteiOrders(db, s);
  const qid = kouteiQuoteId(db, s);
  const q = qid ? db.quotes.find((x) => x.id === qid) : undefined;
  return {
    id: s.id,
    title: s.title,
    site: s.site,
    staffName: s.staffName,
    storeId: s.storeId,
    customerId: s.customerId,
    customerName: db.customers.find((c) => c.id === s.customerId)?.name ?? "(お客様)",
    caseId: s.caseId,
    costingId: s.costingId,
    quoteId: q?.id,
    quoteNumber: q ? `${q.number}${q.version > 1 ? ` 第${q.version}版` : ""}` : undefined,
    state: s.state,
    notes: s.notes ?? [],
    via: s.via,
    items: kouteiSourceItems(db, { costingId: s.costingId, quoteId: qid }),
    closed: closedDates(db, from, days),
    closedFrom: from,
    closedTo: addDays(from, days - 1),
    orders: orders.map((o) => ({ id: o.id, number: o.number, status: ORDER_STATUS[o.status]?.label ?? o.status, title: o.title })),
    confirmed: s.confirmed ? { ...s.confirmed, orderNumber: db.orders.find((o) => o.id === s.confirmed!.orderId)?.number, byName: users.get(s.confirmed.by) ?? "" } : undefined,
    events: kouteiEvents(db, s.id).length,
    others: orders.flatMap((o) => otherWorkEvents(db, o.id, s.id).map((e) => ({ orderId: o.id, date: e.date, endDate: e.endDate, title: e.title, work: e.work }))).slice(0, 20),
    versions: s.versions.map((v, index) => ({ index, at: v.at, byName: users.get(v.by) ?? "", note: v.note })),
    updatedAt: s.updatedAt,
    updatedByName: users.get(s.updatedBy) ?? "",
  };
}
