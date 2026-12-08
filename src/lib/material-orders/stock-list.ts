import type { Database, MaterialOrderCategory, StoreId } from "@/lib/db/types";

/**
 * 店舗ごとの在庫品一覧 (お客様のご回答 2026-12-08「■3 ⑤ 在庫品と材料発注」)
 * ------------------------------------------------------------
 * 畳表・障子紙・網戸の網・引手など在庫で使う材料は、材料発注の対象に出さない。襖・障子関係の在庫は店舗ごとに違う (引手は品揃えも違う) ため、
 * 店舗ごとの一覧に登録した品目に当たる自動の行は「在庫使用」(在庫品一覧) にして未発注に出さない。在庫がなくなったら行の「在庫がないので発注する」で発注の対象に戻す。
 * 一覧は settings の 1 行 (id = store_stock_items。店舗 ID → 品目の配列)。まだ保存していない店舗は既定の一覧 (今までと同じ: 障子紙・網戸の網・引手)。
 * 当たり方: 品目名の言葉 (空白で区切った言葉がすべて) が材料名・品番にある。品目の区分を選んだ品目は同じ区分の材料だけに当てる
 * (「引手」(区分 引手) は襖紙の行の「引手込み」に当てない)。
 * import は型だけ (画面・サーバー・テストで共通)
 */
export const STORE_STOCK_ID = "store_stock_items";
/** 1 店舗の品目の上限 */
export const MAX_STOCK_ITEMS = 1000;

export interface StockItem {
  id: string;
  /** 品目名 (例: 引手 S-186・のぞみ177・障子紙)。言葉がすべて材料名・品番にあれば在庫品 */
  name: string;
  /** 品目の区分 (空 = どの区分の材料にも当てる) */
  category?: MaterialOrderCategory;
  note?: string;
}

export interface StoreStockList {
  items: StockItem[];
  /** 保存した一覧か (false = 既定の一覧) */
  saved: boolean;
  updatedBy?: string;
  updatedAt?: string;
}

/** まだ一覧を保存していない店舗の在庫品 (今までと同じく障子・網戸・引手は在庫を使う) */
export const DEFAULT_STOCK_ITEMS: StockItem[] = [
  { id: "default-shoji", name: "障子紙", category: "shoji" },
  { id: "default-amido", name: "網戸の網", category: "amido" },
  { id: "default-hikite", name: "引手", category: "hikite" },
];

interface Raw {
  items?: unknown;
  updatedBy?: string;
  updatedAt?: string;
}

const CATEGORIES: MaterialOrderCategory[] = ["fusuma", "curtain", "cloth", "reform", "tatami", "shoji", "amido", "hikite", "other"];

function cleanItem(x: unknown, i: number): StockItem | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  const name = String(r.name ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return undefined;
  const cat = CATEGORIES.includes(r.category as MaterialOrderCategory) ? (r.category as MaterialOrderCategory) : undefined;
  const note = String(r.note ?? "").trim().slice(0, 120);
  return { id: String(r.id ?? "").slice(0, 40) || `st${i}`, name, ...(cat ? { category: cat } : {}), ...(note ? { note } : {}) };
}

/** 画面から届いた一覧を整える (空の品目は外す・同じ品目と区分は 1 つ) */
export function cleanStockItems(raw: unknown): StockItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StockItem[] = [];
  raw.forEach((x, i) => {
    const it = cleanItem(x, i);
    if (!it) return;
    const k = `${stockKey(it.name)}|${it.category ?? ""}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(it);
  });
  return out.slice(0, MAX_STOCK_ITEMS);
}

/** 保存した一覧 (店舗 ID → 一覧) */
export function readStockLists(db: Partial<Pick<Database, "settings">>): Record<string, { items: StockItem[]; updatedBy?: string; updatedAt?: string }> {
  const raw = (db.settings ?? []).find((s) => s.id === STORE_STOCK_ID)?.value;
  const out: Record<string, { items: StockItem[]; updatedBy?: string; updatedAt?: string }> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [store, v] of Object.entries(raw as Record<string, Raw>)) {
    if (!v || typeof v !== "object" || !Array.isArray(v.items)) continue;
    out[store] = { items: v.items.map(cleanItem).filter((x): x is StockItem => Boolean(x)).slice(0, MAX_STOCK_ITEMS), updatedBy: v.updatedBy, updatedAt: v.updatedAt };
  }
  return out;
}

/** 店舗の在庫品一覧 (保存していなければ既定) */
export function stockListOf(db: Partial<Pick<Database, "settings">>, storeId: StoreId): StoreStockList {
  const saved = readStockLists(db)[storeId];
  return saved ? { items: saved.items, saved: true, updatedBy: saved.updatedBy, updatedAt: saved.updatedAt } : { items: DEFAULT_STOCK_ITEMS, saved: false };
}

/** 一覧を書く (mutate の中で) */
export function writeStockList(db: Pick<Database, "settings">, storeId: StoreId, items: StockItem[], userId: string, now: string) {
  const row = db.settings.find((s) => s.id === STORE_STOCK_ID);
  const cur = row && row.value && typeof row.value === "object" ? { ...(row.value as Record<string, unknown>) } : {};
  cur[storeId] = { items: items.slice(0, MAX_STOCK_ITEMS), updatedBy: userId, updatedAt: now };
  if (row) Object.assign(row, { value: cur, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: STORE_STOCK_ID, value: cur, updatedBy: userId, updatedAt: now });
}

/** 比べるための形 (NFKC・空白なし・小文字・ひらがな → カタカナ) */
export function stockKey(t: string): string {
  return t
    .normalize("NFKC")
    .replace(/[\s　]+/g, "")
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

/** 材料の行に当たる在庫品 (なければ undefined)。text = 材料名・品番 */
export function stockMatch(items: StockItem[], row: { category: MaterialOrderCategory; name: string; code?: string }): StockItem | undefined {
  const text = stockKey(`${row.name} ${row.code ?? ""}`);
  let best: StockItem | undefined;
  let bestLen = -1;
  for (const it of items) {
    if (it.category && it.category !== row.category) continue;
    const words = it.name.split(/[\s　]+/).map(stockKey).filter(Boolean);
    if (!words.length || !words.every((w) => text.includes(w))) continue;
    // 一番くわしい (長い) 品目を当てる (「引手」より「引手 S-186」)
    const len = words.join("").length;
    if (len > bestLen) {
      best = it;
      bestLen = len;
    }
  }
  return best;
}

/** 品目名から区分を推し量る (貼り付けで区分が空のとき) */
export function guessStockCategory(name: string): MaterialOrderCategory | undefined {
  const t = name.normalize("NFKC");
  if (/引手|引き手|取手/.test(t)) return "hikite";
  if (/障子/.test(t)) return "shoji";
  if (/網戸|網/.test(t)) return "amido";
  if (/畳|たたみ|タタミ|畳表|縁/.test(t)) return "tatami";
  if (/カーテン/.test(t)) return "curtain";
  if (/クロス|壁紙/.test(t)) return "cloth";
  if (/襖|ふすま|フスマ|鳥の子|のぞみ|みやこ|しずか|ごりん|あかつき/.test(t)) return "fusuma";
  return undefined;
}

const CATEGORY_WORDS: [RegExp, MaterialOrderCategory][] = [
  [/^襖/, "fusuma"],
  [/^カーテン/, "curtain"],
  [/^クロス/, "cloth"],
  [/^リフォーム/, "reform"],
  [/^畳/, "tatami"],
  [/^障子/, "shoji"],
  [/^網戸/, "amido"],
  [/^引手/, "hikite"],
  [/^その他/, "other"],
];

/**
 * 貼り付けた文 (Excel・スプレッドシートの列のコピーも) を品目にする。1 行 1 品目「品目名[ タブかカンマ 区分][ 区分のあと メモ]」。
 * 区分の欄が区分の名前でなければメモとして読む。区分が空なら品目名から推し量る。見出し (品目名・区分) の行と同じ品目は 1 つ
 */
export function parseStockText(text: string, newId: () => string): StockItem[] {
  const out: StockItem[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split(/\t|,|，/).map((c) => c.normalize("NFKC").trim());
    const name = (cells[0] ?? "").replace(/\s+/g, " ").slice(0, 80);
    if (!name || /^(品目|品名|材料)(名)?$/.test(name)) continue;
    let category: MaterialOrderCategory | undefined;
    let note = "";
    const second = cells[1] ?? "";
    const hit = CATEGORY_WORDS.find(([re]) => re.test(second));
    if (hit) {
      category = hit[1];
      note = cells.slice(2).join(" ").trim();
    } else {
      note = cells.slice(1).join(" ").trim();
    }
    category ??= guessStockCategory(name);
    const k = `${stockKey(name)}|${category ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ id: newId(), name, ...(category ? { category } : {}), ...(note ? { note: note.slice(0, 120) } : {}) });
  }
  return out;
}
