import type { Database, Expense, StoreId } from "@/lib/db/types";
import { cell, findColumns, nameKey, nameScore, parseDate, parseYen, rowFingerprint, dayDiff, type StatementTable } from "@/lib/statements/read";
import { suggestAccounts } from "@/lib/expense-account";

/**
 * 会社のカードの利用明細の取込と、1 行ごとの店舗・科目の振り分け (経理の第 3 段階。お客様のご要望 2026-12-02「■7 カード購入の商品毎の仕訳」)
 * ------------------------------------------------------------
 * - 明細 (CSV・.xlsx。カード会社ごとに列が違うので見出しの言葉で見分ける) の 1 行 = CardLine。利用した月ごとに settings の行
 *   (id = ccard_lines:<YYYY-MM>、value.list)。同じ行は 2 回取り込まない (日付・利用先・金額・カード + 同じファイルの中の何回目)
 * - 振り分け: 行ごとに店舗と勘定科目 (分けるときは 4 つまで) を決めて「経費として登録」= 経費 (支払方法 = 法人カード・精算済み) を作る。
 *   会計データは今までどおり 借方 科目 / 貸方 未払金 (src/lib/accounting.ts)。引き落としは通帳の仕訳 (税理士事務所)
 * - 学習: 同じ利用先で前に振り分けた店舗・科目 → 法人カードの経費の同じ支払先 → カードの店舗 (設定) と科目の言葉のルール (expense-account.ts)
 * - 領収書との突き合わせ: 同じ金額・3 日以内の法人カードの経費 (レシートの撮影から登録したものなど) があれば「登録済みの経費と同じ」として結ぶ
 *   (二重に登録しない)。経費に取込書類 (レシートの写真) があれば「領収書あり」、なければ行に領収書の写真を足せる (証憑)
 * import は型と statements/read・expense-account だけ (画面・サーバー・テストで共通)
 */

export const CARD_LINES_PREFIX = "ccard_lines:";
export const CARD_SETTINGS_ID = "ccard_settings";
export const cardLinesRowId = (month: string) => `${CARD_LINES_PREFIX}${month}`;

export interface CardPart {
  storeId: StoreId;
  account: string;
  amount: number;
  taxAmount: number;
  /** 軽減税率 (8%) */
  reduced?: boolean;
  /** 非インボイス (適格請求書でない) */
  nonInvoice?: boolean;
  /** 品名 (Amazon の購入データから。経費の内容に書く) */
  label?: string;
}

/**
 * 1 行の中の品目 (Amazon の購入データと照合した行。src/lib/company-card/amazon.ts)。
 * 税理士事務所への「会社のカードの購入明細」に 品名・科目・店番・税率・非インボイス を出す。合計 = 行の金額
 */
export interface CardItem {
  name: string;
  asin?: string;
  orderId?: string;
  amount: number;
  account: string;
  storeId: StoreId;
  reduced?: boolean;
  nonInvoice?: boolean;
}

export type CardLineStatus = "open" | "registered" | "linked" | "ignored";

export const CARD_LINE_STATUS: Record<CardLineStatus, { label: string; tone: "warn" | "good" | "info" | "neutral" }> = {
  open: { label: "振り分け待ち", tone: "warn" },
  registered: { label: "経費として登録済み", tone: "good" },
  linked: { label: "登録済みの経費と同じ", tone: "info" },
  ignored: { label: "対象外", tone: "neutral" },
};

export interface CardLine {
  id: string;
  date: string;
  merchant: string;
  /** 利用金額 (返品・取消はマイナス) */
  amount: number;
  payKind?: string;
  holder?: string;
  card?: string;
  note?: string;
  /** 取り込んだファイル (証憑の ID・名前) */
  evidenceId?: string;
  fileName?: string;
  importedAt: string;
  importedBy: string;
  status: CardLineStatus;
  /** 登録した (結んだ) 経費 */
  expenseIds?: string[];
  parts?: CardPart[];
  ignoreNote?: string;
  /** 品目 (Amazon の購入データと照合して登録した行) */
  items?: CardItem[];
  /** 照合した Amazon の注文と、この行が払った額 */
  amazonOrderIds?: string[];
  amazonCovers?: { orderId: string; amount: number }[];
  /** 行に足した領収書の写真 (証憑の ID) */
  receiptEvidenceIds?: string[];
  handledBy?: string;
  handledAt?: string;
}

export interface CardConfig {
  /** カードの呼び名・番号の下 4 桁・使う人・ふだんの店舗 (番号のすべては入れない) */
  cards: { label: string; last4?: string; holder?: string; storeId?: StoreId }[];
}

export function cardConfig(db: Pick<Database, "settings">): CardConfig {
  const v = db.settings.find((s) => s.id === CARD_SETTINGS_ID)?.value as Partial<CardConfig> | undefined;
  return { cards: Array.isArray(v?.cards) ? v!.cards.filter((c) => c && typeof c.label === "string") : [] };
}

export function cardLines(db: Pick<Database, "settings">, month?: string): CardLine[] {
  const out: CardLine[] = [];
  for (const s of db.settings) {
    if (!s.id.startsWith(CARD_LINES_PREFIX)) continue;
    if (month && s.id !== cardLinesRowId(month)) continue;
    const list = (s.value as { list?: unknown })?.list;
    if (Array.isArray(list)) for (const l of list as CardLine[]) if (l && typeof l.id === "string" && typeof l.amount === "number") out.push(l);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.merchant.localeCompare(b.merchant, "ja"));
}

export function findCardLine(db: Pick<Database, "settings">, id: string): CardLine | undefined {
  return cardLines(db).find((l) => l.id === id);
}

/** 行を記録する月の行 (なければ作る。mutate の中で呼ぶ) */
export function cardLinesRow(db: Pick<Database, "settings">, month: string, userId: string, now: string): CardLine[] {
  const id = cardLinesRowId(month);
  let row = db.settings.find((s) => s.id === id);
  if (!row) {
    row = { id, value: { list: [] }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  row.updatedBy = userId;
  row.updatedAt = now;
  const v = row.value as { list?: CardLine[] };
  if (!Array.isArray(v.list)) v.list = [];
  return v.list;
}

/** 行を変えたことを残す (settings の行の更新日時) */
export function touchCardLine(db: Pick<Database, "settings">, l: CardLine, userId: string, now: string): void {
  const row = db.settings.find((s) => s.id === cardLinesRowId(l.date.slice(0, 7)));
  if (row) {
    row.updatedBy = userId;
    row.updatedAt = now;
  }
}

const SPEC = {
  date: ["利用日", "ご利用日", "利用年月日", "ご利用年月日", "取引日", "売上日", "日付", /利用日|利用年月日|取引日/],
  merchant: ["利用店名", "ご利用店名", "ご利用先", "利用先", "利用店名商品名", "ご利用店名商品名", "加盟店名", "利用内容", "ご利用内容", "摘要", "内容", /利用店|利用先|加盟店|ご利用内容/],
  amount: ["利用金額", "ご利用金額", "利用金額円", "ご利用金額円", "金額", "請求金額", "ご請求金額", "今回請求額", "支払金額", /利用金額|請求金額|請求額|支払金額|金額/],
  payKind: ["支払区分", "支払方法", "お支払方法", "支払回数", "お支払区分", /支払区分|支払方法|支払回数/],
  holder: ["利用者", "ご利用者", "カード名義", "利用者区分", "会員名", "使用者", /利用者|名義|使用者/],
  card: ["カード番号", "カード末尾", "カード番号下4桁", "カード", /カード番号|カード末尾/],
  note: ["備考", "メモ", "摘要2", "現地通貨額"],
};

export interface ParsedCardLine {
  id: string;
  date: string;
  merchant: string;
  amount: number;
  payKind?: string;
  holder?: string;
  card?: string;
  note?: string;
}

export interface CardParseResult {
  lines: ParsedCardLine[];
  /** 見つけた列 (画面に出す) */
  headers?: string[];
  errors: string[];
}

/**
 * 利用明細の表から行を読む。合計・小計・繰越の行と、日付・金額の読めない行は除く (除いた行は errors に数だけ)。
 * 年のない日付 (「11/19」) は refDate (明細の請求月など) の年で補う
 */
export function parseCardStatement(tables: StatementTable[], opts: { refDate?: string } = {}): CardParseResult {
  for (const t of tables) {
    const found = findColumns<keyof typeof SPEC>(t.rows, SPEC, { required: ["date", "merchant", "amount"] });
    if (!found) continue;
    const lines: ParsedCardLine[] = [];
    const seen = new Map<string, number>();
    let skipped = 0;
    for (const row of t.rows.slice(found.headerRow + 1)) {
      if (!row.some((c) => (c ?? "").trim())) continue;
      const merchant = cell(row, found, "merchant").replace(/\s+/g, " ").trim();
      const date = parseDate(cell(row, found, "date"), { refDate: opts.refDate });
      const amount = parseYen(cell(row, found, "amount"));
      if (!date || amount === undefined || !merchant || /^(合計|小計|総合計|ご請求合計|今回ご請求額|前回繰越|繰越)/.test(merchant.normalize("NFKC"))) {
        if (row.filter((c) => (c ?? "").trim()).length >= 2) skipped++;
        continue;
      }
      if (amount === 0) continue;
      const card = cell(row, found, "card").replace(/\s+/g, "");
      const base = rowFingerprint([date, nameKey(merchant), amount, card.slice(-4)]);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      lines.push({
        id: `cc_${n === 1 ? base : rowFingerprint([base, n])}`,
        date,
        merchant: merchant.slice(0, 120),
        amount,
        ...(cell(row, found, "payKind") ? { payKind: cell(row, found, "payKind").slice(0, 40) } : {}),
        ...(cell(row, found, "holder") ? { holder: cell(row, found, "holder").slice(0, 60) } : {}),
        ...(card ? { card: maskCard(card) } : {}),
        ...(cell(row, found, "note") ? { note: cell(row, found, "note").slice(0, 200) } : {}),
      });
    }
    return { lines, headers: found.headers, errors: skipped ? [`日付・金額・利用先の読めない行が ${skipped} 行ありました (取り込んでいません)。`] : [] };
  }
  return { lines: [], errors: ["利用日・利用先 (利用店名)・利用金額の見出しが見つかりませんでした。カード会社の Web サイトから「利用明細」を CSV か Excel で書き出したファイルを選んでください。"] };
}

/** カードの番号は下 4 桁だけを残す */
export function maskCard(s: string): string {
  const d = s.normalize("NFKC").replace(/[^0-9*＊xX]/g, "");
  const tail = d.replace(/[^0-9]/g, "").slice(-4);
  return tail ? `****${tail}` : s.slice(0, 20);
}

/** 消費税の目安 (内税。軽減税率は 8%。返品・取消のマイナスの行はマイナス) */
export const taxOf = (amount: number, reduced = false) => Math.sign(amount) * Math.floor((Math.abs(amount) * (reduced ? 8 : 10)) / (reduced ? 108 : 110)) || 0;

export interface CardSuggestion {
  storeId?: StoreId;
  account?: string;
  reason?: string;
}

/**
 * 振り分けの候補 (学習): ① 同じ利用先で前に振り分けた行 (いちばん新しいもの) ② 法人カードの経費の同じ支払先 ③ カードの設定の店舗 + 言葉のルールの科目
 */
export function suggestCardLine(db: Pick<Database, "settings" | "expenses">, line: Pick<CardLine, "merchant" | "card" | "holder" | "id" | "amount">, all?: CardLine[]): CardSuggestion {
  const key = nameKey(line.merchant);
  const lines = all ?? cardLines(db);
  const prev = lines.filter((l) => l.id !== line.id && l.status === "registered" && l.parts?.length && nameKey(l.merchant) === key).sort((a, b) => (b.handledAt ?? "").localeCompare(a.handledAt ?? ""))[0];
  if (prev?.parts?.[0]) return { storeId: prev.parts[0].storeId, account: prev.parts[0].account, reason: `前回の「${prev.merchant}」(${prev.date}) と同じ` };
  const exp = db.expenses.filter((e) => e.paymentMethod === "card" && e.status !== "rejected" && e.status !== "denied" && nameScore(e.vendor, line.merchant) >= 0.85).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (exp) return { storeId: exp.storeId, account: exp.account, reason: `前の経費 ${exp.number} (${exp.vendor}) と同じ` };
  const cfg = cardConfig(db);
  const card = cfg.cards.find((c) => (c.last4 && line.card?.endsWith(c.last4)) || (c.holder && line.holder && nameScore(c.holder, line.holder) >= 0.85));
  const rule = suggestAccounts({ vendor: line.merchant, amount: Math.abs(line.amount) })[0];
  return { storeId: card?.storeId, account: rule?.account, reason: [card?.storeId ? `カード「${card.label}」のふだんの店舗` : "", rule ? `科目は言葉から: ${rule.reason}` : ""].filter(Boolean).join("・") || undefined };
}

/** 同じ買い物の法人カードの経費 (レシートから登録したものなど): 同じ金額・利用日の前後 3 日・まだほかの行と結んでいない */
export function matchingExpenses(db: Pick<Database, "expenses">, line: Pick<CardLine, "date" | "amount" | "merchant">, taken: Set<string>): Expense[] {
  return db.expenses
    .filter((e) => e.paymentMethod === "card" && e.status !== "rejected" && e.status !== "denied" && e.amount === line.amount && Math.abs(dayDiff(line.date, e.date)) <= 3 && !taken.has(e.id))
    .sort((a, b) => nameScore(b.vendor, line.merchant) - nameScore(a.vendor, line.merchant) || Math.abs(dayDiff(line.date, a.date)) - Math.abs(dayDiff(line.date, b.date)));
}

/** 結んだ・登録した経費の ID (二重に結ばない) */
export const takenExpenseIds = (lines: CardLine[]) => new Set(lines.flatMap((l) => l.expenseIds ?? []));

/** 分けて登録する内容の確かめ (合計 = 利用金額・店舗と科目あり)。問題があれば理由の文 */
export function partsProblem(line: Pick<CardLine, "amount">, parts: CardPart[], stores: Set<string>, accounts: Set<string>, max = 4): string | undefined {
  if (!parts.length) return "店舗と科目を選んでください。";
  if (parts.length > max) return `分けられるのは ${max} つまでです。`;
  for (const p of parts) {
    if (!stores.has(p.storeId)) return "店舗を選んでください。";
    if (!accounts.has(p.account)) return "勘定科目を選んでください。";
    if (!Number.isInteger(p.amount) || p.amount === 0) return "分けた金額を入れてください。";
  }
  const sum = parts.reduce((a, p) => a + p.amount, 0);
  if (sum !== line.amount) return `分けた金額の合計 (${sum.toLocaleString("ja-JP")} 円) が利用金額 (${line.amount.toLocaleString("ja-JP")} 円) と合いません。`;
  return undefined;
}

export interface CardMonthSummary {
  month: string;
  count: number;
  total: number;
  registered: number;
  linked: number;
  ignored: number;
  open: number;
  openCount: number;
  /** 領収書のない登録 (行に写真がなく、結んだ経費に取込書類もない) */
  noReceipt: number;
}

/** 月ごとのまとめ (明細の合計 = 登録 + 結んだ + 対象外 + 振り分け待ち) */
export function cardMonths(db: Pick<Database, "settings" | "expenses">): CardMonthSummary[] {
  const by = new Map<string, CardMonthSummary>();
  const exp = new Map(db.expenses.map((e) => [e.id, e]));
  for (const l of cardLines(db)) {
    const m = l.date.slice(0, 7);
    const s = by.get(m) ?? { month: m, count: 0, total: 0, registered: 0, linked: 0, ignored: 0, open: 0, openCount: 0, noReceipt: 0 };
    s.count += 1;
    s.total += l.amount;
    if (l.status === "registered") s.registered += l.amount;
    else if (l.status === "linked") s.linked += l.amount;
    else if (l.status === "ignored") s.ignored += l.amount;
    else {
      s.open += l.amount;
      s.openCount += 1;
    }
    if ((l.status === "registered" || l.status === "linked") && !hasReceipt(l, exp)) s.noReceipt += 1;
    by.set(m, s);
  }
  return [...by.values()].sort((a, b) => b.month.localeCompare(a.month));
}

/** 領収書があるか (行に写真を足した・結んだ経費がレシートの撮影から登録された) */
export function hasReceipt(l: Pick<CardLine, "receiptEvidenceIds" | "expenseIds">, expenses: Map<string, Pick<Expense, "documentId">>): boolean {
  return Boolean(l.receiptEvidenceIds?.length) || (l.expenseIds ?? []).some((id) => Boolean(expenses.get(id)?.documentId));
}
