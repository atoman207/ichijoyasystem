"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canEditStockList, canManageOrderRules } from "@/lib/auth/permissions";
import { MAX_STOCK_ITEMS, cleanStockItems, stockListOf, writeStockList, type StockItem } from "@/lib/material-orders/stock-list";
import { cleanDeliveryRules, readDeliveryRules, writeDeliveryRules, DELIVERY_MODE_LABEL } from "@/lib/purchase-delivery";
import { readOrderMemory, writeOrderMemory } from "@/lib/material-orders/order-memory";
import { MATERIAL_CATEGORY } from "@/lib/material-orders/plan";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 材料発注・発注書の設定 (/material-orders/settings。お客様のご回答 2026-12-08「■3 ③⑤⑥」):
 * 店舗の在庫品一覧・納品先のきまり・商品ごとの発注単位と発注先。どれも settings の行に保存し、変更履歴に残す
 */

const PAGE = "/material-orders/settings";

function revalidateAll() {
  revalidatePath("/material-orders", "layout");
  revalidatePath("/purchase-orders", "layout");
}

const itemText = (x: StockItem) => `${x.name}${x.category ? ` (${MATERIAL_CATEGORY[x.category]})` : ""}`;

/** 店舗の在庫品一覧を保存する (画面の表の内容をまるごと) */
export async function saveStockList(formData: FormData) {
  const user = await requireActionUser();
  const storeId = str(formData, "storeId") as StoreId;
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=stock&store=${encodeURIComponent(storeId)}`);
  const db0 = getDb();
  if (!db0.stores.some((s) => s.id === storeId)) fail(ret, "店舗を選んでください。");
  if (!canEditStockList(user, storeId)) fail(ret, "この店舗の在庫品一覧を変える権限がありません。");
  let raw: unknown;
  try {
    raw = JSON.parse(str(formData, "items") || "[]");
  } catch {
    fail(ret, "一覧を読み取れませんでした。画面を開き直してください。");
  }
  if (!Array.isArray(raw)) fail(ret, "一覧を読み取れませんでした。");
  const items = cleanStockItems(raw);
  if ((raw as unknown[]).length > MAX_STOCK_ITEMS) fail(ret, `1 店舗の在庫品は ${MAX_STOCK_ITEMS} 品目までです。`);
  let summary = "";
  await mutate((db) => {
    const now = nowIso();
    const before = stockListOf(db, storeId);
    const bk = new Set(before.items.map(itemText));
    const ak = new Set(items.map(itemText));
    const added = items.filter((x) => !bk.has(itemText(x))).map(itemText);
    const removed = before.items.filter((x) => !ak.has(itemText(x))).map(itemText);
    writeStockList(db, storeId, items, user.id, now);
    const store = db.stores.find((s) => s.id === storeId);
    summary = `${store?.name ?? storeId} の在庫品一覧を保存 (${items.length} 品目${added.length ? `・追加 ${added.length}` : ""}${removed.length ? `・削除 ${removed.length}` : ""})`;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "setting",
      entityId: `store_stock_items:${storeId}`,
      entityLabel: `在庫品一覧 (${store?.name ?? storeId})`,
      summary,
      storeId,
      changes: [{ field: "stockItems", before: removed.slice(0, 50).join("、") || (before.saved ? "" : "既定の一覧"), after: added.slice(0, 50).join("、") }],
    });
  });
  revalidateAll();
  redirect(withMsg(ret, `${summary}。一覧にある材料は「在庫使用」になり、未発注に出なくなります。`));
}

/** 納品先のきまりを保存する */
export async function saveDeliveryRules(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=delivery`);
  if (!canManageOrderRules(user)) fail(ret, "納品先のきまりを変える権限がありません (店長・本部・管理者)。");
  let raw: unknown;
  try {
    raw = JSON.parse(str(formData, "rules") || "[]");
  } catch {
    fail(ret, "内容を読み取れませんでした。画面を開き直してください。");
  }
  const rules = cleanDeliveryRules(raw);
  if (Array.isArray(raw) && rules.length < raw.length) fail(ret, "きまりの言葉か仕入先、納品先 (登録した場所はその名前) を入れてください。空の行は削除してください。");
  const db0 = getDb();
  for (const r of rules) if (r.supplierId && !db0.suppliers.some((s) => s.id === r.supplierId)) fail(ret, `きまり「${r.label}」の仕入先が見つかりません。`);
  await mutate((db) => {
    const now = nowIso();
    const before = readDeliveryRules(db);
    writeDeliveryRules(db, rules, user.id, now);
    const text = (rs: typeof rules) => rs.map((r) => `${r.label}: ${r.words || "(言葉なし)"}${r.supplierId ? ` / ${db.suppliers.find((s) => s.id === r.supplierId)?.name ?? ""}` : ""} → ${r.mode === "place" ? r.place : DELIVERY_MODE_LABEL[r.mode]}`).join("、");
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: "po_delivery_rules", entityLabel: "発注書の納品先のきまり", summary: `発注書の納品先のきまりを保存 (${rules.length} 件)`, changes: [{ field: "deliveryRules", before: text(before.rules), after: text(rules) }] });
  });
  revalidateAll();
  redirect(withMsg(ret, `納品先のきまりを保存しました (${rules.length} 件)。次に作る発注書から使います。`));
}

/** 覚えた発注単位・発注先を直す (人が決めた単位は発注で変わらない) */
export async function saveOrderMemoryEntry(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=units`);
  if (!canManageOrderRules(user)) fail(ret, "発注単位を変える権限がありません (店長・本部・管理者)。");
  const key = str(formData, "key");
  const unit = str(formData, "unit").normalize("NFKC").trim().slice(0, 10);
  const supplierId = str(formData, "supplierId");
  if (!unit) fail(ret, "単位を入れてください (本・枚・巻・ケースなど)。");
  await mutate((db) => {
    const map = readOrderMemory(db);
    const cur = map[key];
    if (!cur) fail(ret, "商品が見つかりません。画面を開き直してください。");
    const supplier = supplierId ? db.suppliers.find((s) => s.id === supplierId) : undefined;
    if (supplierId && !supplier) fail(ret, "仕入先が見つかりません。");
    const before = { ...cur };
    map[key] = { ...cur, unit, fixed: true, supplierId: supplier?.id ?? cur.supplierId, supplierName: supplier?.name ?? cur.supplierName };
    const now = nowIso();
    writeOrderMemory(db, map, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: "po_order_memory", entityLabel: `発注単位 (${cur.label})`, summary: `商品「${cur.label}」の発注単位・発注先を変更`, changes: [{ field: "unit", before: before.unit, after: unit }, ...(supplier && supplier.id !== before.supplierId ? [{ field: "supplierName", before: before.supplierName ?? "", after: supplier.name }] : [])] });
  });
  revalidateAll();
  redirect(withMsg(ret, "発注単位を保存しました。次の発注からこの単位を使います (発注で単位を変えても、ここで決めた単位のままにします)。"));
}

/** 覚えた商品を消す (次の発注でまた覚える) */
export async function deleteOrderMemoryEntry(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=units`);
  if (!canManageOrderRules(user)) fail(ret, "発注単位を変える権限がありません (店長・本部・管理者)。");
  const key = str(formData, "key");
  await mutate((db) => {
    const map = readOrderMemory(db);
    const cur = map[key];
    if (!cur) fail(ret, "商品が見つかりません。画面を開き直してください。");
    delete map[key];
    writeOrderMemory(db, map, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "delete", entity: "setting", entityId: "po_order_memory", entityLabel: `発注単位 (${cur.label})`, summary: `商品「${cur.label}」の発注単位 (${cur.unit}) を消しました`, changes: [{ field: "unit", before: cur.unit, after: "" }] });
  });
  revalidateAll();
  redirect(withMsg(ret, "消しました。次に発注したときにまた覚えます。"));
}
