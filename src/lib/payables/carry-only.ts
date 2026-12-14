import { addAudit } from "@/lib/db/store";
import type { CapturedDocument, Database, PurchaseInvoice, StoreId } from "@/lib/db/types";
import { billFields, billMeta } from "@/lib/bills/inbox";
import { storeOfAddressee } from "@/lib/bills/learn";
import { liveTransferOf } from "@/lib/payables/transfer";
import { carrySettledText, carryoverCheck, isCarryPurchase, supplierOfBillDoc, type CarryCheck } from "@/lib/payables/carryover";

/**
 * 当月の御買上がなく、前回の繰越だけの請求書 (お客様のご連絡 2026-12-14「■1」: FAX で届いた玉名店の請求書 = 全額が繰越で、12/1 の総合振込で支払済み)
 * ------------------------------------------------------------
 * 仕入請求書にすると、もう一度支払予定に入って二重払いになる。繰越の照合 (carryover.ts。同じ仕入先・同じ締めのほかの店舗の請求書と合計して、
 * 支払・システムの未払いと突き合わせる) で残りがなければ、仕入請求書を作らずに請求書だけを処理済みにする。
 *  - settleCarryOnlyDoc: まだ登録していない請求書を処理済みにする (元のファイルは残る)
 *  - planWithdraw / withdrawCarryPurchase: 繰越を含む額のまま登録した仕入請求書を取り下げる (支払却下。記録は残す・支払予定と総合振込から外れる)
 */

/** 請求書を処理済み (破棄) にする。理由に、どの支払で済んでいるかを残す */
export function settleCarryOnlyDoc(db: Database, userId: string, d: CapturedDocument, check: CarryCheck, now: string): string {
  const reason = `繰越だけの請求書です。${carrySettledText(check)}。仕入請求書には登録しません`.slice(0, 600);
  const m = billMeta(d);
  const before = d.status;
  if (m) d.extracted = { ...(d.extracted ?? {}), _inbox: { ...m, supplierId: m.supplierId ?? check.supplierId, discarded: { at: now, by: userId, reason, prevStatus: d.status } } };
  else d.extracted = { ...(d.extracted ?? {}), _carryOnly: { at: now, by: userId, reason } };
  d.status = "discarded";
  d.linkedType = undefined;
  d.linkedId = undefined;
  addAudit(db, { userId, action: "update", entity: "document", entityId: d.id, entityLabel: d.fileName.slice(0, 80), summary: `請求書を処理済みにしました: ${reason}`, storeId: d.storeId, changes: [{ field: "status", before, after: "discarded" }] });
  return reason;
}

export interface WithdrawPlan {
  purchase?: PurchaseInvoice;
  doc?: CapturedDocument;
  check?: CarryCheck;
  /** 請求書の宛名の店舗 (登録の店舗と違えば、取り下げの記録に残す) */
  addresseeStore?: StoreId;
  problem?: string;
}

/** 繰越だけの請求書を登録した仕入請求書を取り下げてよいか (残りがある・総合振込に入っている・承認待ちは断る) */
export function planWithdraw(db: Database, ref: string, today: string): WithdrawPlan {
  const p = db.purchases.find((x) => x.id === ref || x.number === ref);
  if (!p) return { problem: "仕入請求書が見つかりません" };
  const doc = p.documentId ? db.documents.find((x) => x.id === p.documentId) : undefined;
  const f = doc ? billFields(doc) : undefined;
  const base: WithdrawPlan = { purchase: p, ...(doc ? { doc } : {}), addresseeStore: storeOfAddressee(db.stores, f?.addressee) };
  if (p.status === "rejected") return { ...base, problem: "取り下げ済みです" };
  if (isCarryPurchase(p) || !doc || !f?.carry) return { ...base, problem: "繰越を含む請求書ではありません" };
  if (f.carry.current > 0) return { ...base, problem: `当月分 ¥${f.carry.current.toLocaleString("ja-JP")} のある請求書です。取り下げずに、金額を当月分に訂正してください` };
  if (!["received", "disputed", "approved"].includes(p.status)) return { ...base, problem: p.status === "paid" ? "支払完了の請求書は取り下げられません" : "支払の承認待ちです。承認を差し戻してから取り下げてください" };
  const bt = liveTransferOf(db.settings).get(p.id);
  if (bt) return { ...base, problem: `総合振込 ${bt.no} に入っています。先にその振込を取り消してください` };
  const supplierId = p.supplierId || supplierOfBillDoc(db, doc);
  if (!supplierId) return { ...base, problem: "仕入先が決まっていません" };
  const check = carryoverCheck(db, { supplierId, closeDate: f.invoiceDate ?? p.invoiceDate, carryover: f.carry.carryover, today, documentId: doc.id });
  if (check.unregistered > 0 && !check.existing) return { ...base, check, problem: `繰越のうち ¥${check.unregistered.toLocaleString("ja-JP")} は支払・システムの未払いで説明できません。支払の記録を確かめてください` };
  return { ...base, check };
}

export function withdrawCarryPurchase(db: Database, userId: string, ref: string, today: string, now: string, note = ""): { number: string; reason: string } {
  const plan = planWithdraw(db, ref, today);
  if (plan.problem || !plan.purchase || !plan.doc || !plan.check) throw new Error(plan.problem ?? "取り下げられません");
  const { purchase: p, doc, check } = plan;
  const before = p.status;
  const store = plan.addresseeStore && plan.addresseeStore !== p.storeId ? plan.addresseeStore : undefined;
  const changes = [{ field: "status", before, after: "rejected" }, ...(store ? [{ field: "storeId", before: p.storeId, after: store }] : [])];
  if (store) {
    p.storeId = store;
    doc.storeId = store;
  }
  p.status = "rejected";
  p.updatedAt = now;
  const reason = `${carrySettledText(check)}${note ? ` (${note})` : ""}`;
  p.description = [p.description, "【取り下げ】繰越だけの請求書のため、支払の対象から外しました"].filter(Boolean).join(" / ").slice(0, 600);
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `繰越だけの請求書のため取り下げ (支払の対象から外す): ${reason}`.slice(0, 900), storeId: p.storeId, changes });
  return { number: p.number, reason };
}
