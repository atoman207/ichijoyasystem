import "server-only";
import type { Approval, Database, Order, User } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { approverRole } from "@/lib/auth/permissions";
import { settleOwnApproval } from "@/lib/approval-decide";
import { isDateKey } from "@/lib/calendar";
import { closedReason } from "@/lib/mgmt/close";
import { fail } from "@/lib/actions/guards";

/**
 * 売上日 (売上計上日 = Order.salesDate) を売上確定のあとに直す (お客様のご要望 2026-12-02「売上確定後についても、必要に応じて売上日を修正できるように」)。
 * 画面は「売上・請求書の修正」(/orders/<ID>/sales)。mutate の中で呼ぶ
 * ------------------------------------------------------------
 * - 記録は受注の「契約内容の変更」(承認の type = order_change) と同じ: 変更前後を承認・変更履歴・経過メモ・変更のお知らせに残す。
 *   承認の決まりも同じ (確定した売上の日付 = approval-decide.ts の touchesConfirmedSales): 管理者はその場で反映、店長は管理者の承認、一般社員は店長の承認
 * - 施工完了日が売上日と同じ日のままの受注は、施工完了日も一緒に動かす (別の日にしてある受注は売上日だけ)
 * - 月次確定した月 (変える前の月・変えたあとの月) は断る。請求書の発行日は変えない
 * - 売上の集計 (経営ダッシュボード・管理会計・会計データ・売掛・KPI・AI) はどれも salesDate を読むので、反映と同時に新しい日付で数える
 */

export type SalesDateResult = { state: "same" } | { state: "applied" | "pending"; role: "store_manager" | "admin"; approvalId: string; before?: string; after: string };

/** 承認待ちの契約内容の変更 (売上日の変更を含む)。あるあいだは売上日を直せない */
export function pendingOrderChange(db: Pick<Database, "approvals">, orderId: string): Approval | undefined {
  return db.approvals.find((a) => a.targetId === orderId && a.type === "order_change" && a.status === "pending");
}

const ymd = (d?: string) => (d ? d.replaceAll("-", "/") : "未登録");

export function changeSalesDate(db: Database, user: User, o: Order, next: string, reason: string, back: string): SalesDateResult {
  if (!isDateKey(next)) fail(back, "売上日を正しく入れてください。");
  if (next === o.salesDate) return { state: "same" };
  if (pendingOrderChange(db, o.id)) fail(back, "承認待ちの契約内容の変更 (売上日の変更など) があります。承認・差戻しのあとに売上日を直してください。");
  for (const d of [o.salesDate, next]) {
    const closed = closedReason(db, d, "売上日の変更");
    if (closed) fail(back, closed);
  }
  const before = o.salesDate;
  const changes: { field: string; before: unknown; after: unknown }[] = [];
  if (!o.completedAt || o.completedAt === before) changes.push({ field: "completedAt", before: o.completedAt, after: next });
  changes.push({ field: "salesDate", before, after: next });
  const role = approverRole(db.users, o.storeId, false, user.id);
  const now = nowIso();
  const why = reason || "売上日の修正";
  const approval: Approval = { id: newId("ap"), type: "order_change", targetId: o.id, title: `${o.number} ${o.title} (売上日の変更)`, amount: o.total, storeId: o.storeId, requestedBy: user.id, requiredRole: role, status: "pending", requestComment: why, changes, createdAt: now };
  db.approvals.push(approval);
  o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `売上日の変更を申請 (${ymd(before)} → ${ymd(next)} / 理由: ${why})` });
  o.updatedAt = now;
  addAudit(db, { userId: user.id, action: "submit", entity: "order", entityId: o.id, entityLabel: o.number, summary: `売上日の変更を申請 (${ymd(before)} → ${ymd(next)} / 理由: ${why}。売上・請求書の修正の画面)`, storeId: o.storeId, changes });
  const applied = settleOwnApproval(db, approval, user, back);
  return { state: applied ? "applied" : "pending", role, approvalId: approval.id, before, after: next };
}

/** 結果の文 */
export function salesDateMessage(r: SalesDateResult): string {
  if (r.state === "same") return "";
  const diff = `${ymd(r.before)} → ${ymd(r.after)}`;
  if (r.state === "applied") return `売上日を直しました (${diff})。売上の集計・月次の集計もこの日付で数えます。`;
  return `売上日の変更 (${diff}) を${r.role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると売上の集計・月次の集計に反映します。`;
}
