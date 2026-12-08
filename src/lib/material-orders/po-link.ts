import "server-only";
import { addAudit } from "@/lib/db/store";
import type { Database, MaterialOrder, PurchaseOrder } from "@/lib/db/types";
import { MATERIAL_STATUS } from "./plan";
import { learnFromPurchaseOrder } from "./order-memory";

/**
 * 発注書と材料発注のつながり (お客様のご回答 2026-12-08「■3 ④」)
 * ------------------------------------------------------------
 * 材料発注から作った発注書の明細は materialKey (材料の行の印) を持つ。発注書を送ったら (FAX の送信の成功・FAX 機で送った記録)
 * その材料を「発注済み」(発注者 = 送った人・発注先 = 仕入先) にし、発注書を取り消したら (ほかの発注書に入っていなければ) 未発注に戻す。
 * 発行・送信のときに商品ごとの単位・発注先を覚える (order-memory.ts)。どれも mutate の中で呼ぶ
 */

function recordOf(db: Pick<Database, "materialOrders">, key: string): MaterialOrder | undefined {
  return key.startsWith("mo:") ? db.materialOrders.find((m) => m.id === key.slice(3)) : db.materialOrders.find((m) => m.key === key);
}

const label = (m: MaterialOrder) => `${m.name}${m.code ? ` ${m.code}` : ""}`;

/** 発注書を送った: 明細の材料を「発注済み」にし、単位・発注先を覚える。戻り値 = 発注済みにした材料の数 */
export function onPurchaseOrderSent(db: Database, po: PurchaseOrder, userId: string, now: string): number {
  learnFromPurchaseOrder(db, po, userId, now);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const orderer = userId === "system" ? (po.updatedBy ?? po.createdBy) : userId;
  let n = 0;
  for (const l of po.lines) {
    if (!l.materialKey) continue;
    const m = recordOf(db, l.materialKey);
    if (!m || m.status === "ordered") continue;
    const before = m.status;
    m.status = "ordered";
    m.orderedBy = orderer;
    m.orderedAt = now;
    m.supplierName = supplier?.name ?? m.supplierName;
    m.updatedBy = orderer;
    m.updatedAt = now;
    n++;
    addAudit(db, { userId: orderer, action: "update", entity: "material_order", entityId: m.id, entityLabel: label(m), summary: `材料発注: ${label(m)} を「発注済み」に (発注書 ${po.number} を送信)`, storeId: m.storeId, changes: [{ field: "status", before: MATERIAL_STATUS[before].label, after: MATERIAL_STATUS.ordered.label }] });
  }
  return n;
}

/** 発注書を取り消した: 明細の材料のうち、ほかの発注書に入っていない「発注済み」を未発注に戻す。戻り値 = 戻した数 */
export function onPurchaseOrderCancelled(db: Database, po: PurchaseOrder, userId: string, now: string): number {
  const live = new Set<string>();
  for (const p of db.purchaseOrders) {
    if (p.id === po.id || p.status === "cancelled") continue;
    for (const l of p.lines) if (l.materialKey) live.add(l.materialKey);
  }
  let n = 0;
  for (const l of po.lines) {
    if (!l.materialKey || live.has(l.materialKey)) continue;
    const m = recordOf(db, l.materialKey);
    if (!m || m.status !== "ordered") continue;
    m.status = "unordered";
    m.orderedBy = undefined;
    m.orderedAt = undefined;
    m.updatedBy = userId;
    m.updatedAt = now;
    n++;
    addAudit(db, { userId, action: "update", entity: "material_order", entityId: m.id, entityLabel: label(m), summary: `材料発注: ${label(m)} を「未発注」に戻しました (発注書 ${po.number} を取り消したため)`, storeId: m.storeId, changes: [{ field: "status", before: MATERIAL_STATUS.ordered.label, after: MATERIAL_STATUS.unordered.label }] });
  }
  return n;
}
