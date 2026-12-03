import type { Database } from "@/lib/db/types";
import type { AccountingSettings, JournalRow, JournalSide } from "@/lib/accounting";
import { encodeShiftJis } from "@/lib/sjis";

/**
 * エプソンの会計ソフト (エプソンの財務会計 ベーシック Ver.26.10) の「仕訳データ取込」用の仕訳
 * ------------------------------------------------------------
 * お客様のご連絡 (2026-12-03): 9 月までは Excel で仕訳していたが、10 月から エプソンの財務会計 ベーシック (Ver.26.10) を税理士事務所と共同で使っている。
 * 連携方法は 仕訳データの CSV 取り込み (財務会計の [連動] タブ → [仕訳データ取込]。取込時の形式は「ヘッダー有」)。
 *
 * 形式 (エプソンの FAQ 1765・5018 の「仕訳データ取込 ヘッダー有」。Ver.26.10 のインボイス情報の 7 = 70% 控除に対応する版):
 *   - Shift_JIS (Windows 版)・カンマ区切り・全項目を " で囲む・改行 CRLF。1 行目に項目名
 *   - 1 行に 借方 1 つ・貸方 1 つの単一仕訳 (形式 = 4・枝番 = 0)。この仕組みの仕訳はすべて 1 借方・1 貸方なので 諸口 は使わない
 *   - 科目は 科目コード + 科目名、部門は 部門コード + 部門名。コードは会社ごとの科目マスターの値で、システムは知らないため、
 *     画面 (会計データの出力 → 設定) で税理士事務所に教えてもらった対応表を入れる。対応表にないものはコードを空にして出し、画面で知らせる
 *   - 消費税: 課税売上 = コード 02 (税込)・課税仕入 = 32 (税込)・対象外 = 00。税率は 10 (軽減 8% は K8。金額と消費税額から判定)・対象外は 0
 *   - インボイス情報の列は付けない (任意の項目。付けないと、取り込む科目の科目マスターの「適格 (インボイス区分)」と伝票日付から財務会計が決める)
 * 摘要は 全角 20 文字 (半角 40 文字) までに収める (エプソンの摘要の長さ。元の全文は汎用の形式の CSV に残る)
 */

export const EPSON_SETTINGS_ID = "accounting_epson";

/** 取込の項目名 (インボイス情報の 2 列を除く 43 列。エプソンの「仕訳データ取込 ヘッダー有」の並び) */
export const EPSON_HEADER = [
  "月種別", "種類", "形式", "作成方法", "付箋", "伝票日付", "伝票番号", "伝票摘要", "枝番",
  "借方部門", "借方部門名", "借方科目", "借方科目名", "借方補助", "借方補助科目名", "借方金額", "借方消費税コード", "借方消費税業種", "借方消費税税率", "借方資金区分", "借方任意項目１", "借方任意項目２",
  "貸方部門", "貸方部門名", "貸方科目", "貸方科目名", "貸方補助", "貸方補助科目名", "貸方金額", "貸方消費税コード", "貸方消費税業種", "貸方消費税税率", "貸方資金区分", "貸方任意項目１", "貸方任意項目２",
  "摘要", "期日", "証番号", "入力マシン", "入力ユーザ", "入力アプリ", "入力会社", "入力日付",
] as const;

/** 科目・部門の対応 (システムの名前 → 会計ソフトのコード・名前) */
export interface CodeEntry {
  code: string;
  /** 会計ソフト側の名前 (システムの名前と違うときだけ) */
  name?: string;
}

export interface EpsonSettings {
  /** 設定画面の入力そのまま (1 行 1 件) */
  accountsText: string;
  departmentsText: string;
  accounts: Map<string, CodeEntry>;
  departments: Map<string, CodeEntry>;
}

/**
 * 部門の既定: 出納帳の「店番」(合志 1・中央 2・玉名 3・西 4・本部 5。お客様の出納帳 2026.9 の店番の表) と同じ番号。
 * 会計ソフトの部門コードと違うときは、設定で直す
 */
export const DEFAULT_DEPARTMENT_CODES: Record<string, string> = { koshi: "1", chuo: "2", tamana: "3", nishi: "4", hq: "5" };

const CODE_RE = /^[0-9A-Za-z]{1,10}$/;

/** 「科目名,コード[,会計ソフトの科目名]」を 1 行 1 件で書いた文字を読む (区切りは , ，、 タブ。# で始まる行は読まない) */
export function parseCodeTable(text: string): { map: Map<string, CodeEntry>; errors: string[] } {
  const map = new Map<string, CodeEntry>();
  const errors: string[] = [];
  for (const [i, raw] of text.replace(/\r\n?/g, "\n").split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    let parts = line.split(/[\t,，、]+/).map((x) => x.trim()).filter(Boolean);
    // 区切りが空白だけの行 (「地代家賃 811」)
    if (parts.length === 1) {
      const m = /^(.+?)\s+([0-9A-Za-z]{1,10})$/.exec(parts[0].replace(/　/g, " "));
      if (m) parts = [m[1].trim(), m[2]];
    }
    const [name, code, epsonName] = parts;
    if (!name || !code || !CODE_RE.test(code)) {
      errors.push(`${i + 1} 行目「${line.slice(0, 30)}」: 「科目名,コード」の形で書いてください (コードは半角の英数字)`);
      continue;
    }
    map.set(name.normalize("NFKC"), { code, name: epsonName && epsonName !== name ? epsonName : undefined });
  }
  return { map, errors };
}

export function epsonSettingsFromText(accountsText: string, departmentsText: string): EpsonSettings {
  return { accountsText, departmentsText, accounts: parseCodeTable(accountsText).map, departments: parseCodeTable(departmentsText).map };
}

/** 保存した対応表 (settings の id = accounting_epson)。部門を保存していなければ 出納帳の店番を既定にする */
export function epsonSettings(db: Pick<Database, "settings" | "stores">): EpsonSettings {
  const v = (db.settings ?? []).find((s) => s.id === EPSON_SETTINGS_ID)?.value ?? {};
  const accountsText = typeof v.accountsText === "string" ? v.accountsText : "";
  const departmentsText =
    typeof v.departmentsText === "string"
      ? v.departmentsText
      : db.stores
          .filter((s) => DEFAULT_DEPARTMENT_CODES[s.id])
          .map((s) => `${s.name},${DEFAULT_DEPARTMENT_CODES[s.id]}`)
          .join("\n");
  return epsonSettingsFromText(accountsText, departmentsText);
}

/** 摘要の長さ: 全角を 2・半角を 1 と数えて 40 まで */
export function clipEpsonMemo(s: string, width = 40): string {
  let w = 0;
  let out = "";
  for (const ch of s) {
    const cw = /[\u0020-\u007e\uff61-\uff9f]/.test(ch) ? 1 : 2;
    if (w + cw > width) break;
    w += cw;
    out += ch;
  }
  return out;
}

/** 消費税コードと税率 (借方・貸方それぞれ)。税込の金額と消費税額から、軽減税率 8% は K8 */
export function epsonTax(side: JournalSide, s: Pick<AccountingSettings, "taxSales" | "taxPurchase">): { code: string; rate: string } {
  const code = side.tax === s.taxSales ? "02" : side.tax === s.taxPurchase ? "32" : "00";
  if (code === "00") return { code, rate: "0" };
  const tax = side.taxAmount ?? 0;
  const base = side.amount - tax;
  const reduced = tax > 0 && base > 0 && Math.abs(tax / base - 0.08) < Math.abs(tax / base - 0.1);
  return { code, rate: reduced ? "K8" : "10" };
}

function column(entry: CodeEntry | undefined, name: string | undefined): [string, string] {
  if (!name) return ["", ""];
  return [entry?.code ?? "", entry?.name ?? name];
}

/** 取込用の行 (見出しの行を含む)。伝票番号は日付順の連番 */
export function epsonRows(rows: JournalRow[], settings: Pick<EpsonSettings, "accounts" | "departments">, acc: Pick<AccountingSettings, "taxSales" | "taxPurchase">): string[][] {
  const date = (d: string) => d.replace(/-/g, "");
  const half = (side: JournalSide) => {
    const [dept, deptName] = column(side.dept ? settings.departments.get(side.dept.normalize("NFKC")) : undefined, side.dept);
    const [account, accountName] = column(settings.accounts.get(side.account.normalize("NFKC")), side.account);
    const t = epsonTax(side, acc);
    return [dept, deptName, account, accountName, "", side.sub ?? "", String(side.amount), t.code, "", t.rate, "", "", ""];
  };
  return [
    [...EPSON_HEADER],
    ...rows.map((r, i) => {
      const dr = half(r.debit);
      const cr = half(r.credit);
      return ["0", "0", "4", "0", "0", date(r.date), String(i + 1), "", "0", ...dr, ...cr, clipEpsonMemo(r.memo), "", "", "", "", "", "", ""];
    }),
  ];
}

/** 取込用の CSV (Shift_JIS・全項目を " で囲む・CRLF) */
export function epsonCsv(rows: string[][]): Uint8Array {
  const text = rows.map((r) => r.map((v) => `"${v.replace(/"/g, '""')}"`).join(",")).join("\r\n") + "\r\n";
  return encodeShiftJis(text);
}

export interface EpsonProblems {
  /** 対応表にない科目 (件数つき) */
  accounts: { name: string; count: number }[];
  departments: { name: string; count: number }[];
  /** 全角 20 文字を超えて短くした摘要の件数 */
  clippedMemos: number;
}

/** 出力の前の確認 (対応表にない科目・部門、短くした摘要) */
export function epsonProblems(rows: JournalRow[], settings: Pick<EpsonSettings, "accounts" | "departments">): EpsonProblems {
  const acc = new Map<string, number>();
  const dep = new Map<string, number>();
  for (const r of rows) {
    for (const side of [r.debit, r.credit]) {
      if (!settings.accounts.has(side.account.normalize("NFKC"))) acc.set(side.account, (acc.get(side.account) ?? 0) + 1);
      if (side.dept && !settings.departments.has(side.dept.normalize("NFKC"))) dep.set(side.dept, (dep.get(side.dept) ?? 0) + 1);
    }
  }
  const list = (m: Map<string, number>) => [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "ja"));
  return { accounts: list(acc), departments: list(dep), clippedMemos: rows.filter((r) => clipEpsonMemo(r.memo) !== r.memo).length };
}

/** 画面の確認用: 期間の仕訳が使う科目の一覧 (対応表の入力の助け) */
export function usedAccounts(rows: JournalRow[]): string[] {
  const s = new Set<string>();
  for (const r of rows) {
    s.add(r.debit.account);
    s.add(r.credit.account);
  }
  return [...s].sort((a, b) => a.localeCompare(b, "ja"));
}
