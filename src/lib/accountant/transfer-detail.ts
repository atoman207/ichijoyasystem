import type { BookAs, Database, PurchaseInvoice, StoreId } from "@/lib/db/types";
import { bookAsOf, splitsOf } from "@/lib/payables/book";
import { payPlan, type PayPlanRow } from "@/lib/payables/schedule";

/**
 * 総合振込の内訳 (仕入先ごとの店舗・科目・金額・手数料。経理の提案 2026-12-01「■7」税理士への買掛データ)
 * ------------------------------------------------------------
 * 支払予定表 (payPlan) の総合振込の行を、買掛一覧と同じ 仕入先 × 店舗 × 科目 に分けたもの。通帳の「総合振込」1 行の内訳になる。
 * 消込額 (請求額) = 振込額 + 先方負担の手数料 + 相殺 − 調整 (加算)。口座から出る額 = 振込額 + 手数料。
 * 当方負担の手数料は支払手数料、先方負担の手数料は振込額から差し引いたもの (支払手数料にならない)
 */

export interface TransferDetailLine {
  book: BookAs;
  storeId: StoreId;
  account: string;
  /** 請求の月 (YYYY-MM) */
  billed: string;
  amount: number;
}

export interface TransferDetailRow {
  supplierId: string;
  code: string;
  name: string;
  nonInvoice: boolean;
  invoiced: number;
  offset: number;
  add: number;
  fee: number;
  feeBearer: "ours" | "theirs";
  transfer: number;
  outflow: number;
  paid: number;
  lines: TransferDetailLine[];
}

export interface TransferDetail {
  month: string;
  rows: TransferDetailRow[];
  totals: { invoiced: number; offset: number; add: number; fee: number; feeOurs: number; feeTheirs: number; transfer: number; outflow: number; paid: number };
  byAccount: { account: string; amount: number }[];
  byStore: { storeId: StoreId; amount: number }[];
  byBook: { book: BookAs; amount: number }[];
}

const CODE_LAST = 1e9;
/** 取引先コードの並び (数字のコードは数の順・コードのない仕入先は最後) */
export const codeOrder = (code: string | undefined): number => {
  const n = Number((code ?? "").replace(/[^0-9]/g, ""));
  return code && Number.isFinite(n) && n > 0 ? n : CODE_LAST;
};

export function transferDetail(db: Database, month: string, opts: { storeId?: StoreId; canView?: (p: PurchaseInvoice) => boolean; inScope?: (id: StoreId) => boolean } = {}): TransferDetail {
  const plan = payPlan(db, month, opts);
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const source: PayPlanRow[] = plan.groups.find((g) => g.method === "bulk_transfer")?.rows.filter((r) => r.purchases.length || r.adjusts.length) ?? [];
  const rows = source.map((r): TransferDetailRow => {
    const s = suppliers.get(r.supplierId);
    const lines = new Map<string, TransferDetailLine>();
    for (const p of r.purchases) {
      const book = bookAsOf(p, s);
      for (const sp of splitsOf(p)) {
        const billed = p.invoiceDate.slice(0, 7);
        const key = `${book}|${sp.storeId}|${sp.account}|${billed}`;
        const hit = lines.get(key);
        if (hit) hit.amount += sp.amount;
        else lines.set(key, { book, storeId: sp.storeId, account: sp.account, billed, amount: sp.amount });
      }
    }
    return {
      supplierId: r.supplierId,
      code: s?.payProfile?.code ?? "",
      name: r.name,
      nonInvoice: r.nonInvoice,
      invoiced: r.invoiced,
      offset: r.offset,
      add: r.add,
      fee: r.fee,
      feeBearer: r.feeBearer ?? "ours",
      transfer: r.transfer,
      outflow: r.outflow,
      paid: r.paid,
      lines: [...lines.values()].sort((a, b) => a.book.localeCompare(b.book) || a.storeId.localeCompare(b.storeId) || a.account.localeCompare(b.account, "ja") || a.billed.localeCompare(b.billed)),
    };
  });
  rows.sort((a, b) => codeOrder(a.code) - codeOrder(b.code) || a.name.localeCompare(b.name, "ja"));
  const totals = rows.reduce(
    (t, r) => ({
      invoiced: t.invoiced + r.invoiced,
      offset: t.offset + r.offset,
      add: t.add + r.add,
      fee: t.fee + r.fee,
      feeOurs: t.feeOurs + (r.feeBearer === "ours" ? r.fee : 0),
      feeTheirs: t.feeTheirs + (r.feeBearer === "theirs" ? r.fee : 0),
      transfer: t.transfer + r.transfer,
      outflow: t.outflow + r.outflow,
      paid: t.paid + r.paid,
    }),
    { invoiced: 0, offset: 0, add: 0, fee: 0, feeOurs: 0, feeTheirs: 0, transfer: 0, outflow: 0, paid: 0 },
  );
  const all = rows.flatMap((r) => r.lines);
  const group = <K extends string>(keyOf: (l: TransferDetailLine) => K) => {
    const m = new Map<K, number>();
    for (const l of all) m.set(keyOf(l), (m.get(keyOf(l)) ?? 0) + l.amount);
    return [...m];
  };
  return {
    month,
    rows,
    totals,
    byAccount: group((l) => l.account).map(([account, amount]) => ({ account, amount })).sort((a, b) => b.amount - a.amount || a.account.localeCompare(b.account, "ja")),
    byStore: group((l) => l.storeId).map(([storeId, amount]) => ({ storeId, amount })),
    byBook: group((l) => l.book).map(([book, amount]) => ({ book, amount })),
  };
}
