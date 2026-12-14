import { parseCodeTable } from "@/lib/accounting-epson";

/**
 * エプソンの財務会計の科目マスター・部門マスターの読み込み (経理の第 3 段階の仕上げ・2026-12-07)
 * ------------------------------------------------------------
 * 科目コード・部門コードは会社ごとに違い、税理士事務所の科目マスターで決まる (accounting-epson.ts)。
 * 1 行ずつ手で入れていただく代わりに、税理士事務所からいただいた科目一覧のファイル (エプソンの書き出し・Excel・CSV・
 * 科目マスターの PDF・この画面から出力した記入用の一覧) をそのまま読み、システムの科目名と名前で突き合わせて対応表の文を作る。
 * - 列は見出しの言葉 (「コード」「科目名」「名称」) で見分ける。見出しのない表は「コード, 名前」の並びとみなす
 * - 突き合わせ: 名前が同じ → 呼び方の違い (ALIASES) → 末尾の「高」「費」「金」などの違い → 一覧の名前がシステムの名前を含み 1 つに決まる。
 *   名前が同じでないものは「推定」として返し、画面で確かめていただく
 * - すでにコードを入れてある科目は変えない (読み込みは足りないところを埋めるだけ)
 * - 何も保存しない (画面の編集の欄に入れ、「保存」で登録する)
 * import は accounting-epson.ts だけ (サーバー・テストで共通)
 */

export interface MasterEntry {
  code: string;
  name: string;
}

export interface EpsonMaster {
  accounts: MasterEntry[];
  departments: MasterEntry[];
}

/** エプソンの科目マスター PDF (pdftotext -layout) から コード と 正式科目名 を読む */
export function readEpsonMasterPdfLayout(text: string): EpsonMaster {
  const accounts: MasterEntry[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d{1,6})\s+(\S+)/.exec(line);
    if (!m) continue;
    const code = m[1];
    const name = m[2].normalize("NFKC").replace(/[＊*]/g, "").trim();
    if (!name || /頁|コード|科目|株式会社/.test(name) || code.length >= 6 || seen.has(`${code}|${name}`)) continue;
    seen.add(`${code}|${name}`);
    accounts.push({ code, name });
  }
  return { accounts, departments: [] };
}

const CODE_RE = /^[0-9A-Za-z]{1,10}$/;
const key = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/[（(][^）)]*[）)]/g, "");
const headWord = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　"]/g, "");

/** 呼び方の違い (同じ組の名前は同じ科目) */
const ALIASES: string[][] = [
  ["売上高", "売上", "売上高(税込)", "完成工事高", "純売上高"],
  ["仕入高", "仕入", "商品仕入高", "当期商品仕入高", "材料仕入高", "仕入金額"],
  ["売上値引高", "売上値引", "売上値引及び戻り高", "売上値引・戻り高"],
  ["未収入金", "未収金"],
  ["前払金", "前渡金"],
  ["前受金", "前受収益"],
  ["車両経費", "車両費", "車両関係費"],
  ["消耗品費", "消耗品", "事務用消耗品費"],
  ["支払手数料", "手数料", "振込手数料"],
  ["雑収入", "雑益"],
  ["雑損失", "雑損"],
  ["福利厚生費", "厚生費"],
  ["旅費交通費", "交通費", "旅費"],
  ["水道光熱費", "光熱費", "水道光熱"],
  ["通信費", "通信交通費"],
  ["租税公課", "公租公課"],
];

function aliasGroup(name: string): string[] | undefined {
  const k = key(name);
  return ALIASES.find((g) => g.some((x) => key(x) === k));
}

const stem = (s: string) => key(s).replace(/(高|費|金|額)$/, "");

/** 表 (行 × 列の文字) から コード と 名前 を取り出す。kind = 科目 / 部門 / 両方 (見出しで決める) */
export function readEpsonMasterTables(tables: string[][][]): EpsonMaster {
  const accounts: MasterEntry[] = [];
  const departments: MasterEntry[] = [];
  const seen = new Set<string>();
  const push = (list: MasterEntry[], kind: string, code: string, name: string) => {
    const c = code.normalize("NFKC").trim();
    const n = name.normalize("NFKC").trim();
    if (!CODE_RE.test(c) || !n || seen.has(`${kind}|${c}|${n}`)) return;
    seen.add(`${kind}|${c}|${n}`);
    list.push({ code: c, name: n });
  };
  for (const rows of tables) {
    // この画面から出力した記入用の一覧 (区分, システムの名前, コード, エプソンの名前)
    const own = rows.findIndex((r) => r.some((c) => headWord(c) === "区分") && r.some((c) => headWord(c) === "システムの名前"));
    if (own >= 0) {
      const h = rows[own].map(headWord);
      const [ki, si, ci, ei] = ["区分", "システムの名前", "コード", "エプソンの名前"].map((w) => h.indexOf(w));
      for (const r of rows.slice(own + 1)) {
        const code = (r[ci] ?? "").trim();
        if (!code) continue;
        const name = (ei >= 0 && (r[ei] ?? "").trim()) || (r[si] ?? "").trim();
        const list = (r[ki] ?? "").includes("部門") ? departments : accounts;
        // システムの名前もエプソンの名前も覚える (突き合わせで同じ名前が当たるように)
        push(list, list === departments ? "d" : "a", code, (r[si] ?? "").trim());
        if (name !== (r[si] ?? "").trim()) push(list, list === departments ? "d" : "a", code, name);
      }
      continue;
    }
    // 見出しの行を探す: 「コード」を含む列と「名」を含む列のある行 (上から 20 行まで)
    let head = -1;
    let codeCol = -1;
    let nameCol = -1;
    let kind: "a" | "d" = "a";
    for (let i = 0; i < Math.min(rows.length, 20) && head < 0; i++) {
      const h = rows[i].map(headWord);
      const c = h.findIndex((x) => /コード|^CD$|^No\.?$|^番号$/i.test(x) && !/補助/.test(x));
      const n = h.findIndex((x, j) => j !== c && /(科目|部門)?(名称|名)$|^科目$|^部門$/.test(x) && !/補助|正式|カナ|略/.test(x));
      if (c >= 0 && n >= 0) {
        head = i;
        codeCol = c;
        nameCol = n;
        kind = h.some((x) => x.includes("部門")) && !h.some((x) => x.includes("科目")) ? "d" : "a";
      }
    }
    if (head >= 0) {
      for (const r of rows.slice(head + 1)) push(kind === "d" ? departments : accounts, kind, r[codeCol] ?? "", r[nameCol] ?? "");
      continue;
    }
    // 見出しのない表: 1 列目がコード・2 列目が名前の行
    for (const r of rows) {
      const cells = r.map((x) => (x ?? "").trim()).filter(Boolean);
      if (cells.length >= 2 && CODE_RE.test(cells[0].normalize("NFKC")) && !/^\d+$/.test(cells[1].replace(/,/g, ""))) push(accounts, "a", cells[0], cells[1]);
    }
  }
  return { accounts, departments };
}

export interface MatchResult {
  /** システムの名前 → 会計ソフトのコード・名前 */
  code: string;
  epsonName: string;
  /** 名前が同じでなく、呼び方・含み方から決めた (画面で確かめていただく) */
  guessed: boolean;
}

/** システムの名前 1 つを科目マスターに当てる。決まらなければ undefined */
export function matchMasterName(name: string, master: MasterEntry[]): MatchResult | undefined {
  const k = key(name);
  const exact = master.filter((m) => key(m.name) === k);
  if (exact.length === 1 || (exact.length > 1 && new Set(exact.map((m) => m.code)).size === 1)) return { code: exact[0].code, epsonName: exact[0].name, guessed: false };
  if (exact.length > 1) return undefined;
  const one = (list: MasterEntry[]) => (list.length && new Set(list.map((m) => m.code)).size === 1 ? list[0] : undefined);
  const group = aliasGroup(name);
  if (group) {
    // 組の中の並び (よく使う呼び方が先) の順に探す
    for (const g of group) {
      const hit = one(master.filter((m) => key(m.name) === key(g)));
      if (hit) return { code: hit.code, epsonName: hit.name, guessed: true };
    }
  }
  const st = stem(name);
  if (st.length >= 2) {
    const hit = one(master.filter((m) => stem(m.name) === st));
    if (hit) return { code: hit.code, epsonName: hit.name, guessed: true };
  }
  if (k.length >= 3) {
    const hit = one(master.filter((m) => key(m.name).length >= 2 && key(m.name).includes(k)));
    if (hit) return { code: hit.code, epsonName: hit.name, guessed: true };
  }
  return undefined;
}

const deptKey = (s: string) => key(s).replace(/・?ショールーム$/, "").replace(/(店|部門)$/, "");

/** 店舗名を部門マスターに当てる (「合志店」=「合志」、「本部・ショールーム」=「本部」) */
export function matchDepartment(name: string, master: MasterEntry[]): MatchResult | undefined {
  const exact = master.filter((m) => key(m.name) === key(name));
  if (exact.length === 1) return { code: exact[0].code, epsonName: exact[0].name, guessed: false };
  const k = deptKey(name);
  const hits = master.filter((m) => deptKey(m.name) === k || (k.length >= 2 && (deptKey(m.name).startsWith(k) || k.startsWith(deptKey(m.name)) && deptKey(m.name).length >= 2)));
  if (hits.length === 1) return { code: hits[0].code, epsonName: hits[0].name, guessed: true };
  return undefined;
}

export interface MergeReport {
  accountsText: string;
  departmentsText: string;
  /** 新しく入れた科目・部門 */
  added: { kind: "account" | "department"; name: string; code: string; epsonName: string; guessed: boolean }[];
  /** 当たらなかったシステムの科目・部門 (# の行で文に残す) */
  missing: { kind: "account" | "department"; name: string }[];
  /** すでにコードがあり、変えなかった数 */
  kept: number;
  masterAccounts: number;
  masterDepartments: number;
}

/** 今の対応表に、マスターで決まった科目・部門を足した文を作る (今のコードは変えない) */
export function mergeEpsonMaster(
  current: { accountsText: string; departmentsText: string },
  master: EpsonMaster,
  system: { accounts: string[]; departments: string[] },
): MergeReport {
  const report: MergeReport = { accountsText: "", departmentsText: "", added: [], missing: [], kept: 0, masterAccounts: master.accounts.length, masterDepartments: master.departments.length };
  const build = (kind: "account" | "department", text: string, names: string[], list: MasterEntry[], match: typeof matchMasterName) => {
    const have = parseCodeTable(text).map;
    // 前回の読み込みで残した「# 名前,」の行は外して作り直す
    const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => !/^#\s*\S.*,\s*$/.test(l.trim()) && !l.startsWith("# コードが見つからない"));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const missing: string[] = [];
    for (const name of [...new Set(names.map((n) => n.normalize("NFKC")))]) {
      if (have.has(name)) {
        report.kept += 1;
        continue;
      }
      const m = list.length ? match(name, list) : undefined;
      if (!m) {
        missing.push(name);
        report.missing.push({ kind, name });
        continue;
      }
      lines.push(m.epsonName === name ? `${name},${m.code}` : `${name},${m.code},${m.epsonName}`);
      report.added.push({ kind, name, code: m.code, epsonName: m.epsonName, guessed: m.guessed });
    }
    if (missing.length) lines.push("# コードが見つからない科目 (コードを入れてください)", ...missing.map((n) => `# ${n},`));
    return lines.join("\n");
  };
  report.accountsText = build("account", current.accountsText, system.accounts, master.accounts, matchMasterName);
  report.departmentsText = master.departments.length ? build("department", current.departmentsText, system.departments, master.departments, matchDepartment) : current.departmentsText;
  return report;
}

/** 記入用の一覧 (CSV の行。区分, システムの名前, コード, エプソンの名前) */
export function epsonCodeSheet(current: { accounts: Map<string, { code: string; name?: string }>; departments: Map<string, { code: string; name?: string }> }, system: { accounts: string[]; departments: string[] }): string[][] {
  const rows: string[][] = [["区分", "システムの名前", "コード", "エプソンの名前"]];
  for (const n of system.accounts) {
    const c = current.accounts.get(n.normalize("NFKC"));
    rows.push(["科目", n, c?.code ?? "", c?.name ?? ""]);
  }
  for (const n of system.departments) {
    const c = current.departments.get(n.normalize("NFKC"));
    rows.push(["部門", n, c?.code ?? "", c?.name ?? ""]);
  }
  return rows;
}
