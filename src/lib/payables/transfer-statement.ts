import type { BookAs, Database, PurchaseInvoice, Supplier } from "@/lib/db/types";
import { bookAsOf } from "@/lib/payables/book";
import { PAY_ADJUST_PREFIX, payMonthSettings, type PayAdjust } from "@/lib/payables/schedule";
import { supplierKey } from "@/lib/payables/takeover";
import { liveTransferOf, nextTransferNo, transferBatches, type TransferBatch } from "@/lib/payables/transfer";
import { cleanBank, sameBank, toZenginText, type AccountType, type PayeeBank } from "@/lib/payables/zengin";
import { cell, findColumns, nameKey, nameScore, parseDate, parseYen, rowFingerprint } from "@/lib/statements/read";
import { payDateOf } from "@/lib/suppliers";

/**
 * 銀行の「総合振込送信データ一覧」(総合振込明細) の読み取りと、振込の記録 (2026-12-05。11 月の買掛金の締め)
 * ------------------------------------------------------------
 * 銀行のインターネットバンキングで送信した総合振込の明細 (文字のある PDF = pdftotext -layout の文字 / CSV・Excel は見出しの言葉) から、
 * 振込指定日・依頼人の口座・振込先ごとの 受取人名 (カナ・漢字)・金融機関・支店・預金種目・口座番号・コード 1・支払金額・振込金額・手数料 (当方 / 先方負担) を読む。
 * - 仕入先は名前で決める: カナ名 = 仕入先のフリガナ・登録済みの口座名義 / 漢字名 = 仕入先の名前 (会社の種類・記号を除いて同じ)。
 *   登録済みの口座 (銀行・支店・口座番号) が同じならその仕入先。名前の一部だけが合うときは 1 社に決まるときだけ (「名前の一部」と出す)。
 *   コード 1 は銀行の受取人の番号で、取引先コードとは限らないため、名前が合ったときの裏付けにだけ使う。決まらない行・2 社以上に当たる行は書かない
 * - 仕入先の口座・振込手数料が空なら明細の値を入れる (登録済みの値は変えず、違えば知らせる)
 * - 振込の記録: 支払金額 (= 買掛金の消込額。先方負担の手数料は振込額から差し引いてある) と同じ額になる支払待ちの請求書を古い順に選び、
 *   振込指定日 (銀行で実際に振り込まれた日) に支払完了にする。支払予定表の相殺・調整 (pay_adjust) があれば合わせる。
 *   支払完了の総合振込 (bulk_transfer:<ID>。ファイルなし・明細から記録) として残すので、銀行の入出金明細の「送金」(= 振込金額の合計) と
 *   「手数料」(当方 + 先方負担) の行がこの振込の候補になる (src/lib/bank/match.ts)
 * - 請求書の決まらない行も振込の記録には入れる (合計を銀行の明細と合わせるため)。あとで請求書を登録・仕入先を選べば、もう一度実行して支払完了にできる
 * 読み取り・計画は何も書かない (書き込みは transfer-statement-apply.ts)。import は計算の部品だけ (サーバー・テストで共通)
 */

export interface StatementRow {
  no: number;
  /** 受取人名 (カナ) */
  kana: string;
  /** 受取人名 (漢字) */
  kanji?: string;
  bankCode: string;
  bankName?: string;
  branchCode: string;
  branchName?: string;
  type: AccountType;
  number: string;
  code1?: string;
  code2?: string;
  edi?: string;
  /** 支払金額 (買掛金の消込額) */
  pay: number;
  /** 振込金額 (相手に振り込まれた額) */
  amount: number;
  feeBearer: "ours" | "theirs";
  fee: number;
  kind?: "電信" | "文書";
}

export interface TransferStatement {
  /** 振込指定日 */
  date: string;
  /** 最終更新日時 (年を決める手がかり) */
  updatedAt?: string;
  sender?: { code?: string; name?: string; bankCode?: string; branchCode?: string; typeLabel?: string; number?: string };
  rows: StatementRow[];
  totals: { count?: number; pay?: number; amount?: number; fee?: number; feeOurs?: number; feeTheirs?: number };
  problems: string[];
}

const nfkc = (s: string) => s.normalize("NFKC");
const num = (s: string) => Number(s.replace(/[,，]/g, ""));
const TYPE_OF: Record<string, AccountType> = { 普通預金: "1", 普通: "1", 当座預金: "2", 当座: "2", 貯蓄預金: "4", 貯蓄: "4" };
const typeOf = (s: string | undefined): AccountType => TYPE_OF[(s ?? "").replace(/\s/g, "")] ?? "9";

/** 月日だけの日付の年: 手がかりの日 (最終更新日時・印刷日・今日) と半年以上離れない年 */
function yearFor(month: number, ref: string): number {
  const y = Number(ref.slice(0, 4));
  const m = Number(ref.slice(5, 7));
  if (month - m > 6) return y - 1;
  if (m - month > 6) return y + 1;
  return y;
}
const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

// 名前付きの組 (?<名前>) は tsconfig の target (ES2017) の正規表現の文字では書けないので RegExp で作る (サーバーの Node は読める)
const ROW_A = new RegExp(String.raw`^\s*(?<kana>\S.*?)\s+(?<bank>\d{4})\s+(?<bankName>\S+)\s+(?:(?<c1>\d{10})\s+)?(?:(?<c2>\d{10})\s+)?(?:(?<edi>\S.*?)\s+)?(?<pay>[\d,]+)円\s+(?<amt>[\d,]+)円\s+(?<bearer>当方|先方)\s*(?:負担\s*)?(?<fee>[\d,]+)円\s*$`);
const ROW_C = new RegExp(String.raw`^\s*(?:(?<kanji>\S.*?)\s+)?(?<branch>\d{3})\s+(?<branchName>\S+)\s+(?<type>普通預金|当座預金|貯蓄預金|納税準備預金|普通|当座|貯蓄|その他)\s+(?<num>\d{1,7})(?:\s+(?<kind>電信振込|文書振込))?\s*$`);
const ROW_NO = /^\s*(\d{1,5})\s*(?:負担)?\s*$/;

/**
 * 「総合振込送信データ一覧」の文字 (pdftotext -layout) を読む。読めなければ undefined。
 * 1 件 = 3 行 (受取人カナ名・金融機関・コード・金額・手数料 / No.・「負担」/ 受取人漢字名・支店・預金種目・口座番号・振込区分)
 */
export function parseTransferStatementText(text: string, opts: { refDate?: string } = {}): TransferStatement | undefined {
  const lines = nfkc(text).split(/\r?\n|\f/);
  const all = lines.join("\n");
  const problems: string[] = [];
  const upd = all.match(/最終更新日時\s*:?\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  const printed = lines.map((l) => (/最終更新/.test(l) ? null : l.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+\d{1,2}:\d{2}:\d{2}/))).find(Boolean);
  const ref = upd ? ymd(Number(upd[1]), Number(upd[2]), Number(upd[3])) : printed ? ymd(Number(printed[1]), Number(printed[2]), Number(printed[3])) : (opts.refDate ?? new Date().toISOString().slice(0, 10));
  const dm = all.match(/振込指定日\s*(?:(\d{4})\s*[年/])?\s*(\d{1,2})\s*[月/]\s*(\d{1,2})\s*日?/);
  if (!dm) return undefined;
  const month = Number(dm[2]);
  const date = ymd(dm[1] ? Number(dm[1]) : yearFor(month, ref), month, Number(dm[3]));

  const rows: StatementRow[] = [];
  let cur: Partial<StatementRow> | undefined;
  let headerDone = false;
  const sender: TransferStatement["sender"] = {};
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    const a = line.match(ROW_A);
    if (a?.groups) {
      headerDone = true;
      if (cur) problems.push(`受取人「${cur.kana}」の支店・口座番号の行が読めませんでした`);
      const g = a.groups;
      cur = { kana: g.kana.trim(), bankCode: g.bank, bankName: g.bankName, ...(g.c1 ? { code1: g.c1 } : {}), ...(g.c2 ? { code2: g.c2 } : {}), ...(g.edi ? { edi: g.edi.trim() } : {}), pay: num(g.pay), amount: num(g.amt), feeBearer: g.bearer === "先方" ? "theirs" : "ours", fee: num(g.fee) };
      continue;
    }
    if (cur) {
      const n = line.match(ROW_NO);
      if (n) {
        cur.no = Number(n[1]);
        continue;
      }
      const c = line.match(ROW_C);
      if (c?.groups) {
        const g = c.groups;
        const row: StatementRow = { no: cur.no ?? rows.length + 1, kana: cur.kana!, ...(g.kanji?.trim() ? { kanji: g.kanji.trim() } : {}), bankCode: cur.bankCode!, bankName: cur.bankName, branchCode: g.branch, branchName: g.branchName, type: typeOf(g.type), number: g.num.padStart(7, "0"), ...(cur.code1 ? { code1: cur.code1 } : {}), ...(cur.code2 ? { code2: cur.code2 } : {}), ...(cur.edi ? { edi: cur.edi } : {}), pay: cur.pay!, amount: cur.amount!, feeBearer: cur.feeBearer!, fee: cur.fee!, ...(g.kind ? { kind: g.kind === "文書振込" ? "文書" : "電信" } : {}) };
        rows.push(row);
        cur = undefined;
        continue;
      }
    }
    if (!headerDone) {
      // 依頼人の欄 (振込元)
      const s = line.match(/^\s*(\d{10})\s+(\S.*?)\s{2,}金融機関\s+(\d{4})/);
      if (s) Object.assign(sender, { code: s[1], name: s[2].trim(), bankCode: s[3] });
      const b = line.match(/支店\s+(\d{3})\b/);
      if (b && !sender.branchCode) sender.branchCode = b[1];
      const k = line.match(/口座番号\s+(\d{1,7})\b/);
      if (k && !sender.number) sender.number = k[1].padStart(7, "0");
      const t = line.match(/預金種目\s+(普通預金|当座預金|貯蓄預金|普通|当座|貯蓄)/);
      if (t && !sender.typeLabel) sender.typeLabel = t[1];
    }
  }
  if (cur) problems.push(`受取人「${cur.kana}」の支店・口座番号の行が読めませんでした`);
  const pick = (re: RegExp) => {
    const m = all.match(re);
    return m ? num(m[1]) : undefined;
  };
  const totals: TransferStatement["totals"] = {
    count: pick(/件数\s+(\d+)\s*件/),
    pay: pick(/(?:^|\s)支払金額\s+([\d,]+)円/m),
    amount: pick(/(?:^|\s)振込金額\s+([\d,]+)円/m),
    fee: pick(/(?:^|\s)手数料\s+([\d,]+)円/m),
    feeOurs: pick(/当方負担手数料\s+([\d,]+)円/),
    feeTheirs: pick(/先方負担手数料\s+([\d,]+)円/),
  };
  if (!rows.length) return undefined;
  return { date, updatedAt: upd ? ref : undefined, sender: Object.keys(sender).length ? sender : undefined, rows, totals, problems: [...problems, ...statementChecks(rows, totals)] };
}

/** 行の計算と合計の確かめ (合わないものを文で返す) */
export function statementChecks(rows: StatementRow[], totals: TransferStatement["totals"]): string[] {
  const out: string[] = [];
  const yen = (n: number) => `${n.toLocaleString("ja-JP")} 円`;
  for (const r of rows) {
    const want = r.feeBearer === "theirs" ? r.pay - r.fee : r.pay;
    if (want !== r.amount) out.push(`No.${r.no} ${r.kana}: 支払金額 ${yen(r.pay)}・振込金額 ${yen(r.amount)}・手数料 ${yen(r.fee)} (${r.feeBearer === "theirs" ? "先方" : "当方"}負担) が合いません`);
  }
  const sum = (f: (r: StatementRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const check = (label: string, got: number, want: number | undefined) => {
    if (want !== undefined && got !== want) out.push(`${label}の合計 ${yen(got)} が、明細の合計欄 ${yen(want)} と合いません (読み取れなかった行があるかもしれません)`);
  };
  if (totals.count !== undefined && totals.count !== rows.length) out.push(`読み取った件数 ${rows.length} 件が、明細の件数 ${totals.count} 件と合いません`);
  check("支払金額", sum((r) => r.pay), totals.pay);
  check("振込金額", sum((r) => r.amount), totals.amount);
  check("手数料", sum((r) => r.fee), totals.fee);
  check("当方負担の手数料", sum((r) => (r.feeBearer === "ours" ? r.fee : 0)), totals.feeOurs);
  check("先方負担の手数料", sum((r) => (r.feeBearer === "theirs" ? r.fee : 0)), totals.feeTheirs);
  return out;
}

const STMT_SPEC = {
  no: ["No", "No.", "№", "番号", "明細番号"],
  kana: ["受取人名", "受取人カナ名", "受取人名カナ", "受取人名(カナ)", /^受取人.*カナ/, /^受取人名?$/],
  kanji: [/^受取人.*漢字/],
  bank: ["金融機関コード", "銀行コード", "銀行番号", "金融機関番号"],
  bankName: ["金融機関名", "銀行名", "金融機関"],
  branch: ["支店コード", "支店番号", "店番号", "店番"],
  branchName: ["支店名", "支店"],
  type: ["預金種目", "科目", "預金種別"],
  number: ["口座番号"],
  code1: ["コード1", "顧客コード1", "受取人コード"],
  pay: ["支払金額"],
  amount: ["振込金額", "金額"],
  bearer: ["手数料区分", "手数料負担", "負担区分", "手数料負担区分"],
  fee: ["手数料", "手数料金額", "振込手数料"],
  date: ["振込指定日", "振込日", "指定日"],
};

/** CSV・Excel の明細 (見出しの言葉で列を決める)。読めなければ undefined */
export function readTransferStatementTable(rows: string[][], opts: { refDate?: string; date?: string } = {}): TransferStatement | undefined {
  const found = findColumns<keyof typeof STMT_SPEC>(rows, STMT_SPEC, { required: ["kana", "amount", "number"] });
  if (!found) return undefined;
  const out: StatementRow[] = [];
  let date = opts.date;
  for (const r of rows.slice(found.headerRow + 1)) {
    const kana = cell(r, found, "kana");
    const amount = parseYen(cell(r, found, "amount"));
    if (!kana || amount === undefined || /^合計|^計$/.test(kana)) continue;
    const fee = parseYen(cell(r, found, "fee")) ?? 0;
    const bearer: StatementRow["feeBearer"] = /先方/.test(cell(r, found, "bearer")) ? "theirs" : "ours";
    const pay = parseYen(cell(r, found, "pay")) ?? (bearer === "theirs" ? amount + fee : amount);
    const d = parseDate(cell(r, found, "date"), { refDate: opts.refDate });
    if (d && !date) date = d;
    const digits = (k: "bank" | "branch" | "number" | "code1") => cell(r, found, k).normalize("NFKC").replace(/\D/g, "");
    out.push({ no: Number(cell(r, found, "no").replace(/\D/g, "")) || out.length + 1, kana, ...(cell(r, found, "kanji") ? { kanji: cell(r, found, "kanji") } : {}), bankCode: digits("bank").padStart(4, "0"), bankName: cell(r, found, "bankName") || undefined, branchCode: digits("branch").padStart(3, "0"), branchName: cell(r, found, "branchName") || undefined, type: typeOf(cell(r, found, "type").normalize("NFKC")), number: digits("number").padStart(7, "0"), ...(digits("code1") ? { code1: digits("code1") } : {}), pay, amount, feeBearer: bearer, fee });
  }
  if (!out.length || !date) return undefined;
  return { date, rows: out, totals: {}, problems: statementChecks(out, {}) };
}

/* ---------------- 仕入先と請求書の照合 (計画。何も書かない) ---------------- */

export type StatementMatchHow = "account" | "kana" | "kanji" | "partial" | "assigned";
export const MATCH_HOW_LABEL: Record<StatementMatchHow, string> = { account: "登録済みの口座", kana: "カナ名", kanji: "漢字名", partial: "名前の一部", assigned: "選んだ仕入先" };

export type StatementRowState = "supplier" | "ambiguous" | "confirm" | "invoice" | "matched" | "recorded";
export const ROW_STATE_LABEL: Record<StatementRowState, { label: string; tone: "good" | "warn" | "critical" | "neutral" | "info" }> = {
  supplier: { label: "仕入先が決まらない", tone: "critical" },
  ambiguous: { label: "仕入先が 2 社以上", tone: "critical" },
  confirm: { label: "仕入先を確かめる", tone: "warn" },
  invoice: { label: "請求書が決まらない", tone: "warn" },
  matched: { label: "支払完了にする", tone: "good" },
  recorded: { label: "記録済み", tone: "neutral" },
};

export interface StatementRowPlan {
  row: StatementRow;
  bank: PayeeBank;
  state: StatementRowState;
  supplierId?: string;
  supplierName?: string;
  how?: StatementMatchHow;
  /** コード 1 が仕入先の取引先コードと同じ (名前と合わせた裏付け) */
  codeAgrees?: boolean;
  /** 2 社以上に当たったときの候補 */
  candidates: { id: string; name: string }[];
  purchaseIds: string[];
  /** 選んだ請求書の合計 (買掛金の消込額) */
  invoiced: number;
  offset: number;
  add: number;
  adjustIds: string[];
  books: BookAs[];
  /** 仕入先の口座: fill = 空なので入れる / same = 同じ / conflict = 違う (変えない) / none = 仕入先なし */
  bankFill: "fill" | "same" | "conflict" | "none";
  /** 空の振込手数料・負担を入れる */
  feeFill: { fee?: number; feeBearer?: "ours" | "theirs" };
  notes: string[];
}

export interface StatementPlan {
  batchId: string;
  /** 記録の番号 (記録済みならその番号) */
  no: string;
  date: string;
  existing?: TransferBatch;
  rows: StatementRowPlan[];
  totals: { count: number; pay: number; amount: number; fee: number; feeOurs: number; feeTheirs: number; matched: number; matchedPay: number; invoices: number; supplierMissing: number; invoiceMissing: number; byName: number; codeAgrees: number };
  problems: string[];
  blocked?: string;
}

const STMT_ID_PREFIX = "stmt";
/** 明細の記録の ID (同じ明細は何度読み込んでも同じ) */
export function statementBatchId(st: Pick<TransferStatement, "date" | "rows" | "sender">): string {
  const total = st.rows.reduce((a, r) => a + r.amount, 0);
  return `${STMT_ID_PREFIX}${st.date.replace(/-/g, "")}_${rowFingerprint([st.sender?.number, st.sender?.branchCode, st.date, total, st.rows.length]).slice(0, 10)}`;
}
export const isStatementBatch = (b: Pick<TransferBatch, "id" | "statement">): boolean => Boolean(b.statement) || b.id.startsWith(STMT_ID_PREFIX);

const stripCode = (v: string | undefined) => {
  const t = (v ?? "").normalize("NFKC").trim();
  return /^\d+$/.test(t) ? String(Number(t)) : t;
};

/** 明細の口座 (仕入先に入れる形) */
export function statementBank(r: StatementRow): PayeeBank {
  const holder = toZenginText(r.kana).text || r.kana;
  return cleanBank({ bankCode: r.bankCode, bankName: r.bankName ? toZenginText(r.bankName).text || undefined : undefined, branchCode: r.branchCode, branchName: r.branchName ? toZenginText(r.branchName).text || undefined : undefined, type: r.type, number: r.number, holder })!;
}

/** 仕入先 (コードか名前) → ID。決まらなければ undefined */
export function supplierByRef(suppliers: Supplier[], ref: string): Supplier | undefined {
  const t = ref.trim();
  if (!t) return undefined;
  const byId = suppliers.find((s) => s.id === t);
  if (byId) return byId;
  const code = stripCode(t);
  const coded = suppliers.filter((s) => s.payProfile?.code && stripCode(s.payProfile.code) === code);
  if (/^\d+$/.test(code) && coded.length === 1) return coded[0];
  const named = suppliers.filter((s) => supplierKey(s.name) === supplierKey(t) || nameKey(s.name) === nameKey(t));
  return named.length === 1 ? named[0] : undefined;
}

/** 受取人名 → 仕入先 (名前で決める。コード 1 は裏付けだけ) */
export function matchStatementSupplier(suppliers: Supplier[], r: StatementRow): { supplier?: Supplier; how?: StatementMatchHow; candidates: Supplier[]; codeAgrees?: boolean } {
  const kanaK = nameKey(r.kana);
  const kanjiS = r.kanji ? supplierKey(r.kanji) : "";
  const kanjiN = r.kanji ? nameKey(r.kanji) : "";
  const strong = new Map<string, { s: Supplier; how: StatementMatchHow }>();
  const loose = new Map<string, Supplier>();
  for (const s of suppliers) {
    const b = s.payProfile?.bank;
    if (b && b.bankCode === r.bankCode && b.branchCode === r.branchCode && b.number === r.number.padStart(7, "0")) {
      strong.set(s.id, { s, how: "account" });
      continue;
    }
    if (kanaK && ((s.kana && nameKey(s.kana) === kanaK) || (b?.holder && nameKey(b.holder) === kanaK))) {
      strong.set(s.id, { s, how: "kana" });
      continue;
    }
    if (kanjiS && (supplierKey(s.name) === kanjiS || nameKey(s.name) === kanjiN)) {
      strong.set(s.id, { s, how: "kanji" });
      continue;
    }
    const sk = supplierKey(s.name);
    const kanaLoose = nameScore(r.kana, s.kana) >= 0.85 || nameScore(r.kana, b?.holder) >= 0.85;
    const kanjiLoose = kanjiS.length >= 2 && sk.length >= 2 && (sk.includes(kanjiS) || kanjiS.includes(sk));
    if (kanaLoose || kanjiLoose) loose.set(s.id, s);
  }
  const code = stripCode(r.code1);
  const agrees = (s: Supplier) => Boolean(code && code !== "0" && s.payProfile?.code && stripCode(s.payProfile.code) === code);
  if (strong.size === 1) {
    const [{ s, how }] = [...strong.values()];
    return { supplier: s, how, candidates: [], codeAgrees: agrees(s) };
  }
  if (strong.size > 1) {
    // 2 社以上に当たっても、口座かコード 1 が合うのが 1 社だけならその仕入先
    const byAccount = [...strong.values()].filter((x) => x.how === "account");
    if (byAccount.length === 1) return { supplier: byAccount[0].s, how: "account", candidates: [], codeAgrees: agrees(byAccount[0].s) };
    const coded = [...strong.values()].filter((x) => agrees(x.s));
    if (coded.length === 1) return { supplier: coded[0].s, how: coded[0].how, candidates: [], codeAgrees: true };
    return { candidates: [...strong.values()].map((x) => x.s) };
  }
  // 名前の一部だけが合う仕入先は候補として返す (planStatement は人が選ぶまで仕入先にしない。コード 1 では選ばない)
  if (loose.size === 1) {
    const [s] = [...loose.values()];
    return { supplier: s, how: "partial", candidates: [], codeAgrees: agrees(s) };
  }
  return { candidates: [...loose.values()] };
}

/** 合計が target になる請求書 (古い順の先頭から → 1 枚 → 組み合わせ (20 枚まで)) */
export function pickInvoices(list: Pick<PurchaseInvoice, "id" | "amount">[], target: number): string[] | undefined {
  if (target <= 0) return undefined;
  let s = 0;
  for (let i = 0; i < list.length; i++) {
    s += list[i].amount;
    if (s === target) return list.slice(0, i + 1).map((p) => p.id);
    if (s > target) break;
  }
  const one = list.find((p) => p.amount === target);
  if (one) return [one.id];
  const items = list.slice(0, 20);
  let steps = 0;
  const pickRec = (i: number, rest: number, chosen: string[]): string[] | undefined => {
    if (rest === 0) return chosen;
    if (i >= items.length || rest < 0 || ++steps > 200_000) return undefined;
    return pickRec(i + 1, rest - items[i].amount, [...chosen, items[i].id]) ?? pickRec(i + 1, rest, chosen);
  };
  return pickRec(0, target, []);
}

/**
 * 明細と一緒に登録する支払予定表の相殺・調整 (開発担当の data-fix。画面では支払予定表の「相殺・調整」で入れる)。
 * 振込指定日の月 (12/1 の振込なら 2026-12) の pay_adjust に、まだない相殺・調整だけを足す (同じ仕入先・種類・金額・理由のものは足さない = 何度実行しても同じ)。
 * 例: 前の月に誤って払った額を、今回の振込額から差し引いた (請求書は請求額のまま消し込み、差し引いた額の仕訳は税理士事務所)
 */
export interface StatementAdjustSpec {
  /** 仕入先の ID・取引先コード・名前 */
  supplier: string;
  amount: number;
  memo: string;
  kind?: "offset" | "add";
}

export function statementAdjusts(db: Pick<Database, "suppliers" | "settings">, month: string, specs: StatementAdjustSpec[], by: string, at: string): { adds: PayAdjust[]; errors: string[] } {
  const cur = payMonthSettings(db.settings, month).adjusts;
  const adds: PayAdjust[] = [];
  const errors: string[] = [];
  specs.forEach((x, i) => {
    const s = typeof x?.supplier === "string" ? supplierByRef(db.suppliers, x.supplier) : undefined;
    const amount = Math.round(Number(x?.amount));
    const memo = typeof x?.memo === "string" ? x.memo.trim().slice(0, 200) : "";
    const kind = x?.kind === "add" ? "add" : "offset";
    if (!s) return void errors.push(`相殺・調整 ${i + 1}: 仕入先「${x?.supplier ?? ""}」が見つかりません`);
    if (!(amount > 0)) return void errors.push(`相殺・調整 ${i + 1}: 金額を正の数で送ってください`);
    if (!memo) return void errors.push(`相殺・調整 ${i + 1}: 理由 (memo) を送ってください`);
    if ([...cur, ...adds].some((a) => a.supplierId === s.id && a.kind === kind && a.amount === amount && a.memo === memo)) return;
    adds.push({ id: `adj_${month.replace("-", "")}_${s.id}_${kind}_${amount}`, supplierId: s.id, method: "bulk_transfer", kind, amount, memo, by, at });
  });
  return { adds, errors };
}

/** 相殺・調整を足した settings (計画の確認用の写し。書き込みは呼ぶ側) */
export function withAdjusts(settings: Database["settings"], month: string, adds: PayAdjust[]): Database["settings"] {
  if (!adds.length) return settings;
  const id = `${PAY_ADJUST_PREFIX}${month}`;
  const cur = payMonthSettings(settings, month);
  const value = { ...cur, adjusts: [...cur.adjusts, ...adds] };
  return [...settings.filter((s) => s.id !== id), { id, value, updatedAt: adds[0].at }] as Database["settings"];
}

/**
 * 明細の計画 (何も書かない)。assign = 明細の No. → 仕入先 (ID・取引先コード・名前)。人が選んだ仕入先は名前の照合より優先
 */
export function planStatement(db: Pick<Database, "suppliers" | "purchases" | "settings">, st: TransferStatement, opts: { assign?: Record<string, string> } = {}): StatementPlan {
  const problems = [...st.problems];
  const batchId = statementBatchId(st);
  const batches = transferBatches(db.settings);
  const existing = batches.find((b) => b.id === batchId && !b.cancelled);
  const live = liveTransferOf(db.settings);
  const month = st.date.slice(0, 7);
  const adjust = payMonthSettings(db.settings, month);
  const usedAdjusts = new Set(batches.filter((b) => !b.cancelled && b.id !== batchId).flatMap((b) => b.rows.flatMap((r) => r.adjustIds)));
  const usedPurchases = new Set<string>();
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  // 記録済みの行 (No. と口座で見分ける)
  const recordedOf = (r: StatementRow) => existing?.rows.find((x) => (x.no === undefined || x.no === r.no) && x.amount === r.amount && x.bank.number === r.number.padStart(7, "0") && x.bank.bankCode === r.bankCode);
  const rows: StatementRowPlan[] = st.rows.map((r) => {
    const bank = statementBank(r);
    const base: StatementRowPlan = { row: r, bank, state: "supplier", candidates: [], purchaseIds: [], invoiced: 0, offset: 0, add: 0, adjustIds: [], books: [], bankFill: "none", feeFill: {}, notes: [] };
    const rec = recordedOf(r);
    if (rec && rec.purchaseIds.length) {
      for (const id of rec.purchaseIds) usedPurchases.add(id);
      const s = suppliers.get(rec.supplierId);
      return { ...base, state: "recorded", supplierId: rec.supplierId, supplierName: s?.name ?? rec.name, purchaseIds: rec.purchaseIds, invoiced: rec.invoiced, offset: rec.offset, add: rec.add, adjustIds: rec.adjustIds, books: rec.books, bankFill: bankFillOf(s, bank), feeFill: feeFillOf(s, r) };
    }
    let s: Supplier | undefined;
    let how: StatementMatchHow | undefined;
    let codeAgrees: boolean | undefined;
    const ref = opts.assign?.[String(r.no)];
    if (ref) {
      s = supplierByRef(db.suppliers, ref);
      if (s) how = "assigned";
      else base.notes.push(`選んだ仕入先「${ref}」が見つかりません`);
    }
    if (!s) {
      const m = matchStatementSupplier(db.suppliers, r);
      if (m.supplier && m.how === "partial") return { ...base, state: "confirm", candidates: [{ id: m.supplier.id, name: m.supplier.name }], notes: ["受取人名の一部だけが合う仕入先です。合っていれば仕入先を選んでください (選ぶまで記録しません)"] };
      if (!m.supplier) {
        if (m.candidates.length) return { ...base, state: "ambiguous", candidates: m.candidates.map((x) => ({ id: x.id, name: x.name })) };
        return base;
      }
      s = m.supplier;
      how = m.how;
      codeAgrees = m.codeAgrees;
    } else codeAgrees = Boolean(stripCode(r.code1) && s.payProfile?.code && stripCode(s.payProfile.code) === stripCode(r.code1));
    const out: StatementRowPlan = { ...base, state: "invoice", supplierId: s.id, supplierName: s.name, how, codeAgrees, bankFill: bankFillOf(s, bank), feeFill: feeFillOf(s, r) };
    if (out.bankFill === "conflict") out.notes.push("仕入先に登録済みの口座と、明細の口座が違います (登録済みの口座は変えません)");
    if (s.payProfile?.fee !== undefined && s.payProfile.fee !== r.fee) out.notes.push(`仕入先の振込手数料 (${s.payProfile.fee.toLocaleString("ja-JP")} 円) と明細の手数料 (${r.fee.toLocaleString("ja-JP")} 円) が違います`);
    if (s.payProfile?.feeBearer && s.payProfile.feeBearer !== r.feeBearer) out.notes.push(`仕入先の手数料の負担 (${s.payProfile.feeBearer === "theirs" ? "先方" : "当方"}) と明細 (${r.feeBearer === "theirs" ? "先方" : "当方"}) が違います`);
    // 支払予定表の相殺・調整 (総合振込・まだほかの振込で使っていないもの)
    const adjusts = adjust.adjusts.filter((a) => a.supplierId === s.id && a.method === "bulk_transfer" && !usedAdjusts.has(a.id));
    out.offset = adjusts.filter((a) => a.kind === "offset").reduce((a, x) => a + x.amount, 0);
    out.add = adjusts.filter((a) => a.kind === "add").reduce((a, x) => a + x.amount, 0);
    out.adjustIds = adjusts.map((a) => a.id);
    const target = r.pay + out.offset - out.add;
    const list = db.purchases
      .filter((p) => p.supplierId === s.id && p.status === "approved" && !live.has(p.id) && !usedPurchases.has(p.id) && p.invoiceDate <= st.date)
      .sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)) || a.invoiceDate.localeCompare(b.invoiceDate) || a.number.localeCompare(b.number));
    const ids = pickInvoices(list, target);
    if (!ids) {
      const open = list.reduce((a, p) => a + p.amount, 0);
      const waiting = db.purchases.filter((p) => p.supplierId === s.id && (p.status === "received" || p.status === "pending_approval" || p.status === "disputed")).length;
      out.notes.push(list.length ? `支払待ちの請求書 ${list.length} 枚 (${open.toLocaleString("ja-JP")} 円) の中に、合計が ${target.toLocaleString("ja-JP")} 円になる組み合わせがありません` : `支払待ちの請求書がありません (支払金額 ${target.toLocaleString("ja-JP")} 円)`);
      if (waiting) out.notes.push(`支払の承認が済んでいない請求書が ${waiting} 枚あります`);
      return out;
    }
    for (const id of ids) usedPurchases.add(id);
    const picked = list.filter((p) => ids.includes(p.id));
    return { ...out, state: "matched", purchaseIds: ids, invoiced: picked.reduce((a, p) => a + p.amount, 0), books: [...new Set(picked.map((p) => bookAsOf(p, s)))] };
  });
  // 同じ請求書・仕入先が 2 行に当たったとき (同じ仕入先へ 2 回振り込んだ明細はあり得るので知らせるだけ)
  const per = new Map<string, number>();
  for (const r of rows) if (r.supplierId) per.set(r.supplierId, (per.get(r.supplierId) ?? 0) + 1);
  for (const [id, n] of per) if (n > 1) problems.push(`${suppliers.get(id)?.name ?? id} への振込が ${n} 件あります (請求書は古い順に別々に選んでいます)`);
  const sum = (f: (r: StatementRowPlan) => number) => rows.reduce((a, r) => a + f(r), 0);
  const totals = {
    count: rows.length,
    pay: sum((r) => r.row.pay),
    amount: sum((r) => r.row.amount),
    fee: sum((r) => r.row.fee),
    feeOurs: sum((r) => (r.row.feeBearer === "ours" ? r.row.fee : 0)),
    feeTheirs: sum((r) => (r.row.feeBearer === "theirs" ? r.row.fee : 0)),
    matched: rows.filter((r) => r.state === "matched" || r.state === "recorded").length,
    matchedPay: sum((r) => (r.state === "matched" || r.state === "recorded" ? r.row.pay : 0)),
    invoices: sum((r) => r.purchaseIds.length),
    supplierMissing: rows.filter((r) => r.state === "supplier" || r.state === "ambiguous" || r.state === "confirm").length,
    invoiceMissing: rows.filter((r) => r.state === "invoice").length,
    byName: rows.filter((r) => r.how === "kana" || r.how === "kanji").length,
    codeAgrees: rows.filter((r) => r.codeAgrees).length,
  };
  let blocked: string | undefined;
  const sameDay = batches.filter((b) => !b.cancelled && b.date === st.date && b.id !== batchId);
  const fromFile = sameDay.find((b) => !isStatementBatch(b) && b.total === totals.amount);
  const otherStmt = sameDay.find((b) => isStatementBatch(b));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(st.date)) blocked = "振込指定日が読めません";
  else if (st.problems.some((p) => /合いません|読めませんでした/.test(p))) blocked = "明細の金額・件数の確かめが合いません。PDF を保存し直すか、CSV で選んでください";
  else if (fromFile) blocked = `振込指定日 ${st.date} の総合振込は、ファイルから作った ${fromFile.no} として記録済みです (二重に記録しません)`;
  else if (otherStmt) blocked = `振込指定日 ${st.date} の別の明細を ${otherStmt.no} として記録しています。内容が違う明細なら、先にその記録を取り消してください`;
  return { batchId, no: existing?.no ?? nextTransferNo(db.settings, st.date), date: st.date, existing, rows, totals, problems: [...new Set(problems)], blocked };
}

function bankFillOf(s: Supplier | undefined, bank: PayeeBank): StatementRowPlan["bankFill"] {
  if (!s) return "none";
  const cur = s.payProfile?.bank;
  if (!cur) return "fill";
  return sameBank(cur, bank) ? "same" : "conflict";
}

function feeFillOf(s: Supplier | undefined, r: StatementRow): StatementRowPlan["feeFill"] {
  if (!s) return {};
  return { ...(s.payProfile?.fee === undefined ? { fee: r.fee } : {}), ...(s.payProfile?.feeBearer === undefined ? { feeBearer: r.feeBearer } : {}) };
}
