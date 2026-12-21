"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { canEditStockList, canManageOrderRules } from "@/lib/auth/permissions";
import { ALL_STORES_STOCK, MAX_STOCK_ITEMS, cleanStockItems, stockListOf, writeStockList, type StockItem } from "@/lib/material-orders/stock-list";
import { cleanDeliveryRules, readDeliveryRules, writeDeliveryRules, DELIVERY_MODE_LABEL } from "@/lib/purchase-delivery";
import { readOrderMemory, writeOrderMemory } from "@/lib/material-orders/order-memory";
import { MATERIAL_CATEGORY } from "@/lib/material-orders/plan";
import { MAX_SUPPLIER_DEFAULTS, defaultKey, mergeSupplierDefaults, planSupplierDefaults, readSupplierDefaults, writeSupplierDefaults, type SupplierDefault } from "@/lib/material-orders/supplier-defaults";
import { PO_SEND_VIA_LABEL, inferSendVia, isPoSendVia, readSendMethods, writeSendMethods, type PoSendVia } from "@/lib/po-send-method";
import { CURTAIN_SEWING_ID, readCurtainSewing, writeCurtainSewing } from "@/lib/curtain-sewing";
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

const itemText = (x: StockItem) => `${x.name}${x.category ? ` (${MATERIAL_CATEGORY[x.category]})` : ""}${x.except ? ` [除く ${x.except}]` : ""}`;

/** 店舗の在庫品一覧を保存する (画面の表の内容をまるごと) */
export async function saveStockList(formData: FormData) {
  const user = await requireActionUser();
  const storeId = str(formData, "storeId") as StoreId;
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=stock&store=${encodeURIComponent(storeId)}`);
  const db0 = getDb();
  const isAll = storeId === ALL_STORES_STOCK;
  if (!isAll && !db0.stores.some((s) => s.id === storeId)) fail(ret, "店舗を選んでください。");
  // 全店共通在庫は店長・本部・管理者 (お客様のご要望 2026-12-09「■2」)
  if (isAll ? !canManageOrderRules(user) : !canEditStockList(user, storeId)) fail(ret, isAll ? "全店共通在庫の一覧は店長・本部・管理者が変えられます。" : "この店舗の在庫品一覧を変える権限がありません。");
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
    const store = isAll ? { name: "全店共通在庫" } : db.stores.find((s) => s.id === storeId);
    summary = `${store?.name ?? storeId} の在庫品一覧を保存 (${items.length} 品目${added.length ? `・追加 ${added.length}` : ""}${removed.length ? `・削除 ${removed.length}` : ""})`;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "setting",
      entityId: `store_stock_items:${storeId}`,
      entityLabel: `在庫品一覧 (${store?.name ?? storeId})`,
      summary,
      storeId: isAll ? "hq" : storeId,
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

/* 材料ごとの既定の発注先 (お客様のご要望 2026-12-09「■2」: Excel で取り込み、発注のときの初期値にする) */

const defaultText = (x: SupplierDefault) => `${x.name || x.code}${x.code && x.name ? ` (${x.code})` : ""} → ${x.supplierName}`;

/** Excel・CSV の一覧を取り込む (同じ品目は新しい発注先で置き換える。仕入先マスタに当たらない行は取り込まずに知らせる) */
export async function importSupplierDefaults(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=suppliers`);
  if (!canManageOrderRules(user)) fail(ret, "材料ごとの発注先を変える権限がありません (店長・本部・管理者)。");
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) fail(ret, "Excel (.xlsx) か CSV のファイルを選んでください。");
  const f = file as File;
  if (f.size > 4 * 1024 * 1024) fail(ret, "ファイルが大きすぎます (4 MB まで)。");
  if (!/\.(xlsx|xlsm|csv|txt|tsv)$/i.test(f.name)) fail(ret, "Excel (.xlsx) か CSV のファイルを選んでください (.xls の古い形式は、Excel で .xlsx に保存し直してください)。");
  const bytes = Buffer.from(await f.arrayBuffer());
  let plan: ReturnType<typeof planSupplierDefaults> | undefined;
  try {
    plan = planSupplierDefaults(f.name, bytes, getDb().suppliers, () => newId("msd"));
  } catch {
    fail(ret, "ファイルを読み取れませんでした。Excel (.xlsx) か CSV で保存し直してください。");
  }
  const p = plan!;
  if (p.noHeader) fail(ret, "見出しの行が見つかりません。1 行目に「品名」(または品番) と「発注先」(または仕入先) の見出しを入れてください。");
  if (!p.items.length) fail(ret, `取り込める行がありませんでした。${p.unmatched.length ? `仕入先マスタにない発注先: ${p.unmatched.slice(0, 8).map((u) => u.supplier).join("、")}` : ""}`);
  let summary = "";
  await mutate((db) => {
    const cur = readSupplierDefaults(db).items;
    const merged = mergeSupplierDefaults(cur, p.items);
    writeSupplierDefaults(db, merged.items, user.id, nowIso());
    summary = `材料ごとの発注先を取り込み (${f.name}・${p.items.length} 品目: 追加 ${merged.added}・変更 ${merged.replaced})`;
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: "material_supplier_defaults", entityLabel: "材料ごとの発注先", summary, changes: [{ field: "supplierDefaults", before: `${cur.length} 品目`, after: `${merged.items.length} 品目` }] });
  });
  revalidateAll();
  const missing = [...new Set(p.unmatched.map((u) => u.supplier))];
  const note = missing.length ? ` 仕入先マスタにない発注先の ${p.unmatched.length} 行は取り込んでいません (${missing.slice(0, 6).join("、")}${missing.length > 6 ? " ほか" : ""})。仕入先マスタに登録してから、もう一度取り込んでください。` : "";
  redirect(withMsg(ret, `${summary}。材料発注から発注書を作るとき、この発注先が初めから入ります (発注のときに変えられます)。${note}`));
}

/** 1 品目を足す・直す */
export async function saveSupplierDefault(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=suppliers`);
  if (!canManageOrderRules(user)) fail(ret, "材料ごとの発注先を変える権限がありません (店長・本部・管理者)。");
  const name = str(formData, "name").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 80);
  const code = str(formData, "code").normalize("NFKC").trim().slice(0, 40);
  const supplierId = str(formData, "supplierId");
  if (!name && !code) fail(ret, "品名か品番を入れてください。");
  const supplier = getDb().suppliers.find((s) => s.id === supplierId);
  if (!supplier) fail(ret, "発注先 (仕入先) を選んでください。");
  await mutate((db) => {
    const cur = readSupplierDefaults(db).items;
    if (cur.length >= MAX_SUPPLIER_DEFAULTS) fail(ret, `材料ごとの発注先は ${MAX_SUPPLIER_DEFAULTS} 品目までです。`);
    const it: SupplierDefault = { id: newId("msd"), name, ...(code ? { code } : {}), supplierId: supplier!.id, supplierName: supplier!.name };
    const before = cur.find((x) => defaultKey(x) === defaultKey(it));
    const merged = mergeSupplierDefaults(cur, [it]);
    writeSupplierDefaults(db, merged.items, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: "material_supplier_defaults", entityLabel: `材料ごとの発注先 (${name || code})`, summary: `材料「${name || code}」の発注先を ${supplier!.name} に`, changes: [{ field: "supplierDefaults", before: before ? defaultText(before) : "", after: defaultText(it) }] });
  });
  revalidateAll();
  redirect(withMsg(ret, `「${name || code}」の発注先を ${supplier!.name} にしました。`));
}

/** 1 品目を消す */
export async function deleteSupplierDefault(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=suppliers`);
  if (!canManageOrderRules(user)) fail(ret, "材料ごとの発注先を変える権限がありません (店長・本部・管理者)。");
  const id = str(formData, "id");
  await mutate((db) => {
    const cur = readSupplierDefaults(db).items;
    const it = cur.find((x) => x.id === id);
    if (!it) fail(ret, "品目が見つかりません。画面を開き直してください。");
    writeSupplierDefaults(db, cur.filter((x) => x.id !== id), user.id, nowIso());
    addAudit(db, { userId: user.id, action: "delete", entity: "setting", entityId: "material_supplier_defaults", entityLabel: `材料ごとの発注先 (${it!.name || it!.code})`, summary: `材料「${it!.name || it!.code}」の発注先 (${it!.supplierName}) を消しました`, changes: [{ field: "supplierDefaults", before: defaultText(it!), after: "" }] });
  });
  revalidateAll();
  redirect(withMsg(ret, "消しました。"));
}

/** カーテンの縫製の発注先 (お客様のご要望 2026-12-21「■5」。空 = 前回カーテン縫製原票を送った発注先) */
export async function saveCurtainSewingSupplier(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=suppliers`);
  if (!canManageOrderRules(user)) fail(ret, "縫製の発注先を変える権限がありません (店長・本部・管理者)。");
  const supplierId = str(formData, "supplierId") || undefined;
  let changed = false;
  await mutate((db) => {
    const sup = supplierId ? db.suppliers.find((s) => s.id === supplierId && s.active !== false) : undefined;
    if (supplierId && !sup) fail(ret, "発注先が見つかりません。画面を開き直してください。");
    const before = readCurtainSewing(db).supplierId;
    if (before === supplierId) return;
    changed = true;
    const name = (id: string | undefined) => (id ? (db.suppliers.find((s) => s.id === id)?.name ?? id) : "決めない (前回の発注先)");
    writeCurtainSewing(db, supplierId, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: CURTAIN_SEWING_ID, entityLabel: "カーテンの縫製の発注先", summary: `カーテンの縫製の発注先を「${name(supplierId)}」にしました`, changes: [{ field: "curtainSewingSupplier", before: name(before), after: name(supplierId) }] });
  });
  revalidateAll();
  redirect(withMsg(`${ret}#curtain-sewing`, changed ? "縫製の発注先を保存しました。" : "変更はありません。"));
}

/** 送り方の文 (変更履歴・知らせ)。空 = 登録から推定 */
function viaText(via: PoSendVia | undefined, s: { fax?: string; email?: string; lineId?: string }): string {
  if (via) return PO_SEND_VIA_LABEL[via];
  const auto = inferSendVia(s);
  return `自動 (登録から推定${auto ? `: ${PO_SEND_VIA_LABEL[auto]}` : ": なし"})`;
}

/** 仕入先ごとの送り方を保存する (pairs = 仕入先 ID → 送り方。空 = 登録を外して推定に戻す)。変わった仕入先の数を返す */
async function saveSendMethods(userId: string, pairs: [string, string][], ret: string): Promise<{ changed: string[] }> {
  const db0 = getDb();
  for (const [id, v] of pairs) {
    if (!db0.suppliers.some((x) => x.id === id)) fail(ret, "仕入先が見つかりません。画面を開き直してください。");
    if (v && !isPoSendVia(v)) fail(ret, "送り方を選び直してください。");
  }
  const changed: string[] = [];
  await mutate((db) => {
    const now = nowIso();
    const cur = readSendMethods(db);
    const next = { ...cur };
    for (const [id, v] of pairs) {
      const before = cur[id]?.via;
      const after = v && isPoSendVia(v) ? v : undefined;
      if (before === after) continue;
      if (after) next[id] = { via: after, by: userId, at: now };
      else delete next[id];
      const sup = db.suppliers.find((x) => x.id === id)!;
      changed.push(sup.name);
      addAudit(db, { userId, action: "update", entity: "supplier", entityId: id, entityLabel: sup.name, summary: `発注書の送り方を「${viaText(after, sup)}」に`, changes: [{ field: "poSendVia", before: viaText(before, sup), after: viaText(after, sup) }] });
    }
    if (changed.length) writeSendMethods(db, next, userId, now);
  });
  return { changed };
}

/** 仕入先 1 社の発注書の送り方 (仕入先の画面) */
export async function saveSupplierSendMethod(formData: FormData) {
  const user = await requireActionUser();
  const supplierId = str(formData, "supplierId");
  const ret = safeReturn(str(formData, "returnTo"), `/suppliers/${encodeURIComponent(supplierId)}`);
  if (!canManageOrderRules(user)) fail(ret, "発注書の送り方を変える権限がありません (店長・本部・管理者)。");
  const { changed } = await saveSendMethods(user.id, [[supplierId, str(formData, "via")]], ret);
  revalidateAll();
  revalidatePath(`/suppliers/${supplierId}`);
  redirect(withMsg(ret, changed.length ? "発注書の送り方を保存しました。次に開く発注書から、この送り方の欄を先に出します。" : "変更はありません。"));
}

/** 仕入先の一覧で、発注書の送り方をまとめて保存する (材料発注 → 設定 →「発注書の送り方」) */
export async function saveSupplierSendMethods(formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `${PAGE}?tab=send`);
  if (!canManageOrderRules(user)) fail(ret, "発注書の送り方を変える権限がありません (店長・本部・管理者)。");
  const ids = str(formData, "ids").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 500);
  const pairs = ids.map((id): [string, string] => [id, str(formData, `via:${id}`)]);
  const { changed } = await saveSendMethods(user.id, pairs, ret);
  revalidateAll();
  redirect(withMsg(ret, changed.length ? `発注書の送り方を保存しました (${changed.length} 社: ${changed.slice(0, 5).join("・")}${changed.length > 5 ? " ほか" : ""})。` : "変更はありません。"));
}
