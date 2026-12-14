import type { AppSetting, Database, Store } from "@/lib/db/types";

/**
 * 棚卸 (年 2 回の在庫の数量・金額。お客様のご要望 2026-12-11「① 棚卸」。画面 /inventory)
 * ------------------------------------------------------------
 * 表は増やさず settings の行に持つ (import は型だけ。画面の部品からも読める):
 * - stocktake_items = 棚卸の品目マスター (店舗 × 分類 × 商品名。別表記・仕入の明細の覚え・管理会計の材料)
 * - stocktake:<棚卸日>:<店舗> = 1 回の棚卸 × 店舗 (行 = 品目ごとの 前回数量・今回数量・単価・出どころ・備考、撮影・スキャンの読み取り、状態)
 * 状態: counting 記入中 → reviewing 確認中 (店舗が「記入を終える」) → confirmed 確定 (本部スタッフ・管理者)。
 * 確定の前の単価はいつも計算し直し (price.ts)、確定のときに行へ写す (あとから仕入が増えても確定した金額は変わらない)。
 * 金額 = 今回数量 × 単価 (税抜。いまの棚卸表と同じく 1 円未満も持つ。表示は 1 円単位)
 */

export const STOCKTAKE_ITEMS_ID = "stocktake_items";
export const STOCKTAKE_PREFIX = "stocktake:";

/** 分類 (いまの棚卸表の「選択肢」と同じ並び) */
export const STOCKTAKE_CATEGORIES = ["畳小物", "畳材料", "襖材料", "リフォーム材料", "カーテン材料", "リフォーム外注", "広告", "仕掛品", "その他"] as const;
export type StocktakeCategory = (typeof STOCKTAKE_CATEGORIES)[number];
/** 案件ごとの金額 (仕掛品) の分類。品目マスターに入れず、その回だけの行にする */
export const ONE_OFF_CATEGORY: StocktakeCategory = "仕掛品";

export const isStocktakeCategory = (v: string): v is StocktakeCategory => (STOCKTAKE_CATEGORIES as readonly string[]).includes(v);

export type StocktakeStatus = "counting" | "reviewing" | "confirmed";
export const STOCKTAKE_STATUS_LABEL: Record<StocktakeStatus, string> = { counting: "記入中", reviewing: "確認中", confirmed: "確定" };

/**
 * 単価の出どころ: 手で直した単価 → 棚卸表に手書きした単価 (written) → 仕入先の請求書の明細 (purchase = 登録した仕入請求書 / inbox = 読み取ってまだ登録していない請求書)
 * → 管理会計の原価表 → 前回の棚卸。import = 以前の棚卸表 (スプレッドシート) の単価
 */
export type StocktakePriceSource = "manual" | "written" | "purchase" | "inbox" | "material" | "previous" | "import";
export const PRICE_SOURCE_LABEL: Record<StocktakePriceSource, string> = {
  manual: "手で入力",
  written: "棚卸表に書かれた単価",
  purchase: "仕入請求書",
  inbox: "読み取った請求書 (仕入請求書は未登録)",
  material: "原価表 (管理会計)",
  previous: "前回の棚卸",
  import: "以前の棚卸表",
};

/** 覚えた仕入の明細の決まり (同じ名前の明細でも、仕入先・数え方の単位を決めて使う) */
export interface PriceRule {
  /** 明細の名前 (priceKeys の 1 つ。nameKey で比べる) */
  key: string;
  /** この仕入先の請求書の明細だけ (空 = どの仕入先でも) */
  supplierId?: string;
  /** 明細の 1 単位 (反・箱など) が棚卸の数え方でいくつ分か (単価 = 明細の単価 ÷ per。空 = 1) */
  per?: number;
}

export interface StocktakeItem {
  id: string;
  storeId: string;
  category: StocktakeCategory;
  /** 統一した商品名 (棚卸表に印刷する名前) */
  name: string;
  /** 別表記・旧表記 (仕入の明細・手書きの照合にも使う) */
  aliases: string[];
  /** 単位 (空 = 書かない) */
  unit: string;
  /** 管理会計の材料 (原価表の単価を使う) */
  materialId?: string;
  /** 仕入請求書の明細の名前の覚え (照合のキー。nameKey で比べる) */
  priceKeys: string[];
  /** 覚えた明細の仕入先・数え方の単位 (ない覚えは どの仕入先でも・そのままの単価) */
  priceRules?: PriceRule[];
  /** いつもの仕入先 (決まっていれば同じ仕入先の請求書だけを見る) */
  supplierId?: string;
  /** 分類の中の並び */
  order: number;
  active: boolean;
  note?: string;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
}

/** 行の単価の出どころ (画面・Excel に出す) */
export interface StocktakePrice {
  source: StocktakePriceSource;
  /** 元の記録 (仕入請求書の ID・材料の ID・前回の棚卸日) */
  ref?: string;
  /** 元の記録の日付 (請求日・原価の適用開始日・前回の棚卸日) */
  date?: string;
  supplier?: string;
  /** 画面の説明 (「INV-… 2026/11/20 ○○商店 税込 1,100 円 → 税抜 1,000 円」など) */
  label?: string;
  /** 確かめてほしいこと (前回の単価と大きく違う明細を使わなかった・請求書の単価と違う など) */
  note?: string;
}

export interface StocktakeLine {
  id: string;
  /** 行番号 (棚卸表に印刷する。例 合-012。AI はこの番号で行を決める) */
  code: string;
  itemId?: string;
  category: StocktakeCategory;
  name: string;
  unit: string;
  /** 前回数量 (前回の確定した棚卸の数量。前回になかった品目は空) */
  prevQty?: number;
  /** 今回数量 (空 = 未記入) */
  qty?: number;
  /** 確定した単価 (確定・取込のときに写す。記入中は price.ts で計算する) */
  unitPrice?: number;
  price?: StocktakePrice;
  /** 手で直した単価 (本部スタッフ・管理者。空 = 自動) */
  manualPrice?: number;
  manualBy?: string;
  /** 棚卸表に手書きした単価 (税抜。撮影の読み取り・「表にない品目を足す」の欄。請求書の明細より先に使う) */
  writtenPrice?: number;
  /** 書かれた仕入先・農家の名前 (仕入先マスタに当たれば supplierId も) */
  supplier?: string;
  /** この仕入先の請求書だけで単価を探す */
  supplierId?: string;
  /** 二重線で消した行 (数量 0 と同じ。在庫なし = 次の棚卸表に載せない) */
  struck?: boolean;
  /** 空欄のまま「0 にして確定」した行 (書き忘れのことがあるので、次の棚卸表から外さない。確定を取り消すと空欄に戻る) */
  blankZero?: boolean;
  note?: string;
  countedBy?: string;
  countedAt?: string;
  via?: "screen" | "scan" | "import";
  /** この回に足した行 (手書き・画面で追加)。確定のとき品目マスターに入れる (oneOff を除く) */
  added?: boolean;
  /** その回だけの行 (仕掛品・案件ごとの材料)。品目マスターに入れない */
  oneOff?: boolean;
  /** 以前の棚卸表の「単価区分」(現行・旧) */
  priceClass?: string;
  /**
   * 同じ品目を前回の単価ごとに分けた行 (以前の棚卸表の「旧・新単価: 同じ商品を 2 行に分けて入力」)。
   * prevPrice = 前回のその行の単価、last = いちばん新しい単価の行 (この行だけ仕入・原価表の単価を使う。ほかの行は前回の単価のまま)
   */
  lot?: { prevPrice: number; last: boolean };
}

/** 読み取った 1 行 (AI の答え。反映するまで行は変えない) */
export interface ScanReadRow {
  id: string;
  /** 印刷した行番号 (新しい行は空) */
  code?: string;
  /** 印刷した商品名 (照合の確かめ) または 手書きの商品名 */
  name?: string;
  qty?: number;
  /** 数量の欄に書かれた文字 (「1/2」「半分」など。数にできなければ要確認) */
  qtyText?: string;
  note?: string;
  /** 手書きで足した行の分類 */
  category?: string;
  unit?: string;
  /** 手書きの単価 (税抜) */
  price?: number;
  /** 手書きの仕入先・農家の名前 */
  supplier?: string;
  /** 行に二重線 (取り消し線) が引かれている = 在庫なし */
  struck?: boolean;
  isNew: boolean;
  /** AI が自信をもって読めたか */
  sure: boolean;
  /** AI の注意 (読みにくい・消した跡 など) */
  issue?: string;
}

export interface ScanPage {
  page: number;
  /** 表示用の画像 (storage のキー) */
  imageKey?: string;
  status: "pending" | "read" | "failed" | "noai";
  rows: ScanReadRow[];
  /** 用紙の見出しに書かれた店舗・棚卸日・ページ (確かめ) */
  header?: { store?: string; date?: string; page?: string };
  error?: string;
  readAt?: string;
  provider?: string;
  /** 反映した行の ID */
  applied?: string[];
  /** 読み取りのあとに自動で反映した行の ID (applied の一部) */
  auto?: string[];
  appliedAt?: string;
  appliedBy?: string;
}

export interface StocktakeScan {
  id: string;
  fileName: string;
  ext: string;
  /** 元のファイル (storage のキー) */
  sourceKey: string;
  pages: ScanPage[];
  uploadedBy: string;
  uploadedAt: string;
}

export interface OmittedItem {
  itemId?: string;
  category: StocktakeCategory;
  name: string;
  unit: string;
}

export interface Stocktake {
  date: string;
  storeId: string;
  status: StocktakeStatus;
  lines: StocktakeLine[];
  scans: StocktakeScan[];
  /** 次に使う行番号 */
  seq: number;
  /** 前回が在庫なし (0・二重線) のため、この棚卸表に載せなかった品目 */
  omitted?: OmittedItem[];
  /** import = 以前の棚卸表 (スプレッドシート) の取込 */
  source?: "system" | "import";
  importedFrom?: string;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
  submittedAt?: string;
  submittedBy?: string;
  confirmedAt?: string;
  confirmedBy?: string;
}

/* ------------------------------------------------------------------ */
/* 名前の比べ方                                                          */
/* ------------------------------------------------------------------ */

/** ひらがな → カタカナ */
const toKata = (s: string) => s.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));

/**
 * 照合のキー: 全角・半角 (NFKC)・空白・ひらがなとカタカナ・英字の大小・数字の間の長音や横線の違いをそろえる。
 * 「３０８フリー」「308 フリー」「308フリー」は同じ。後読みの正規表現は使わない (古い iPhone の画面でも読むため)
 */
export function nameKey(s: string | undefined | null): string {
  if (!s) return "";
  return toKata(s.normalize("NFKC"))
    .toLowerCase()
    .replace(/[\s　]+/g, "")
    .replace(/([0-9a-z])[ー‐‑‒–—―−~〜](?=[0-9a-z])/g, "$1-")
    .replace(/[〃]/g, "");
}

/** 文字の 2 文字の組の似ている度合い (0〜1。仕入の明細の候補に使う) */
export function nameSimilarity(a: string, b: string): number {
  const x = nameKey(a);
  const y = nameKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (s: string) => {
    const out = new Map<string, number>();
    if (s.length < 2) out.set(s, 1);
    for (let i = 0; i + 1 < s.length; i++) out.set(s.slice(i, i + 2), (out.get(s.slice(i, i + 2)) ?? 0) + 1);
    return out;
  };
  const gx = grams(x);
  const gy = grams(y);
  let both = 0;
  for (const [g, n] of gx) both += Math.min(n, gy.get(g) ?? 0);
  const total = [...gx.values()].reduce((a2, n) => a2 + n, 0) + [...gy.values()].reduce((a2, n) => a2 + n, 0);
  return total ? (2 * both) / total : 0;
}

/* ------------------------------------------------------------------ */
/* 数・金額                                                              */
/* ------------------------------------------------------------------ */

/** 小数 2 桁にそろえる (浮動小数点の端数を残さない) */
export const round2 = (n: number) => Math.round(n * 100) / 100;

/** 数量の文字 → 数 (全角・カンマ・単位の文字を許す。「1/2」= 0.5。読めなければ undefined、負の数は断る) */
const QTY_UNITS = /(枚|本|個|帖|畳|巻|箱|袋|缶|kg|cs|c\/s|m|部|式|セット|組|ケース|反|束|丁|冊)/gi;

/**
 * 数量の文字 → 数 (0 以上・小数 2 桁)。全角・桁区切り・単位の文字、分数 (「1/2」「½」)、帯分数 (「1 1/2」「1と1/2」)、
 * 「半分」「3半」「3本半」(= 3.5) を読む。負の数・読めない文字は undefined
 */
export function parseQty(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 && v < 1e9 ? round2(v) : undefined;
  if (typeof v !== "string") return undefined;
  // 「2½」は NFKC で「21⁄2」になるので、先に「2 1/2」にする
  const vulgar: Record<string, string> = { "½": " 1/2", "⅓": " 1/3", "⅔": " 2/3", "¼": " 1/4", "¾": " 3/4" };
  const t = v.replace(/[½⅓⅔¼¾]/g, (m) => vulgar[m]).normalize("NFKC").replace(/\u2044/g, "/").replace(/,/g, "").replace(QTY_UNITS, "").trim();
  if (!t) return undefined;
  const ok = (n: number) => (Number.isFinite(n) && n >= 0 && n < 1e9 ? round2(n) : undefined);
  const frac = (a: string, b: string) => (Number(b) ? Number(a) / Number(b) : NaN);
  // 帯分数: 「1 1/2」「1と1/2」(空白を消す前に読む。消すと 11/2 になる)
  const mixed = /^(\d+)\s*(?:と|\s)\s*(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (mixed) return ok(Number(mixed[1]) + frac(mixed[2], mixed[3]));
  const c = t.replace(/\s/g, "");
  const half = /^(\d+(?:\.\d+)?)?(?:と)?半分?$/.exec(c);
  if (half) return ok((half[1] ? Number(half[1]) : 0) + 0.5);
  const f = /^(\d+)\/(\d+)$/.exec(c);
  if (f) return Number(f[2]) ? ok(frac(f[1], f[2])) : undefined;
  if (!/^\d+(\.\d+)?$/.test(c)) return undefined;
  return ok(Number(c));
}

/** 単価の文字 → 数 (円・カンマ・全角。0 以上・小数 2 桁) */
export function parsePrice(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 && v < 1e10 ? round2(v) : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.normalize("NFKC").replace(/[,\s¥\\円@]/g, "").replace(/(?:\(?(?:税抜き?|税別|単価)\)?|-)$/, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n < 1e10 ? round2(n) : undefined;
}

/** 在庫なしの行 (数量 0・二重線)。新しい棚卸表 (集計・Excel・次の棚卸) に載せない */
export const isGoneLine = (l: Pick<StocktakeLine, "qty">): boolean => l.qty === 0;

export const lineAmount = (qty: number | undefined, unitPrice: number | undefined): number => (qty === undefined || unitPrice === undefined ? 0 : round2(qty * unitPrice));

/** 数量の表示 (小数は 2 桁まで) */
export const qtyText = (n: number | undefined): string => (n === undefined ? "" : n.toLocaleString("ja-JP", { maximumFractionDigits: 2 }));

/* ------------------------------------------------------------------ */
/* 棚卸日・行番号                                                        */
/* ------------------------------------------------------------------ */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isStocktakeDate = (v: string | undefined | null): v is string => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** 既定の棚卸日 = 6/30 と 12/31 のうち今日にいちばん近い日 (年 2 回。日付は画面で変えられる) */
export function defaultStocktakeDate(today: string): string {
  const y = Number(today.slice(0, 4));
  const cands = [`${y - 1}-12-31`, `${y}-06-30`, `${y}-12-31`, `${y + 1}-06-30`];
  const t = Date.parse(`${today}T00:00:00Z`);
  return cands.reduce((best, d) => (Math.abs(Date.parse(`${d}T00:00:00Z`) - t) < Math.abs(Date.parse(`${best}T00:00:00Z`) - t) ? d : best), cands[1]);
}

/** 行番号の頭の文字 (店舗の略称の 1 文字目。ほかの店舗と重なれば 2 文字) */
export function codePrefix(storeId: string, stores: Pick<Store, "id" | "name" | "shortName">[]): string {
  const short = (s: Pick<Store, "name" | "shortName">) => (s.shortName || s.name || "").replace(/店$/, "");
  const me = stores.find((s) => s.id === storeId);
  const mine = me ? short(me) : storeId;
  for (let n = 1; n <= Math.max(1, mine.length); n++) {
    const head = mine.slice(0, n);
    if (!stores.some((s) => s.id !== storeId && short(s).slice(0, n) === head)) return head;
  }
  return mine || storeId;
}

export const lineCode = (prefix: string, n: number) => `${prefix}-${String(n).padStart(3, "0")}`;

/** 読み取った行番号 → 番号 (「合-012」「合012」「012」「12」) */
export function codeNumber(code: string | undefined, prefix: string): number | undefined {
  if (!code) return undefined;
  const t = code.normalize("NFKC").replace(/\s/g, "");
  const m = /^(\D*?)-?(\d{1,4})$/.exec(t);
  if (!m) return undefined;
  if (m[1] && !prefix.normalize("NFKC").startsWith(m[1]) && !m[1].startsWith(prefix.normalize("NFKC"))) return undefined;
  const n = Number(m[2]);
  return n > 0 ? n : undefined;
}

export function findLineByCode(st: Pick<Stocktake, "lines">, code: string | undefined, prefix: string): StocktakeLine | undefined {
  const n = codeNumber(code, prefix);
  if (n === undefined) return undefined;
  return st.lines.find((l) => codeNumber(l.code, prefix) === n);
}

/* ------------------------------------------------------------------ */
/* settings の行の読み書き                                                */
/* ------------------------------------------------------------------ */

export const stocktakeId = (date: string, storeId: string) => `${STOCKTAKE_PREFIX}${date}:${storeId}`;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);

function priceRulesOf(v: unknown): PriceRule[] {
  if (!Array.isArray(v)) return [];
  return (v as Partial<PriceRule>[])
    .filter((x) => x && typeof x.key === "string" && x.key.trim())
    .map((x) => ({ key: x.key!, ...(str(x.supplierId) ? { supplierId: x.supplierId } : {}), ...(num(x.per) && x.per! > 0 && x.per !== 1 ? { per: x.per } : {}) }))
    .filter((x) => x.supplierId || x.per);
}

function cleanItem(raw: unknown): StocktakeItem | undefined {
  const x = raw as Partial<StocktakeItem> | null;
  if (!x || typeof x.id !== "string" || typeof x.name !== "string" || typeof x.storeId !== "string") return undefined;
  return {
    id: x.id,
    storeId: x.storeId,
    category: isStocktakeCategory(String(x.category)) ? (x.category as StocktakeCategory) : "その他",
    name: x.name,
    aliases: strs(x.aliases),
    unit: str(x.unit) ?? "",
    materialId: str(x.materialId) || undefined,
    priceKeys: strs(x.priceKeys),
    ...(priceRulesOf(x.priceRules).length ? { priceRules: priceRulesOf(x.priceRules) } : {}),
    supplierId: str(x.supplierId) || undefined,
    order: num(x.order) ?? 0,
    active: x.active !== false,
    note: str(x.note) || undefined,
    createdAt: str(x.createdAt) ?? "",
    createdBy: str(x.createdBy) ?? "",
    updatedAt: str(x.updatedAt),
    updatedBy: str(x.updatedBy),
  };
}

/** 品目マスター (分類の並び → 分類の中の並び) */
export function readStocktakeItems(db: Pick<Database, "settings">): StocktakeItem[] {
  const row = (db.settings ?? []).find((s) => s.id === STOCKTAKE_ITEMS_ID);
  const list = (row?.value as { items?: unknown[] } | undefined)?.items ?? [];
  return list.map(cleanItem).filter((x): x is StocktakeItem => Boolean(x));
}

export function writeStocktakeItems(db: Pick<Database, "settings">, items: StocktakeItem[], userId: string, at: string): void {
  const value = { items };
  const row = db.settings.find((s) => s.id === STOCKTAKE_ITEMS_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id: STOCKTAKE_ITEMS_ID, value, updatedBy: userId, updatedAt: at });
}

const categoryRank = (c: string) => {
  const i = (STOCKTAKE_CATEGORIES as readonly string[]).indexOf(c);
  return i < 0 ? STOCKTAKE_CATEGORIES.length : i;
};

/** 品目の並び (分類 → 分類の中の並び → 名前) */
export function compareItems(a: Pick<StocktakeItem, "category" | "order" | "name">, b: Pick<StocktakeItem, "category" | "order" | "name">): number {
  return categoryRank(a.category) - categoryRank(b.category) || a.order - b.order || a.name.localeCompare(b.name, "ja");
}

/** 行の並び (分類 → 行番号) */
export function compareLines(a: Pick<StocktakeLine, "category" | "code">, b: Pick<StocktakeLine, "category" | "code">): number {
  return categoryRank(a.category) - categoryRank(b.category) || a.code.localeCompare(b.code, "ja", { numeric: true });
}

function cleanLine(raw: unknown): StocktakeLine | undefined {
  const x = raw as Partial<StocktakeLine> | null;
  if (!x || typeof x.id !== "string" || typeof x.name !== "string") return undefined;
  return {
    ...x,
    id: x.id,
    code: str(x.code) ?? "",
    category: isStocktakeCategory(String(x.category)) ? (x.category as StocktakeCategory) : "その他",
    name: x.name,
    unit: str(x.unit) ?? "",
    prevQty: num(x.prevQty),
    qty: num(x.qty),
    unitPrice: num(x.unitPrice),
    manualPrice: num(x.manualPrice),
    writtenPrice: num(x.writtenPrice),
  } as StocktakeLine;
}

function cleanStocktake(raw: unknown): Stocktake | undefined {
  const x = raw as Partial<Stocktake> | null;
  if (!x || !isStocktakeDate(x.date) || typeof x.storeId !== "string") return undefined;
  const status: StocktakeStatus = x.status === "confirmed" || x.status === "reviewing" ? x.status : "counting";
  return {
    ...x,
    date: x.date,
    storeId: x.storeId,
    status,
    lines: (Array.isArray(x.lines) ? x.lines : []).map(cleanLine).filter((l): l is StocktakeLine => Boolean(l)),
    scans: Array.isArray(x.scans) ? (x.scans as StocktakeScan[]).filter((s) => s && typeof s.id === "string" && Array.isArray(s.pages)) : [],
    seq: num(x.seq) ?? 1,
    createdAt: str(x.createdAt) ?? "",
    createdBy: str(x.createdBy) ?? "",
  } as Stocktake;
}

export function readStocktake(db: Pick<Database, "settings">, date: string, storeId: string): Stocktake | undefined {
  const row = (db.settings ?? []).find((s) => s.id === stocktakeId(date, storeId));
  return row ? cleanStocktake(row.value) : undefined;
}

/** すべての棚卸 (新しい棚卸日 → 店舗の並び) */
export function listStocktakes(db: Pick<Database, "settings" | "stores">): Stocktake[] {
  const order = new Map((db.stores ?? []).map((s, i) => [s.id, i]));
  return (db.settings ?? [])
    .filter((s: AppSetting) => s.id.startsWith(STOCKTAKE_PREFIX))
    .map((s) => cleanStocktake(s.value))
    .filter((s): s is Stocktake => Boolean(s))
    .sort((a, b) => b.date.localeCompare(a.date) || (order.get(a.storeId) ?? 99) - (order.get(b.storeId) ?? 99));
}

export function writeStocktake(db: Pick<Database, "settings">, st: Stocktake, userId: string, at: string): void {
  st.updatedAt = at;
  st.updatedBy = userId;
  const id = stocktakeId(st.date, st.storeId);
  const value = JSON.parse(JSON.stringify(st)) as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id, value, updatedBy: userId, updatedAt: at });
}

/** 前回の確定した棚卸 (同じ店舗・その日より前) */
export function previousConfirmed(db: Pick<Database, "settings" | "stores">, storeId: string, before: string): Stocktake | undefined {
  return listStocktakes(db).find((s) => s.storeId === storeId && s.status === "confirmed" && s.date < before);
}

/** その店舗のこの日より後の棚卸があるか (確定の取消しの確かめ) */
export function laterStocktake(db: Pick<Database, "settings" | "stores">, storeId: string, after: string): Stocktake | undefined {
  return listStocktakes(db).find((s) => s.storeId === storeId && s.date > after);
}

/** 店舗の表示名 (略称) */
export function storeLabel(stores: Pick<Store, "id" | "name" | "shortName">[], id: string): string {
  const s = stores.find((x) => x.id === id);
  return s ? s.shortName || s.name : id;
}
