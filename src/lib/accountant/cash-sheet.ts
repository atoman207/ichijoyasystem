import type { CashEntry, Database, Payment, Store } from "@/lib/db/types";
import type { XBorders, XCell, XLine, XSheet, XStyle } from "@/lib/xlsx-write";
import { accountingSettings, cashJournalAccountOf } from "@/lib/accounting";
import { VOUCHER_SALE_ACCOUNT } from "@/lib/payments";
import { bankOfEntry } from "@/lib/cash-bank";
import { cashMonth } from "@/lib/cashbook";
import { cashMarksOf, storeNumbers } from "@/lib/cash-marks";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS } from "@/lib/constants";
import { bookAsOf, splitsOf } from "@/lib/payables/book";
import type { SheetCtx } from "@/lib/accountant/sheets";

/**
 * 税理士事務所に渡す現金出納帳 (お客様の「本部・店舗出納帳」の様式。店舗ごとに 1 シート「2026.9合志」)
 * ------------------------------------------------------------
 * 月・日・勘定科目・摘要・店番・税率・インボイス・入金・出金・差引残高。月は最初の行だけ、日は変わったときだけ書く。
 * 差引残高は数式 (行を直しても合う)。右側に店番の表と、商品券を使った入金の「プレミアム商品券 額面」。
 * お客様の様式では 中央店・玉名店・西店に店番の列がないが、社内総合マニュアル「仕様の統一」に合わせて全店舗を合志店の様式にそろえる
 */

const RED = "FF0000";
const BLUE = "0000FF";
const dblR: XLine = { style: "double", color: RED };
const medR: XLine = { style: "medium", color: RED };
const thinB: XLine = { style: "thin", color: BLUE };
const thinR: XLine = { style: "thin", color: RED };
const black: XLine = { style: "thin" };

/** 列 (A〜L) の縦の罫線 */
const COL: { left?: XLine; right?: XLine }[] = [
  { left: medR, right: thinB }, // 月
  { right: dblR }, // 日
  { left: dblR, right: dblR }, // 勘定科目
  { left: dblR }, // 摘要 D:F
  {},
  { right: dblR },
  { left: dblR, right: dblR }, // 店番
  { left: dblR, right: dblR }, // 税率
  { left: dblR, right: dblR }, // インボイス
  { left: dblR, right: dblR }, // 入金
  { left: dblR, right: dblR }, // 出金
  { left: dblR, right: medR }, // 差引残高
];

const line = (i: number, top: XLine, bottom: XLine | undefined): XBorders => ({ ...COL[i], top, ...(bottom ? { bottom } : {}) });

const withPartner = (text: string, partner: string | undefined): string => {
  const t = text.trim();
  const p = (partner ?? "").trim();
  if (!p || t.includes(p)) return t || p;
  return t ? `${t}（${p}）` : p;
};

export interface CashSheetRow {
  day: number;
  account: string;
  text: string;
  /** 店番 (複数の店舗の内訳のときは「1・5」) */
  burden: string;
  reduced: boolean;
  nonInvoice: boolean;
  in?: number;
  out?: number;
  balance: number;
  /** プレミアム商品券の額面 (表の右に書く) */
  voucher?: number;
}

/** 出納帳の行 (現金のない商品券だけの支払いには、お客様の書き方と同じ「売掛金 0 円」の行を足す。残高は変わらない) */
export function cashSheetRows(db: Database, store: Pick<Store, "id">, month: string): { opening: number; openingDay: number; rows: CashSheetRow[]; closing: number } {
  const b = cashMonth(db.cashEntries, store.id, month);
  const s = accountingSettings(db);
  const accountOf = cashJournalAccountOf(db);
  const marksOf = cashMarksOf(db);
  const numbers = storeNumbers(db);
  const pays = new Map(db.payments.map((p) => [p.id, p]));
  const expenses = new Map(db.expenses.map((x) => [x.id, x]));
  const purchases = new Map(db.purchases.map((x) => [x.id, x]));
  const suppliers = new Map(db.suppliers.map((x) => [x.id, x]));
  const list = b.rows.filter((r) => !r.beforeStart && r.entry.source !== "opening");
  const paymentOf = (c: CashEntry): Payment | undefined => (c.source === "payment" && c.sourceId ? pays.get(c.sourceId) : undefined);
  const isVoucherSale = (c: CashEntry) => c.source === "payment" && (paymentOf(c)?.method === "voucher" || (!paymentOf(c) && c.account === VOUCHER_SALE_ACCOUNT));
  // 商品券の額面を書く行: 同じ日の同じ請求書の 売掛金 (現金) の行
  const faceOn = new Map<string, number>();
  const zeroBefore = new Set<string>();
  for (const { entry: c } of list) {
    if (!isVoucherSale(c)) continue;
    const p = paymentOf(c);
    if (!p) continue;
    const cash = list.find(({ entry: x }) => x.date === c.date && paymentOf(x)?.invoiceId === p.invoiceId && paymentOf(x)?.method === "cash");
    if (cash) faceOn.set(cash.entry.id, (faceOn.get(cash.entry.id) ?? 0) + p.amount);
    else zeroBefore.add(c.id);
  }
  const rows: CashSheetRow[] = [];
  let balance = b.opening;
  // 繰越 (帳簿の始まり) の月は、繰越の額を前月繰越の行に書く
  const start = b.rows.filter((r) => !r.beforeStart && r.entry.source === "opening");
  const opening = start.reduce((a, r) => a + r.entry.amount, 0);
  balance += opening;
  for (const { entry: c } of list) {
    const p = paymentOf(c);
    const m = marksOf(c);
    const base = { day: Number(c.date.slice(8, 10)), burden: m.burden.map((id) => numbers.get(id) ?? "").filter((x) => x !== "").join("・"), reduced: m.reduced, nonInvoice: m.nonInvoice };
    let account = accountOf(c);
    let text: string;
    if (c.source === "payment" || c.source === "payment_void") text = c.source === "payment_void" ? withPartner("入金の取消し", c.counterparty) : (c.counterparty ?? c.description);
    else if (c.source === "expense") {
      const e = c.sourceId ? expenses.get(c.sourceId) : undefined;
      text = e ? withPartner(e.description, e.vendor) : withPartner(c.description, c.counterparty);
    } else if (c.source === "purchase") {
      const x = c.sourceId ? purchases.get(c.sourceId) : undefined;
      const sup = x ? suppliers.get(x.supplierId) : undefined;
      text = x ? withPartner(x.description, sup?.name ?? c.counterparty) : withPartner(c.description, c.counterparty);
      // 買掛金・未払金にした仕入は消込、支払時に計上する仕入は仕入の科目 (会計データの仕訳と同じ)
      if (x) {
        const book = bookAsOf(x, sup);
        account = book === "payable" ? s.payable : book === "accrued" ? s.accrued : [...new Set(splitsOf(x).map((v) => (x.splits?.length ? v.account : x.account) || s.purchaseDefault))].join("・");
      }
    } else if (c.account === CASH_OUT_ACCOUNTS[0] || c.account === CASH_IN_ACCOUNTS[2]) {
      const { bank, rest } = bankOfEntry(c);
      const word = c.direction === "out" ? "預入" : "引出";
      if (bank) account = bank;
      text = !rest ? word : /預|入金|引/.test(rest) ? rest : `${word}（${rest}）`;
    } else text = withPartner(c.description, c.counterparty);
    if (zeroBefore.has(c.id) && p) rows.push({ ...base, account: s.receivable, text, in: 0, balance, voucher: p.amount });
    balance += c.direction === "in" ? c.amount : -c.amount;
    rows.push({ ...base, account, text, ...(c.direction === "in" ? { in: c.amount } : { out: c.amount }), balance, ...(faceOn.has(c.id) ? { voucher: faceOn.get(c.id) } : {}) });
  }
  return { opening: b.opening + opening, openingDay: start.length ? Number(start[0].entry.date.slice(8, 10)) : 1, rows, closing: b.closing };
}

/** 店舗の名前 (シート名・店番の表): 「合志」「本部」 */
const shortOf = (s: Pick<Store, "name" | "shortName" | "kind">): string => (s.kind === "hq" ? "本部" : (s.shortName || s.name).replace(/店$/, ""));

function cashSheet(db: Database, store: Store, month: string): XSheet {
  const { opening, openingDay, rows: data } = cashSheetRows(db, store, month);
  const [y, m] = month.split("-").map(Number);
  const numbers = storeNumbers(db);
  const legend = [...db.stores].filter((x) => !x.closedOn).sort((a, b) => (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0));
  const ten: XStyle = { size: 10 };
  const rows: XCell[][] = [];
  const box: XStyle = { borders: { left: black, right: black, top: black, bottom: black } };
  // 1 行目: No. 1 / 2 行目: 2026 年 9 月 現金出納帳
  rows.push([{ v: "No.", borders: { bottom: black } }, { v: 1, borders: { bottom: black } }]);
  const t: XStyle = { bold: true, size: 12, borders: { bottom: { style: "double" } }, align: "center" };
  rows.push(["", "", "", { v: y, ...t, align: "right" }, { v: "年", ...t }, { v: "", ...t }, { v: m, ...t }, { v: "月", ...t }, { v: "", ...t }, { v: "現金出納帳", ...t }, { v: "", ...t }]);
  rows.push([]);
  // 見出し (4・5 行目を結合)
  const HEAD = ["月", "日", "勘定科目", "摘　要", "", "", "店番", "税率", "インボイス", "入金", "出金", "差引残高"];
  const headCells = (top: boolean): XCell[] => HEAD.map((v, i) => ({ v: top ? v : "", size: v === "インボイス" ? 6 : 10, align: "center", borders: { ...COL[i], ...(top ? { top: medR } : { bottom: thinB }) } }));
  rows.push(headCells(true), headCells(false));
  const cells = (v: (string | number)[], formula?: string): XCell[] =>
    v.map((x, i) => ({
      v: x,
      ...ten,
      borders: line(i, thinB, thinB),
      ...(i >= 6 && i <= 8 ? { align: "center" as const } : {}),
      ...(i === 2 || i === 3 ? { shrink: true } : {}),
      ...(i >= 9 ? { num: true } : {}),
      ...(i === 11 ? { borders: { left: thinR, right: medR, top: thinB, bottom: thinB } } : {}),
      ...(i === 11 && formula ? { f: formula } : {}),
    }));
  rows.push(cells([m, openingDay, "", "前月繰越", "", "", "", "", "", "", "", opening]));
  let day = openingDay;
  for (const r of data) {
    const n = rows.length + 1;
    const row = cells(["", r.day === day ? "" : r.day, r.account, r.text, "", "", r.burden, r.reduced ? "8%" : "", r.nonInvoice ? "非" : "", r.in ?? "", r.out ?? "", r.balance], `IF(AND(J${n}="",K${n}=""),"",L${n - 1}+J${n}-K${n})`);
    if (r.voucher) row.push({ v: "プレミアム商品券", size: 10 }, "", { v: r.voucher, num: true, size: 10 });
    rows.push(row);
    day = r.day;
  }
  const lastRow = rows.length;
  // 店番の表 (見出しの行までに収め、行の右に書く商品券の額面と重ならないようにする。店舗が 6 つ以上なら右へずらす)
  const at = legend.length > 5 ? 16 : 12;
  const put = (ri: number, ci: number, c: XCell) => {
    while (rows.length <= ri) rows.push([]);
    while (rows[ri].length < ci) rows[ri].push("");
    rows[ri][ci] = c;
  };
  put(0, at, { v: "店番", ...box, align: "center" });
  put(0, at + 1, { v: "", ...box });
  legend.forEach((x, i) => {
    put(1 + i, at, { v: numbers.get(x.id) ?? "", ...box, align: "center" });
    put(1 + i, at + 1, { v: x.kind === "hq" ? "本部" : x.name, ...box });
  });
  const merges = ["A4:A5", "B4:B5", "C4:C5", "D4:F5", "G4:G5", "H4:H5", "I4:I5", "J4:J5", "K4:K5", "L4:L5", "J2:K2"];
  for (let i = 6; i <= lastRow; i++) merges.push(`D${i}:F${i}`);
  return {
    name: `${y}.${m}${shortOf(store)}`,
    rows,
    widths: [3.9, 4, 12.5, 9, 9, 6, 4.5, 5, 5, 9.3, 9.3, 9.8, 5.6, 11.5, 9, 10.5],
    heights: rows.map((_, i) => (i === 1 ? 15 : 13.5)),
    merges,
    page: { paper: 9, orientation: "landscape", margins: { left: 0.24, right: 0.24, top: 0.75, bottom: 0.35, header: 0.31, footer: 0.31 } },
  };
}

/** 現金出納帳 (店番の順に 1 店舗 1 シート。記帳のない本部は出さない) */
export function cashbookSheets(db: Database, c: SheetCtx): XSheet[] {
  const numbers = storeNumbers(db);
  const list = db.stores
    .filter((s) => c.inScope(s.id) && (!c.storeId || s.id === c.storeId))
    .filter((s) => s.kind !== "hq" || s.id === c.storeId || db.cashEntries.some((e) => e.storeId === s.id))
    .sort((a, b) => (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0));
  return list.map((s) => cashSheet(db, s, c.month));
}
