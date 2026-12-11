import type { Database, Store } from "@/lib/db/types";
import { readXlsx, type XlsxSheet } from "@/lib/xlsx";
import {
  compareLines,
  isStocktakeCategory,
  laterStocktake,
  lineAmount,
  lineCode,
  codePrefix,
  nameKey,
  parsePrice,
  parseQty,
  readStocktake,
  readStocktakeItems,
  round2,
  STOCKTAKE_CATEGORIES,
  storeLabel,
  writeStocktake,
  writeStocktakeItems,
  type Stocktake,
  type StocktakeCategory,
  type StocktakeItem,
  type StocktakeLine,
} from "./model";
import { stocktakeItemId } from "./item-id";
import { isDitto, resolveDitto, stripReading, wordsFrom } from "./phonetic";

/**
 * 以前の棚卸表 (スプレッドシート「棚卸　試作版」) の取込
 * ------------------------------------------------------------
 * 「棚卸入力」の 1 行 = 店舗 × 分類 × 商品名 の在庫。
 * - 品目マスター (stocktake_items) に店舗・分類・商品名ごとに 1 件 (同じ商品の旧・新単価の 2 行は 1 品目)
 * - その棚卸日の棚卸 (stocktake:<棚卸日>:<店舗>) を「確定」で登録 (次の棚卸の前回数量・前回の単価になる)
 * 商品名は ふりがなの文字を外し (phonetic.ts)、「〃」を上の行の商品名にし、「商品名マスター」の別表記・「統一候補」のグループを 1 つの品目にまとめる。
 * 仕掛品 (案件ごとの金額)・「○○様」「○○邸」の行はその回だけの行 (品目マスターに入れない)。
 * 何度取り込んでも同じ (品目の ID は 店舗・分類・名前 から決める。取込で作った棚卸は置き換え、このシステムで登録した棚卸には触れない)
 */

export const STOCKTAKE_SHEET = "棚卸入力";

export interface StocktakeImportRow {
  /** シートの行番号 */
  row: number;
  storeText: string;
  storeId?: string;
  categoryText: string;
  category: StocktakeCategory;
  raw: string;
  name: string;
  qty?: number;
  qtyRaw?: string;
  priceClass?: string;
  unitPrice?: number;
  amount: number;
  sheetAmount?: number;
  prevQty?: number;
  note?: string;
  oneOff: boolean;
  itemId?: string;
}

export interface StocktakeImportPlan {
  fileName: string;
  date?: string;
  rows: StocktakeImportRow[];
  stores: { storeId: string; label: string; lines: number; amount: number; skip?: string; replace?: boolean; unchanged?: boolean }[];
  /** 分類 × 店舗 の金額 (この取込の計算) */
  totals: { category: StocktakeCategory; byStore: Record<string, number>; total: number }[];
  total: number;
  /** 表紙のシートの金額との照らし合わせ */
  cover: { label: string; sheet: number; computed: number }[];
  items: StocktakeItem[];
  newItems: number;
  updatedItems: number;
  groups: { storeId: string; name: string; others: string[] }[];
  stripped: { row: number; from: string; to: string }[];
  dittos: { row: number; from: string; to: string }[];
  stocktakes: Stocktake[];
  problems: string[];
  warnings: string[];
}


/** Excel の日付 (シリアル値・「2026/6/30」・「2026-06-30」) → YYYY-MM-DD */
export function sheetDate(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.normalize("NFKC").trim();
  if (/^\d{5}(\.0+)?$/.test(t)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Number(t) * 86400000);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
  }
  const m = /^(\d{4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?/.exec(t);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? undefined : iso;
}

/** 店舗の名前 (「合志」「合志店」「本部」) → 店舗 ID */
export function storeMatcher(stores: Pick<Store, "id" | "name" | "shortName">[]): (t: string) => string | undefined {
  const m = new Map<string, string>();
  for (const s of stores) for (const n of [s.id, s.name, s.shortName, s.name?.replace(/店$/, ""), s.shortName?.replace(/店$/, "")]) if (n) m.set(nameKey(n), s.id);
  return (t: string) => m.get(nameKey(t)) ?? m.get(nameKey(t.replace(/店$/, "")));
}

const sortedRows = (s: XlsxSheet) => [...s.rows].sort((a, b) => a[0] - b[0]);

/** 見出しの行 (「商品名」「店舗」のある行) と 列 → 見出し */
function headerOf(s: XlsxSheet): { row: number; col: Map<string, string> } | undefined {
  for (const [r, cells] of sortedRows(s).slice(0, 8)) {
    const vals = new Map<string, string>();
    for (const [c, v] of cells) vals.set(v.replace(/[\s　]/g, ""), c);
    if (vals.has("商品名") && vals.has("店舗")) return { row: r, col: vals };
  }
  return undefined;
}

/** 案件ごとの行 (品目マスターに入れない): 仕掛品・「○○様」「○○邸」(リフォーム材料など)・「○○なし」 */
function isOneOff(category: StocktakeCategory, name: string): boolean {
  if (category === "仕掛品") return true;
  if (/なし$/.test(name)) return true;
  if (["リフォーム材料", "リフォーム外注", "カーテン材料"].includes(category) && /(様|邸|邸材料)$/.test(name)) return true;
  return false;
}

/** 「商品名マスター」の別表記 (nameKey → 統一商品名) と「統一候補」のグループ (nameKey → グループ) */
function nameRules(sheets: XlsxSheet[], words: Set<string>) {
  const alias = new Map<string, string>();
  const group = new Map<string, { id: string; name?: string }>();
  const master = sheets.find((s) => s.name.replace(/\s/g, "") === "商品名マスター");
  if (master) {
    for (const [r, c] of sortedRows(master)) {
      if (r < 2) continue;
      const main = stripReading((c.get("A") ?? "").trim(), words);
      if (!main || isDitto(main)) continue;
      for (const a of (c.get("B") ?? "").split(/[、,，\n／/]/)) {
        const t = stripReading(a.trim(), words);
        if (t && !isDitto(t) && nameKey(t) !== nameKey(main)) alias.set(nameKey(t), main);
      }
    }
  }
  const cand = sheets.find((s) => s.name.replace(/\s/g, "") === "統一候補");
  if (cand) {
    const byGroup = new Map<string, { names: string[]; unified?: string }>();
    for (const [r, c] of sortedRows(cand)) {
      if (r < 2) continue;
      const g = (c.get("A") ?? "").trim();
      const n = stripReading((c.get("B") ?? "").trim(), words);
      if (!g || !n || isDitto(n)) continue;
      const e = byGroup.get(g) ?? { names: [] };
      e.names.push(n);
      const u = stripReading((c.get("C") ?? "").trim(), words);
      if (u && !isDitto(u)) e.unified = u;
      byGroup.set(g, e);
    }
    for (const [g, e] of byGroup) for (const n of e.names) group.set(nameKey(n), { id: g, name: e.unified });
  }
  return { alias, group };
}

/** 表紙のシートの金額 (品目 × 店舗・店舗合計・総合計) */
function coverOf(sheets: XlsxSheet[], toStore: (t: string) => string | undefined) {
  const s = sheets.find((x) => x.name.replace(/\s/g, "") === "表紙");
  const out: { category?: StocktakeCategory; storeId?: string; label: string; value: number }[] = [];
  if (!s) return out;
  let cols: Map<string, string> | undefined;
  let storeTotals = false;
  const rows = sortedRows(s);
  rows.forEach(([, c], i) => {
    const a = (c.get("A") ?? "").trim();
    for (const [k, v] of c) {
      if (v.trim() !== "総合計") continue;
      const next = rows.slice(i + 1).find(([, c2]) => c2.get(k) !== undefined);
      const value = Number(next?.[1].get(k));
      if (next && Number.isFinite(value)) out.push({ label: "総合計", value });
    }
    if (a === "品目") {
      cols = new Map([...c].filter(([k]) => k !== "A").map(([k, v]) => [k, v.trim()]));
      storeTotals = false;
      return;
    }
    if (a === "店舗") {
      storeTotals = true;
      return;
    }
    if (storeTotals && a) {
      const id = toStore(a);
      const v = Number(c.get("B"));
      if (id && Number.isFinite(v)) out.push({ storeId: id, label: `${a} の合計`, value: v });
      return;
    }
    if (cols && isStocktakeCategory(a)) {
      for (const [k, head] of cols) {
        const v = Number(c.get(k));
        if (!Number.isFinite(v)) continue;
        const id = toStore(head);
        if (id) out.push({ category: a, storeId: id, label: `${a} × ${head}`, value: v });
        else if (/合計/.test(head)) out.push({ category: a, label: `${a} の合計`, value: v });
      }
    }
  });
  return out;
}

/** 並びによらない JSON (同じ内容か比べる) */
const stable = (v: unknown): string => (Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v));
const sameLines = (a: StocktakeLine[], b: StocktakeLine[]) => stable(a) === stable(b);

/** 取込の確認 (何も書かない) */
export function planStocktakeImport(db: Pick<Database, "settings" | "stores">, buf: Buffer, opts: { fileName: string; date?: string; userId: string; at: string }): StocktakeImportPlan {
  const plan: StocktakeImportPlan = { fileName: opts.fileName, rows: [], stores: [], totals: [], total: 0, cover: [], items: [], newItems: 0, updatedItems: 0, groups: [], stripped: [], dittos: [], stocktakes: [], problems: [], warnings: [] };
  let sheets: XlsxSheet[];
  try {
    sheets = readXlsx(buf);
  } catch (e) {
    plan.problems.push(`Excel のファイルを読めません (${(e as Error).message})。棚卸表を Excel 形式 (.xlsx) で保存したファイルを選んでください。`);
    return plan;
  }
  const sheet = sheets.find((s) => s.name.replace(/\s/g, "") === STOCKTAKE_SHEET) ?? sheets.find((s) => headerOf(s));
  const head = sheet && headerOf(sheet);
  if (!sheet || !head) {
    plan.problems.push(`「${STOCKTAKE_SHEET}」のシート (見出し「店舗」「分類」「商品名」「今回数量」「単価」) が見つかりません。`);
    return plan;
  }
  const col = (label: string) => head.col.get(label);
  const words = wordsFrom(sheets.flatMap((s) => [...s.rows.values()].flatMap((c) => [...c.values()])));
  const rules = nameRules(sheets, words);
  const toStore = storeMatcher(db.stores);
  const settingDate = (() => {
    const s = sheets.find((x) => x.name.replace(/\s/g, "") === "設定");
    for (const [, c] of s ? sortedRows(s) : []) if ((c.get("A") ?? "").trim() === "棚卸日") return sheetDate(c.get("B"));
    return undefined;
  })();

  const unknownStores = new Map<string, number>();
  let prevName: string | undefined;
  let prevScope = "";
  let fileDate: string | undefined;
  for (const [r, c] of sortedRows(sheet)) {
    if (r <= head.row) continue;
    const get = (label: string) => {
      const k = col(label);
      return k ? (c.get(k) ?? "").trim() : "";
    };
    const storeText = get("店舗");
    if (storeText === "店舗") continue; // 2 行目の説明 (各店入力・事務入力)
    const raw = get("商品名");
    if (!raw) continue;
    fileDate ??= sheetDate(get("棚卸日"));
    const storeId = toStore(stripReading(storeText, words)) ?? toStore(storeText);
    if (!storeId) unknownStores.set(storeText || "(空欄)", (unknownStores.get(storeText || "(空欄)") ?? 0) + 1);
    const categoryText = stripReading(get("分類"), words);
    const category: StocktakeCategory = isStocktakeCategory(categoryText) ? categoryText : "その他";
    if (!isStocktakeCategory(categoryText)) plan.warnings.push(`${r} 行目: 分類「${categoryText || "(空欄)"}」は分類の一覧にないため「その他」にします。`);
    const stripped = stripReading(raw, words);
    if (stripped !== raw) plan.stripped.push({ row: r, from: raw, to: stripped });
    const scope = `${storeText}|${categoryText}`;
    let name = stripped;
    if (isDitto(stripped)) {
      name = resolveDitto(scope === prevScope ? prevName : undefined, stripped);
      plan.dittos.push({ row: r, from: raw, to: name });
    }
    name = rules.alias.get(nameKey(name)) ?? name;
    prevName = name;
    prevScope = scope;
    const qtyRaw = get("今回数量");
    const qty = qtyRaw === "" ? undefined : parseQty(qtyRaw);
    if (qtyRaw !== "" && qty === undefined) plan.problems.push(`${r} 行目「${name}」: 今回数量「${qtyRaw}」を数として読めません。`);
    const priceRaw = get("単価");
    const unitPrice = priceRaw === "" ? undefined : parsePrice(priceRaw);
    if (priceRaw !== "" && unitPrice === undefined) plan.problems.push(`${r} 行目「${name}」: 単価「${priceRaw}」を金額として読めません。`);
    const amount = lineAmount(qty, unitPrice);
    const sheetAmountRaw = get("金額");
    const sheetAmount = sheetAmountRaw !== "" && Number.isFinite(Number(sheetAmountRaw)) ? round2(Number(sheetAmountRaw)) : undefined;
    if (sheetAmount !== undefined && Math.abs(sheetAmount - amount) > 0.01) plan.warnings.push(`${r} 行目「${name}」: 金額 ${sheetAmount.toLocaleString("ja-JP")} が 数量 × 単価 (${amount.toLocaleString("ja-JP")}) と違います。数量 × 単価で取り込みます。`);
    if (qty !== undefined && qty > 0 && unitPrice === undefined) plan.warnings.push(`${r} 行目「${name}」: 単価が空欄です (金額 0 円で取り込みます)。`);
    const prevRaw = get("前回数量");
    const noteRaw = get("備考");
    const note = noteRaw ? stripReading(noteRaw, words) : undefined;
    plan.rows.push({ row: r, storeText, storeId, categoryText, category, raw, name, qty, qtyRaw: qtyRaw || undefined, priceClass: get("単価区分") || undefined, unitPrice, amount, sheetAmount, prevQty: prevRaw === "" ? undefined : parseQty(prevRaw), note, oneOff: isOneOff(category, name) });
  }
  for (const [t, n] of unknownStores) plan.problems.push(`店舗「${t}」が店舗の一覧にありません (${n} 行)。設定 → 店舗 の名前・略称と同じにしてください。`);
  plan.date = opts.date || fileDate || settingDate;
  if (!plan.date) plan.problems.push("棚卸日が分かりません (「棚卸日」の列・「設定」のシートにありません)。棚卸日を指定してください。");
  if (!plan.rows.length) plan.problems.push("取り込む行がありません。");
  if (plan.problems.length || !plan.date) return plan;
  const date = plan.date;

  /* ---- 品目マスター ---- */
  const items = readStocktakeItems(db).map((x) => ({ ...x, aliases: [...x.aliases], priceKeys: [...x.priceKeys] }));
  const before = new Map(items.map((x) => [x.id, JSON.stringify(x)]));
  const byId = new Map(items.map((x) => [x.id, x]));
  const findExisting = (storeId: string, category: StocktakeCategory, name: string) => {
    const k = nameKey(name);
    return items.find((x) => x.storeId === storeId && x.category === category && (nameKey(x.name) === k || x.aliases.some((a) => nameKey(a) === k)));
  };
  /** 統一候補のグループ → 品目 (店舗・分類ごと) */
  const groupItem = new Map<string, StocktakeItem>();
  const nextOrder = new Map<string, number>();
  const orderOf = (storeId: string, category: string) => {
    const k = `${storeId}|${category}`;
    if (!nextOrder.has(k)) nextOrder.set(k, Math.max(0, ...items.filter((x) => x.storeId === storeId && x.category === category).map((x) => x.order)) + 10);
    const n = nextOrder.get(k)!;
    nextOrder.set(k, n + 10);
    return n;
  };
  const addAlias = (item: StocktakeItem, s: string) => {
    if (!s || isDitto(s) || nameKey(s) === nameKey(item.name) || item.aliases.some((a) => nameKey(a) === nameKey(s))) return;
    item.aliases.push(s);
  };
  for (const row of plan.rows) {
    if (row.oneOff || !row.storeId) continue;
    const g = rules.group.get(nameKey(row.name));
    const gKey = g ? `${row.storeId}|${row.category}|${g.id}` : "";
    let item = (gKey && groupItem.get(gKey)) || findExisting(row.storeId, row.category, row.name) || (g?.name ? findExisting(row.storeId, row.category, g.name) : undefined);
    if (!item) {
      const name = g?.name ?? row.name;
      const id = stocktakeItemId(row.storeId, row.category, name);
      item = byId.get(id);
      if (!item) {
        item = { id, storeId: row.storeId, category: row.category, name, aliases: [], unit: "", priceKeys: [], order: orderOf(row.storeId, row.category), active: true, createdAt: opts.at, createdBy: opts.userId };
        items.push(item);
        byId.set(id, item);
      }
    }
    if (gKey) groupItem.set(gKey, item);
    addAlias(item, row.name);
    if (row.raw !== row.name && !isDitto(row.raw)) addAlias(item, row.raw);
    row.itemId = item.id;
  }
  // 商品名マスターの別表記を品目に足す (手書き・仕入の明細の照合に使う)
  const aliasesOf = new Map<string, string[]>();
  for (const [k, main] of rules.alias) {
    const list = aliasesOf.get(nameKey(main)) ?? [];
    list.push(k);
    aliasesOf.set(nameKey(main), list);
  }
  const rawAlias = new Map<string, string>();
  const master = sheets.find((x) => x.name.replace(/\s/g, "") === "商品名マスター");
  for (const [, c] of master ? sortedRows(master) : []) for (const a of (c.get("B") ?? "").split(/[、,，\n／/]/)) if (a.trim()) rawAlias.set(nameKey(stripReading(a.trim(), words)), stripReading(a.trim(), words));
  for (const it of items) if (plan.rows.some((r) => r.itemId === it.id)) for (const k of aliasesOf.get(nameKey(it.name)) ?? []) addAlias(it, rawAlias.get(k) ?? k);
  for (const it of items) {
    const was = before.get(it.id);
    if (!was) plan.newItems++;
    else if (was !== JSON.stringify(it)) {
      it.updatedAt = opts.at;
      it.updatedBy = opts.userId;
      plan.updatedItems++;
    }
  }
  plan.items = items;
  for (const it of items) {
    if (before.has(it.id) && before.get(it.id) === JSON.stringify(it)) continue;
    const others = it.aliases.filter((a) => nameKey(a) !== nameKey(it.name) && plan.rows.some((r) => r.itemId === it.id && r.name === a));
    if (others.length) plan.groups.push({ storeId: it.storeId, name: it.name, others });
  }

  /* ---- 店舗ごとの棚卸 (確定) ---- */
  const storeIds = [...new Set(plan.rows.map((r) => r.storeId!))].sort((a, b) => db.stores.findIndex((s) => s.id === a) - db.stores.findIndex((s) => s.id === b));
  for (const storeId of storeIds) {
    const rows = plan.rows.filter((r) => r.storeId === storeId);
    const label = storeLabel(db.stores, storeId);
    const prefix = codePrefix(storeId, db.stores);
    const existing = readStocktake(db, date, storeId);
    const amount = round2(rows.reduce((s, r) => s + r.amount, 0));
    const info: StocktakeImportPlan["stores"][number] = { storeId, label, lines: rows.length, amount };
    plan.stores.push(info);
    if (existing && existing.source !== "import") {
      info.skip = `${label} の ${date.replaceAll("-", "/")} の棚卸はこのシステムで登録済みのため、取り込みません。`;
      plan.warnings.push(info.skip);
      continue;
    }
    const ordered = rows.map((r, i) => ({ r, i })).sort((a, b) => STOCKTAKE_CATEGORIES.indexOf(a.r.category) - STOCKTAKE_CATEGORIES.indexOf(b.r.category) || a.i - b.i);
    const lines: StocktakeLine[] = ordered.map(({ r }, i) => ({
      id: `imp_${r.row}`,
      code: lineCode(prefix, i + 1),
      itemId: r.itemId,
      category: r.category,
      name: r.name,
      unit: "",
      prevQty: r.prevQty,
      qty: r.qty,
      unitPrice: r.unitPrice,
      price: r.unitPrice !== undefined ? { source: "import", label: `以前の棚卸表${r.priceClass ? ` (単価区分 ${r.priceClass})` : ""}` } : undefined,
      note: r.note,
      via: "import",
      oneOff: r.oneOff || undefined,
      priceClass: r.priceClass,
    }));
    lines.sort(compareLines);
    for (const l of lines) for (const k of Object.keys(l) as (keyof StocktakeLine)[]) if (l[k] === undefined) delete l[k];
    if (existing) {
      info.replace = true;
      info.unchanged = sameLines(existing.lines, lines);
    }
    const st: Stocktake = {
      date,
      storeId,
      status: "confirmed",
      lines,
      scans: [],
      seq: lines.length + 1,
      source: "import",
      importedFrom: opts.fileName,
      createdAt: existing?.createdAt || opts.at,
      createdBy: existing?.createdBy || opts.userId,
      confirmedAt: existing?.confirmedAt || opts.at,
      confirmedBy: existing?.confirmedBy || opts.userId,
    };
    plan.stocktakes.push(st);
    const later = laterStocktake(db, storeId, date);
    if (later && later.status !== "confirmed") plan.warnings.push(`${label}: ${later.date.replaceAll("-", "/")} の棚卸 (記入中・確認中) の前回数量は、その棚卸の画面の「前回数量を読み直す」で新しくなります。`);
  }

  /* ---- 合計と表紙の照らし合わせ ---- */
  for (const category of STOCKTAKE_CATEGORIES) {
    const byStore: Record<string, number> = {};
    for (const r of plan.rows) if (r.category === category && r.storeId) byStore[r.storeId] = round2((byStore[r.storeId] ?? 0) + r.amount);
    const total = round2(Object.values(byStore).reduce((s, v) => s + v, 0));
    if (Object.keys(byStore).length) plan.totals.push({ category, byStore, total });
  }
  plan.total = round2(plan.rows.reduce((s, r) => s + r.amount, 0));
  for (const c of coverOf(sheets, toStore)) {
    const computed = c.category && c.storeId ? (plan.totals.find((t) => t.category === c.category)?.byStore[c.storeId] ?? 0) : c.category ? (plan.totals.find((t) => t.category === c.category)?.total ?? 0) : c.storeId ? (plan.stores.find((s) => s.storeId === c.storeId)?.amount ?? 0) : plan.total;
    if (c.value === 0 && computed === 0) continue;
    plan.cover.push({ label: c.label, sheet: round2(c.value), computed });
    if (Math.abs(round2(c.value) - computed) > 0.5) plan.warnings.push(`表紙の「${c.label}」${round2(c.value).toLocaleString("ja-JP")} 円 と 行の合計 ${computed.toLocaleString("ja-JP")} 円 が違います。`);
  }
  return plan;
}

/** 取込 (planStocktakeImport の結果を書く。mutate の中で呼ぶ) */
export function applyStocktakeImport(db: Pick<Database, "settings">, plan: StocktakeImportPlan, userId: string, at: string): { items: number; newItems: number; stocktakes: number; unchanged: number } {
  if (plan.problems.length || !plan.date) throw new Error(plan.problems[0] ?? "棚卸日が分かりません。");
  if (plan.newItems || plan.updatedItems) writeStocktakeItems(db, plan.items, userId, at);
  let written = 0;
  let unchanged = 0;
  for (const st of plan.stocktakes) {
    const cur = readStocktake(db, st.date, st.storeId);
    if (cur && cur.source !== "import") continue;
    if (cur && sameLines(cur.lines, st.lines) && cur.importedFrom === st.importedFrom) {
      unchanged++;
      continue;
    }
    writeStocktake(db, st, userId, at);
    written++;
  }
  return { items: plan.items.length, newItems: plan.newItems, stocktakes: written, unchanged };
}
