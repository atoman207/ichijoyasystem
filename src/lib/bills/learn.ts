import type { BookAs, Database, PurchaseAccountSplit, PurchaseInvoice, StoreId } from "@/lib/db/types";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { companyKey } from "./inbox";

/**
 * 仕入先の請求書の振り分けの覚え (請求書の受信箱。import は型と小さな関数だけ)
 * ------------------------------------------------------------
 * 表は増やさず、これまでに登録した仕入請求書から毎回計算する (人が直した振り分けが次の初期値になる):
 * - 店舗・勘定科目・計上の区分 = その仕入先の一番新しい仕入請求書と同じ
 * - 店舗 × 科目の内訳 = 前回の内訳の割合を今回の金額に当てる (合計は必ず今回の金額)
 * - 明細ごと: 明細に店舗名が書かれていれば、その店舗。品名は、以前に 1 つの店舗・科目だけで登録した仕入請求書の同じ品名の店舗・科目
 *   (明細ごとに 2 つ以上の店舗・科目に分かれたら、明細の金額の割合で内訳にする)
 */

export interface BillSuggestion {
  storeId?: StoreId;
  account?: string;
  bookAs?: BookAs;
  splits?: PurchaseAccountSplit[];
  /** 画面に出す説明 (「前回 (AP-… 2031-01-31) と同じ振り分け: 合志店 / 仕入高」) */
  reason: string;
  basedOn?: { id: string; number: string; invoiceDate: string };
  /** 明細ごとに決めた (店舗名・品名から) */
  byItems?: boolean;
}

export interface SuggestItem {
  name: string;
  amount?: number;
  qty?: number;
  unitPrice?: number;
  storeName?: string;
}

/** 合計を割合で分ける (端数は一番大きい行で合わせる。合計は必ず total) */
export function apportion(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (!weights.length) return [];
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const out = weights.map((w) => Math.floor((total * Math.max(0, w)) / sum));
  let rest = total - out.reduce((a, x) => a + x, 0);
  const order = weights.map((w, i) => [w, i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) out[order[k][1]]++;
  return out;
}

const itemKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s　()（）・\-‐ー]/g, "").slice(0, 40);

/** 店舗名 (明細の「合志」「合志店」「玉名店様」) → 店舗 */
export function storeOfName(stores: Pick<Database["stores"][number], "id" | "name" | "shortName">[], name: string | undefined): StoreId | undefined {
  const k = companyKey(name).replace(/店$/, "");
  if (!k) return undefined;
  const hits = stores.filter((s) => {
    const a = companyKey(s.name).replace(/店$/, "");
    const b = companyKey(s.shortName).replace(/店$/, "");
    return (a && (a === k || k.includes(a))) || (b && b.length >= 2 && (b === k || k.includes(b)));
  });
  return hits.length === 1 ? hits[0].id : undefined;
}

const itemAmount = (i: SuggestItem) => i.amount ?? (i.qty !== undefined && i.unitPrice !== undefined ? Math.round(i.qty * i.unitPrice) : undefined);

/** 仕入先の請求書の振り分けの初期値 (仕入先の仕入請求書がなければ undefined) */
export function suggestFor(db: Pick<Database, "purchases" | "stores">, supplierId: string | undefined, items: SuggestItem[] = [], amount?: number): BillSuggestion | undefined {
  if (!supplierId) return undefined;
  const past = (db.purchases as PurchaseInvoice[]).filter((p) => p.supplierId === supplierId && p.status !== "rejected" && !isOpeningPurchase(p)).sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate) || b.createdAt.localeCompare(a.createdAt));
  const storeName = (id: StoreId) => db.stores.find((s) => s.id === id)?.name ?? id;
  // 明細ごとの店舗・科目 (店舗名が書かれた明細・以前の同じ品名)
  const memory = new Map<string, { storeId: StoreId; account: string }>();
  for (const p of [...past].reverse()) {
    if (p.splits && p.splits.length > 1) continue;
    for (const it of p.items ?? []) memory.set(itemKey(it.name), { storeId: p.splits?.[0]?.storeId ?? p.storeId, account: p.splits?.[0]?.account ?? p.account ?? "仕入高" });
  }
  const last = past[0];
  const baseStore = last ? last.storeId : undefined;
  const baseAccount = last ? (last.splits?.length === 1 ? last.splits[0].account : last.account) ?? "仕入高" : undefined;
  if (amount !== undefined && items.length > 1) {
    const rows = items.map((i) => {
      const byName = storeOfName(db.stores, i.storeName);
      const mem = memory.get(itemKey(i.name));
      const storeId = byName ?? mem?.storeId;
      return { storeId, account: mem?.account, amount: itemAmount(i) ?? 0, known: Boolean(byName || mem) };
    });
    const keys = new Set(rows.filter((r) => r.known && r.amount > 0).map((r) => `${r.storeId ?? baseStore}|${r.account ?? baseAccount ?? "仕入高"}`));
    if (keys.size >= 2 && rows.every((r) => r.amount >= 0)) {
      const group = new Map<string, number>();
      for (const r of rows) {
        const k = `${r.storeId ?? baseStore ?? "hq"}|${r.account ?? baseAccount ?? "仕入高"}`;
        group.set(k, (group.get(k) ?? 0) + r.amount);
      }
      const entries = [...group.entries()].filter(([, v]) => v > 0);
      const parts = apportion(amount, entries.map(([, v]) => v));
      const splits = entries.map(([k], i) => ({ storeId: k.split("|")[0], account: k.split("|")[1], amount: parts[i] })).filter((s) => s.amount !== 0);
      const head = splits.reduce((a, s) => (s.amount > a.amount ? s : a), splits[0]);
      return { storeId: head.storeId, account: head.account, bookAs: last?.bookAs, splits, byItems: true, reason: `明細の店舗名・以前の同じ品名から、${splits.map((s) => `${storeName(s.storeId)} ${s.account}`).join(" / ")} に分けました (明細の金額の割合)`, ...(last ? { basedOn: { id: last.id, number: last.number, invoiceDate: last.invoiceDate } } : {}) };
    }
  }
  if (!last) return undefined;
  const basedOn = { id: last.id, number: last.number, invoiceDate: last.invoiceDate };
  const lastSplits = last.splits && last.splits.length > 1 && last.splits.reduce((a, s) => a + s.amount, 0) === last.amount ? last.splits : undefined;
  if (lastSplits && amount !== undefined && last.amount > 0) {
    const parts = apportion(amount, lastSplits.map((s) => s.amount));
    const splits = lastSplits.map((s, i) => ({ storeId: s.storeId, account: s.account, amount: parts[i] })).filter((s) => s.amount !== 0);
    return { storeId: last.storeId, account: last.account, bookAs: last.bookAs, splits, basedOn, reason: `前回 (${last.number} ${last.invoiceDate}) と同じ割合で ${splits.map((s) => `${storeName(s.storeId)} ${s.account}`).join(" / ")} に分けました` };
  }
  const note = lastSplits ? " (前回は店舗・科目に分けていました。金額を読み取れていないため内訳は入れていません)" : "";
  return { storeId: last.storeId, account: baseAccount, bookAs: last.bookAs, basedOn, reason: `前回 (${last.number} ${last.invoiceDate}) と同じ振り分け: ${storeName(last.storeId)} / ${baseAccount}${note}` };
}
