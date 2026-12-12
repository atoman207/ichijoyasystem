import type { CommLog, Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { buildCaseMap } from "@/lib/case-group";

/**
 * 案件の「やりとり」に自由に書いて残す記録 (お客様のご要望 2026-12-13「■2」: 例「12月12日 見積書 FAX 送信済み」)
 * ------------------------------------------------------------
 * 記録はやりとり履歴 (comm_logs) の 1 行。案件の記録 (受注 → 見積 → 問い合わせ) に付けるので、案件の画面・お客様の画面・
 * AI アシスタントのやりとりの検索にそのまま出る。日付は過去の日も選べる (電話のあとでまとめて書くため)
 */

/** やりとりを付ける案件の記録: 進行中の受注 → 受注になっていない最新の見積 → 最新の受注 → 最新の問い合わせ (案件の画面の「新しい記録を付ける先」と同じ) */
export function caseCommAnchor(db: Database, recordId: string): { caseId: string; type: "order" | "quote" | "inquiry"; rec: Order | Quote | Inquiry } | null {
  const map = buildCaseMap(db);
  const caseId = map.caseOf(recordId);
  if (!caseId) return null;
  const m = map.members(caseId);
  if (!m) return null;
  const orders = m.orders.filter((o) => o.status !== "cancelled" && !o.deleted);
  const open = [...orders].reverse().find((o) => ["pending_approval", "returned", "confirmed", "scheduled", "in_progress"].includes(o.status));
  if (open) return { caseId, type: "order", rec: open };
  const ordered = new Set(orders.map((o) => o.quoteId).filter(Boolean));
  const quote = [...m.quotes].reverse().find((q) => !q.deleted && !q.orderId && !ordered.has(q.id) && q.status !== "rejected" && q.status !== "expired");
  if (quote) return { caseId, type: "quote", rec: quote };
  if (orders.length) return { caseId, type: "order", rec: orders.at(-1)! };
  const inq = [...m.inquiries].reverse().find((i) => !i.deleted);
  if (inq) return { caseId, type: "inquiry", rec: inq };
  const q = [...m.quotes].reverse().find((x) => !x.deleted);
  return q ? { caseId, type: "quote", rec: q } : null;
}

/** 選べる手段 (やりとりの記録) */
export const CASE_COMM_CHANNELS = ["phone", "fax", "email", "line", "visit", "mail", "mobile"] as const;
export type CaseCommChannel = (typeof CASE_COMM_CHANNELS)[number];

/** 日付・時刻 (日本時間) → 記録の日時。時刻がなく今日なら今の時刻、過去の日なら 9:00 */
export function commAtOf(date: string, time: string, now = new Date()): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const t = time.trim();
  if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return null;
  const todayJst = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  if (date > todayJst || date < "2000-01-01") return null;
  if (!t && date === todayJst) return now.toISOString();
  const at = new Date(`${date}T${t || "09:00"}:00+09:00`);
  if (Number.isNaN(at.getTime())) return null;
  return (at.getTime() > now.getTime() ? now : at).toISOString();
}

/** 消してよい記録か (メール・LINE の送信の記録 = 送信履歴につながる記録と、システムが残した記録は消さない) */
export const isHandWrittenComm = (c: Pick<CommLog, "deliveryId" | "userId">) => !c.deliveryId && Boolean(c.userId) && c.userId !== "system";
