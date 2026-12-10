import type { CashEntry, Database, Invoice, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { manualSlipRows, manualSlipsIn } from "@/lib/manual-slips";
import { openAdvanceHolds } from "@/lib/advance-holds";
import { DEDUCTION_LABEL, isDeduction } from "@/lib/payment-deduction";
import { bookAmountOf, premiumWaitOf, uncollectedAmount, uncollectedKind, UNCOLLECTED_LABEL, type UncollectedKind } from "@/lib/payment-status";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { prepaidList, prepaidUseIndex } from "@/lib/payables/prepaid";
import { settlementsOf } from "@/lib/settlements";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS, EXPENSE_ACCOUNTS, EXPENSE_METHOD_LABEL, PAYMENT_METHOD_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { encodeShiftJis } from "@/lib/sjis";
import { awaitsCompletion, invoiceOrderIds, isRecognizedSale, liveInvoicesOfOrder, orderTaxIndex } from "@/lib/billing";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { bookAsOf, splitsOf } from "@/lib/payables/book";
import { apportion } from "@/lib/mgmt/decimal";
import { isMarkEntry, reducedTaxOf } from "@/lib/cash-marks";
import { cashAccountsOf, isCustomAccount, type CashAccountMaster } from "@/lib/cash-accounts";
import { expenseCashStore } from "@/lib/expense-cash";

/**
 * 会計処理用のデータ (仕訳・明細) の出力
 * ------------------------------------------------------------
 * システムに記録した取引から、期間 (日付) を指定して仕訳を作る。
 *   売上   受注の売上計上日 (= 施工完了日。個人・法人とも)   借方 売掛金 / 貸方 売上高
 *          (2026-11-23 お客様のご指示「■4」: 経営ダッシュボードと同じ日付。請求書の発行日 (まとめ請求の締め日など) とは別)
 *          受注で計上できない請求書 (受注が見つからない・移行データの受注の請求書) だけは、従来どおり請求書の発行日
 *   入金   入金日                借方 現金・普通預金・未収入金 (カード・電子決済) / 貸方 売掛金 (まとめ請求の入金も 1 件ずつ)
 *          商品券は 借方 商品券 (額面) / 貸方 売掛金、その場で販売した代金は 借方 現金 / 貸方 商品券、プレミアム分・換金の入金は 借方 普通預金 / 貸方 商品券
 *          (社内総合マニュアル【事務】11 の振替伝票の決まり。お客様のご要望 2026-12-03)
 *   前受   売上計上の月より前の月の入金は 貸方 前受金 で受け、売上計上日に 借方 前受金 / 貸方 売掛金 (同じ月のうちに売上になる入金は、はじめから売掛金)
 *   決済   決済会社からの入金日  借方 普通預金 (実際の入金額)・支払手数料 / 貸方 未収入金。入金 1 件ずつではなく、銀行への振込 1 回ごとにまとめる
 *          (税理士事務所の回答 2026-12-03「■3」。通帳の 1 行 = 普通預金の金額)
 *   経費   経費の日付 (承認済み・精算済み)   借方 経費の勘定科目 / 貸方 未払金 (立替・カード)
 *   精算   精算日 (現金・振込の経費)         借方 未払金 / 貸方 現金・普通預金
 *   仕入   請求日 (却下を除く)   借方 仕入の勘定科目  / 貸方 買掛金・未払金 (計上の区分。総合振込 = 買掛金か未払金)
 *          計上の区分が「支払時に計上」(都度振込・口座振替・カード・現金) の仕入は請求日には計上しない (お客様のご回答 2026-12-03「■6」)
 *   支払   支払日                借方 買掛金・未払金  / 貸方 普通預金・現金・未払金。「支払時に計上」は 借方 仕入の勘定科目 (店舗 × 科目の内訳) / 貸方 普通預金・現金
 *          出す支払方法は設定 (accounting_scope。既定は 総合振込と現金): お客様は総合振込以外 (口座振替・都度振込など) を通帳から仕訳している (2026-11-23「■5」)
 *   現金出納 手入力の入出金 (銀行預入・小口現金の補充など)。入金・精算・仕入の支払から自動で記帳した行は上の仕訳と重なるため除く
 * 勘定科目名と税区分は 設定 → 会計データ で会計ソフトの設定に合わせる (settings の id = "accounting")。
 * 部門には店舗名を入れる (設定で止められる)。販売管理ソフトから移行した過去の売上 (source = import の受注。入金済み・請求書なし) は、
 * 移行前の会計で処理済みのため含めない (過去の期間の仕訳は変わらない)
 */

export interface AccountingSettings {
  cash: string;
  bank: string;
  /** 店舗どうし・本部との小口現金の受け渡し (釣り銭など。お客様の出納帳の勘定科目) */
  pettyCash: string;
  receivable: string;
  cardReceivable: string;
  /** 前受金 (売上計上日より前の入金。売上計上日に売掛金へ充当) */
  advance: string;
  /** 自社で販売した商品券 (販売の代金を受けた科目。使われたときに売掛金と相殺) */
  voucherOwn: string;
  /** 自社の商品券のプレミアム分で、入金されないもの (自社の負担) */
  voucherPremium: string;
  /** 自治体などの商品券 (換金するまで)・自社の商品券のプレミアム分 (銀行に入金されるまで) */
  voucherReceivable: string;
  /** 決済会社の支払手数料 (カード・電子決済の振込の 対象額 − 実際の銀行入金額) */
  settleFee: string;
  sales: string;
  payable: string;
  accrued: string;
  /** 仕入先への前払金 (請求書の前の支払・過払い。src/lib/payables/prepaid.ts) */
  prepaid: string;
  purchaseDefault: string;
  suspenseIn: string;
  suspenseOut: string;
  miscIncome: string;
  taxSales: string;
  taxPurchase: string;
  taxNone: string;
  /** お客様が振込のときに差し引いた振込手数料 (回収値引)・安全協力会費など (会費) の科目と税区分 (お客様のご指示 2026-12-07。src/lib/payment-deduction.ts) */
  collectDiscount: string;
  dues: string;
  taxCollectDiscount: string;
  taxDues: string;
  /** 決済手数料の税区分 (お客様のご回答 2026-12-03: PayPay = 課税仕入 10% / カード = 非課税仕入) */
  taxFeePaypay: string;
  taxFeeCard: string;
  /** 部門に店舗名を入れる */
  storeAsDepartment: boolean;
  /**
   * 前受金にするのは月をまたぐ入金だけ (既定)。同じ月のうちに売上になる入金は、はじめから売掛金の回収にして振替伝票を作らない
   * (社内総合マニュアル【事務】11「前受金でも月内に処理が終わるものに関しては振替伝票を発行せずに売掛金として処理する」「月をまたぐ場合は必要」)
   */
  advanceAcrossMonths: boolean;
  /** カード・電子決済の 売掛金 → 未収入金 の振替も振替伝票に入れる (既定。税理士事務所の確認 2026-12-02「問題ない」) */
  slipCards: boolean;
}

/** 会計データの設定のうち、オン・オフで選ぶもの */
export const ACCOUNTING_FLAGS = ["storeAsDepartment", "advanceAcrossMonths", "slipCards"] as const;
export type AccountingFlag = (typeof ACCOUNTING_FLAGS)[number];

export const ACCOUNTING_SETTINGS_ID = "accounting";

export const DEFAULT_ACCOUNTING: AccountingSettings = {
  cash: "現金",
  bank: "普通預金",
  pettyCash: "小口現金",
  receivable: "売掛金",
  cardReceivable: "未収入金",
  advance: "前受金",
  // 商品券の使用は 商品券 (額面) / 売掛金、販売の代金は 現金 / 商品券、プレミアム分の入金は 普通預金 / 商品券 (社内総合マニュアル【事務】11 の仕訳)。
  // 商品券の科目の残高 = まだ銀行に入っていないプレミアム分・換金待ち
  voucherOwn: "商品券",
  voucherPremium: "売上値引高",
  voucherReceivable: "商品券",
  settleFee: "支払手数料",
  sales: "売上高",
  payable: "買掛金",
  accrued: "未払金",
  prepaid: "前払金",
  purchaseDefault: "仕入高",
  suspenseIn: "仮受金",
  suspenseOut: "仮払金",
  miscIncome: "雑収入",
  taxSales: "課税売上10%",
  taxPurchase: "課対仕入10%",
  taxNone: "対象外",
  collectDiscount: "売上値引高",
  dues: "諸会費",
  taxCollectDiscount: "課税売上10%",
  taxDues: "対象外",
  taxFeePaypay: "課対仕入10%",
  taxFeeCard: "非課税仕入",
  storeAsDepartment: true,
  advanceAcrossMonths: true,
  slipCards: true,
};

export const ACCOUNTING_LABEL: Record<Exclude<keyof AccountingSettings, AccountingFlag>, string> = {
  cash: "現金",
  bank: "預金 (振込の入出金)",
  pettyCash: "小口現金 (店舗どうしの釣り銭などの受け渡し)",
  receivable: "売掛金",
  cardReceivable: "カード・電子決済の未入金",
  advance: "前受金 (売上計上の前の入金)",
  voucherOwn: "自社の商品券 (販売の代金・使用)",
  voucherPremium: "自社の商品券のプレミアム分 (入金されないもの)",
  voucherReceivable: "商品券の換金待ち・自社の商品券のプレミアム分の入金待ち",
  settleFee: "決済会社の支払手数料 (カード・電子決済の振込の差額)",
  sales: "売上",
  payable: "買掛金",
  accrued: "未払金 (経費の立替・カード)",
  prepaid: "前払金 (仕入先への請求書の前の支払・過払い)",
  purchaseDefault: "仕入 (科目の指定がないとき)",
  suspenseIn: "その他の入金の相手科目",
  suspenseOut: "その他の出金の相手科目",
  miscIncome: "雑収入",
  taxSales: "税区分: 売上",
  taxPurchase: "税区分: 経費・仕入",
  taxNone: "税区分: 対象外 (入金・支払・振替)",
  taxFeePaypay: "税区分: 電子決済 (PayPay など) の手数料",
  taxFeeCard: "税区分: カードの手数料",
  collectDiscount: "回収値引 (お客様が振込手数料を差し引いて振り込んだ分)",
  dues: "会費 (お客様が安全協力会費などを差し引いて振り込んだ分)",
  taxCollectDiscount: "税区分: 回収値引",
  taxDues: "税区分: 会費",
};

export function accountingSettings(db: Pick<Database, "settings">): AccountingSettings {
  const v = (db.settings ?? []).find((s) => s.id === ACCOUNTING_SETTINGS_ID)?.value ?? {};
  const out = { ...DEFAULT_ACCOUNTING };
  for (const k of Object.keys(ACCOUNTING_LABEL) as (keyof typeof ACCOUNTING_LABEL)[]) {
    const x = v[k];
    if (typeof x === "string" && x.trim()) out[k] = x.trim().slice(0, 40);
  }
  for (const k of ACCOUNTING_FLAGS) if (typeof v[k] === "boolean") out[k] = v[k];
  return out;
}

/* ---------------- 会計データに出す範囲 (仕入の支払) ---------------- */

export const ACCOUNTING_SCOPE_ID = "accounting_scope";

export interface AccountingScope {
  /** 仕入の支払 (買掛金 / 預金・現金) の仕訳を出す支払方法。ほかの方法は通帳から仕訳する (会計データに出さない) */
  paymentMethods: PurchasePayMethod[];
  /** 上の方法以外で払う、買掛金・未払金にした仕入の計上 (仕入 / 買掛金・未払金) を出すか。exclude = 出さない (通帳から 仕入 / 普通預金 で仕訳しているとき) */
  nonBulkPurchases: "include" | "exclude";
}

/**
 * 既定: 総合振込と現金の支払だけを出す。お客様は総合振込以外 (口座振替・都度振込・カードなど) を各銀行口座の通帳から仕訳しているため (2026-11-23)。
 * 現金は通帳に出ないため出す (現金出納帳の自動の行は仕訳に重ねない)。仕入の計上 (仕入 / 買掛金・未払金) は、計上の区分が買掛金・未払金のものを出す
 */
export const DEFAULT_ACCOUNTING_SCOPE: AccountingScope = { paymentMethods: ["bulk_transfer", "cash"], nonBulkPurchases: "include" };

export function accountingScope(db: Pick<Database, "settings">): AccountingScope {
  const v = (db.settings ?? []).find((s) => s.id === ACCOUNTING_SCOPE_ID)?.value ?? {};
  const all = Object.keys(PURCHASE_PAY_METHOD_LABEL) as PurchasePayMethod[];
  const methods = Array.isArray(v.paymentMethods) ? (v.paymentMethods as unknown[]).filter((m): m is PurchasePayMethod => typeof m === "string" && (all as string[]).includes(m)) : DEFAULT_ACCOUNTING_SCOPE.paymentMethods;
  return { paymentMethods: methods, nonBulkPurchases: v.nonBulkPurchases === "exclude" ? "exclude" : "include" };
}

/** 会計データに出さない仕入の支払 (通帳から仕訳するもの) の件数・金額 (画面の確認用) */
export function excludedPayments(db: Database, q: JournalQuery): { count: number; amount: number; byMethod: { method: PurchasePayMethod; count: number; amount: number }[] } {
  const scope = accountingScope(db);
  const by = new Map<PurchasePayMethod, { count: number; amount: number }>();
  for (const p of db.purchases) {
    if (p.status !== "paid" || !inRange(p.paidAt, q) || (q.storeId && p.storeId !== q.storeId)) continue;
    const m = p.payMethod ?? "transfer";
    if (scope.paymentMethods.includes(m)) continue;
    const r = by.get(m) ?? { count: 0, amount: 0 };
    r.count += 1;
    r.amount += p.amount;
    by.set(m, r);
  }
  const byMethod = [...by.entries()].map(([method, v]) => ({ method, ...v }));
  return { count: byMethod.reduce((a, r) => a + r.count, 0), amount: byMethod.reduce((a, r) => a + r.amount, 0), byMethod };
}

export type JournalKind = "sales" | "receipt" | "settle" | "transfer" | "expense" | "reimburse" | "purchase" | "payment" | "cash";

export const JOURNAL_KIND_LABEL: Record<JournalKind, string> = {
  sales: "売上",
  receipt: "入金",
  settle: "決済会社からの入金・商品券の換金",
  transfer: "振替 (前受金の売上への充当)",
  expense: "経費",
  reimburse: "経費の精算",
  purchase: "仕入",
  payment: "仕入の支払",
  cash: "現金出納",
};

export interface JournalSide {
  account: string;
  sub?: string;
  dept?: string;
  tax: string;
  amount: number;
  taxAmount?: number;
}

/**
 * 振替伝票の種類 (現金出納帳にも預金通帳にも出ない仕訳。src/lib/transfer-slips.ts)
 * voucher = 商品券の使用 / advance = 前受金の売掛金への充当 / card = カード・電子決済の 売掛金 → 未収入金
 */
export type SlipKind = "voucher" | "advance" | "card" | "prepaid" | "deduction";

export interface JournalRow {
  date: string;
  kind: JournalKind;
  /** 元の記録の番号 (請求番号・経費番号など) */
  ref: string;
  debit: JournalSide;
  credit: JournalSide;
  memo: string;
  partner?: string;
  /** 振替伝票にする仕訳 (現金出納帳にも通帳にも出ない) */
  slip?: SlipKind;
  /** 振替伝票の元の記録 (入金の ID。伝票を見分ける) */
  key?: string;
  /** 元の請求書 (画面のリンク用) */
  invoiceId?: string;
  /** 手で登録した振替伝票 (src/lib/manual-slips.ts。残高の確認には入れない) */
  manual?: true;
}

export interface JournalQuery {
  from: string;
  to: string;
  storeId?: StoreId;
  kinds?: JournalKind[];
}

const inRange = (d: string | undefined, q: JournalQuery) => Boolean(d && d >= q.from && d <= q.to);

/**
 * 請求書の売上計上日 (受注の売上計上日。まとめ請求は最後の案件の日。受注で計上できない請求書は発行日)。まだ売上になっていなければ undefined。
 * 月次の表 (ar-monthly.ts) と同じ決め方
 */
export function invoiceSaleDates(db: Pick<Database, "orders">): (inv: Invoice) => string | undefined {
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const orderOf = (id: string) => orders.get(id);
  return (inv) => {
    const ids = invoiceOrderIds(inv);
    const dates = ids.map((id) => {
      const o = orderOf(id);
      return o && isRecognizedSale(o) ? o.salesDate : undefined;
    });
    if (!dates.some(Boolean)) return awaitsCompletion(inv, orderOf) ? undefined : inv.issueDate;
    return dates.every(Boolean) ? (dates as string[]).sort().at(-1) : undefined;
  };
}

/** 前受金で受ける入金か: 売上計上日より前 (まだ売上になっていない入金も)。既定では売上計上の月より前の月の入金だけ (同じ月のうちに売上になれば売掛金) */
export function isAdvancePayment(date: string, saleDate: string | undefined, s: Pick<AccountingSettings, "advanceAcrossMonths">): boolean {
  if (!saleDate) return true;
  return s.advanceAcrossMonths ? date.slice(0, 7) < saleDate.slice(0, 7) : date < saleDate;
}

/** 期間の仕訳 (日付順) */
export function buildJournal(db: Database, q: JournalQuery): JournalRow[] {
  const s = accountingSettings(db);
  const want = (k: JournalKind) => !q.kinds?.length || q.kinds.includes(k);
  const storeOk = (id: StoreId) => !q.storeId || q.storeId === id;
  const dept = (id: StoreId) => (s.storeAsDepartment ? (db.stores.find((x) => x.id === id)?.name ?? id) : undefined);
  const customer = (id?: string) => db.customers.find((c) => c.id === id)?.name ?? "";
  const supplier = (id?: string) => db.suppliers.find((x) => x.id === id)?.name ?? "";
  const rows: JournalRow[] = [];
  const side = (account: string, tax: string, amount: number, storeId: StoreId, taxAmount?: number, sub?: string): JournalSide => ({ account, sub, dept: dept(storeId), tax, amount: Math.round(amount), taxAmount: taxAmount === undefined ? undefined : Math.round(taxAmount) });

  // 売上: 受注の売上計上日 (= 施工完了日)。請求書の発行日とは別 (まとめ請求の締め日に発行しても、売上は案件ごとの完了日)
  const recognized = new Set(db.orders.filter(isRecognizedSale).map((o) => o.id));
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  const orderOf = (id: string) => orderMap.get(id);
  if (want("sales")) {
    const taxOf = orderTaxIndex(db);
    for (const o of db.orders) {
      if (!recognized.has(o.id) || !storeOk(o.storeId) || !inRange(o.salesDate, q)) continue;
      const name = customer(o.customerId);
      const inv = liveInvoicesOfOrder(db.invoices, o)[0];
      rows.push({ date: o.salesDate!, kind: "sales", ref: o.number, partner: name, memo: `${o.number} ${name} 様 ${o.title}${inv ? ` (請求 ${inv.number})` : ""}`.trim(), debit: side(s.receivable, s.taxNone, o.total, o.storeId), credit: side(s.sales, s.taxSales, o.total, o.storeId, taxOf(o)) });
    }
    // 受注で計上できない請求書 (受注が見つからない・移行データの受注の請求書): 従来どおり請求書の発行日
    for (const i of db.invoices) {
      if (i.status === "void" || !storeOk(i.storeId) || !inRange(i.issueDate, q) || !(i.total > 0) || invoiceOrderIds(i).some((id) => recognized.has(id)) || awaitsCompletion(i, orderOf)) continue;
      const name = customer(i.customerId);
      rows.push({ date: i.issueDate, kind: "sales", ref: i.number, partner: name, memo: `${i.number} ${name} 様 ${i.title ?? ""}`.trim(), debit: side(s.receivable, s.taxNone, i.total, i.storeId), credit: side(s.sales, s.taxSales, i.total, i.storeId, i.tax) });
    }
  }
  const invById = new Map(db.invoices.map((i) => [i.id, i]));
  // 請求書の売上計上日 (受注の売上計上日 = 施工完了日。まとめ請求は最後の案件の日。受注のない請求書は発行日)。まだ計上していなければ undefined
  const saleDateOf = invoiceSaleDates(db);
  const batches = settlementsOf(db.settings);
  const batchIds = new Set(batches.map((b) => b.id));
  for (const p of db.payments) {
    const inv = invById.get(p.invoiceId);
    if (!inv || !storeOk(inv.storeId)) continue;
    const name = customer(inv.customerId);
    const card = p.method === "card" || p.method === "paypay";
    const ownVoucher = p.method === "voucher" && p.voucher?.kind === "own";
    const extVoucher = p.method === "voucher" && !ownVoucher;
    // 前受金: 売上計上日より前の入金は 売掛金 ではなく 前受金 で受け、売上計上日に 前受金 → 売掛金 へ振り替える (お客様のご要望 2026-11-29「■1」)。
    // 同じ月のうちに売上になる入金は、はじめから売掛金 (振替伝票なし。既定の advanceAcrossMonths)
    const saleDate = saleDateOf(inv);
    const advance = isAdvancePayment(p.date, saleDate, s);
    const cr = advance ? s.advance : s.receivable;
    if (want("receipt") && inRange(p.date, q)) {
      const how = p.method === "voucher" ? `商品券${ownVoucher ? " (自社)" : p.voucher?.issuer ? ` (${p.voucher.issuer})` : ""}` : PAYMENT_METHOD_LABEL[p.method];
      const memo = `${inv.number} ${name} 様 入金 (${how})${advance ? " 前受" : ""}${p.memo ? ` ${p.memo}` : ""}`;
      if (ownVoucher) {
        // 自社の商品券: 額面の全額で売掛金を消す。販売した額は「商品券」、プレミアム分は 入金待ち (既定では同じ「商品券」) か 自社の負担の科目
        const book = bookAmountOf(p);
        const premium = p.amount - book;
        const premiumAccount = premiumWaitOf(p) > 0 ? s.voucherReceivable : s.voucherPremium;
        const use = `${inv.number} ${name} 様 商品券 ${p.amount.toLocaleString("ja-JP")}円を使用 (自社${premium > 0 ? `・うちプレミアム分 ${premium.toLocaleString("ja-JP")}円${premiumWaitOf(p) > 0 ? " 入金待ち" : ""}` : ""})${advance ? " 前受" : ""}`;
        const one = premium <= 0 || premiumAccount === s.voucherOwn;
        // 同じ科目なら 商品券 (額面) / 売掛金 の 1 行 (お客様の振替伝票と同じ形)
        if (one) rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo: use, slip: "voucher", key: p.id, invoiceId: inv.id, debit: side(s.voucherOwn, s.taxNone, p.amount, inv.storeId), credit: side(cr, s.taxNone, p.amount, inv.storeId) });
        else {
          if (book > 0) rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo: use, slip: "voucher", key: p.id, invoiceId: inv.id, debit: side(s.voucherOwn, s.taxNone, book, inv.storeId), credit: side(cr, s.taxNone, book, inv.storeId) });
          rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo: `${inv.number} ${name} 様 商品券のプレミアム分${premiumWaitOf(p) > 0 ? " (入金待ち)" : " (自社の負担)"}`, slip: "voucher", key: `${p.id}:premium`, invoiceId: inv.id, debit: side(premiumAccount, s.taxNone, premium, inv.storeId), credit: side(cr, s.taxNone, premium, inv.storeId) });
        }
        // その場で販売した商品券: 受け取った現金 (販売した額) を 現金 / 商品券 で受ける (現金出納帳の「商品券」の入金と同じ。お客様のご説明 2026-12-02「■5」)
        if (p.voucher?.soldCash && book > 0) rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo: `${inv.number} ${name} 様 商品券の販売 (現金)`, debit: side(s.cash, s.taxNone, book, inv.storeId), credit: side(s.voucherOwn, s.taxNone, book, inv.storeId) });
      } else if (isDeduction(p)) {
        // 振込のときに差し引かれた額 (回収値引・会費。お金は受け取っていない = 現金出納帳・通帳に出ない振替伝票)
        const dues = p.deduction === "dues";
        const account = dues ? s.dues : s.collectDiscount;
        const tax = dues ? s.taxDues : s.taxCollectDiscount;
        const taxAmount = tax !== s.taxNone && /10\s*%/.test(tax) ? (p.amount * 10) / 110 : undefined;
        rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo: `${inv.number} ${name} 様 ${DEDUCTION_LABEL[p.deduction!]} (${dues ? "差し引かれた会費" : "差し引かれた振込手数料"})${advance ? " 前受" : ""}`, slip: "deduction", key: p.id, invoiceId: inv.id, debit: side(account, tax, p.amount, inv.storeId, taxAmount), credit: side(cr, s.taxNone, p.amount, inv.storeId) });
      } else {
        const dr = p.method === "cash" ? s.cash : card ? s.cardReceivable : extVoucher ? s.voucherReceivable : p.method === "transfer" ? s.bank : s.suspenseIn;
        rows.push({ date: p.date, kind: "receipt", ref: inv.number, partner: name, memo, debit: side(dr, s.taxNone, p.amount, inv.storeId), credit: side(cr, s.taxNone, p.amount, inv.storeId), ...(extVoucher ? { slip: "voucher" as const, key: p.id, invoiceId: inv.id } : card ? { slip: "card" as const, key: p.id, invoiceId: inv.id } : {}) });
      }
    }
    // 銀行への入金 (決済会社・商品券の換金・プレミアム分)。1 回の振込の記録 (settleId) のあるものは下でまとめて 1 件にする
    if (want("settle") && inRange(p.settledOn, q) && !(p.settleId && batchIds.has(p.settleId))) {
      if (card || extVoucher) rows.push({ date: p.settledOn!, kind: "settle", ref: inv.number, partner: name, memo: extVoucher ? `${inv.number} 商品券の換金${p.voucher?.issuer ? ` (${p.voucher.issuer})` : ""}` : `${inv.number} ${PAYMENT_METHOD_LABEL[p.method]} の入金 (決済会社から)`, debit: side(s.bank, s.taxNone, p.amount, inv.storeId), credit: side(extVoucher ? s.voucherReceivable : s.cardReceivable, s.taxNone, p.amount, inv.storeId) });
      // 自社の商品券のプレミアム分の入金 (後日、銀行口座へ。お客様のご説明 2026-12-02「■5」)
      if (ownVoucher && premiumWaitOf(p) > 0) rows.push({ date: p.settledOn!, kind: "settle", ref: inv.number, partner: name, memo: `${inv.number} 商品券のプレミアム分の入金`, debit: side(s.bank, s.taxNone, premiumWaitOf(p), inv.storeId), credit: side(s.voucherReceivable, s.taxNone, premiumWaitOf(p), inv.storeId) });
    }
    // 前受金の充当 (振替): 売上計上日に 前受金 → 売掛金
    if (want("transfer") && advance && saleDate && inRange(saleDate, q)) {
      rows.push({ date: saleDate, kind: "transfer", ref: inv.number, partner: name, memo: `${inv.number} ${name} 様 前受金 (${p.date} ${PAYMENT_METHOD_LABEL[p.method]}) を売掛金に充当`, slip: "advance", key: `${p.id}:advance`, invoiceId: inv.id, debit: side(s.advance, s.taxNone, p.amount, inv.storeId), credit: side(s.receivable, s.taxNone, p.amount, inv.storeId) });
    }
  }
  // 銀行への振込 1 回ごとの仕訳 (税理士事務所の回答 2026-12-03「■3」: 決済手数料は個別の取引ごとではなく、銀行への振込単位でまとめて仕訳する)。
  // 借方 普通預金 (実際の銀行入金額)・支払手数料 / 貸方 未収入金 (対象額)。部門に店舗名を入れるときは店舗ごとに分け、手数料は対象額の割合で分ける
  // (1 円単位。合計は振込の記録と一致)。店舗で絞っても同じ分け方なので、全店舗の仕訳と食い違わない
  if (want("settle")) {
    // 手数料の税区分は決済の種類ごと (PayPay = 課税仕入 / カード = 非課税仕入。商品券の換金などの差額は対象外)
    const feeTaxOf = (kind: UncollectedKind) => (kind === "paypay" ? s.taxFeePaypay : kind === "card" ? s.taxFeeCard : s.taxNone);
    const byBatch = new Map<string, { storeId: StoreId; account: string; feeTax: string; amount: number; count: number }[]>();
    for (const p of db.payments) {
      const inv = invById.get(p.invoiceId);
      const kind = uncollectedKind(p);
      if (!inv || !kind || !p.settleId || !batchIds.has(p.settleId)) continue;
      const account = kind === "card" || kind === "paypay" ? s.cardReceivable : s.voucherReceivable;
      const list = byBatch.get(p.settleId) ?? [];
      const feeTax = feeTaxOf(kind);
      const hit = list.find((x) => x.storeId === inv.storeId && x.account === account && x.feeTax === feeTax);
      if (hit) {
        hit.amount += uncollectedAmount(p);
        hit.count += 1;
      } else list.push({ storeId: inv.storeId, account, feeTax, amount: uncollectedAmount(p), count: 1 });
      byBatch.set(p.settleId, list);
    }
    // 以前の売上 (このシステムを使い始める前のカード・PayPay の決済) の入金も同じ振込の仕訳に入れる。
    // 以前の売掛残高のカード・PayPay の入金待ちは未収入金として引き継ぐ (ar-opening.ts の waiting) ため、貸方は同じ未収入金
    for (const b of batches) {
      if (!b.legacy?.parts.length) continue;
      const list = byBatch.get(b.id) ?? [];
      for (const x of b.legacy.parts) {
        const storeId = x.storeId ?? "hq";
        const feeTax = feeTaxOf(x.kind);
        const hit = list.find((y) => y.storeId === storeId && y.account === s.cardReceivable && y.feeTax === feeTax);
        if (hit) {
          hit.amount += x.amount;
          hit.count += x.count;
        } else list.push({ storeId, account: s.cardReceivable, feeTax, amount: x.amount, count: x.count });
      }
      byBatch.set(b.id, list);
    }
    for (const b of batches) {
      const parts = byBatch.get(b.id);
      if (!parts || !inRange(b.date, q)) continue;
      const gross = parts.reduce((a, x) => a + x.amount, 0);
      const fee = Math.min(Math.max(0, b.fee), gross);
      const fees = fee > 0 ? apportion(fee, parts.map((x) => x.amount)) : parts.map(() => 0);
      const count = parts.reduce((a, x) => a + x.count, 0);
      const what = `${b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・")} の銀行への入金 ${count} 件 (対象 ${gross.toLocaleString("ja-JP")} 円・手数料 ${fee.toLocaleString("ja-JP")} 円・入金 ${(gross - fee).toLocaleString("ja-JP")} 円)${b.legacy ? ` うち12/1より前の決済 ${b.legacy.count} 件 ${b.legacy.gross.toLocaleString("ja-JP")} 円` : ""}${b.note ? ` ${b.note}` : ""}`;
      // 店舗 × 科目ごとに 1 行 (部門を使わず全店舗を出すときは科目ごと)。手数料は税区分ごとに分ける (1 回の振込が 1 種類なら 1 行)
      const merged = !s.storeAsDepartment && !q.storeId;
      const lines: { storeId: StoreId; account: string; net: number; fees: { tax: string; fee: number }[] }[] = [];
      parts.forEach((x, i) => {
        let hit = lines.find((y) => y.account === x.account && (merged || y.storeId === x.storeId));
        if (!hit) lines.push((hit = { storeId: x.storeId, account: x.account, net: 0, fees: [] }));
        hit.net += x.amount - fees[i];
        const f = hit.fees.find((y) => y.tax === x.feeTax);
        if (f) f.fee += fees[i];
        else hit.fees.push({ tax: x.feeTax, fee: fees[i] });
      });
      for (const x of lines) {
        if (!storeOk(x.storeId)) continue;
        if (x.net > 0) rows.push({ date: b.date, kind: "settle", ref: b.id, memo: what, debit: side(s.bank, s.taxNone, x.net, x.storeId), credit: side(x.account, s.taxNone, x.net, x.storeId) });
        for (const f of x.fees) if (f.fee > 0) rows.push({ date: b.date, kind: "settle", ref: b.id, memo: `支払手数料 ${what}`, debit: side(s.settleFee, f.tax, f.fee, x.storeId), credit: side(x.account, s.taxNone, f.fee, x.storeId) });
      }
    }
  }
  for (const e of db.expenses) {
    // 現金で精算する店舗 (空 = 経費の店舗。src/lib/expense-cash.ts): 精算の仕訳の貸方 (現金) はその店舗。店舗を選んだ出力では、どちらかの店舗なら精算の行を出す
    const cashStore = expenseCashStore(e) ?? e.storeId;
    if (!(e.status === "approved" || e.status === "paid") || !(storeOk(e.storeId) || storeOk(cashStore))) continue;
    if (want("expense") && storeOk(e.storeId) && inRange(e.date, q)) {
      rows.push({ date: e.date, kind: "expense", ref: e.number, partner: e.vendor, memo: `${e.number} ${e.vendor} ${e.description}`.trim(), debit: side(e.account, s.taxPurchase, e.amount, e.storeId, e.taxAmount), credit: side(s.accrued, s.taxNone, e.amount, e.storeId) });
    }
    if (want("reimburse") && e.status === "paid" && e.paymentMethod !== "card") {
      const date = e.paidAt ?? e.updatedAt.slice(0, 10);
      if (inRange(date, q)) rows.push({ date, kind: "reimburse", ref: e.number, partner: e.vendor, memo: `${e.number} 経費の精算 (${EXPENSE_METHOD_LABEL[e.paymentMethod]})`, debit: side(s.accrued, s.taxNone, e.amount, e.storeId), credit: side(e.paymentMethod === "cash" ? s.cash : s.bank, s.taxNone, e.amount, e.paymentMethod === "cash" ? cashStore : e.storeId) });
    }
  }
  const scope = accountingScope(db);
  const supplierById = new Map(db.suppliers.map((x) => [x.id, x]));
  // 前払金の充当で支払完了にした仕入: 貸方は前払金 (お金は前払金を払った日に出ている)。通帳・現金出納帳に出ない振替なので、支払方法の設定にかかわらず出す
  const prepaidUse = prepaidUseIndex(db.settings);
  for (const p of db.purchases) {
    if (!storeOk(p.storeId) || p.status === "rejected") continue;
    const name = supplier(p.supplierId);
    // 計上の区分 (請求書 → 仕入先 → 支払方法): 買掛金・未払金は請求日に計上して支払で消し込む / 支払時に計上 (都度振込など) は支払日に科目で直接仕訳する (2026-12-03「■6」)
    const book = bookAsOf(p, supplierById.get(p.supplierId));
    const credit = book === "accrued" ? s.accrued : s.payable;
    // 店舗・科目の内訳があれば 1 行ずつ (借方の科目・部門。消費税は金額で按分し、合計は請求書と一致)。貸方は請求書の店舗のまま
    const parts = splitsOf(p);
    const taxes = parts.length > 1 && p.taxAmount > 0 && parts.every((x) => x.amount > 0) ? apportion(p.taxAmount, parts.map((x) => x.amount)) : parts.map((_, i) => (i === 0 ? p.taxAmount : 0));
    const debits = parts.map((x, i) => ({ amount: x.amount, debit: side((p.splits?.length ? x.account : p.account) || s.purchaseDefault, s.taxPurchase, x.amount, x.storeId, taxes[i]) }));
    // 支払の仕訳を出さない方法 (通帳から仕訳) で払う仕入の計上も出さない設定のとき。支払方法が分からない仕入は出す
    const method = purchaseMethodOf(p, supplierById.get(p.supplierId));
    const skipPurchase = scope.nonBulkPurchases === "exclude" && method !== undefined && !scope.paymentMethods.includes(method);
    if (want("purchase") && book !== "expense" && inRange(p.invoiceDate, q) && !skipPurchase && !isOpeningPurchase(p)) {
      for (const x of debits) rows.push({ date: p.invoiceDate, kind: "purchase", ref: p.number, partner: name, memo: `${p.number} ${name} ${p.description}`.trim(), debit: x.debit, credit: side(credit, s.taxNone, x.amount, p.storeId) });
    }
    const use = prepaidUse.get(p.id);
    if (want("payment") && p.status === "paid" && inRange(p.paidAt, q) && (use || scope.paymentMethods.includes(p.payMethod ?? "transfer"))) {
      const method = p.payMethod ?? "transfer";
      const cr = use ? s.prepaid : method === "cash" ? s.cash : method === "card" ? s.accrued : method === "other" ? s.suspenseOut : s.bank;
      const memo = use ? `${p.number} ${name} 前払金 ${use.pp.number} を充当` : `${p.number} ${name} 支払 (${PURCHASE_PAY_METHOD_LABEL[method]})${p.payReference ? ` ${p.payReference}` : ""}`;
      // 充当は振替伝票 (通帳・現金出納帳に出ない仕訳)
      const slip = use ? { slip: "prepaid" as const } : {};
      if (book === "expense" || (use && skipPurchase)) debits.forEach((x, i) => rows.push({ date: p.paidAt!, kind: "payment", ref: p.number, partner: name, memo: `${memo} ${p.description}`.trim(), debit: x.debit, credit: side(cr, s.taxNone, x.amount, p.storeId), ...slip, ...(use ? { key: `${p.id}:prepaid:${i}` } : {}) }));
      else rows.push({ date: p.paidAt!, kind: "payment", ref: p.number, partner: name, memo, debit: side(credit, s.taxNone, p.amount, p.storeId), credit: side(cr, s.taxNone, p.amount, p.storeId), ...slip, ...(use ? { key: `${p.id}:prepaid` } : {}) });
    }
  }
  // 前払金を払った日: 前払金 / 現金・普通預金 (払った方法が会計データの対象のときだけ。ほかは通帳から仕訳。充当は上の仕入の支払の行)
  for (const pp of want("payment") ? prepaidList(db.settings) : []) {
    if (!storeOk(pp.storeId) || !inRange(pp.date, q) || !scope.paymentMethods.includes(pp.method)) continue;
    const cr = pp.method === "cash" ? s.cash : pp.method === "card" ? s.accrued : pp.method === "other" ? s.suspenseOut : s.bank;
    const name = supplier(pp.supplierId);
    rows.push({ date: pp.date, kind: "payment", ref: pp.number, partner: name, memo: `${pp.number} ${name} 前払金 (${PURCHASE_PAY_METHOD_LABEL[pp.method]})${pp.memo ? ` ${pp.memo}` : ""}`.slice(0, 120), debit: side(s.prepaid, s.taxNone, pp.amount, pp.storeId), credit: side(cr, s.taxNone, pp.amount, pp.storeId) });
  }
  if (want("cash")) {
    const cashMaster = cashAccountsOf(db.settings);
    for (const c of db.cashEntries) {
      if (c.source !== "manual" || !storeOk(c.storeId) || !inRange(c.date, q)) continue;
      const [dr, cr, tax] = cashAccounts(c, s, cashMaster);
      // 店番 (経費を負担する店舗) を選んだ出金は、借方の部門をその店舗にする。軽減税率 8% は消費税額で示す (経費・仕入と同じ)
      const mark = isMarkEntry(c);
      const burden = mark && c.burdenStoreId ? c.burdenStoreId : c.storeId;
      const reduced = mark && c.reducedTax && tax === s.taxPurchase ? reducedTaxOf(c.amount) : undefined;
      rows.push({ date: c.date, kind: "cash", ref: c.number, partner: c.counterparty, memo: `${c.number} ${c.account}${c.description ? ` ${c.description}` : ""}`, debit: side(dr, c.direction === "out" ? tax : s.taxNone, c.amount, burden, reduced), credit: side(cr, c.direction === "in" ? tax : s.taxNone, c.amount, c.storeId) });
    }
  }
  // 同じ日は 売上 → 入金 → … の順
  const order: Record<JournalKind, number> = { sales: 0, receipt: 1, settle: 2, transfer: 3, expense: 4, reimburse: 5, purchase: 6, payment: 7, cash: 8 };
  // 手で登録した振替伝票 (以前のシステムで入金処理した商品券の使用など。src/lib/manual-slips.ts)
  if (want("receipt")) for (const m of manualSlipsIn(db.settings, q.from, q.to)) if (storeOk(m.storeId)) rows.push(...manualSlipRows(m, s, side));
  // 案件の前受金 (請求書の発行前に受け取った振込。src/lib/advance-holds.ts): 普通預金 / 前受金。請求書を発行して入金として記録したら、入金の記録のほうで仕訳する
  if (want("receipt"))
    for (const h of openAdvanceHolds(db.settings, { from: q.from, asOf: q.to })) {
      if (!storeOk(h.storeId)) continue;
      rows.push({ date: h.date, kind: "receipt", ref: h.caseNumber, partner: h.customerName, memo: `${h.caseNumber} ${h.customerName} 様 入金 (振込) 前受 請求書の発行前${h.payer ? ` ${h.payer}` : ""}`, key: `ah:${h.id}`, debit: side(s.bank, s.taxNone, h.amount, h.storeId), credit: side(s.advance, s.taxNone, h.amount, h.storeId) });
    }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind] || a.ref.localeCompare(b.ref));
}

/**
 * 手入力の現金出納の [借方, 貸方, 税区分]。
 * 現金出納帳の画面で追加した科目 (src/lib/cash-accounts.ts。お客様のご要望 2026-12-01「■2」) は科目名をそのまま勘定科目にする
 * (入金 = 貸方・対象外 / 出金 = 借方・課税仕入。経費の科目と同じ扱い)。既定の科目はこれまでどおり
 */
function cashAccounts(c: CashEntry, s: AccountingSettings, master?: CashAccountMaster): [string, string, string] {
  if (master && isCustomAccount(master, c.direction, c.account)) return c.direction === "in" ? [s.cash, c.account, s.taxNone] : [c.account, s.cash, s.taxPurchase];
  const ins = CASH_IN_ACCOUNTS as readonly string[];
  const outs = CASH_OUT_ACCOUNTS as readonly string[];
  if (c.direction === "in") {
    if (c.account === ins[0]) return [s.cash, s.receivable, s.taxNone]; // 売掛金回収
    if (c.account === ins[1]) return [s.cash, s.pettyCash, s.taxNone]; // 小口現金補充
    if (c.account === ins[2]) return [s.cash, s.bank, s.taxNone]; // 銀行引出
    if (c.account === ins[3]) return [s.cash, s.miscIncome, s.taxSales]; // 雑収入
    return [s.cash, s.suspenseIn, s.taxNone];
  }
  if (c.account === outs[0]) return [s.bank, s.cash, s.taxNone]; // 銀行預入
  if (c.account === outs[1]) return [s.pettyCash, s.cash, s.taxNone]; // 小口現金返却
  if (c.account === outs[2]) return [s.purchaseDefault, s.cash, s.taxPurchase]; // 仕入 (現金払い)
  if ((EXPENSE_ACCOUNTS as readonly string[]).includes(c.account)) return [c.account, s.cash, s.taxPurchase];
  return [s.suspenseOut, s.cash, s.taxNone];
}

/**
 * 現金出納帳の行の、会計上の相手科目 (税理士に渡す現金出納帳の「勘定科目」)。
 * 入金から自動で記帳した行は、帳簿の科目が「売掛金回収 (現金入金)」でも、月をまたぐ前受金なら 前受金 (仕訳と同じ)。
 * 商品券の販売の代金は 商品券。手入力の行は会計データの仕訳と同じ科目、経費・仕入から記帳した行は帳簿の科目のまま
 */
export function cashJournalAccountOf(db: Database): (c: CashEntry) => string {
  const s = accountingSettings(db);
  const master = cashAccountsOf(db.settings);
  const saleDateOf = invoiceSaleDates(db);
  const pays = new Map(db.payments.map((p) => [p.id, p]));
  const invs = new Map(db.invoices.map((i) => [i.id, i]));
  return (c) => {
    if (c.source === "opening") return "";
    if (c.source === "manual") {
      const [dr, cr] = cashAccounts(c, s, master);
      return c.direction === "in" ? cr : dr;
    }
    if (c.source === "payment") {
      const p = c.sourceId ? pays.get(c.sourceId) : undefined;
      if (p ? p.method === "voucher" : c.account === "商品券") return s.voucherOwn;
      const inv = p ? invs.get(p.invoiceId) : undefined;
      return p && inv && isAdvancePayment(p.date, saleDateOf(inv), s) ? s.advance : s.receivable;
    }
    // 入金の取消し (打ち消しの行): 元の行と同じ科目 (商品券の販売の取消しは 商品券)
    if (c.source === "payment_void") return db.cashEntries.some((x) => x.source === "payment" && x.sourceId === c.sourceId && x.account === "商品券") ? s.voucherOwn : s.receivable;
    return c.account;
  };
}

/* ---------------- 出力の形式 ---------------- */

export const GENERIC_HEADER = ["日付", "伝票番号", "区分", "借方勘定科目", "借方補助科目", "借方部門", "借方税区分", "借方金額", "借方税額", "貸方勘定科目", "貸方補助科目", "貸方部門", "貸方税区分", "貸方金額", "貸方税額", "摘要", "取引先", "元の番号", "振替伝票"];

export const SLIP_KIND_LABEL: Record<SlipKind, string> = { voucher: "商品券の使用", advance: "前受金の充当", card: "カード・電子決済", prepaid: "仕入先への前払金の充当", deduction: "回収値引・会費 (振込のときの差し引き)" };

/** 振替伝票にする仕訳か (カード・電子決済は設定で外せる) */
export const isSlip = (r: Pick<JournalRow, "slip">, s: Pick<AccountingSettings, "slipCards">): boolean => Boolean(r.slip) && (r.slip !== "card" || s.slipCards);

/** 汎用の仕訳 (1 行 1 仕訳。伝票番号は日付順の連番) */
export function genericRows(rows: JournalRow[]): (string | number)[][] {
  return [
    GENERIC_HEADER,
    ...rows.map((r, i) => [r.date, i + 1, JOURNAL_KIND_LABEL[r.kind], r.debit.account, r.debit.sub ?? "", r.debit.dept ?? "", r.debit.tax, r.debit.amount, r.debit.taxAmount ?? "", r.credit.account, r.credit.sub ?? "", r.credit.dept ?? "", r.credit.tax, r.credit.amount, r.credit.taxAmount ?? "", r.memo, r.partner ?? "", r.ref, r.slip ? SLIP_KIND_LABEL[r.slip] : ""]),
  ];
}

/**
 * 弥生会計の仕訳日記帳のインポート形式 (25 項目・見出しなし・Shift_JIS)
 * 識別フラグ 2000 (1 行の仕訳)・伝票No・決算・取引日付・借方 (科目・補助・部門・税区分・金額・税金額)・貸方 (同)・摘要・番号・期日・タイプ 0・生成元・仕訳メモ・付箋1・付箋2・調整
 */
export function yayoiRows(rows: JournalRow[]): (string | number)[][] {
  const d = (s: string) => s.replace(/-/g, "/");
  const clip = (s: string, n: number) => [...s].slice(0, n).join("");
  return rows.map((r, i) => [
    2000,
    i + 1,
    "",
    d(r.date),
    r.debit.account,
    r.debit.sub ?? "",
    r.debit.dept ?? "",
    r.debit.tax,
    r.debit.amount,
    r.debit.taxAmount ?? "",
    r.credit.account,
    r.credit.sub ?? "",
    r.credit.dept ?? "",
    r.credit.tax,
    r.credit.amount,
    r.credit.taxAmount ?? "",
    clip(r.memo, 64),
    "",
    "",
    0,
    "",
    "",
    0,
    0,
    "no",
  ]);
}

/** 会計ソフト向けの CSV (数式の対策の ' を付けない。Shift_JIS または BOM 付き UTF-8) */
export function plainCsv(rows: (string | number)[][], encoding: "sjis" | "utf8"): Uint8Array {
  const cell = (v: string | number) => {
    if (typeof v === "number") return String(v);
    return /[",\r\n]/.test(v) || v === "" ? `"${v.replace(/"/g, '""')}"` : `"${v}"`;
  };
  const text = rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
  if (encoding === "sjis") return encodeShiftJis(text);
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(body.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

/** 借方・貸方の合計 (画面の確認用。必ず一致する) */
export function journalTotals(rows: JournalRow[]): { count: number; debit: number; credit: number; byKind: { kind: JournalKind; count: number; amount: number }[] } {
  const byKind = new Map<JournalKind, { count: number; amount: number }>();
  for (const r of rows) {
    const k = byKind.get(r.kind) ?? { count: 0, amount: 0 };
    k.count += 1;
    k.amount += r.debit.amount;
    byKind.set(r.kind, k);
  }
  return {
    count: rows.length,
    debit: rows.reduce((a, r) => a + r.debit.amount, 0),
    credit: rows.reduce((a, r) => a + r.credit.amount, 0),
    byKind: [...byKind.entries()].map(([kind, v]) => ({ kind, ...v })),
  };
}
