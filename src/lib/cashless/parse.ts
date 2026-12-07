import { cell, findColumns, headKey, parseDate, parseDateTime, parseYen, rowFingerprint, type ColumnSpec, type FoundColumns, type StatementTable } from "@/lib/statements/read";
import { storeKeyOf, type CashlessMethod, type CashlessProvider, type NewPayout, type NewTxn, type TxnKind } from "./model";

/**
 * 決済会社の明細のファイルの読み取り (PayPay の取引明細・タイムズペイのカード利用明細・入金 (振込・支払) の明細)
 * ------------------------------------------------------------
 * 列は見出しの言葉で見分ける (並びに頼らない。src/lib/statements/read.ts)。入金の明細は見本がまだ届いていないため、
 * 入金日・振込日・支払日 と 振込金額・入金金額・支払金額 の列があれば入金の明細として読み、見つけた列を知らせる。
 * - PayPay の取引番号は Excel で開くと「5.11899E+18」のように崩れて同じ値になるので、崩れた番号は使わず 日時・金額・店舗・端末・レシート番号 の印にする
 *   (同じ印の行がファイルの中に 2 つあれば 2 つ目に番号を付ける = 同じファイルを取り込み直しても増えない)
 * - 返金・取消は負の金額 (元の売上から差し引く。model.ts の resolveRefunds)
 * import は statements/read.ts と model.ts だけ
 */

export type StatementKind = "paypay_txn" | "card_txn" | "payout";
export const STATEMENT_KIND_LABEL: Record<StatementKind | "unknown", string> = { paypay_txn: "PayPay の取引明細", card_txn: "カードの利用明細 (タイムズペイ)", payout: "入金 (振込) の明細", unknown: "読めないファイル" };

export interface ParsedStatement {
  kind?: StatementKind;
  provider?: CashlessProvider;
  txns: Omit<NewTxn, "evidenceId">[];
  payouts: Omit<NewPayout, "evidenceId">[];
  /** 見つけた見出し (読めなかったときに知らせる) */
  headers: string[];
  problems: string[];
  period?: { from: string; to: string };
  rows: number;
}

const PAYPAY_TXN = {
  datetime: ["取引日時", "決済日時"],
  amount: ["取引金額", "決済金額"],
  status: ["取引ステータス", "ステータス", "取引状態"],
  txnNo: ["取引番号", "決済番号", "取引id"],
  storeId: ["店舗id"],
  storeName: ["店舗名"],
  terminal: [/^端末/, "posid"],
  receiptNo: ["レシート番号"],
  method: ["支払い方法", "支払方法"],
  feeRate: ["決済システム利用料", /手数料率|利用料率/],
  payoutDate: ["入金予定日", "振込予定日", "入金日"],
} satisfies ColumnSpec<string>;

const CARD_TXN = {
  datetime: ["取引日時", "利用日時", "売上日時", "決済日時"],
  process: ["処理内容", "処理区分", "取引区分", "売上区分"],
  amount: ["売上返金金額", "売上金額", "利用金額", "取引金額", "金額"],
  storeId: ["店舗id"],
  storeName: ["店舗名", "加盟店名"],
  txnNo: ["注文番号取引id", "取引id", "注文番号", "伝票番号", "取引番号"],
  method: ["決済方法", "決済手段"],
  brand: [/^ブランド/, "カード会社", "カードブランド"],
  cardNo: ["カード番号"],
  payPlan: ["支払方法", "支払区分", "支払回数"],
  approvalNo: ["承認番号"],
  terminal: ["端末番号", "端末id"],
  payoutDate: ["入金予定日", "振込予定日", "入金日", "お振込日", "振込日"],
  // タイムズペイの「振込明細」(取引ごとに 手数料・支払金額・お振込日・集計期間 のある利用明細。2026-12-07 にお預かりした形)
  fee: ["手数料", "決済手数料"],
  net: ["支払金額", "お支払金額", "振込金額", "入金金額"],
  period: ["集計期間", "対象期間"],
} satisfies ColumnSpec<string>;

const PAYOUT = {
  date: ["入金日", "振込日", "支払日", "入金予定日", "振込予定日", "支払予定日", "入金年月日", "振込年月日", "お支払日"],
  deposit: ["振込金額", "入金金額", "支払金額", "入金額", "振込額", "お支払金額", "支払額", "お振込金額", "入金予定金額"],
  gross: ["売上金額", "決済金額", "取引金額合計", "取引金額", "売上合計", "決済総額", "売上金額合計", "決済金額合計", "ご利用金額"],
  fee: ["手数料", "決済手数料", "利用料", "決済システム利用料", "手数料合計", "加盟店手数料", "決済手数料合計"],
  transferFee: ["振込手数料", "自動振込利用料", "入金手数料"],
  period: ["対象期間", "集計期間", "取引期間", "売上期間"],
  from: ["対象期間開始", "集計開始日", "期間開始", "開始日", "対象期間自", "取引期間開始"],
  to: ["対象期間終了", "集計終了日", "期間終了", "終了日", "締め日", "締日", "対象期間至", "取引期間終了"],
  txnDate: ["取引日", "売上日", "利用日"],
  count: ["件数", "取引件数", "決済件数"],
  storeName: ["店舗名"],
} satisfies ColumnSpec<string>;

/** ファイル名・見出しから決済会社 (分からなければ undefined) */
export function providerHint(name: string, headers: string[] = []): CashlessProvider | undefined {
  const s = `${name} ${headers.join(" ")}`.normalize("NFKC");
  if (/paypay|ペイペイ|ﾍﾟｲﾍﾟｲ/i.test(s)) return "paypay";
  if (/タイムズ|times ?pay|timespay|カード|card|クレジット/i.test(s)) return "card";
  return undefined;
}

/** Excel で崩れた番号 (5.11899E+18 など) */
export const mangledNumber = (v: string) => /^\d(\.\d+)?e\+?\d+$/i.test(v.normalize("NFKC").trim());

const clean = (v: string) => v.normalize("NFKC").trim();
const last4Of = (v: string) => /(\d{4})\s*$/.exec(clean(v))?.[1];

/** 取引の種類 (取引ステータス・処理内容) */
export function txnKindOf(status: string, amount: number): { kind: TxnKind; skip?: boolean; unknown?: boolean; reversed?: boolean } {
  const s = clean(status);
  // 「返金済み」「取消済み」: 売上の行の状態が変わった (別の返金の行がない明細)。売上と取消の 2 件にする
  if (/(返金|取消|取り消し|キャンセル)済/.test(s) && amount > 0) return { kind: "sale", reversed: true };
  if (/返金|払戻|払い戻/.test(s)) return { kind: "refund" };
  if (/取消|取り消|キャンセル|売上取消|返品/.test(s)) return { kind: "cancel" };
  if (/失敗|エラー|拒否|期限切れ|未完了|保留|オーソリ|仮売上|認証/.test(s)) return { kind: "sale", skip: true };
  if (amount < 0) return { kind: "refund" };
  if (!s || /完了|成功|確定|売上|決済済|支払済|承認/.test(s)) return { kind: "sale" };
  return { kind: "sale", unknown: true };
}

/** タイムズペイの決済方法 → 入金の記録の支払方法 (電子マネー・QR は電子決済) */
export const methodOfCardRow = (v: string): CashlessMethod => (/電子マネー|qr|コード決済|paypay|ペイ/i.test(clean(v)) && !/クレジット/.test(clean(v)) ? "paypay" : "card");

/** 「返金済み」「取消済み」の売上の行の取消 (同じ取引の負の金額) */
const reversal = (t: ParsedStatement["txns"][number]): ParsedStatement["txns"][number] => ({ ...t, key: `${t.key}:reversed`, amount: -t.amount, kind: "cancel", needsCheck: undefined });

function periodOf(dates: string[]): { from: string; to: string } | undefined {
  const s = dates.filter(Boolean).sort();
  return s.length ? { from: s[0], to: s[s.length - 1] } : undefined;
}

/** 表 1 つを読む。providerHintValue = ファイル名などから分かった決済会社 (入金の明細で使う) */
export function parseStatementTable(table: StatementTable, opts: { name: string; provider?: CashlessProvider; refDate?: string }): ParsedStatement {
  const rows = table.rows;
  const headersOf = (r: number) => (rows[r] ?? []).map((x) => (x ?? "").trim());
  // 見出しの行として探した中で、いちばん言葉の多い行 (読めなかったときに知らせる)
  const guessHeaders = () => {
    let best: string[] = [];
    for (let r = 0; r < Math.min(rows.length, 20); r++) {
      const h = headersOf(r).filter(Boolean);
      if (h.length > best.length && h.some((x) => /[^\d.,\-/: ¥円]/.test(x))) best = h;
    }
    return best;
  };
  const out = (p: Partial<ParsedStatement>): ParsedStatement => ({ txns: [], payouts: [], headers: [], problems: [], rows: 0, ...p });

  // ① カードの利用明細 (処理内容のある明細)
  const card = findColumns(rows, CARD_TXN, { required: ["datetime", "process", "amount"] });
  if (card) return parseCard(rows, card, opts);
  // ② PayPay の取引明細 (取引ステータスのある明細)
  const pay = findColumns(rows, PAYPAY_TXN, { required: ["datetime", "amount", "status"] });
  if (pay) return parsePayPay(rows, pay, opts);
  // ③ 入金 (振込・支払) の明細
  const po = findColumns(rows, PAYOUT, { required: ["date", "deposit"] });
  if (po) return parsePayout(rows, po, opts);
  return out({ headers: guessHeaders(), problems: ["取引の明細・入金の明細の見出し (取引日時・取引金額・取引ステータス / 処理内容、入金日・振込金額 など) が見つかりませんでした"] });
}

type Found<K extends string> = FoundColumns<K>;

function parsePayPay(rows: string[][], f: Found<keyof typeof PAYPAY_TXN>, opts: { name: string; refDate?: string }): ParsedStatement {
  const txns: ParsedStatement["txns"] = [];
  const problems: string[] = [];
  const seen = new Map<string, number>();
  let count = 0;
  for (let r = f.headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((x) => !(x ?? "").trim())) continue;
    count += 1;
    const dt = parseDateTime(cell(row, f, "datetime"), { refDate: opts.refDate });
    const amount = parseYen(cell(row, f, "amount"));
    if (!dt || amount === undefined) {
      problems.push(`${r + 1} 行目: 取引日時か取引金額が読めません`);
      continue;
    }
    const status = cell(row, f, "status");
    const k = txnKindOf(status, amount);
    if (k.skip) continue;
    const rawNo = cell(row, f, "txnNo");
    const txnNo = rawNo && !mangledNumber(rawNo) ? clean(rawNo) : undefined;
    const storeName = cell(row, f, "storeName");
    const terminal = cell(row, f, "terminal");
    const receiptNo = cell(row, f, "receiptNo");
    const signed = k.kind === "sale" ? Math.abs(amount) : -Math.abs(amount);
    let key: string;
    if (txnNo) key = `paypay:${txnNo}:${k.kind}`;
    else {
      const base = `paypay:fp:${rowFingerprint([dt.date, dt.time, signed, storeName, terminal, receiptNo, k.kind])}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      key = n > 1 ? `${base}:${n}` : base;
    }
    const rate = Number(clean(cell(row, f, "feeRate")).replace(/%/, ""));
    const payout = parseDate(cell(row, f, "payoutDate"));
    txns.push({
      key,
      source: "statement",
      provider: "paypay",
      method: "paypay",
      ...(txnNo ? { txnNo } : {}),
      date: dt.date,
      ...(dt.time ? { time: dt.time } : {}),
      amount: signed,
      kind: k.kind,
      status: status || undefined,
      storeKey: storeKeyOf("paypay", storeName, cell(row, f, "storeId")),
      ...(storeName ? { storeName } : {}),
      ...(terminal ? { terminal } : {}),
      ...(cell(row, f, "method") ? { payDetail: cell(row, f, "method").slice(0, 60) } : {}),
      ...(Number.isFinite(rate) && rate > 0 && rate < 20 ? { feeRate: rate } : {}),
      ...(payout ? { payoutDate: payout } : {}),
      ...(k.unknown ? { needsCheck: `取引ステータス「${status}」が分かりません` } : {}),
    });
    if (k.reversed) txns.push(reversal(txns[txns.length - 1]));
  }
  return { kind: "paypay_txn", provider: "paypay", txns, payouts: [], headers: f.headers, problems, period: periodOf(txns.map((t) => t.date)), rows: count };
}

function parseCard(rows: string[][], f: Found<keyof typeof CARD_TXN>, opts: { name: string; refDate?: string }): ParsedStatement {
  const txns: ParsedStatement["txns"] = [];
  const problems: string[] = [];
  const seen = new Map<string, number>();
  let count = 0;
  // 取引ごとに 支払金額 (振込される額)・お振込日 のある明細は、振込日ごとの入金 (振込) の記録も作る (タイムズペイの振込明細)
  const withPayout = f.cols.payoutDate !== undefined && f.cols.net !== undefined;
  const payoutGroups = new Map<string, { date: string; gross: number; fee: number; deposit: number; count: number; from?: string; to?: string; feeMissing: boolean }>();
  for (let r = f.headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((x) => !(x ?? "").trim())) continue;
    count += 1;
    const dt = parseDateTime(cell(row, f, "datetime"), { refDate: opts.refDate });
    const amount = parseYen(cell(row, f, "amount"));
    if (!dt || amount === undefined) {
      problems.push(`${r + 1} 行目: 取引日時か金額が読めません`);
      continue;
    }
    const status = cell(row, f, "process");
    const k = txnKindOf(status, amount);
    if (k.skip) continue;
    const rawNo = cell(row, f, "txnNo");
    const txnNo = rawNo && !mangledNumber(rawNo) ? clean(rawNo) : undefined;
    const storeName = cell(row, f, "storeName");
    const storeId = cell(row, f, "storeId");
    const signed = k.kind === "sale" ? Math.abs(amount) : -Math.abs(amount);
    let key: string;
    // 店舗 ID は先頭の 0 を外す (Excel で開いて保存した明細は「003411」が「3411」になる。同じ取引を 2 件にしない)
    if (txnNo) key = `card:${clean(storeId).replace(/^0+(?=\d)/, "")}:${txnNo}:${k.kind}`;
    else {
      const base = `card:fp:${rowFingerprint([dt.date, dt.time, signed, storeName, storeId, cell(row, f, "cardNo"), k.kind])}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      key = n > 1 ? `${base}:${n}` : base;
    }
    const brand = cell(row, f, "brand");
    const last4 = last4Of(cell(row, f, "cardNo"));
    const plan = cell(row, f, "payPlan");
    const payout = parseDate(cell(row, f, "payoutDate"));
    const approval = clean(cell(row, f, "approvalNo"));
    txns.push({
      key,
      source: "statement",
      provider: "card",
      method: methodOfCardRow(cell(row, f, "method")),
      ...(txnNo ? { txnNo } : {}),
      ...(approval && !mangledNumber(approval) ? { approvalNo: approval } : {}),
      date: dt.date,
      ...(dt.time ? { time: dt.time } : {}),
      amount: signed,
      kind: k.kind,
      status: status || undefined,
      storeKey: storeKeyOf("card", storeName, storeId),
      ...(storeName ? { storeName } : {}),
      ...(cell(row, f, "terminal") ? { terminal: cell(row, f, "terminal") } : {}),
      ...(brand ? { brand: brand.slice(0, 30) } : {}),
      ...(last4 ? { cardLast4: last4 } : {}),
      ...(plan ? { payDetail: plan.slice(0, 30) } : {}),
      ...(payout ? { payoutDate: payout } : {}),
      ...(k.unknown ? { needsCheck: `処理内容「${status}」が分かりません` } : {}),
    });
    if (k.reversed) txns.push(reversal(txns[txns.length - 1]));
    if (withPayout && payout) {
      const net = parseYen(cell(row, f, "net"));
      const fee = parseYen(cell(row, f, "fee"));
      if (net === undefined) problems.push(`${r + 1} 行目: 支払金額が読めません`);
      else {
        const g = payoutGroups.get(payout) ?? { date: payout, gross: 0, fee: 0, deposit: 0, count: 0, feeMissing: false };
        // 返金・取消の行は売上から差し引く (支払金額・手数料も符号をそろえる)
        const sign = k.kind === "sale" ? 1 : -1;
        g.gross += signed;
        g.deposit += sign * Math.abs(net);
        if (fee === undefined) g.feeMissing = true;
        else g.fee += sign * Math.abs(fee);
        g.count += 1;
        const p = cell(row, f, "period") ? splitPeriod(cell(row, f, "period"), opts.refDate) : {};
        if (p.from && (!g.from || p.from < g.from)) g.from = p.from;
        if (p.to && (!g.to || p.to > g.to)) g.to = p.to;
        payoutGroups.set(payout, g);
      }
    }
  }
  const payouts: ParsedStatement["payouts"] = [];
  for (const g of payoutGroups.values()) {
    // 売上金額 − 手数料 = 支払金額 になっているか (なっていなければ確かめる)
    const check = !g.feeMissing && g.gross - g.fee !== g.deposit ? `売上金額 ${g.gross.toLocaleString("ja-JP")} 円 − 手数料 ${g.fee.toLocaleString("ja-JP")} 円 が支払金額 ${g.deposit.toLocaleString("ja-JP")} 円と合いません` : g.deposit <= 0 ? "振込金額が 0 円以下です" : undefined;
    payouts.push({
      provider: "card",
      date: g.date,
      deposit: g.deposit,
      gross: g.gross,
      ...(g.feeMissing ? {} : { fee: g.fee }),
      count: g.count,
      ...(g.from ? { periodFrom: g.from } : {}),
      ...(g.to ? { periodTo: g.to } : {}),
      source: "statement",
      key: `card:payout:${g.date}`,
      ...(check ? { needsCheck: check } : {}),
    });
  }
  return { kind: "card_txn", provider: "card", txns, payouts: payouts.sort((a, b) => a.date.localeCompare(b.date)), headers: f.headers, problems, period: periodOf(txns.map((t) => t.date)), rows: count };
}

/** 「2026/11/01～2026/11/15」のような期間 */
function splitPeriod(v: string, refDate?: string): { from?: string; to?: string } {
  const parts = clean(v).split(/\s*[~～〜]\s*|\s+-\s+|\s*から\s*/);
  if (parts.length < 2) return {};
  const from = parseDate(parts[0], { refDate });
  const to = parseDate(parts[1], { year: from ? Number(from.slice(0, 4)) : undefined, refDate });
  return { from, to };
}

function parsePayout(rows: string[][], f: Found<keyof typeof PAYOUT>, opts: { name: string; provider?: CashlessProvider; refDate?: string }): ParsedStatement {
  const provider = opts.provider ?? providerHint(opts.name, f.headers);
  const problems: string[] = [];
  if (!provider) problems.push("決済会社 (PayPay・タイムズペイ) が分かりません。取込の画面で決済会社を選んで、もう一度取り込んでください");
  const groups = new Map<string, { date: string; deposit: number; gross?: number; fee?: number; transferFee?: number; count?: number; from?: string; to?: string; dates: string[]; storeName?: string }>();
  let count = 0;
  for (let r = f.headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((x) => !(x ?? "").trim())) continue;
    // 合計・小計の行は読まない
    if (row.some((x) => /^(合計|小計|総合計|計)$/.test(clean(x ?? "")))) continue;
    count += 1;
    const date = parseDate(cell(row, f, "date"), { refDate: opts.refDate });
    const deposit = parseYen(cell(row, f, "deposit"));
    if (!date || deposit === undefined) {
      problems.push(`${r + 1} 行目: 入金日か振込金額が読めません`);
      continue;
    }
    const storeName = cell(row, f, "storeName") || undefined;
    const g = groups.get(date) ?? { date, deposit: 0, dates: [], storeName };
    g.deposit += deposit;
    const add = (k: "gross" | "fee" | "transferFee" | "count", v: number | undefined) => {
      if (v === undefined) return;
      g[k] = (g[k] ?? 0) + Math.abs(v);
    };
    add("gross", parseYen(cell(row, f, "gross")));
    add("fee", parseYen(cell(row, f, "fee")));
    add("transferFee", parseYen(cell(row, f, "transferFee")));
    add("count", parseYen(cell(row, f, "count")));
    const p = cell(row, f, "period") ? splitPeriod(cell(row, f, "period"), opts.refDate) : {};
    const from = parseDate(cell(row, f, "from"), { refDate: opts.refDate }) ?? p.from;
    const to = parseDate(cell(row, f, "to"), { refDate: opts.refDate }) ?? p.to;
    if (from && (!g.from || from < g.from)) g.from = from;
    if (to && (!g.to || to > g.to)) g.to = to;
    const td = parseDate(cell(row, f, "txnDate"), { refDate: opts.refDate });
    if (td) g.dates.push(td);
    if (storeName && g.storeName !== storeName) g.storeName = undefined;
    groups.set(date, g);
  }
  const payouts: ParsedStatement["payouts"] = [];
  if (provider)
    for (const g of groups.values()) {
      const per = periodOf(g.dates);
      const from = g.from ?? per?.from;
      const to = g.to ?? per?.to;
      payouts.push({
        provider,
        date: g.date,
        deposit: g.deposit,
        ...(g.gross !== undefined ? { gross: g.gross } : {}),
        ...(g.fee !== undefined ? { fee: g.fee } : {}),
        ...(g.transferFee !== undefined ? { transferFee: g.transferFee } : {}),
        ...(g.count !== undefined ? { count: g.count } : {}),
        ...(from ? { periodFrom: from } : {}),
        ...(to ? { periodTo: to } : {}),
        source: "statement",
        key: `${provider}:payout:${g.date}${g.storeName ? `:${g.storeName}` : ""}`,
        ...(g.deposit <= 0 ? { needsCheck: "振込金額が 0 円以下です" } : {}),
      });
    }
  const found = (Object.keys(f.cols) as (keyof typeof PAYOUT)[]).map((k) => f.headers[f.cols[k]!]).filter(Boolean);
  if (f.cols.gross === undefined && f.cols.fee === undefined) problems.push(`売上金額・手数料の列が見つかりませんでした (見つけた列: ${found.join("・")})。手数料は 対象の取引の合計 − 振込金額 で計算します`);
  return { kind: "payout", provider, txns: [], payouts: payouts.sort((a, b) => a.date.localeCompare(b.date)), headers: f.headers, problems, period: periodOf(payouts.map((p) => p.date)), rows: count };
}

/** ファイルのすべての表 (シート) を読み、取引・入金のある表を返す (なければ最初の表の読めなかった理由) */
export function parseStatementTables(tables: StatementTable[], opts: { name: string; provider?: CashlessProvider; refDate?: string }): ParsedStatement {
  const provider = opts.provider ?? providerHint(opts.name);
  let first: ParsedStatement | undefined;
  for (const t of tables) {
    const p = parseStatementTable(t, { ...opts, provider });
    if (p.kind && (p.txns.length || p.payouts.length || p.rows)) return p;
    first ??= p;
  }
  return first ?? { txns: [], payouts: [], headers: [], problems: ["ファイルを読めませんでした (CSV・Excel のファイルを選んでください)"], rows: 0 };
}

/** 見出しの文字の比べ方 (画面のテスト用に再公開) */
export { headKey };
