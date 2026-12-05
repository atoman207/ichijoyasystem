import "server-only";
import type { Approval, Database, PurchaseInvoice } from "@/lib/db/types";
import { addAudit, newId, nextNumber, nowIso } from "@/lib/db/store";
import { BOOK_AS_LABEL } from "@/lib/constants";
import { billMonth } from "@/lib/payables/arrival";
import { isImportedPurchase, planPurchaseImport, type PiExclude, type PiPlan, type PiRow } from "@/lib/payables/purchase-import";
import { liveTransferOf } from "@/lib/payables/transfer";

/**
 * 月の仕入の一括登録の書き込み (mutate の中で呼ぶ。計画は purchase-import.ts)。
 * 確定した仕入の一覧なので、支払承認済み (支払待ち) で登録する。誰が登録したかは請求書 (登録・承認した人)・承認の記録・変更履歴に残す
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

export function applyPurchaseImport(db: Database, input: { rows: PiRow[]; month?: string; exclude?: PiExclude[] }, userId: string, today: string, source: string): { error?: string; plan: PiPlan; created: PurchaseInvoice[] } {
  const plan = planPurchaseImport(db, input, today);
  if (plan.blocked) return { error: plan.blocked, plan, created: [] };
  const now = nowIso();
  const created: PurchaseInvoice[] = [];
  for (const inv of plan.invoices) {
    if (inv.state !== "new" || db.purchases.some((p) => p.id === inv.id)) continue;
    const main = [...inv.splits].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    const p: PurchaseInvoice = {
      id: inv.id,
      number: nextNumber(db, "AP", db.purchases, inv.invoiceDate),
      supplierId: inv.supplierId,
      storeId: main.storeId,
      invoiceDate: inv.invoiceDate,
      dueDate: inv.dueDate,
      scheduledPayDate: inv.dueDate,
      amount: inv.amount,
      taxAmount: inv.taxAmount,
      account: main.account,
      description: inv.description,
      ...(inv.invoiceNo ? { supplierInvoiceNo: inv.invoiceNo.slice(0, 60) } : {}),
      ...(inv.bookExplicit ? { bookAs: inv.bookExplicit } : {}),
      ...(inv.splits.length > 1 ? { splits: inv.splits } : {}),
      status: "approved",
      approvedBy: userId,
      source: "manual",
      registeredBy: userId,
      createdAt: now,
      updatedAt: now,
    };
    db.purchases.push(p);
    created.push(p);
    const a: Approval = { id: newId("ap"), type: "purchase", targetId: p.id, title: `${p.number} ${inv.supplierName}`, amount: p.amount, storeId: p.storeId, requestedBy: userId, requiredRole: "admin", status: "approved", requestComment: `${p.description} · 支払予定日 ${p.scheduledPayDate}`, decidedBy: userId, decidedAt: now, decisionComment: "確定した月の仕入の一覧から一括登録したため、支払承認済みで登録", createdAt: now };
    db.approvals.push(a);
    addAudit(db, { userId, action: "create", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `月の仕入の一括登録 (支払承認済み): ${inv.supplierName} ${yen(p.amount)} / 請求日 ${p.invoiceDate} / 支払予定日 ${p.scheduledPayDate} / ${BOOK_AS_LABEL[inv.book]}${inv.splits.length > 1 ? ` / 内訳 ${inv.splits.length} 行` : ""} / ${source}`, storeId: p.storeId });
  }
  if (plan.excluded.length) addAudit(db, { userId, action: "update", entity: "accounting", entityId: `purchase_import:${plan.month ?? today.slice(0, 7)}`, entityLabel: "月の仕入の一括登録", summary: `一括登録で外した行 ${plan.excluded.length} 件: ${plan.excluded.map((x) => `${x.supplier} ${yen(x.amount)} (${x.reason})`).join(" / ")}`.slice(0, 1000), storeId: "hq" });
  return { plan, created };
}

/** 一括登録した請求書を取り消す (その請求の月の、まだ支払っていない・総合振込に入れていないもの)。承認の記録も消す */
export function undoPurchaseImport(db: Database, userId: string, month: string, reason: string): { removed: number; amount: number; kept: number } {
  const live = liveTransferOf(db.settings);
  const mine = db.purchases.filter((p) => isImportedPurchase(p) && billMonth(p) === month);
  const target = mine.filter((p) => p.status !== "paid" && !live.has(p.id));
  const ids = new Set(target.map((p) => p.id));
  for (const p of target) addAudit(db, { userId, action: "delete", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `月の仕入の一括登録を取り消し (${db.suppliers.find((s) => s.id === p.supplierId)?.name ?? ""} ${yen(p.amount)} / 理由: ${reason})`, storeId: p.storeId });
  db.purchases = db.purchases.filter((p) => !ids.has(p.id));
  db.approvals = db.approvals.filter((a) => !(a.type === "purchase" && ids.has(a.targetId)));
  return { removed: target.length, amount: target.reduce((a, p) => a + p.amount, 0), kept: mine.length - target.length };
}
