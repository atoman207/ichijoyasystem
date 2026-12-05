import type { Database, StoreId } from "@/lib/db/types";

/**
 * 銀行の入出金明細 (経理の第 2 段階。肥後銀行・商工中金のインターネットバンキングの明細を取り込み、入金・出金を記録と照らし合わせる)
 * ------------------------------------------------------------
 * 表は増やさず、settings の行に持つ:
 * - bank_accounts: 口座の一覧 (銀行・支店・種別・口座番号の下 4 桁か呼び名。口座番号の全部は持たない)
 * - bank_lines:<口座 ID>:<YYYY-MM>: その口座・その月の明細 (1 行 = BankLine。照合の結果 match も同じ行に持つ)
 * - bank_imports: 取り込みの記録 (ファイル名・期間・件数・証憑の ID。新しい 300 件)
 * - bank_payers: 照合で覚えた名前 (振込依頼人名・支払先の名前 → お客様・仕入先)
 * 照合で作った記録 (入金・消込・支払完了) は元の機能の記録のままで、明細の行には「どの記録と結び付けたか」と取り消しに要るものだけを残す。
 * import は型だけ (画面・サーバー・テストで共通)
 */

export const BANK_ACCOUNTS_ID = "bank_accounts";
export const BANK_LINES_PREFIX = "bank_lines:";
export const BANK_IMPORTS_ID = "bank_imports";
export const BANK_PAYERS_ID = "bank_payers";

export type BankAccountType = "ordinary" | "current" | "savings" | "other";
export const BANK_ACCOUNT_TYPE_LABEL: Record<BankAccountType, string> = { ordinary: "普通", current: "当座", savings: "貯蓄", other: "その他" };

export interface BankAccount {
  id: string;
  /** 銀行名 (例: 肥後銀行) */
  bank: string;
  branch?: string;
  type: BankAccountType;
  /** 口座番号の下 4 桁 (全部は持たない) */
  last4?: string;
  /** 呼び名 (例: メイン口座) */
  nickname?: string;
  /** 全銀協の形式のファイルの照合用 (銀行コード 4 桁・支店コード 3 桁。任意) */
  bankCode?: string;
  branchCode?: string;
  storeId?: StoreId;
  note?: string;
  active: boolean;
  createdBy: string;
  createdAt: string;
}

export const accountLabel = (a: Pick<BankAccount, "bank" | "branch" | "type" | "last4" | "nickname"> | undefined): string =>
  !a ? "(口座不明)" : [a.nickname, `${a.bank}${a.branch ? ` ${a.branch}` : ""} ${BANK_ACCOUNT_TYPE_LABEL[a.type] ?? ""}${a.last4 ? ` ****${a.last4}` : ""}`].filter(Boolean).join(" / ");

export type BankDir = "in" | "out";

/** 照合の種類 */
export type BankMatchKind =
  /** お客様の振込 → 入金を登録した */
  | "payment"
  /** カード・PayPay・商品券の換金などの入金 → まとめて消込した */
  | "settlement"
  /** 店舗の現金の預け入れ・引き出し (現金出納帳) */
  | "cash"
  /** 仕入請求書の支払 */
  | "purchase"
  /** 総合振込 */
  | "transfer_batch"
  /** 定期の支払 (口座振替など) */
  | "recurring"
  /** 経費の精算 */
  | "expense"
  /** 仕入先への前払金 (請求書の前に払った・請求額より多く払った分。src/lib/payables/prepaid.ts) */
  | "prepaid"
  /** 手で分類した (利息・口座間の振替・振込手数料・その他) */
  | "manual";

export const BANK_MATCH_LABEL: Record<BankMatchKind, string> = {
  payment: "お客様の入金",
  settlement: "決済会社・商品券の入金",
  cash: "現金の預け入れ・引き出し",
  purchase: "仕入の支払",
  transfer_batch: "総合振込",
  recurring: "定期の支払",
  expense: "経費の精算",
  prepaid: "仕入先への前払金",
  manual: "分類",
};

/** 手で分類するときの区分 */
export const MANUAL_CATEGORY_LABEL = {
  interest: "受取利息",
  internal: "口座間の振替",
  fee: "振込手数料 (支払手数料)",
  loan: "借入・返済",
  tax: "税金・社会保険",
  salary: "給与",
  other: "その他",
} as const;
export type ManualCategory = keyof typeof MANUAL_CATEGORY_LABEL;
/** 入金・出金のそれぞれで選べる区分 */
export const MANUAL_CATEGORIES: Record<BankDir, ManualCategory[]> = { in: ["interest", "internal", "loan", "other"], out: ["fee", "internal", "loan", "tax", "salary", "other"] };

export interface BankRef {
  /** payment / invoice / settlement / cash / purchase / transfer_batch / recurring / expense / cashless_txn (以前の売上の決済) /
   * purchase_rest (一部支払の残りの請求書) / prepaid (前払金) */
  type: string;
  id: string;
  label: string;
  amount?: number;
}

export interface BankMatch {
  kind: BankMatchKind;
  /** 結び付けた記録 */
  refs: BankRef[];
  /** true = この照合で記録を作った・変えた (取り消すと元に戻す) / false = もとからある記録に結び付けただけ */
  created: boolean;
  category?: ManualCategory;
  note?: string;
  /** 支払完了にした仕入請求書に残した支払の記録の文字 (取り消すときに、あとで別の方法で払い直していないか確かめる) */
  reference?: string;
  by: string;
  at: string;
}

export interface BankLine {
  id: string;
  accountId: string;
  /** 勘定日 (取引日) */
  date: string;
  /** 起算日 (全銀協の形式) */
  valueDate?: string;
  dir: BankDir;
  /** 金額 (正の数) */
  amount: number;
  /** 摘要 */
  description: string;
  /** 振込依頼人名 (摘要と別の欄にあるとき) */
  payer?: string;
  /** 取引区分 (全銀協の形式: 現金・振込・振替など) */
  kindLabel?: string;
  /** 照会番号 */
  ref?: string;
  /** 取引後の残高 (ファイルにあるとき) */
  balance?: number;
  /** 並び (同じ日の中の順。取り込んだ順) */
  seq: number;
  /** 同じ明細を 2 回取り込まない印 */
  fp: string;
  importId: string;
  match?: BankMatch;
}

export interface BankImport {
  id: string;
  accountId: string;
  fileName: string;
  format: "table" | "zengin";
  from?: string;
  to?: string;
  added: number;
  duplicates: number;
  warnings: string[];
  evidenceId?: string;
  by: string;
  at: string;
  /** 取り込みを取り消した */
  undone?: { by: string; at: string; removed: number };
}

export interface BankPayers {
  /** nameKey (振込依頼人名) → お客様 ID */
  customers: Record<string, string>;
  /** nameKey (支払先の名前) → 仕入先 ID */
  suppliers: Record<string, string>;
}

type Settings = Database["settings"] | undefined;

export function bankAccounts(settings: Settings): BankAccount[] {
  const v = (settings ?? []).find((s) => s.id === BANK_ACCOUNTS_ID)?.value as { list?: unknown } | undefined;
  return Array.isArray(v?.list) ? (v.list as BankAccount[]).filter((a) => a && typeof a.id === "string" && typeof a.bank === "string") : [];
}

export const linesRowId = (accountId: string, month: string) => `${BANK_LINES_PREFIX}${accountId}:${month}`;

const sortLines = (a: BankLine, b: BankLine) => a.date.localeCompare(b.date) || a.seq - b.seq;

/** 明細 (口座・月で絞れる。日付と取り込んだ順) */
export function bankLines(settings: Settings, opts: { accountId?: string; month?: string; from?: string; to?: string } = {}): BankLine[] {
  const head = opts.accountId ? `${BANK_LINES_PREFIX}${opts.accountId}:` : BANK_LINES_PREFIX;
  const out: BankLine[] = [];
  for (const s of settings ?? []) {
    if (!s.id.startsWith(head)) continue;
    if (opts.month && !s.id.endsWith(`:${opts.month}`)) continue;
    const list = (s.value as { lines?: unknown })?.lines;
    if (!Array.isArray(list)) continue;
    for (const l of list as BankLine[]) {
      if (!l || typeof l.id !== "string") continue;
      if (opts.from && l.date < opts.from) continue;
      if (opts.to && l.date > opts.to) continue;
      out.push(l);
    }
  }
  return out.sort((a, b) => a.accountId.localeCompare(b.accountId) || sortLines(a, b));
}

/** 明細の行を探す (行の ID だけで。口座・月の行をすべて見る) */
export function findBankLine(settings: Settings, id: string): BankLine | undefined {
  for (const s of settings ?? []) {
    if (!s.id.startsWith(BANK_LINES_PREFIX)) continue;
    const list = (s.value as { lines?: BankLine[] })?.lines;
    const l = Array.isArray(list) ? list.find((x) => x?.id === id) : undefined;
    if (l) return l;
  }
  return undefined;
}

/** 口座・月の行の明細の配列 (なければ作る。mutate の中で使う) */
export function linesRow(db: Pick<Database, "settings">, accountId: string, month: string, userId: string, now: string): BankLine[] {
  const id = linesRowId(accountId, month);
  let row = db.settings.find((s) => s.id === id);
  if (!row) {
    row = { id, value: { lines: [] }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const v = row.value as { lines?: BankLine[] };
  if (!Array.isArray(v.lines)) v.lines = [];
  row.updatedBy = userId;
  row.updatedAt = now;
  return v.lines;
}

/** 行を書き換えたあと、その行の settings の更新日時を進める */
export function touchLine(db: Pick<Database, "settings">, l: Pick<BankLine, "accountId" | "date">, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === linesRowId(l.accountId, l.date.slice(0, 7)));
  if (row) {
    row.updatedBy = userId;
    row.updatedAt = now;
  }
}

export function bankImports(settings: Settings): BankImport[] {
  const v = (settings ?? []).find((s) => s.id === BANK_IMPORTS_ID)?.value as { list?: unknown } | undefined;
  return Array.isArray(v?.list) ? (v.list as BankImport[]).filter((x) => x && typeof x.id === "string") : [];
}

export function bankPayers(settings: Settings): BankPayers {
  const v = (settings ?? []).find((s) => s.id === BANK_PAYERS_ID)?.value as Partial<BankPayers> | undefined;
  return { customers: v?.customers && typeof v.customers === "object" ? v.customers : {}, suppliers: v?.suppliers && typeof v.suppliers === "object" ? v.suppliers : {} };
}

export function saveSettingRow(db: Pick<Database, "settings">, id: string, value: unknown, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: value as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

const refKey = (type: string, id: string) => `${type}:${id}`;

/** ほかの明細の行に結び付けた記録 ("<type>:<id>" → 行の ID)。1 つの記録を 2 つの行に結び付けないため */
export function linkedRefs(settings: Settings): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of bankLines(settings)) for (const r of l.match?.refs ?? []) out.set(refKey(r.type, r.id), l.id);
  return out;
}
export const isLinked = (linked: Map<string, string>, type: string, id: string, exceptLine?: string): boolean => {
  const at = linked.get(refKey(type, id));
  return Boolean(at && at !== exceptLine);
};

/** 摘要と振込依頼人名 (画面に出す名前) */
export const lineText = (l: Pick<BankLine, "description" | "payer">): string => [l.payer, l.description].filter((x, i, a) => x && a.indexOf(x) === i).join(" ");

export const signedAmount = (l: Pick<BankLine, "dir" | "amount">): number => (l.dir === "in" ? l.amount : -l.amount);

export interface BalanceBreak {
  lineId: string;
  date: string;
  expected: number;
  actual: number;
}

/** 残高のつながり (前の行の残高 ± 金額 = この行の残高) が切れているところ。lines は 1 つの口座の日付順 */
export function balanceBreaks(lines: BankLine[]): BalanceBreak[] {
  const out: BalanceBreak[] = [];
  let prev: number | undefined;
  for (const l of [...lines].sort(sortLines)) {
    if (l.balance === undefined) {
      prev = prev === undefined ? undefined : prev + signedAmount(l);
      continue;
    }
    if (prev !== undefined && prev + signedAmount(l) !== l.balance) out.push({ lineId: l.id, date: l.date, expected: prev + signedAmount(l), actual: l.balance });
    prev = l.balance;
  }
  return out;
}

export interface BankMonthSummary {
  accountId: string;
  month: string;
  count: number;
  /** 月初の残高 (最初の行の残高 − その行の金額。残高のない明細は前の月の最後の残高) */
  opening?: number;
  closing?: number;
  totalIn: number;
  totalOut: number;
  matched: number;
  unmatched: number;
  unmatchedIn: number;
  unmatchedOut: number;
  breaks: BalanceBreak[];
}

/** 口座の 1 か月のまとめ */
export function bankMonthSummary(settings: Settings, accountId: string, month: string): BankMonthSummary {
  const all = bankLines(settings, { accountId });
  const lines = all.filter((l) => l.date.startsWith(month));
  const before = all.filter((l) => l.date < `${month}-01` && l.balance !== undefined);
  const first = lines.find((l) => l.balance !== undefined);
  const last = [...lines].reverse().find((l) => l.balance !== undefined);
  let opening: number | undefined;
  if (first) {
    // 最初の残高のある行の前の行の金額も戻す
    const idx = lines.indexOf(first);
    opening = first.balance! - lines.slice(0, idx + 1).reduce((a, l) => a + signedAmount(l), 0);
  } else if (before.length) opening = before[before.length - 1].balance;
  const totalIn = lines.filter((l) => l.dir === "in").reduce((a, l) => a + l.amount, 0);
  const totalOut = lines.filter((l) => l.dir === "out").reduce((a, l) => a + l.amount, 0);
  const closing = last ? last.balance! + lines.slice(lines.indexOf(last) + 1).reduce((a, l) => a + signedAmount(l), 0) : opening !== undefined ? opening + totalIn - totalOut : undefined;
  const un = lines.filter((l) => !l.match);
  // 前の月の最後の行から続けて確かめる (月の始めの切れ目も見つける)
  const prevLast = before.length ? [before[before.length - 1]] : [];
  const breaks = balanceBreaks([...prevLast, ...lines]).filter((b) => b.date.startsWith(month));
  return {
    accountId,
    month,
    count: lines.length,
    opening,
    closing,
    totalIn,
    totalOut,
    matched: lines.length - un.length,
    unmatched: un.length,
    unmatchedIn: un.filter((l) => l.dir === "in").length,
    unmatchedOut: un.filter((l) => l.dir === "out").length,
    breaks,
  };
}

/** 取り込んだ明細のある月 (新しい順) */
export function bankMonths(settings: Settings, accountId?: string): string[] {
  const set = new Set<string>();
  for (const s of settings ?? []) {
    if (!s.id.startsWith(BANK_LINES_PREFIX)) continue;
    const [acc, month] = s.id.slice(BANK_LINES_PREFIX.length).split(":");
    if (accountId && acc !== accountId) continue;
    const n = ((s.value as { lines?: unknown[] })?.lines ?? []).length;
    if (month && n) set.add(month);
  }
  return [...set].sort().reverse();
}
