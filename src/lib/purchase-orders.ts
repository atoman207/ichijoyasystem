import "server-only";
import type { Customer, Database, FaxMessage, Order, PurchaseOrder, PurchaseOrderLine, PurchaseOrderStatus, QuoteItem, StoreId, User } from "@/lib/db/types";
import { canAccessStore } from "@/lib/auth/permissions";
import { pdfCompany } from "@/lib/pdf/data";
import type { PurchaseOrderPdfData } from "@/lib/pdf/types";
import { fmtFax, normFax, normRef } from "@/lib/fax/numbers";
import { faxLocalNumber } from "@/lib/fax/adapter";
import { isItemCategory, ORDER_CATEGORY_TO_ITEM, productItemCategory, quoteLineSalesCategory } from "@/lib/mgmt/categories";
import { isSalesCategory, materialSalesCategory, salesCategoryShort, textSalesCategory } from "@/lib/sales-category";
import { memoryOf, readOrderMemory, type OrderMemoryEntry } from "@/lib/material-orders/order-memory";
import { curtainRowsFor, formKindOf } from "@/lib/po-form";
import { supplierFormalName } from "@/lib/supplier-name";

/**
 * 発注書 (仕入先への発注)
 * ------------------------------------------------------------
 * 1 枚の発注書 = 1 つの仕入先。明細ごとに案件 (受注) を持ち、1 枚に別の案件の明細を混ぜられる (同じ仕入先へまとめて発注)。
 * 明細の案件番号・発注番号は発注書に印字し、仕入先からの返信 FAX の照合に使う (src/lib/fax/inbound.ts)。
 * お客様の氏名・電話番号は showCustomer のときだけ発注書に載せる (既定は案件番号と件名・現場の地区だけ)
 */

export const PO_EDITABLE: PurchaseOrderStatus[] = ["draft", "issued", "sent"];
/** 返信 FAX のひも付け候補にする (送ったあと・完了の前) */
export const PO_OPEN: PurchaseOrderStatus[] = ["issued", "sent"];

export const MAX_PO_LINES = 60;

/** 明細の案件 (受注) の ID (重複なし・明細の順) */
export function lineOrderIds(lines: PurchaseOrderLine[]): string[] {
  return [...new Set(lines.map((l) => l.orderId).filter((x): x is string => Boolean(x)))];
}

/** 納品先の既定 (発注元の店舗) */
export function defaultDelivery(db: Database, storeId: StoreId): { place: string; address: string } {
  const s = db.stores.find((x) => x.id === storeId);
  return { place: s?.name ?? "", address: s ? [s.postalCode && `〒${s.postalCode}`, s.address].filter(Boolean).join(" ") : "" };
}

/** 案件の地区 (住所の市区町村まで。番地より後ろは載せない) */
function areaOf(address: string | undefined): string {
  const a = (address ?? "").normalize("NFKC").trim();
  const m = a.match(/^(.*?[都道府県])?(.*?[市郡区])(.*?[町村区])?/);
  return m ? `${m[1] ?? ""}${m[2] ?? ""}${m[3] ?? ""}` : "";
}

/** お客様の名字 (個人は空白の前まで。法人・空白のない名前はそのまま) */
function familyName(c: Customer): string {
  const name = c.name.normalize("NFKC").trim();
  if (c.type === "corporate") return name;
  return name.split(/\s+/)[0] || name;
}

/**
 * 発注書の現場名。「〇〇邸」(名字だけ) にそろえる (お客様のご回答 2026-12-08「■3 ② 現場名の書き方」。手書きの発注書と同じ)。
 * 法人・施設のお客様は名前のまま (「〇〇邸」にしない)。
 * showCustomer のときは氏名・現場の住所・電話も (現場直送で仕入先が直接連絡するときなど)。お客様のない案件は件名と地区
 */
export function siteLabel(db: Database, o: Order, showCustomer: boolean): string {
  const c = db.customers.find((x) => x.id === o.customerId);
  if (!c) return [o.title, areaOf(o.siteAddress)].filter(Boolean).join("　");
  const site = c.type === "corporate" ? familyName(c) : `${familyName(c)}邸`;
  if (showCustomer) return [site, c.type === "corporate" ? "" : `${c.name} 様`, o.siteAddress || c.address, c.phone && `TEL ${c.phone}`].filter(Boolean).join("　");
  return site;
}

/** 送信先の FAX 番号 (発注書の指定 → 仕入先の FAX) */
export function poFaxTo(db: Database, po: Pick<PurchaseOrder, "faxTo" | "supplierId">): string {
  return normFax(po.faxTo) || normFax(db.suppliers.find((s) => s.id === po.supplierId)?.fax);
}

/** 送信先の FAX 番号の表示 (書かれた区切りのまま。0965-32-2433 を 096-532-2433 にしない) */
export function poFaxText(db: Database, po: Pick<PurchaseOrder, "faxTo" | "supplierId">): string {
  return fmtFax(normFax(po.faxTo) ? po.faxTo : db.suppliers.find((s) => s.id === po.supplierId)?.fax);
}

export function poAmount(po: Pick<PurchaseOrder, "lines">): number | undefined {
  const priced = po.lines.filter((l) => typeof l.unitPrice === "number");
  return priced.length ? priced.reduce((a, l) => a + Math.round((l.unitPrice ?? 0) * l.qty), 0) : undefined;
}

/* ================================================================== */
/* 売上区分 (お客様のご要望 2026-12-08「発注書の様式と売上区分について」)        */
/* ================================================================== */

const nkey = (t: string | undefined) => (t ?? "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();

/** 案件の見積の明細の区分 (明細で選んだ品目 → 商品 → 障子の新調 → 見積の種別。管理会計の売上の品目と同じ) */
export function quoteLineCategory(db: Pick<Database, "products">, item: Pick<QuoteItem, "itemCategory" | "name" | "spec" | "productId">, serviceCategory: Order["category"]): string {
  const product = item.productId ? db.products.find((p) => p.id === item.productId) : undefined;
  return quoteLineSalesCategory(item, product, serviceCategory);
}

/**
 * 明細の区分の自動の値 (人が選んでいないとき)。決まらなければ undefined。
 * 材料発注の行 (案件の見積の明細) → 商品マスタに登録した品目 → 案件の見積の同じ品名・品番の明細 → 品名・仕様の言葉 → 前回の発注で選んだ区分 → 案件の種別
 */
export function poLineCategory(db: Database, line: Pick<PurchaseOrderLine, "name" | "code" | "spec" | "productId" | "orderId" | "materialKey">, memory?: Record<string, OrderMemoryEntry>): string | undefined {
  const order = line.orderId ? db.orders.find((o) => o.id === line.orderId) : undefined;
  const quoteOf = (o: Order | undefined) => (o?.quoteId ? db.quotes.find((q) => q.id === o.quoteId) : undefined);
  // 1) 材料発注の行
  const auto = /^auto:([\w-]+):([\w-]+):\d+$/.exec(line.materialKey ?? "");
  if (auto) {
    const o = db.orders.find((x) => x.id === auto[1]);
    const q = quoteOf(o);
    const it = q?.items.find((i) => i.id === auto[2]);
    if (o && it) return quoteLineCategory(db, it, q?.category ?? o.category);
  }
  const mo = /^mo:([\w-]+)$/.exec(line.materialKey ?? "");
  if (mo) {
    const m = (db.materialOrders ?? []).find((x) => x.id === mo[1]);
    const c = m ? materialSalesCategory(m.category, m.name, m.spec) : undefined;
    if (c) return c;
  }
  // 2) 商品マスタに登録した品目
  const product = line.productId ? db.products.find((p) => p.id === line.productId) : undefined;
  if (product?.mgmtCategory) return product.mgmtCategory;
  // 3) 案件の見積の同じ明細 (同じ品名・品番)
  const q = quoteOf(order);
  if (q && order) {
    const same = q.items.filter((i) => (line.code && nkey(i.spec).includes(nkey(line.code))) || nkey(i.name) === nkey(line.name));
    const cats = new Set(same.map((i) => quoteLineCategory(db, i, q.category ?? order.category)));
    if (cats.size === 1) return [...cats][0];
  }
  // 4) 品名・仕様の言葉 (商品の分類も)
  const text = textSalesCategory(line.name, line.spec, product?.category);
  if (text) return text;
  if (product) return productItemCategory(product);
  // 5) 前回の発注で選んだ区分
  const mem = memoryOf(memory ?? readOrderMemory(db), { code: line.code, name: line.name });
  if (mem?.category) return mem.category;
  // 6) 案件の種別
  return order ? ORDER_CATEGORY_TO_ITEM[order.category] : undefined;
}

/** 明細の区分 (人が選んだ区分 → 自動) */
export function lineCategoryOf(db: Database, line: PurchaseOrderLine, memory?: Record<string, OrderMemoryEntry>): string | undefined {
  return line.itemCategory || poLineCategory(db, line, memory);
}

/** 区分の決まらない明細の行番号 (発行・送信の前に確かめる) */
export function linesWithoutCategory(db: Database, lines: PurchaseOrderLine[]): number[] {
  const memory = readOrderMemory(db);
  return lines.flatMap((l, i) => (lineCategoryOf(db, l, memory) ? [] : [i + 1]));
}

/** 区分の決まらない明細があるときの断りの文 (なければ null) */
export function categoryProblem(db: Database, lines: PurchaseOrderLine[]): string | null {
  const missing = linesWithoutCategory(db, lines);
  return missing.length ? `${missing.slice(0, 8).join("・")} 行目の区分 (畳・襖・カーテン・リフォーム・自社商品・諸経費・消耗品・販促) を選んでください。区分は発注書に載り、仕入先の請求書の材料費・経費の区分に使います。` : null;
}

/** 発注書 PDF のデータ (手書きの発注書の様式) */
export function purchaseOrderPdfData(db: Database, po: PurchaseOrder): PurchaseOrderPdfData {
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const store = db.stores.find((s) => s.id === po.storeId);
  const staff = db.users.find((u) => u.id === po.createdBy);
  const company = pdfCompany(db, po.storeId);
  const orders = new Map(db.orders.filter((o) => po.orderIds.includes(o.id)).map((o) => [o.id, o]));
  const memory = readOrderMemory(db);
  const names = Object.fromEntries((db.itemCategories ?? []).map((c) => [c.id, c.name]));
  return {
    number: po.number,
    version: po.version,
    revisionLabel: po.version > 1 ? `第${po.version}版 (訂正)` : undefined,
    issuedOn: po.issuedOn,
    companyName: company.name,
    storeName: store?.name ?? "",
    staffName: staff?.name,
    storeAddress: store ? [store.postalCode && `〒${store.postalCode}`, store.address].filter(Boolean).join(" ") : company.address,
    storeTel: store?.phone || company.tel,
    // 返信先は会社の FAX (全社で 1 つ。FAX_NUMBER)。未設定なら帳票の設定の FAX
    replyFax: faxLocalNumber() || company.fax,
    supplierName: supplierFormalName(supplier) || "(仕入先なし)",
    supplierFax: poFaxText(db, po) || undefined,
    supplierContact: supplier?.contactName,
    deliveryPlace: po.deliveryPlace,
    deliveryAddress: po.deliveryAddress,
    lines: po.lines.map((l) => {
      const o = l.orderId ? orders.get(l.orderId) : undefined;
      return {
        name: l.name,
        code: l.code,
        spec: l.spec,
        qty: l.qty,
        unit: l.unit,
        site: o ? siteLabel(db, o, Boolean(po.showCustomer)) : undefined,
        orderNumber: o?.number ?? l.orderNumber,
        arrival: l.dueDate || po.desiredDate,
        notes: l.notes,
        unitPrice: l.unitPrice,
        category: salesCategoryShort(lineCategoryOf(db, l, memory), names),
      };
    }),
    notes: po.notes,
    draft: po.status === "draft",
    cancelled: po.status === "cancelled",
    ...formPdfFields(db, po),
  };
}

/** 様式ごとの項目 (お客様のご要望 2026-12-09。カーテン縫製原票・フリーハンド・建具注文表) */
function formPdfFields(db: Database, po: PurchaseOrder): Partial<PurchaseOrderPdfData> {
  const form = formKindOf(po.formSheet);
  if (form === "standard") return {};
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  // 現場名 = 明細の案件の「〇〇邸 (受注番号)」(並び順・重なりなし)
  const sites: string[] = [];
  for (const id of lineOrderIds(po.lines)) {
    const o = db.orders.find((x) => x.id === id);
    const label = o ? `${siteLabel(db, o, Boolean(po.showCustomer))} (${o.number})` : "";
    if (label && !sites.includes(label)) sites.push(label);
  }
  const sheet = po.formSheet;
  return {
    form,
    desiredDate: po.desiredDate,
    sites,
    supplierAddress: supplier?.address ? [supplier.postalCode && `〒${supplier.postalCode}`, supplier.address].filter(Boolean).join(" ") : undefined,
    supplierTel: supplier?.phone,
    ...(form === "curtain"
      ? {
          curtain: {
            rows: curtainRowsFor(sheet?.curtain?.rows, po.lines),
            // 生地 = 明細 (品番 → 品名・仕様 = 生地巾・数量)
            fabrics: po.lines.map((l) => ({ name: l.code || l.name, width: l.spec, qty: `${l.qty}${l.unit ? ` ${l.unit}` : ""}` })),
            tassels: sheet?.curtain?.tassels,
            railM: sheet?.curtain?.railM,
            remarks: sheet?.curtain?.remarks,
          },
        }
      : { subject: sheet?.subject, body: sheet?.body }),
  };
}

export function poFileName(po: Pick<PurchaseOrder, "number" | "version">): string {
  return `発注書_${po.number}${po.version > 1 ? `_第${po.version}版` : ""}.pdf`;
}

/* ================================================================== */
/* 明細の受け取り (画面の JSON → 検証)                                     */
/* ================================================================== */

const s = (v: unknown, max: number) => String(v ?? "").normalize("NFKC").trim().slice(0, max);
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/**
 * 画面から届いた明細を検証する。案件は閲覧できる受注だけ (改ざんされた ID は断る)。
 * 戻り値: 明細、または利用者向けのエラー
 */
export function parseLines(db: Database, user: User, raw: string, newId: (p: string) => string): { lines: PurchaseOrderLine[] } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw || "[]");
  } catch {
    return { error: "明細を読み取れませんでした。画面を開き直してください。" };
  }
  if (!Array.isArray(data)) return { error: "明細を読み取れませんでした。" };
  const rows = (data as Record<string, unknown>[]).filter((r) => r && typeof r === "object" && s(r.name, 120));
  if (!rows.length) return { error: "明細を 1 行以上入力してください (商品名が空の行は登録しません)。" };
  if (rows.length > MAX_PO_LINES) return { error: `明細は ${MAX_PO_LINES} 行までです。発注書を分けてください。` };
  const lines: PurchaseOrderLine[] = [];
  for (const [i, r] of rows.entries()) {
    const qty = Number(String(r.qty ?? "").replace(/[,\s]/g, ""));
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000) return { error: `${i + 1} 行目: 数量は 0 より大きい数で入力してください。` };
    const unit = s(r.unit, 10) || "式";
    const due = s(r.dueDate, 10);
    if (due && !isDate(due)) return { error: `${i + 1} 行目: 希望納期の日付が正しくありません。` };
    const priceRaw = String(r.unitPrice ?? "").replace(/[,¥\s]/g, "");
    const unitPrice = priceRaw === "" ? undefined : Number(priceRaw);
    if (unitPrice !== undefined && (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 100_000_000)) return { error: `${i + 1} 行目: 単価は 0 円以上の数で入力してください。` };
    const orderId = s(r.orderId, 60);
    let orderNumber: string | undefined;
    if (orderId) {
      const o = db.orders.find((x) => x.id === orderId);
      if (!o || !canAccessStore(user, o.storeId)) return { error: `${i + 1} 行目: 案件が見つからないか、扱う権限がありません。` };
      orderNumber = o.number;
    }
    const productId = s(r.productId, 60);
    const materialKey = String(r.materialKey ?? "").slice(0, 160);
    const itemCategory = s(r.itemCategory, 40);
    if (itemCategory && !isSalesCategory(itemCategory) && !isItemCategory(db, itemCategory)) return { error: `${i + 1} 行目: 区分を選び直してください。` };
    lines.push({
      id: s(r.id, 60) || newId("pol"),
      orderId: orderId || undefined,
      orderNumber,
      productId: productId && db.products.some((p) => p.id === productId) ? productId : undefined,
      name: s(r.name, 120),
      code: s(r.code, 60) || undefined,
      spec: s(r.spec, 200) || undefined,
      qty: Math.round(qty * 1000) / 1000,
      unit,
      dueDate: due || undefined,
      notes: s(r.notes, 200) || undefined,
      unitPrice: unitPrice === undefined ? undefined : Math.round(unitPrice),
      // 材料発注の行の印 (材料発注から作った明細。形の正しいものだけ残す)
      materialKey: /^(auto:[\w-]+:[\w-]+:\d+|mo:[\w-]+)$/.test(materialKey) ? materialKey : undefined,
      itemCategory: itemCategory || undefined,
    });
  }
  // 区分を選んでいない明細は自動の区分を入れる (画面は自動の区分を送るので、ここは古い画面・材料発注からの明細のため)
  const memory = readOrderMemory(db);
  for (const l of lines) if (!l.itemCategory) l.itemCategory = poLineCategory(db, l, memory);
  return { lines };
}

/* ================================================================== */
/* 返信 FAX の照合の候補                                                   */
/* ================================================================== */

export interface FaxCandidate {
  po: PurchaseOrder;
  /** 候補にした理由 (発注番号の一致・案件番号の一致・送信元の仕入先の未完了の発注) */
  reason: string;
  /** 一致の強さ (並び順) */
  score: number;
}

/** 受信 FAX をひも付ける発注書の候補 (担当者が選ぶ)。読み取った番号の一致 → 送信元の仕入先の未完了の発注 の順 */
export function faxCandidates(db: Database, f: FaxMessage, user: User): { pos: FaxCandidate[]; orders: Order[] } {
  const po = new Map<string, FaxCandidate>();
  const add = (p: PurchaseOrder, reason: string, score: number) => {
    if (p.status === "cancelled" || !canAccessStore(user, p.storeId)) return;
    const cur = po.get(p.id);
    if (!cur || cur.score < score) po.set(p.id, { po: p, reason, score });
  };
  const poNumbers = new Set((f.ai?.poNumbers ?? []).map(normRef));
  const orderNumbers = new Set((f.ai?.orderNumbers ?? []).map(normRef));
  for (const p of db.purchaseOrders) {
    if (poNumbers.has(p.number)) add(p, "発注番号が一致", 3);
  }
  const orders = db.orders.filter((o) => orderNumbers.has(normRef(o.number)) && canAccessStore(user, o.storeId));
  const orderIds = new Set(orders.map((o) => o.id));
  for (const p of db.purchaseOrders) {
    if (p.orderIds.some((id) => orderIds.has(id))) add(p, "案件番号が一致", 2);
  }
  if (f.supplierId) {
    db.purchaseOrders
      .filter((p) => p.supplierId === f.supplierId && PO_OPEN.includes(p.status))
      .sort((a, b) => (b.sentAt ?? b.updatedAt).localeCompare(a.sentAt ?? a.updatedAt))
      .slice(0, 15)
      .forEach((p) => add(p, "送信元の仕入先の未完了の発注", 1));
  }
  const pos = [...po.values()].sort((a, b) => b.score - a.score || (b.po.sentAt ?? b.po.updatedAt).localeCompare(a.po.sentAt ?? a.po.updatedAt));
  return { pos, orders };
}
