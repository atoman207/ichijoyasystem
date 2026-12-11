/**
 * 配布業者のファイル (区域表・発注の部数表) の読み取り (販売促進 → 年間チラシ計画。お客様のご要望 2026-12-12「既存のスプレッドシートと実際の発注用部数表をご確認いただいたうえで」)
 * ------------------------------------------------------------------
 * いまお使いの 3 つの業者の様式を読む (import は型と町名の部品だけ。画面・サーバー・テストで共通):
 * - hicom: ハイコムポスティングのエリア表 (.xlsx)。シート「エリアマスタ」= 発注エリア (コード「1-1」・配布地区名・戸建・集合・合計) と
 *   「地区マスタ」= 地区の名前。発注のファイルはシート「エリア表のみ」の「配布数」= エリアごとの部数。
 *   以前の様式 (2025 年の「【店舗別】合志店R7．5月8.9ポス…」= シート 1 枚) は地区ごとの枠 (「01 城東地区」の下に ｴﾘｱ№・配布地区名・
 *   合計数・配布数) で、コード = 地区の番号 - ｴﾘｱ№ (今のエリアマスタと同じ番号)
 * - nishinippon: 西日本新聞総合オリコミの折込部数表 (.xlsx・.xlsm)。地区ごとのシートに 新聞 × 販売店 (販売店名・共通コード・部数・折込部数)。
 *   発注エリア = 販売店 (コード = 共通コード)、世帯数 = 部数。廃店・名変・「Kに含む」の行は外す。折込部数 = その回の部数
 * - spice: 西店のすぱいす (フリーペーパー) の配布予定表 (部数算出)。1 行 = (販売店) 町名…・配布部数。
 *   月の列 (「10月」「11月」) ごとに 1 回の配布 (rounds。1 つのファイルに何回分もあることがある)
 * 販売店の町名はファイルにないので空 (noGuess。エリア設定で町名を入れるまで町別反応率では「町名に配れなかった部数」)
 */
import type { XlsxSheet } from "@/lib/xlsx";
import type { PromoMedium } from "./model";
import { splitAreaLabel, townKey, vendorAreaTowns } from "./towns";

export type VendorFileKind = "hicom" | "nishinippon" | "spice";

export const VENDOR_FILE_LABEL: Record<VendorFileKind, { vendor: string; medium: PromoMedium; label: string }> = {
  hicom: { vendor: "ハイコムポスティング", medium: "posting", label: "ハイコムポスティングのエリア表" },
  nishinippon: { vendor: "西日本新聞総合オリコミ", medium: "newspaper", label: "西日本新聞総合オリコミの折込部数表" },
  spice: { vendor: "すぱいす", medium: "freepaper", label: "すぱいすの配布予定表" },
};

export interface VendorFileArea {
  /** 区域表の番号 (ハイコム「1-1」・販売店の共通コード)。すぱいすは「販売店 / 町名」 */
  code: string;
  name: string;
  towns: string[];
  /** 世帯数 (ハイコム = 合計・販売店 = 部数) */
  households?: number;
  /** 地区 (ハイコムの地区・販売店の市郡・新聞) */
  district?: string;
  /** 町名を名前から推し量らない (販売店) */
  noGuess?: boolean;
}

/** 1 回の配布の部数 (すぱいすの月の列) */
export interface VendorRound {
  /** 「10月」など */
  label: string;
  /** 月 (1〜12。分かるとき) */
  month?: number;
  copies: Map<string, number>;
  total: number;
}

export interface VendorFileRead {
  kind: VendorFileKind;
  /** areas が業者の区域表のすべて (ハイコムのエリアマスタ・販売店・すぱいすの表)。以前の様式のハイコムは false (登録済みの名前を変えない) */
  fromMaster: boolean;
  areas: VendorFileArea[];
  /** このファイルの部数 (発注の部数表のとき。区域表の番号 → 部数)。何回分もあるファイル (rounds が 2 つ以上) は空 */
  copies: Map<string, number>;
  /** 回ごとの部数 (すぱいすの月の列。1 回だけのファイルは 1 つか空) */
  rounds?: VendorRound[];
  /** ファイルに書かれた配布日・広告主・タイトル・総部数 (わかるとき) */
  date?: string;
  client?: string;
  title?: string;
  total?: number;
  warnings: string[];
}

/* ------------------------------------------------------------------ */

function colIndex(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function colName(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
const norm = (v: string | undefined) => (v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
const tight = (v: string | undefined) => norm(v).replace(/\s/g, "");
const cell = (s: XlsxSheet, row: number, col: number): string => norm(s.rows.get(row)?.get(colName(col)));
const rowCells = (s: XlsxSheet, row: number): [number, string][] =>
  [...(s.rows.get(row) ?? new Map<string, string>()).entries()].map(([c, v]) => [colIndex(c), norm(v)] as [number, string]).filter(([, v]) => v !== "").sort((a, b) => a[0] - b[0]);
const rowNumbers = (s: XlsxSheet) => [...s.rows.keys()].sort((a, b) => a - b);

/** 「1,940」「1940」→ 1940。数でなければ undefined */
export function countOf(v: string | undefined): number | undefined {
  const t = norm(v).replace(/[,，]/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Math.round(Number(t));
  return Number.isFinite(n) ? n : undefined;
}

/** Excel の日付の通し番号・「2025/12/12」・「Friday, December 12, 2025」→ YYYY-MM-DD */
export function fileDate(v: string | undefined): string | undefined {
  const t = norm(v);
  if (!t) return undefined;
  if (/^\d{5}(\.\d+)?$/.test(t)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 86400000);
    const y = d.getUTCFullYear();
    return y >= 2000 && y <= 2100 ? d.toISOString().slice(0, 10) : undefined;
  }
  const m = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})/.exec(t);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const p = Date.parse(t);
  if (Number.isFinite(p)) {
    const d = new Date(p);
    if (d.getFullYear() >= 2000 && d.getFullYear() <= 2100) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* 様式の見分け                                                          */
/* ------------------------------------------------------------------ */

export function detectVendorFile(sheets: XlsxSheet[]): VendorFileKind | undefined {
  const names = sheets.map((s) => tight(s.name));
  if (names.includes("エリアマスタ") && names.includes("地区マスタ")) return "hicom";
  if (sheets.some((s) => hicomBlockHeads(s).length)) return "hicom";
  if (sheets.some((s) => rowNumbers(s).slice(0, 15).some((r) => rowCells(s, r).filter(([, v]) => tight(v) === "販売店名").length >= 2))) return "nishinippon";
  if (sheets.some((s) => rowNumbers(s).slice(0, 6).some((r) => { const t = rowCells(s, r).map(([, v]) => tight(v)); return t.includes("販売店") && t.some((x) => x.includes("配布部数")); }))) return "spice";
  return undefined;
}

/** 読む必要のあるシート (大きなファイルでほかのシートを読まない) */
export const vendorSheetWanted = (name: string): boolean => {
  const t = tight(name);
  return t === "エリアマスタ" || t === "地区マスタ" || t === "エリア表のみ" || t === "入力" || /市|郡|配布予定表|部数算出/.test(t);
};

export function readVendorFile(sheets: XlsxSheet[]): VendorFileRead | undefined {
  const kind = detectVendorFile(sheets);
  if (kind === "hicom") return sheets.some((s) => tight(s.name) === "エリアマスタ") ? readHicom(sheets) : readHicomBlocks(sheets);
  if (kind === "nishinippon") return readNishinippon(sheets);
  if (kind === "spice") return readSpice(sheets);
  return undefined;
}

/* ------------------------------------------------------------------ */
/* ハイコムポスティング                                                    */
/* ------------------------------------------------------------------ */

function readHicom(sheets: XlsxSheet[]): VendorFileRead {
  const out: VendorFileRead = { kind: "hicom", fromMaster: true, areas: [], copies: new Map(), warnings: [] };
  const byName = (n: string) => sheets.find((s) => tight(s.name) === n);
  const districts = new Map<string, string>();
  const dm = byName("地区マスタ");
  if (dm) {
    for (const r of rowNumbers(dm)) {
      const name = cell(dm, r, 0);
      const code = cell(dm, r, 1);
      if (name && /^\d+$/.test(code) && name !== "名称") districts.set(code, name);
    }
  }
  const am = byName("エリアマスタ")!;
  const head = rowNumbers(am).find((r) => rowCells(am, r).some(([, v]) => tight(v) === "エリア名"));
  if (head === undefined) {
    out.warnings.push("エリアマスタの見出し (エリア名) が見つかりません。");
    return out;
  }
  const col = (label: string) => rowCells(am, head).find(([, v]) => tight(v) === label)?.[0];
  const cD = col("地区") ?? 0;
  const cCode = col("コード") ?? 2;
  const cName = col("エリア名") ?? 5;
  const cTotal = col("合計") ?? 8;
  const seen = new Set<string>();
  for (const r of rowNumbers(am)) {
    if (r <= head) continue;
    const code = cell(am, r, cCode);
    const name = cell(am, r, cName);
    if (!/^\d+-\d+$/.test(code) || !name || seen.has(code)) continue;
    seen.add(code);
    const households = countOf(cell(am, r, cTotal));
    const district = districts.get(cell(am, r, cD));
    out.areas.push({ code, name, towns: vendorAreaTowns(name), ...(households !== undefined ? { households } : {}), ...(district ? { district } : {}) });
  }
  // 発注のファイル: 「エリア表のみ」の ｴﾘｱ№ と 配布数
  const sheet = byName("エリア表のみ");
  if (sheet) {
    for (const r of rowNumbers(sheet)) {
      const cells = rowCells(sheet, r);
      // 「ｴﾘｱ№」は NFKC で「エリアNo」になる
      const codeCols = cells.filter(([, v]) => tight(v) === tight("ｴﾘｱ№")).map(([c]) => c);
      if (!codeCols.length) continue;
      const countCols = cells.filter(([, v]) => tight(v) === "配布数").map(([c]) => c);
      for (const r2 of rowNumbers(sheet)) {
        if (r2 <= r) continue;
        for (const cc of codeCols) {
          const qc = countCols.find((c) => c > cc);
          if (qc === undefined) continue;
          const code = cell(sheet, r2, cc);
          const n = countOf(cell(sheet, r2, qc));
          if (/^\d+-\d+$/.test(code) && n && n > 0) out.copies.set(code, (out.copies.get(code) ?? 0) + n);
        }
      }
      break;
    }
  }
  // 「入力」のシートのクライアント名・配布品目は業者の見本の値のことがあるので読まない
  if (out.copies.size) out.total = [...out.copies.values()].reduce((a, b) => a + b, 0);
  return out;
}

/** 以前の様式の枠の見出し (配布地区名の列ごと: ｴﾘｱ№・合計数・配布数の列と、上の行の「01 城東地区」) */
interface HicomBlock {
  row: number;
  code: number;
  name: number;
  total?: number;
  count: number;
  district?: { no: number; name: string };
}

function hicomBlockHeads(s: XlsxSheet): HicomBlock[] {
  const out: HicomBlock[] = [];
  for (const r of rowNumbers(s)) {
    const cells = rowCells(s, r);
    const names = cells.filter(([, v]) => tight(v) === "配布地区名").map(([c]) => c);
    if (!names.length) continue;
    // 「ｴﾘｱ№」「ｴﾘｱNo」はどちらも NFKC で「エリアNo」
    const codes = cells.filter(([, v]) => tight(v) === "エリアNo").map(([c]) => c);
    const counts = cells.filter(([, v]) => tight(v) === "配布数").map(([c]) => c);
    const totals = cells.filter(([, v]) => tight(v) === "合計数").map(([c]) => c);
    const above = rowCells(s, r - 1);
    names.forEach((n, i) => {
      const code = codes.filter((c) => c < n && c >= n - 3).pop();
      const next = names[i + 1] ?? Infinity;
      const count = counts.find((c) => c > n && c < next);
      if (code === undefined || count === undefined) return;
      const total = totals.find((c) => c > n && c < count);
      const label = above.filter(([c]) => c >= code - 1 && c <= n + 2).map(([, v]) => /^(\d{1,3})\s*(\S.*)$/.exec(v)).find(Boolean);
      out.push({ row: r, code, name: n, count, ...(total !== undefined ? { total } : {}), ...(label ? { district: { no: Number(label[1]), name: label[2].trim() } } : {}) });
    });
  }
  return out;
}

function readHicomBlocks(sheets: XlsxSheet[]): VendorFileRead {
  const out: VendorFileRead = { kind: "hicom", fromMaster: false, areas: [], copies: new Map(), warnings: [] };
  const seen = new Set<string>();
  let noDistrict = 0;
  for (const s of sheets) {
    const heads = hicomBlockHeads(s);
    if (!heads.length) continue;
    const headRows = [...new Set(heads.map((h) => h.row))].sort((a, b) => a - b);
    for (const h of heads) {
      if (!h.district) {
        noDistrict++;
        continue;
      }
      const end = headRows.find((r) => r > h.row) ?? Infinity;
      for (const r of rowNumbers(s)) {
        if (r <= h.row || r >= end) continue;
        let code = "";
        for (let c = h.code; c < h.name; c++) {
          const v = tight(cell(s, r, c));
          if (/^\d+-\d+$/.test(v)) code = v;
          else if (/^\d+$/.test(v)) code = `${h.district.no}-${Number(v)}`;
          if (code) break;
        }
        const name = cell(s, r, h.name);
        if (!code || !name) continue;
        if (!seen.has(code)) {
          seen.add(code);
          const households = h.total !== undefined ? countOf(cell(s, r, h.total)) : undefined;
          out.areas.push({ code, name, towns: vendorAreaTowns(name), ...(households !== undefined ? { households } : {}), district: h.district.name });
        }
        const n = countOf(cell(s, r, h.count));
        if (n && n > 0) out.copies.set(code, (out.copies.get(code) ?? 0) + n);
      }
    }
    break;
  }
  if (noDistrict) out.warnings.push(`地区の名前 (「01 城東地区」など) の見つからない枠が ${noDistrict} つあります (その枠のエリアは読んでいません)。`);
  if (out.copies.size) out.total = [...out.copies.values()].reduce((a, b) => a + b, 0);
  // 左の欄の「調整後部数／」の下 = 業者と決めた部数 (エリアごとの合計と違えば知らせる)
  const s = sheets.find((x) => hicomBlockHeads(x).length);
  if (s && out.total) {
    for (const r of rowNumbers(s)) {
      const lab = rowCells(s, r).find(([c, v]) => c < 12 && /^調整後部数/.test(tight(v)));
      if (!lab) continue;
      const v = countOf(cell(s, r + 1, lab[0]));
      if (v && v !== out.total) out.warnings.push(`業者と決めた部数 (調整後部数) は ${v.toLocaleString("ja-JP")} 部です (エリアごとの配布数の合計は ${out.total.toLocaleString("ja-JP")} 部)。`);
      break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 西日本新聞総合オリコミ (販売店ごとの折込部数)                              */
/* ------------------------------------------------------------------ */

const PAPER = /(西日本|朝日|毎日|読売|熊日|熊本日日|日経)/;
const paperShort = (t: string) => {
  const m = PAPER.exec(t);
  if (!m) return "";
  return m[1] === "熊本日日" ? "熊日" : m[1];
};
const SKIP_COUNT = /廃店|名変|含む|休店|統合/;

function readNishinippon(sheets: XlsxSheet[]): VendorFileRead {
  const out: VendorFileRead = { kind: "nishinippon", fromMaster: true, areas: [], copies: new Map(), warnings: [] };
  const seen = new Set<string>();
  for (const s of sheets) {
    const rows = rowNumbers(s);
    // 見出しの行 (販売店名 が 2 つ以上) → 新聞の列の組
    let groups: { name: number; code: number; count: number; insert: number; paper: string }[] = [];
    let district = "";
    for (const r of rows) {
      const cells = rowCells(s, r);
      const heads = cells.filter(([, v]) => tight(v) === "販売店名").map(([c]) => c);
      if (heads.length >= 2) {
        const above = rowCells(s, r - 1);
        groups = heads.map((c) => {
          const at = (label: RegExp) => cells.find(([cc, v]) => cc > c && cc <= c + 4 && label.test(tight(v)))?.[0];
          // 新聞の名前は見出しの上の行の、この列より左で一番近いもの (熊本市のシートは 1 つの新聞が何組もの列にまたがる)
          const paperCell = above.filter(([cc, v]) => cc <= c && PAPER.test(v)).pop();
          return { name: c, code: at(/コード/) ?? c + 1, count: at(/^部数$/) ?? c + 2, insert: at(/^折込部数$/) ?? c + 3, paper: paperShort(paperCell?.[1] ?? "") };
        });
        continue;
      }
      if (!groups.length) continue;
      const b = cell(s, r, 1);
      if (b && !/^\d+$/.test(tight(b)) && !/部数計|折込部数計|合計/.test(tight(b))) district = b;
      if (/部数計|折込部数計/.test(tight(b))) continue;
      for (const g of groups) {
        const dealer = cell(s, r, g.name);
        const code = cell(s, r, g.code).replace(/\D/g, "");
        const countText = cell(s, r, g.count);
        if (!dealer || !code || SKIP_COUNT.test(countText)) continue;
        const count = countOf(countText);
        if (count === undefined || count <= 0) continue;
        const key = code.padStart(6, "0");
        if (!seen.has(key)) {
          seen.add(key);
          out.areas.push({ code: key, name: `${g.paper ? `${g.paper} ` : ""}${dealer}`, towns: [], households: count, ...(district ? { district } : {}), noGuess: true });
        }
        const ins = countOf(cell(s, r, g.insert));
        if (ins && ins > 0) out.copies.set(key, (out.copies.get(key) ?? 0) + ins);
      }
    }
  }
  const input = sheets.find((s) => tight(s.name) === "入力");
  if (input) {
    for (const r of rowNumbers(input)) {
      const label = tight(cell(input, r, 1));
      const value = rowCells(input, r).find(([c]) => c >= 4 && c <= 8)?.[1];
      if (label === "折込日") out.date = fileDate(value);
      if (label === "広告主" && value && !/^様$/.test(value)) out.client = value;
      if (label === "タイトル" && value) out.title = value;
      if (label === "部数") out.total = countOf(value);
    }
  }
  if (out.copies.size) {
    const sum = [...out.copies.values()].reduce((a, b) => a + b, 0);
    if (out.total !== undefined && out.total !== sum) out.warnings.push(`販売店ごとの折込部数の合計 ${sum.toLocaleString("ja-JP")} 部が、入力の部数 ${out.total.toLocaleString("ja-JP")} 部と合いません。`);
    out.total = sum;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* すぱいす (西店の配布予定表)                                             */
/* ------------------------------------------------------------------ */

function readSpice(sheets: XlsxSheet[]): VendorFileRead {
  const out: VendorFileRead = { kind: "spice", fromMaster: true, areas: [], copies: new Map(), warnings: [] };
  for (const s of sheets) {
    const rows = rowNumbers(s);
    const head = rows.slice(0, 6).find((r) => rowCells(s, r).some(([, v]) => tight(v) === "販売店"));
    if (head === undefined) continue;
    const hc = rowCells(s, head);
    const cDealer = hc.find(([, v]) => tight(v) === "販売店")![0];
    const cCount = hc.find(([, v]) => tight(v).includes("配布部数"))?.[0] ?? cDealer + 1;
    const cNet = hc.find(([, v]) => tight(v).includes("除外"))?.[0];
    const cTowns = cDealer - 1;
    const cNo = cDealer - 2;
    // 月の列 (「12月」) = 1 回の配布: 番号のついたまとまりの最初の行に、その月に配るまとまりの部数 (除外エリアを差し引いた部数の合計)
    const months = hc.filter(([c, v]) => c > cCount && /^\d{1,2}月$/.test(tight(v))).map(([c, v]) => ({ col: c, label: tight(v), month: Number(tight(v).replace("月", "")), copies: new Map<string, number>(), stated: new Map<string, number>(), sums: new Map<string, number>() }));
    let label = "";
    let groupNo = "";
    let groupMonths: typeof months = [];
    for (const r of rows) {
      if (r <= head) continue;
      const no = cell(s, r, cNo);
      const dealer = cell(s, r, cDealer);
      const t = cell(s, r, cTowns);
      if (/^\d+$/.test(no)) {
        groupNo = no;
        label = t;
        groupMonths = [];
        for (const m of months) {
          const n = countOf(cell(s, r, m.col)) ?? 0;
          if (n > 0) {
            groupMonths.push(m);
            m.stated.set(no, n);
          }
        }
      } else if (t) label = t;
      const count = countOf(cell(s, r, cCount));
      if (!dealer || count === undefined) continue;
      const split = splitAreaLabel(label);
      const towns = [...new Set(split.towns.map((x) => townKey(x)).filter(Boolean))];
      const net = cNet !== undefined ? countOf(cell(s, r, cNet)) : undefined;
      const code = `${groupNo || "-"}-${dealer}`;
      if (!out.areas.some((a) => a.code === code)) out.areas.push({ code, name: `${groupNo ? `${groupNo}. ` : ""}${label.replace(/^[〇○◯]+/, "")} (${dealer})`.slice(0, 120), towns, households: net ?? count, district: dealer });
      for (const m of groupMonths) {
        m.copies.set(code, (m.copies.get(code) ?? 0) + (net ?? count));
        m.sums.set(groupNo, (m.sums.get(groupNo) ?? 0) + (net ?? count));
      }
    }
    for (const m of months) {
      for (const [no, stated] of m.stated) {
        const sum = m.sums.get(no) ?? 0;
        if (stated !== sum) out.warnings.push(`${m.label}: まとまり ${no} の部数 ${stated.toLocaleString("ja-JP")} 部が、販売店ごとの部数の合計 ${sum.toLocaleString("ja-JP")} 部と合いません。`);
      }
    }
    out.rounds = months.filter((m) => m.copies.size).map((m) => ({ label: m.label, ...(m.month >= 1 && m.month <= 12 ? { month: m.month } : {}), copies: m.copies, total: [...m.copies.values()].reduce((a, b) => a + b, 0) }));
    break;
  }
  if (out.rounds?.length === 1) {
    out.copies = out.rounds[0].copies;
    out.total = out.rounds[0].total;
  } else if (out.rounds && out.rounds.length > 1) {
    out.warnings.push(`このファイルには ${out.rounds.length} 回分 (${out.rounds.map((r) => `${r.label} ${r.total.toLocaleString("ja-JP")}部`).join("・")}) の部数があります。読み込むときに配布の月を選んでください。`);
  }
  return out;
}

/** 読み込む回 (rounds が 2 つ以上のときは配布の月で選ぶ。月が合わなければ undefined) */
export function roundCopies(read: VendorFileRead, month?: number): { copies: Map<string, number>; total: number; label?: string } | undefined {
  const rounds = read.rounds ?? [];
  if (rounds.length <= 1) return { copies: read.copies, total: read.total ?? [...read.copies.values()].reduce((a, b) => a + b, 0), ...(rounds[0] ? { label: rounds[0].label } : {}) };
  const r = rounds.find((x) => x.month === month);
  return r ? { copies: r.copies, total: r.total, label: r.label } : undefined;
}

/* ------------------------------------------------------------------ */
/* ファイルの名前から分かること (どの回の部数表か)                          */
/* ------------------------------------------------------------------ */

export interface VendorFileHints {
  /** 名前に書かれた店舗の略称 (合志・中央・西・玉名 など。stores の shortName で照合) */
  storeWords: string[];
  /** 配布日の候補 (年が分からないときは year なし) */
  dates: { year?: number; month: number; day?: number }[];
  /** 名前に書かれた部数の候補 */
  copies: number[];
  alloc?: "shared" | "store";
}

/**
 * 「【按分】R8.4月2.3日ポス合志店39448枚イベントチラシ.xlsx」「2025年度/2026.4/…」のような名前 (フォルダーを含めてよい) から、
 * 店舗・配布日・部数・按分 / 店舗別 を読む。店舗の略称は storeNames (長い順に照合。「西日本」は店舗の「西」に数えない)
 */
export function vendorFileHints(path: string, storeNames: string[]): VendorFileHints {
  const t = path.normalize("NFKC").replace(/\\/g, "/");
  const segs = t.split("/");
  const base = segs[segs.length - 1].replace(/\.(xlsx|xlsm|xls)$/i, "");
  const folders = segs.slice(0, -1);
  const plain = (s: string) => s.replace(/西日本|ニシニッポン|西部|西区|西原/g, "");
  const storeWords: string[] = [];
  for (const n of [...storeNames].sort((a, b) => b.length - a.length)) {
    if (!n) continue;
    if ([base, ...folders].some((x) => plain(x).includes(n)) && !storeWords.some((w) => w.includes(n))) storeWords.push(n);
  }
  // フォルダーの「2026.4」「2025.10-11」= 年と月
  let folderYear: number | undefined;
  const folderMonths: number[] = [];
  for (const f of folders) {
    const m = /^(20\d{2})[.年](\d{1,2})(?:\s*[-~・]\s*(\d{1,2}))?/.exec(f.trim());
    if (m) {
      folderYear = Number(m[1]);
      folderMonths.length = 0;
      folderMonths.push(Number(m[2]));
      if (m[3]) folderMonths.push(Number(m[3]));
    } else if (/^20\d{2}年(配布|実績)/.test(f.trim())) folderYear ??= Number(f.trim().slice(0, 4)); // 「2025年配布実績」= 暦年
  }
  const dates: VendorFileHints["dates"] = [];
  const push = (year: number | undefined, month: number, day?: number) => {
    if (month < 1 || month > 12 || (day !== undefined && (day < 1 || day > 31))) return;
    if (!dates.some((d) => d.year === year && d.month === month && d.day === day)) dates.push({ ...(year ? { year } : {}), month, ...(day ? { day } : {}) });
  };
  let rest = base;
  // 令和: 「R8.4月2.3日」「R7.12月10-11」「R8.2.11」「R7．5月8.9」
  for (const m of base.matchAll(/R\s*(\d{1,2})\s*[.．]?\s*(\d{1,2})\s*(?:月|[.．])\s*(\d{1,2})/g)) {
    push(2018 + Number(m[1]), Number(m[2]), Number(m[3]));
    rest = rest.replace(m[0], " ");
  }
  for (const m of rest.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})/g)) {
    push(undefined, Number(m[1]), Number(m[2]));
    rest = rest.replace(m[0], " ");
  }
  for (const m of rest.matchAll(/(?<!\d)(\d{1,2})\s*\/\s*(\d{1,2})(?!\d)/g)) {
    push(undefined, Number(m[1]), Number(m[2]));
    rest = rest.replace(m[0], " ");
  }
  // 年の分からない日は、フォルダーの年 (月がフォルダーの月なら) で決める
  for (const d of dates) if (!d.year && folderYear && (!folderMonths.length || folderMonths.includes(d.month))) d.year = folderYear;
  if (!dates.length && folderYear) for (const m of folderMonths) push(folderYear, m);
  const copies: number[] = [];
  for (const m of rest.matchAll(/(?<![\d.])(\d{1,3}(?:,\d{3})+|\d{4,6})(?![\d])/g)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (n >= 2019 && n <= 2035 && !/[枚部]/.test(rest.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1))) continue;
    if (n >= 100 && !copies.includes(n)) copies.push(n);
  }
  const alloc = /按分/.test(base) && !/店舗別/.test(base) ? "shared" : /店舗別/.test(base) && !/按分/.test(base) ? "store" : undefined;
  return { storeWords, dates, copies, ...(alloc ? { alloc } : {}) };
}
