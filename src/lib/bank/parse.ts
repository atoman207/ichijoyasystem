import { type ColumnSpec, cell, findColumns, headKey, parseDate, parseYen, readStatementFile, rowFingerprint } from "@/lib/statements/read";
import type { BankAccount, BankAccountType, BankDir } from "./lines";

/**
 * 銀行の入出金明細のファイルの読み取り (経理の第 2 段階)
 * ------------------------------------------------------------
 * お預かりした明細は PDF (表計算から保存した明細表と、文字の読めないインターネットバンキングの画面の印刷) と
 * 肥後銀行のインターネットバンキングの CSV (5.) で、ほかの銀行の CSV の列の並びは分からないため、次の形を読む:
 * 1. 表 (CSV・TSV・.xlsx): 見出しの言葉で列を見分ける。日付・摘要・お引出し (出金)・お預入れ (入金)・残高。
 *    金額が 1 つの列で「入出金区分」(入金・出金 / 1・2) の列があるもの、符号つきの金額 (−は出金) も読む
 * 2. 全銀協の「入出金取引明細」の固定長 (Shift_JIS・1 件 200 バイト。1 ヘッダー・2 データ・8 トレーラー・9 エンド)。
 *    ヘッダーの銀行・支店・口座 (下 4 桁だけを返す)・取引前残高、データの照会番号・勘定日・起算日 (和暦 YYMMDD)・入払区分・取引区分・
 *    取引金額・振込依頼人名 (半角カナ)・摘要、トレーラーの件数と合計と取引後残高で確かめる
 * 3. 文字のある PDF (pdftotext -tsv の単語の位置。pdfTextStatements): 見出しの行の位置で列を決め、表 (1.) と同じ決まりで読む。
 *    見出しの上の口座の欄 (銀行名・店番号・口座番号・科目)・期間、合計の行 (お取引合計額) と残高のつながりで確かめる
 * 4. 文字の読めない PDF・写真 (AI の読み取り。aiBankStatements): AI は書いてあることを読むだけで、ここで
 *    残高のつながり・件数 (照会件数)・合計 (お支払金額合計・お預り金額合計) を確かめ、合わなければ取り込まない
 * 5. 区分つきの CSV (肥後銀行のインターネットバンキングで保存した入出金明細。recordCsvStatements): 見出しの行がなく、
 *    1 列目が 1 口座・2 明細・8 合計。入出金の向きは金額のある欄で決め、残高のつながりと合計の行で確かめる
 * 1 つのファイルに口座が複数あれば口座ごと (part) に返し、routePart が登録した口座に振り分ける。
 * PDF を文字にする・AI を呼ぶのは pdf.ts (サーバーだけ)。import は statements/read.ts と型だけ (サーバー・テストで共通)
 */

export interface ParsedLine {
  date: string;
  valueDate?: string;
  dir: BankDir;
  amount: number;
  description: string;
  payer?: string;
  kindLabel?: string;
  ref?: string;
  balance?: number;
  /** ファイルの行 (1 始まり。画面の知らせ) */
  row: number;
}

export interface ParsedAccount {
  bankCode?: string;
  bankName?: string;
  branchCode?: string;
  branchName?: string;
  type?: BankAccountType;
  /** 口座番号の下 4 桁 */
  last4?: string;
  holder?: string;
}

export interface ParsedStatement {
  format: "table" | "zengin";
  /** 区分つきの CSV (肥後銀行のインターネットバンキング) から読んだ (format は table) */
  reader?: "record_csv";
  /** シートの名前・ファイルの中の何番目の口座か */
  part?: string;
  account?: ParsedAccount;
  from?: string;
  to?: string;
  /** 明細の前の残高 (全銀協の形式のヘッダー) */
  opening?: number;
  lines: ParsedLine[];
  errors: string[];
  warnings: string[];
}

/** 振込の手数料としてよくある額 (お客様が差し引いて振り込んだ・当方の手数料) */
export const BANK_FEES = [110, 165, 220, 330, 440, 550, 660, 770, 880];

/* ---------------- 表 (CSV・.xlsx) ---------------- */

type Col = "date" | "valueDate" | "description" | "payer" | "dirCol" | "out" | "in" | "amount" | "balance" | "memo";

const SPEC: ColumnSpec<Col> = {
  date: ["日付", "取引日", "お取引日", "勘定日", "年月日", "取扱日", "お取扱日", "お取引日付", "取引日付", "入出金日", "照会日", /^(お)?(取引|取扱|勘定|入出金)(年月)?日(付)?$/],
  valueDate: ["起算日", "預入払出日"],
  description: ["摘要", "お取引内容", "内容", "取引内容", "お取扱内容", "取扱内容", "摘要内容", "振込依頼人名", "お振込人名", "依頼人名", "備考", /摘要/, /取引内容|取扱内容/],
  payer: ["振込依頼人名", "お振込人名", "依頼人名", "振込人名", "お振込依頼人名", /依頼人/],
  dirCol: ["入出金区分", "入払区分", "入出区分", "入出金", "預払区分", "取引種別", /^(入出金|入払|預払)(区分|種別)$/],
  out: ["お引出し", "お引出", "お引き出し", "出金", "お支払金額", "引出額", "支払金額", "出金額", "お引出金額", "お引出し金額", "払戻金額", "お支払額", "支払額", "払出金額", "出金金額", /^(お)?(引出|引き出し|払出|払戻|支払)(し)?(金)?額?(円)?$/, /^出金(額|金額)?(円)?$/],
  in: ["お預入れ", "お預入", "お預け入れ", "入金", "ご入金額", "ご入金", "お預り金額", "預入額", "入金額", "お預入金額", "お預入れ金額", "お預り額", "預入金額", "入金金額", /^(お)?(預入|預け入れ|預り|預かり)(れ)?(金)?額?(円)?$/, /^入金(額|金額)?(円)?$/],
  amount: ["金額", "取引金額", "お取引金額", "入出金額", "入出金金額", /^(お)?取引金額(円)?$/],
  balance: ["残高", "差引残高", "お取引後残高", "取引後残高", "現在高", "残高金額", "差引残高金額", /残高/],
  memo: ["メモ", "備考2", "EDI情報", "edi情報"],
};

const IN_WORDS = /入金|預入|預け入れ|預り|^入$|^1$|^預$|プラス/;
const OUT_WORDS = /出金|引出|引き出し|払出|払戻|支払|^出$|^2$|^払$|マイナス/;

function dirOf(v: string): BankDir | undefined {
  const s = v.normalize("NFKC").trim();
  if (!s) return undefined;
  if (OUT_WORDS.test(s)) return "out";
  if (IN_WORDS.test(s)) return "in";
  return undefined;
}

const COMBOS: Col[][] = [["date", "in", "out"], ["date", "amount"], ["date", "in"], ["date", "out"]];

/** 明細の見出しの行を探す (日付 + 入金・出金、日付 + 金額、日付 + 入金だけ、日付 + 出金だけ の順) */
function findStatementColumns(rows: string[][], maxScan = 30) {
  for (const required of COMBOS) {
    const found = findColumns<Col>(rows, SPEC, { required, maxScan });
    if (found) return found;
  }
  return undefined;
}

/** rowLabel: 知らせに出す行の呼び方 (既定は「n 行目」。PDF は「2 ページ 5 行目」) */
function tableStatement(rows: string[][], part: string | undefined, refDate: string, rowLabel: (r: number) => string = (r) => `${r + 1} 行目`): ParsedStatement | undefined {
  const found = findStatementColumns(rows);
  if (!found) return undefined;
  const errors: string[] = [];
  const warnings: string[] = [];
  const lines: ParsedLine[] = [];
  const twoCols = found.cols.in !== undefined || found.cols.out !== undefined;
  let skipped = 0;
  for (let r = found.headerRow + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    if (!row.some((x) => (x ?? "").trim())) continue;
    const date = parseDate(cell(row, found, "date"), { refDate });
    const rawIn = parseYen(cell(row, found, "in"));
    const rawOut = parseYen(cell(row, found, "out"));
    const rawAmt = parseYen(cell(row, found, "amount"));
    if (!date) {
      // 合計・繰越などの行 (日付のない行) は読まない。金額のある行だけ知らせる
      if (rawIn || rawOut || rawAmt) skipped += 1;
      continue;
    }
    let dir: BankDir | undefined;
    let amount = 0;
    if (twoCols && (rawIn || rawOut)) {
      if (rawIn && rawOut) {
        errors.push(`${rowLabel(r)}: 入金と出金の両方に金額があります`);
        continue;
      }
      const v = rawIn ? rawIn : -(rawOut ?? 0);
      dir = v > 0 ? "in" : "out";
      amount = Math.abs(v);
    } else if (rawAmt) {
      const d = found.cols.dirCol !== undefined ? dirOf(cell(row, found, "dirCol")) : undefined;
      if (found.cols.dirCol !== undefined && !d) {
        errors.push(`${rowLabel(r)}: 入出金の区分「${cell(row, found, "dirCol")}」を読めません`);
        continue;
      }
      dir = d ? (rawAmt < 0 ? (d === "in" ? "out" : "in") : d) : rawAmt > 0 ? "in" : "out";
      amount = Math.abs(rawAmt);
    } else {
      skipped += 1;
      continue;
    }
    if (!amount) continue;
    const desc = cell(row, found, "description");
    const payer = cell(row, found, "payer");
    const memo = cell(row, found, "memo");
    const valueDate = found.cols.valueDate !== undefined ? parseDate(cell(row, found, "valueDate"), { refDate }) : undefined;
    lines.push({
      date,
      ...(valueDate && valueDate !== date ? { valueDate } : {}),
      dir,
      amount,
      description: [desc, memo].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 200),
      ...(payer && payer !== desc ? { payer: payer.slice(0, 80) } : {}),
      ...(found.cols.balance !== undefined && parseYen(cell(row, found, "balance")) !== undefined ? { balance: parseYen(cell(row, found, "balance")) } : {}),
      row: r + 1,
    });
  }
  if (skipped) warnings.push(`日付か金額を読めない行が ${skipped} 行あります (合計・繰越の行などは読みません)`);
  // 新しい順に並んだ明細は古い順に直す (残高のつながりを確かめるため)
  if (lines.length > 1 && lines[0].date > lines[lines.length - 1].date) lines.reverse();
  const dates = lines.map((l) => l.date).sort();
  return { format: "table", part, lines, errors, warnings, from: dates[0], to: dates[dates.length - 1] };
}

/* ---------------- 全銀協の形式 (入出金取引明細) ---------------- */

const RECORD = 200;
const sjis = new TextDecoder("shift_jis");

/** 固定長の項目の幅 (バイト) */
const HEADER: [string, number][] = [["kind", 1], ["code", 2], ["codeKind", 1], ["created", 6], ["from", 6], ["to", 6], ["bankCode", 4], ["bankName", 15], ["branchCode", 3], ["branchName", 15], ["dummy1", 3], ["type", 1], ["number", 10], ["holder", 40], ["overdraft", 1], ["passbook", 1], ["balance", 14], ["dummy2", 71]];
const DATA: [string, number][] = [["kind", 1], ["ref", 8], ["date", 6], ["valueDate", 6], ["dir", 1], ["txKind", 2], ["amount", 12], ["otherCheck", 12], ["presentDate", 6], ["returnDate", 6], ["billKind", 1], ["billNo", 7], ["branchNo", 3], ["payerCode", 10], ["payer", 48], ["fromBank", 15], ["fromBranch", 15], ["summary", 20], ["edi", 20], ["dummy", 1]];
const TRAILER: [string, number][] = [["kind", 1], ["inCount", 6], ["inTotal", 13], ["outCount", 6], ["outTotal", 13], ["overdraft", 1], ["balance", 14], ["count", 7], ["dummy", 139]];

const TX_KIND: Record<string, string> = { "10": "現金", "11": "振込", "12": "他店券入金", "13": "交換", "14": "振替", "18": "その他", "19": "訂正" };
const ACC_TYPE: Record<string, BankAccountType> = { "1": "ordinary", "2": "current", "4": "savings", "9": "other" };

function fields(rec: Uint8Array, layout: [string, number][]): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  for (const [k, w] of layout) {
    out[k] = sjis.decode(rec.subarray(at, at + w)).replace(/[\s　]+$/g, "").replace(/^\s+/, "");
    at += w;
  }
  return out;
}

const digits = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined);

/**
 * 全銀協の日付 YYMMDD (和暦。年は令和・平成・西暦の下 2 桁のうち基準の年に近いもの = 銀行によって西暦のことがあるため)
 */
export function zenginDate(v: string, refYear: number): string | undefined {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(v.trim());
  if (!m) return undefined;
  const yy = Number(m[1]);
  const candidates = [2018 + yy, 1988 + yy, 2000 + yy].filter((y) => y >= 1990 && y <= 2100);
  const year = candidates.sort((a, b) => Math.abs(a - refYear) - Math.abs(b - refYear))[0];
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!year || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const t = new Date(Date.UTC(year, mo - 1, d));
  if (t.getUTCMonth() !== mo - 1) return undefined;
  return `${year}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 全銀協の形式らしいか (先頭が「1」+ 種別コード「03」で、1 件目が 200 バイト) */
export function looksZengin(bytes: Uint8Array): boolean {
  if (bytes.length < RECORD) return false;
  const head = String.fromCharCode(...bytes.subarray(0, 4));
  if (!/^1(03|01)[01]$/.test(head)) return false;
  const nl = bytes.indexOf(0x0a);
  const cr = bytes.indexOf(0x0d);
  const end = [nl, cr].filter((x) => x >= 0).sort((a, b) => a - b)[0];
  return end === undefined ? bytes.length % RECORD === 0 || bytes.length % RECORD === 1 : end === RECORD;
}

/** 固定長のファイルを 1 件ずつに分ける (改行あり・なしの両方) */
function records(bytes: Uint8Array): { recs: Uint8Array[]; errors: string[] } {
  const errors: string[] = [];
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x1a || bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  const body = bytes.subarray(0, end);
  const recs: Uint8Array[] = [];
  if (body.includes(0x0a) || body.includes(0x0d)) {
    let start = 0;
    for (let i = 0; i <= body.length; i++) {
      if (i < body.length && body[i] !== 0x0a && body[i] !== 0x0d) continue;
      if (i > start) {
        const r = body.subarray(start, i);
        if (r.length > RECORD) errors.push(`${recs.length + 1} 件目が ${r.length} バイトです (1 件は 200 バイト)`);
        // 行の終わりの空白が消えているときは補う
        const fixed = r.length < RECORD ? Uint8Array.from([...r, ...new Array(RECORD - r.length).fill(0x20)]) : r.subarray(0, RECORD);
        recs.push(fixed);
      }
      start = i + 1;
    }
  } else {
    if (body.length % RECORD !== 0) errors.push(`ファイルの長さ (${body.length} バイト) が 200 の倍数ではありません`);
    for (let i = 0; i + RECORD <= body.length; i += RECORD) recs.push(body.subarray(i, i + RECORD));
  }
  return { recs, errors };
}

/** 全銀協の入出金取引明細 (1 ファイルに複数の口座があれば口座ごと) */
export function parseZengin(bytes: Uint8Array, refDate: string): ParsedStatement[] {
  const refYear = Number(refDate.slice(0, 4));
  const { recs, errors: splitErrors } = records(bytes);
  const out: ParsedStatement[] = [];
  let cur: (ParsedStatement & { running?: number; inC: number; inT: number; outC: number; outT: number; trailer: boolean }) | undefined;
  const orphanErrors = [...splitErrors];
  const close = () => {
    if (!cur) return;
    if (!cur.trailer) cur.errors.push("トレーラー (件数と合計の行) がありません。ファイルが途中で切れていないか確かめてください");
    const dates = cur.lines.map((l) => l.date).sort();
    out.push({ format: "zengin", part: cur.part, account: cur.account, from: cur.from ?? dates[0], to: cur.to ?? dates[dates.length - 1], ...(cur.opening !== undefined ? { opening: cur.opening } : {}), lines: cur.lines, errors: cur.errors, warnings: cur.warnings });
    cur = undefined;
  };
  recs.forEach((rec, i) => {
    const kind = String.fromCharCode(rec[0]);
    const no = i + 1;
    if (kind === "1") {
      close();
      const h = fields(rec, HEADER);
      const errors: string[] = [];
      if (h.code !== "03") errors.push(h.code === "01" ? "振込入金通知の形式です。入出金取引明細 (種別 03) のファイルを選んでください" : `種別コード「${h.code}」は入出金取引明細ではありません`);
      if (h.codeKind === "1") errors.push("文字が EBCDIC のファイルは読めません (JIS のファイルを選んでください)");
      const opening = digits(h.balance);
      const num = h.number.replace(/\D/g, "");
      cur = {
        format: "zengin",
        part: `${out.length + 1} 件目の口座`,
        account: { bankCode: h.bankCode, bankName: h.bankName || undefined, branchCode: h.branchCode, branchName: h.branchName || undefined, type: ACC_TYPE[h.type] ?? "other", last4: num ? num.slice(-4) : undefined, holder: h.holder || undefined },
        from: zenginDate(h.from, refYear),
        to: zenginDate(h.to, refYear),
        ...(opening !== undefined ? { opening: h.overdraft === "2" ? -opening : opening } : {}),
        lines: [],
        errors,
        warnings: [],
        running: opening !== undefined ? (h.overdraft === "2" ? -opening : opening) : undefined,
        inC: 0,
        inT: 0,
        outC: 0,
        outT: 0,
        trailer: false,
      };
      return;
    }
    if (kind === "9") {
      close();
      return;
    }
    if (!cur) {
      orphanErrors.push(`${no} 件目: ヘッダー (データ区分 1) の前に明細があります`);
      return;
    }
    if (kind === "2") {
      const d = fields(rec, DATA);
      const date = zenginDate(d.date, refYear);
      const amount = digits(d.amount);
      const dir: BankDir | undefined = d.dir === "1" ? "in" : d.dir === "2" ? "out" : undefined;
      if (!date || !amount || !dir) {
        cur.errors.push(`${no} 件目: ${!date ? `勘定日「${d.date}」` : !dir ? `入払区分「${d.dir}」` : `取引金額「${d.amount}」`}を読めません`);
        return;
      }
      if (dir === "in") {
        cur.inC += 1;
        cur.inT += amount;
      } else {
        cur.outC += 1;
        cur.outT += amount;
      }
      if (cur.running !== undefined) cur.running += dir === "in" ? amount : -amount;
      const valueDate = zenginDate(d.valueDate, refYear);
      const kindLabel = TX_KIND[d.txKind];
      const payer = d.payer.trim();
      cur.lines.push({
        date,
        ...(valueDate && valueDate !== date ? { valueDate } : {}),
        dir,
        amount,
        description: [d.summary, d.edi].filter(Boolean).join(" ").trim().slice(0, 200) || kindLabel || "",
        ...(payer ? { payer } : {}),
        ...(kindLabel ? { kindLabel } : {}),
        ...(d.ref.trim() ? { ref: d.ref.trim() } : {}),
        ...(cur.running !== undefined ? { balance: cur.running } : {}),
        row: no,
      });
      return;
    }
    if (kind === "8") {
      const t = fields(rec, TRAILER);
      cur.trailer = true;
      const check: [string, number | undefined, number][] = [
        ["入金の件数", digits(t.inCount), cur.inC],
        ["入金の合計", digits(t.inTotal), cur.inT],
        ["出金の件数", digits(t.outCount), cur.outC],
        ["出金の合計", digits(t.outTotal), cur.outT],
      ];
      for (const [label, file, mine] of check) if (file !== undefined && file !== mine) cur.errors.push(`トレーラーの${label} (${file.toLocaleString("ja-JP")}) と明細 (${mine.toLocaleString("ja-JP")}) が合いません`);
      const after = digits(t.balance);
      if (after !== undefined && cur.running !== undefined) {
        const signedAfter = t.overdraft === "2" ? -after : after;
        if (signedAfter !== cur.running) cur.warnings.push(`取引後残高 (${signedAfter.toLocaleString("ja-JP")}) と、取引前残高から計算した残高 (${cur.running.toLocaleString("ja-JP")}) が合いません`);
      }
      return;
    }
    cur.errors.push(`${no} 件目: データ区分「${kind}」を読めません (1・2・8・9 のどれか)`);
  });
  close();
  if (!out.length) return [{ format: "zengin", lines: [], errors: orphanErrors.length ? orphanErrors : ["ヘッダー (データ区分 1) が見つかりません"], warnings: [] }];
  if (orphanErrors.length) out[0].errors.unshift(...orphanErrors);
  return out;
}

/* ---------------- 5. 区分つきの CSV (肥後銀行のインターネットバンキングで保存した入出金明細) ---------------- */

/**
 * 見出しの行がなく、1 列目がレコードの区分の CSV (Shift_JIS。肥後銀行のインターネットバンキングで保存した入出金明細の形):
 * - 1 = 口座: 照会日 (YYYYMMDD)・支店名・預金種目・口座番号・口座名義 (カナ)。銀行名はない (登録した口座の銀行)
 * - 2 = 明細: 日付 (YYYY年M月D日)・時刻 (H時M分S秒)・摘要・お支払 (出金) の欄・お預り (入金) の欄・残高。
 *   金額のない方の欄に相手の名前 (振込依頼人名・支払先) が入る (入金の行 = お支払の欄に名前 / 出金の行 = お預りの欄に名前 / 手数料などは空)
 * - 8 = 合計: お支払の合計・お預りの合計
 * 金額は「\1,234」(Shift_JIS の円記号・カンマ。前に空白・引用符のあるなし)。項目の引用符はあるファイルとないファイルがある。
 * 入出金の向きは金額のある欄で決め、残高のつながり (前の行の残高 ± 金額 = この行の残高) と合計の行で確かめる。
 * 欄で決められない行・残高と合わない行・合計の合わないファイルは誤り (取り込まない)。時刻は読まない (明細の行に時刻の項目がないため)
 */

const RECORD_DATE = /^\d{4}年\d{1,2}月\d{1,2}日$/;
const RECORD_TIME = /^\d{1,2}時\d{1,2}分(\d{1,2}秒)?$/;
/** 欄の文字 (前後の空白・全角の空白を外す。名前・摘要は銀行の書き方のまま) */
const cellText = (v: string | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
/** 区分・日付・金額の欄 (全角の数字・記号もそろえる) */
const cellKey = (v: string | undefined) => nfkc(v ?? "").replace(/\s/g, "");

/** 区分つきの CSV らしいか (最初の行が「1,照会日 8 桁,…」で、ほかの行の区分が 1・2・8・9 だけ。明細の行は日付「YYYY年M月D日」) */
export function looksRecordCsv(rows: string[][]): boolean {
  const body = rows.filter((r) => r.some((c) => (c ?? "").trim()));
  const head = body[0];
  if (!head || head.length < 5 || cellKey(head[0]) !== "1" || !/^\d{8}$/.test(cellKey(head[1])) || !parseDate(cellKey(head[1]))) return false;
  if (!body.every((r) => ["1", "2", "8", "9"].includes(cellKey(r[0])))) return false;
  return body.filter((r) => cellKey(r[0]) === "2").every((r) => RECORD_DATE.test(cellKey(r[1])));
}

/** 金額の欄: 円記号つき (確か) / 数字とカンマだけ (たぶん) / 金額でない (名前・空) */
function recordAmount(v: string | undefined): { amount: number; sure: boolean } | undefined {
  const m = /^([\\¥￥])?(-?[\d,]+)$/.exec(cellKey(v));
  if (!m || !/\d/.test(m[2]) || !/^-?(\d{1,3}(,\d{3})*|\d+)$/.test(m[2])) return undefined;
  const n = Number(m[2].replace(/,/g, ""));
  return Number.isFinite(n) ? { amount: n, sure: Boolean(m[1]) } : undefined;
}

/** 区分つきの CSV の明細 (口座の行ごとに 1 件) */
export function recordCsvStatements(rows: string[][]): ParsedStatement[] {
  interface Block {
    account: ParsedAccount;
    asOf?: string;
    lines: ParsedLine[];
    errors: string[];
    warnings: string[];
    stated?: { out?: number; in?: number };
  }
  const blocks: Block[] = [];
  const orphan: string[] = [];
  let cur: Block | undefined;
  rows.forEach((raw, ri) => {
    const f = raw.map((c) => cellText(c));
    if (!f.some(Boolean)) return;
    const no = ri + 1;
    const kind = cellKey(f[0]);
    if (kind === "1") {
      const digitsOf = cellKey(f[4]).replace(/\D/g, "");
      const type = accountTypeOf(f[3]);
      const account: ParsedAccount = {
        ...(f[2] ? { branchName: f[2].slice(0, 40) } : {}),
        ...(type ? { type } : {}),
        ...(digitsOf.length >= 4 ? { last4: digitsOf.slice(-4) } : {}),
        ...(f[5] ? { holder: f[5].slice(0, 60) } : {}),
      };
      const asOf = parseDate(cellKey(f[1]));
      cur = { account, ...(asOf ? { asOf } : {}), lines: [], errors: [], warnings: [] };
      if (!account.last4) cur.errors.push(`${no} 行目: 口座番号を読めません`);
      blocks.push(cur);
      return;
    }
    if (kind === "9") return;
    if (!cur) {
      orphan.push(`${no} 行目: 口座の行 (区分 1) の前に明細があります`);
      return;
    }
    if (kind === "8") {
      cur.stated = { out: recordAmount(f[1])?.amount, in: recordAmount(f[2])?.amount };
      return;
    }
    if (kind !== "2") {
      cur.errors.push(`${no} 行目: 区分「${kind}」を読めません (1・2・8 のどれか)`);
      return;
    }
    let last = f.length - 1;
    while (last > 0 && !f[last]) last -= 1;
    const date = RECORD_DATE.test(cellKey(f[1])) ? parseDate(cellKey(f[1])) : undefined;
    const balance = recordAmount(f[last]);
    const middle = f.slice(4, last);
    if (!date) {
      cur.errors.push(`${no} 行目: 日付「${f[1]}」を読めません`);
      return;
    }
    if (f[2] && !RECORD_TIME.test(cellKey(f[2]))) cur.warnings.push(`${no} 行目: 時刻「${f[2]}」を読めません (時刻は使いません)`);
    if (last < 5 || middle.length < 2 || !balance) {
      cur.errors.push(`${no} 行目: お支払・お預り・残高の欄が足りません`);
      return;
    }
    // 金額の欄: お支払 (出金) = 最初の欄 / お預り (入金) = 最後の欄 (名前にカンマがあって欄が増えたときも)
    const a = recordAmount(middle[0]);
    const b = recordAmount(middle[middle.length - 1]);
    let dir: BankDir | undefined;
    if (a && b) dir = a.sure && !b.sure ? "out" : b.sure && !a.sure ? "in" : undefined;
    else if (a) dir = "out";
    else if (b) dir = "in";
    const amt = dir === "out" ? a : dir === "in" ? b : undefined;
    if (!dir || !amt || amt.amount <= 0) {
      cur.errors.push(`${no} 行目: ${a && b ? "お支払とお預りの両方の欄が金額に見えるため、入金か出金か決められません" : "お支払・お預りの欄に金額がありません"}`);
      return;
    }
    const name = (dir === "out" ? middle.slice(1) : middle.slice(0, -1)).join(",").trim();
    cur.lines.push({
      date,
      dir,
      amount: amt.amount,
      description: (f[3] || name).slice(0, 200),
      ...(name && name !== f[3] ? { payer: name.slice(0, 80) } : {}),
      balance: balance.amount,
      row: no,
    });
  });
  const out = blocks.map((b, bi): ParsedStatement => {
    const who = blocks.length > 1 ? `${accountText(b.account)}: ` : "";
    const ord = chainOrder(b.lines);
    const lines = ord.lines;
    if (ord.breaks.length) {
      // 向きを逆にすればつながる行は、欄の読み違い (向き) として知らせる
      const flipped = ord.breaks.filter((i) => (lines[i - 1].balance ?? 0) - signedOf(lines[i]) === lines[i].balance);
      if (flipped.length) b.errors.push(`${who}入出金の向きが残高と合わない行があります: ${flipped.slice(0, 5).map((i) => `${lines[i].row} 行目 (${mdText(lines[i].date)} ${lines[i].dir === "in" ? "お預り" : "お支払"} ${yenText(lines[i].amount)})`).join("、")}`);
      const rest = ord.breaks.filter((i) => !flipped.includes(i));
      if (rest.length) b.errors.push(`${who}残高がつながらない行があります: ${breakText(lines, rest, (l) => `${l.row} 行目`)}。抜けている行がないか確かめてください`);
    }
    const sumOut = lines.filter((l) => l.dir === "out").reduce((a, l) => a + l.amount, 0);
    const sumIn = lines.filter((l) => l.dir === "in").reduce((a, l) => a + l.amount, 0);
    if (!b.stated) b.warnings.push(`${who}合計の行 (区分 8) がありません。ファイルが途中で切れていないか確かめてください`);
    else if ((b.stated.out !== undefined && b.stated.out !== sumOut) || (b.stated.in !== undefined && b.stated.in !== sumIn))
      b.errors.push(`${who}合計の行 (お支払 ${yenText(b.stated.out ?? 0)}・お預り ${yenText(b.stated.in ?? 0)}) と、明細の合計 (お支払 ${yenText(sumOut)}・お預り ${yenText(sumIn)}) が合いません`);
    if (!lines.length && !b.errors.length) b.warnings.push(`${who}明細の行がありません`);
    if (b.asOf && lines.some((l) => l.date > b.asOf!)) b.warnings.push(`${who}照会日 (${b.asOf}) より後の日付の明細があります`);
    const dates = lines.map((l) => l.date).sort();
    const first = lines[0];
    return {
      format: "table",
      reader: "record_csv",
      ...(blocks.length > 1 ? { part: `${bi + 1} 件目の口座` } : {}),
      account: b.account,
      ...(dates.length ? { from: dates[0], to: dates[dates.length - 1] } : {}),
      ...(first?.balance !== undefined ? { opening: first.balance - signedOf(first) } : {}),
      lines,
      errors: b.errors,
      warnings: b.warnings,
    };
  });
  if (!out.length) return [{ format: "table", reader: "record_csv", lines: [], errors: orphan.length ? orphan : ["口座の行 (区分 1) が見つかりません"], warnings: [] }];
  if (orphan.length) out[0].errors.unshift(...orphan);
  return out;
}

/* ---------------- 入口 ---------------- */

/**
 * ファイルを読む。全銀協の形式・区分つきの CSV (肥後銀行) でなければ表として読む (シートごと。明細の見出しのあるシートだけ)。
 * 読めなかったときは errors を 1 つ持つ 1 件を返す
 */
export function parseBankFile(name: string, bytes: Uint8Array, opts: { refDate: string }): ParsedStatement[] {
  if (looksZengin(bytes) || /\.(dat|zen|fb)$/i.test(name)) return parseZengin(bytes, opts.refDate);
  const tables = readStatementFile(name, Buffer.from(bytes));
  if (tables.length === 1 && !tables[0].sheet && looksRecordCsv(tables[0].rows)) return recordCsvStatements(tables[0].rows);
  const out: ParsedStatement[] = [];
  for (const t of tables) {
    const st = tableStatement(t.rows, t.sheet, opts.refDate);
    if (st && (st.lines.length || st.errors.length)) out.push(st);
  }
  if (!out.length) {
    const head = tables[0]?.rows.slice(0, 5).map((r) => r.filter(Boolean).join(" / ")).filter(Boolean).join(" | ") ?? "";
    return [{ format: "table", lines: [], errors: [`入出金明細の見出し (日付・お引出し・お預入れ など) が見つかりません${head ? ` (先頭: ${head.slice(0, 120)})` : ""}。銀行の画面で CSV か全銀協の形式で保存したファイルを選んでください`], warnings: [] }];
  }
  return out;
}

/** 摘要の書き方をそろえる (同じ明細の印のため) */
export const descKey = (s: string | undefined) => headKey(s).toUpperCase();

/**
 * 同じ明細を 2 回取り込まない印: 日付・入出金・金額・摘要・振込依頼人名・残高 + 同じ内容の行の何番目か (同じ日に同じ人から同じ額が 2 回など)
 */
export function lineFingerprints(lines: Pick<ParsedLine, "date" | "dir" | "amount" | "description" | "payer" | "balance">[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = [l.date, l.dir, l.amount, descKey(l.description), descKey(l.payer), l.balance ?? ""].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return rowFingerprint([base, n]);
  });
}

/** 口座の照合: 全銀協のヘッダーの口座と登録した口座が違うときの理由 (同じなら undefined。どちらかに書いていない項目は比べない) */
export function accountMismatch(acc: ParsedAccount | undefined, reg: { bankCode?: string; branchCode?: string; last4?: string }): string | undefined {
  if (!acc) return undefined;
  if (reg.bankCode && acc.bankCode && reg.bankCode !== acc.bankCode) return `銀行コードが違います (ファイル ${acc.bankCode})`;
  if (reg.branchCode && acc.branchCode && reg.branchCode !== acc.branchCode) return `支店コードが違います (ファイル ${acc.branchCode})`;
  if (reg.last4 && acc.last4 && reg.last4 !== acc.last4) return `口座番号の下 4 桁が違います (ファイル ****${acc.last4})`;
  return undefined;
}

/* ---------------- 共通: 残高のつながり ---------------- */

type ChainRow = { dir: BankDir; amount: number; balance?: number };
const signedOf = (l: ChainRow) => (l.dir === "in" ? l.amount : -l.amount);
const yenText = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const mdText = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 残高がつながらない行 (前の行の残高 ± その行の金額 ≠ その行の残高) の番号。残高のない行は比べない */
export function chainBreaks(lines: ChainRow[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1];
    const b = lines[i];
    if (a.balance === undefined || b.balance === undefined) continue;
    if (a.balance + signedOf(b) !== b.balance) out.push(i);
  }
  return out;
}

/** 印字の順で残高がつながらず、逆の順 (新しい順に並んだ明細) ならつながるときは、古い順に並べ直す */
function chainOrder<T extends ChainRow>(lines: T[]): { lines: T[]; breaks: number[] } {
  const fwd = chainBreaks(lines);
  if (!fwd.length || lines.length < 2) return { lines, breaks: fwd };
  const rev = [...lines].reverse();
  return chainBreaks(rev).length ? { lines, breaks: fwd } : { lines: rev, breaks: [] };
}

/** 残高がつながらない行の説明 (どの行が・計算ではいくらか) */
function breakText<T extends ChainRow & { date: string }>(lines: T[], breaks: number[], label: (l: T, i: number) => string): string {
  const list = breaks.slice(0, 5).map((i) => {
    const l = lines[i];
    return `${label(l, i)} (${mdText(l.date)} ${l.dir === "in" ? "入金" : "出金"} ${yenText(l.amount)}・残高 ${yenText(l.balance ?? 0)}。前の行の残高からの計算では ${yenText((lines[i - 1].balance ?? 0) + signedOf(l))})`;
  });
  return `${list.join("、")}${breaks.length > 5 ? ` ほか ${breaks.length - 5} か所` : ""}`;
}

/* ---------------- 3. 文字のある PDF (表計算から保存した明細表など) ---------------- */

/** pdftotext -tsv の 1 単語 (位置は pt。y は上から) */
export interface PdfWord {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

/** pdftotext -tsv の出力を単語の並びにする (level 1 = ページ・level 5 = 単語) */
export function parsePdfTsv(tsv: string): { pages: number; words: PdfWord[] } {
  const words: PdfWord[] = [];
  let pages = 0;
  for (const raw of tsv.split("\n")) {
    const f = raw.replace(/\r$/, "").split("\t");
    if (f.length < 12 || !/^\d+$/.test(f[0])) continue;
    const level = Number(f[0]);
    const page = Number(f[1]);
    if (level === 1) {
      pages = Math.max(pages, page);
      continue;
    }
    if (level !== 5) continue;
    const [x, y, w, h] = f.slice(6, 10).map(Number);
    const text = f.slice(11).join(" ").trim();
    if (!text || ![x, y, w, h].every(Number.isFinite) || h <= 0) continue;
    words.push({ page, x, y, w, h, text });
  }
  return { pages, words };
}

interface PdfLine {
  page: number;
  top: number;
  bottom: number;
  h: number;
  /** 左から順 */
  words: PdfWord[];
}

interface PdfCell {
  text: string;
  x: number;
  right: number;
}

interface PdfLayout {
  cells: PdfCell[];
  roles: (Col | undefined)[];
  h: number;
}

const NUMERIC_ROLES: Col[] = ["out", "in", "amount", "balance"];
const nfkc = (s: string) => s.normalize("NFKC");
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/** 単語を行にまとめる (同じページで、高さの中心が近い単語) */
function pdfLines(words: PdfWord[]): PdfLine[] {
  const sorted = [...words].sort((a, b) => a.page - b.page || a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  const out: (PdfLine & { c: number })[] = [];
  for (const w of sorted) {
    const c = w.y + w.h / 2;
    const cur = out[out.length - 1];
    if (cur && cur.page === w.page && Math.abs(c - cur.c) <= 0.45 * Math.max(w.h, cur.h)) {
      cur.words.push(w);
      cur.top = Math.min(cur.top, w.y);
      cur.bottom = Math.max(cur.bottom, w.y + w.h);
      continue;
    }
    out.push({ page: w.page, top: w.y, bottom: w.y + w.h, h: w.h, words: [w], c });
  }
  for (const l of out) {
    l.words.sort((a, b) => a.x - b.x);
    l.h = median(l.words.map((w) => w.h));
  }
  return out;
}

/** 近い単語をつなぐ (見出しの「お 支 払 額」のように 1 字ずつ離して書いた言葉) */
function pdfCells(words: PdfWord[], gap: number): PdfCell[] {
  const cells: PdfCell[] = [];
  for (const w of words) {
    const last = cells[cells.length - 1];
    if (last && w.x - last.right <= gap) {
      last.text += w.text;
      last.right = Math.max(last.right, w.x + w.w);
    } else cells.push({ text: w.text, x: w.x, right: w.x + w.w });
  }
  return cells;
}

/** 明細の見出しの行か (つなぐ幅を変えて、見出しの言葉が見つかるか試す) */
function headerLayout(line: PdfLine): PdfLayout | undefined {
  if (line.words.length < 2) return undefined;
  for (const t of [2, 1.2, 0.6]) {
    const cells = pdfCells(line.words, t * line.h);
    if (cells.length < 2) continue;
    const found = findStatementColumns([cells.map((c) => c.text)], 1);
    if (!found) continue;
    const roles: (Col | undefined)[] = cells.map(() => undefined);
    for (const [k, i] of Object.entries(found.cols) as [Col, number][]) roles[i] = k;
    return { cells, roles, h: line.h };
  }
  return undefined;
}

/** [lo, hi] の中で、どの単語にも重ならない区間 */
function freeGaps(lo: number, hi: number, spans: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let at = lo;
  for (const [s, e] of spans) {
    if (e <= at) continue;
    if (s >= hi) break;
    if (s > at) out.push([at, Math.min(s, hi)]);
    at = Math.max(at, e);
    if (at >= hi) break;
  }
  if (at < hi) out.push([at, hi]);
  return out;
}

/**
 * 列の境目 (隣り合う見出しの間)。境目は明細の文字に重ならない所に置く (表計算のセルの中身はセルの境目をまたがないため):
 * 右の列が金額 (右寄せ) なら、見出しの間の空きのうち一番右 / 文字 (左寄せ) なら、ある程度の幅の空きのうち一番左
 * (摘要の文字は見出しより左から始まり、金額は見出しより右まではみ出すことがある)
 */
function columnBounds(layout: PdfLayout, words: PdfWord[]): number[] {
  const spans = words.map((w) => [w.x, w.x + w.w] as [number, number]).sort((a, b) => a[0] - b[0]);
  const { cells, roles, h } = layout;
  const out: number[] = [];
  for (let i = 0; i + 1 < cells.length; i++) {
    const a = cells[i];
    const b = cells[i + 1];
    let at: number;
    if (b.x <= a.right) at = (a.x + a.right + b.x + b.right) / 4;
    else {
      const gaps = freeGaps(a.right, b.x, spans);
      const wide = (min: number) => (g: [number, number]) => g[1] - g[0] >= min;
      const next = roles[i + 1];
      const numeric = next !== undefined && NUMERIC_ROLES.includes(next);
      const pick = (numeric ? [...gaps].reverse().find(wide(0.3 * h)) : gaps.find(wide(1.2 * h))) ?? [...gaps].sort((x, y) => y[1] - y[0] - (x[1] - x[0]))[0];
      at = pick ? (pick[0] + pick[1]) / 2 : (a.right + b.x) / 2;
    }
    out.push(Math.max(at, out[out.length - 1] ?? -Infinity));
  }
  return out;
}

const columnOf = (w: PdfWord, bounds: number[]) => {
  const c = w.x + w.w / 2;
  let i = 0;
  while (i < bounds.length && c >= bounds[i]) i += 1;
  return i;
};

const DATE_TOKEN = /^(\d{4}[/.\-年]\d{1,2}[/.\-月]\d{1,2}日?|(令和|平成|[RH])(\d{1,2}|元)[/.\-年]\d{1,2}[/.\-月]\d{1,2}日?|\d{1,2}[/\-]\d{1,2}|\d{1,2}月\d{1,2}日)$/i;

/** 明細の行か (日付の列のあたりに日付がある) */
function lineHasDate(line: PdfLine, layout: PdfLayout, refDate: string): boolean {
  const di = layout.roles.indexOf("date");
  const cells = layout.cells;
  const limit = di < 0 ? Infinity : di + 1 < cells.length ? (cells[di].right + cells[di + 1].x) / 2 : cells[di].right + 4 * layout.h;
  const zone = line.words.filter((w) => w.x + w.w / 2 < limit).slice(0, 3);
  if (!zone.length) return false;
  const tries = [zone[0].text, zone.slice(0, 2).map((w) => w.text).join(""), zone.map((w) => w.text).join("")];
  return tries.some((t) => {
    const s = nfkc(t).replace(/\s/g, "");
    return DATE_TOKEN.test(s) && Boolean(parseDate(s, { refDate }));
  });
}

/** 合計の行 (お取引合計額 など。小計・ページの計は別) */
const isTotalLine = (line: PdfLine) => {
  const t = nfkc(line.words.map((w) => w.text).join("")).replace(/[\s*＊]/g, "");
  return /合計/.test(t) && !/小計|頁計|ページ計/.test(t);
};

const INFO_LABELS: ["branchCode" | "branchName" | "number" | "type" | "holder" | "bankName", RegExp][] = [
  ["branchCode", /^(店番号|店番|支店番号|店舗番号|支店コード|店コード)[:：]?/],
  ["branchName", /^(お取引店|お取扱店|取扱店|取引店|支店名|支店)[:：]?/],
  ["number", /^口座番号[:：]?/],
  ["type", /^(預金種目|預金種類|預金科目|科目|種目)[:：]?/],
  ["holder", /^(口座名義人|口座名義|名義人|名義)[:：]?/],
  ["bankName", /^(金融機関名|金融機関|銀行名)[:：]?/],
];
const isInfoLabel = (t: string) => INFO_LABELS.some(([, re]) => re.test(t) && t.replace(re, "") === "");
const BANK_WORD = /(銀行|信用金庫|信用組合|労働金庫|中央金庫|農業協同組合|信金|ゆうちょ)/;

/** 口座の種類の言葉 → 種類 */
export function accountTypeOf(text: string | undefined): BankAccountType | undefined {
  const t = nfkc(text ?? "");
  if (!t.trim()) return undefined;
  if (/当座/.test(t)) return "current";
  if (/貯蓄/.test(t)) return "savings";
  if (/普通|総合/.test(t)) return "ordinary";
  return "other";
}

interface PdfAccountInfo {
  account: ParsedAccount;
  from?: string;
  to?: string;
}

const PERIOD_DATE = "(\\d{4}年\\d{1,2}月\\d{1,2}日|\\d{4}[/.\\-]\\d{1,2}[/.\\-]\\d{1,2})";
const PERIOD = new RegExp(`${PERIOD_DATE}(?:から|～|〜|~|－)${PERIOD_DATE}`);

/** 見出しの上の口座の欄 (銀行名・店番号・支店・口座番号 (下 4 桁)・科目・名義) と期間 */
function pdfAccountInfo(lines: PdfLine[], refDate: string): PdfAccountInfo {
  const account: ParsedAccount = {};
  let typeText: string | undefined;
  const rows = lines.map((l) => ({ l, cells: pdfCells(l.words, 1.2 * l.h).map((c) => ({ ...c, t: nfkc(c.text).replace(/\s/g, "") })) }));
  rows.forEach(({ l, cells }, ri) => {
    cells.forEach((c, ci) => {
      for (const [key, re] of INFO_LABELS) {
        const m = re.exec(c.t);
        if (!m) continue;
        let v = c.t.slice(m[0].length);
        const next = cells[ci + 1];
        if (!v && next && !isInfoLabel(next.t) && next.x - c.right < 6 * l.h) v = next.t;
        const below = rows[ri + 1];
        if (!v && below && below.l.page === l.page && below.l.top - l.bottom < 2.5 * l.h) {
          const hit = below.cells.find((d) => d.right >= c.x - l.h && d.x <= c.right + l.h && !isInfoLabel(d.t));
          if (hit) v = hit.t;
        }
        if (!v) break;
        const digits = v.replace(/\D/g, "");
        if (key === "branchCode" && /^\d{3}$/.test(digits)) account.branchCode ??= digits;
        if (key === "branchName") account.branchName ??= v.slice(0, 40);
        if (key === "number" && digits.length >= 4) account.last4 ??= digits.slice(-4);
        if (key === "type") typeText ??= v;
        if (key === "holder") account.holder ??= v.slice(0, 60);
        if (key === "bankName") account.bankName ??= v.slice(0, 40);
        break;
      }
    });
  });
  const all = rows.flatMap((r) => r.cells);
  if (!account.bankName) {
    const hit = all.find((c) => BANK_WORD.test(c.t) && !/様|御中/.test(c.t) && !isInfoLabel(c.t));
    if (hit) account.bankName = hit.t.replace(/株式会社|\(株\)/g, "").slice(0, 40);
  }
  typeText ??= all.find((c) => /(普通|当座|貯蓄)預金/.test(c.t))?.t;
  const type = typeText ? accountTypeOf(typeText) : undefined;
  if (type) account.type = type;
  const joined = nfkc(lines.map((l) => l.words.map((w) => w.text).join("")).join("")).replace(/\s/g, "");
  const p = PERIOD.exec(joined);
  const from = p ? parseDate(p[1], { refDate }) : undefined;
  const to = p ? parseDate(p[2], { refDate }) : undefined;
  return { account, ...(from && to && from <= to ? { from, to } : {}) };
}

const hasAccountInfo = (a: ParsedAccount | undefined) => Boolean(a && (a.last4 || a.bankCode || a.branchCode || a.bankName || a.branchName));

/** 表の見出しの名前 (位置で読み取った値を、表 (1.) と同じ決まりで読むため) */
const PDF_HEAD: Col[] = ["date", "valueDate", "description", "payer", "dirCol", "out", "in", "amount", "balance", "memo"];
const PDF_HEAD_TEXT: Record<Col, string> = { date: "日付", valueDate: "起算日", description: "摘要", payer: "振込依頼人名", dirCol: "入出金区分", out: "お引出し", in: "お預入れ", amount: "金額", balance: "残高", memo: "メモ" };

/**
 * 文字のある PDF の単語 → 明細 (口座ごと)。見出しの行がなければ空の配列 (呼ぶ側が AI の読み取りに回すか断る)。
 * - 見出し: 「年月日・摘要・お支払額・ご入金額・残高」などの行 (ページごとに繰り返してもよい。ないページは前の見出しの列)
 * - 明細の行: 日付の列に日付のある行。すぐ下の日付のない行は続き (摘要の下のカナ = 振込依頼人名・支払先)
 * - 合計の行 (お取引合計額) は明細にせず、明細の合計と比べる。残高がつながらなければ誤り (列の読み違いを取り込まない)
 * - 見出しの上の口座の欄で口座 (下 4 桁) が変われば、別の口座の明細にする
 */
export function pdfTextStatements(words: PdfWord[], opts: { refDate: string }): ParsedStatement[] {
  interface Rec {
    page: number;
    no: number;
    lines: PdfLine[];
  }
  interface Seg {
    layout: PdfLayout;
    page: number;
    recs: Rec[];
    totals: PdfLine[];
  }
  interface Build {
    info: PdfAccountInfo;
    segs: Seg[];
  }
  const builds: Build[] = [];
  let build: Build | undefined;
  let layout: PdfLayout | undefined;
  let seg: Seg | undefined;
  let pending: PdfLine[] = [];
  let ended = false;
  let last: Rec | undefined;
  const perPage = new Map<number, number>();
  const segFor = (page: number) => {
    if (!seg || seg.page !== page) {
      seg = { layout: layout!, page, recs: [], totals: [] };
      build!.segs.push(seg);
    }
    return seg;
  };
  for (const line of pdfLines(words)) {
    // 表の途中でページが変わったら、前のページの下の書き込みは捨てる
    if (layout && !ended && pending.length && pending[0].page !== line.page) pending = [];
    const head = headerLayout(line);
    if (head) {
      const info = pdfAccountInfo(pending, opts.refDate);
      const a = info.account;
      const b = build?.info.account;
      const other = Boolean(b && ((a.last4 && b.last4 && a.last4 !== b.last4) || (a.branchCode && b.branchCode && a.branchCode !== b.branchCode)));
      if (!build || other) {
        build = { info, segs: [] };
        builds.push(build);
      } else {
        build.info.account = { ...a, ...build.info.account };
        if (!build.info.from && info.from) Object.assign(build.info, { from: info.from, to: info.to });
      }
      layout = head;
      seg = undefined;
      pending = [];
      ended = false;
      last = undefined;
      continue;
    }
    if (!layout || !build || ended) {
      pending.push(line);
      continue;
    }
    if (isTotalLine(line)) {
      segFor(line.page).totals.push(line);
      ended = true;
      pending = [];
      last = undefined;
      continue;
    }
    if (lineHasDate(line, layout, opts.refDate)) {
      const no = (perPage.get(line.page) ?? 0) + 1;
      perPage.set(line.page, no);
      last = { page: line.page, no, lines: [line] };
      segFor(line.page).recs.push(last);
      continue;
    }
    const prev = last?.lines[last.lines.length - 1];
    if (last && prev && prev.page === line.page && line.top - prev.bottom <= Math.max(prev.h, line.h) && last.lines.length < 4) {
      last.lines.push(line);
      continue;
    }
    pending.push(line);
  }

  const out: ParsedStatement[] = [];
  builds.forEach((b, bi) => {
    const rows: string[][] = [PDF_HEAD.map((k) => PDF_HEAD_TEXT[k])];
    const labels: string[] = ["見出し"];
    const stated: { out?: number; in?: number } = {};
    let totalLines = 0;
    for (const s of b.segs) {
      const data = s.recs.flatMap((r) => r.lines.flatMap((l) => l.words));
      const bounds = columnBounds(s.layout, data);
      const hasPayer = s.layout.roles.includes("payer");
      for (const r of s.recs) {
        const row = PDF_HEAD.map(() => "");
        r.lines.forEach((l, li) => {
          for (const w of l.words) {
            let role = s.layout.roles[columnOf(w, bounds)];
            if (!role) continue;
            // 2 行目の摘要の欄 = 振込依頼人名・支払先 (摘要の列が別にないとき)
            if (li > 0 && role === "description" && !hasPayer && row[PDF_HEAD.indexOf("description")]) role = "payer";
            const i = PDF_HEAD.indexOf(role);
            row[i] = row[i] ? `${row[i]} ${w.text}` : w.text;
          }
        });
        rows.push(row);
        labels.push(`${r.page} ページ ${r.no} 行目`);
      }
      for (const t of s.totals) {
        totalLines += 1;
        for (const w of t.words) {
          const role = s.layout.roles[columnOf(w, bounds)];
          const v = /\d/.test(w.text) ? parseYen(w.text) : undefined;
          if (v === undefined) continue;
          if (role === "out") stated.out = Math.abs(v);
          if (role === "in") stated.in = Math.abs(v);
        }
      }
    }
    if (rows.length < 2) return;
    const st = tableStatement(rows, builds.length > 1 ? `${bi + 1} 件目の口座` : undefined, b.info.to ?? opts.refDate, (r) => labels[r] ?? `${r + 1} 行目`);
    if (!st) return;
    const labelOf = (l: ParsedLine) => labels[l.row - 1] ?? `${l.row} 行目`;
    const ord = chainOrder(st.lines);
    st.lines = ord.lines;
    const who = builds.length > 1 && hasAccountInfo(b.info.account) ? `${accountText(b.info.account)}: ` : "";
    if (ord.breaks.length) st.errors.push(`${who}残高がつながらない行があります: ${breakText(st.lines, ord.breaks, labelOf)}。列の読み取りが合っていない可能性があります`);
    if (totalLines === 1) {
      const sumOut = st.lines.filter((l) => l.dir === "out").reduce((a, l) => a + l.amount, 0);
      const sumIn = st.lines.filter((l) => l.dir === "in").reduce((a, l) => a + l.amount, 0);
      if ((stated.out !== undefined && stated.out !== sumOut) || (stated.in !== undefined && stated.in !== sumIn))
        st.errors.push(`${who}合計の行 (お支払 ${yenText(stated.out ?? 0)}・ご入金 ${yenText(stated.in ?? 0)}) と、読み取った明細の合計 (お支払 ${yenText(sumOut)}・ご入金 ${yenText(sumIn)}) が合いません`);
    }
    if (hasAccountInfo(b.info.account) || b.info.account.type) st.account = b.info.account;
    if (b.info.from && b.info.to) Object.assign(st, { from: b.info.from, to: b.info.to });
    const first = st.lines[0];
    if (first?.balance !== undefined) st.opening = first.balance - signedOf(first);
    out.push(st);
  });
  return out;
}

/* ---------------- 4. AI の読み取り (文字の読めない PDF・写真) の確かめ ---------------- */

/** AI が読んだ明細の 1 行 (書いてあるとおり。計算しない) */
export interface AiBankRow {
  date: string;
  time: string;
  content: string;
  counterparty: string;
  withdrawal: number | null;
  deposit: number | null;
  balance: number | null;
}

/** AI が読んだ 1 つのまとまり (照会口座の欄から始まる口座の明細。ページの先頭は前のページからの続きのことがある) */
export interface AiBankSection {
  continued: boolean;
  bankName: string;
  branchName: string;
  accountType: string;
  accountNumber: string;
  holder: string;
  periodFrom: string;
  periodTo: string;
  statedCount: number | null;
  statedOutTotal: number | null;
  statedInTotal: number | null;
  rows: AiBankRow[];
}

export interface AiBankPage {
  page: number;
  sections: AiBankSection[];
  note: string;
}

/** AI の答えを整える (形の合わない値は空・null にする。金額は正の整数) */
export function cleanAiBankPage(raw: unknown, page: number): AiBankPage {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" ? nfkc(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
  const num = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : null;
    if (typeof v === "string") return parseYen(v) ?? null;
    return null;
  };
  const abs = (v: number | null) => (v === null ? null : Math.abs(v));
  const sections = Array.isArray(o.sections) ? o.sections : [];
  return {
    page,
    note: str(o.note, 300),
    sections: sections.slice(0, 20).map((x) => {
      const s = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
      const rows = Array.isArray(s.rows) ? s.rows : [];
      const count = num(s.statedCount);
      return {
        continued: s.continued === true,
        bankName: str(s.bankName, 40),
        branchName: str(s.branchName, 40),
        accountType: str(s.accountType, 20),
        accountNumber: str(s.accountNumber, 30),
        holder: str(s.holder, 60),
        periodFrom: str(s.periodFrom, 20),
        periodTo: str(s.periodTo, 20),
        statedCount: count !== null && count >= 0 ? count : null,
        statedOutTotal: abs(num(s.statedOutTotal)),
        statedInTotal: abs(num(s.statedInTotal)),
        rows: rows.slice(0, 400).map((y) => {
          const r = (y && typeof y === "object" ? y : {}) as Record<string, unknown>;
          return { date: str(r.date, 30), time: str(r.time, 10), content: str(r.content, 120), counterparty: str(r.counterparty, 80), withdrawal: abs(num(r.withdrawal)), deposit: abs(num(r.deposit)), balance: num(r.balance) };
        }),
      };
    }),
  };
}

function aiAccount(s: AiBankSection): ParsedAccount {
  const digits = s.accountNumber.replace(/\D/g, "");
  const type = accountTypeOf(s.accountType);
  return {
    ...(s.bankName ? { bankName: s.bankName } : {}),
    ...(s.branchName ? { branchName: s.branchName } : {}),
    ...(type ? { type } : {}),
    ...(digits.length >= 4 ? { last4: digits.slice(-4) } : {}),
    ...(s.holder ? { holder: s.holder } : {}),
  };
}

const sameAccountInfo = (a: ParsedAccount, b: ParsedAccount) => (a.last4 && b.last4 ? a.last4 === b.last4 && nameRel(a.bankName, b.bankName) !== "diff" : nameRel(a.bankName, b.bankName) !== "diff" && nameRel(a.branchName, b.branchName) !== "diff");

/**
 * AI が読んだページ → 口座ごとの明細。AI は書いてあることを読むだけで、ここで確かめる:
 * - どの行も 日付・お支払かお預りのどちらか 1 つ・残高 が読めていること
 * - 残高のつながり (前の行の残高 ± 金額 = その行の残高。新しい順の明細は並べ直す。最初の行の前の残高 = 残高 − 入金 + 出金)
 * - 照会件数 = 行の数、お支払金額合計・お預り金額合計 = 読み取った出金・入金の合計 (書いてあるとき)
 * 合わなければ errors に行を書く (取り込まない)
 */
export function aiBankStatements(pages: AiBankPage[], refDate: string): ParsedStatement[] {
  interface Block {
    head: AiBankSection;
    account: ParsedAccount;
    rows: { page: number; no: number; r: AiBankRow }[];
    count: number | null;
    out: number | null;
    in: number | null;
  }
  const blocks: Block[] = [];
  let cur: Block | undefined;
  for (const p of [...pages].sort((a, b) => a.page - b.page)) {
    let no = 0;
    for (const s of p.sections) {
      const acc = aiAccount(s);
      const has = hasAccountInfo(acc);
      if (!cur || (has && !sameAccountInfo(cur.account, acc))) {
        cur = { head: s, account: acc, rows: [], count: null, out: null, in: null };
        blocks.push(cur);
      } else if (has) {
        cur.account = { ...acc, ...cur.account };
        if (!cur.head.periodFrom && s.periodFrom) cur.head = { ...cur.head, periodFrom: s.periodFrom, periodTo: s.periodTo };
      }
      cur.count ??= s.statedCount;
      cur.out ??= s.statedOutTotal;
      cur.in ??= s.statedInTotal;
      for (const r of s.rows) {
        no += 1;
        cur.rows.push({ page: p.page, no, r });
      }
    }
  }
  return blocks.map((b, bi) => {
    const from = parseDate(b.head.periodFrom, { refDate });
    const to = parseDate(b.head.periodTo, { refDate });
    const ref = to ?? refDate;
    const errors: string[] = [];
    const warnings: string[] = [];
    const who = blocks.length > 1 ? `${hasAccountInfo(b.account) ? accountText(b.account) : `${bi + 1} 件目の口座`}: ` : "";
    const bad: string[] = [];
    const lines: ParsedLine[] = [];
    const labelOf = new Map<ParsedLine, string>();
    for (const { page, no, r } of b.rows) {
      const label = `${page} ページ ${no} 行目`;
      const date = parseDate(r.date, { refDate: ref });
      const w = r.withdrawal && r.withdrawal > 0 ? r.withdrawal : 0;
      const d = r.deposit && r.deposit > 0 ? r.deposit : 0;
      if (!date) bad.push(`${label} (日付「${r.date || "空欄"}」)`);
      else if (w > 0 && d > 0) bad.push(`${label} (お支払とお預りの両方に金額)`);
      else if (!w && !d) bad.push(`${label} (金額が読めません)`);
      else if (r.balance === null) bad.push(`${label} (残高が読めません)`);
      else {
        const desc = r.content || r.counterparty;
        const line: ParsedLine = { date, dir: d ? "in" : "out", amount: d || w, description: desc.slice(0, 200), ...(r.counterparty && r.counterparty !== desc ? { payer: r.counterparty.slice(0, 80) } : {}), balance: r.balance, row: lines.length + 1 };
        lines.push(line);
        labelOf.set(line, label);
      }
    }
    if (bad.length) errors.push(`${who}読み取れない行があります: ${bad.slice(0, 5).join("、")}${bad.length > 5 ? ` ほか ${bad.length - 5} 行` : ""}`);
    let ordered = lines;
    if (!bad.length) {
      const ord = chainOrder(lines);
      ordered = ord.lines;
      if (ord.breaks.length) errors.push(`${who}残高がつながらない行があります: ${breakText(ordered, ord.breaks, (l) => labelOf.get(l) ?? `${l.row} 行目`)}`);
    }
    if (b.count !== null && b.count !== b.rows.length) errors.push(`${who}照会件数 (${b.count} 件) と、読み取った明細 (${b.rows.length} 行) が合いません`);
    const sumOut = lines.filter((l) => l.dir === "out").reduce((a, l) => a + l.amount, 0);
    const sumIn = lines.filter((l) => l.dir === "in").reduce((a, l) => a + l.amount, 0);
    if (!bad.length && b.out !== null && b.out !== sumOut) errors.push(`${who}お支払金額合計 (${yenText(b.out)}) と、読み取った出金の合計 (${yenText(sumOut)}) が合いません`);
    if (!bad.length && b.in !== null && b.in !== sumIn) errors.push(`${who}お預り金額合計 (${yenText(b.in)}) と、読み取った入金の合計 (${yenText(sumIn)}) が合いません`);
    if (!b.rows.length) warnings.push(`${who}明細の行がありません`);
    const dates = ordered.map((l) => l.date).sort();
    const first = ordered[0];
    return {
      format: "table" as const,
      ...(blocks.length > 1 ? { part: `${bi + 1} 件目の口座` } : {}),
      ...(hasAccountInfo(b.account) || b.account.type ? { account: b.account } : {}),
      from: from && to && from <= to ? from : dates[0],
      to: from && to && from <= to ? to : dates[dates.length - 1],
      ...(first?.balance !== undefined ? { opening: first.balance - signedOf(first) } : {}),
      lines: ordered,
      errors,
      warnings,
    };
  });
}

/* ---------------- 口座の振り分け (1 つのファイルに複数の口座) ---------------- */

const BANK_ALIASES: [RegExp, string][] = [
  [/商工組合中央金庫/g, "商工中金"],
  [/ゆうちょ銀行/g, "ゆうちょ"],
  [/信用金庫/g, "信金"],
];

/** 銀行・支店の名前の比べ方: 同じ / 違う / 比べられない (片方だけ漢字 = 全銀協のカナと登録の漢字など) */
function nameRel(a: string | undefined, b: string | undefined): "same" | "diff" | undefined {
  if (!a || !b) return undefined;
  const key = (s: string) => {
    let t = nfkc(s).replace(/[\s　]/g, "").replace(/株式会社|\(株\)/g, "");
    for (const [re, to] of BANK_ALIASES) t = t.replace(re, to);
    return t.replace(/(支店|営業部|出張所)$/, "");
  };
  const ka = key(a);
  const kb = key(b);
  if (!ka || !kb) return undefined;
  const kanji = (s: string) => /[一-鿿]/.test(s);
  if (kanji(ka) !== kanji(kb)) return undefined;
  if (ka === kb || (Math.min(ka.length, kb.length) >= 2 && (ka.includes(kb) || kb.includes(ka)))) return "same";
  return "diff";
}

/** ファイルの口座の書き方 (知らせ): 銀行・支店・****1234 */
export function accountText(acc: ParsedAccount | undefined): string {
  if (!acc) return "口座の情報なし";
  const parts = [acc.bankName ?? (acc.bankCode ? `銀行コード ${acc.bankCode}` : ""), acc.branchName ?? (acc.branchCode ? `店番号 ${acc.branchCode}` : ""), acc.last4 ? `****${acc.last4}` : ""].filter(Boolean);
  return parts.length ? parts.join("・") : "口座の情報なし";
}

export type RouteAccount = Pick<BankAccount, "id" | "bank" | "branch" | "type" | "last4" | "bankCode" | "branchCode" | "active">;

/** ファイルの口座と登録した口座が合うか: conflict = 違う口座 / score = 合う度合い (下 4 桁 4・銀行コード 2・支店コード 2・名前 1) */
export function accountFit(acc: ParsedAccount, reg: RouteAccount): { conflict: boolean; score: number } {
  const hard = (a?: string, b?: string) => Boolean(a && b && a !== b);
  if (hard(acc.bankCode, reg.bankCode) || hard(acc.branchCode, reg.branchCode) || hard(acc.last4, reg.last4)) return { conflict: true, score: 0 };
  let score = 0;
  let soft = 0;
  const last4 = Boolean(acc.last4 && acc.last4 === reg.last4);
  if (last4) score += 4;
  if (acc.bankCode && acc.bankCode === reg.bankCode) score += 2;
  if (acc.branchCode && acc.branchCode === reg.branchCode) score += 2;
  const strong = last4 || Boolean(acc.bankCode && acc.branchCode && acc.bankCode === reg.bankCode && acc.branchCode === reg.branchCode);
  for (const r of [nameRel(acc.bankName, reg.bank), nameRel(acc.branchName, reg.branch)]) {
    if (r === "same") score += 1;
    if (r === "diff") soft += 1;
  }
  if (acc.type && acc.type !== "other" && reg.type && reg.type !== "other" && acc.type !== reg.type) soft += 1;
  // 名前・種類だけが違うときは、下 4 桁か銀行コード + 支店コードが合えば同じ口座の候補に残す (登録の名前の書き方の違い)
  if (soft && !strong) return { conflict: true, score: 0 };
  return { conflict: false, score: score - soft };
}

/**
 * ファイルの中の口座 (part) をどの登録した口座に取り込むか:
 * 口座の情報がない → 選んだ口座 / 合う口座のうち一番合うのが選んだ口座 → 選んだ口座 / ほかに一番合う口座が 1 つ → その口座 /
 * 合う口座がない・2 つ以上 → 誤り (取り込まない)。
 * 口座を選ばないとき (chosen なし。開発担当の bank-setup) は、ファイルの口座の情報だけで使う口座から決める (情報がなければ誤り)
 */
export function routePart(acc: ParsedAccount | undefined, chosen: RouteAccount | undefined, accounts: RouteAccount[]): { accountId: string } | { error: string } {
  if (!acc || !hasAccountInfo(acc)) return chosen ? { accountId: chosen.id } : { error: "ファイルに口座の情報 (口座番号など) がありません。取り込む口座を選んで取り込んでください" };
  const pool = [...(chosen ? [chosen] : []), ...accounts.filter((a) => a.id !== chosen?.id && a.active !== false)];
  const fits = pool.map((a) => ({ a, f: accountFit(acc, a) })).filter((x) => !x.f.conflict);
  const unregistered = `${chosen ? "選んだ口座と違う口座の明細です。" : ""}この口座 (${accountText(acc)}) は登録されていません。口座のタブで登録してから取り込んでください`;
  if (!fits.length) return { error: unregistered };
  const top = Math.max(...fits.map((x) => x.f.score));
  const best = fits.filter((x) => x.f.score === top);
  if (chosen && best.some((x) => x.a.id === chosen.id)) return { accountId: chosen.id };
  if (top <= 0) return { error: unregistered };
  if (best.length > 1) return { error: `この口座 (${accountText(acc)}) に当てはまる登録が ${best.length} つあります (${best.map((x) => `${x.a.bank}${x.a.branch ? ` ${x.a.branch}` : ""}${x.a.last4 ? ` ****${x.a.last4}` : ""}`).join("、")})。口座のタブで支店・口座番号の下 4 桁を登録してから取り込んでください` };
  return { accountId: best[0].a.id };
}
