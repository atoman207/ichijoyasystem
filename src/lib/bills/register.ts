import type { CapturedDocument, Database, PurchaseInvoice } from "@/lib/db/types";
import { linkEvidence } from "@/lib/evidence/evidence";
import { billMeta, rememberSender } from "./inbox";
import { billService } from "./mail-kind";

/**
 * 請求書の受信箱の請求書を仕入請求書に登録したとき (src/lib/actions/purchases.ts の createPurchase。mutate の中で呼ぶ):
 * 証憑を仕入請求書にもひも付け、差出人 → 仕入先を覚える (請求書のサービスの差出人は会社ごとではないので覚えない)
 */
export function onBillRegistered(db: Database, doc: CapturedDocument, p: Pick<PurchaseInvoice, "id" | "number" | "supplierId">, userId: string, now: string): void {
  const m = billMeta(doc);
  if (!m) return;
  if (m.evidenceId) linkEvidence(db, m.evidenceId, { type: "purchase", id: p.id, label: p.number }, userId, now);
  if (p.supplierId && !billService({ fromAddress: m.fromAddress, fromName: m.from })) rememberSender(db, m.senderKey, p.supplierId, userId, now);
  if (p.supplierId && p.supplierId !== m.supplierId) doc.extracted = { ...(doc.extracted ?? {}), _inbox: { ...m, supplierId: p.supplierId, supplierBy: "manual" } };
}
