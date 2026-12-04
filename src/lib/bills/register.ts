import type { CapturedDocument, Database, PurchaseInvoice } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { linkEvidence } from "@/lib/evidence/evidence";
import { billFields, billMeta, normRegistration, rememberSender } from "./inbox";
import { billService } from "./mail-kind";

/**
 * 請求書の受信箱の請求書を仕入請求書に登録したとき (src/lib/actions/purchases.ts の createPurchase。mutate の中で呼ぶ):
 * 証憑を仕入請求書にもひも付け、差出人 → 仕入先を覚える (請求書のサービスの差出人は会社ごとではないので覚えない)。
 * 仕入先に登録番号 (適格請求書発行事業者) がなければ、請求書から読み取った番号を入れる (ほかの仕入先の番号は入れない。変更履歴に残す)。
 * 次から登録番号で仕入先を決められ、非インボイスの確認にも使う。メールアドレスは入れない (発注書の送り先と請求書の差出人は違うことがあるため)
 */
export function onBillRegistered(db: Database, doc: CapturedDocument, p: Pick<PurchaseInvoice, "id" | "number" | "supplierId">, userId: string, now: string): void {
  const m = billMeta(doc);
  if (!m) return;
  if (m.evidenceId) linkEvidence(db, m.evidenceId, { type: "purchase", id: p.id, label: p.number }, userId, now);
  if (p.supplierId && !billService({ fromAddress: m.fromAddress, fromName: m.from })) rememberSender(db, m.senderKey, p.supplierId, userId, now);
  if (p.supplierId && p.supplierId !== m.supplierId) doc.extracted = { ...(doc.extracted ?? {}), _inbox: { ...m, supplierId: p.supplierId, supplierBy: "manual" } };
  learnRegistration(db, doc, p, userId, now);
}

function learnRegistration(db: Database, doc: CapturedDocument, p: Pick<PurchaseInvoice, "number" | "supplierId">, userId: string, now: string): void {
  const sup = p.supplierId ? db.suppliers.find((s) => s.id === p.supplierId) : undefined;
  const reg = billFields(doc).registration;
  if (!sup || !reg || normRegistration(sup.registrationNumber)) return;
  if (db.suppliers.some((s) => s.id !== sup.id && normRegistration(s.registrationNumber) === reg)) return;
  sup.registrationNumber = reg;
  sup.updatedAt = now;
  addAudit(db, { userId, action: "update", entity: "supplier", entityId: sup.id, entityLabel: sup.name, summary: `請求書 (${p.number}) から登録番号 ${reg} を登録`, storeId: "hq", changes: [{ field: "registrationNumber", before: null, after: reg }] });
}
