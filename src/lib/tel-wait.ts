import type { CommLog, Customer, Database, Order, Quote } from "@/lib/db/types";
import type { CaseMap } from "@/lib/case-group";
import { isDoneOrder, progressIndex } from "@/lib/inquiry-progress";

/**
 * TEL待ち (お客様のご要望 2026-11-26「■6」: 見積を提出してお客様からの連絡を待っている状態。これまではスプレッドシートで管理)
 * ------------------------------------------------------------
 * TEL待ちの見積 = 受注・失注 (却下・期限切れ) になっていない見積のうち、お客様に提出した (状態 = 提出済み) か手書きの見積書をお渡しした (handedOver) もの。
 * 同じ案件に、その見積より後に受注がある見積は「受注にならなかった別の案 (履歴)」として除く (case-group.ts の summarizeCase と同じ)。
 *
 * 自動の消し込み (お客様のご要望 2026-12-02 夜「■2」: 受注済みで日程が確定しているもの・施工が完了しているものは TEL待ち一覧から外す):
 * 見積を撮り直して別の見積で受注にすると、前の見積は案件がつながらずに TEL待ちに残っていた。同じお客様に、その見積より後 (90 日以内) に登録した受注があり、
 * 日程が決まっている (予定表に載っている) か施工完了していれば外す (src/lib/inquiry-progress.ts の supersededBy。法人のお客様は現場住所が同じときだけ)。
 * 外した見積は telWaitView の cleared (画面の下の「自動で外した見積」) に、どの受注で外したかと一緒に出す (記録は書き換えない。受注を取り消すと TEL待ちに戻る)
 * import は型と純粋関数だけ (画面・テストで共通)
 */

export const TEL_AGE_FILTERS = [
  { days: 7, label: "7 日以上" },
  { days: 14, label: "14 日以上" },
  { days: 30, label: "30 日以上" },
] as const;

export interface TelWaitRow {
  quote: Quote;
  customer?: Customer;
  caseId: string;
  caseNumber: string;
  /** お渡し・提出した日 */
  since: string;
  /** 今日まで何日 */
  days: number;
  /** 同じ案件の、ほかの TEL待ちの見積の数 */
  siblings: number;
  lastLog?: Pick<CommLog, "at" | "body">;
  /** 次の連絡 (問い合わせの次のアクションの期日・日程未定の次回の連絡予定日) */
  next?: { date: string; text?: string };
}

const dayDiff = (from: string, to: string) => Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000));

/** TEL待ちの見積か (受注になった見積・失注・提出していない見積は false) */
export function isTelWaitQuote(q: Quote, orderedQuoteIds: ReadonlySet<string>): boolean {
  if (q.orderId || orderedQuoteIds.has(q.id)) return false;
  if (q.status === "rejected" || q.status === "expired" || q.status === "accepted" || q.status === "pending_approval") return false;
  return q.status === "sent" || Boolean(q.handedOver);
}

/** 自動で TEL待ち一覧から外した見積 (同じお客様の受注で、日程が決まっている・施工完了) */
export interface TelCleared {
  quote: Quote;
  customer?: Customer;
  order: Order;
  /** 外した理由 (画面の文) */
  reason: string;
}

type TelDb = Pick<Database, "quotes" | "orders" | "inquiries" | "customers" | "commLogs">;

export function telWaitRows(db: TelDb, map: CaseMap, today: string): TelWaitRow[] {
  return telWaitView(db, map, today).rows;
}

/** TEL待ちの見積 (rows) と、自動で外した見積 (cleared) */
export function telWaitView(db: TelDb, map: CaseMap, today: string): { rows: TelWaitRow[]; cleared: TelCleared[] } {
  const ordered = new Set(db.orders.map((o) => o.quoteId).filter((x): x is string => Boolean(x)));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const candidates = db.quotes.filter((q) => !q.deleted && isTelWaitQuote(q, ordered));
  const progress = candidates.length ? progressIndex(db) : undefined;
  const byCase = new Map<string, Quote[]>();
  const rows: TelWaitRow[] = [];
  const cleared: TelCleared[] = [];
  for (const q of candidates) {
    const caseId = map.caseOf(q.id) ?? q.id;
    const m = map.members(caseId);
    // 受注より前の見積は、受注にならなかった別の案 (履歴)
    if (m?.orders.some((o) => o.status !== "cancelled" && o.createdAt >= q.createdAt)) continue;
    // 同じお客様に、この見積より後に登録した受注があり、日程が決まっている・施工完了 → 受注済みとして外す
    const by = progress?.supersededBy(q);
    if (by) {
      cleared.push({ quote: q, customer: customers.get(q.customerId), order: by, reason: isDoneOrder(by) ? "施工完了" : "受注済み・日程確定" });
      continue;
    }
    byCase.set(caseId, [...(byCase.get(caseId) ?? []), q]);
    const ids = new Set([...(m?.inquiries ?? []).map((i) => i.id), ...(m?.quotes ?? []).map((x) => x.id), ...(m?.orders ?? []).map((o) => o.id)]);
    const lastLog = db.commLogs.filter((c) => c.relatedId && ids.has(c.relatedId)).sort((a, b) => b.at.localeCompare(a.at))[0];
    const inq = [...(m?.inquiries ?? [])].reverse().find((i) => i.scheduleHold?.nextContact || i.nextActionDue);
    const next = inq?.scheduleHold?.nextContact ? { date: inq.scheduleHold.nextContact, text: "連絡予定" } : inq?.nextActionDue ? { date: inq.nextActionDue, text: inq.nextAction } : undefined;
    const first = m ? (m.kind === "order" ? m.orders.find((o) => o.id === caseId) : m.kind === "quote" ? m.quotes.find((x) => x.id === caseId) : m.inquiries.find((i) => i.id === caseId)) : undefined;
    const since = (q.issuedAt ?? q.updatedAt ?? q.createdAt).slice(0, 10);
    rows.push({ quote: q, customer: customers.get(q.customerId), caseId, caseNumber: first?.number ?? q.number, since, days: dayDiff(since, today), siblings: 0, lastLog: lastLog ? { at: lastLog.at, body: lastLog.body } : undefined, next });
  }
  for (const r of rows) r.siblings = (byCase.get(r.caseId)?.length ?? 1) - 1;
  rows.sort((a, b) => a.since.localeCompare(b.since) || a.quote.number.localeCompare(b.quote.number));
  cleared.sort((a, b) => b.order.createdAt.localeCompare(a.order.createdAt));
  return { rows, cleared };
}
