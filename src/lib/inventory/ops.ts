import type { Database } from "@/lib/db/types";
import {
  codeNumber,
  codePrefix,
  compareItems,
  compareLines,
  findLineByCode,
  isStocktakeCategory,
  isStocktakeDate,
  laterStocktake,
  lineCode,
  nameKey,
  ONE_OFF_CATEGORY,
  previousConfirmed,
  readStocktake,
  readStocktakeItems,
  round2,
  storeLabel,
  writeStocktake,
  writeStocktakeItems,
  type OmittedItem,
  type ScanPage,
  type ScanReadRow,
  type Stocktake,
  type StocktakeCategory,
  type StocktakeItem,
  type StocktakeLine,
} from "./model";
import { buildPriceIndex, purchasePrice, resolvePrice, type PriceDb, type PriceIndex } from "./price";
import { companyKey, nameScore } from "@/lib/bills/inbox";
import { stocktakeItemId } from "./item-id";

/**
 * 棚卸の操作 (db を書き換える。Server Action の mutate の中で呼ぶ)。断るときは StocktakeError (画面にそのまま出す文)
 */

export class StocktakeError extends Error {}

type Db = PriceDb;

const slash = (d: string) => d.replaceAll("-", "/");

let lineSeq = 0;
const newLineId = (at: string) => `stl_${Date.parse(at).toString(36)}${(lineSeq++ % 1296).toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 6)}`;
function mustEditCounts(st: Stocktake, manage: boolean) {
  if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は変更できません (変えるときは本部で「確定を取り消す」)。");
  if (st.status === "reviewing" && !manage) throw new StocktakeError("記入を終えた棚卸です。直すときは本部に「記入に戻す」を頼んでください。");
}

/* ------------------------------------------------------------------ */
/* 開始・前回数量                                                        */
/* ------------------------------------------------------------------ */

interface PrevLot {
  itemId?: string;
  name: string;
  category: StocktakeCategory;
  unit: string;
  qty: number;
  price?: number;
  supplier?: string;
  supplierId?: string;
  /** 空欄のまま 0 にした行を含む (書き忘れのことがあるので、棚卸表から外さない) */
  blank?: boolean;
}

/** 前回の確定した棚卸の行を 品目 × 仕入先 × 単価 ごとにまとめる (旧・新単価の行を分けたまま引き継ぐ) */
function prevLots(prev: Stocktake | undefined): Map<string, PrevLot[]> {
  const out = new Map<string, PrevLot[]>();
  if (!prev) return out;
  for (const l of prev.lines) {
    if (l.oneOff) continue;
    const key = l.itemId ?? `name:${l.category}|${nameKey(l.name)}`;
    const list = out.get(key) ?? [];
    const same = list.find((x) => x.price === l.unitPrice && nameKey(x.supplier) === nameKey(l.supplier));
    if (same) {
      same.qty = round2(same.qty + (l.qty ?? 0));
      if (l.blankZero) same.blank = true;
    } else list.push({ itemId: l.itemId, name: l.name, category: l.category, unit: l.unit, qty: l.qty ?? 0, price: l.unitPrice, ...(l.supplier ? { supplier: l.supplier } : {}), ...(l.supplierId ? { supplierId: l.supplierId } : {}), ...(l.blankZero ? { blank: true } : {}) });
    out.set(key, list);
  }
  return out;
}

/**
 * 品目の行 (前回の単価・仕入先が 2 つ以上なら、その単価・仕入先ごとの行)。前回 0 (在庫なし・二重線) の単価の行は出さない。
 * すべて 0 なら 1 行 (呼ぶ側が、前回のあとに仕入れのあった品目だけを載せる)
 */
function linesForItem(item: Pick<StocktakeItem, "id" | "category" | "name" | "unit">, lots: PrevLot[] | undefined): Omit<StocktakeLine, "id" | "code">[] {
  const base = { itemId: item.id, category: item.category, name: item.name, unit: item.unit };
  if (!lots?.length) return [{ ...base }];
  const live = lots.filter((x) => x.qty > 0);
  if (!live.length) return [{ ...base, prevQty: 0 }];
  const supplierOf = (x: PrevLot) => ({ ...(x.supplier ? { supplier: x.supplier } : {}), ...(x.supplierId ? { supplierId: x.supplierId } : {}) });
  // 仕入先ごとの行 (仕入先の書かれた行) はそのまま分けて引き継ぐ。ほかは単価ごと
  const bySupplier = live.filter((x) => x.supplier);
  const rest = live.filter((x) => !x.supplier);
  const out: Omit<StocktakeLine, "id" | "code">[] = [];
  const priced = rest.filter((x) => x.price !== undefined);
  if (rest.length && priced.length <= 1) out.push({ ...base, prevQty: round2(rest.reduce((s, x) => s + x.qty, 0)) });
  else if (rest.length) {
    const last = priced[priced.length - 1];
    const unpricedQty = round2(rest.filter((x) => x.price === undefined).reduce((s, x) => s + x.qty, 0));
    for (const x of priced) out.push({ ...base, prevQty: x === last ? round2(x.qty + unpricedQty) : x.qty, lot: { prevPrice: x.price!, last: x === last } });
  }
  const names = [...new Set(bySupplier.map((x) => nameKey(x.supplier)))];
  for (const n of names) {
    const own = bySupplier.filter((x) => nameKey(x.supplier) === n);
    const ownPriced = own.filter((x) => x.price !== undefined);
    if (ownPriced.length <= 1) out.push({ ...base, ...supplierOf(own[0]), prevQty: round2(own.reduce((s, x) => s + x.qty, 0)) });
    else ownPriced.forEach((x, i) => out.push({ ...base, ...supplierOf(x), prevQty: x.qty, lot: { prevPrice: x.price!, last: i === ownPriced.length - 1 } }));
  }
  return out;
}

/** 前回のあとに仕入れのあった品目か (前回 0 の品目を棚卸表に載せるかの判定。同じ名前・覚えた明細) */
function restockedSince(idx: PriceIndex, item: StocktakeItem | undefined, name: string, since: string | undefined): boolean {
  const hit = purchasePrice(idx, { name }, item);
  return Boolean(hit && (!since || hit.date > since));
}

/** 棚卸を始める (品目マスターの行 + 前回数量。本部スタッフ・管理者) */
export function startStocktake(db: Db, p: { date: string; storeId: string; userId: string; at: string }): Stocktake {
  if (!isStocktakeDate(p.date)) throw new StocktakeError("棚卸日を YYYY-MM-DD の形で選んでください。");
  if (!db.stores.some((s) => s.id === p.storeId)) throw new StocktakeError("店舗を選んでください。");
  if (readStocktake(db, p.date, p.storeId)) throw new StocktakeError(`${storeLabel(db.stores, p.storeId)} の ${slash(p.date)} の棚卸はもう始めています。`);
  const later = laterStocktake(db, p.storeId, p.date);
  if (later) throw new StocktakeError(`${storeLabel(db.stores, p.storeId)} には ${slash(later.date)} の棚卸があります。それより前の日付の棚卸は始められません。`);
  const prefix = codePrefix(p.storeId, db.stores);
  const prev = previousConfirmed(db, p.storeId, p.date);
  const lots = prevLots(prev);
  const idx = buildPriceIndex(db, p.date);
  // 前回が 0 (在庫なし・二重線) の品目は載せない。前回載せなかった品目も、そのあと仕入れがなければ載せない
  const wasOmitted = new Set((prev?.omitted ?? []).map((o) => o.itemId ?? `name:${o.category}|${nameKey(o.name)}`));
  const omitted: OmittedItem[] = [];
  const isOut = (key: string, list: PrevLot[] | undefined, item: StocktakeItem | undefined, name: string): boolean => {
    const none = list?.length ? list.every((x) => x.qty <= 0 && !x.blank) : wasOmitted.has(key) || Boolean(item && wasOmitted.has(item.id));
    return none && !restockedSince(idx, item, name, prev?.date);
  };
  const items = readStocktakeItems(db).filter((x) => x.storeId === p.storeId && x.active).sort(compareItems);
  const drafts: Omit<StocktakeLine, "id" | "code">[] = [];
  const used = new Set<string>();
  for (const it of items) {
    const key = lots.has(it.id) ? it.id : `name:${it.category}|${nameKey(it.name)}`;
    used.add(key);
    if (isOut(key, lots.get(key), it, it.name)) {
      omitted.push({ itemId: it.id, category: it.category, name: it.name, unit: it.unit });
      continue;
    }
    drafts.push(...linesForItem(it, lots.get(key)));
  }
  // 品目マスターにない前回の行 (マスターを作る前の棚卸など) も引き継ぐ
  const knownIds = new Set(readStocktakeItems(db).filter((x) => x.storeId === p.storeId).map((x) => x.id));
  for (const [key, list] of lots) {
    const l = list[0];
    // 品目マスターにある品目は上で作った (使わないにした品目は出さない)
    if (used.has(key) || (l.itemId && knownIds.has(l.itemId))) continue;
    if (isOut(key, list, undefined, l.name)) {
      omitted.push({ ...(l.itemId ? { itemId: l.itemId } : {}), category: l.category, name: l.name, unit: l.unit });
      continue;
    }
    drafts.push(...linesForItem({ id: l.itemId ?? "", category: l.category, name: l.name, unit: l.unit }, list).map((d) => ({ ...d, itemId: l.itemId })));
  }
  if (!drafts.length) throw new StocktakeError(`${storeLabel(db.stores, p.storeId)} の品目がありません。先に「品目」で品目を登録するか、以前の棚卸表を取り込んでください。`);
  const ordered = drafts.map((d, i) => ({ d, i })).sort((a, b) => compareLines({ category: a.d.category, code: "" }, { category: b.d.category, code: "" }) || a.i - b.i);
  const lines: StocktakeLine[] = ordered.map(({ d }, i) => {
    const l: StocktakeLine = { ...d, id: newLineId(p.at), code: lineCode(prefix, i + 1) };
    if (!l.itemId) delete l.itemId;
    if (l.prevQty === undefined) delete l.prevQty;
    return l;
  });
  const st: Stocktake = { date: p.date, storeId: p.storeId, status: "counting", lines, scans: [], seq: lines.length + 1, source: "system", ...(omitted.length ? { omitted } : {}), createdAt: p.at, createdBy: p.userId };
  writeStocktake(db, st, p.userId, p.at);
  return st;
}

/** 前回数量を読み直す (以前の棚卸表をあとから取り込んだときなど。記入した数量は変えない) */
export function refreshPrevQty(db: Db, st: Stocktake, userId: string, at: string): number {
  if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は変更できません。");
  const lots = prevLots(previousConfirmed(db, st.storeId, st.date));
  let changed = 0;
  const byItem = new Map<string, StocktakeLine[]>();
  for (const l of st.lines) {
    const key = l.itemId && lots.has(l.itemId) ? l.itemId : `name:${l.category}|${nameKey(l.name)}`;
    byItem.set(key, [...(byItem.get(key) ?? []), l]);
  }
  for (const [key, ls] of byItem) {
    const list = lots.get(key);
    const total = list ? round2(list.reduce((s, x) => s + x.qty, 0)) : undefined;
    // 単価ごとの行はそれぞれ・ほかは品目の合計を最初の行に
    ls.forEach((l, i) => {
      const mine = l.supplier ? list?.filter((x) => nameKey(x.supplier) === nameKey(l.supplier)) : undefined;
      const lot = l.lot && (mine ?? list)?.find((x) => x.price === l.lot!.prevPrice);
      const v = l.lot ? lot?.qty : mine ? (mine.length ? round2(mine.reduce((s, x) => s + x.qty, 0)) : undefined) : i === 0 ? total : undefined;
      if (l.added && !l.itemId) return;
      if (v !== l.prevQty) {
        if (v === undefined) delete l.prevQty;
        else l.prevQty = v;
        changed++;
      }
    });
  }
  if (changed) writeStocktake(db, st, userId, at);
  return changed;
}

/* ------------------------------------------------------------------ */
/* 記入                                                                  */
/* ------------------------------------------------------------------ */

export interface CountEntry {
  lineId: string;
  /** null = 空欄にする */
  qty: number | null;
  note?: string;
  /** 画面を開いたときの値 (ほかの人が先に直していたら上書きしない) */
  origQty?: number | null;
  origNote?: string;
}

/** 数量・備考の保存。ほかの人が先に直した行は上書きせずに返す */
export function saveCounts(st: Stocktake, entries: CountEntry[], p: { userId: string; at: string; manage: boolean; via?: "screen" | "scan" }): { changed: number; conflicts: StocktakeLine[] } {
  mustEditCounts(st, p.manage);
  let changed = 0;
  const conflicts: StocktakeLine[] = [];
  for (const e of entries) {
    const l = st.lines.find((x) => x.id === e.lineId);
    if (!l) continue;
    const nextQty = e.qty === null ? undefined : e.qty;
    const nextNote = e.note === undefined ? l.note : e.note.trim() || undefined;
    if (nextQty === l.qty && nextNote === l.note) continue;
    const origQty = e.origQty === null ? undefined : e.origQty;
    if ((e.origQty !== undefined && origQty !== l.qty && nextQty !== l.qty) || (e.origNote !== undefined && (e.origNote || undefined) !== l.note && nextNote !== l.note)) {
      conflicts.push(l);
      continue;
    }
    if (nextQty === undefined) delete l.qty;
    else l.qty = nextQty;
    if (nextNote === undefined) delete l.note;
    else l.note = nextNote;
    if (nextQty !== 0) delete l.struck;
    l.countedBy = p.userId;
    l.countedAt = p.at;
    l.via = p.via ?? "screen";
    changed++;
  }
  return { changed, conflicts };
}

/** 品目マスターの品目 (店舗・分類・名前) */
function masterItemFor(db: Pick<Database, "settings">, storeId: string, category: StocktakeCategory, name: string): StocktakeItem | undefined {
  const k = nameKey(name);
  return readStocktakeItems(db).find((x) => x.storeId === storeId && x.category === category && (nameKey(x.name) === k || x.aliases.some((a) => nameKey(a) === k)));
}

export interface NewLineInput {
  category: string;
  name: string;
  unit?: string;
  qty?: number;
  note?: string;
  /** 書かれた単価 (税抜) */
  price?: number;
  /** 書かれた仕入先・農家の名前 */
  supplier?: string;
  /** 今回だけの行 (仕掛品・案件ごとの材料) */
  oneOff?: boolean;
  /** 同じ品目でも行を足す (単価を分けるとき。本部スタッフ・管理者) */
  allowSame?: boolean;
  via?: "screen" | "scan";
}

type LineDb = Pick<Database, "settings" | "stores"> & Partial<Pick<Database, "suppliers">>;

/** 書かれた名前の仕入先 (仕入先マスタに 1 社だけ当たるとき。農家の名前などは当たらない) */
export function supplierByName(db: Partial<Pick<Database, "suppliers">>, text: string | undefined): { id: string; name: string } | undefined {
  if (!text || companyKey(text).length < 2) return undefined;
  const scored = (db.suppliers ?? []).map((s) => ({ id: s.id, name: s.name, score: nameScore(text, s.name) })).filter((x) => x.score >= 0.85).sort((a, b) => b.score - a.score);
  if (!scored.length || (scored[1] && scored[1].score === scored[0].score)) return undefined;
  return { id: scored[0].id, name: scored[0].name };
}

/**
 * 商品名と仕入先の組: 仕入先マスタの会社 → その仕入先の行。農家の名前など (マスタにない) で畳材料なら、
 * いまの棚卸表の書き方「やすらぎ　山内」のとおり商品名のうしろに付ける (同じ商品名でも農家ごとに 1 行・単価も別)
 */
export function productOf(db: LineDb, category: StocktakeCategory, name: string, supplier: string | undefined): { name: string; supplier?: string; supplierId?: string } {
  const sup = supplier?.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!sup) return { name };
  const known = supplierByName(db, sup);
  if (known) return { name, supplier: known.name, supplierId: known.id };
  if (category === "畳材料") return { name: nameKey(name).includes(nameKey(sup)) ? name : `${name}　${sup}` };
  return { name, supplier: sup };
}

/** 行を足す (表にない品目の手書き・画面での追加) */
export function addLine(db: LineDb, st: Stocktake, input: NewLineInput, p: { userId: string; at: string; manage: boolean }): StocktakeLine {
  mustEditCounts(st, p.manage);
  const written = input.name.trim().replace(/[ \t]+/g, " ");
  if (!written) throw new StocktakeError("商品名を入れてください。");
  const category: StocktakeCategory = isStocktakeCategory(input.category) ? input.category : "その他";
  const prod = productOf(db, category, written, input.supplier);
  const name = prod.name;
  if (name.length > 80) throw new StocktakeError("商品名は 80 文字までにしてください。");
  const oneOff = input.oneOff || category === ONE_OFF_CATEGORY;
  const item = oneOff ? undefined : masterItemFor(db, st.storeId, category, name);
  const same = st.lines.find((l) => l.category === category && (nameKey(l.name) === nameKey(name) || (item && l.itemId === item.id)) && nameKey(l.supplier) === nameKey(prod.supplier));
  if (same && !input.allowSame) throw new StocktakeError(`「${name}」の行はもうあります (${same.code})。その行に数量を入れてください。`);
  const prefix = codePrefix(st.storeId, db.stores);
  const used = new Set(st.lines.map((l) => codeNumber(l.code, prefix)));
  while (used.has(st.seq)) st.seq++;
  const line: StocktakeLine = {
    id: newLineId(p.at),
    code: lineCode(prefix, st.seq),
    category,
    name: item ? item.name : name,
    unit: (input.unit ?? item?.unit ?? "").trim().slice(0, 10),
    added: true,
    via: input.via ?? "screen",
  };
  st.seq++;
  if (item) line.itemId = item.id;
  if (oneOff) line.oneOff = true;
  if (prod.supplier) line.supplier = prod.supplier;
  if (prod.supplierId) line.supplierId = prod.supplierId;
  if (input.price !== undefined) line.writtenPrice = round2(input.price);
  if (input.qty !== undefined) {
    line.qty = input.qty;
    line.countedBy = p.userId;
    line.countedAt = p.at;
  }
  if (input.note?.trim()) line.note = input.note.trim();
  // 前回が在庫なしで載せなかった品目を書き足したら、載せていない一覧から外す
  if (st.omitted) st.omitted = st.omitted.filter((o) => !(o.category === category && (nameKey(o.name) === nameKey(line.name) || (o.itemId && o.itemId === line.itemId))));
  st.lines.push(line);
  st.lines.sort(compareLines);
  return line;
}

/** 足した行を外す (記入中・確認中だけ。印刷した行は外さず 0 か空欄にする) */
export function removeLine(st: Stocktake, lineId: string, manage: boolean): StocktakeLine {
  mustEditCounts(st, manage);
  const l = st.lines.find((x) => x.id === lineId);
  if (!l) throw new StocktakeError("行が見つかりません。");
  if (!l.added) throw new StocktakeError("品目マスターの行は外せません (在庫がなければ 0 を入れてください。今後使わない品目は「品目」で使わないにします)。");
  st.lines = st.lines.filter((x) => x.id !== lineId);
  // 品目の一覧にある品目 (前回が在庫なしで載せなかった品目を書き足した行) は、載せていない一覧に戻す
  if (l.itemId && !l.oneOff && !st.lines.some((x) => x.itemId === l.itemId)) st.omitted = [...(st.omitted ?? []), { itemId: l.itemId, category: l.category, name: l.name, unit: l.unit }];
  return l;
}

/* ------------------------------------------------------------------ */
/* 撮影・スキャンの読み取りの反映                                         */
/* ------------------------------------------------------------------ */

export interface ScanApplyResult {
  applied: { row: ScanReadRow; line: StocktakeLine; added: boolean }[];
  skipped: { row: ScanReadRow; reason: string }[];
}

export type ScanRowEdit = Partial<Pick<ScanReadRow, "code" | "name" | "qty" | "note" | "category" | "unit" | "price" | "supplier">>;

/** 手書きの行と同じ商品 (同じ分類・名前・仕入先) の行。分類が読めていなければ名前だけで 1 行に決まるとき */
export function sameProductLine(db: LineDb, st: Pick<Stocktake, "lines" | "storeId">, row: Pick<ScanReadRow, "name" | "category" | "supplier">): StocktakeLine | undefined {
  if (!row.name) return undefined;
  const cat = row.category && isStocktakeCategory(row.category) ? row.category : undefined;
  const prod = productOf(db, cat ?? "その他", row.name.trim().replace(/[ \t]+/g, " "), row.supplier);
  const item = cat ? masterItemFor(db, st.storeId, cat, prod.name) : undefined;
  const list = st.lines.filter((l) => (!cat || l.category === cat) && (nameKey(l.name) === nameKey(prod.name) || (item && l.itemId === item.id)) && (!prod.supplier || nameKey(l.supplier) === nameKey(prod.supplier)));
  return cat || list.length === 1 ? list.find((l) => l.qty === undefined) ?? list[0] : undefined;
}

/**
 * 読み取った行を棚卸の行に反映する (選んだ行だけ。edits = 確認の画面で直した値)。
 * 行番号の行 → その行の数量・単価・備考 (二重線 = 0)。手で足した行 → 同じ商品の未記入の行があればその行、単価が違えば別の行、なければ新しい行
 */
export function applyScanRows(db: LineDb, st: Stocktake, scanId: string, page: number, rowIds: string[], edits: Map<string, ScanRowEdit>, p: { userId: string; at: string; manage: boolean; auto?: boolean }): ScanApplyResult {
  mustEditCounts(st, p.manage);
  const scan = st.scans.find((s) => s.id === scanId);
  const pg = scan?.pages.find((x) => x.page === page);
  if (!scan || !pg) throw new StocktakeError("読み取ったページが見つかりません。");
  const prefix = codePrefix(st.storeId, db.stores);
  const out: ScanApplyResult = { applied: [], skipped: [] };
  const want = new Set(rowIds);
  for (const raw of pg.rows) {
    if (!want.has(raw.id)) continue;
    const edit = Object.fromEntries(Object.entries(edits.get(raw.id) ?? {}).filter(([, v]) => v !== undefined)) as ScanRowEdit;
    const row: ScanReadRow = { ...raw, ...edit };
    if (row.struck && row.qty === undefined) row.qty = 0;
    if (row.qty === undefined && !row.note && row.price === undefined) {
      out.skipped.push({ row, reason: "数量が読めていません" });
      continue;
    }
    let line = row.code ? findLineByCode(st, row.code, prefix) : undefined;
    if (row.code && !line && !row.name) {
      out.skipped.push({ row, reason: `行番号 ${row.code} の行がありません` });
      continue;
    }
    let added = false;
    if (!line && row.name) {
      const same = sameProductLine(db, st, row);
      const otherPrice = same && row.price !== undefined && same.qty !== undefined && same.writtenPrice !== row.price;
      if (same && !otherPrice && same.qty !== undefined && same.qty !== row.qty) {
        out.skipped.push({ row, reason: `同じ商品名の行 ${same.code} に数量 ${same.qty} が入っています (足した数にするときは ${same.code} の行を直してください。単価の違う品なら単価を入れて反映してください)` });
        continue;
      }
      if (same && !otherPrice) line = same;
      else {
        line = addLine(db, st, { category: row.category && isStocktakeCategory(row.category) ? row.category : "その他", name: row.name, unit: row.unit, qty: row.qty, note: row.note, price: row.price, supplier: row.supplier, allowSame: Boolean(same), via: "scan" }, p);
        added = true;
      }
    }
    if (!line) {
      out.skipped.push({ row, reason: "行番号も商品名も読めていません" });
      continue;
    }
    if (!added) {
      if (row.qty !== undefined) line.qty = row.qty;
      if (row.struck && row.qty === 0) line.struck = true;
      else if (row.qty !== undefined) delete line.struck;
      if (row.price !== undefined) line.writtenPrice = row.price;
      if (row.note) line.note = row.note;
      line.countedBy = p.userId;
      line.countedAt = p.at;
      line.via = "scan";
    }
    out.applied.push({ row, line, added });
  }
  const ids = out.applied.map((a) => a.row.id);
  pg.applied = [...new Set([...(pg.applied ?? []), ...ids])];
  if (p.auto) pg.auto = [...new Set([...(pg.auto ?? []), ...ids])];
  pg.appliedAt = p.at;
  pg.appliedBy = p.userId;
  return out;
}

/**
 * 読み取りのあとに自動で反映してよい行: はっきり読めた (sure) 印刷の行で、まだ数量が入っていないか、入っている数量と同じもの。
 * 手書きで足した行 (名前が品目の一覧に残る)・要確認の行・ほかの数量が入っている行は、人が確かめて反映する
 */
export function autoScanRows(st: Stocktake, pg: Pick<ScanPage, "rows" | "applied">, prefix: string): string[] {
  const done = new Set(pg.applied ?? []);
  return pg.rows
    .filter((r) => {
      if (done.has(r.id) || r.isNew || !r.sure || r.qty === undefined || !r.code) return false;
      const line = findLineByCode(st, r.code, prefix);
      return Boolean(line) && (line!.qty === undefined || line!.qty === r.qty) && (r.price === undefined || line!.writtenPrice === undefined || line!.writtenPrice === r.price);
    })
    .map((r) => r.id);
}

/** まだ反映していない読み取りの行の数 (確定の前の確かめ) */
export const pendingScanRows = (st: Pick<Stocktake, "scans">): number => st.scans.reduce((n, s) => n + s.pages.reduce((m, p) => m + (p.status === "read" ? p.rows.filter((r) => !(p.applied ?? []).includes(r.id)).length : 0), 0), 0);

/* ------------------------------------------------------------------ */
/* 記入を終える・確認・確定                                              */
/* ------------------------------------------------------------------ */

export function submitStocktake(st: Stocktake, userId: string, at: string): void {
  if (st.status !== "counting") throw new StocktakeError("記入中の棚卸ではありません。");
  st.status = "reviewing";
  st.submittedAt = at;
  st.submittedBy = userId;
}

export function backToCounting(st: Stocktake): void {
  if (st.status !== "reviewing") throw new StocktakeError("確認中の棚卸ではありません。");
  st.status = "counting";
}

/** 単価を手で直す (undefined = 自動に戻す) */
export function setManualPrice(st: Stocktake, lineId: string, price: number | undefined, userId: string): StocktakeLine {
  if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は変更できません。");
  const l = st.lines.find((x) => x.id === lineId);
  if (!l) throw new StocktakeError("行が見つかりません。");
  if (price === undefined) {
    delete l.manualPrice;
    delete l.manualBy;
  } else {
    l.manualPrice = round2(price);
    l.manualBy = userId;
  }
  return l;
}

export interface ConfirmCheck {
  missing: StocktakeLine[];
  unpriced: StocktakeLine[];
}

/** 確定の前の確かめ (未記入の行・単価の決まらない行) */
export function confirmChecks(db: Db, st: Stocktake): ConfirmCheck {
  const idx = buildPriceIndex(db, st.date);
  const items = new Map(readStocktakeItems(db).map((x) => [x.id, x]));
  const missing = st.lines.filter((l) => l.qty === undefined);
  const unpriced = st.lines.filter((l) => (l.qty ?? 0) > 0 && !resolvePrice(idx, st.storeId, l, l.itemId ? items.get(l.itemId) : undefined));
  return { missing, unpriced };
}

/**
 * 確定 (本部スタッフ・管理者): 単価と出どころを行に写し、手で足した品目を品目マスターに足す。
 * blankAsZero = 未記入の行を 0 にする (しないときは未記入の行があれば断る)
 */
export function confirmStocktake(db: Db, st: Stocktake, p: { userId: string; at: string; blankAsZero: boolean }): { added: StocktakeItem[]; zeroed: number } {
  if (st.status === "confirmed") throw new StocktakeError("もう確定しています。");
  const { missing, unpriced } = confirmChecks(db, st);
  if (missing.length && !p.blankAsZero) throw new StocktakeError(`数量の入っていない行が ${missing.length} 行あります (${missing.slice(0, 5).map((l) => l.code).join("・")}${missing.length > 5 ? " ほか" : ""})。数量を入れるか「未記入の行を 0 にして確定する」を選んでください。`);
  if (unpriced.length) throw new StocktakeError(`単価の決まらない行が ${unpriced.length} 行あります (${unpriced.slice(0, 5).map((l) => `${l.code} ${l.name}`).join("・")}${unpriced.length > 5 ? " ほか" : ""})。「単価」のタブで単価を入れてください。`);
  const idx = buildPriceIndex(db, st.date);
  const items = readStocktakeItems(db);
  const byId = new Map(items.map((x) => [x.id, x]));
  let zeroed = 0;
  for (const l of st.lines) {
    if (l.qty === undefined) {
      l.qty = 0;
      l.blankZero = true;
      zeroed++;
    }
    const r = resolvePrice(idx, st.storeId, l, l.itemId ? byId.get(l.itemId) : undefined);
    if (r) {
      l.unitPrice = r.unitPrice;
      l.price = r.price;
    } else {
      delete l.unitPrice;
      delete l.price;
    }
  }
  // 手で足した品目 (今回だけの行を除く) を品目マスターに足す
  const added: StocktakeItem[] = [];
  let itemsChanged = false;
  for (const l of st.lines) {
    if (!l.added || l.oneOff || l.itemId) continue;
    const existing = items.find((x) => x.storeId === st.storeId && x.category === l.category && (nameKey(x.name) === nameKey(l.name) || x.aliases.some((a) => nameKey(a) === nameKey(l.name))));
    if (existing) {
      l.itemId = existing.id;
      continue;
    }
    const order = Math.max(0, ...items.filter((x) => x.storeId === st.storeId && x.category === l.category).map((x) => x.order)) + 10;
    const item: StocktakeItem = { id: stocktakeItemId(st.storeId, l.category, l.name), storeId: st.storeId, category: l.category, name: l.name, aliases: [], unit: l.unit, priceKeys: [], order, active: true, note: `${slash(st.date)} の棚卸で追加`, createdAt: p.at, createdBy: p.userId };
    if (byId.has(item.id)) {
      const it = byId.get(item.id)!;
      if (!it.active) {
        it.active = true;
        itemsChanged = true;
      }
      l.itemId = it.id;
      continue;
    }
    items.push(item);
    byId.set(item.id, item);
    added.push(item);
    l.itemId = item.id;
  }
  if (added.length || itemsChanged) writeStocktakeItems(db, items, p.userId, p.at);
  st.status = "confirmed";
  st.confirmedAt = p.at;
  st.confirmedBy = p.userId;
  return { added, zeroed };
}

/** 確定を取り消す (その店舗のあとの棚卸がないときだけ。単価は自動の計算に戻す) */
export function unconfirmStocktake(db: Pick<Database, "settings" | "stores">, st: Stocktake): void {
  if (st.status !== "confirmed") throw new StocktakeError("確定していません。");
  if (st.source === "import") throw new StocktakeError("以前の棚卸表から取り込んだ棚卸は取り消せません (直すときは棚卸表を直して取り込み直してください)。");
  const later = laterStocktake(db, st.storeId, st.date);
  if (later) throw new StocktakeError(`${slash(later.date)} の棚卸があるため取り消せません (前回数量に使っています)。`);
  for (const l of st.lines) {
    delete l.unitPrice;
    delete l.price;
    // 空欄のまま 0 にした行は空欄に戻す
    if (l.blankZero) {
      delete l.qty;
      delete l.blankZero;
    }
  }
  st.status = "reviewing";
  delete st.confirmedAt;
  delete st.confirmedBy;
}

/** 棚卸を消す (記入中・確認中だけ。間違えて始めたとき) */
export function deleteStocktake(db: Pick<Database, "settings">, st: Stocktake): string[] {
  if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は消せません。");
  const id = `stocktake:${st.date}:${st.storeId}`;
  const i = db.settings.findIndex((s) => s.id === id);
  if (i >= 0) db.settings.splice(i, 1);
  return st.scans.flatMap((s) => [s.sourceKey, ...s.pages.map((p) => p.imageKey ?? "")].filter(Boolean));
}

/* ------------------------------------------------------------------ */
/* 品目マスター                                                          */
/* ------------------------------------------------------------------ */

export interface ItemInput {
  storeId: string;
  category: string;
  name: string;
  unit?: string;
  aliases?: string[];
  materialId?: string;
  supplierId?: string;
  order?: number;
  active?: boolean;
  note?: string;
}

const cleanList = (list: string[] | undefined) => [...new Set((list ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 30);

export function saveItem(db: Db, id: string | undefined, input: ItemInput, userId: string, at: string): { item: StocktakeItem; before?: StocktakeItem } {
  const items = readStocktakeItems(db);
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name) throw new StocktakeError("商品名を入れてください。");
  if (!db.stores.some((s) => s.id === input.storeId)) throw new StocktakeError("店舗を選んでください。");
  if (!isStocktakeCategory(input.category)) throw new StocktakeError("分類を選んでください。");
  if (input.materialId && !db.materials.some((m) => m.id === input.materialId)) throw new StocktakeError("原価表の材料が見つかりません。");
  if (input.supplierId && !db.suppliers.some((s) => s.id === input.supplierId)) throw new StocktakeError("仕入先が見つかりません。");
  const dup = items.find((x) => x.id !== id && x.storeId === input.storeId && x.category === input.category && (nameKey(x.name) === nameKey(name) || x.aliases.some((a) => nameKey(a) === nameKey(name))));
  if (dup) throw new StocktakeError(`同じ店舗・分類に「${dup.name}」があります。`);
  const aliases = cleanList(input.aliases).filter((a) => nameKey(a) !== nameKey(name));
  if (id) {
    const cur = items.find((x) => x.id === id);
    if (!cur) throw new StocktakeError("品目が見つかりません。");
    const before = { ...cur, aliases: [...cur.aliases], priceKeys: [...cur.priceKeys] };
    // 名前を変えたら前の名前を別表記に残す (以前の棚卸・仕入の明細の照合のため)
    if (nameKey(cur.name) !== nameKey(name) && !aliases.some((a) => nameKey(a) === nameKey(cur.name))) aliases.push(cur.name);
    Object.assign(cur, { storeId: input.storeId, category: input.category, name, unit: (input.unit ?? "").trim().slice(0, 10), aliases, materialId: input.materialId || undefined, supplierId: input.supplierId || undefined, order: input.order ?? cur.order, active: input.active ?? cur.active, note: input.note?.trim() || undefined, updatedAt: at, updatedBy: userId });
    writeStocktakeItems(db, items, userId, at);
    return { item: cur, before };
  }
  const order = input.order ?? Math.max(0, ...items.filter((x) => x.storeId === input.storeId && x.category === input.category).map((x) => x.order)) + 10;
  let newId = stocktakeItemId(input.storeId, input.category, name);
  if (items.some((x) => x.id === newId)) newId = `${newId}_${Date.parse(at).toString(36)}`;
  const item: StocktakeItem = { id: newId, storeId: input.storeId, category: input.category, name, aliases, unit: (input.unit ?? "").trim().slice(0, 10), materialId: input.materialId || undefined, supplierId: input.supplierId || undefined, priceKeys: [], order, active: input.active ?? true, note: input.note?.trim() || undefined, createdAt: at, createdBy: userId };
  items.push(item);
  writeStocktakeItems(db, items, userId, at);
  return { item };
}

/**
 * 仕入の明細の名前を品目に覚える (次から自動で単価が決まる)。
 * 行が品目マスターにない (手で足した) ときは品目マスターに足してから覚える
 */
export function rememberPriceKey(db: Db, st: Stocktake, lineId: string, key: string, userId: string, at: string, rule: { supplierId?: string; per?: number } = {}): StocktakeItem {
  const l = st.lines.find((x) => x.id === lineId);
  if (!l) throw new StocktakeError("行が見つかりません。");
  if (l.oneOff) throw new StocktakeError("今回だけの行 (仕掛品など) には覚えられません。単価を手で入れてください。");
  const k = key.trim();
  if (!k) throw new StocktakeError("仕入の明細を選んでください。");
  let items = readStocktakeItems(db);
  let item = l.itemId ? items.find((x) => x.id === l.itemId) : undefined;
  if (!item) {
    item = saveItem(db, undefined, { storeId: st.storeId, category: l.category, name: l.name, unit: l.unit }, userId, at).item;
    items = readStocktakeItems(db);
    item = items.find((x) => x.id === item!.id)!;
    l.itemId = item.id;
  }
  if (!item.priceKeys.some((x) => nameKey(x) === nameKey(k))) item.priceKeys.push(k);
  if (rule.supplierId && !db.suppliers.some((s) => s.id === rule.supplierId)) throw new StocktakeError("仕入先が見つかりません。");
  if (rule.per !== undefined && !(rule.per > 0)) throw new StocktakeError("数え方の単位は 0 より大きい数で入れてください。");
  const rules = (item.priceRules ?? []).filter((x) => nameKey(x.key) !== nameKey(k));
  if (rule.supplierId || (rule.per && rule.per !== 1)) rules.push({ key: k, ...(rule.supplierId ? { supplierId: rule.supplierId } : {}), ...(rule.per && rule.per !== 1 ? { per: rule.per } : {}) });
  if (rules.length) item.priceRules = rules;
  else delete item.priceRules;
  // 覚えた単価を使うため、この行に手で入れた単価・書かれた単価は外す
  delete l.manualPrice;
  delete l.manualBy;
  delete l.writtenPrice;
  item.updatedAt = at;
  item.updatedBy = userId;
  writeStocktakeItems(db, items, userId, at);
  return item;
}

export function forgetPriceKey(db: Pick<Database, "settings">, itemId: string, key: string, userId: string, at: string): StocktakeItem {
  const items = readStocktakeItems(db);
  const item = items.find((x) => x.id === itemId);
  if (!item) throw new StocktakeError("品目が見つかりません。");
  item.priceKeys = item.priceKeys.filter((x) => nameKey(x) !== nameKey(key));
  if (item.priceRules) item.priceRules = item.priceRules.filter((x) => nameKey(x.key) !== nameKey(key));
  item.updatedAt = at;
  item.updatedBy = userId;
  writeStocktakeItems(db, items, userId, at);
  return item;
}

export { writeStocktake };
