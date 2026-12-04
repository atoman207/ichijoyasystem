import { type ColumnSpec, cell, findColumns, headKey, parseDate, parseYen, readStatementFile, rowFingerprint } from "@/lib/statements/read";
import type { BankAccountType, BankDir } from "./lines";

/**
 * 銀行の入出金明細のファイルの読み取り (経理の第 2 段階)
 * ------------------------------------------------------------
 * お預かりした明細は文字の読めない PDF だけで、インターネットバンキングの CSV の列の並びは分からないため、2 つの形を読む:
 * 1. 表 (CSV・TSV・.xlsx): 見出しの言葉で列を見分ける。日付・摘要・お引出し (出金)・お預入れ (入金)・残高。
 *    金額が 1 つの列で「入出金区分」(入金・出金 / 1・2) の列があるもの、符号つきの金額 (−は出金) も読む
 * 2. 全銀協の「入出金取引明細」の固定長 (Shift_JIS・1 件 200 バイト。1 ヘッダー・2 データ・8 トレーラー・9 エンド)。
 *    ヘッダーの銀行・支店・口座 (下 4 桁だけを返す)・取引前残高、データの照会番号・勘定日・起算日 (和暦 YYMMDD)・入払区分・取引区分・
 *    取引金額・振込依頼人名 (半角カナ)・摘要、トレーラーの件数と合計と取引後残高で確かめる
 * import は statements/read.ts と型だけ (サーバー・テストで共通)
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
  in: ["お預入れ", "お預入", "お預け入れ", "入金", "お預り金額", "預入額", "入金額", "お預入金額", "お預入れ金額", "お預り額", "預入金額", "入金金額", /^(お)?(預入|預け入れ|預り|預かり)(れ)?(金)?額?(円)?$/, /^入金(額|金額)?(円)?$/],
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

function tableStatement(rows: string[][], part: string | undefined, refDate: string): ParsedStatement | undefined {
  const found = findColumns<Col>(rows, SPEC, { required: ["date", "in", "out"], maxScan: 30 }) ?? findColumns<Col>(rows, SPEC, { required: ["date", "amount"], maxScan: 30 }) ?? findColumns<Col>(rows, SPEC, { required: ["date", "in"], maxScan: 30 }) ?? findColumns<Col>(rows, SPEC, { required: ["date", "out"], maxScan: 30 });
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
        errors.push(`${r + 1} 行目: 入金と出金の両方に金額があります`);
        continue;
      }
      const v = rawIn ? rawIn : -(rawOut ?? 0);
      dir = v > 0 ? "in" : "out";
      amount = Math.abs(v);
    } else if (rawAmt) {
      const d = found.cols.dirCol !== undefined ? dirOf(cell(row, found, "dirCol")) : undefined;
      if (found.cols.dirCol !== undefined && !d) {
        errors.push(`${r + 1} 行目: 入出金の区分「${cell(row, found, "dirCol")}」を読めません`);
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

/* ---------------- 入口 ---------------- */

/**
 * ファイルを読む。全銀協の形式でなければ表として読む (シートごと。明細の見出しのあるシートだけ)。
 * 読めなかったときは errors を 1 つ持つ 1 件を返す
 */
export function parseBankFile(name: string, bytes: Uint8Array, opts: { refDate: string }): ParsedStatement[] {
  if (looksZengin(bytes) || /\.(dat|zen|fb)$/i.test(name)) return parseZengin(bytes, opts.refDate);
  const tables = readStatementFile(name, Buffer.from(bytes));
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
