import type { BookAs, Database, PayPlanSection, PurchaseAccountSplit, PurchaseInvoice, StoreId, Supplier, SupplierPayProfile } from "@/lib/db/types";
import { OPENING_PURCHASE_PREFIX, isOpeningPurchase } from "@/lib/payables/opening";
import { monthEnd } from "@/lib/payables/ap-monthly";
import { dueDateFor, supplierTerms } from "@/lib/suppliers";

/**
 * 仕入先と以前の買掛残高の引き継ぎ (経理の第 1 段階)
 * ------------------------------------------------------------
 * 読めるファイルは 2 とおり (お客様のご連絡 2026-12-04「■5」: 従来の「支払予定表」と「買掛一覧」が正しい。「買掛支払管理」は 2 つをまとめた試作で、
 * 数値が引き継がれていない可能性がある):
 * ① 従来の「買掛一覧」(kind = ledger。シート「8.9」= 令和8年9月時点の 店舗 × 科目 の行と「9月仕入・9月支払・9月残」の列) + 「支払予定表」(シート「2026.10」。
 *   右の「振込手数料一覧」= 仕入先ごとの 手数料・負担・支払サイト)。買掛一覧はシートが月ごとの写しなので、一番新しい月のシートだけを読む。
 *   以前の買掛残高は「残」の列が正しい値: 残を新しい月の仕入から順に割り当て、仕入先 × 請求の月 × 区分ごとに 1 枚の仕入請求書 (支払待ち) にする
 *   (請求の月より遅れて払うもの・一部だけ払ったものも、残っている額のまま引き継ぐ)
 * ② 「買掛支払管理」(kind = manage。「取引先マスター」+「月別買掛入力」)。選んだ月末にまだ払っていない月の分 = 支払サイト 1 か月 = その月の仕入 /
 *   2 か月 = 前の月とその月の仕入
 * - 仕入先: 登録済み (同じコード・同じ名前) は空の項目だけ入れる
 * - 支払予定表 (.xlsx) を一緒に読むと、支払予定表の欄と並びも入れる
 * 読み取り (readTakeover) と計画 (planTakeover) は何も書かない。書くのは applySuppliers・applyOpenings (どちらも、もう一度実行しても増えない)
 */

export interface TakeoverTable {
  name: string;
  rows: string[][];
}

export interface TkSupplier {
  code: string;
  name: string;
  site?: number;
  feeBearer?: "ours" | "theirs";
  fee?: number;
  nonInvoice: boolean;
}

export interface TkLine {
  row: number;
  code: string;
  name: string;
  storeRaw: string;
  account: string;
  months: Record<string, { bill: number; pay: number; balance: number }>;
}

export interface TakeoverFile {
  /** ledger = 従来の買掛一覧 + 支払予定表 / manage = 買掛支払管理 (なし = 以前に読み込んだ表 = manage) */
  kind?: "ledger" | "manage";
  /** 買掛一覧の読んだシート (一番新しい月) */
  ledgerSheet?: string;
  suppliers: TkSupplier[];
  lines: TkLine[];
  /** 月別買掛入力にある月 (古い順) */
  months: string[];
  plan: { name: string; group: PayPlanSection; order: number }[];
  planSheet?: string;
  problems: string[];
}

const nfkc = (v: string | undefined) => (v ?? "").normalize("NFKC").trim();
const flat = (v: string | undefined) => nfkc(v).replace(/\s+/g, "");
const num = (v: string | undefined): number => {
  const t = flat(v).replace(/[,¥円]/g, "").replace(/^[▲△]/, "-");
  return /^-?\d+(\.\d+)?$/.test(t) ? Math.round(Number(t)) : 0;
};

/** 名前の照合 (全角・半角、空白、会社の種類、記号の違いを除く) */
export const supplierKey = (name: string): string =>
  flat(name)
    .toLowerCase()
    .replace(/株式会社|有限会社|合同会社|合資会社|\((株|有|同|資)\)/g, "")
    .replace(/[()「」・.,，、。\-‐－―ー〜~]/g, "");

const headerOf = (rows: string[][], need: string[]): { at: number; col: Map<string, number> } | undefined => {
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cells = rows[i].map(flat);
    if (need.every((n) => cells.some((c) => c.startsWith(n)))) return { at: i, col: new Map(cells.map((c, k) => [c, k] as [string, number]).filter(([c]) => c).reverse()) };
  }
  return undefined;
};

const PLAN_LABELS: [RegExp, PayPlanSection][] = [
  [/^畳計$/, "tatami"],
  [/^リフォーム計$/, "reform"],
  [/^襖計$/, "fusuma"],
  [/^広告宣伝計$/, "ad"],
  [/^未払計$/, "accrued"],
  [/^その他計$/, "other"],
  [/^現金払計$/, "cash"],
];

/** 支払予定表の 1 枚 (A・F・L・Q 列の名前。「畳 計」などの行までが 1 つの欄) */
function planNames(rows: string[][]): TakeoverFile["plan"] {
  const out: TakeoverFile["plan"] = [];
  for (const c of [0, 5, 11, 16]) {
    let names: string[] = [];
    for (let r = 3; r < Math.min(rows.length, 60); r++) {
      const v = flat(rows[r]?.[c]);
      if (!v) continue;
      const hit = PLAN_LABELS.find(([re]) => re.test(v));
      if (!hit) {
        if (!/^\d+$/.test(v) && !/合計|総計|当月払/.test(v)) names.push(v);
        continue;
      }
      names.forEach((name, i) => out.push({ name: name.replace(/(?<=\D)\d$/, ""), group: hit[1], order: i + 1 }));
      names = [];
    }
  }
  return out;
}

/** 表の名前 (「買掛一覧R8年度.xlsx / 8.9」「… / 2026.9」) の年月。令和の年は 2018 を足す */
function sheetMonthOf(name: string): { year: number; month: number } | undefined {
  const sheet = nfkc(name.split(" / ").at(-1));
  const m = sheet.match(/^(?:R|令和)?\s*(\d{1,4})\.(\d{1,2})(?!\d)/);
  if (!m) return undefined;
  const y = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return undefined;
  return { year: y < 100 ? 2018 + y : y, month };
}
const ymKey = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

/** 従来の買掛一覧の 1 枚 (コード・仕入れ先・店舗・科目 + 「9月仕入」「9月支払」「9月残」の列)。年は表の名前の年月から決める */
function readLedgerSheet(t: TakeoverTable): { at: { year: number; month: number }; lines: TkLine[]; months: string[] } | undefined {
  let head = -1;
  for (let i = 0; i < Math.min(t.rows.length, 10); i++) {
    const cells = t.rows[i].map(flat);
    if (cells.some((c) => c === "コード") && cells.some((c) => /^仕入れ?先$/.test(c)) && cells.some((c) => c === "店舗") && cells.some((c) => c === "科目") && cells.some((c) => /^\d{1,2}月(仕入|支払|残)$/.test(c))) {
      head = i;
      break;
    }
  }
  const at = sheetMonthOf(t.name);
  if (head < 0 || !at) return undefined;
  const cells = t.rows[head].map(flat);
  const colOf = (re: RegExp) => cells.findIndex((c) => re.test(c));
  const cols = cells.map((c, i) => ({ i, m: c.match(/^(\d{1,2})月(仕入|支払|残)$/) })).filter((x) => x.m);
  // 左から順に月が進む (12 月の次は翌年の 1 月)。表の名前の月を最初に見つけた列をその年にする
  const seq = cols.map((x) => Number(x.m![1]));
  const anchor = seq.indexOf(at.month);
  if (anchor < 0) return undefined;
  const years: number[] = new Array(seq.length);
  years[anchor] = at.year;
  for (let k = anchor + 1; k < seq.length; k++) years[k] = years[k - 1] + (seq[k] < seq[k - 1] ? 1 : 0);
  for (let k = anchor - 1; k >= 0; k--) years[k] = years[k + 1] - (seq[k] > seq[k + 1] ? 1 : 0);
  const c = { code: colOf(/^コード$/), name: colOf(/^仕入れ?先$/), store: colOf(/^店舗$/), account: colOf(/^科目$/) };
  const lines: TkLine[] = [];
  t.rows.slice(head + 1).forEach((r, n) => {
    const code = flat(r[c.code]);
    if (!/^\d+$/.test(code)) return;
    // 名前の後ろのふりがな (「トビイチ（足場）アシバ」) は外す
    const line: TkLine = { row: head + 2 + n, code, name: nfkc(r[c.name]).replace(/\)[ァ-ヶー]+$/, ")"), storeRaw: flat(r[c.store]), account: flat(r[c.account]).replace(/\)[ァ-ヶー]+$/, ")"), months: {} };
    cols.forEach((x, k) => {
      const m = ymKey(years[k], seq[k]);
      const cell = (line.months[m] ??= { bill: 0, pay: 0, balance: 0 });
      const v = num(r[x.i]);
      if (x.m![2] === "仕入") cell.bill = v;
      else if (x.m![2] === "支払") cell.pay = v;
      else cell.balance = v;
    });
    lines.push(line);
  });
  return { at, lines, months: [...new Set(cols.map((_, k) => ymKey(years[k], seq[k])))].sort() };
}

/** 支払予定表の右の「振込手数料一覧」(取引先・手数料・負担・支払サイト（月）) */
function readFeeList(t: TakeoverTable): { name: string; fee?: number; feeBearer?: "ours" | "theirs"; site?: number }[] {
  const out: { name: string; fee?: number; feeBearer?: "ours" | "theirs"; site?: number }[] = [];
  for (let i = 0; i < Math.min(t.rows.length, 10); i++) {
    const cells = t.rows[i].map(flat);
    const c = cells.findIndex((x) => x === "振込手数料一覧");
    if (c < 0) continue;
    const bearerAt = cells.findIndex((x, k) => k > c && x === "負担");
    const siteAt = cells.findIndex((x, k) => k > c && /^支払サイト/.test(x));
    for (const r of t.rows.slice(i + 1)) {
      const name = nfkc(r[c]);
      if (!name || /計$|合計/.test(flat(name))) continue;
      const fee = flat(r[c + 1]);
      const bearer = bearerAt >= 0 ? flat(r[bearerAt]) : "";
      const site = siteAt >= 0 ? flat(r[siteAt]) : "";
      out.push({ name, fee: /^\d+$/.test(fee) ? Number(fee) : undefined, feeBearer: bearer === "先方" ? "theirs" : bearer === "当方" ? "ours" : undefined, site: /^[0-3]$/.test(site) ? Number(site) : undefined });
    }
    break;
  }
  return out;
}

export function readTakeover(tables: TakeoverTable[]): TakeoverFile {
  const file: TakeoverFile = { suppliers: [], lines: [], months: [], plan: [], problems: [] };
  // ① 従来の買掛一覧 (月ごとの写しのシートのうち一番新しい月だけ)
  const ledgers = tables.map((t) => ({ t, r: readLedgerSheet(t) })).filter((x) => x.r && x.r.lines.length);
  const newest = ledgers.sort((a, b) => b.r!.at.year * 12 + b.r!.at.month - (a.r!.at.year * 12 + a.r!.at.month))[0];
  for (const t of tables) {
    if (ledgers.some((x) => x.t === t)) continue;
    const led = headerOf(t.rows, ["コード", "取引先", "店舗", "科目"]);
    if (led) {
      const cols = [...led.col].map(([k, i]) => ({ i, m: k.match(/^(\d{4})-(\d{2})(仕入|支払|残高)$/) })).filter((x) => x.m);
      if (!cols.length) continue;
      const months = [...new Set(cols.map((x) => `${x.m![1]}-${x.m![2]}`))].sort();
      file.months = [...new Set([...file.months, ...months])].sort();
      const at = (k: string) => [...led.col].find(([c]) => c.startsWith(k))?.[1] ?? -1;
      t.rows.slice(led.at + 1).forEach((r, n) => {
        const code = flat(r[at("コード")]);
        if (!code) return;
        const line: TkLine = { row: led.at + 2 + n, code, name: nfkc(r[at("取引先")]), storeRaw: flat(r[at("店舗")]), account: flat(r[at("科目")]).replace(/\)[ァ-ヶー]+$/, ")"), months: {} };
        for (const x of cols) {
          const m = `${x.m![1]}-${x.m![2]}`;
          const cell = (line.months[m] ??= { bill: 0, pay: 0, balance: 0 });
          const v = num(r[x.i]);
          if (x.m![3] === "仕入") cell.bill = v;
          else if (x.m![3] === "支払") cell.pay = v;
          else cell.balance = v;
        }
        file.lines.push(line);
      });
      continue;
    }
    const mas = headerOf(t.rows, ["コード", "取引先", "支払サイト"]);
    if (mas) {
      const at = (k: string) => [...mas.col].find(([c]) => c.startsWith(k))?.[1] ?? -1;
      for (const r of t.rows.slice(mas.at + 1)) {
        const code = flat(r[at("コード")]);
        const name = nfkc(r[at("取引先")]);
        if (!code || !name) continue;
        if (file.suppliers.some((s) => s.code === code)) {
          file.problems.push(`取引先マスターに同じコード ${code} が 2 つあります (${name})。先の行を使います`);
          continue;
        }
        const site = flat(r[at("支払サイト")]);
        const bearer = flat(r[at("手数料負担")]);
        const fee = flat(r[at("手数料(円)")]);
        file.suppliers.push({ code, name, site: /^[0-3]$/.test(site) ? Number(site) : undefined, feeBearer: bearer === "先方" ? "theirs" : bearer === "当方" ? "ours" : undefined, fee: /^\d+$/.test(fee) ? Number(fee) : undefined, nonInvoice: /^(非|☆|○|1)/.test(flat(r[at("非インボイス")])) });
      }
    }
  }
  if (newest && !file.lines.length) {
    file.kind = "ledger";
    file.ledgerSheet = newest.t.name.split(" / ").at(-1);
    file.lines = newest.r!.lines;
    file.months = newest.r!.months;
  } else if (file.lines.length) file.kind = "manage";
  // 支払予定表 (シートの名前「2026.10」) の一番新しい月で、名前の並びのあるもの
  const plans = tables
    .map((t) => ({ t, m: t.name.match(/(\d{4})\.(\d{1,2})\s*$/) }))
    .filter((x) => x.m && x.t.rows.some((r) => r.some((c) => /^畳計$/.test(flat(c)))))
    .map((x) => ({ key: Number(x.m![1]) * 12 + Number(x.m![2]), name: x.t.name.split(" / ").at(-1)!, list: planNames(x.t.rows) }))
    .filter((x) => x.list.length)
    .sort((a, b) => b.list.length - a.list.length || b.key - a.key);
  const best = plans.length ? [...plans].sort((a, b) => Number(b.list.length >= plans[0].list.length * 0.9) - Number(a.list.length >= plans[0].list.length * 0.9) || b.key - a.key)[0] : undefined;
  if (best) {
    file.plan = best.list;
    file.planSheet = best.name;
  }
  if (file.kind === "ledger" && !file.suppliers.length) {
    // 仕入先 = 買掛一覧のコードと名前。手数料・負担・支払サイトは支払予定表の「振込手数料一覧」(一番新しい月) から名前で当てる
    const fees = tables
      .map((t) => ({ m: sheetMonthOf(t.name), list: readFeeList(t) }))
      .filter((x) => x.m && x.list.length)
      .sort((a, b) => b.m!.year * 12 + b.m!.month - (a.m!.year * 12 + a.m!.month))[0]?.list ?? [];
    // 名前は同じコードの行のうち一番長いもの (「協同」と「協同プランニング」の行があるため)
    const names = new Map<string, string>();
    for (const l of file.lines) if (l.name.length > (names.get(l.code)?.length ?? 0)) names.set(l.code, l.name);
    for (const [code, name] of names) {
      const l = { code, name };
      const k = supplierKey(l.name);
      const exact = fees.filter((f) => supplierKey(f.name) === k);
      const loose = exact.length ? exact : fees.filter((f) => supplierKey(f.name).length >= 2 && k.length >= 2 && (supplierKey(f.name).includes(k) || k.includes(supplierKey(f.name))));
      const f = loose.length === 1 ? loose[0] : undefined;
      file.suppliers.push({ code: l.code, name: l.name, site: f?.site, feeBearer: f?.feeBearer, fee: f?.fee, nonInvoice: false });
    }
    if (!fees.length) file.problems.push("支払予定表の「振込手数料一覧」(手数料・負担・支払サイト) が見つかりません。支払予定表の Excel も一緒に選ぶと、仕入先の手数料と支払サイトが入ります");
    file.problems.push("非インボイスの仕入先は、表の色で分けているため読み取れません。取り込んだあと、仕入先の画面で入れてください");
  }
  if (!file.suppliers.length) file.problems.push("仕入先の表が見つかりません (従来の「買掛一覧」か、「買掛支払管理」の「取引先マスター」)");
  if (!file.lines.length) file.problems.push("月ごとの仕入・支払・残の表が見つかりません (従来の「買掛一覧」の月のシートか、「買掛支払管理」の「月別買掛入力」)");
  const known = new Set(file.suppliers.map((s) => s.code));
  const where = file.kind === "ledger" ? `買掛一覧「${file.ledgerSheet}」` : "月別買掛入力";
  for (const l of file.lines) if (!known.has(l.code)) file.problems.push(`${where} ${l.row} 行目: コード ${l.code} (${l.name}) が取引先マスターにありません`);
  return file;
}

/* ---------------- 計画 ---------------- */

export interface TkSupplierPlan {
  code: string;
  name: string;
  action: "create" | "fill" | "same";
  supplierId?: string;
  /** 登録済みの名前 (違うとき) */
  registeredAs?: string;
  /** 入れる項目 (日本語) */
  fills: string[];
  values: Pick<Supplier, "name" | "kind" | "category" | "paymentTerms" | "closingDay"> & Partial<Pick<Supplier, "payMonthOffset" | "payDay" | "payMethod">> & { payProfile: SupplierPayProfile };
}

export interface TkOpening {
  id: string;
  code: string;
  name: string;
  /** 請求の月 */
  billed: string;
  invoiceDate: string;
  dueDate: string;
  book: BookAs;
  splits: PurchaseAccountSplit[];
  amount: number;
  /** 登録済み (前に引き継いだ請求書) */
  exists: boolean;
  /** 残高を手直しした仕入先 (表の残高と理由) */
  fixed?: { table: number; reason: string };
}

export interface TkCheck {
  code: string;
  name: string;
  workbook: number;
  opening: number;
  /** 引き継ぐ残高 − 正しい残高 (手直しがあれば手直しの額、なければ表の残高) */
  diff: number;
  /** 手直しした残高と理由 */
  fixed?: { amount: number; reason: string };
}

/**
 * 引き継ぐ残高の手直し (仕入先ごと。表の月末の残高が誤っていて、お客様が正しい額を確かめたとき。理由は必須で、確認の画面・変更履歴に残す)。
 * supplier = 取引先コードか名前 / amount = その仕入先の月末の残高 (円。0 = 引き継がない) / store・account = 店舗・科目の行が 2 つ以上あるとき直す行
 */
export interface TakeoverOverride {
  supplier: string;
  amount: number;
  reason: string;
  store?: string;
  account?: string;
}

/**
 * 1 行の入力 (コンマ・タブ区切り) を分ける。金額の桁区切り「28,000」「1,234,567」は 1 つの欄にまとめる
 * (2 つ目の欄から: 1〜3 桁の数字の後ろに 3 桁の数字の欄が続けば同じ金額)
 */
export function splitFixLine(line: string): string[] {
  const parts = line.split(/[,，\t]/).map((x) => x.trim());
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const last = out.length - 1;
    if (last >= 1 && /^[-▲△]?\d{1,3}(,\d{3})*$/.test(out[last]) && /^\d{3}(円)?$/.test(nfkc(p)) && !/\d{4}/.test(out[last])) {
      out[last] = `${out[last]},${p}`;
      continue;
    }
    out.push(p);
  }
  return out;
}

/** 手直しの入力 (1 行「コードか名前, 金額, 理由[, 店舗, 科目]」) を読む */
export function parseTakeoverOverrides(text: string): { overrides: TakeoverOverride[]; errors: string[] } {
  const overrides: TakeoverOverride[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    const parts = splitFixLine(t);
    const [supplier, amountRaw, reason, store, account] = parts;
    const amount = Number(nfkc(amountRaw).replace(/[,円¥\s]/g, ""));
    if (parts.length > 5) errors.push(`${i + 1} 行目: 項目が多すぎます。理由にはコンマを使わずに入れてください`);
    else if (!supplier || !amountRaw || !Number.isInteger(amount) || amount < 0) errors.push(`${i + 1} 行目: 「コードか名前, 金額, 理由」の形で入れてください`);
    else if (!reason) errors.push(`${i + 1} 行目: 理由を入れてください`);
    else overrides.push({ supplier, amount, reason: reason.slice(0, 200), ...(store ? { store } : {}), ...(account ? { account } : {}) });
  });
  return { overrides, errors };
}

export interface TakeoverPlan {
  month: string;
  /** 読んだ表の種類 (TakeoverFile.kind) */
  source?: "ledger" | "manage";
  suppliers: TkSupplierPlan[];
  openings: TkOpening[];
  checks: TkCheck[];
  totals: { workbook: number; opening: number; diff: number };
  /** 取り込めない理由 (買掛残高) */
  blocked?: string;
  problems: string[];
}

export const prevMonthOf = (month: string, n = 1): string => {
  const k = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 - n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
};

/** 仕入の入っている一番新しい月 */
export function latestBilledMonth(file: TakeoverFile): string | undefined {
  return [...file.months].reverse().find((m) => file.lines.some((l) => l.months[m]?.bill));
}

const ACCRUED = "未払金";

function storeIdOf(db: Pick<Database, "stores">, raw: string): StoreId | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("本部")) return db.stores.find((s) => s.kind === "hq")?.id;
  return db.stores.find((s) => s.kind !== "hq" && (s.name.startsWith(raw) || s.shortName.startsWith(raw)))?.id;
}

function termsText(site: number | undefined): string {
  return site === undefined ? "" : `月末締め ${["当月", "翌月", "翌々月", "3か月後"][site]}末払い`;
}

export function planTakeover(db: Pick<Database, "suppliers" | "purchases" | "stores">, file: TakeoverFile, month: string, today: string, overrides: TakeoverOverride[] = []): TakeoverPlan {
  const problems = [...file.problems];
  const byCode = new Map(file.suppliers.map((s) => [s.code, s]));
  const linesOf = new Map<string, TkLine[]>();
  for (const l of file.lines) linesOf.set(l.code, [...(linesOf.get(l.code) ?? []), l]);

  // 残高の手直し: 直す行の残高 (行 → 額) と、仕入先ごとの手直し (コード → 額・理由)
  const fixedBal = new Map<TkLine, number>();
  const fixedOf = new Map<string, { amount: number; reason: string; table: number }>();
  let fixBlocked: string | undefined;
  for (const o of overrides) {
    const key = supplierKey(o.supplier);
    const raw = nfkc(o.supplier);
    const code = /^\d+$/.test(raw) ? String(Number(raw)) : raw;
    const hits = file.suppliers.filter((s) => s.code === raw || s.code === code || (/^\d+$/.test(s.code) && String(Number(s.code)) === code) || supplierKey(s.name) === key);
    const label = `残高の手直し「${o.supplier}」`;
    if (hits.length !== 1) {
      fixBlocked = `${label}: ${hits.length ? "仕入先が 2 社以上に当たります。取引先コードで指定してください" : "表にない仕入先です"}`;
      continue;
    }
    const sup = hits[0];
    if (!o.reason?.trim()) fixBlocked = `${label}: 理由を入れてください`;
    if (!Number.isInteger(o.amount) || o.amount < 0) fixBlocked = `${label}: 金額は 0 円以上の整数で入れてください`;
    if (file.kind !== "ledger") fixBlocked = `${label}: 残高の手直しは、従来の「買掛一覧」の表から引き継ぐときだけできます`;
    if (fixedOf.has(sup.code)) fixBlocked = `${label}: 同じ仕入先の手直しが 2 つあります`;
    const lines = linesOf.get(sup.code) ?? [];
    const bal = (l: TkLine) => l.months[month]?.balance ?? 0;
    const table = lines.reduce((a, l) => a + bal(l), 0);
    let target: TkLine[];
    if (o.store || o.account) target = lines.filter((l) => (!o.store || storeIdOf(db, l.storeRaw) === storeIdOf(db, nfkc(o.store)) || l.storeRaw === o.store) && (!o.account || nfkc(l.account) === nfkc(o.account)));
    else {
      const withBal = lines.filter((l) => bal(l) !== 0);
      target = withBal.length ? withBal : lines.length === 1 ? lines : [];
    }
    if (target.length !== 1) {
      fixBlocked = `${label}: ${sup.name} の店舗・科目の行が ${target.length ? `${target.length} つ` : "見つかりません"}。直す行の店舗と科目も入れてください`;
      continue;
    }
    const others = table - bal(target[0]);
    if (o.amount - others < 0) {
      fixBlocked = `${label}: ほかの店舗・科目の行の残高 (${others.toLocaleString("ja-JP")} 円) より少なくはできません`;
      continue;
    }
    fixedBal.set(target[0], o.amount - others);
    fixedOf.set(sup.code, { amount: o.amount, reason: o.reason.trim(), table });
    problems.push(`${sup.name}: ${month} 末の残高を、表の ${table.toLocaleString("ja-JP")} 円から ${o.amount.toLocaleString("ja-JP")} 円に直して引き継ぎます (理由: ${o.reason.trim()})`);
  }

  // 支払予定表の名前 → 仕入先 (どちらかが含む。1 社に決まるときだけ)
  const planOf = new Map<string, { group: PayPlanSection; order: number }>();
  for (const p of file.plan) {
    const k = supplierKey(p.name);
    if (!k) continue;
    const exact = file.suppliers.filter((s) => supplierKey(s.name) === k);
    const loose = exact.length ? exact : file.suppliers.filter((s) => supplierKey(s.name).length >= 2 && (supplierKey(s.name).includes(k) || k.includes(supplierKey(s.name))));
    if (loose.length === 1 && !planOf.has(loose[0].code)) planOf.set(loose[0].code, { group: p.group, order: p.order });
    else if (!loose.length) problems.push(`支払予定表の「${p.name}」は、${file.kind === "ledger" ? "買掛一覧" : "取引先マスター"}のどの仕入先か分かりません (欄と並びは入れません)`);
  }

  const suppliers: TkSupplierPlan[] = file.suppliers.map((s) => {
    const lines = linesOf.get(s.code) ?? [];
    const total = new Map<string, number>();
    for (const l of lines) total.set(l.account, (total.get(l.account) ?? 0) + Object.values(l.months).reduce((a, x) => a + Math.abs(x.bill), 0));
    const ranked = [...total].sort((a, b) => b[1] - a[1]);
    const used = ranked.filter(([, v]) => v > 0);
    const main = (used[0] ?? ranked[0])?.[0] ?? "";
    const plan = planOf.get(s.code);
    const profile: SupplierPayProfile = JSON.parse(
      JSON.stringify({ code: s.code, feeBearer: s.feeBearer, fee: s.fee, nonInvoice: s.nonInvoice || undefined, bookAs: used.length && used.every(([k]) => k === ACCRUED) ? "accrued" : undefined, planGroup: plan?.group, planOrder: plan?.order }),
    ) as SupplierPayProfile;
    const values: TkSupplierPlan["values"] = { name: s.name, kind: /外注/.test(main) ? "partner" : "supplier", category: main && main !== ACCRUED ? main : "未分類", paymentTerms: termsText(s.site), closingDay: 31, ...(s.site === undefined ? {} : { payMonthOffset: s.site, payDay: 31 }), payMethod: "bulk_transfer", payProfile: profile };
    const key = supplierKey(s.name);
    const coded = db.suppliers.filter((x) => x.payProfile?.code === s.code);
    const named = db.suppliers.filter((x) => supplierKey(x.name) === key && (!x.payProfile?.code || x.payProfile.code === s.code));
    const hit = coded[0] ?? (named.length === 1 ? named[0] : undefined);
    if (!coded.length && named.length > 1) problems.push(`「${s.name}」と同じ名前の仕入先が ${named.length} 件登録されています。仕入先の画面で取引先コード ${s.code} を入れてから取り込んでください`);
    if (!hit) return { code: s.code, name: s.name, action: named.length > 1 ? "same" : "create", fills: [], values };
    const fills: string[] = [];
    if (!hit.payMethod) fills.push("いつもの支払方法");
    if (hit.payMonthOffset == null && s.site !== undefined) fills.push("支払条件");
    if ((!hit.category || hit.category === "未分類") && values.category !== "未分類") fills.push("取扱品目");
    const label: Partial<Record<keyof SupplierPayProfile, string>> = { code: "取引先コード", feeBearer: "振込手数料の負担", fee: "振込手数料", nonInvoice: "非インボイス", bookAs: "計上の区分", planGroup: "支払予定表の欄", planOrder: "支払予定表の並び" };
    for (const k of Object.keys(profile) as (keyof SupplierPayProfile)[]) if (hit.payProfile?.[k] === undefined) fills.push(label[k] ?? k);
    return { code: s.code, name: s.name, action: fills.length ? "fill" : "same", supplierId: hit.id, registeredAs: hit.name !== s.name ? hit.name : undefined, fills, values };
  });

  // 以前の買掛残高
  const openings: TkOpening[] = [];
  const checks: TkCheck[] = [];
  const existing = new Set(db.purchases.map((p) => p.id));
  const anyBill = file.lines.some((l) => l.months[month]?.bill);
  // 翌月 (引き継ぐ月の次の月) と、買掛一覧にその月の支払が入っているか (支払予定表を作った月)
  const next = prevMonthOf(month, -1);
  const planned = file.kind === "ledger" && file.lines.some((l) => l.months[next]?.pay);
  for (const [code, lines] of linesOf) {
    const s = byCode.get(code);
    const name = s?.name ?? lines[0].name;
    const site = s?.site ?? 1;
    if (s && s.site === undefined && lines.some((l) => l.months[month]?.balance)) problems.push(file.kind === "ledger" ? `${name}: 支払予定表の振込手数料一覧にないため、支払サイトを 1 か月にしています` : `${name}: 支払サイトが空のため、1 か月として計算しています`);
    const workbook = lines.reduce((a, l) => a + (l.months[month]?.balance ?? 0), 0);
    let opening = 0;
    // 請求の月ごとの額 (行 → 月 → 額)。買掛一覧 = 「残」を新しい月の仕入から順に割り当てる / 買掛支払管理 = 支払サイトの月の仕入
    const owed = new Map<TkLine, Map<string, number>>();
    let oldest = Math.max(1, site) - 1;
    if (file.kind === "ledger") {
      for (const l of lines) {
        const bal = fixedBal.get(l) ?? l.months[month]?.balance ?? 0;
        if (bal < 0) problems.push(`${name} (${l.storeRaw}・${l.account}): ${month} の残がマイナス (${bal.toLocaleString("ja-JP")} 円) のため、請求書にしていません。支払予定表の「相殺」で入れてください`);
        if (bal <= 0) continue;
        const per = new Map<string, number>();
        let rest = bal;
        for (let back = 0; back < 12 && rest > 0; back++) {
          const m = prevMonthOf(month, back);
          const bill = l.months[m]?.bill ?? 0;
          if (!file.months.includes(m)) break;
          if (bill <= 0) continue;
          const take = Math.min(bill, rest);
          per.set(m, take);
          rest -= take;
          oldest = Math.max(oldest, back);
        }
        if (rest > 0) {
          // 仕入の記録より残が多い (表の始まりより前の残など): 一番古い月に足して知らせる
          const m = [...per.keys()].sort()[0] ?? month;
          per.set(m, (per.get(m) ?? 0) + rest);
          problems.push(`${name} (${l.storeRaw}・${l.account}): ${month} の残 ${bal.toLocaleString("ja-JP")} 円が、表にある仕入より ${rest.toLocaleString("ja-JP")} 円多いため、${Number(m.slice(5))}月分に入れています。請求書で確かめてください`);
        }
        owed.set(l, per);
      }
    }
    const owedOf = (l: TkLine, m: string): number => (file.kind === "ledger" ? (owed.get(l)?.get(m) ?? 0) : (l.months[m]?.bill ?? 0));
    // 買掛一覧の翌月の「支払」(支払予定表を作ったときに入れる額) があれば、古い請求の月から順にその額までを翌月末の支払にする
    const nextPayDue = new Map<string, string>();
    if (file.kind === "ledger" && planned) {
      let pay = lines.reduce((a, l) => a + (l.months[next]?.pay ?? 0), 0);
      const months = [...new Set(lines.flatMap((l) => [...(owed.get(l)?.keys() ?? [])]))].sort();
      for (const m of months) {
        const amt = lines.reduce((a, l) => a + owedOf(l, m), 0);
        if (pay <= 0) nextPayDue.set(m, monthEnd(prevMonthOf(next, -1)));
        else {
          nextPayDue.set(m, monthEnd(next));
          if (pay < amt) problems.push(`${name} ${Number(m.slice(5))}月分: 買掛一覧の${Number(next.slice(5))}月の支払 (${pay.toLocaleString("ja-JP")} 円) は請求の一部です。残りも${Number(next.slice(5))}月末の支払にしています`);
        }
        pay -= amt;
      }
      if (pay > 0) problems.push(`${name}: 買掛一覧の${Number(next.slice(5))}月の支払が、${month} の残より ${pay.toLocaleString("ja-JP")} 円多くなっています`);
    }
    for (let back = oldest; back >= 0; back--) {
      const m = prevMonthOf(month, back);
      const groups = new Map<BookAs, Map<string, PurchaseAccountSplit>>();
      for (const l of lines) {
        const bill = owedOf(l, m);
        if (!bill) continue;
        let storeId = storeIdOf(db, l.storeRaw);
        if (!storeId) {
          storeId = db.stores.find((x) => x.kind === "hq")?.id ?? db.stores[0]?.id;
          problems.push(`月別買掛入力 ${l.row} 行目 (${name}): 店舗「${l.storeRaw || "空欄"}」が分からないため、本部にしています`);
        }
        const book: BookAs = l.account === ACCRUED ? "accrued" : "payable";
        const g = groups.get(book) ?? new Map<string, PurchaseAccountSplit>();
        const k = `${storeId}|${l.account}`;
        const x = g.get(k);
        if (x) x.amount += bill;
        else g.set(k, { storeId: storeId!, account: l.account || "仕入高", amount: bill });
        groups.set(book, g);
      }
      for (const [book, g] of groups) {
        const splits = [...g.values()].filter((x) => x.amount);
        const amount = splits.reduce((a, x) => a + x.amount, 0);
        if (!amount) continue;
        if (amount < 0) {
          problems.push(`${name} ${m} の仕入がマイナス (${amount.toLocaleString("ja-JP")} 円) のため、請求書にしていません。支払予定表の「相殺」で入れてください`);
          continue;
        }
        const invoiceDate = monthEnd(m);
        const id = `${OPENING_PURCHASE_PREFIX}${code}_${m.replace("-", "")}${book === "accrued" ? "a" : ""}`;
        // 支払日: 支払サイトどおり。買掛一覧から引き継ぐ遅れた請求 (支払日を過ぎた分) は、引き継ぐ月の翌月末に払う予定にする
        let dueDate = nextPayDue.get(m) ?? dueDateFor(invoiceDate, supplierTerms({ closingDay: 31, payMonthOffset: site, payDay: 31, paymentTerms: "" }));
        if (file.kind === "ledger" && dueDate <= monthEnd(month)) dueDate = monthEnd(next);
        const fx = fixedOf.get(code);
        openings.push({ id, code, name, billed: m, invoiceDate, dueDate, book, splits, amount, exists: existing.has(id), ...(fx ? { fixed: { table: fx.table, reason: fx.reason } } : {}) });
        opening += amount;
      }
    }
    const fx = fixedOf.get(code);
    if (workbook || opening || fx) checks.push({ code, name, workbook, opening, diff: opening - (fx ? fx.amount : workbook), ...(fx ? { fixed: { amount: fx.amount, reason: fx.reason } } : {}) });
  }
  const sum = (k: "workbook" | "opening" | "diff") => checks.reduce((a, c) => a + c[k], 0);
  const supplierMissing = openings.some((o) => !byCode.has(o.code));
  let blocked: string | undefined;
  if (fixBlocked) blocked = fixBlocked;
  else if (!anyBill) blocked = `${month} の仕入がまだ入っていません。仕入を入れたファイルを読み込むか、月を選び直してください`;
  else if (monthEnd(month) >= today) blocked = `${month} はまだ終わっていません。終わった月を選んでください`;
  else if (supplierMissing) blocked = file.kind === "ledger" ? "仕入先の分からないコードの残高があります" : "取引先マスターにないコードの残高があります";
  if (file.kind === "ledger") {
    const late = openings.filter((o) => dueDateFor(o.invoiceDate, supplierTerms({ closingDay: 31, payMonthOffset: byCode.get(o.code)?.site ?? 1, payDay: 31, paymentTerms: "" })) <= monthEnd(month));
    if (late.length) problems.push(`支払サイトより遅れて残っている請求 ${late.length} 件 (${late.reduce((a, o) => a + o.amount, 0).toLocaleString("ja-JP")} 円): ${[...new Set(late.map((o) => `${o.name} ${Number(o.billed.slice(5))}月分`))].slice(0, 8).join("・")}${late.length > 8 ? " ほか" : ""}。請求書・振込の明細と合っているか確かめてください`);
    if (!planned) problems.push(`買掛一覧に${Number(next.slice(5))}月の支払がまだ入っていないため、支払予定日は支払サイトから決めています`);
  }
  const overdue = openings.filter((o) => o.dueDate < today);
  if (!blocked && overdue.length) problems.push(`支払日を過ぎた請求 ${overdue.length} 件 (${overdue.reduce((a, o) => a + o.amount, 0).toLocaleString("ja-JP")} 円) も未払いとして入ります。すでに支払った分がないか確かめてください`);
  // 同じ仕入先・同じ月の請求書が、引き継ぎとは別に登録されている
  for (const o of openings) {
    const sid = suppliers.find((x) => x.code === o.code)?.supplierId;
    const dup = sid ? db.purchases.filter((p) => p.supplierId === sid && !isOpeningPurchase(p) && p.status !== "rejected" && p.invoiceDate.startsWith(o.billed)) : [];
    if (dup.length) problems.push(`${o.name} ${o.billed}: 同じ月の仕入請求書が ${dup.length} 件 (${dup.reduce((a, p) => a + p.amount, 0).toLocaleString("ja-JP")} 円) 登録されています。二重にならないか確かめてください`);
  }
  // 仕入先の請求書の繰越から登録した「前月までの繰越」(src/lib/payables/carryover.ts) がある仕入先: 以前の買掛残高と重なるおそれ
  for (const sid of new Set(openings.map((o) => suppliers.find((x) => x.code === o.code)?.supplierId).filter((x): x is string => Boolean(x)))) {
    const cf = db.purchases.filter((p) => p.supplierId === sid && p.id.startsWith(`${OPENING_PURCHASE_PREFIX}cf_`) && p.status !== "rejected");
    if (cf.length) problems.push(`${db.suppliers.find((x) => x.id === sid)?.name ?? sid}: 請求書の繰越から登録した「前月までの繰越」が ${cf.length} 件 (${cf.reduce((a, p) => a + p.amount, 0).toLocaleString("ja-JP")} 円) あります。以前の買掛残高と二重にならないか確かめてください`);
  }
  return { month, source: file.kind, suppliers, openings, checks, totals: { workbook: sum("workbook"), opening: sum("opening"), diff: sum("diff") }, blocked, problems: [...new Set(problems)] };
}

/* ---------------- 書き込み (mutate の中で呼ぶ) ---------------- */

export interface TakeoverWrite {
  created: Supplier[];
  filled: { supplier: Supplier; fills: string[] }[];
}

/** 仕入先を登録し、登録済みの仕入先の空の項目を入れる */
export function applySuppliers(db: Pick<Database, "suppliers">, plan: TakeoverPlan, newId: () => string, now: string): TakeoverWrite {
  const out: TakeoverWrite = { created: [], filled: [] };
  for (const p of plan.suppliers) {
    if (p.action === "create") {
      const s: Supplier = { id: newId(), ...p.values, active: true, createdAt: now, updatedAt: now } as Supplier;
      db.suppliers.push(s);
      out.created.push(s);
    } else if (p.action === "fill" && p.supplierId) {
      const s = db.suppliers.find((x) => x.id === p.supplierId);
      if (!s) continue;
      if (!s.payMethod) s.payMethod = p.values.payMethod;
      if (s.payMonthOffset == null && p.values.payMonthOffset !== undefined) {
        s.payMonthOffset = p.values.payMonthOffset;
        s.payDay = p.values.payDay;
        s.closingDay = p.values.closingDay;
        if (!s.paymentTerms) s.paymentTerms = p.values.paymentTerms;
      }
      if ((!s.category || s.category === "未分類") && p.values.category !== "未分類") s.category = p.values.category;
      s.payProfile = { ...p.values.payProfile, ...JSON.parse(JSON.stringify(s.payProfile ?? {})) };
      s.updatedAt = now;
      out.filled.push({ supplier: s, fills: p.fills });
    }
  }
  return out;
}

/** 以前の買掛残高を仕入請求書 (支払承認済み = 支払待ち) にする (登録済みの分は作らない)。仕入先が先に登録されていること */
export function applyOpenings(db: Pick<Database, "suppliers" | "purchases">, plan: TakeoverPlan, userId: string, now: string, numberOf: (invoiceDate: string) => string): PurchaseInvoice[] {
  const out: PurchaseInvoice[] = [];
  if (plan.blocked) return out;
  for (const o of plan.openings) {
    if (db.purchases.some((p) => p.id === o.id)) continue;
    const s = db.suppliers.find((x) => x.payProfile?.code === o.code) ?? db.suppliers.find((x) => x.id === plan.suppliers.find((y) => y.code === o.code)?.supplierId);
    if (!s) continue;
    const main = [...o.splits].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    const p: PurchaseInvoice = {
      id: o.id,
      number: numberOf(o.invoiceDate),
      supplierId: s.id,
      storeId: main.storeId,
      invoiceDate: o.invoiceDate,
      dueDate: o.dueDate,
      scheduledPayDate: o.dueDate,
      amount: o.amount,
      taxAmount: 0,
      account: main.account,
      description: `以前の買掛残高の引き継ぎ (${Number(o.billed.slice(5))}月分・${plan.source === "ledger" ? "買掛一覧" : "買掛支払管理"}の表から${o.fixed ? `・残高を手直し: ${o.fixed.reason}` : ""})`.slice(0, 300),
      bookAs: o.book,
      splits: o.splits,
      // 確定した以前の買掛残高のため、支払承認済み (支払待ち) で登録する (承認の記録は呼び出し側で残す)
      status: "approved",
      approvedBy: userId,
      source: "manual",
      registeredBy: userId,
      createdAt: now,
      updatedAt: now,
    };
    db.purchases.push(p);
    out.push(p);
  }
  return out;
}
