import type { Database, MaterialTransfer, SalesAdjustment, Store, StoreId } from "@/lib/db/types";
import type { XCell, XSheet, XStyle } from "@/lib/xlsx-write";
import type { SheetCtx } from "@/lib/accountant/sheets";
import { storeNumbers } from "@/lib/cash-marks";
import { adjustmentDate, orderTaxStatus, ratePct } from "@/lib/mgmt/attribution";
import { exTax, type Rounding } from "@/lib/mgmt/decimal";
import { baseLedger } from "@/lib/mgmt/ledger";
import { ruleAt } from "@/lib/mgmt/rules";

/**
 * 材料移動 (税理士事務所に渡す月次の資料。お客様の「材料移動」の様式: 店舗ごとに 襖材料・その他・内部受注 の 3 つの欄と畳原価)
 * ------------------------------------------------------------
 * - 襖材料・その他 = 店舗間の材料移動 (管理会計の material_transfers。襖の材料は襖材料、ほかはその他)。受け取った店舗の欄に「合志店より」、
 *   工場 (合志店) への移動は渡した店舗の欄にマイナスで「合志店へ」(お客様の表の決まり)
 * - 手で入れるのは、ほかの店舗が仕入れた材料をこの店舗で使ったもの (その他の欄) と、内部受注 (売上配分に登録) だけ。
 *   消耗品・販促品などは書かない (お客様の決定 2026-12-05)。その他の欄の入力は月ごと (settings の material_sheet:<YYYY-MM>。管理会計には数えない)
 * - 内部受注 = 店舗間の売上の配分 (管理会計の sales_adjustments)。仕事をあげた側 (配分を受け取る店舗) の欄に税別で書く
 * - 畳原価 = 管理会計の元帳の畳の材料費 (自動。移行した受注も「自動計算を始める月」から明細で計算 = tatami-auto.ts)。手で入れた額があればその額
 * 品目と単価の一覧 (表の右側) は settings の material_sheet_items (社外秘なのでコードに書かない)
 */

export const MATERIAL_SHEET_PREFIX = "material_sheet:";
export const MATERIAL_ITEMS_ID = "material_sheet_items";
/** 1 店舗の欄の行数 (様式。多いときは行を足す) */
export const MATERIAL_LINES = 20;

export interface MaterialOtherRow {
  id: string;
  storeId: StoreId;
  date: string;
  name: string;
  qty?: number;
  unitPrice?: number;
  /** 円 (税別。数量 × 単価。金額だけの行もある) */
  amount: number;
  note?: string;
  by: string;
  at: string;
}

export interface MaterialItem {
  /** 欄 (襖材料・その他) */
  section: string;
  name: string;
  /** 単価 (数でない書き方「30/枚」もある) */
  price: string;
  note: string;
}

type SettingRows = Database["settings"];

export function materialOtherRows(settings: SettingRows, month: string): MaterialOtherRow[] {
  const v = settings.find((s) => s.id === `${MATERIAL_SHEET_PREFIX}${month}`)?.value as { rows?: MaterialOtherRow[] } | undefined;
  return Array.isArray(v?.rows) ? v.rows : [];
}

/** 手で入れた畳原価 (店舗ごと。なければ自動) */
export function materialTatamiManual(settings: SettingRows, month: string): Partial<Record<StoreId, number>> {
  const v = settings.find((s) => s.id === `${MATERIAL_SHEET_PREFIX}${month}`)?.value as { tatami?: Partial<Record<StoreId, number>> } | undefined;
  return v?.tatami && typeof v.tatami === "object" ? v.tatami : {};
}

export function materialItems(settings: SettingRows): MaterialItem[] {
  const v = settings.find((s) => s.id === MATERIAL_ITEMS_ID)?.value as { items?: MaterialItem[] } | undefined;
  return Array.isArray(v?.items) ? v.items : [];
}

const SECTION = /^(襖材料|その他)([・、,／/]\s*(襖材料|その他))?$/;

/**
 * 品目と単価の一覧の貼り付け (1 行 1 品目: 欄・品目・単価・備考。表からの貼り付け = タブ区切り。カンマ区切りも可)。
 * 表の「数量」の空の列はそのまま貼り付けてよい
 */
export function parseMaterialItems(text: string): { items: MaterialItem[]; bad: string[] } {
  const items: MaterialItem[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let c = (raw.includes("\t") ? raw.split("\t") : raw.split(/[,，]/)).map((x) => x.trim());
    const section = SECTION.test(c[0]) ? c.shift()! : "その他";
    while (c.length && !c[0]) c.shift();
    const name = c.shift() ?? "";
    // 見出しの行・「※…」の注意書きの行は読み飛ばす
    if (name === "品目" || /^[※*]/.test(name)) continue;
    if (!name) {
      bad.push(raw.trim());
      continue;
    }
    // 数量の空の列
    if (c.length >= 2 && !c[0]) c = c.slice(1);
    const price = (c.shift() ?? "").replace(/[¥￥]/g, "").normalize("NFKC");
    items.push({ section, name: name.slice(0, 60), price: (/^[\d,]+(\.\d+)?$/.test(price) ? price.replace(/,/g, "") : price).slice(0, 20), note: c.filter(Boolean).join(" ").slice(0, 120) });
  }
  return { items, bad };
}

export const materialItemsText = (items: MaterialItem[]): string => items.map((x) => [x.section, x.name, x.price, x.note].join("\t").trimEnd()).join("\n");

/** 数量 × 単価 (税別。小数は 2 桁まで = いまの表と同じ) */
export const materialAmount = (qty: number, unitPrice: number): number => Math.round(qty * unitPrice * 100) / 100;

export interface MaterialLine {
  date: string;
  name: string;
  qty?: number;
  unitPrice?: number;
  amount: number;
  note: string;
  /** その他の入力した行 (画面で消せる) */
  otherId?: string;
  href?: string;
}

export interface MaterialBlock {
  store: Pick<Store, "id" | "name" | "kind">;
  title: string;
  fusuma: MaterialLine[];
  other: MaterialLine[];
  internal: MaterialLine[];
  /** 畳原価 (自動・手で入れた額・資料に書く額) */
  tatami: { auto: number; manual?: number; value: number };
}

const sumOf = (l: MaterialLine[]) => Math.round(l.reduce((a, x) => a + x.amount, 0) * 100) / 100;
export const blockTotals = (b: MaterialBlock) => ({ fusuma: sumOf(b.fusuma), other: sumOf(b.other), internal: sumOf(b.internal) });

/** 工場 (店番 1 = 合志店) */
export function factoryOf(db: Pick<Database, "stores">): Store | undefined {
  const n = storeNumbers(db);
  return db.stores.find((s) => n.get(s.id) === 1) ?? db.stores.find((s) => s.kind !== "hq");
}

/** 様式の店舗の並び: 支店 (店番の順) → 工場 (合志店) → 本部 */
export function materialStoreOrder(db: Pick<Database, "stores">): Store[] {
  const n = storeNumbers(db);
  const f = factoryOf(db);
  const rank = (s: Store) => (s.kind === "hq" ? 2 : s.id === f?.id ? 1 : 0);
  return [...db.stores].sort((a, b) => rank(a) - rank(b) || (n.get(a.id) ?? 0) - (n.get(b.id) ?? 0));
}

/** 同じ月のうちに取り消した行の組は書かない (書き間違いの訂正)。月をまたいだ取消しは両方の月に書く */
function withoutCancelled<T extends { id: string; reversalOf?: string; reversedBy?: string }>(list: T[]): T[] {
  const ids = new Set(list.map((x) => x.id));
  return list.filter((x) => !(x.reversalOf && ids.has(x.reversalOf)) && !(x.reversedBy && ids.has(x.reversedBy)));
}

/** 売上の配分の税別の額 (元帳と同じ決まり。税のかからない受注は税込 = 税抜) */
function adjustmentExTax(db: Database, a: SalesAdjustment, date: string): number {
  if (a.base !== "tax_included") return a.amount;
  const o = a.orderId ? db.orders.find((x) => x.id === a.orderId) : undefined;
  if (o && orderTaxStatus(db, o, (db.orderAttributions ?? []).find((x) => x.orderId === o.id)).noTax) return a.amount;
  const sign = a.amount < 0 ? -1 : 1;
  return sign * exTax(Math.abs(a.amount), ratePct(date), ruleAt(db, "tax.exclusion_rounding", date).value as Rounding);
}

export function materialBlocks(db: Database, month: string, inScope: (id: StoreId) => boolean): MaterialBlock[] {
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const nameOf = (id: StoreId) => {
    const s = stores.get(id);
    return !s ? id : s.kind === "hq" ? "本部" : s.name;
  };
  const factory = factoryOf(db);
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const from = `${month}-01`;
  const to = `${month}-${String(last).padStart(2, "0")}`;
  const manual = materialTatamiManual(db.settings, month);
  // 畳原価の自動の値 (店舗間の材料移動は襖材料・その他の欄に書くので除く)
  const incl = ruleAt(db, "pnl.basis", to).value === "tax_included";
  const auto = new Map<StoreId, number>();
  for (const r of baseLedger(db, from, to)) {
    if (r.metric !== "material" || r.itemCategory !== "tatami" || r.source.kind === "material_transfer" || !r.amount) continue;
    auto.set(r.storeId, (auto.get(r.storeId) ?? 0) + r.amount);
  }
  const blocks = new Map<StoreId, MaterialBlock>(
    materialStoreOrder(db)
      .filter((s) => inScope(s.id) && (!s.closedOn || s.closedOn >= from))
      .map((s) => {
        const a = auto.get(s.id) ?? 0;
        const value = incl && a ? Math.sign(a) * exTax(Math.abs(a), ratePct(to), ruleAt(db, "tax.exclusion_rounding", to).value as Rounding) : a;
        return [s.id, { store: s, title: s.kind === "hq" ? "本部店" : s.name, fusuma: [], other: [], internal: [], tatami: { auto: value, ...(manual[s.id] !== undefined ? { manual: manual[s.id] } : {}), value: manual[s.id] ?? value } }];
      }),
  );
  // 店舗間の材料移動
  for (const t of withoutCancelled((db.materialTransfers ?? []).filter((x: MaterialTransfer) => x.date >= from && x.date <= to))) {
    const toFactory = t.toStoreId === factory?.id;
    const b = blocks.get(toFactory ? t.fromStoreId : t.toStoreId);
    if (!b) continue;
    const sign = (toFactory ? -1 : 1) * (t.reversalOf ? -1 : 1);
    const way = toFactory ? `${nameOf(t.toStoreId)}へ` : `${nameOf(t.fromStoreId)}より`;
    (t.itemCategory === "fusuma" ? b.fusuma : b.other).push({ date: t.date, name: t.name, qty: t.qty * sign, unitPrice: t.unitCost, amount: t.amount * sign, note: [way, t.reversalOf ? "取消し" : "", t.note ?? ""].filter((x, i, l) => x && l.indexOf(x) === i).join(" "), href: `/management?tab=stock&month=${month}` });
  }
  // その他 (ほかの店舗が仕入れた材料をこの店舗で使ったもの。この資料のために入力した行)
  for (const r of materialOtherRows(db.settings, month)) blocks.get(r.storeId)?.other.push({ date: r.date, name: r.name, ...(r.qty !== undefined ? { qty: r.qty } : {}), ...(r.unitPrice !== undefined ? { unitPrice: r.unitPrice } : {}), amount: r.amount, note: r.note ?? "", otherId: r.id });
  // 内部受注 (店舗間の売上の配分)
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const customers = new Map(db.customers.map((x) => [x.id, x]));
  const adj = (db.salesAdjustments ?? []).map((a) => ({ a, date: adjustmentDate(db, a, orders) })).filter((x): x is { a: SalesAdjustment; date: string } => Boolean(x.date && x.date >= from && x.date <= to) && !(x.a.kind === "hq_special" && x.a.treatment === "cost_only"));
  const keep = new Set(withoutCancelled(adj.map((x) => x.a)).map((a) => a.id));
  for (const { a, date } of adj) {
    const b = keep.has(a.id) ? blocks.get(a.fromStoreId) : undefined;
    if (!b) continue;
    const o = a.orderId ? orders.get(a.orderId) : undefined;
    const name = o ? [customers.get(o.customerId)?.name, o.title].filter(Boolean).join(" ") : (a.reason ?? "");
    const amount = adjustmentExTax(db, a, date);
    b.internal.push({ date, name, qty: 1, unitPrice: amount, amount, note: `${nameOf(a.toStoreId)}より${a.reversalOf ? " 取消し" : ""}`, href: `/management?tab=sales&adj=${a.id}` });
  }
  const byDate = (x: MaterialLine, y: MaterialLine) => x.date.localeCompare(y.date);
  for (const b of blocks.values()) {
    b.fusuma.sort(byDate);
    b.other.sort(byDate);
    b.internal.sort(byDate);
  }
  return [...blocks.values()];
}

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** お客様の様式のシート (名前は「2026.10」) */
export function materialMoveSheet(db: Database, c: SheetCtx): XSheet {
  const [y, m] = c.month.split("-").map(Number);
  const blocks = materialBlocks(db, c.month, (id) => c.inScope(id) && (!c.storeId || id === c.storeId));
  const items = materialItems(db.settings);
  const factory = factoryOf(db);
  const S: XStyle = { size: 10 };
  const box: XStyle = { ...S, border: true };
  const plain = (v: string | number): XCell => ({ v, ...S });
  const rows: XCell[][] = [[plain(m), plain(" 月"), plain(`※支店から${factory?.name ?? "工場"}への材料移動はマイナスで計上`)]];
  const COLS = ["日付", "品目", "数量", "単価", "合計", "備考"];
  // 襖材料 A〜F / その他 H〜M / 内部受注 O〜T
  const AT = [0, 7, 14];
  const LETTERS = [["C", "D", "E"], ["J", "K", "L"], ["Q", "R", "S"]];
  const blank = (): XCell[] => Array.from({ length: 20 }, () => "" as XCell);
  for (const b of blocks) {
    if (b.store.kind === "hq" && blocks.length > 1) rows.push([], []);
    rows.push([plain(b.title)]);
    const t = blank();
    t[0] = plain("襖材料");
    t[5] = { v: "税別", ...S, align: "right" };
    t[7] = plain("その他");
    t[12] = { v: "税別", ...S, align: "right" };
    t[14] = plain("内部受注【税別】※仕事をあげた側に記入");
    t[19] = { v: "※税別に直すこと", ...S, align: "right" };
    rows.push(t);
    const h = blank();
    for (const at of AT) COLS.forEach((v, i) => (h[at + i] = { v, ...box, align: "center" }));
    rows.push(h);
    const first = rows.length + 1;
    const parts = [b.fusuma, b.other, b.internal];
    const n = Math.max(MATERIAL_LINES, ...parts.map((p) => p.length));
    for (let i = 0; i < n; i++) {
      const row = blank();
      const r = rows.length + 1;
      parts.forEach((p, k) => {
        const x = p[i];
        const [q, u] = LETTERS[k];
        // 数量 × 単価 と合わない額 (円未満を丸めた移動・金額だけの行) は、数式にしないで額を書く
        const formula = !x || (x.qty !== undefined && x.unitPrice !== undefined && Math.abs(x.qty * x.unitPrice - x.amount) < 0.005);
        const cells: XCell[] = [
          { v: x ? md(x.date) : "", ...box, text: true },
          { v: x?.name ?? "", ...box, shrink: true },
          { v: x?.qty ?? "", ...box },
          { v: x?.unitPrice ?? "", ...box },
          { v: x?.amount ?? 0, ...box, ...(formula ? { f: `PRODUCT(${q}${r}:${u}${r})` } : {}) },
          { v: x?.note ?? "", ...box, shrink: true },
        ];
        cells.forEach((v, j) => (row[AT[k] + j] = v));
      });
      rows.push(row);
    }
    const lastLine = rows.length;
    const total = blank();
    const sums = blockTotals(b);
    [sums.fusuma, sums.other, sums.internal].forEach((v, k) => {
      const e = LETTERS[k][2];
      total[AT[k] + 3] = plain("合計");
      total[AT[k] + 4] = { v, ...S, f: `SUM(${e}${first}:${e}${lastLine})` };
    });
    rows.push(total);
    rows.push(["", "", plain("畳原価"), plain("合計"), b.tatami.value || b.tatami.manual !== undefined ? { v: b.tatami.value, ...S, num: true } : ""]);
  }
  // 品目と単価の一覧 (右側。U〜Y)
  if (items.length) {
    const put = (ri: number, ci: number, v: XCell) => {
      while (rows.length <= ri) rows.push([]);
      while (rows[ri].length < ci) rows[ri].push("");
      rows[ri][ci] = v;
    };
    ["品目", "数量", "単価", "備考"].forEach((v, i) => put(3, 21 + i, { v, ...box, align: "center" }));
    items.forEach((x, i) => {
      const p = Number(x.price);
      put(4 + i, 20, plain(x.section));
      put(4 + i, 21, { v: x.name, ...box, shrink: true });
      put(4 + i, 22, { v: "", ...box });
      put(4 + i, 23, { v: x.price && Number.isFinite(p) ? p : x.price, ...box, align: "right" });
      put(4 + i, 24, { v: x.note, ...box, shrink: true });
    });
  }
  return {
    name: `${y}.${m}`,
    rows,
    widths: [6.4, 14.1, 6.6, 9.4, 11.6, 13.6, 2.8, 6.4, 14.1, 6.6, 9.4, 11.6, 13.6, 3.5, 6.4, 14.1, 6.6, 9.4, 11.6, 13.6, ...(items.length ? [13, 24, 6, 9.6, 40] : [])],
    heights: rows.map(() => 15.75),
    page: { paper: 9, orientation: "landscape", fitToWidth: true, margins: { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0, footer: 0 } },
  };
}
