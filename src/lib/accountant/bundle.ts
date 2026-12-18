import "server-only";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canViewPurchase } from "@/lib/auth/permissions";
import { accountantFiles, isPayrollLedger } from "@/lib/accountant/files";
import { adSplitSheet, apMonthlySheet, apPrepaidSheet, arLedgerSheet, arMonthlySheet, cardPurchaseSheet, depositsSheet, payMethodSheet, receiptKindsSheet, transferDetailSheet, uncollectedSheet, type SheetCtx } from "@/lib/accountant/sheets";
import { apFormSheets } from "@/lib/accountant/ap-sheet";
import { salesSummarySheet } from "@/lib/accountant/sales-sheet";
import { cashbookSheets } from "@/lib/accountant/cash-sheet";
import { materialMoveSheet } from "@/lib/accountant/material-sheet";
import { payPlanSheet } from "@/lib/accountant/pay-plan-sheet";
import { closeMarks, monthClose } from "@/lib/accountant/month-close";
import { AR_BASIS } from "@/lib/ar-ledger";
import { slipBalanceSheet, slipFormSheet, slipMonth, transferSlipSheet } from "@/lib/transfer-slips";
import { readObject } from "@/lib/storage";
import { makeZip, writeXlsx, type XBook, type XSheet } from "@/lib/xlsx-write";
import { toDateKey } from "@/lib/format";

/**
 * 税理士への一括出力 (経理の第 1 段階 2026-12-03): 月を選んで、資料一式を 1 つの ZIP にする。
 * 資料ごとのダウンロード (/api/finance/month?doc=…) も同じシートを使う
 */

export const MONTH_DOCS = {
  ar_ledger: "売掛一覧",
  ar_ledger_bank: "売掛一覧 (銀行に入金された日に減らす数え方)",
  ar_monthly: "売掛金・未収入金の月次の表",
  uncollected: "未収入金の明細",
  sales_summary: "月別売上集計表",
  receipt_kinds: "入金の種類ごとの集計",
  deposits: "入金の内訳",
  ap_monthly: "買掛一覧",
  ap_all: "買掛金・未払金の一覧",
  pay_plan: "支払予定表",
  transfer_detail: "総合振込の内訳",
  cashbook: "現金出納帳",
  transfer_slips: "振替伝票",
  transfers: "材料移動",
  card_purchases: "会社のカードの購入明細",
  ad_split: "広告宣伝費の内訳",
} as const;
export type MonthDoc = keyof typeof MONTH_DOCS;
/** お客様の様式に合わせた資料のフォント (ほかは既定のフォント) */
const FORM_FONT = "ＭＳ Ｐゴシック";
const FORM_DOCS: MonthDoc[] = ["cashbook", "transfers", "pay_plan", "sales_summary", "ap_monthly", "transfer_slips"];
export const monthDocBook = (doc: MonthDoc): XBook => (FORM_DOCS.includes(doc) ? { font: FORM_FONT } : {});
export const isMonthDoc = (v: string | null): v is MonthDoc => Boolean(v && Object.prototype.hasOwnProperty.call(MONTH_DOCS, v));

export function sheetCtx(user: User, month: string, storeId?: StoreId): SheetCtx {
  return { month, storeId, inScope: (id) => canAccessStore(user, id) && (!storeId || id === storeId), canViewPurchase: (p) => canViewPurchase(user, p) };
}

export function monthDocSheets(db: Database, c: SheetCtx, doc: MonthDoc): XSheet[] {
  switch (doc) {
    case "ar_ledger":
      return [arLedgerSheet(db, c, AR_BASIS)];
    case "ar_ledger_bank":
      return [arLedgerSheet(db, c, "bank")];
    case "ar_monthly":
      return [arMonthlySheet(db, c)];
    case "uncollected":
      return [uncollectedSheet(db, c)];
    case "sales_summary":
      return [salesSummarySheet(db, c)];
    case "receipt_kinds":
      return [receiptKindsSheet(db, c)];
    case "deposits":
      return [depositsSheet(db, c)];
    case "ap_monthly": {
      // 前払金の動きがある月は、お客様の様式のシートと区分・科目ごとのシートの間に「前払金」のシート (CSV は今までどおり最後のシート)
      const pre = apPrepaidSheet(db, c);
      return [...apFormSheets(db, c), ...(pre ? [pre] : []), apMonthlySheet(db, c, "bulk")];
    }
    case "ap_all":
      return [apMonthlySheet(db, c, "payable"), apMonthlySheet(db, c, "accrued")];
    case "pay_plan":
      return [payPlanSheet(db, c), payMethodSheet(db, c)];
    case "transfer_detail":
      return [transferDetailSheet(db, c)];
    case "cashbook":
      return cashbookSheets(db, c);
    case "transfer_slips": {
      const q = { ...slipMonth(c.month), ...(c.storeId ? { storeId: c.storeId } : {}) };
      return [slipFormSheet(db, q), transferSlipSheet(db, q), slipBalanceSheet(db, q)];
    }
    case "transfers":
      return [materialMoveSheet(db, c)];
    case "card_purchases":
      return [cardPurchaseSheet(db, c)];
    case "ad_split":
      return [adSplitSheet(db, c)];
  }
}

/** CSV で出すシート (様式のシートのほかに明細のシートがある資料は、明細だけ) */
export function monthDocCsvSheets(db: Database, c: SheetCtx, doc: MonthDoc): XSheet[] {
  const sheets = monthDocSheets(db, c, doc);
  if (doc === "ap_monthly") return sheets.slice(-1);
  if (doc === "transfer_slips") return sheets.slice(1);
  return sheets;
}

/** 一式に入れる資料 (並び順) */
const BUNDLE: MonthDoc[] = ["ar_ledger", "ar_monthly", "uncollected", "sales_summary", "receipt_kinds", "deposits", "ap_monthly", "ap_all", "pay_plan", "transfer_detail", "cashbook", "transfer_slips", "transfers", "card_purchases", "ad_split"];

export async function buildBundle(db: Database, user: User, month: string): Promise<{ zip: Buffer; files: string[]; missing: string[] }> {
  const c = sheetCtx(user, month);
  const m = month.replace("-", ".");
  const files: { name: string; data: Buffer }[] = BUNDLE.map((doc, i) => ({ name: `${String(i + 1).padStart(2, "0")}_${MONTH_DOCS[doc]}_${m}.xlsx`, data: writeXlsx(monthDocSheets(db, c, doc), monthDocBook(doc)) }));
  // 月末の確認の結果 (一致・要確認と、確認した人)
  const checks = monthClose(db, user, month, toDateKey(new Date()));
  const marks = closeMarks(db.settings, month);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  files.push({
    name: `90_月末の確認_${m}.xlsx`,
    data: writeXlsx([{ name: "月末の確認", rows: [["項目", "結果", "件数", "金額", "内容", "確認した人", "確認した日時"].map((v) => ({ v, bold: true, border: true })), ...checks.map((x) => [x.label, x.state === "ok" ? "問題なし" : marks[x.id] ? "確認済み" : x.state === "info" ? "確認" : "要確認", x.count, x.amount ?? "", x.detail, marks[x.id] ? (users.get(marks[x.id].by) ?? "") : "", marks[x.id] ? new Date(marks[x.id].at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : ""])], widths: [56, 10, 8, 14, 50, 14, 20] }]),
  });
  const missing: string[] = [];
  let n = 0;
  for (const f of accountantFiles(db.settings, month)) {
    if (isPayrollLedger(f)) continue;
    const body = await readObject(f.key).catch(() => null);
    if (!body) {
      missing.push(f.name);
      continue;
    }
    n += 1;
    files.push({ name: `添付/${f.kind}_${String(n).padStart(2, "0")}_${f.name.replace(/[\\/:*?"<>|]/g, "_")}`, data: body });
  }
  return { zip: makeZip(files), files: files.map((f) => f.name), missing };
}
