import type { Database, PurchaseOrder } from "@/lib/db/types";

/**
 * 商品ごとの発注単位・発注先の学習 (お客様のご回答 2026-12-08「■3 ⑥ 最低発注数量・単位」)
 * ------------------------------------------------------------
 * 発注書を発行・送信したときの明細から、商品 (品番、なければ商品名) ごとに 単位 (本・枚・巻・ケースなど)・発注先・前回の数量 を覚え、
 * 次に同じ商品を発注書に入れるとき (材料発注から発注書を作る・発注書の画面で明細を足す) に単位と発注先を自動で入れる。
 * 人が画面で決めた単位 (fixed) は発注で上書きしない。最低発注数量は決まっている商品が少ないため持たない。
 * settings の 1 行 (id = po_order_memory。キー → 記録)。import は型だけ
 */
export const ORDER_MEMORY_ID = "po_order_memory";
export const MAX_MEMORY = 3000;

export interface OrderMemoryEntry {
  /** 表示の名前 (品番があれば品番) */
  label: string;
  unit: string;
  supplierId?: string;
  supplierName?: string;
  /** 前回の数量 */
  lastQty?: number;
  lastAt: string;
  /** 発注した回数 */
  count: number;
  /** 人が決めた単位 (発注で変えない) */
  fixed?: boolean;
  /** 最後に覚えた発注書 (同じ発注書の訂正・送信で回数を重ねない) */
  lastPo?: string;
  /** 前回の発注で選んだ売上区分 (案件のない発注の区分の初期値。src/lib/sales-category.ts) */
  category?: string;
}

/** 商品のキー (品番 → なければ商品名。NFKC・空白なし・小文字) */
export function productKey(x: { code?: string; name: string }): string {
  const k = (t: string) => t.normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();
  const code = k(x.code ?? "");
  return code ? `c:${code}` : `n:${k(x.name)}`;
}

export function readOrderMemory(db: Partial<Pick<Database, "settings">>): Record<string, OrderMemoryEntry> {
  const raw = (db.settings ?? []).find((s) => s.id === ORDER_MEMORY_ID)?.value;
  const out: Record<string, OrderMemoryEntry> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, Partial<OrderMemoryEntry>>)) {
    if (v && typeof v.unit === "string" && v.unit && typeof v.label === "string") out[k] = { label: v.label, unit: v.unit, supplierId: v.supplierId, supplierName: v.supplierName, lastQty: typeof v.lastQty === "number" ? v.lastQty : undefined, lastAt: String(v.lastAt ?? ""), count: Number(v.count) || 0, fixed: v.fixed === true || undefined, lastPo: typeof v.lastPo === "string" ? v.lastPo : undefined, category: typeof v.category === "string" && v.category ? v.category : undefined };
  }
  return out;
}

export function writeOrderMemory(db: Pick<Database, "settings">, map: Record<string, OrderMemoryEntry>, userId: string, now: string) {
  // 古いものから外す (上限)
  const kept = Object.entries(map)
    .sort((a, b) => b[1].lastAt.localeCompare(a[1].lastAt))
    .slice(0, MAX_MEMORY);
  const value = Object.fromEntries(kept);
  const row = db.settings.find((s) => s.id === ORDER_MEMORY_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: ORDER_MEMORY_ID, value, updatedBy: userId, updatedAt: now });
}

/** 商品の記録 (品番 → 商品名の順で探す) */
export function memoryOf(map: Record<string, OrderMemoryEntry>, x: { code?: string; name: string }): OrderMemoryEntry | undefined {
  return map[productKey(x)] ?? (x.code ? map[productKey({ name: x.name })] : undefined);
}

/**
 * 発注書の明細から覚える (発行・送信したとき。mutate の中で)。下書きは覚えない。
 * 戻り値 = 覚えた商品の数
 */
export function learnFromPurchaseOrder(db: Pick<Database, "settings" | "suppliers">, po: Pick<PurchaseOrder, "id" | "status" | "supplierId" | "lines">, userId: string, now: string): number {
  if (po.status === "draft" || po.status === "cancelled") return 0;
  const map = readOrderMemory(db);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  let n = 0;
  for (const l of po.lines) {
    const unit = l.unit.normalize("NFKC").trim();
    if (!unit || !l.name.trim()) continue;
    const key = productKey(l);
    const cur = map[key];
    map[key] = {
      label: l.code?.trim() || l.name.trim(),
      unit: cur?.fixed ? cur.unit : unit,
      supplierId: po.supplierId,
      supplierName: supplier?.name,
      lastQty: l.qty,
      lastAt: now,
      count: cur?.lastPo === po.id ? cur.count : (cur?.count ?? 0) + 1,
      fixed: cur?.fixed,
      lastPo: po.id,
      category: l.itemCategory || cur?.category,
    };
    n++;
  }
  if (n) writeOrderMemory(db, map, userId, now);
  return n;
}
