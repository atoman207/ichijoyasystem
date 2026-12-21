import type { Database, PurchaseOrder } from "@/lib/db/types";
import { formKindOf } from "@/lib/po-form";
import { readDeliveryRules } from "@/lib/purchase-delivery";

/**
 * カーテンの生地の発注とつぼみ内装への縫製の発注 (お客様のご要望 2026-12-21「■5」)
 * ------------------------------------------------------------
 * - 生地の発注書 = 通常の様式で、区分がカーテンの明細がある発注書 (発注先は材料発注の既定・前回の発注先。画面でいつでも変えられる)
 * - 縫製の発注書 = カーテン縫製原票の様式。生地の発注書から作ると、案件・生地の明細を引き継ぎ、formSheet.fabricPoIds に生地の発注書を残す
 * - ① 生地の発注書を作ったら、その画面の「続けて縫製を発注」/ ② 採寸のあとに、受注の画面・材料発注の「縫製の発注がまだの生地」から
 * - 縫製の発注先 = 設定 (settings の id = curtain_sewing) → 前回カーテン縫製原票を送った仕入先 → 納品先のきまりの「カーテンの生地」の届け先
 *   (生地を届ける縫製所。既定 = つぼみ内装) と同じ名前の仕入先 → なし (画面で選ぶ)
 * import は型と po-form.ts・purchase-delivery.ts だけ (画面・サーバー・テストで共通)
 */
export const CURTAIN_SEWING_ID = "curtain_sewing";

type Db = Pick<Database, "settings" | "purchaseOrders" | "suppliers">;

export function readCurtainSewing(db: Partial<Pick<Database, "settings">>): { supplierId?: string } {
  const v = (db.settings ?? []).find((s) => s.id === CURTAIN_SEWING_ID)?.value as { supplierId?: unknown } | undefined;
  return typeof v?.supplierId === "string" && v.supplierId ? { supplierId: v.supplierId } : {};
}

export function writeCurtainSewing(db: Pick<Database, "settings">, supplierId: string | undefined, userId: string, now: string) {
  const value = supplierId ? { supplierId } : {};
  const row = db.settings.find((s) => s.id === CURTAIN_SEWING_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: CURTAIN_SEWING_ID, value, updatedBy: userId, updatedAt: now });
}

const isCurtainForm = (p: Pick<PurchaseOrder, "formSheet">) => formKindOf(p.formSheet) === "curtain";

/** 縫製の発注先 (設定 → 前回カーテン縫製原票を送った仕入先)。取引を終えた仕入先は使わない */
export function sewingSupplierId(db: Db): string | undefined {
  const usable = (id: string | undefined) => Boolean(id) && db.suppliers.some((s) => s.id === id && s.active !== false);
  const set = readCurtainSewing(db).supplierId;
  if (usable(set)) return set;
  const last = db.purchaseOrders.filter((p) => p.status !== "cancelled" && isCurtainForm(p)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (last && usable(last.supplierId)) return last.supplierId;
  const key = (t: string) => t.normalize("NFKC").replace(/[\s　]|株式会社|\(株\)|有限会社|\(有\)/g, "");
  const place = readDeliveryRules(db).rules.find((r) => r.mode === "place" && /カーテン/.test(r.words) && r.place)?.place;
  if (!place || key(place).length < 2) return undefined;
  const hits = db.suppliers.filter((s) => s.active !== false && key(s.name).length >= 2 && (key(s.name).includes(key(place)) || key(place).includes(key(s.name))));
  return hits.length === 1 ? hits[0].id : undefined;
}

/** 生地の明細 (通常の様式の発注書で、区分がカーテンの明細) */
export function fabricLines(po: Pick<PurchaseOrder, "formSheet" | "lines">) {
  return isCurtainForm(po) ? [] : po.lines.filter((l) => l.itemCategory === "curtain");
}

export function isFabricPo(po: Pick<PurchaseOrder, "formSheet" | "lines" | "status">): boolean {
  return po.status !== "cancelled" && fabricLines(po).length > 0;
}

/** 縫製の発注書が引き継いだ生地の発注書 */
export function fabricPoIdsOf(po: Pick<PurchaseOrder, "formSheet">): string[] {
  return isCurtainForm(po) ? (po.formSheet?.fabricPoIds ?? []) : [];
}

/**
 * 生地の発注書に対する縫製の発注書 (取り消したものを除く): 生地の発注書から作ったもの +
 * 生地の発注書を選ばずに作った同じ案件の縫製原票 (以前の作り方。同じ案件の生地をまとめて扱う)
 */
export function sewingOrdersFor(db: Pick<Database, "purchaseOrders">, fabric: Pick<PurchaseOrder, "id" | "orderIds">): PurchaseOrder[] {
  const cases = new Set(fabric.orderIds);
  return db.purchaseOrders
    .filter((p) => p.id !== fabric.id && p.status !== "cancelled" && isCurtainForm(p))
    .filter((p) => {
      const ids = fabricPoIdsOf(p);
      return ids.length ? ids.includes(fabric.id) : p.orderIds.some((o) => cases.has(o));
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** 生地の発注書から縫製の発注書を作る画面 */
export const sewingHref = (fabricPoId: string) => `/purchase-orders/new?form=curtain&fabric=${encodeURIComponent(fabricPoId)}`;

export interface PendingSewing {
  fabric: PurchaseOrder;
  /** 生地の明細 (品名・品番・数量) */
  fabrics: string;
}

/** 縫製の発注がまだの生地の発注書 (案件を指定すればその案件だけ。古い順) */
export function pendingSewing(db: Pick<Database, "purchaseOrders">, opts: { orderId?: string; storeIds?: (storeId: string) => boolean } = {}): PendingSewing[] {
  return db.purchaseOrders
    .filter((p) => isFabricPo(p) && p.orderIds.length > 0 && (!opts.orderId || p.orderIds.includes(opts.orderId)) && (!opts.storeIds || opts.storeIds(p.storeId)))
    .filter((p) => sewingOrdersFor(db, p).length === 0)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((fabric) => ({
      fabric,
      fabrics: fabricLines(fabric)
        .map((l) => `${l.code || l.name} ${l.qty}${l.unit}`)
        .join("・"),
    }));
}
