import type { Database, StoreId } from "@/lib/db/types";
import { cell, dayDiff, findColumns, nameKey, parseDate, parseYen, rowFingerprint, type StatementTable } from "@/lib/statements/read";
import { suggestAccounts } from "@/lib/expense-account";
import { cardLines, type CardItem, type CardLine } from "./card";

/**
 * Amazon の購入データと会社のカードの利用明細の照合 (お客様のご要望 2026-12-05「Amazon の購入データとカード会社の利用明細の金額が一致しないことが多く、
 * 概算で振り分けている。税理士からはインボイスの有無・勘定科目・消費税率が分かればよいと言われている。取り込んで照合・勘定科目・税区分の判定を自動化したい」)
 * ------------------------------------------------------------
 * - 購入データ (CSV・Excel。Amazon ビジネスの購買レポート・注文履歴の CSV など。見出しの言葉で列を見分ける) の注文 = AmazonOrder。
 *   注文した月ごとに settings の行 (id = amazon_orders:<YYYY-MM>、value.list)。同じ注文はあとの取込の内容で置き換える
 * - カードの請求は注文ごとではなく発送ごと (1 つの注文が何回かに分かれる・何回かの注文が 1 回にまとまる) のため金額が合わない。
 *   照合 (matchAmazon) は ① 請求の額 (購入データに「支払い金額」「クレカ請求額」があればその額、なければ注文の合計) = 利用明細の 1 行 (前後 7 日)
 *   ② 何回かの請求の合計 = 1 行 ③ 1 回の請求 = 何行かの合計、の順に、ほかの組み合わせがないときだけ決める
 * - 行の品目 (CardItem): 請求の額を注文の商品に分ける。商品の金額の組み合わせで請求の額にちょうどなればその商品、ならなければ金額の割合で按分 (approx)
 * - 品目ごとの 勘定科目・税率 (8% / 10%)・インボイスの有無・店舗: 前に同じ商品 (ASIN・名前) で決めた内容 → 購入データの税率・出品者の登録番号 →
 *   言葉のルール (expense-account.ts・食品の言葉は 8%)。決めきれない項目は unsure (画面で確かめる)
 * import は型と statements/read・expense-account・card.ts だけ (画面・サーバー・テストで共通)
 */

export const AMAZON_ORDERS_PREFIX = "amazon_orders:";
export const amazonOrdersRowId = (month: string) => `${AMAZON_ORDERS_PREFIX}${month}`;

export interface AmazonItem {
  /** 注文の中の商品の印 (ASIN か名前 + 何番目か) */
  key: string;
  name: string;
  asin?: string;
  qty: number;
  /** 税込の金額 (数量分) */
  amount: number;
  /** 購入データの税率 (なければ空) */
  taxRate?: 8 | 10;
  seller?: string;
  /** 出品者の登録番号 (T + 13 桁) */
  registration?: string;
  /** インボイスではない (出品者に登録番号がない)。購入データで分からなければ空 */
  nonInvoice?: boolean;
}

export interface AmazonOrder {
  id: string;
  date: string;
  /** 注文の合計 (税込・送料などを含む) */
  total: number;
  /** カードへの請求 (発送ごと)。購入データに支払い・請求の列がなければ空 */
  charges?: { date: string; amount: number }[];
  items: AmazonItem[];
  payment?: string;
  fileName?: string;
  evidenceId?: string;
  importedAt: string;
  importedBy: string;
}

/* ---------------- 読み取り ---------------- */

const SPEC = {
  date: ["注文日", "注文日時", "注文の日付", "Order Date", /注文日/],
  order: ["注文番号", "注文ID", "注文 ID", "Order ID", /注文番号/],
  name: ["商品名", "タイトル", "商品のタイトル", "商品", "Title", /商品名|タイトル/],
  asin: ["ASIN", "ASIN/ISBN", /ASIN/i],
  qty: ["個数", "数量", "商品の数量", "Quantity", /数量|個数/],
  price: ["価格", "単価", "商品の価格", "商品価格", "購入時の価格", /単価|価格/],
  itemAmount: ["商品小計", "商品の小計", "商品の小計(税込)", "商品の正味合計", "商品の合計", "商品の正味総額", "Item Total", /商品.*(小計|合計|総額)/],
  itemTax: ["商品の税額", "商品の消費税", "商品の消費税額", /商品.*税額/],
  total: ["注文合計", "注文の合計", "注文の合計(税込)", "請求額", "注文金額", "Order Total", /注文.*(合計|金額)/],
  chargeDate: ["クレカ請求日", "支払日", "支払い日", "決済日", /クレカ請求日|支払い?日|決済日/],
  chargeAmount: ["クレカ請求額", "支払い金額", "支払金額", "決済金額", /クレカ請求額|支払い?金額|決済金額/],
  taxRate: ["税率", "消費税率", "Tax Rate", /税率/],
  seller: ["出品者", "出品者名", "販売者", "販売元", "Seller", /出品者|販売者|販売元/],
  registration: ["適格請求書発行事業者登録番号", "登録番号", "出品者の登録番号", "出品者の適格請求書発行事業者登録番号", /登録番号|適格請求書/],
  payment: ["クレカ種類", "支払い方法", "支払方法", "支払い方法の種類", /支払い?方法|クレカ種類/],
  status: ["状態", "注文状況", "注文のステータス", "ステータス", /状況|ステータス/],
};

export interface AmazonParseResult {
  orders: Omit<AmazonOrder, "importedAt" | "importedBy" | "fileName" | "evidenceId">[];
  headers?: string[];
  errors: string[];
}

const REG_RE = /T\d{13}/;
const isAmazonSeller = (s: string | undefined) => /^(amazon(\.co\.jp)?|アマゾン(ジャパン)?)/i.test((s ?? "").normalize("NFKC").trim());

/** 金額の欄に 2 つ以上の額 (「1,200 / 980」・改行) が書かれていれば分ける */
function yenList(v: string): number[] {
  const one = parseYen(v);
  if (one !== undefined) return [one];
  return v
    .split(/[\n/／|｜]+/)
    .map((x) => parseYen(x.trim()))
    .filter((x): x is number => x !== undefined);
}

/** 購入データを読む。キャンセルした注文・金額の読めない行は除く */
export function parseAmazonOrders(tables: StatementTable[]): AmazonParseResult {
  for (const t of tables) {
    const found = findColumns<keyof typeof SPEC>(t.rows, SPEC, { required: ["date", "order"] });
    if (!found || (found.cols.itemAmount === undefined && found.cols.price === undefined && found.cols.total === undefined)) continue;
    const by = new Map<string, AmazonParseResult["orders"][number] & { _totals: number[]; _charges: Map<string, { date: string; amount: number }> }>();
    let skipped = 0;
    let cancelled = 0;
    const hasReg = found.cols.registration !== undefined || found.cols.seller !== undefined;
    for (const row of t.rows.slice(found.headerRow + 1)) {
      if (!row.some((c) => (c ?? "").trim())) continue;
      const id = cell(row, found, "order").normalize("NFKC").trim();
      const date = parseDate(cell(row, found, "date"));
      if (!id || !date) {
        if (row.filter((c) => (c ?? "").trim()).length >= 2) skipped++;
        continue;
      }
      if (/キャンセル|cancel/i.test(cell(row, found, "status"))) {
        cancelled++;
        continue;
      }
      const o = by.get(id) ?? by.set(id, { id, date, total: 0, items: [], _totals: [], _charges: new Map() }).get(id)!;
      const pay = cell(row, found, "payment").trim();
      if (pay && !o.payment) o.payment = pay.slice(0, 60);
      const total = parseYen(cell(row, found, "total"));
      if (total !== undefined && total > 0) o._totals.push(total);
      // 請求 (発送ごと): 日付と額が対になっている欄
      const cds = cell(row, found, "chargeDate").split(/[\n/／|｜]+(?=\s*\d{4})/).map((x) => parseDate(x.trim())).filter((x): x is string => Boolean(x));
      const cas = yenList(cell(row, found, "chargeAmount")).filter((x) => x !== 0);
      cas.forEach((amount, i) => {
        const d = cds[i] ?? cds[0] ?? date;
        o._charges.set(`${d}|${amount}`, { date: d, amount });
      });
      const name = cell(row, found, "name").replace(/\s+/g, " ").trim();
      if (!name) continue;
      const qty = Math.max(1, Math.round(Number(cell(row, found, "qty").normalize("NFKC").replace(/[^\d.]/g, "")) || 1));
      let amount = parseYen(cell(row, found, "itemAmount"));
      const head = found.cols.itemAmount !== undefined ? (found.headers?.[found.cols.itemAmount] ?? "") : "";
      const tax = parseYen(cell(row, found, "itemTax"));
      // 税抜の小計と税額が別の欄なら足す (見出しに「税込」とあれば足さない)
      if (amount !== undefined && tax !== undefined && tax > 0 && !/税込/.test(head)) amount += tax;
      if (amount === undefined) {
        const price = parseYen(cell(row, found, "price"));
        if (price !== undefined) amount = price * qty;
      }
      if (amount === undefined) {
        skipped++;
        continue;
      }
      const rateText = cell(row, found, "taxRate").normalize("NFKC");
      const taxRate = /8\s*%?|0\.08|軽減/.test(rateText) && !/10/.test(rateText) ? 8 : /10\s*%?|0\.1\b/.test(rateText) ? 10 : undefined;
      const seller = cell(row, found, "seller").trim().slice(0, 80) || undefined;
      const registration = cell(row, found, "registration").normalize("NFKC").toUpperCase().match(REG_RE)?.[0];
      const asin = cell(row, found, "asin").normalize("NFKC").trim().toUpperCase() || undefined;
      const n = o.items.length + 1;
      o.items.push({
        key: asin ? `${asin}#${n}` : rowFingerprint([nameKey(name), n]),
        name: name.slice(0, 160),
        ...(asin ? { asin } : {}),
        qty,
        amount,
        ...(taxRate ? { taxRate } : {}),
        ...(seller ? { seller } : {}),
        ...(registration ? { registration } : {}),
        // 出品者・登録番号の欄があるときだけ判定 (Amazon.co.jp の販売は適格請求書)
        ...(hasReg && (registration || isAmazonSeller(seller)) ? { nonInvoice: false } : hasReg && found.cols.registration !== undefined && seller ? { nonInvoice: true } : {}),
      });
    }
    const orders = [...by.values()].map(({ _totals, _charges, ...o }) => {
      const itemSum = o.items.reduce((a, i) => a + i.amount, 0);
      const total = _totals.length ? Math.max(..._totals) : itemSum;
      const charges = [..._charges.values()].sort((a, b) => a.date.localeCompare(b.date));
      return { ...o, total, ...(charges.length ? { charges } : {}) };
    });
    const errors = [skipped ? `注文番号・注文日・金額の読めない行が ${skipped} 行ありました (取り込んでいません)。` : "", cancelled ? `キャンセルの行 ${cancelled} 行は除きました。` : ""].filter(Boolean);
    return { orders: orders.filter((o) => o.total !== 0 || o.items.length), headers: found.headers, errors };
  }
  return { orders: [], errors: ["注文日・注文番号と、金額 (商品の小計・価格・注文の合計) の見出しが見つかりませんでした。Amazon の注文履歴・購買レポートを CSV か Excel で書き出したファイルを選んでください。"] };
}

/* ---------------- 記録 ---------------- */

export function amazonOrders(db: Pick<Database, "settings">): AmazonOrder[] {
  const out: AmazonOrder[] = [];
  for (const s of db.settings) {
    if (!s.id.startsWith(AMAZON_ORDERS_PREFIX)) continue;
    const list = (s.value as { list?: unknown })?.list;
    if (Array.isArray(list)) for (const o of list as AmazonOrder[]) if (o && typeof o.id === "string" && Array.isArray(o.items)) out.push(o);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** 注文を記録する (mutate の中。同じ注文番号は置き換える)。{ added, replaced } */
export function putAmazonOrders(db: Pick<Database, "settings">, orders: AmazonOrder[], userId: string, now: string): { added: number; replaced: number; same: number } {
  let added = 0;
  let replaced = 0;
  let same = 0;
  const where = new Map<string, string>();
  for (const s of db.settings) if (s.id.startsWith(AMAZON_ORDERS_PREFIX)) for (const o of ((s.value as { list?: AmazonOrder[] })?.list ?? [])) where.set(o.id, s.id);
  const rowOf = (id: string) => {
    let row = db.settings.find((s) => s.id === id);
    if (!row) {
      row = { id, value: { list: [] }, updatedBy: userId, updatedAt: now };
      db.settings.push(row);
    }
    const v = row.value as { list?: AmazonOrder[] };
    if (!Array.isArray(v.list)) v.list = [];
    return { row, list: v.list };
  };
  const content = (o: AmazonOrder) => JSON.stringify([o.date, o.total, o.charges ?? [], o.items]);
  for (const o of orders) {
    const prev = where.get(o.id);
    if (prev) {
      const r = rowOf(prev);
      const i = r.list.findIndex((x) => x.id === o.id);
      if (i >= 0 && content(r.list[i]) === content(o)) {
        same++;
        continue;
      }
      if (i >= 0) r.list.splice(i, 1);
      r.row.updatedBy = userId;
      r.row.updatedAt = now;
      replaced++;
    } else added++;
    const r = rowOf(amazonOrdersRowId(o.date.slice(0, 7)));
    r.list.push(o);
    r.row.updatedBy = userId;
    r.row.updatedAt = now;
    where.set(o.id, r.row.id);
  }
  return { added, replaced, same };
}

/* ---------------- 照合 ---------------- */

/** 利用明細の利用先が Amazon か */
export const isAmazonMerchant = (merchant: string | undefined) => /amazon|amzn|アマゾン|ｱﾏｿﾞﾝ/i.test((merchant ?? "").normalize("NFKC"));

export const WINDOW_DAYS = 7;
const MAX_COMBO = 4;

export interface Charge {
  orderId: string;
  date: string;
  amount: number;
  /** 注文の請求の何番目か (同じ注文の請求を区別) */
  n: number;
}

/** 注文の請求 (購入データに請求の列がなければ、注文の合計を注文日に 1 回) */
export function chargesOf(o: Pick<AmazonOrder, "id" | "date" | "total" | "charges">): Charge[] {
  const list = o.charges?.length ? o.charges : [{ date: o.date, amount: o.total }];
  return list.filter((c) => c.amount !== 0).map((c, n) => ({ orderId: o.id, date: c.date, amount: c.amount, n }));
}

export interface AmazonMatch {
  lineId: string;
  /** この行が払った分 (注文ごとの額。合計 = 行の金額) */
  covers: { orderId: string; amount: number }[];
  how: "one" | "orders" | "split";
}

/** 金額の合計が target になる組み合わせ (size 個まで)。ちょうど 1 通りのときだけ返す */
function uniqueCombo<T>(pool: T[], amountOf: (x: T) => number, target: number, max = MAX_COMBO): T[] | undefined {
  const found: T[][] = [];
  const pick: T[] = [];
  const pool2 = pool.slice(0, 24);
  const walk = (start: number, sum: number) => {
    if (found.length > 1) return;
    if (pick.length >= 2 && sum === target) {
      found.push([...pick]);
      return;
    }
    if (pick.length >= max) return;
    for (let i = start; i < pool2.length; i++) {
      pick.push(pool2[i]);
      walk(i + 1, sum + amountOf(pool2[i]));
      pick.pop();
      if (found.length > 1) return;
    }
  };
  walk(0, 0);
  return found.length === 1 ? found[0] : undefined;
}

const near = (a: string, b: string) => Math.abs(dayDiff(a, b)) <= WINDOW_DAYS;

/**
 * まだ払われていない請求 (登録済み・対象外の行が払った分 amazonCovers を差し引く。同じ額の請求 → 額の大きい請求から一部)
 */
export function openCharges(orders: AmazonOrder[], doneLines: Pick<CardLine, "status" | "amazonCovers">[]): Charge[] {
  const charges = orders.flatMap(chargesOf);
  const byOrder = new Map<string, Charge[]>();
  for (const c of charges) (byOrder.get(c.orderId) ?? byOrder.set(c.orderId, []).get(c.orderId)!).push(c);
  for (const l of doneLines) {
    if (l.status === "open") continue;
    for (const cv of l.amazonCovers ?? []) {
      const cs = byOrder.get(cv.orderId) ?? [];
      const hit = cs.find((c) => c.amount === cv.amount) ?? cs.filter((c) => c.amount > cv.amount).sort((a, b) => b.amount - a.amount)[0];
      if (hit) hit.amount -= cv.amount;
      else {
        // 何回かの請求をまとめて払った行: 古い請求から 0 にする
        let rest = cv.amount;
        for (const c of cs) {
          if (rest <= 0) break;
          const take = Math.min(c.amount, rest);
          c.amount -= take;
          rest -= take;
        }
      }
    }
  }
  return charges.filter((c) => c.amount > 0);
}

/**
 * 利用明細の Amazon の行 (振り分け待ち・プラスの金額) と注文のまだ払われていない請求 (openCharges) を照合する。決められない行は返さない
 */
export function matchAmazon(lines: Pick<CardLine, "id" | "date" | "amount" | "merchant" | "status">[], charges: Charge[]): AmazonMatch[] {
  const open = lines.filter((l) => l.status === "open" && l.amount > 0 && isAmazonMerchant(l.merchant));
  const usedC = new Set<Charge>();
  const usedL = new Set<string>();
  const out: AmazonMatch[] = [];
  // ① 1 回の請求 = 1 行 (同じ額・前後 7 日で、ほかに相手がいない)
  for (const l of open) {
    const cs = charges.filter((c) => !usedC.has(c) && c.amount === l.amount && near(c.date, l.date));
    if (cs.length !== 1) continue;
    const back = open.filter((x) => !usedL.has(x.id) && x.amount === cs[0].amount && near(cs[0].date, x.date));
    if (back.length !== 1) continue;
    usedC.add(cs[0]);
    usedL.add(l.id);
    out.push({ lineId: l.id, covers: [{ orderId: cs[0].orderId, amount: l.amount }], how: "one" });
  }
  // ② 何回かの請求の合計 = 1 行
  for (const l of open) {
    if (usedL.has(l.id)) continue;
    const pool = charges.filter((c) => !usedC.has(c) && c.amount > 0 && c.amount < l.amount && near(c.date, l.date));
    const combo = uniqueCombo(pool, (c) => c.amount, l.amount);
    if (!combo) continue;
    combo.forEach((c) => usedC.add(c));
    usedL.add(l.id);
    const covers = new Map<string, number>();
    for (const c of combo) covers.set(c.orderId, (covers.get(c.orderId) ?? 0) + c.amount);
    out.push({ lineId: l.id, covers: [...covers].map(([orderId, amount]) => ({ orderId, amount })), how: "orders" });
  }
  // ③ 1 回の請求 = 何行かの合計 (発送ごとの請求の列がない購入データ)
  for (const c of charges) {
    if (usedC.has(c) || c.amount <= 0) continue;
    const pool = open.filter((l) => !usedL.has(l.id) && l.amount < c.amount && near(c.date, l.date));
    const combo = uniqueCombo(pool, (l) => l.amount, c.amount);
    if (!combo) continue;
    usedC.add(c);
    for (const l of combo) {
      usedL.add(l.id);
      out.push({ lineId: l.id, covers: [{ orderId: c.orderId, amount: l.amount }], how: "split" });
    }
  }
  return out;
}

/* ---------------- 品目の振り分け ---------------- */

/** 食品・飲み物 (軽減税率 8% の目安) */
const FOOD_RE = /食品|飲料|飲み物|ドリンク|ミネラルウォーター|天然水|お茶|緑茶|麦茶|ほうじ茶|コーヒー|珈琲|紅茶|ジュース|スポーツドリンク|経口補水|お菓子|菓子|せんべい|煎餅|チョコレート|キャンディ|のど飴|お米|精米|白米|食パン|カップ麺|カップラーメン|調味料|食塩|砂糖|サプリ|プロテイン|ゼリー飲料|ヨーグルト|豆乳|ミックスナッツ|ドライフルーツ|ふりかけ|海苔|梅干/;
/** 酒類は標準税率 */
const ALCOHOL_RE = /ビール|発泡酒|酎ハイ|チューハイ|ワイン|日本酒|焼酎|ウイスキー|リキュール|酒/;

export interface ItemRule {
  account: string;
  storeId?: StoreId;
  reduced?: boolean;
  nonInvoice?: boolean;
}

const itemKey = (i: { asin?: string; name: string }) => (i.asin ? `asin:${i.asin}` : `name:${nameKey(i.name).slice(0, 40)}`);

/** 前に登録した品目 (ASIN・名前 → 科目・店舗・税率・インボイス)。新しい登録が優先 */
export function learnedItems(lines: Pick<CardLine, "items" | "status" | "handledAt">[]): Map<string, ItemRule> {
  const out = new Map<string, ItemRule>();
  const done = lines.filter((l) => l.status === "registered" && l.items?.length).sort((a, b) => (a.handledAt ?? "").localeCompare(b.handledAt ?? ""));
  for (const l of done) for (const i of l.items!) out.set(itemKey(i), { account: i.account, storeId: i.storeId, reduced: i.reduced, nonInvoice: i.nonInvoice });
  return out;
}

export interface ItemProposal extends CardItem {
  /** 決めた根拠 (画面に出す) */
  reason: string;
  /** 税率・インボイスの有無が推定 (購入データ・前の登録で決まっていない) */
  unsure: ("tax" | "invoice" | "account")[];
}

/** 品目の 科目・税率・インボイス・店舗 の案 */
export function proposeItem(item: Pick<AmazonItem, "name" | "asin" | "taxRate" | "nonInvoice" | "seller">, amount: number, learned: Map<string, ItemRule>, defaults: { storeId: StoreId; account?: string }): ItemProposal {
  const prev = learned.get(itemKey(item));
  const unsure: ItemProposal["unsure"] = [];
  const reasons: string[] = [];
  let account = prev?.account;
  if (account) reasons.push("前に同じ商品で決めた科目");
  else {
    const text = item.name.normalize("NFKC");
    const rule = suggestAccounts({ vendor: item.name, amount: Math.abs(amount) })[0];
    if (FOOD_RE.test(text) && !ALCOHOL_RE.test(text)) {
      // 社員の飲み物・食べ物 (打合せの飲食は画面で会議費に)
      account = "福利厚生費";
      reasons.push("飲食物は福利厚生費の目安");
    } else {
      account = rule?.account ?? defaults.account ?? "消耗品費";
      reasons.push(rule ? `科目は言葉から (${rule.reason})` : "科目は既定 (消耗品費)");
    }
    unsure.push("account");
  }
  let reduced: boolean;
  if (item.taxRate) {
    reduced = item.taxRate === 8;
    reasons.push(`税率は購入データ (${item.taxRate}%)`);
  } else if (prev && prev.reduced !== undefined) {
    reduced = Boolean(prev.reduced);
    reasons.push("税率は前の登録");
  } else {
    reduced = FOOD_RE.test(item.name.normalize("NFKC")) && !ALCOHOL_RE.test(item.name.normalize("NFKC"));
    reasons.push(reduced ? "食品のようなので 8%" : "税率は 10% (標準)");
    unsure.push("tax");
  }
  let nonInvoice: boolean;
  if (item.nonInvoice !== undefined) {
    nonInvoice = item.nonInvoice;
    reasons.push(nonInvoice ? "出品者に登録番号がない (非インボイス)" : "インボイスあり (購入データ)");
  } else if (prev && prev.nonInvoice !== undefined) {
    nonInvoice = Boolean(prev.nonInvoice);
    reasons.push("インボイスの有無は前の登録");
  } else {
    nonInvoice = false;
    unsure.push("invoice");
  }
  return { name: item.name, ...(item.asin ? { asin: item.asin } : {}), amount, account, storeId: prev?.storeId ?? defaults.storeId, ...(reduced ? { reduced } : {}), ...(nonInvoice ? { nonInvoice } : {}), reason: reasons.join("・"), unsure };
}

/** 端数の出ない按分 (合計 = total。最大剰余) */
export function apportion(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (!weights.length) return [];
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const raw = weights.map((w) => (total * Math.max(0, w)) / sum);
  const base = raw.map((x) => Math.floor(x));
  let rest = total - base.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, f: x - Math.floor(x) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) base[order[k].i]++;
  return base;
}

/** 請求の額にちょうどなる商品の組み合わせ (全部 → 1 つ → 組み合わせ。1 通りのときだけ) */
function itemsForAmount(items: AmazonItem[], amount: number): AmazonItem[] | undefined {
  const sum = items.reduce((a, i) => a + i.amount, 0);
  if (sum === amount) return items;
  const one = items.filter((i) => i.amount === amount);
  if (one.length === 1) return one;
  if (one.length > 1) return undefined;
  return uniqueCombo(items, (i) => i.amount, amount, Math.min(6, items.length));
}

export interface LineProposal {
  lineId: string;
  orders: AmazonOrder[];
  items: ItemProposal[];
  /** 請求の額と商品の金額が合わず、割合で按分した */
  approx: boolean;
  how: AmazonMatch["how"];
}

/** 照合できた行の品目の案 (行の金額を商品に分ける。合計 = 行の金額) */
export function proposeLine(line: Pick<CardLine, "id" | "amount">, match: AmazonMatch, orders: Map<string, AmazonOrder>, learned: Map<string, ItemRule>, defaults: { storeId: StoreId }): LineProposal | undefined {
  const used: AmazonOrder[] = [];
  const items: ItemProposal[] = [];
  let approx = false;
  for (const c of match.covers) {
    const o = orders.get(c.orderId);
    if (!o) return undefined;
    used.push(o);
    if (!o.items.length) {
      items.push({ ...proposeItem({ name: `Amazon 注文 ${o.id}` }, c.amount, learned, defaults), orderId: o.id });
      approx = true;
      continue;
    }
    const exact = itemsForAmount(o.items, c.amount);
    const pick = exact ?? o.items;
    if (!exact) approx = true;
    const amounts = exact ? exact.map((i) => i.amount) : apportion(c.amount, pick.map((i) => i.amount));
    pick.forEach((i, k) => {
      if (amounts[k] !== 0) items.push({ ...proposeItem(i, amounts[k], learned, defaults), orderId: o.id });
    });
  }
  const sum = items.reduce((a, i) => a + i.amount, 0);
  if (sum !== line.amount) {
    // 送料・割引の差: いちばん大きい品目で合わせる
    const big = items.reduce((a, i) => (i.amount > a.amount ? i : a), items[0]);
    if (!big) return undefined;
    big.amount += line.amount - sum;
    approx = true;
  }
  return { lineId: line.id, orders: used, items, approx, how: match.how };
}

/** 画面・取込で使う: 振り分け待ちの Amazon の行の照合と案 */
export function amazonProposals(db: Pick<Database, "settings">, defaults: (l: CardLine) => { storeId: StoreId }): { proposals: LineProposal[]; unmatched: CardLine[]; orders: AmazonOrder[] } {
  const all = cardLines(db);
  const orders = amazonOrders(db);
  const byId = new Map(orders.map((o) => [o.id, o]));
  const matches = matchAmazon(all, openCharges(orders, all));
  const learned = learnedItems(all);
  const lines = new Map(all.map((l) => [l.id, l]));
  const proposals = matches.map((m) => proposeLine(lines.get(m.lineId)!, m, byId, learned, defaults(lines.get(m.lineId)!))).filter((p): p is LineProposal => Boolean(p));
  const done = new Set(proposals.map((p) => p.lineId));
  const unmatched = all.filter((l) => l.status === "open" && l.amount > 0 && isAmazonMerchant(l.merchant) && !done.has(l.id));
  return { proposals, unmatched, orders };
}

/** 品目を 店舗 × 科目 × 税率 × インボイス でまとめた経費の単位 (1 つ = 経費 1 件) */
export function groupItems(items: CardItem[]): { storeId: StoreId; account: string; amount: number; reduced?: boolean; nonInvoice?: boolean; names: string[] }[] {
  const by = new Map<string, { storeId: StoreId; account: string; amount: number; reduced?: boolean; nonInvoice?: boolean; names: string[] }>();
  for (const i of items) {
    const k = [i.storeId, i.account, i.reduced ? 8 : 10, i.nonInvoice ? 1 : 0].join("|");
    const g = by.get(k) ?? by.set(k, { storeId: i.storeId, account: i.account, amount: 0, ...(i.reduced ? { reduced: true } : {}), ...(i.nonInvoice ? { nonInvoice: true } : {}), names: [] }).get(k)!;
    g.amount += i.amount;
    g.names.push(i.name);
  }
  return [...by.values()].filter((g) => g.amount !== 0);
}
