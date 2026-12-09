import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditMaterialOrder, canManagePurchaseOrders, canSeeAllStores } from "@/lib/auth/permissions";
import { createPurchaseOrdersFromMaterials } from "@/lib/actions/material-orders";
import { rowsByKeys } from "@/lib/material-orders/plan";
import { memoryOf, readOrderMemory } from "@/lib/material-orders/order-memory";
import { readSupplierDefaults, supplierDefaultFor } from "@/lib/material-orders/supplier-defaults";
import { readDeliveryRules } from "@/lib/purchase-delivery";
import { isSitePath } from "@/lib/site-path";
import { toDateKey } from "@/lib/format";
import { fmtFax } from "@/lib/fax/numbers";
import { MaterialPoBuilder, type BuilderRow } from "@/components/material-orders/MaterialPoBuilder";
import { Note, PageHeader } from "@/components/ui";
import { salesCategoryOptions } from "@/lib/sales-category";

export const metadata: Metadata = { title: "材料発注から発注書を作る" };
export const dynamic = "force-dynamic";

const nameKey = (t: string) => t.normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();

/**
 * 材料発注から発注書を作る (お客様のご回答 2026-12-08「■3 ④」): ?key=<材料の行の印> (複数)。
 * 仕入先・単位は前回の発注から、納品先はきまりから自動で入れ、仕入先 × 発注した店舗 × 納品先 ごとの発注書 (下書き) にする
 */
export default async function MaterialPurchasePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const returnTo = typeof sp.returnTo === "string" && isSitePath(sp.returnTo) ? sp.returnTo : "/material-orders";
  if (!canManagePurchaseOrders(user)) redirect(`/material-orders?err=${encodeURIComponent("発注書を作成する権限がありません。")}`);
  const keys = ([] as string[]).concat(sp.key ?? []).filter(Boolean).slice(0, 200);
  const db = getDb();
  const today = toDateKey(new Date());
  const all = rowsByKeys(db, today, keys);
  const rows = all.filter((r) => canEditMaterialOrder(user, r.storeId) && r.status !== "ordered" && !r.purchaseOrders.length);
  const skipped = all.length - rows.length;
  const memory = readOrderMemory(db);
  const defaults = readSupplierDefaults(db).items;
  const { rules } = readDeliveryRules(db);
  const suppliers = db.suppliers
    .filter((s) => s.active !== false)
    .sort((a, b) => Number(a.kind === "partner") - Number(b.kind === "partner") || a.name.localeCompare(b.name, "ja"))
    .map((s) => ({ id: s.id, name: s.name, fax: fmtFax(s.fax), kind: s.kind ?? "supplier" }));
  const active = new Set(suppliers.map((s) => s.id));
  const allStores = canSeeAllStores(user);
  const builderRows: BuilderRow[] = rows.map((r) => {
    const m = memoryOf(memory, { code: r.code, name: r.name });
    // 仕入先: 材料ごとの発注先 (設定) → 前回の発注先 → 材料の行の発注先の名前が 1 社に当たる → なし (お客様のご要望 2026-12-09「■2」)
    const def = supplierDefaultFor(defaults, { category: r.category, name: r.name, code: r.code });
    const byName = r.supplierName ? db.suppliers.filter((s) => s.active !== false && (nameKey(s.name).includes(nameKey(r.supplierName!)) || nameKey(r.supplierName!).includes(nameKey(s.name)))) : [];
    const defId = def && active.has(def.supplierId) ? def.supplierId : "";
    const supplierId = defId || (m?.supplierId && active.has(m.supplierId) ? m.supplierId : byName.length === 1 ? byName[0].id : "");
    const order = r.orderId ? db.orders.find((o) => o.id === r.orderId) : undefined;
    const customer = order ? db.customers.find((c) => c.id === order.customerId) : undefined;
    const storeId = allStores ? r.storeId : user.storeId;
    return {
      key: r.key,
      title: `${r.code?.trim() || r.name}`,
      name: r.name,
      code: r.code,
      detail: [r.code && r.name !== r.code ? r.name : "", r.spec ?? ""].filter(Boolean).join(" · "),
      orderId: order?.id,
      orderNumber: order?.number,
      customerName: customer?.name,
      storeId,
      storeName: db.stores.find((s) => s.id === storeId)?.name ?? "",
      siteAddress: order?.siteAddress || customer?.address || "",
      qty: r.qty ?? r.qtyAuto,
      unit: m?.unit ?? r.unit ?? "",
      materialUnit: r.unit,
      learned: m ? { unit: m.unit, lastQty: m.lastQty, lastAt: m.lastAt, supplierName: m.supplierName, count: m.count, fixed: m.fixed } : undefined,
      supplierId,
      category: r.salesCategory,
      supplierHint: defId ? `材料ごとの発注先: ${db.suppliers.find((s) => s.id === defId)?.name ?? def!.supplierName}${m?.supplierName && m.supplierId !== defId ? ` (前回は ${m.supplierName})` : ""}` : m?.supplierName ? `前回の発注先: ${m.supplierName}` : r.supplierName ? `材料の発注先: ${r.supplierName}${supplierId ? "" : " (仕入先の登録に当たりません)"}` : undefined,
    };
  });
  return (
    <div>
      <PageHeader title="材料発注から発注書を作る" description="選んだ材料の仕入先・数量・単位・納品先を確かめて、発注書 (下書き) を作ります。同じ仕入先・同じ納品先の材料は、案件が違っても 1 枚にまとめます (明細ごとに案件番号と現場名が載ります)" back={{ href: returnTo, label: "材料発注" }} />
      {skipped > 0 && (
        <div className="mb-3">
          <Note tone="warn">選んだ材料のうち {skipped} 件は、すでに「発注済み」か、ほかの発注書に入っているか、扱う権限がないため外しました。</Note>
        </div>
      )}
      {!builderRows.length ? (
        <Note tone="neutral">発注書に入れる材料がありません。材料発注の一覧で、未発注の材料の □ に印を付けてください。</Note>
      ) : (
        <MaterialPoBuilder action={createPurchaseOrdersFromMaterials} rows={builderRows} suppliers={suppliers} rules={rules} returnTo={returnTo} categories={salesCategoryOptions(Object.fromEntries((db.itemCategories ?? []).map((c) => [c.id, c.name])))} />
      )}
    </div>
  );
}
