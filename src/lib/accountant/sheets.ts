import type { Database, PurchaseInvoice, StoreId } from "@/lib/db/types";
import type { XCell, XSheet, XStyle } from "@/lib/xlsx-write";
import { arMonthly, arMonthlyCsv } from "@/lib/ar-monthly";
import { AR_LEDGER_HEADER, RECEIPT_KIND_LABEL, arLedger, arLedgerRows, receiptKinds, type ArBasis } from "@/lib/ar-ledger";
import { arOpeningOf, openingLabel, openingWaiting } from "@/lib/ar-opening";
import { cashMonth } from "@/lib/cashbook";
import { BOOK_AS_LABEL, CASH_SOURCE_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { categoryName } from "@/lib/mgmt/categories";
import { transferSummary } from "@/lib/mgmt/transfers";
import { monthlyMovement } from "@/lib/mgmt/stock";
import { AP_SCOPE_LABEL, apMonthly, type ApScope } from "@/lib/payables/ap-monthly";
import { clearedOf, payPlan } from "@/lib/payables/schedule";
import { UNCOLLECTED_LABEL } from "@/lib/payment-status";
import { salesSummary, summaryYear } from "@/lib/sales-summary";

/**
 * 税理士事務所に渡す月次の資料 (経理の第 1 段階 2026-12-03)。1 つの資料 = .xlsx のシート 1 枚 (いまの資料と同じ並び)。
 * 画面のダウンロード (/api/finance/month) と、月を選んだ一式 (ZIP) で共通
 */

const H: XStyle = { bold: true, border: true, align: "center", fill: "EAF1FB" };
const B: XStyle = { border: true };
const T: XStyle = { bold: true, border: true, fill: "F3F4F6" };
const head = (cells: string[]): XCell[] => cells.map((v) => ({ v, ...H }));
const row = (cells: (string | number | null | undefined)[], st: XStyle = B): XCell[] => cells.map((v) => ({ v: v ?? "", ...st }));
const title = (v: string): XCell[] => [{ v, bold: true, size: 14 }];
const A4: XSheet["page"] = { paper: 9, orientation: "portrait", margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 } };
const A4L: XSheet["page"] = { ...A4, orientation: "landscape" };
const ym = (m: string) => `${m.slice(0, 4)}年${Number(m.slice(5, 7))}月`;

export interface SheetCtx {
  month: string;
  inScope: (storeId: StoreId) => boolean;
  storeId?: StoreId;
  canViewPurchase: (p: PurchaseInvoice) => boolean;
}

export function arLedgerSheet(db: Database, c: SheetCtx, basis: ArBasis): XSheet {
  const m = arMonthly(db, c.month, c.inScope);
  const { rows } = arLedger(db, m, basis, arOpeningOf(db.settings), c.inScope);
  const all = arLedgerRows(rows, c.month);
  return { name: `${c.month.replace("-", ".")}売掛一覧`, rows: [head(AR_LEDGER_HEADER), ...all.slice(1, -1).map((r) => row(r)), row(all.at(-1)!, T)], widths: [10, 5, 12, 28, 24, 12, 12, 12, 12, 14], page: A4L };
}

export function arMonthlySheet(db: Database, c: SheetCtx): XSheet {
  const names = new Map(db.customers.map((x) => [x.id, x.name]));
  return { name: "売掛・未収入金の動き", rows: arMonthlyCsv(arMonthly(db, c.month, c.inScope), (id) => names.get(id) ?? "").map((r) => r.map((v) => v)), widths: [46, 18, 20, 18, 18, 8, 24], page: A4 };
}

export function uncollectedSheet(db: Database, c: SheetCtx): XSheet {
  const m = arMonthly(db, c.month, c.inScope);
  const names = new Map(db.customers.map((x) => [x.id, x.name]));
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const prior = openingWaiting(arOpeningOf(db.settings), c.month, c.inScope);
  return {
    name: "未収入金の明細",
    rows: [
      title(`${ym(c.month)}末 未収入金の明細 (お客様の支払いは済み、銀行口座への入金待ち)`),
      head(["受領日", "種類", "店舗", "請求番号", "お客様", "金額"]),
      ...m.uncollected.closingItems.map((x) => row([x.payment.date, UNCOLLECTED_LABEL[x.kind], stores.get(x.storeId) ?? x.storeId, x.invoiceNumber, names.get(x.customerId) ?? "", x.amount])),
      ...prior.map((x) => row(["(以前の残高)", UNCOLLECTED_LABEL[x.kind], x.row.storeId ? (stores.get(x.row.storeId) ?? "") : "", "", openingLabel(x.row), x.amount])),
      row(["合計", "", "", "", "", m.closing.uncollected + prior.reduce((a, x) => a + x.amount, 0)], T),
    ],
    widths: [14, 24, 12, 16, 28, 14],
    page: A4,
  };
}

export function salesSummarySheet(db: Database, c: SheetCtx): XSheet {
  const s = salesSummary(db, c.month, c.inScope);
  const year = summaryYear(db, c.month, c.inScope);
  const n = s.stores.length;
  const num = (v: number | undefined) => v ?? 0;
  const [y, m] = c.month.split("-").map(Number);
  const fy = m >= 7 ? y : y - 1;
  return {
    name: c.month.replace(/-0?/, "."),
    rows: [
      [{ v: `${y}年`, bold: true }, { v: `${m}月`, bold: true }, { v: "売上集計表", bold: true }],
      head(["", ...s.stores.map((x) => x.name), "税別合計", "消費税", "税込合計"]),
      ...s.rows.map((r) => row([r.label, ...s.stores.map((x) => num(r.byStore[x.id]?.net)), r.net, r.tax, r.gross])),
      row(["合計", ...s.stores.map((x) => num(s.total.byStore[x.id]?.net)), s.total.net, s.total.tax, s.total.gross], T),
      row(["税込", ...s.stores.map((x) => num(s.total.byStore[x.id]?.gross)), "", "", s.total.gross]),
      [],
      [{ v: `令和${fy - 2018}年度（${fy}.7～${fy + 1}.6）`, bold: true }, ...Array.from({ length: Math.max(0, n) }, () => ""), { v: "【税別】" }],
      head(["月", "合計", "畳", "襖", "その他"]),
      ...year.map((r) => row(r.source === "none" ? [Number(r.month.slice(5)), "", "", "", ""] : [Number(r.month.slice(5)), r.total, r.tatami, r.fusuma, r.other])),
      row(["年計", ...(["total", "tatami", "fusuma", "other"] as const).map((k) => year.reduce((a, r) => a + r[k], 0))], T),
    ],
    widths: [20, ...s.stores.map(() => 13), 13, 12, 14],
    page: A4L,
  };
}

export function receiptKindsSheet(db: Database, c: SheetCtx): XSheet {
  const r = receiptKinds(db, c.month, c.inScope);
  const stores = db.stores.filter((s) => c.inScope(s.id));
  return {
    name: "入金の種類ごとの集計",
    rows: [
      title(`${ym(c.month)} 入金の種類ごとの集計 (お客様から受け取った額)`),
      head(["種類", "件数", ...stores.map((s) => s.name), "合計", "当月に銀行へ入金 (対象額)"]),
      ...r.rows.map((x) => row([RECEIPT_KIND_LABEL[x.kind], x.count, ...stores.map((s) => x.byStore[s.id] ?? 0), x.total, x.settledGross])),
      row(["合計", r.rows.reduce((a, x) => a + x.count, 0), ...stores.map((s) => r.rows.reduce((a, x) => a + (x.byStore[s.id] ?? 0), 0)), r.total, r.rows.reduce((a, x) => a + x.settledGross, 0)], T),
      [],
      head(["決済会社などからの入金", "", "対象額", "支払手数料など", "実際の銀行入金額"]),
      row(["当月の合計", "", r.gross, r.fee, r.deposit]),
    ],
    widths: [24, 8, ...stores.map(() => 13), 14, 22],
    page: A4L,
  };
}

export function apMonthlySheet(db: Database, c: SheetCtx, scope: ApScope): XSheet {
  const a = apMonthly(db, c.month, { scope, storeId: c.storeId, canView: c.canViewPurchase });
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.name]));
  const mon = Number(c.month.slice(5));
  const prev = mon === 1 ? 12 : mon - 1;
  return {
    name: `${c.month.replace("-", ".")}買掛一覧`,
    rows: [
      title(`${ym(c.month)} 買掛一覧 (${AP_SCOPE_LABEL[scope]})`),
      head(["仕入先", "非インボイス", "区分", "店舗", "科目", `${prev}月残`, `${mon}月仕入`, `${mon}月支払`, `${mon}月残`]),
      ...a.suppliers.flatMap((s) => [
        row([s.name, s.nonInvoice ? "☆" : "", s.books.map((b) => BOOK_AS_LABEL[b]).join("・"), "", "計", s.opening, s.purchases, s.payments, s.closing], T),
        ...s.rows.map((r) => row(["", "", BOOK_AS_LABEL[r.book], stores.get(r.storeId) ?? r.storeId, r.account, r.opening, r.purchases, r.payments, r.closing])),
      ]),
      row(["総計", "", "", "", "", a.totals.opening, a.totals.purchases, a.totals.payments, a.totals.closing], T),
      [],
      head(["計上の区分ごと", "", "", "", "", "前月残", "当月仕入", "当月支払", "当月残"]),
      ...a.byBook.map((r) => row([BOOK_AS_LABEL[r.book], "", "", "", "", r.opening, r.purchases, r.payments, r.closing])),
      [],
      head(["科目ごと", "", "", "", "", "前月残", "当月仕入", "当月支払", "当月残"]),
      ...a.byAccount.map((r) => row([r.account, "", "", "", "", r.opening, r.purchases, r.payments, r.closing])),
    ],
    widths: [28, 10, 12, 12, 18, 13, 13, 13, 13],
    page: A4,
  };
}

export function payPlanSheet(db: Database, c: SheetCtx): XSheet {
  const p = payPlan(db, c.month, { storeId: c.storeId, canView: c.canViewPurchase, inScope: c.inScope });
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const rows: XCell[][] = [title(`${ym(c.month)} 支払予定表`), head(["支払方法", "仕入先", "非インボイス", "前月残", "請求額 (消込額)", "相殺", "調整 (加算)", "手数料", "負担", "振込・支払額", "口座から出る額", "支払済み"])];
  for (const g of p.groups) {
    const label = g.method === "unset" ? "未設定" : PURCHASE_PAY_METHOD_LABEL[g.method];
    for (const r of g.rows) rows.push(row([label, r.name, r.nonInvoice ? "☆" : "", r.opening, clearedOf(r), r.offset, r.add, r.fee, r.fee ? (r.feeBearer === "theirs" ? "先方" : "当方") : "", r.transfer, r.outflow, r.paid]));
    rows.push(row([`${label} 計`, "", "", "", g.invoiced, g.offset, g.add, g.fee, "", g.transfer, g.outflow, g.paid], T));
  }
  if (p.recurring.length) {
    rows.push([], head(["定期の支払", "名前", "店舗", "", "金額", "", "", "", "", "予定日・引落日", "支払方法", "状況"]));
    for (const r of p.recurring) rows.push(row(["", r.item.name, stores.get(r.item.storeId) ?? r.item.storeId, "", r.amount, "", "", "", "", r.date, PURCHASE_PAY_METHOD_LABEL[r.item.method], r.status === "paid" ? "支払済み" : r.status === "skip" ? "取引なし" : "予定"]));
    rows.push(row(["定期の支払 計", "", "", "", p.totals.recurring, "", "", "", "", "", "", ""], T));
  }
  if (p.cash.length) {
    rows.push([], head(["店舗の現金の支払 (現金出納帳)", "店舗", "件数", "", "金額"]));
    for (const x of p.cash) rows.push(row(["", stores.get(x.storeId) ?? x.storeId, x.count, "", x.amount]));
  }
  return { name: `${c.month.replace("-", ".")}支払予定表`, rows, widths: [16, 26, 10, 12, 14, 11, 11, 9, 7, 13, 13, 12], page: A4L };
}

/** 現金出納帳 (1 店舗 1 シート。前月からの繰越 → 行ごとの残高)。accountOf = 税理士に渡す勘定科目の列 (振替伝票と同じ科目) */
export function cashbookSheets(db: Database, c: SheetCtx, accountOf?: (e: Database["cashEntries"][number]) => string | undefined): XSheet[] {
  return db.stores
    .filter((s) => c.inScope(s.id) && (!c.storeId || s.id === c.storeId))
    .map((s): XSheet => {
      const b = cashMonth(db.cashEntries, s.id, c.month);
      return {
        name: `現金出納帳 ${s.name}`,
        rows: [
          title(`${s.name} 現金出納帳 ${ym(c.month)}`),
          head(["日付", "番号", "科目", ...(accountOf ? ["勘定科目"] : []), "相手先", "摘要", "入金", "出金", "残高", "記帳"]),
          row([`${c.month}-01`, "", "前月からの繰越", ...(accountOf ? [""] : []), "", "", "", "", b.opening, ""]),
          ...b.rows.filter((r) => !r.beforeStart).map(({ entry: e, balance }) => row([e.date, e.number, e.account, ...(accountOf ? [accountOf(e) ?? ""] : []), e.counterparty ?? "", e.description, e.direction === "in" ? e.amount : "", e.direction === "out" ? e.amount : "", balance, CASH_SOURCE_LABEL[e.source]])),
          row(["", "", "合計", ...(accountOf ? [""] : []), "", "", b.totalIn, b.totalOut, b.closing, ""], T),
        ],
        widths: [12, 16, 20, ...(accountOf ? [16] : []), 22, 34, 12, 12, 13, 14],
        page: A4L,
      };
    });
}

export function transferSheet(db: Database, c: SheetCtx): XSheet {
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const cats = [...new Set((db.materialTransfers ?? []).filter((t) => t.date.startsWith(c.month)).map((t) => t.itemCategory))];
  const list = (db.materialTransfers ?? []).filter((t) => t.date.startsWith(c.month) && (c.inScope(t.fromStoreId) || c.inScope(t.toStoreId))).sort((a, b) => a.date.localeCompare(b.date));
  const sum = transferSummary(db, c.month).filter((r) => c.inScope(r.storeId));
  const moves = monthlyMovement(db, c.month).filter((r) => c.inScope(r.storeId));
  const mats = new Map((db.materials ?? []).map((m) => [m.id, m.name]));
  return {
    name: "材料移動",
    rows: [
      title(`${ym(c.month)} 材料移動 (店舗間の原価の振替)`),
      head(["日付", "番号", "渡した店舗", "受け取った店舗", "品目", "材料", "数量", "単価 (税抜)", "金額 (税抜)", "メモ"]),
      ...list.map((t) => row([t.date, t.number, stores.get(t.fromStoreId) ?? t.fromStoreId, stores.get(t.toStoreId) ?? t.toStoreId, categoryName(db, t.itemCategory), t.name, t.qty, t.unitCost, t.reversalOf ? -t.amount : t.amount, t.note ?? ""])),
      ...(list.length ? [] : [row(["この月の材料移動はありません", "", "", "", "", "", "", "", "", ""])]),
      [],
      head(["店舗ごとの集計", ...cats.flatMap((k) => [`${categoryName(db, k)} 受取`, `${categoryName(db, k)} 渡し`]), "差引 (材料費の増減)"]),
      ...sum.map((r) => row([stores.get(r.storeId) ?? r.storeId, ...cats.flatMap((k) => [r.received[k] ?? 0, -(r.sent[k] ?? 0)]), r.net])),
      [],
      head(["在庫の移動 (本部の在庫など)", "材料", "受入", "移動の入り", "移動の出", "使用", "廃棄", "返品", "調整"]),
      ...moves.map((r) => row([stores.get(r.storeId) ?? r.storeId, mats.get(r.materialId) ?? r.materialId, ...["receive", "in", "out", "use", "dispose", "return", "adjust"].map((k) => r.cols[k]?.amount ?? 0)])),
    ],
    widths: [22, 16, 14, 14, 14, 24, 10, 12, 13, 24],
    page: A4L,
  };
}
