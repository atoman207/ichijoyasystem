import type { BookAs, Database, PurchaseInvoice, StoreId, User } from "@/lib/db/types";
import { addAudit, nextNumber } from "@/lib/db/store";
import { carryPurchaseId, type CarryCheck } from "@/lib/payables/carryover";

/** 繰越のうち、まだ払っていない残りを「前月までの繰越」の仕入請求書にする (以前の買掛残高と同じ扱い = 仕入の計上には数えない) */
export function addCarryPurchase(db: Database, user: Pick<User, "id">, check: CarryCheck, from: { storeId: StoreId; account?: string; bookAs?: BookAs; invoiceNo?: string; refText: string; documentId?: string }, now: string): PurchaseInvoice {
  const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
  const cf: PurchaseInvoice = {
    id: carryPurchaseId(check.supplierId, check.closeDate),
    number: nextNumber(db, "AP", db.purchases, check.closeDate),
    supplierId: check.supplierId,
    storeId: from.storeId,
    invoiceDate: check.closeDate,
    dueDate: check.dueDate,
    scheduledPayDate: check.dueDate,
    amount: check.unregistered,
    taxAmount: 0,
    account: from.account,
    supplierInvoiceNo: from.invoiceNo ? `${from.invoiceNo}-繰越`.slice(0, 40) : `繰越-${check.closeDate.slice(0, 7).replace("-", "")}`,
    description: `前月までの繰越 (未払い分) / ${from.refText} の繰越 ${yen(check.own)}${check.siblings.length ? ` + 同じ締めのほかの ${check.siblings.length} 通の繰越 ${yen(check.carryover - check.own)}` : ""} − システムの未払い ${yen(check.openTotal)} − 締め日のあとの支払 ${yen(check.paidAfterTotal)}`.slice(0, 300),
    bookAs: from.bookAs,
    status: "received",
    source: "manual",
    documentId: from.documentId,
    registeredBy: user.id,
    createdAt: now,
    updatedAt: now,
  };
  db.purchases.push(cf);
  const name = db.suppliers.find((s) => s.id === check.supplierId)?.name ?? "";
  addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: cf.id, entityLabel: cf.number, summary: `前月までの繰越 (未払い分) を登録 (${name} ${yen(cf.amount)} / 支払日 ${cf.dueDate} / ${from.refText} の繰越から。仕入の計上には数えない)`, storeId: cf.storeId });
  return cf;
}

