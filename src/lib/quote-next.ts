import type { Database, Quote, User } from "@/lib/db/types";

/**
 * 見積を登録したあとの「受注登録する / 見積のみ」の選択 (お客様のご要望 2026-12-02「■1 受注登録漏れの防止」)
 * ------------------------------------------------------------
 * 見積を登録すると、登録した人がどちらかを選ぶまで見積の画面の上に選択の画面を出し続ける (src/components/quotes/QuoteNextGate.tsx)。
 * まだ選んでいない見積だけを settings の 1 行 (id = quote_next_pending。見積 ID → 登録した人・日時) に持つ (表・列は増やさない)。
 * 選んだ (見積のみ・受注登録)・失注・削除・14 日たった見積は行から外す。選んだ内容は変更履歴に残る。
 * import は型だけ (画面・操作・テストで共通)
 */
export const QUOTE_NEXT_ID = "quote_next_pending";
/** これより古い「まだ選んでいない」は出さない (日) */
export const QUOTE_NEXT_DAYS = 14;

export interface QuoteNextPending {
  by: string;
  at: string;
}

type Db = Pick<Database, "settings" | "quotes">;

/** 受注にできる状態の見積 (src/lib/quote-order-plan.ts の quoteOrderPlan と同じ) */
const orderable = (q: Pick<Quote, "orderId" | "status" | "deleted">) => !q.orderId && !q.deleted && ["draft", "pending_approval", "approved", "sent"].includes(q.status);

export function readQuoteNext(db: Pick<Database, "settings">): Record<string, QuoteNextPending> {
  const raw = (db.settings ?? []).find((s) => s.id === QUOTE_NEXT_ID)?.value;
  const out: Record<string, QuoteNextPending> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const x = v as Partial<QuoteNextPending> | null;
    if (x && typeof x.by === "string" && typeof x.at === "string") out[id] = { by: x.by, at: x.at };
  }
  return out;
}

function write(db: Db, map: Record<string, QuoteNextPending>, userId: string, now: string) {
  // 受注にした・失注・削除した見積と、古い行は外す
  const floor = new Date(Date.parse(now) - QUOTE_NEXT_DAYS * 86400000).toISOString();
  const kept: Record<string, QuoteNextPending> = {};
  for (const [id, v] of Object.entries(map)) {
    const q = db.quotes.find((x) => x.id === id);
    if (q && orderable(q) && v.at >= floor) kept[id] = v;
  }
  const row = db.settings.find((s) => s.id === QUOTE_NEXT_ID);
  if (row) Object.assign(row, { value: kept, updatedBy: userId, updatedAt: now });
  else if (Object.keys(kept).length) db.settings.push({ id: QUOTE_NEXT_ID, value: kept, updatedBy: userId, updatedAt: now });
}

/** 見積を登録した (mutate の中で、見積を db.quotes に入れたあとに呼ぶ) */
export function markQuoteNext(db: Db, quoteId: string, userId: string, now: string) {
  write(db, { ...readQuoteNext(db), [quoteId]: { by: userId, at: now } }, userId, now);
}

/** どちらかを選んだ (見積のみ・受注登録)。選んでいた = true */
export function clearQuoteNext(db: Db, quoteId: string, userId: string, now: string): boolean {
  const map = readQuoteNext(db);
  if (!map[quoteId]) return false;
  delete map[quoteId];
  write(db, map, userId, now);
  return true;
}

/** この人が登録して、まだ「受注登録する / 見積のみ」を選んでいない見積か */
export function quoteNextPending(db: Pick<Database, "settings">, user: Pick<User, "id">, q: Pick<Quote, "id" | "orderId" | "status" | "deleted">, now = new Date()): boolean {
  const p = readQuoteNext(db)[q.id];
  if (!p || p.by !== user.id || !orderable(q)) return false;
  return Date.parse(p.at) >= now.getTime() - QUOTE_NEXT_DAYS * 86400000;
}
