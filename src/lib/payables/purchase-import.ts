import type { BookAs, Database, PurchaseAccountSplit, PurchaseInvoice, StoreId, Supplier } from "@/lib/db/types";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { billMonth } from "@/lib/payables/arrival";
import { bookAsOf, splitsOf } from "@/lib/payables/book";
import { monthEnd } from "@/lib/payables/ap-monthly";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { splitFixLine, supplierKey } from "@/lib/payables/takeover";
import { cell, findColumns, nameKey, parseDate, parseYen, rowFingerprint, type ColumnSpec } from "@/lib/statements/read";
import { dueDateFor, supplierTerms } from "@/lib/suppliers";

/**
 * 月の仕入の一括登録 (2026-12-05。11 月の買掛金の締め: お客様からいただく仕入先ごとの 1 か月の仕入の一覧を、支払承認済みの仕入請求書にする)
 * ------------------------------------------------------------
 * - 読むのは CSV (UTF-8 / Shift_JIS)・Excel。列は見出しの言葉で決める: 取引先コード・取引先名 (どちらか)・店舗・科目・金額 (税込)・請求日・区分 (買掛金 / 未払金 / 支払時に計上)・
 *   支払予定日・摘要・請求書番号・消費税。仕入先・日付の空いた行は上の行の続き (同じ請求書の店舗 × 科目の内訳)
 * - 仕入先: 取引先コード (先頭の 0 は見ない) → 名前 (会社の種類・記号を除いて同じ・支払予定表の別の名前)。決まらない行は登録しない
 * - 店舗・科目が空の行: その仕入先の一番新しい請求書 (引き継いだ買掛残高も) の店舗 × 科目が 1 つならそれ。2 つ以上なら内訳を入れてもらう
 * - 1 枚の請求書 = 仕入先 × 請求日 × 区分 (× 請求書番号)。行は店舗 × 科目の内訳 (splits) になる
 * - 支払期限・支払予定日: 行の支払予定日 → 仕入先の支払条件 (締め日・支払月・支払日)
 * - 同じ内容は何度読み込んでも 1 枚 (ID は 仕入先・請求日・区分・請求書番号 から)。同じ仕入先・同じ請求の月の請求書がほかに登録済みなら登録しない (二重にしない)
 * - 外す行 (exclude): 引き継いだ以前の買掛残高と同じ請求書など、登録しない行を 仕入先 (+ 金額・請求日) と理由で指定する
 * 読み取り・計画は何も書かない (書き込みは purchase-import-apply.ts)。import は計算の部品だけ
 */

export const PURCHASE_IMPORT_PREFIX = "ap_imp_";
export const isImportedPurchase = (p: Pick<PurchaseInvoice, "id">): boolean => p.id.startsWith(PURCHASE_IMPORT_PREFIX);

export interface PiRow {
  /** 元の行 (表示用。ファイル名 + 行の番号) */
  line: number;
  file?: string;
  code?: string;
  name?: string;
  store?: string;
  account?: string;
  /** 税込の金額 (円) */
  amount: number;
  invoiceDate?: string;
  book?: string;
  payDate?: string;
  memo?: string;
  invoiceNo?: string;
  tax?: number;
}

export interface PiExclude {
  /** 取引先コードか名前 */
  supplier: string;
  amount?: number;
  invoiceDate?: string;
  reason: string;
}

export interface PiInvoice {
  id: string;
  supplierId: string;
  supplierName: string;
  code?: string;
  invoiceDate: string;
  billMonth: string;
  dueDate: string;
  /** この請求書の区分 (行の指定 → 仕入先の設定 → 支払方法) と、行で指定した区分 */
  book: BookAs;
  bookExplicit?: BookAs;
  splits: PurchaseAccountSplit[];
  amount: number;
  taxAmount: number;
  description: string;
  invoiceNo?: string;
  lines: string[];
  /** new = 登録する / exists = 一括登録で登録済み / skip = 同じ月の請求書が登録済み / error = 登録できない */
  state: "new" | "exists" | "skip" | "error";
  problems: string[];
  warnings: string[];
}

export interface PiPlan {
  month?: string;
  invoices: PiInvoice[];
  excluded: { line: string; supplier: string; amount: number; reason: string }[];
  /** 仕入先の決まらない行など */
  rowProblems: { line: string; text: string }[];
  problems: string[];
  totals: { rows: number; invoices: number; amount: number; exists: number; skip: number; errors: number; excluded: number; excludedAmount: number };
  blocked?: string;
}

const nfkc = (v: string | undefined) => (v ?? "").normalize("NFKC").trim();
const lineLabel = (r: PiRow) => `${r.file ? `${r.file} ` : ""}${r.line} 行目`;
const stripCode = (v: string | undefined) => {
  const t = nfkc(v);
  return /^\d+$/.test(t) ? String(Number(t)) : t;
};

const SPEC: ColumnSpec<"code" | "name" | "store" | "account" | "amount" | "invoiceDate" | "book" | "payDate" | "memo" | "invoiceNo" | "tax"> = {
  code: ["取引先コード", "仕入先コード", "コード", "取引先CD", "仕入先CD", "取引先番号", /^(取引先|仕入先)?(コード|cd|code)$/],
  name: ["取引先名", "仕入先名", "取引先", "仕入先", "仕入れ先", "支払先", "業者名", /^(取引先|仕入先|仕入れ先|支払先)名?$/],
  store: ["店舗", "店舗名", "部門", "店"],
  account: ["科目", "勘定科目", "費目"],
  amount: ["金額", "金額税込", "税込金額", "請求額", "請求金額", "仕入金額", "当月仕入", "仕入", /^(請求|仕入)?金額/, /税込/],
  invoiceDate: ["請求日", "請求年月日", "日付", "伝票日付", "締め日", "締日"],
  book: ["区分", "計上区分", "計上の区分"],
  payDate: ["支払予定日", "支払日", "支払期限"],
  memo: ["摘要", "内容", "備考", "メモ", "品名"],
  invoiceNo: ["請求書番号", "請求番号", "伝票番号"],
  tax: ["消費税", "税額", "消費税額"],
};

const TOTAL_WORDS = /^(合計|総計|小計|計|総合計)$|合計$/;

/** 表 (CSV・Excel のシート) から行を読む。見出しの行が見つからない表は飛ばす */
export function readPurchaseTables(tables: { name: string; rows: string[][] }[], opts: { refDate?: string } = {}): { rows: PiRow[]; problems: string[]; tables: number } {
  const out: PiRow[] = [];
  const problems: string[] = [];
  let used = 0;
  for (const t of tables) {
    const found = findColumns<keyof typeof SPEC>(t.rows, SPEC, { required: ["amount", "code"] }) ?? findColumns<keyof typeof SPEC>(t.rows, SPEC, { required: ["amount", "name"] });
    if (!found) continue;
    used += 1;
    let prev: PiRow | undefined;
    t.rows.slice(found.headerRow + 1).forEach((r, i) => {
      const line = found.headerRow + 2 + i;
      const code = cell(r, found, "code");
      const name = cell(r, found, "name");
      const store = cell(r, found, "store");
      const account = cell(r, found, "account");
      const rawAmount = cell(r, found, "amount");
      if (TOTAL_WORDS.test(nfkc(name)) || TOTAL_WORDS.test(nfkc(code)) || TOTAL_WORDS.test(nfkc(store)) || TOTAL_WORDS.test(nfkc(account))) return;
      const amount = parseYen(rawAmount);
      if (!rawAmount && !code && !name) return;
      if (amount === undefined) {
        if (rawAmount) problems.push(`${t.name} ${line} 行目: 金額「${rawAmount}」が読めません`);
        return;
      }
      if (amount === 0) return;
      const rawDate = cell(r, found, "invoiceDate");
      const invoiceDate = rawDate ? parseDate(rawDate, { refDate: opts.refDate }) : undefined;
      if (rawDate && !invoiceDate) problems.push(`${t.name} ${line} 行目: 請求日「${rawDate}」が読めません`);
      const rawPay = cell(r, found, "payDate");
      const payDate = rawPay ? parseDate(rawPay, { refDate: opts.refDate }) : undefined;
      if (rawPay && !payDate) problems.push(`${t.name} ${line} 行目: 支払予定日「${rawPay}」が読めません`);
      // 仕入先も日付も空 = 上の行の続き (同じ請求書の内訳)
      const cont = !code && !name && prev;
      const row: PiRow = {
        line,
        file: t.name,
        ...(cont ? { code: prev!.code, name: prev!.name } : { ...(code ? { code } : {}), ...(name ? { name } : {}) }),
        ...(store ? { store } : {}),
        ...(account ? { account } : {}),
        amount,
        ...(invoiceDate ? { invoiceDate } : cont && prev!.invoiceDate ? { invoiceDate: prev!.invoiceDate } : {}),
        ...(cell(r, found, "book") ? { book: cell(r, found, "book") } : cont && prev!.book ? { book: prev!.book } : {}),
        ...(payDate ? { payDate } : cont && prev!.payDate ? { payDate: prev!.payDate } : {}),
        ...(cell(r, found, "memo") ? { memo: cell(r, found, "memo") } : {}),
        ...(cell(r, found, "invoiceNo") ? { invoiceNo: cell(r, found, "invoiceNo") } : cont && prev!.invoiceNo ? { invoiceNo: prev!.invoiceNo } : {}),
        ...(parseYen(cell(r, found, "tax")) !== undefined && cell(r, found, "tax") ? { tax: parseYen(cell(r, found, "tax")) } : {}),
      };
      out.push(row);
      prev = row;
    });
  }
  if (!used) problems.push("仕入の一覧が見つかりません。見出しの行に「取引先コード」か「取引先名」と「金額」を入れてください");
  return { rows: out, problems, tables: used };
}

/** data-fix などから渡された行 (JSON) をそろえる */
export function normalizePiRows(rows: unknown[]): { rows: PiRow[]; problems: string[] } {
  const out: PiRow[] = [];
  const problems: string[] = [];
  rows.forEach((x, i) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const s = (k: string) => (r[k] === undefined || r[k] === null ? "" : String(r[k]).trim());
    const amount = parseYen(s("amount"));
    if (amount === undefined) {
      problems.push(`${i + 1} 件目: 金額が読めません`);
      return;
    }
    const d = s("invoiceDate") ? parseDate(s("invoiceDate")) : undefined;
    if (s("invoiceDate") && !d) problems.push(`${i + 1} 件目: 請求日「${s("invoiceDate")}」が読めません`);
    const pd = s("payDate") ? parseDate(s("payDate")) : undefined;
    if (s("payDate") && !pd) problems.push(`${i + 1} 件目: 支払予定日「${s("payDate")}」が読めません`);
    out.push({ line: i + 1, ...(s("code") ? { code: s("code") } : {}), ...(s("name") ? { name: s("name") } : {}), ...(s("store") ? { store: s("store") } : {}), ...(s("account") ? { account: s("account") } : {}), amount, ...(d ? { invoiceDate: d } : {}), ...(s("book") ? { book: s("book") } : {}), ...(pd ? { payDate: pd } : {}), ...(s("memo") ? { memo: s("memo") } : {}), ...(s("invoiceNo") ? { invoiceNo: s("invoiceNo") } : {}), ...(parseYen(s("tax")) !== undefined && s("tax") ? { tax: parseYen(s("tax")) } : {}) });
  });
  return { rows: out, problems };
}

/** 区分の文字 → 区分 (空 = undefined・読めない = null) */
export function parseBookText(t: string | undefined): BookAs | undefined | null {
  const v = nfkc(t);
  if (!v) return undefined;
  if (/買掛/.test(v)) return "payable";
  if (/未払/.test(v)) return "accrued";
  if (/支払時|経費|都度|費用/.test(v)) return "expense";
  return null;
}

/** 外す行の入力 (1 行「コードか名前, 金額 (空でもよい), 理由」) を読む */
export function parseExcludes(text: string): { exclude: PiExclude[]; errors: string[] } {
  const exclude: PiExclude[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    const parts = splitFixLine(t);
    const supplier = parts[0];
    // 「コード, 金額」だけ (2 つ目が金額) は理由の書き忘れとみなす
    const amountRaw = parts.length >= 3 || (parts.length === 2 && parseYen(parts[1]) !== undefined) ? parts[1] : "";
    const reason = (parts.length >= 3 ? parts.slice(2) : amountRaw ? [] : parts.slice(1)).join(",").trim();
    const amount = amountRaw ? parseYen(amountRaw) : undefined;
    if (!supplier || (amountRaw && amount === undefined)) errors.push(`${i + 1} 行目: 「コードか名前, 金額, 理由」の形で入れてください`);
    else if (!reason) errors.push(`${i + 1} 行目: 理由を入れてください`);
    else exclude.push({ supplier, ...(amount !== undefined ? { amount } : {}), reason: reason.slice(0, 200) });
  });
  return { exclude, errors };
}

const ACCRUED_ACCOUNT = "未払金";

function accountOf(raw: string | undefined): string | undefined | null {
  const v = nfkc(raw);
  if (!v) return undefined;
  if (v === ACCRUED_ACCOUNT) return ACCRUED_ACCOUNT;
  return (PURCHASE_ACCOUNTS as readonly string[]).find((a) => nfkc(a) === v) ?? null;
}

export function storeOfText(db: Pick<Database, "stores">, raw: string | undefined): StoreId | undefined {
  const v = nfkc(raw);
  if (!v) return undefined;
  const byId = db.stores.find((s) => s.id === v);
  if (byId) return byId.id;
  if (v.startsWith("本部") || v.startsWith("本社")) return db.stores.find((s) => s.kind === "hq")?.id;
  const hits = db.stores.filter((s) => s.kind !== "hq" && (nfkc(s.name) === v || nfkc(s.shortName) === v || nfkc(s.name).startsWith(v) || nfkc(s.shortName).startsWith(v) || v.startsWith(nfkc(s.shortName))));
  return hits.length === 1 ? hits[0].id : undefined;
}

/** 仕入先: 取引先コード → 名前 (支払予定表の別の名前も)。決まらなければ理由 */
export function resolvePiSupplier(suppliers: Supplier[], code: string | undefined, name: string | undefined): { supplier?: Supplier; error?: string; warn?: string } {
  const c = stripCode(code);
  const byName = (n: string) => {
    const k = supplierKey(n);
    const nk = nameKey(n);
    const hits = suppliers.filter((s) => supplierKey(s.name) === k || nameKey(s.name) === nk || (s.notes ?? "").includes(`「${n.trim()}」`));
    return hits;
  };
  if (c) {
    const hits = suppliers.filter((s) => s.payProfile?.code && stripCode(s.payProfile.code) === c);
    if (hits.length === 1) {
      const s = hits[0];
      const warn = name && !byName(name).some((x) => x.id === s.id) && !(supplierKey(s.name).includes(supplierKey(name)) || supplierKey(name).includes(supplierKey(s.name))) ? `取引先コード ${c} は「${s.name}」です (一覧の名前「${name}」と違います)` : undefined;
      return { supplier: s, ...(warn ? { warn } : {}) };
    }
    if (hits.length > 1) return { error: `取引先コード ${c} の仕入先が ${hits.length} 社あります` };
    if (!name) return { error: `取引先コード ${c} の仕入先が登録されていません` };
  }
  if (name) {
    const hits = byName(name);
    if (hits.length === 1) return { supplier: hits[0] };
    if (hits.length > 1) return { error: `「${name}」に当たる仕入先が ${hits.length} 社あります。取引先コードを入れてください` };
    return { error: `仕入先「${name}」${c ? ` (取引先コード ${c})` : ""}が登録されていません` };
  }
  return { error: "取引先コードか取引先名を入れてください" };
}

/** その仕入先の請求書の店舗 × 科目 (新しい請求書から。引き継いだ残高も) */
function historyOf(db: Pick<Database, "purchases">, supplierId: string): PurchaseAccountSplit[][] {
  return db.purchases
    .filter((p) => p.supplierId === supplierId && p.status !== "rejected" && !isImportedPurchase(p))
    .sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate) || b.createdAt.localeCompare(a.createdAt))
    .map((p) => splitsOf(p));
}

export function planPurchaseImport(db: Pick<Database, "suppliers" | "purchases" | "stores">, input: { rows: PiRow[]; month?: string; exclude?: PiExclude[] }, today: string): PiPlan {
  const problems: string[] = [];
  const rowProblems: PiPlan["rowProblems"] = [];
  const month = input.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(input.month) ? input.month : undefined;
  if (input.month && !month) problems.push(`月「${input.month}」が読めません (YYYY-MM)`);
  // 外す行
  const excluded: PiPlan["excluded"] = [];
  const dropped = new Set<PiRow>();
  for (const x of input.exclude ?? []) {
    const r0 = resolvePiSupplier(db.suppliers, /^\d+$/.test(nfkc(x.supplier)) ? x.supplier : undefined, /^\d+$/.test(nfkc(x.supplier)) ? undefined : x.supplier);
    if (!r0.supplier) {
      problems.push(`外す行「${x.supplier}」: ${r0.error}`);
      continue;
    }
    if (!x.reason?.trim()) {
      problems.push(`外す行「${x.supplier}」: 理由を入れてください`);
      continue;
    }
    const hits = input.rows.filter((r) => !dropped.has(r) && resolvePiSupplier(db.suppliers, r.code, r.name).supplier?.id === r0.supplier!.id && (x.amount === undefined || r.amount === x.amount) && (!x.invoiceDate || (r.invoiceDate ?? (month ? monthEnd(month) : "")) === x.invoiceDate));
    if (!hits.length) {
      problems.push(`外す行「${x.supplier}${x.amount !== undefined ? ` ${x.amount.toLocaleString("ja-JP")} 円` : ""}」に当たる行がありません`);
      continue;
    }
    for (const r of hits) {
      dropped.add(r);
      excluded.push({ line: lineLabel(r), supplier: r0.supplier.name, amount: r.amount, reason: x.reason.trim() });
    }
  }
  type Acc = { inv: PiInvoice; supplier: Supplier; rows: PiRow[] };
  const groups = new Map<string, Acc>();
  const history = new Map<string, PurchaseAccountSplit[][]>();
  for (const r of input.rows) {
    if (dropped.has(r)) continue;
    const label = lineLabel(r);
    const sr = resolvePiSupplier(db.suppliers, r.code, r.name);
    if (!sr.supplier) {
      rowProblems.push({ line: label, text: `${sr.error} (${r.amount.toLocaleString("ja-JP")} 円)` });
      continue;
    }
    const s = sr.supplier;
    const invoiceDate = r.invoiceDate ?? (month ? monthEnd(month) : undefined);
    if (!invoiceDate) {
      rowProblems.push({ line: label, text: `${s.name}: 請求日がありません (請求日の列か、月を指定してください)` });
      continue;
    }
    const bookText = parseBookText(r.book);
    if (bookText === null) {
      rowProblems.push({ line: label, text: `${s.name}: 区分「${r.book}」が分かりません (買掛金・未払金・支払時に計上)` });
      continue;
    }
    let account = accountOf(r.account);
    if (account === null) {
      rowProblems.push({ line: label, text: `${s.name}: 科目「${r.account}」が仕入の科目にありません` });
      continue;
    }
    let storeId = storeOfText(db, r.store);
    if (r.store && !storeId) {
      rowProblems.push({ line: label, text: `${s.name}: 店舗「${r.store}」が分かりません` });
      continue;
    }
    const bookExplicit = bookText ?? (account === ACCRUED_ACCOUNT ? "accrued" : undefined);
    const book = bookExplicit ?? bookAsOf({ bookAs: undefined, payMethod: undefined, status: "approved" }, s);
    const key = `${s.id}|${invoiceDate}|${book}|${nfkc(r.invoiceNo)}`;
    let g = groups.get(key);
    if (!g) {
      const id = `${PURCHASE_IMPORT_PREFIX}${rowFingerprint([s.id, invoiceDate, book, nfkc(r.invoiceNo)])}`;
      g = { supplier: s, rows: [], inv: { id, supplierId: s.id, supplierName: s.name, code: s.payProfile?.code, invoiceDate, billMonth: billMonth({ invoiceDate }), dueDate: "", book, ...(bookExplicit ? { bookExplicit } : {}), splits: [], amount: 0, taxAmount: 0, description: "", ...(nfkc(r.invoiceNo) ? { invoiceNo: nfkc(r.invoiceNo) } : {}), lines: [], state: "new", problems: [], warnings: [] } };
      groups.set(key, g);
    }
    g.rows.push(r);
    g.inv.lines.push(label);
    if (sr.warn && !g.inv.warnings.includes(sr.warn)) g.inv.warnings.push(sr.warn);
    // 店舗・科目の空いた行: その仕入先のこれまでの請求書から
    if (!storeId || !account) {
      if (!history.has(s.id)) history.set(s.id, historyOf(db, s.id));
      const hist = history.get(s.id)!;
      const latest = hist[0] ?? [];
      const all = hist.flat();
      if (!storeId && !account) {
        if (latest.length === 1) {
          storeId = latest[0].storeId;
          account = latest[0].account;
        } else {
          g.inv.problems.push(latest.length ? `${label}: ${s.name} はこれまで ${latest.length} つの店舗・科目に分けているため、店舗と科目の内訳を入れてください` : `${label}: ${s.name} の店舗と科目を入れてください (これまでの請求書がありません)`);
          continue;
        }
      } else if (!account) {
        const accs = [...new Set(all.filter((x) => x.storeId === storeId).map((x) => x.account))];
        account = accs.length === 1 ? accs[0] : (PURCHASE_ACCOUNTS as readonly string[]).includes(s.category) ? s.category : undefined;
        if (!account) {
          g.inv.problems.push(`${label}: ${s.name} の科目を入れてください`);
          continue;
        }
      } else {
        const stores = [...new Set(all.filter((x) => x.account === account).map((x) => x.storeId))];
        const any = [...new Set(all.map((x) => x.storeId))];
        storeId = stores.length === 1 ? stores[0] : any.length === 1 ? any[0] : undefined;
        if (!storeId) {
          g.inv.problems.push(`${label}: ${s.name} の店舗を入れてください`);
          continue;
        }
      }
    }
    const x = g.inv.splits.find((sp) => sp.storeId === storeId && sp.account === account);
    if (x) x.amount += r.amount;
    else g.inv.splits.push({ storeId: storeId!, account: account!, amount: r.amount });
    g.inv.amount += r.amount;
  }
  const invoices: PiInvoice[] = [];
  for (const { inv, supplier: s, rows } of groups.values()) {
    inv.splits = inv.splits.filter((x) => x.amount !== 0);
    if (inv.amount <= 0 && !inv.problems.length) inv.problems.push(`${s.name} ${inv.invoiceDate}: 合計が ${inv.amount.toLocaleString("ja-JP")} 円です (マイナスは支払予定表の「相殺」で入れてください)`);
    const pays = [...new Set(rows.map((r) => r.payDate).filter(Boolean))].sort() as string[];
    if (pays.length > 1) inv.warnings.push(`支払予定日が行ごとに違うため、一番早い ${pays[0]} にしています`);
    inv.dueDate = pays[0] ?? dueDateFor(inv.invoiceDate, supplierTerms(s));
    const taxes = rows.map((r) => r.tax);
    inv.taxAmount = taxes.every((t) => t !== undefined) && taxes.length ? taxes.reduce((a, t) => a! + t!, 0)! : Math.floor(inv.amount - inv.amount / 1.1);
    const memos = [...new Set(rows.map((r) => r.memo).filter(Boolean))] as string[];
    inv.description = (memos.length ? memos.join(" / ") : `${Number(inv.billMonth.slice(5))}月分の仕入 (一括登録)`).slice(0, 300);
    if (month && inv.billMonth !== month) inv.warnings.push(`請求日 ${inv.invoiceDate} は ${Number(inv.billMonth.slice(5))}月分の請求として数えます (選んだ月と違います)`);
    if (inv.invoiceDate > today) inv.problems.push(`請求日 ${inv.invoiceDate} が今日より先です`);
    const done = db.purchases.find((p) => p.id === inv.id);
    // 引き継いだ以前の買掛残高と同じ金額 (同じ請求書を二重にしていないか)
    const open = db.purchases.filter((p) => p.supplierId === s.id && isOpeningPurchase(p) && p.status !== "rejected" && (p.amount === inv.amount || rows.some((r) => r.amount === p.amount)));
    for (const p of open) inv.warnings.push(`引き継いだ以前の買掛残高 (${Number(billMonth(p).slice(5))}月分 ${p.amount.toLocaleString("ja-JP")} 円) と同じ金額です。同じ請求書なら、外す行に入れてください`);
    const others = db.purchases.filter((p) => p.supplierId === s.id && p.status !== "rejected" && !isImportedPurchase(p) && !isOpeningPurchase(p) && billMonth(p) === inv.billMonth);
    if (inv.problems.length) inv.state = "error";
    else if (done) {
      inv.state = "exists";
      if (done.amount !== inv.amount) inv.warnings.push(`一括登録で登録済みの請求書 ${done.number} (${done.amount.toLocaleString("ja-JP")} 円) と金額が違います。直すときは取り消してから登録し直すか、仕入請求書の画面の「金額・内容の訂正」で直してください`);
    } else if (others.length) {
      inv.state = "skip";
      inv.warnings.push(`同じ月の請求書 ${others.map((p) => `${p.number} (${p.amount.toLocaleString("ja-JP")} 円)`).join("・")} が登録済みのため、登録しません`);
    }
    invoices.push(inv);
  }
  invoices.sort((a, b) => (a.code && b.code ? Number(stripCode(a.code)) - Number(stripCode(b.code)) : 0) || a.supplierName.localeCompare(b.supplierName, "ja") || a.invoiceDate.localeCompare(b.invoiceDate));
  const fresh = invoices.filter((i) => i.state === "new");
  const errors = invoices.filter((i) => i.state === "error");
  const totals = { rows: input.rows.length, invoices: fresh.length, amount: fresh.reduce((a, i) => a + i.amount, 0), exists: invoices.filter((i) => i.state === "exists").length, skip: invoices.filter((i) => i.state === "skip").length, errors: errors.length, excluded: excluded.length, excludedAmount: excluded.reduce((a, x) => a + x.amount, 0) };
  let blocked: string | undefined;
  if (!input.rows.length) blocked = "登録する行がありません";
  else if (rowProblems.length || errors.length || problems.length) blocked = `直すところが ${rowProblems.length + errors.length + problems.length} 件あります (仕入先・店舗・科目・日付・外す行)。一覧を直してから読み込み直してください`;
  else if (!fresh.length) blocked = "新しく登録する請求書はありません (すべて登録済みか、同じ月の請求書があります)";
  return { month, invoices, excluded, rowProblems, problems, totals, blocked };
}
