import type { Database, Order, StoreId } from "@/lib/db/types";
import { saveOrderAttribution } from "@/lib/mgmt/attribution-save";
import { activeInternalOrder } from "@/lib/mgmt/attribution";
import { orderCategorySales, mainCategory } from "@/lib/mgmt/categories";
import { salesFacts } from "@/lib/assistant/facts";
import { suggestWorkKind } from "@/lib/mgmt/attribution";
import { toDateKey } from "@/lib/format";

/**
 * 施工店舗の変更で「内部受注にする」を選んだときの売上配分 (お客様のご要望 2026-12-22「■2」)。
 * 受注店舗 = 変更前の店舗、施工店舗 = 変更後の店舗。配分率は管理会計の内部受注ルール (通常 20%・リフォーム 5%)
 */

export function parseInternalOrderChoice(v: string | undefined): boolean {
  return v === "1" || v === "yes";
}

export function applyInternalOrderAfterStoreChange(db: Database, userId: string, order: Order, receivedStoreId: StoreId, workStoreId: StoreId, reason?: string): string | undefined {
  if (receivedStoreId === workStoreId) return undefined;
  const facts = salesFacts(db).byId.get(order.id);
  const main = mainCategory(orderCategorySales(db, order, facts, order.salesDate ?? order.contractDate), "other");
  const prev = db.orderAttributions.find((a) => a.orderId === order.id);
  const r = saveOrderAttribution(
    db,
    userId,
    {
      orderId: order.id,
      receivedStoreId,
      workStoreId,
      workKind: prev?.workKind ?? suggestWorkKind(main),
      taxCategory: prev?.taxCategory ?? "taxable",
      note: "施工店舗の変更で内部受注",
      reason: reason || "施工店舗の変更 (内部受注)",
    },
    order.updatedAt,
    toDateKey(new Date()),
  );
  return r.error;
}

/** 施工店舗の変更で「内部受注にしない」を選んだとき、前の内部受注の配分を取り消して売上を新しい施工店舗にまとめる */
export function clearInternalOrderAfterStoreChange(db: Database, userId: string, order: Order, reason?: string): string | undefined {
  order.internalReceivedStoreId = undefined;
  const active = activeInternalOrder(db, order.id);
  const prev = db.orderAttributions.find((a) => a.orderId === order.id);
  if (!active && (!prev || (prev.receivedStoreId === order.storeId && prev.workStoreId === order.storeId))) return undefined;
  const r = saveOrderAttribution(
    db,
    userId,
    {
      orderId: order.id,
      receivedStoreId: order.storeId,
      workStoreId: order.storeId,
      workKind: prev?.workKind ?? active?.workKind ?? "normal",
      taxCategory: prev?.taxCategory ?? "taxable",
      note: prev?.note,
      reason: reason || "施工店舗の変更 (内部受注にしない)",
    },
    order.updatedAt,
    toDateKey(new Date()),
  );
  return r.error;
}

/** 受注にするとき、見積・問い合わせに残した受注店舗で内部受注を計上する */
export function applyPendingInternalOrder(db: Database, userId: string, order: Order): string | undefined {
  const received = order.internalReceivedStoreId;
  if (!received || received === order.storeId) return undefined;
  return applyInternalOrderAfterStoreChange(db, userId, order, received, order.storeId);
}
