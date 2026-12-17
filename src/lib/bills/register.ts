import type { CapturedDocument, Database, PurchaseInvoice } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { linkEvidence } from "@/lib/evidence/evidence";
import { billFields, billMeta, normRegistration, rememberSender } from "./inbox";
import { billService } from "./mail-kind";
import { sameCompanyName } from "@/lib/supplier-formal";
import { expandLegalAbbr } from "@/lib/supplier-name";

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
  learnFormalName(db, doc, p, userId, now);
}

/**
 * 仕入先の正式名称が空なら、請求書の発行元の名前を入れる (お客様のご要望 2026-12-17 夜「■2」: 発注書の宛名は請求書に書かれた正式名称)。
 * 発行元が呼び名と同じ会社らしいときだけ (src/lib/supplier-formal.ts の sameCompanyName)。登録済みの正式名称は変えない。変更履歴に残す
 */
function learnFormalName(db: Database, doc: CapturedDocument, p: Pick<PurchaseInvoice, "number" | "supplierId">, userId: string, now: string): void {
  const sup = p.supplierId ? db.suppliers.find((s) => s.id === p.supplierId) : undefined;
  const issuer = (doc.extracted as Record<string, unknown> | undefined)?.supplier;
  if (!sup || (sup.formalName ?? "").trim() || typeof issuer !== "string") return;
  const formal = expandLegalAbbr(issuer).slice(0, 120);
  if (formal.length < 2 || !sameCompanyName(formal, sup.name)) return;
  sup.formalName = formal;
  sup.updatedAt = now;
  addAudit(db, { userId, action: "update", entity: "supplier", entityId: sup.id, entityLabel: sup.name, summary: `請求書 (${p.number}) の発行元から正式名称「${formal}」を登録`, storeId: "hq", changes: [{ field: "formalName", before: null, after: formal }] });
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
