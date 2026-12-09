import type { Database, MaterialOrderCategory, Supplier } from "@/lib/db/types";
import { cell, findColumns, readStatementFile, type ColumnSpec, type FoundColumns } from "@/lib/statements/read";
import { companyKey } from "@/lib/bills/inbox";
import { guessStockCategory, stockKey } from "./stock-list";

/**
 * 材料ごとの既定の発注先 (お客様のご要望 2026-12-09「■2」: 材料ごとの発注先を Excel で取り込み、デフォルトの発注先として設定。
 * 発注時に発注先を変えられる)
 * ------------------------------------------------------------
 * - settings の 1 行 (id = material_supplier_defaults)。品目 (品名の言葉・品番) → 仕入先
 * - 当たり方は在庫品一覧と同じ: 品番が同じ → 品目名の言葉がすべて材料名・品番にある (一番くわしい品目)
 * - 材料発注から発注書を作るときの仕入先の初期値 = この一覧 → 前回の発注先 (order-memory.ts) → 材料の行の発注先の名前。画面でいつでも変えられる
 * - 取込: Excel (.xlsx)・CSV の見出しの言葉で列を決める (品名・品番・発注先)。発注先は仕入先マスタの名前か取引先コード。
 *   仕入先マスタに当たらない行は取り込まずに知らせる。同じ品目は新しい内容で置き換える
 */
export const SUPPLIER_DEFAULTS_ID = "material_supplier_defaults";
export const MAX_SUPPLIER_DEFAULTS = 3000;

export interface SupplierDefault {
  id: string;
  /** 品目名 (言葉がすべて材料名・品番にあれば当たる)。品番だけの行は空 */
  name: string;
  /** 品番 (同じ品番の材料に当てる) */
  code?: string;
  category?: MaterialOrderCategory;
  supplierId: string;
  supplierName: string;
  note?: string;
}

export interface SupplierDefaults {
  items: SupplierDefault[];
  updatedBy?: string;
  updatedAt?: string;
}

const CATEGORIES: MaterialOrderCategory[] = ["fusuma", "curtain", "cloth", "reform", "tatami", "shoji", "amido", "hikite", "other"];

export function readSupplierDefaults(db: Partial<Pick<Database, "settings">>): SupplierDefaults {
  const raw = (db.settings ?? []).find((s) => s.id === SUPPLIER_DEFAULTS_ID)?.value as { items?: unknown; updatedBy?: string; updatedAt?: string } | undefined;
  if (!raw || !Array.isArray(raw.items)) return { items: [] };
  const items = raw.items
    .map((x): SupplierDefault | undefined => {
      if (!x || typeof x !== "object") return undefined;
      const r = x as Record<string, unknown>;
      const name = String(r.name ?? "").trim();
      const code = String(r.code ?? "").trim();
      const supplierId = String(r.supplierId ?? "");
      if ((!name && !code) || !supplierId) return undefined;
      const cat = CATEGORIES.includes(r.category as MaterialOrderCategory) ? (r.category as MaterialOrderCategory) : undefined;
      return { id: String(r.id ?? ""), name, ...(code ? { code } : {}), ...(cat ? { category: cat } : {}), supplierId, supplierName: String(r.supplierName ?? ""), ...(r.note ? { note: String(r.note) } : {}) };
    })
    .filter((x): x is SupplierDefault => Boolean(x));
  return { items, updatedBy: raw.updatedBy, updatedAt: raw.updatedAt };
}

export function writeSupplierDefaults(db: Pick<Database, "settings">, items: SupplierDefault[], userId: string, now: string) {
  const value = { items: items.slice(0, MAX_SUPPLIER_DEFAULTS), updatedBy: userId, updatedAt: now };
  const row = db.settings.find((s) => s.id === SUPPLIER_DEFAULTS_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: SUPPLIER_DEFAULTS_ID, value, updatedBy: userId, updatedAt: now });
}

/** 同じ品目か (品番があれば品番、なければ品目名と区分) */
export const defaultKey = (x: Pick<SupplierDefault, "name" | "code" | "category">) => (x.code ? `c:${stockKey(x.code)}` : `n:${stockKey(x.name)}|${x.category ?? ""}`);

/** 材料の行の既定の発注先 (なければ undefined)。品番が同じ品目 → 言葉がすべて当たる品目のうち一番くわしいもの */
export function supplierDefaultFor(items: SupplierDefault[], row: { category?: MaterialOrderCategory; name: string; code?: string }): SupplierDefault | undefined {
  const code = stockKey(row.code ?? "");
  if (code) {
    const byCode = items.find((it) => it.code && stockKey(it.code) === code && (!it.category || !row.category || it.category === row.category));
    if (byCode) return byCode;
  }
  const text = stockKey(`${row.name} ${row.code ?? ""}`);
  let best: SupplierDefault | undefined;
  let bestLen = -1;
  for (const it of items) {
    if (it.category && row.category && it.category !== row.category) continue;
    const words = [...it.name.split(/[\s　]+/), ...(it.code && !it.name ? [it.code] : [])].map(stockKey).filter(Boolean);
    if (!words.length || !words.every((w) => text.includes(w))) continue;
    const len = words.join("").length;
    if (len > bestLen) {
      best = it;
      bestLen = len;
    }
  }
  return best;
}

/** 発注先の文字 (名前・取引先コード) → 仕入先 (1 社に決まるときだけ) */
export function supplierOfText(suppliers: Pick<Supplier, "id" | "name" | "active" | "payProfile">[], text: string): Pick<Supplier, "id" | "name"> | undefined {
  const t = text.normalize("NFKC").trim();
  if (!t) return undefined;
  const list = suppliers.filter((s) => s.active !== false);
  const byCode = list.filter((s) => s.payProfile?.code && s.payProfile.code.normalize("NFKC").trim() === t);
  if (byCode.length === 1) return byCode[0];
  const k = companyKey(t);
  if (!k) return undefined;
  const exact = list.filter((s) => companyKey(s.name) === k);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const part = list.filter((s) => {
    const sk = companyKey(s.name);
    return sk.length >= 2 && k.length >= 2 && (sk.includes(k) || k.includes(sk));
  });
  return part.length === 1 ? part[0] : undefined;
}

type Col = "supplier" | "name" | "code" | "category" | "note";
const SPEC: ColumnSpec<Col> = {
  supplier: ["発注先", "仕入先", "発注先名", "仕入先名", "取引先", "取引先名", "仕入れ先", "注文先", /^(発注|仕入|取引)先/],
  name: ["品名", "品目", "品目名", "材料", "材料名", "商品", "商品名", "名称", /^(品名|品目|材料|商品)/],
  code: ["品番", "型番", "商品コード", "品番号", "コード", /品番|型番/],
  category: ["区分", "種類", "分類", "カテゴリ"],
  note: ["メモ", "備考", "摘要"],
};

export interface SupplierDefaultsPlan {
  items: SupplierDefault[];
  /** 仕入先マスタに当たらない行 (取り込まない) */
  unmatched: { row: number; item: string; supplier: string }[];
  /** 品名・品番か発注先が空の行の数 */
  skipped: number;
  /** 見出しの行が見つからない */
  noHeader: boolean;
  sheet?: string;
}

const CATEGORY_WORDS: [RegExp, MaterialOrderCategory][] = [
  [/襖|ふすま|フスマ/, "fusuma"],
  [/カーテン/, "curtain"],
  [/クロス|壁紙/, "cloth"],
  [/リフォーム/, "reform"],
  [/畳|縁|へり|ヘリ|化学表/, "tatami"],
  [/障子/, "shoji"],
  [/網戸/, "amido"],
  [/引手/, "hikite"],
  [/その他/, "other"],
];

/** ファイル (Excel・CSV) から品目と発注先を読む (何も書かない) */
export function planSupplierDefaults(fileName: string, bytes: Buffer, suppliers: Pick<Supplier, "id" | "name" | "active" | "payProfile">[], newId: () => string): SupplierDefaultsPlan {
  for (const t of readStatementFile(fileName, bytes)) {
    const found: FoundColumns<Col> | undefined = findColumns<Col>(t.rows, SPEC, { required: ["supplier", "name"] }) ?? findColumns<Col>(t.rows, SPEC, { required: ["supplier", "code"] });
    if (!found) continue;
    const items: SupplierDefault[] = [];
    const unmatched: SupplierDefaultsPlan["unmatched"] = [];
    let skipped = 0;
    const seen = new Set<string>();
    let lastSupplier = "";
    for (let r = found.headerRow + 1; r < t.rows.length; r++) {
      const row = t.rows[r] ?? [];
      const name = cell(row, found, "name").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 80);
      const code = cell(row, found, "code").normalize("NFKC").trim().slice(0, 40);
      // 発注先が空の行は上の行の発注先 (表で発注先ごとにまとめて書いたとき)
      const supplierText = cell(row, found, "supplier").normalize("NFKC").trim() || (name || code ? lastSupplier : "");
      if (cell(row, found, "supplier").trim()) lastSupplier = supplierText;
      if ((!name && !code) || !supplierText) {
        if (name || code || cell(row, found, "supplier").trim()) skipped++;
        continue;
      }
      const s = supplierOfText(suppliers, supplierText);
      if (!s) {
        unmatched.push({ row: r + 1, item: name || code, supplier: supplierText });
        continue;
      }
      const catText = cell(row, found, "category");
      const category = CATEGORY_WORDS.find(([re]) => re.test(catText))?.[1] ?? guessStockCategory(name || code);
      const note = cell(row, found, "note").trim().slice(0, 120);
      const it: SupplierDefault = { id: newId(), name, ...(code ? { code } : {}), ...(category ? { category } : {}), supplierId: s.id, supplierName: s.name, ...(note ? { note } : {}) };
      const k = defaultKey(it);
      if (seen.has(k)) {
        // 同じ品目が 2 回あれば下の行 (新しい内容)
        const i = items.findIndex((x) => defaultKey(x) === k);
        if (i >= 0) items.splice(i, 1);
      }
      seen.add(k);
      items.push(it);
    }
    return { items, unmatched, skipped, noHeader: false, sheet: t.sheet };
  }
  return { items: [], unmatched: [], skipped: 0, noHeader: true };
}

/** 取り込んだ品目を今の一覧に足す (同じ品目は新しい内容で置き換える)。戻り値 = 新しい一覧と 追加・置き換えの数 */
export function mergeSupplierDefaults(current: SupplierDefault[], incoming: SupplierDefault[]): { items: SupplierDefault[]; added: number; replaced: number } {
  const byKey = new Map(current.map((x) => [defaultKey(x), x]));
  let added = 0;
  let replaced = 0;
  for (const it of incoming) {
    const k = defaultKey(it);
    const cur = byKey.get(k);
    if (cur) {
      replaced += cur.supplierId === it.supplierId && (cur.note ?? "") === (it.note ?? "") ? 0 : 1;
      byKey.set(k, { ...it, id: cur.id });
    } else {
      added++;
      byKey.set(k, it);
    }
  }
  return { items: [...byKey.values()].slice(0, MAX_SUPPLIER_DEFAULTS), added, replaced };
}
