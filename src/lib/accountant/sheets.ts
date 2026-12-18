import type { Database, PurchaseInvoice, StoreId } from "@/lib/db/types";
import type { XCell, XSheet, XStyle } from "@/lib/xlsx-write";
import { arMonthly, arMonthlyCsv } from "@/lib/ar-monthly";
import { AR_LEDGER_HEADER, RECEIPT_KIND_LABEL, arLedger, arLedgerRows, receiptKinds, type ArBasis } from "@/lib/ar-ledger";
import { arOpeningOf, openingLabel, openingWaiting } from "@/lib/ar-opening";
import { BOOK_AS_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { AP_SCOPE_LABEL, apMonthly, type ApScope } from "@/lib/payables/ap-monthly";
import { clearedOf, payPlan } from "@/lib/payables/schedule";
import { PREPAID_KIND_LABEL, prepaidMonthly } from "@/lib/payables/prepaid";
import { UNCOLLECTED_LABEL } from "@/lib/payment-status";
import { DEPOSIT_KIND_LABEL, depositReport, type DepositKind } from "@/lib/accountant/deposits";
import { transferDetail } from "@/lib/accountant/transfer-detail";
import { cardPurchaseRows } from "@/lib/company-card/journal";
import { storeNumbers } from "@/lib/cash-marks";
import { isAdAccount } from "@/lib/ad-account";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { splitsOf } from "@/lib/payables/book";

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
      // 振込のときに差し引かれた額 (回収値引・会費。お金は受け取っていない。売掛金の消込)
      ...(r.deducted ? [[], head(["振込のときに差し引かれた額", "件数", ...stores.map((s) => s.name), "合計", ""]), ...r.deductions.filter((x) => x.count).map((x) => row([RECEIPT_KIND_LABEL[x.kind], x.count, ...stores.map((s) => x.byStore[s.id] ?? 0), x.total, ""]))] : []),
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
    name: scope === "accrued" ? `${c.month.replace("-", ".")}未払金一覧` : scope === "bulk" ? "区分・科目ごと" : `${c.month.replace("-", ".")}買掛金一覧`,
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

/**
 * 仕入先への前払金 (前払い・過払い) の月の動き (買掛一覧の別のシート。買掛金・未払金の合計は変えない)。
 * 前払金の動きがない月は出さない (undefined = いまの買掛一覧の様式のまま)
 */
export function apPrepaidSheet(db: Database, c: SheetCtx): XSheet | undefined {
  const m = prepaidMonthly(db, c.month, { storeId: c.storeId, inScope: c.inScope });
  if (!m.suppliers.length) return undefined;
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.name]));
  const mon = Number(c.month.slice(5));
  const prev = mon === 1 ? 12 : mon - 1;
  return {
    name: "前払金",
    rows: [
      title(`${ym(c.month)} 前払金 (仕入先への前払い・過払い)`),
      head(["仕入先", "番号", "払った日", "種類", "支払方法", "店舗", `${prev}月残`, `${mon}月の前払`, `${mon}月の充当`, `${mon}月残`, "内容"]),
      ...m.suppliers.flatMap((g) => [
        row([g.name, "", "", "", "", "計", g.opening, g.added, g.applied, g.closing, ""], T),
        ...g.items.map((x) => row(["", x.number, x.date, PREPAID_KIND_LABEL[x.kind], PURCHASE_PAY_METHOD_LABEL[x.method], stores.get(x.storeId) ?? x.storeId, x.opening, x.added, x.applied, x.closing, x.memo])),
      ]),
      row(["総計", "", "", "", "", "", m.totals.opening, m.totals.added, m.totals.applied, m.totals.closing, ""], T),
      [],
      [{ v: "買掛金・未払金の買掛一覧とは別の資産 (前払金) です。充当 = 届いた請求書の支払にあてた額" }],
    ],
    widths: [24, 14, 11, 16, 10, 10, 12, 12, 12, 12, 28],
    page: A4L,
  };
}

/** 支払方法別の一覧 (支払予定表の 2 枚目。口座振替・カード・定期の支払・店舗の現金も含む) */
export function payMethodSheet(db: Database, c: SheetCtx): XSheet {
  const p = payPlan(db, c.month, { storeId: c.storeId, canView: c.canViewPurchase, inScope: c.inScope });
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const rows: XCell[][] = [title(`${ym(c.month)} 支払予定 (支払方法別)`), head(["支払方法", "仕入先", "非インボイス", "前月残", "請求額 (消込額)", "相殺", "調整 (加算)", "手数料", "負担", "振込・支払額", "口座から出る額", "支払済み"])];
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
  return { name: `${c.month.replace("-", ".")}支払方法別`, rows, widths: [16, 26, 10, 12, 14, 11, 11, 9, 7, 13, 13, 12], page: A4L };
}

/** 入金の内訳 (通帳の入金ごとに、お客様・案件・手数料)。2 行目からが 1 件、決済会社などの入金は対象の決済を続けて並べる */
export function depositsSheet(db: Database, c: SheetCtx): XSheet {
  const r = depositReport(db, c.month, c.inScope);
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.name]));
  const day = (v: string) => v.replaceAll("-", "/");
  const rows: XCell[][] = [
    title(`${ym(c.month)} 入金の内訳 (通帳の入金ごと)`),
    head(["入金日", "入金の種類", "対象額", "手数料", "実際の入金額", "お客様の支払日", "お客様", "請求番号", "案件", "店舗", "支払方法", "内訳の金額", "メモ"]),
  ];
  for (const d of r.list) {
    const single = d.details.length === 1 ? d.details[0] : undefined;
    const st: XStyle = d.details.length > 1 ? T : B;
    rows.push(row([day(d.date), d.label, d.gross, d.fee, d.deposit, single ? day(single.date) : "", single ? single.customer : d.details.length ? `${d.details.length} 件` : "", single?.invoiceNumber, single?.orders, single?.storeId ? (stores.get(single.storeId) ?? "") : "", single?.kind, single?.amount, single?.memo || d.note], st));
    if (!single) for (const x of d.details) rows.push(row(["", "", "", "", "", day(x.date), x.customer, x.invoiceNumber, x.orders, x.storeId ? (stores.get(x.storeId) ?? "") : "", x.kind, x.amount, x.memo]));
  }
  rows.push(row(["合計", `${r.total.count} 件`, r.total.gross, r.total.fee, r.total.deposit, "", "", "", "", "", "", "", ""], T), [], head(["", "入金の種類", "対象額", "手数料", "実際の入金額", "件数"]));
  for (const k of Object.keys(DEPOSIT_KIND_LABEL) as DepositKind[]) if (r.byKind[k].count) rows.push(row(["", DEPOSIT_KIND_LABEL[k], r.byKind[k].gross, r.byKind[k].fee, r.byKind[k].deposit, r.byKind[k].count]));
  if (r.other.count) rows.push([], [`支払方法が「その他」の入金 ${r.other.count} 件・${r.other.amount.toLocaleString("ja-JP")} 円は、銀行への入金か分からないため入れていません。`]);
  return { name: "入金の内訳", rows, widths: [12, 30, 13, 11, 14, 13, 26, 15, 36, 10, 20, 13, 26], page: { ...A4L, fitToWidth: true } };
}

/** 総合振込の内訳 (仕入先 × 店舗 × 科目と、相殺・調整・手数料・振込額) */
export function transferDetailSheet(db: Database, c: SheetCtx): XSheet {
  const d = transferDetail(db, c.month, { storeId: c.storeId, canView: c.canViewPurchase, inScope: c.inScope });
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.name]));
  const rows: XCell[][] = [
    title(`${ym(c.month)} 総合振込の内訳 (仕入先・店舗・科目ごと)`),
    head(["コード", "仕入先", "非インボイス", "区分", "店舗", "科目", "請求の月", "金額", "相殺", "調整 (加算)", "振込手数料", "負担", "振込額", "口座から出る額", "支払済み"]),
  ];
  for (const r of d.rows) {
    rows.push(row([r.code, r.name, r.nonInvoice ? "☆" : "", "", "", "計", "", r.invoiced, r.offset, r.add, r.fee, r.fee ? (r.feeBearer === "theirs" ? "先方" : "当方") : "", r.transfer, r.outflow, r.paid], T));
    for (const l of r.lines) rows.push(row(["", "", "", BOOK_AS_LABEL[l.book], stores.get(l.storeId) ?? l.storeId, l.account, l.billed.replace("-", "/"), l.amount, "", "", "", "", "", "", ""]));
  }
  const t = d.totals;
  rows.push(row(["", "総計", "", "", "", `${d.rows.length} 社`, "", t.invoiced, t.offset, t.add, t.fee, "", t.transfer, t.outflow, t.paid], T), []);
  rows.push(head(["", "照合", "金額"]));
  for (const [k, v] of [["振込額の合計", t.transfer], ["＋ 先方負担の手数料 (振込額から差し引いた額)", t.feeTheirs], ["＋ 相殺", t.offset], ["− 調整 (加算)", -t.add], ["＝ 買掛金などの消込額 (請求額の合計)", t.transfer + t.feeTheirs + t.offset - t.add], ["支払手数料 (当方負担)", t.feeOurs], ["口座から出る額 (振込額 + 手数料)", t.outflow]] as [string, number][]) rows.push(row(["", k, v]));
  const group = (label: string, list: [string, number][]) => rows.push([], head(["", label, "金額"]), ...list.map(([k, v]) => row(["", k, v])));
  group("計上の区分ごと", d.byBook.map((x) => [BOOK_AS_LABEL[x.book], x.amount]));
  group("科目ごと", d.byAccount.map((x) => [x.account, x.amount]));
  group("店舗ごと", d.byStore.map((x) => [stores.get(x.storeId) ?? x.storeId, x.amount]));
  return { name: "総合振込の内訳", rows, widths: [8, 40, 11, 14, 10, 18, 10, 13, 11, 11, 11, 7, 13, 14, 13], page: { ...A4L, fitToWidth: true } };
}

/** 会社のカードの購入明細 (利用した月。品目ごとの 勘定科目・店番・税率・非インボイス。src/lib/company-card/journal.ts) */
export function cardPurchaseSheet(db: Database, c: SheetCtx): XSheet {
  const list = cardPurchaseRows(db, c.month, c.inScope);
  const numbers = storeNumbers(db);
  const day = (v: string) => v.replaceAll("-", "/");
  const rows: XCell[][] = [title(`${ym(c.month)} 会社のカードの購入明細 (利用日の月)`), head(["利用日", "カード", "利用先", "品名", "勘定科目", "店番", "税率", "非インボイス", "金額 (税込)", "経費の番号", "状況"])];
  for (const r of list) rows.push(row([day(r.date), r.card ?? "", r.merchant, r.name, r.account, r.storeId ? (numbers.get(r.storeId) ?? "") : "", r.account ? (r.reduced ? "8%" : "10%") : "", r.nonInvoice ? "非" : "", r.amount, r.expense ?? "", r.status]));
  const total = list.reduce((a, r) => a + r.amount, 0);
  rows.push(row(["合計", "", `${list.length} 行`, "", "", "", "", "", total, "", ""], T));
  const open = list.filter((r) => !r.account && r.status !== "対象外");
  if (open.length) rows.push([], [`振り分け待ちの行が ${open.length} 行あります (会社のカードの利用明細で登録してください)。`]);
  const byAcc = new Map<string, number>();
  for (const r of list) if (r.account) byAcc.set(`${r.account}|${r.reduced ? "8%" : "10%"}|${r.nonInvoice ? "非" : ""}`, (byAcc.get(`${r.account}|${r.reduced ? "8%" : "10%"}|${r.nonInvoice ? "非" : ""}`) ?? 0) + r.amount);
  rows.push([], head(["", "", "", "勘定科目ごと", "勘定科目", "", "税率", "非インボイス", "金額"]));
  for (const [k, v] of [...byAcc].sort()) {
    const [acc, rate, non] = k.split("|");
    rows.push(row(["", "", "", "", acc, "", rate, non, v]));
  }
  return { name: "会社のカードの購入明細", rows, widths: [11, 10, 26, 44, 16, 6, 7, 10, 13, 16, 14], page: { ...A4L, fitToWidth: true } };
}

/**
 * 広告宣伝費の内訳 (お客様のご指示 2026-12-18「■3」: 広告関係の仕入先ごとに、本部按分の金額と各店舗の独自経費の金額が分かるように)。
 * その月の請求日の仕入請求書 (支払方法を問わない。引き継いだ以前の買掛残高・支払却下は除く) の広告宣伝費の内訳と、その月の日付の経費 (却下・差戻しを除く) の広告宣伝費。
 * 本部 = 本部按分 / 店舗 = その店舗の独自経費。各店舗への按分の計算は税理士事務所が行うため、ここでは分けない
 */
export function adSplitSheet(db: Database, c: SheetCtx): XSheet {
  const from = `${c.month}-01`;
  const to = `${c.month}-31`;
  const hq = new Set(db.stores.filter((s) => s.kind === "hq").map((s) => s.id));
  const own = db.stores.filter((s) => s.kind !== "hq");
  const shortOf = (id: StoreId) => {
    const st = db.stores.find((s) => s.id === id);
    return (st?.shortName || st?.name || id).replace(/店$/, "");
  };
  const kindOf = (id: StoreId) => (hq.has(id) ? "本部按分" : "店舗独自");
  const day = (v: string) => v.replaceAll("-", "/");
  const detail: { date: string; party: string; number: string; storeId: StoreId; amount: number; note: string; source: string }[] = [];
  for (const p of db.purchases) {
    if (p.status === "rejected" || isOpeningPurchase(p) || p.invoiceDate < from || p.invoiceDate > to || !c.canViewPurchase(p)) continue;
    for (const sp of splitsOf(p)) {
      if (!isAdAccount(sp.account) || (c.storeId && sp.storeId !== c.storeId)) continue;
      const sup = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "(仕入先不明)";
      detail.push({ date: p.invoiceDate, party: sup, number: p.number, storeId: sp.storeId, amount: sp.amount, note: (p.items ?? []).map((i) => i.name).join("・").slice(0, 80), source: "仕入請求書" });
    }
  }
  for (const e of db.expenses) {
    if (["draft", "rejected", "denied"].includes(e.status) || e.date < from || e.date > to || !isAdAccount(e.account) || !c.inScope(e.storeId)) continue;
    detail.push({ date: e.date, party: e.vendor || "(支払先なし)", number: e.number, storeId: e.storeId, amount: e.amount, note: (e.description ?? "").slice(0, 80), source: "経費" });
  }
  detail.sort((a, b) => a.party.localeCompare(b.party, "ja") || a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  // 仕入先・支払先ごとの 本部按分 / 店舗ごとの独自経費
  const parties = new Map<string, Map<string, number>>();
  for (const d of detail) {
    const m = parties.get(d.party) ?? new Map<string, number>();
    const k = hq.has(d.storeId) ? "hq" : d.storeId;
    m.set(k, (m.get(k) ?? 0) + d.amount);
    parties.set(d.party, m);
  }
  const cols = ["hq", ...own.map((s) => s.id)];
  const rows: XCell[][] = [title(`${ym(c.month)} 広告宣伝費の内訳 (本部按分・店舗独自)`), ["本部按分 = 本部の広告宣伝費 (各店舗への按分は税理士事務所)。店舗独自 = 請求書の明細に「店舗独自」と書かれた、その店舗の独自経費"], []];
  rows.push(head(["仕入先・支払先", "本部按分", ...own.map((s) => `${shortOf(s.id)} 独自`), "合計"]));
  const sums = cols.map(() => 0);
  for (const [party, m] of [...parties].sort(([a], [b]) => a.localeCompare(b, "ja"))) {
    const v = cols.map((k) => m.get(k) ?? 0);
    v.forEach((x, i) => (sums[i] += x));
    rows.push(row([party, ...v.map((x) => x || ""), v.reduce((a, x) => a + x, 0)]));
  }
  rows.push(row(["合計", ...sums, sums.reduce((a, x) => a + x, 0)], T));
  rows.push([], head(["日付", "仕入先・支払先", "番号", "区分", "店舗", "金額 (税込)", "明細・内容", "元の記録"]));
  for (const d of detail) rows.push(row([day(d.date), d.party, d.number, kindOf(d.storeId), hq.has(d.storeId) ? "本部" : shortOf(d.storeId), d.amount, d.note, d.source]));
  if (!detail.length) rows.push(["この月の広告宣伝費はありません。"]);
  return { name: "広告宣伝費の内訳", rows, widths: [26, 14, 26, 10, 8, 13, 44, 12], page: { ...A4L, fitToWidth: true } };
}
