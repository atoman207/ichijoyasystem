import type { Approval, Database, PurchaseInvoice, User } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { settleOwnApproval } from "@/lib/approval-decide";

/**
 * 支払依頼 (支払承認の申請)。仕入の支払は金額にかかわらず管理者が承認する。管理者の依頼は承認を省略して、その場で承認済みにする (auto = true)。
 * 画面の登録 (src/lib/actions/purchases.ts) と請求書の受信箱の自動登録 (src/lib/bills/auto.ts) で共通 (mutate の中で呼ぶ)
 */
export function requestPurchaseApproval(db: Database, p: PurchaseInvoice, user: Pick<User, "id" | "role">, comment?: string): { approvalId: string; auto: boolean } {
  const approvalId = newId("ap");
  const supplier = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "";
  const approval: Approval = {
    id: approvalId,
    type: "purchase",
    targetId: p.id,
    title: `${p.number} ${supplier}`,
    amount: p.amount,
    storeId: p.storeId,
    requestedBy: user.id,
    requiredRole: "admin",
    status: "pending",
    requestComment: [`支払予定日 ${p.scheduledPayDate ?? p.dueDate}`, p.description, comment].filter(Boolean).join(" · "),
    createdAt: nowIso(),
  };
  db.approvals.push(approval);
  p.status = "pending_approval";
  addAudit(db, { userId: user.id, action: "submit", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払依頼を申請 (管理者承認 / ¥${p.amount.toLocaleString("ja-JP")} / 支払予定日 ${p.scheduledPayDate ?? p.dueDate})`, storeId: p.storeId });
  return { approvalId, auto: settleOwnApproval(db, approval, user, `/purchases/${p.id}`) };
}
