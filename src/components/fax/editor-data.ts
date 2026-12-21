import "server-only";
import type { Database, PurchaseOrder, User } from "@/lib/db/types";
import { canAccessStore, canSeeAllStores } from "@/lib/auth/permissions";
import { CATEGORY_LABEL } from "@/lib/constants";
import { defaultDelivery } from "@/lib/purchase-orders";
import { orderOption } from "@/lib/purchase-order-options";
import { fmtFax } from "@/lib/fax/numbers";
import { toDateKey } from "@/lib/format";
import type { EditorInitial } from "./PurchaseOrderEditor";
import { readDeliveryRules, supplierAddressLookup } from "@/lib/purchase-delivery";
import { readOrderMemory } from "@/lib/material-orders/order-memory";
import { productItemCategory } from "@/lib/mgmt/categories";
import { salesCategoryOptions } from "@/lib/sales-category";
import { lineCategoryOf } from "@/lib/purchase-orders";
import { PO_FORM_KINDS, formKindOf, lastFormFor } from "@/lib/po-form";
import type { PoFormKind } from "@/lib/db/types";
import { fabricLines, sewingSupplierId } from "@/lib/curtain-sewing";

/** 発注書の作成・編集の画面に渡すデータ (仕入先・商品マスタ・店舗・案件・初期値) */
export function editorData(db: Database, user: User, opts: { po?: PurchaseOrder; orderIds?: string[]; supplierId?: string; form?: string; fabricPoId?: string }) {
  const { po } = opts;
  // 生地の発注書から縫製の発注書を作る (お客様のご要望 2026-12-21「■5」。案件・発注した店舗・生地の明細を引き継ぐ)
  const fabric = !po && opts.fabricPoId ? db.purchaseOrders.find((p) => p.id === opts.fabricPoId && p.status !== "cancelled" && canAccessStore(user, p.storeId) && fabricLines(p).length > 0) : undefined;
  if (fabric) {
    opts = { ...opts, form: "curtain", orderIds: fabric.orderIds, supplierId: opts.supplierId ?? sewingSupplierId(db) };
  }
  // 様式: 登録済みの発注書はその様式 / 新しい発注書は ?form= → 仕入先に前回送った様式
  const asked = PO_FORM_KINDS.includes(opts.form as PoFormKind) ? (opts.form as PoFormKind) : undefined;
  const lastForms: Record<string, PoFormKind> = {};
  for (const sup of db.suppliers) {
    const k = lastFormFor(db.purchaseOrders, sup.id);
    if (k !== "standard") lastForms[sup.id] = k;
  }
  const sheet = po?.formSheet;
  const formInit = {
    form: po ? formKindOf(sheet) : (asked ?? (opts.supplierId ? (lastForms[opts.supplierId] ?? "standard") : "standard")),
    curtainRows: sheet?.curtain?.rows ?? [],
    tassels: sheet?.curtain?.tassels ?? "",
    railM: sheet?.curtain?.railM ?? "",
    remarks: sheet?.curtain?.remarks ?? "",
    subject: sheet?.subject ?? "",
    body: sheet?.body ?? "",
    fabricPoIds: fabric ? [fabric.id] : (sheet?.fabricPoIds ?? []),
    fabricPos: (fabric ? [fabric.id] : (sheet?.fabricPoIds ?? [])).flatMap((id) => db.purchaseOrders.filter((p) => p.id === id).map((p) => ({ id: p.id, number: p.number }))),
  };
  const storeId = po?.storeId ?? fabric?.storeId ?? db.orders.find((o) => o.id === opts.orderIds?.[0])?.storeId ?? user.storeId;
  const safeStore = canAccessStore(user, storeId) ? storeId : user.storeId;
  const delivery = defaultDelivery(db, safeStore);
  const orderIds = po ? po.orderIds : (opts.orderIds ?? []);
  const orders = orderIds
    .map((id) => db.orders.find((o) => o.id === id))
    .filter((o): o is NonNullable<typeof o> => Boolean(o) && canAccessStore(user, o!.storeId))
    .map((o) => orderOption(db, o));
  const initial: EditorInitial = po
    ? {
        supplierId: po.supplierId,
        storeId: po.storeId,
        issuedOn: po.issuedOn,
        desiredDate: po.desiredDate ?? "",
        deliveryPlace: po.deliveryPlace,
        deliveryAddress: po.deliveryAddress ?? "",
        faxTo: po.faxTo ? fmtFax(po.faxTo) : "",
        notes: po.notes ?? "",
        showCustomer: Boolean(po.showCustomer),
        // 区分を選んでいない以前の明細は自動の区分を入れておく (画面で確かめて保存する)
        lines: po.lines.map((l) => ({ ...l, qty: String(l.qty), unitPrice: typeof l.unitPrice === "number" ? String(l.unitPrice) : "", itemCategory: l.itemCategory || lineCategoryOf(db, l) || "" })),
        ...formInit,
      }
    : {
        supplierId: opts.supplierId && db.suppliers.some((s) => s.id === opts.supplierId) ? opts.supplierId : "",
        storeId: safeStore,
        issuedOn: toDateKey(new Date()),
        desiredDate: "",
        deliveryPlace: delivery.place,
        deliveryAddress: delivery.address,
        faxTo: "",
        notes: "",
        showCustomer: false,
        lines: fabric
          ? fabricLines(fabric).map((l) => ({ orderId: l.orderId, productId: l.productId, name: l.name, code: l.code, spec: l.spec, qty: String(l.qty), unit: l.unit, itemCategory: "curtain" }))
          : [],
        ...formInit,
      };
  const stores = db.stores
    .filter((s) => canSeeAllStores(user) || s.id === user.storeId)
    .map((s) => ({ id: s.id, name: s.name, ...(({ place, address }) => ({ place, address }))(defaultDelivery(db, s.id)) }));
  const { rules } = readDeliveryRules(db);
  const addressOf = supplierAddressLookup(db);
  const memory = Object.fromEntries(Object.entries(readOrderMemory(db)).map(([k, m]) => [k, { unit: m.unit, lastQty: m.lastQty, supplierId: m.supplierId, supplierName: m.supplierName, category: m.category }]));
  return {
    initial,
    orders,
    deliveryRules: rules,
    places: rules.filter((r) => r.mode === "place").map((r) => ({ id: r.id, place: r.place ?? "", address: r.address || addressOf(r.place ?? "") || "" })),
    memory,
    categories: salesCategoryOptions(Object.fromEntries((db.itemCategories ?? []).map((c) => [c.id, c.name]))),
    deliveryFixed: Boolean(po),
    lastForms,
    formFixed: Boolean(po) || Boolean(asked),
    stores,
    canChooseStore: canSeeAllStores(user),
    suppliers: db.suppliers
      .filter((s) => s.active !== false || s.id === po?.supplierId)
      .sort((a, b) => Number(a.kind === "partner") - Number(b.kind === "partner") || a.name.localeCompare(b.name, "ja"))
      .map((s) => ({ id: s.id, name: s.name, fax: fmtFax(s.fax), kind: s.kind ?? "supplier", active: s.active !== false })),
    products: db.products
      .filter((p) => p.active)
      .map((p) => ({ id: p.id, label: `${CATEGORY_LABEL[p.category]} · ${p.name}${p.grade ? ` ${p.grade}` : ""}${p.sizeLabel ? ` (${p.sizeLabel})` : ""}`, name: p.name, spec: [p.grade, p.sizeLabel].filter(Boolean).join(" "), unit: p.unit, price: p.unitPrice, category: p.mgmtCategory || undefined, kind: p.category, defaultCategory: productItemCategory(p) })),
  };
}
