import type { BookAs, Database, PurchaseInvoice, StoreId, Supplier } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { bookAsOf, splitsOf } from "@/lib/payables/book";

/**
 * 月の買掛一覧 (仕入先 × 店舗 × 科目の 前月残・当月仕入・当月支払・当月残。経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * いまの「買掛一覧」と同じ形。既定は総合振込の買掛金と未払金 (税理士に渡す買掛一覧。お客様の買掛一覧と同じ範囲 = 2026-12-03「■6」)。
 * 都度振込・口座振替など (計上の区分 = 支払時に計上) は載せない。仕入先ごとに計上の区分 (買掛金 / 未払金) を示す。
 * - 当月仕入 = 請求日が当月の仕入請求書 (却下を除く) / 当月支払 = 支払日が当月 / 当月残 = 前月残 + 当月仕入 − 当月支払
 * - 支払は買掛金・未払金の消込額 (請求書の金額)。振込手数料・相殺と実際の振込額は支払予定表 (schedule.ts) で示す
 * - 月末残は、基準日の未払い (請求日が月末まで・月末までに支払っていない) の合計と必ず一致する (check)
 */

export interface ApMonthRow {
  supplierId: string;
  supplier: string;
  storeId: StoreId;
  account: string;
  book: BookAs;
  opening: number;
  purchases: number;
  payments: number;
  closing: number;
}

export interface ApMonthSupplier {
  supplierId: string;
  name: string;
  nonInvoice: boolean;
  bulk: boolean;
  /** 計上の区分 (この月の行にあるもの) */
  books: BookAs[];
  opening: number;
  purchases: number;
  payments: number;
  closing: number;
  rows: ApMonthRow[];
}

export interface ApMonthly {
  month: string;
  suppliers: ApMonthSupplier[];
  totals: { opening: number; purchases: number; payments: number; closing: number };
  byAccount: { account: string; opening: number; purchases: number; payments: number; closing: number }[];
  byStore: { storeId: StoreId; opening: number; purchases: number; payments: number; closing: number }[];
  byBook: { book: BookAs; opening: number; purchases: number; payments: number; closing: number }[];
  /** 月末残と、基準日の未払いの一覧との差 (0 のはず) */
  check: { closing: number; open: number; diff: number };
  /** 支払方法が未設定の仕入先 */
  unset: number;
}

export const monthEnd = (month: string): string => `${month}-${String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, "0")}`;

export type ApScope = "bulk" | "payable" | "accrued" | "all";
export const AP_SCOPE_LABEL: Record<ApScope, string> = { bulk: "総合振込の買掛金・未払金 (税理士に渡す買掛一覧)", payable: "買掛金すべて", accrued: "未払金すべて", all: "すべて (買掛金・未払金・支払時に計上)" };

export function inApScope(p: PurchaseInvoice, s: Supplier | undefined, scope: ApScope): boolean {
  if (scope === "all") return true;
  const book = bookAsOf(p, s);
  if (scope !== "bulk") return book === scope;
  // 総合振込の仕入先の請求書を、計上した月より後に別の方法で払ったものも載せる (前の月の残が消えないように)
  return book !== "expense" && (purchaseMethodOf(p, s) === "bulk_transfer" || s?.payMethod === "bulk_transfer");
}

export function apMonthly(db: Pick<Database, "purchases" | "suppliers">, month: string, opts: { scope?: ApScope; storeId?: StoreId; canView?: (p: PurchaseInvoice) => boolean } = {}): ApMonthly {
  const scope = opts.scope ?? "bulk";
  const from = `${month}-01`;
  const to = monthEnd(month);
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const rows = new Map<string, ApMonthRow>();
  const unset = new Set<string>();
  let open = 0;
  for (const p of db.purchases) {
    if (p.status === "rejected" || p.invoiceDate > to) continue;
    const s = suppliers.get(p.supplierId);
    if (opts.canView && !opts.canView(p)) continue;
    if (!purchaseMethodOf(p, s)) unset.add(p.supplierId);
    if (!inApScope(p, s, scope)) continue;
    const paidAt = p.status === "paid" ? p.paidAt : undefined;
    const book = bookAsOf(p, s);
    for (const sp of splitsOf(p)) {
      if (opts.storeId && sp.storeId !== opts.storeId) continue;
      const key = `${p.supplierId}|${sp.storeId}|${sp.account}|${book}`;
      let r = rows.get(key);
      if (!r) rows.set(key, (r = { supplierId: p.supplierId, supplier: s?.name ?? "(仕入先不明)", storeId: sp.storeId, account: sp.account, book, opening: 0, purchases: 0, payments: 0, closing: 0 }));
      // 前月残: 請求日が前月まで・前月までに支払っていない
      if (p.invoiceDate < from && !(paidAt && paidAt < from)) r.opening += sp.amount;
      if (p.invoiceDate >= from) r.purchases += sp.amount;
      // 当月の支払 (請求日より前の支払 = 前払いは、請求日の月に数える)
      const payEff = paidAt && paidAt < p.invoiceDate ? p.invoiceDate : paidAt;
      if (payEff && payEff >= from && payEff <= to) r.payments += sp.amount;
      if (!(payEff && payEff <= to)) open += sp.amount;
    }
  }
  const bySupplier = new Map<string, ApMonthSupplier>();
  for (const r of rows.values()) {
    r.closing = r.opening + r.purchases - r.payments;
    if (!r.opening && !r.purchases && !r.payments && !r.closing) continue;
    const s = suppliers.get(r.supplierId);
    const g = bySupplier.get(r.supplierId) ?? { supplierId: r.supplierId, name: r.supplier, nonInvoice: Boolean(s?.payProfile?.nonInvoice), bulk: s?.payMethod === "bulk_transfer", books: [], opening: 0, purchases: 0, payments: 0, closing: 0, rows: [] };
    if (!g.books.includes(r.book)) g.books.push(r.book);
    g.opening += r.opening;
    g.purchases += r.purchases;
    g.payments += r.payments;
    g.closing += r.closing;
    g.rows.push(r);
    bySupplier.set(r.supplierId, g);
  }
  const list = [...bySupplier.values()].sort((a, b) => a.name.localeCompare(b.name, "ja"));
  for (const g of list) g.rows.sort((a, b) => a.storeId.localeCompare(b.storeId) || a.account.localeCompare(b.account, "ja"));
  const all = list.flatMap((g) => g.rows);
  const group = <K extends string>(keyOf: (r: ApMonthRow) => K) => {
    const m = new Map<K, { opening: number; purchases: number; payments: number; closing: number }>();
    for (const r of all) {
      const x = m.get(keyOf(r)) ?? { opening: 0, purchases: 0, payments: 0, closing: 0 };
      x.opening += r.opening;
      x.purchases += r.purchases;
      x.payments += r.payments;
      x.closing += r.closing;
      m.set(keyOf(r), x);
    }
    return m;
  };
  const totals = all.reduce((t, r) => ({ opening: t.opening + r.opening, purchases: t.purchases + r.purchases, payments: t.payments + r.payments, closing: t.closing + r.closing }), { opening: 0, purchases: 0, payments: 0, closing: 0 });
  return {
    month,
    suppliers: list,
    totals,
    byAccount: [...group((r) => r.account)].map(([account, v]) => ({ account, ...v })).sort((a, b) => b.purchases - a.purchases || b.closing - a.closing),
    byStore: [...group((r) => r.storeId)].map(([storeId, v]) => ({ storeId, ...v })),
    byBook: [...group((r) => r.book)].map(([book, v]) => ({ book, ...v })),
    check: { closing: totals.closing, open, diff: totals.closing - open },
    unset: unset.size,
  };
}
