import type { Database, Inquiry, Order, Quote, User } from "@/lib/db/types";
import { canDeleteInquiryDirect, canRequestInquiryDelete } from "@/lib/auth/permissions";
import { buildCaseMap } from "@/lib/case-group";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { closedReason } from "@/lib/mgmt/close";
import { applyInquiryDelete } from "@/lib/inquiry-delete";

/**
 * 案件の削除と、削除・お客様の付け替えの承認の決まり (お客様のご要望 2026-11-28「■1」)
 * ------------------------------------------------------------
 * 決まり (削除と付け替えで同じ。caseChangeRule):
 * - 見積・受注 (売上) が登録・確定されている案件: 管理者の承認 (管理者は自分で)
 * - それ以外の案件 (問い合わせだけ): 店長 (本部・管理者) は承認なし、一般社員は所属店舗の店長の承認
 * 削除は記録を消さない: 問い合わせは削除済み (src/lib/inquiry-delete.ts)、見積・受注は deleted を付け (受注は取消)、
 * 一覧・案件の画面・売上・集計に出さない。案件の予定は予定表から消す。請求書を発行した案件・月次確定した月の売上は削除しない
 */

export type CaseChangeRule = { mode: "direct" } | { mode: "approval"; role: "store_manager" | "admin" } | { mode: "denied"; reason: string };

/** 削除・付け替えの決まり。salesRecords = 見積・受注が案件にある */
export function caseChangeRule(user: User, storeId: string, salesRecords: boolean): CaseChangeRule {
  if (user.role === "admin") return { mode: "direct" };
  if (salesRecords) return { mode: "approval", role: "admin" };
  if (canDeleteInquiryDirect(user, storeId)) return { mode: "direct" };
  if (canRequestInquiryDelete(user, storeId)) return { mode: "approval", role: "store_manager" };
  return { mode: "denied", reason: "この案件を変更する権限がありません (その店舗の社員・店長・本部・管理者が行えます)。" };
}

export interface CaseDeletePlan {
  caseId: string;
  number: string;
  storeId: string;
  customerId?: string;
  inquiries: Inquiry[];
  quotes: Quote[];
  orders: Order[];
  /** 案件の予定の数 (削除する) */
  events: number;
  /** 削除できない理由 */
  blocker?: string;
}

/** 案件のすべての記録 (どの記録の ID からでも。削除済みは除く) と、削除できるか */
export function caseDeletePlan(db: Database, recordId: string): CaseDeletePlan | undefined {
  const map = buildCaseMap(db);
  const caseId = map.caseOf(recordId);
  const m = caseId ? map.members(caseId) : undefined;
  if (!caseId || !m) return undefined;
  const inquiries = m.inquiries.filter((i) => !i.deleted);
  const quotes = m.quotes.filter((q) => !q.deleted);
  const orders = m.orders.filter((o) => !o.deleted);
  const root = [...orders, ...quotes, ...inquiries].find((x) => x.id === caseId) ?? orders[0] ?? quotes[0] ?? inquiries[0];
  if (!root) return undefined;
  const ids = new Set([...inquiries, ...quotes, ...orders].map((x) => x.id));
  const events = db.schedule.filter((e) => (e.orderId && ids.has(e.orderId)) || (e.quoteId && ids.has(e.quoteId)) || (e.inquiryId && ids.has(e.inquiryId))).length;
  let blocker: string | undefined;
  const issued = orders.find((o) => o.status !== "cancelled" && liveInvoicesOfOrder(db.invoices, o).length);
  if (issued) blocker = `請求書を発行済みの受注 (${issued.number}) があるため削除できません。入金前であれば本部・管理者が請求書を無効にしてから削除してください。`;
  const closed = orders.map((o) => (o.salesDate && o.status !== "cancelled" ? closedReason(db, o.salesDate, "案件の削除") : undefined)).find(Boolean) ?? undefined;
  if (!blocker && closed) blocker = closed;
  const pending = db.approvals.find((a) => a.status === "pending" && ids.has(a.targetId) && a.type !== "case_delete");
  if (!blocker && pending) blocker = "この案件に承認待ちの申請があります。申請を取り下げるか、承認・却下のあとに削除してください。";
  return { caseId, number: root.number, storeId: root.storeId, customerId: root.customerId, inquiries, quotes, orders, events, blocker };
}

export const pendingCaseDelete = (db: Pick<Database, "approvals">, caseId: string) => db.approvals.find((a) => a.type === "case_delete" && a.targetId === caseId && a.status === "pending");

/** 削除する (mutate の中で呼ぶ)。消した予定の数を返す。変更履歴は記録ごとにここで残す */
export function applyCaseDelete(db: Database, plan: CaseDeletePlan, opts: { by: string; at: string; reason?: string; approvedBy?: string; approvalId?: string; actor: string }, audit: (e: { entity: "inquiry" | "quote" | "order"; id: string; label: string; storeId: string; summary: string; before: string }) => void): number {
  const ids = new Set([...plan.inquiries, ...plan.quotes, ...plan.orders].map((x) => x.id));
  const before = db.schedule.length;
  db.schedule = db.schedule.filter((e) => !((e.orderId && ids.has(e.orderId)) || (e.quoteId && ids.has(e.quoteId)) || (e.inquiryId && ids.has(e.inquiryId))));
  const removed = before - db.schedule.length;
  const mark = (prevStatus: string) => ({ at: opts.at, by: opts.by, ...(opts.approvedBy ? { approvedBy: opts.approvedBy } : {}), ...(opts.approvalId ? { approvalId: opts.approvalId } : {}), ...(opts.reason?.trim() ? { reason: opts.reason.trim().slice(0, 200) } : {}), prevStatus, caseId: plan.caseId });
  for (const o of plan.orders) {
    const prev = o.status;
    o.deleted = mark(prev);
    o.status = "cancelled";
    o.updatedAt = opts.at;
    o.progressNotes.push({ id: `pn_del_${o.id}_${Date.now()}`, at: opts.at, userId: opts.actor, kind: "change", body: `案件 ${plan.number} を削除しました${opts.reason ? ` (理由: ${opts.reason})` : ""}` });
    audit({ entity: "order", id: o.id, label: o.number, storeId: o.storeId, summary: `案件 ${plan.number} の削除で受注を削除 (取消)`, before: prev });
  }
  for (const q of plan.quotes) {
    q.deleted = mark(q.status);
    q.updatedAt = opts.at;
    audit({ entity: "quote", id: q.id, label: q.number, storeId: q.storeId, summary: `案件 ${plan.number} の削除で見積を削除`, before: q.status });
  }
  for (const inq of plan.inquiries) {
    const prev = inq.status;
    applyInquiryDelete(db, inq, { by: opts.by, at: opts.at, reason: opts.reason, approvedBy: opts.approvedBy, approvalId: opts.approvalId });
    audit({ entity: "inquiry", id: inq.id, label: inq.number, storeId: inq.storeId, summary: `案件 ${plan.number} の削除で問い合わせを削除`, before: prev });
  }
  return removed;
}
