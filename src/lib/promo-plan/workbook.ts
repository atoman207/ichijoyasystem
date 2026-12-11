/**
 * スプレッドシート「年間チラシ計画」の取込 (確認 = planPromoWorkbook / 取込 = applyPromoWorkbook。何度取り込んでも同じ)
 * - 町別反応率 → 反応率エリア (店舗ごと) と過去の年の 配布部数・件数・反応率、年度の予測・配布予定
 * - 個人件数売上 → 年度 × 店舗 × 月 の目標・前年実績、目標の客単価
 * - YYYY年度チラシ計画 (一番新しい年度) → 予算・店舗の配分・単価・MAX と、計画の行 (配布日・種類・内容・按分 / 店舗別・部数)。
 *   その前の年度の計画も取り込む (暦年の町別反応率の実績 = 1〜6 月は前の年度の配布。それより前の年度は取り込まない)
 * 読むのはタブごとの表 (.xlsx は src/lib/xlsx.ts、CSV は 1 つのタブ)。合志店町別反応率 (町別反応率と同じ内容の別案) は読まない
 */
import type { Database, Store } from "@/lib/db/types";
import type { XlsxSheet } from "@/lib/xlsx";
import {
  type IndividualTargets,
  type PlanLine,
  type PromoBudget,
  type PromoMedium,
  type ReactionHistory,
  type ReactionValue,
  type ResponseArea,
  PROMO_AREAS_ID,
  PROMO_INDIVIDUAL_ID,
  PROMO_REACTION_HISTORY_ID,
  areaIdOf,
  planId,
  readAreas,
  readHistory,
  readIndividual,
  readPlan,
  stableKey,
  writeSetting,
} from "./model";
import { splitAreaLabel } from "./towns";

/* ---------------- 表の読み方 ---------------- */

export function colIndex(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function colLetter(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** CSV の行 (2 次元の配列) を 1 つのタブにする */
export function sheetFromGrid(name: string, grid: string[][]): XlsxSheet {
  const rows = new Map<number, Map<string, string>>();
  grid.forEach((r, i) => {
    const m = new Map<string, string>();
    r.forEach((v, j) => {
      if (v !== "") m.set(colLetter(j), v);
    });
    if (m.size) rows.set(i + 1, m);
  });
  return { name, rows };
}

const cellsOf = (s: XlsxSheet, row: number): [string, string][] => [...(s.rows.get(row) ?? new Map<string, string>()).entries()].map(([c, v]) => [c, v.trim()] as [string, string]).filter(([, v]) => v !== "").sort((a, b) => colIndex(a[0]) - colIndex(b[0]));
const at = (s: XlsxSheet, row: number, col: string): string => (s.rows.get(row)?.get(col) ?? "").trim();
const rowNumbers = (s: XlsxSheet): number[] => [...s.rows.keys()].sort((a, b) => a - b);

/** 数字 (「1,234」「#DIV/0!」は値なし) */
export function cellNumber(v: string | undefined): number | undefined {
  const t = (v ?? "").normalize("NFKC").replace(/[,円枚件\s]/g, "");
  if (!t || !/^-?\d+(\.\d+)?(E[+-]?\d+)?$/i.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/* ---------------- 店舗の名前 ---------------- */

export type StoreResolver = (text: string) => string | undefined;

/** 「合志店【300000枚】」「西（目標客単価…）」「玉名」などから店舗 (本部は含めない) */
export function storeResolver(stores: Pick<Store, "id" | "name" | "shortName" | "kind">[]): StoreResolver {
  const list = stores
    .filter((s) => s.kind !== "hq")
    .flatMap((s) => [s.name, s.shortName].filter(Boolean).map((n) => ({ id: s.id, key: n.normalize("NFKC").replace(/\s+/g, "").replace(/店$/, "") })))
    .filter((x) => x.key)
    .sort((a, b) => b.key.length - a.key.length);
  return (text) => {
    const t = (text ?? "").normalize("NFKC").replace(/\s+/g, "");
    if (!t) return undefined;
    for (const x of list) if (t.startsWith(x.key) && (t.length === x.key.length || /^店|^[（(【]/.test(t.slice(x.key.length)))) return x.id;
    return undefined;
  };
}

/* ---------------- 町別反応率 ---------------- */

const YEAR_HEAD = /^(\d{4})年(度)?\s*(反応率予測|反応率実績|反応実績|件数予測|件数実績|配布予定|配布実績)$/;

export interface ParsedArea {
  id: string;
  storeId: string;
  name: string;
  order: number;
  towns: string[];
  exclude: string[];
  review: string[];
  group?: string;
  actual: Record<string, ReactionValue>;
  plan: Record<string, ReactionValue>;
}

export function parseReactionSheet(s: XlsxSheet, storeOf: StoreResolver): { areas: ParsedArea[]; years: number[]; warnings: string[] } {
  const warnings: string[] = [];
  const rows = rowNumbers(s);
  const headRow = rows.find((r) => cellsOf(s, r).filter(([, v]) => YEAR_HEAD.test(v.normalize("NFKC"))).length >= 3);
  if (!headRow) return { areas: [], years: [], warnings: [`「${s.name}」に年ごとの見出し (2025年反応率実績 など) が見つかりません`] };
  const head = cellsOf(s, headRow);
  const blocks: { col: string; storeId: string; label: string }[] = [];
  for (const [c, v] of head) {
    if (YEAR_HEAD.test(v.normalize("NFKC"))) continue;
    const sid = storeOf(v);
    if (sid) blocks.push({ col: c, storeId: sid, label: v });
  }
  if (!blocks.length) return { areas: [], years: [], warnings: [`「${s.name}」の見出しに店舗の名前が見つかりません`] };
  const years = new Set<number>();
  const out: ParsedArea[] = [];
  blocks.forEach((b, bi) => {
    const start = colIndex(b.col);
    const end = bi + 1 < blocks.length ? colIndex(blocks[bi + 1].col) : Infinity;
    const cols: { col: string; year: number; fy: boolean; kind: "rate" | "customers" | "copies"; plan: boolean }[] = [];
    for (const [c, v] of head) {
      const i = colIndex(c);
      if (i <= start || i >= end) continue;
      const m = YEAR_HEAD.exec(v.normalize("NFKC"));
      if (!m) continue;
      const word = m[3];
      const plan = /予測|予定/.test(word);
      cols.push({ col: c, year: Number(m[1]), fy: Boolean(m[2]), kind: /反応/.test(word) ? "rate" : /件数/.test(word) ? "customers" : "copies", plan });
      if (!plan) years.add(Number(m[1]));
    }
    const seen = new Map<string, number>();
    let order = 0;
    for (const r of rows) {
      if (r <= headRow) continue;
      const name = at(s, r, b.col);
      if (!name || /^(トータル|合計|計)$/.test(name) || YEAR_HEAD.test(name)) continue;
      const vals = cols.map((c) => ({ c, v: cellNumber(at(s, r, c.col)) }));
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      const split = splitAreaLabel(name);
      const area: ParsedArea = { id: areaIdOf(b.storeId, n > 1 ? `${name}#${n}` : name), storeId: b.storeId, name, order: order++, towns: split.towns, exclude: split.exclude, review: split.review, group: split.group, actual: {}, plan: {} };
      for (const { c, v } of vals) {
        if (v === undefined) continue;
        const bag = c.plan ? area.plan : area.actual;
        const key = String(c.year);
        const cur = (bag[key] ??= {});
        if (c.kind === "rate") cur.rate = v;
        else if (c.kind === "customers") cur.customers = Math.round(v * 100) / 100;
        else cur.copies = Math.round(v);
      }
      if (!split.towns.length) area.review = [...new Set([...area.review, "町名が読めません"])];
      out.push(area);
    }
  });
  return { areas: out, years: [...years].sort((a, b) => a - b), warnings };
}

/* ---------------- 個人件数売上 ---------------- */

export interface ParsedIndividual {
  fy: number;
  storeId: string;
  unitTarget?: number;
  unitPrior?: number;
  months: Record<string, { target?: number; prior?: number }>;
}

const MONTH_LABEL = /^(\d{1,2})月$/;

export function parseIndividualSheet(s: XlsxSheet, storeOf: StoreResolver, startMonth = 7): { rows: ParsedIndividual[]; warnings: string[] } {
  const rows = rowNumbers(s);
  const out: ParsedIndividual[] = [];
  const warnings: string[] = [];
  const titles = rows.map((r) => ({ r, m: cellsOf(s, r).map(([, v]) => /個人売上目標・実績[（(](\d{4})年度[）)]/.exec(v.normalize("NFKC"))).find(Boolean) })).filter((x) => x.m);
  titles.forEach((t, ti) => {
    const fy = Number(t.m![1]);
    const end = ti + 1 < titles.length ? titles[ti + 1].r : Infinity;
    const body = rows.filter((r) => r > t.r && r < end);
    for (const r of body) {
      const heads = cellsOf(s, r).filter(([, v]) => /目標客単価/.test(v.normalize("NFKC")) || storeOf(v));
      const blocks = heads.map(([c, v]) => ({ c, v, sid: storeOf(v) })).filter((x) => x.sid);
      if (!blocks.length) continue;
      const labels = cellsOf(s, r + 1);
      if (!labels.some(([, v]) => /前年実績/.test(v))) continue;
      blocks.forEach((b, bi) => {
        const start = colIndex(b.c);
        const stop = bi + 1 < blocks.length ? colIndex(blocks[bi + 1].c) : Infinity;
        const find = (re: RegExp) => labels.find(([c, v]) => colIndex(c) >= start && colIndex(c) < stop && re.test(v))?.[0];
        const priorCol = find(/前年実績/);
        const targetCol = find(/^目標$/);
        if (!priorCol || !targetCol) return;
        const text = b.v.normalize("NFKC");
        const ut = /目標客単価[:：]\s*([\d,]+)\s*円/.exec(text);
        const up = /前年[:：]\s*([\d,]+)\s*円/.exec(text);
        const item: ParsedIndividual = { fy, storeId: b.sid!, unitTarget: ut ? Number(ut[1].replace(/,/g, "")) : undefined, unitPrior: up ? Number(up[1].replace(/,/g, "")) : undefined, months: {} };
        for (const mr of body.filter((x) => x > r + 1).slice(0, 16)) {
          const lab = cellsOf(s, mr).find(([c, v]) => colIndex(c) < colIndex(blocks[0].c) && MONTH_LABEL.test(v));
          if (!lab) continue;
          const mon = Number(MONTH_LABEL.exec(lab[1])![1]);
          const y = mon >= startMonth ? fy : fy + 1;
          const key = `${y}-${String(mon).padStart(2, "0")}`;
          const prior = cellNumber(at(s, mr, priorCol));
          const target = cellNumber(at(s, mr, targetCol));
          if (prior !== undefined || target !== undefined) item.months[key] = { prior, target };
          if (mon === (startMonth + 10) % 12 + 1) break;
        }
        if (Object.keys(item.months).length || item.unitTarget !== undefined) out.push(item);
      });
    }
  });
  if (!titles.length) warnings.push(`「${s.name}」に「個人売上目標・実績（YYYY年度）」の見出しが見つかりません`);
  return { rows: out, warnings };
}

/* ---------------- 年度チラシ計画 ---------------- */

export interface ParsedPlan {
  fy: number;
  budget: PromoBudget;
  lines: Omit<PlanLine, "createdBy" | "createdAt">[];
  warnings: string[];
  sheet?: string;
}

export function mediumOfLabel(label: string): PromoMedium {
  const t = label.normalize("NFKC");
  if (/ポス/.test(t)) return "posting";
  if (/すぱいす|スパイス|フリーペーパー/.test(t)) return "freepaper";
  if (/折込|オリコミ|新聞/.test(t)) return "newspaper";
  return "other";
}

/** 「7/4」「9/3.4」「11/26.27」「8/8 折込」→ 配布日 (最初の日) */
export function planDate(text: string, fy: number, startMonth = 7): string | undefined {
  const m = /(\d{1,2})\s*\/\s*(\d{1,2})/.exec(text.normalize("NFKC"));
  if (!m) return undefined;
  const mon = Number(m[1]);
  const day = Number(m[2]);
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return undefined;
  const y = mon >= startMonth ? fy : fy + 1;
  const last = new Date(Date.UTC(y, mon, 0)).getUTCDate();
  return `${y}-${String(mon).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
}

export function parsePlanSheet(s: XlsxSheet, storeOf: StoreResolver, startMonth = 7): ParsedPlan | undefined {
  const rows = rowNumbers(s);
  let fy = 0;
  let titleRow = 0;
  for (const r of rows) {
    const hit = cellsOf(s, r).map(([, v]) => /年間チラシ計画[（(](\d{4})年度[）)]/.exec(v.normalize("NFKC"))).find(Boolean);
    if (hit) {
      fy = Number(hit[1]);
      titleRow = r;
      break;
    }
  }
  if (!fy) return undefined;
  const warnings: string[] = [];
  const budget: PromoBudget = { stores: {}, prices: {}, max: {}, source: "import" };
  let storeRow = 0;
  for (const r of rows.filter((x) => x >= titleRow).slice(0, 8)) {
    for (const [, v] of cellsOf(s, r)) {
      const t = v.normalize("NFKC");
      const total = /(?:按分予算合計|^\s*合計)\s*【\s*(\d+)\s*枚】/.exec(t);
      if (total && budget.totalCopies === undefined) budget.totalCopies = Number(total[1]);
    }
    const st = cellsOf(s, r).filter(([, v]) => /【\s*\d+\s*枚】/.test(v.normalize("NFKC")) && storeOf(v.replace(/【.*$/, "")));
    if (st.length >= 2 && !storeRow) {
      storeRow = r;
      for (const [, v] of st) budget.stores[storeOf(v.replace(/【.*$/, ""))!] = Number(/【\s*(\d+)\s*枚】/.exec(v.normalize("NFKC"))![1]);
    }
  }
  if (!storeRow) return { fy, budget, lines: [], warnings: [`「${s.name}」に店舗の行 (合志店【300000枚】など) が見つかりません`] };
  const blocks = cellsOf(s, storeRow)
    .filter(([, v]) => /【\s*\d+\s*枚】/.test(v.normalize("NFKC")) && storeOf(v.replace(/【.*$/, "")))
    .map(([c, v]) => ({ col: colIndex(c), storeId: storeOf(v.replace(/【.*$/, ""))! }));
  const mediumRow = storeRow + 1;
  const headRow = rows.find((r) => r > storeRow && r <= storeRow + 3 && cellsOf(s, r).filter(([, v]) => v === "日付").length >= 2) ?? storeRow + 2;
  const media: { storeId: string; dateCol: string; countCol: string; label: string; medium: PromoMedium; alloc?: "shared" | "store" }[] = [];
  blocks.forEach((b, bi) => {
    const stop = bi + 1 < blocks.length ? blocks[bi + 1].col : Infinity;
    for (const [c, v] of cellsOf(s, mediumRow)) {
      const i = colIndex(c);
      if (i < b.col || i >= stop || /合計/.test(v)) continue;
      const dateHead = at(s, headRow, c);
      if (dateHead && dateHead !== "日付") continue;
      const lab = v.normalize("NFKC");
      media.push({ storeId: b.storeId, dateCol: c, countCol: colLetter(i + 1), label: v, medium: mediumOfLabel(lab), alloc: /店舗別/.test(lab) ? "store" : /按分/.test(lab) ? "shared" : undefined });
    }
  });
  const totalRow = rows.find((r) => r > headRow && /^合計$/.test(at(s, r, "B"))) ?? Infinity;
  const lines: ParsedPlan["lines"] = [];
  let monthLabel = "";
  for (const r of rows) {
    if (r <= headRow || r >= totalRow) continue;
    const b = at(s, r, "B");
    if (MONTH_LABEL.test(b)) monthLabel = b;
    for (const md of media) {
      const raw = (s.rows.get(r)?.get(md.dateCol) ?? "").trim();
      const copies = cellNumber(at(s, r, md.countCol));
      if (!raw && !copies) continue;
      const parts = raw.normalize("NFKC").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const first = parts[0] ?? "";
      // 「9/3.4」「7/31・8/1」「10/8~10」「1/7-9」まで配布日 (続きの日は日付の書き方に残す)
      const dm = /^(\d{1,2}\s*\/\s*\d{1,2}(?:\s*[.・,、~〜\-－]\s*(?:\d{1,2}\s*\/\s*)?\d{1,2})*)\s*(.*)$/.exec(first);
      const dateText = dm ? dm[1].replace(/\s+/g, "") : "";
      const rest = [dm ? dm[2] : first, ...parts.slice(1)].map((x) => x.trim()).filter(Boolean);
      let alloc = md.alloc;
      const words: string[] = [];
      const notes: string[] = [];
      for (const w of rest) {
        // 「(店舗別)」「(予定)(店舗別)」= かっこの中だけの言葉 → 按分 / 店舗別 とメモ
        if (/^(?:[（(][^（()）]+[）)]\s*)+$/.test(w)) {
          for (const m of w.matchAll(/[（(]([^（()）]+)[）)]/g)) {
            const inner = m[1];
            if (/店舗別/.test(inner)) alloc = "store";
            else if (/按分/.test(inner)) alloc = alloc ?? "shared";
            const extra = inner.replace(/店舗別|按分/g, "").replace(/^[・、\s]+|[・、\s]+$/g, "");
            if (extra) notes.push(extra);
          }
        } else words.push(w);
      }
      let date = dateText ? planDate(dateText, fy, startMonth) : undefined;
      if (!date && monthLabel) {
        const mon = Number(MONTH_LABEL.exec(monthLabel)![1]);
        const y = mon >= startMonth ? fy : fy + 1;
        date = `${y}-${String(mon).padStart(2, "0")}-01`;
      }
      if (!date) {
        warnings.push(`「${s.name}」${r} 行目の「${raw || copies}」は日付が読めません`);
        continue;
      }
      const content = words.join(" ").slice(0, 60);
      let id = `pl_${fy}_${stableKey(`${md.storeId}|${md.dateCol}|${date}|${dateText}|${content}|${copies ?? 0}`)}`;
      for (let k = 2; lines.some((x) => x.id === id); k++) id = `pl_${fy}_${stableKey(`${md.storeId}|${md.dateCol}|${date}|${dateText}|${content}|${copies ?? 0}|${k}`)}`;
      lines.push({ id, storeId: md.storeId, date, dateText: dateText || raw.split(/\r?\n/)[0]?.trim() || undefined, medium: md.medium, content, alloc: alloc ?? "shared", copies: Math.round(copies ?? 0), areas: [], note: notes.length ? notes.join("・") : undefined, source: "import" });
    }
  }
  // 単価 (印刷費・折込費の表)
  const priceHead = rows.find((r) => cellsOf(s, r).some(([, v]) => v === "印刷費"));
  if (priceHead) {
    const head = cellsOf(s, priceHead);
    const printCol = head.find(([, v]) => v === "印刷費")![0];
    const delCol = head.find(([, v]) => /折込費|配布費|ポス費/.test(v))?.[0];
    for (const r of rows.filter((x) => x > priceHead && x <= priceHead + 6)) {
      const label = cellsOf(s, r).find(([c, v]) => colIndex(c) < colIndex(printCol) - 1 && /ポス|折込|すぱいす|フリー/.test(v));
      if (!label) continue;
      const m = mediumOfLabel(label[1]);
      if (budget.prices[m]) continue;
      budget.prices[m] = { print: cellNumber(at(s, r, printCol)), delivery: delCol ? cellNumber(at(s, r, delCol)) : undefined };
    }
  } else warnings.push(`「${s.name}」に単価の表 (印刷費・折込費) が見つかりません`);
  // 配布できる最大の部数 (ポスMAX・新聞折込MAX)
  const maxHead = rows.find((r) => cellsOf(s, r).some(([, v]) => /ポスMAX/i.test(v.normalize("NFKC"))));
  if (maxHead) {
    const head = cellsOf(s, maxHead);
    const cols = head.filter(([, v]) => /MAX/i.test(v.normalize("NFKC"))).map(([c, v]) => ({ c, m: mediumOfLabel(v) }));
    for (const r of rows.filter((x) => x > maxHead && x <= maxHead + 8)) {
      const name = cellsOf(s, r).find(([c, v]) => colIndex(c) < colIndex(cols[0].c) && storeOf(v));
      if (!name) continue;
      const sid = storeOf(name[1])!;
      const row: Partial<Record<PromoMedium, number>> = {};
      for (const c of cols) {
        const v = cellNumber(at(s, r, c.c));
        if (v !== undefined) row[c.m] = Math.round(v);
      }
      budget.max[sid] = row;
    }
  }
  return { fy, budget, lines, warnings };
}

/* ---------------- 確認と取込 ---------------- */

export interface WorkbookPlan {
  areas: ParsedArea[];
  historyYears: number[];
  individual: ParsedIndividual[];
  plan?: ParsedPlan;
  /** その前の年度の計画 (plan.fy − 1) */
  prior?: ParsedPlan;
  /** 読んだタブ */
  sheets: string[];
  /** 読まなかったタブ */
  skipped: string[];
  warnings: string[];
  /** 町名に分けきれなかったエリア (人が確かめる) */
  review: { storeId: string; name: string; review: string[] }[];
  counts: {
    areas: number;
    newAreas: number;
    towns: number;
    historyRows: number;
    individualStores: number;
    planLines: number;
    newLines: number;
    updatedLines: number;
    removedLines: number;
    keptLines: number;
    /** 前の年度の計画の行 */
    priorLines: number;
    newPriorLines: number;
  };
}

export function planPromoWorkbook(db: Pick<Database, "stores" | "settings">, sheets: XlsxSheet[], startMonth = 7): WorkbookPlan {
  const storeOf = storeResolver(db.stores);
  const warnings: string[] = [];
  const read: string[] = [];
  const skipped: string[] = [];
  let areas: ParsedArea[] = [];
  let historyYears: number[] = [];
  let individual: ParsedIndividual[] = [];
  const plans: ParsedPlan[] = [];
  for (const s of sheets) {
    const name = s.name.normalize("NFKC").trim();
    if (/^町別反応率$/.test(name)) {
      const r = parseReactionSheet(s, storeOf);
      areas = r.areas;
      historyYears = r.years;
      warnings.push(...r.warnings);
      read.push(s.name);
    } else if (/^個人件数売上/.test(name)) {
      const r = parseIndividualSheet(s, storeOf, startMonth);
      individual = r.rows;
      warnings.push(...r.warnings);
      read.push(s.name);
    } else if (/^\d{4}年度チラシ計画$/.test(name.replace(/\s+/g, ""))) {
      const p = parsePlanSheet(s, storeOf, startMonth);
      if (p) plans.push({ ...p, sheet: s.name });
      else skipped.push(s.name);
    } else skipped.push(s.name);
  }
  const plan = plans.sort((a, b) => b.fy - a.fy)[0];
  const prior = plan ? plans.find((p) => p.fy === plan.fy - 1) : undefined;
  if (plan) {
    read.push(plan.sheet ?? `${plan.fy}年度チラシ計画`);
    warnings.push(...plan.warnings);
    if (prior) {
      read.push(prior.sheet ?? `${prior.fy}年度チラシ計画`);
      warnings.push(...prior.warnings);
    }
    for (const p of plans) if (p !== plan && p !== prior) skipped.push(`${p.sheet?.trim() ?? `${p.fy}年度チラシ計画`} (2 年度より前の計画は取り込みません)`);
  }
  const priorExisting = prior ? new Set(readPlan(db, prior.fy).lines.map((l) => l.id)) : new Set<string>();
  const existingAreas = new Set(readAreas(db).map((a) => a.id));
  const existingLines = plan ? new Map(readPlan(db, plan.fy).lines.map((l) => [l.id, l])) : new Map<string, PlanLine>();
  const newIds = new Set(plan?.lines.map((l) => l.id) ?? []);
  let updated = 0;
  let kept = 0;
  for (const l of plan?.lines ?? []) {
    const cur = existingLines.get(l.id);
    if (!cur) continue;
    if (cur.updatedAt || cur.areas.length || cur.ordered || cur.distributed) kept++;
    else if (cur.copies !== l.copies || cur.content !== l.content || cur.date !== l.date || cur.alloc !== l.alloc || cur.medium !== l.medium || cur.note !== l.note) updated++;
  }
  const removed = [...existingLines.values()].filter((l) => removableLine(l) && !newIds.has(l.id)).length;
  const towns = new Set(areas.flatMap((a) => a.towns));
  return {
    areas,
    historyYears,
    individual,
    plan,
    ...(prior ? { prior } : {}),
    sheets: read,
    skipped,
    warnings,
    review: areas.filter((a) => a.review.length).map((a) => ({ storeId: a.storeId, name: a.name, review: a.review })),
    counts: {
      areas: areas.length,
      newAreas: areas.filter((a) => !existingAreas.has(a.id)).length,
      towns: towns.size,
      historyRows: areas.reduce((n, a) => n + Object.keys(a.actual).length + Object.keys(a.plan).length, 0),
      individualStores: individual.length,
      planLines: plan?.lines.length ?? 0,
      newLines: (plan?.lines ?? []).filter((l) => !existingLines.has(l.id)).length,
      updatedLines: updated,
      removedLines: removed,
      keptLines: kept,
      priorLines: prior?.lines.length ?? 0,
      newPriorLines: (prior?.lines ?? []).filter((l) => !priorExisting.has(l.id)).length,
    },
  };
}

/** 取込で消してよい行 (取込で作り、画面で直していない・発注も配布もしていない) */
const removableLine = (l: PlanLine) => l.source === "import" && !l.updatedAt && !l.areas.length && !l.ordered && !l.distributed;

export function planSummary(p: WorkbookPlan): string {
  const c = p.counts;
  const parts = [`反応率エリア ${c.areas} 件 (新しく ${c.newAreas} 件・町名 ${c.towns} 件)`, `過去の年の値 ${c.historyRows} 件 (${p.historyYears.join("・") || "なし"} 年)`, `個人件数売上の目標 ${c.individualStores} 件 (年度 × 店舗)`];
  if (p.plan) parts.push(`${p.plan.fy}年度の計画の行 ${c.planLines} 件 (新しく ${c.newLines} 件・更新 ${c.updatedLines} 件・画面で直した行はそのまま ${c.keptLines} 件・なくなった行 ${c.removedLines} 件)`);
  if (p.prior) parts.push(`${p.prior.fy}年度 (前の年度) の計画の行 ${c.priorLines} 件 (新しく ${c.newPriorLines} 件)`);
  return parts.join(" / ");
}

/** 取込。画面で直したエリアの町名・計画の行・目標は変えない */
export function applyPromoWorkbook(db: Pick<Database, "stores" | "settings">, p: WorkbookPlan, by: string, at: string): void {
  // 反応率エリア
  if (p.areas.length) {
    const cur = readAreas(db);
    const byId = new Map(cur.map((a) => [a.id, a]));
    const next: ResponseArea[] = [];
    const seen = new Set<string>();
    for (const a of p.areas) {
      const old = byId.get(a.id);
      seen.add(a.id);
      next.push(old ? { ...old, order: a.order } : { id: a.id, storeId: a.storeId, name: a.name, towns: a.towns, exclude: a.exclude, review: a.review, group: a.group, order: a.order });
    }
    // 取込にないエリア (画面で足したもの) は取り込んだエリアの後ろ (何度取り込んでも同じ並び)
    for (const a of cur) if (!seen.has(a.id)) next.push(a.order >= 10_000 ? a : { ...a, order: 10_000 + a.order });
    writeSetting(db, PROMO_AREAS_ID, { areas: next }, by, at);
    // 過去の年
    const h: ReactionHistory = readHistory(db);
    for (const a of p.areas) h.areas[a.id] = { actual: a.actual, plan: a.plan };
    h.years = [...new Set([...h.years, ...p.historyYears])].sort((x, y) => x - y);
    writeSetting(db, PROMO_REACTION_HISTORY_ID, { areas: h.areas, years: h.years, importedAt: at, importedBy: by }, by, at);
  }
  // 個人件数売上
  if (p.individual.length) {
    const cur: IndividualTargets = readIndividual(db);
    for (const r of p.individual) {
      const y = (cur[String(r.fy)] ??= {});
      if (y[r.storeId]?.manual) continue;
      y[r.storeId] = { unitTarget: r.unitTarget, unitPrior: r.unitPrior, months: r.months };
    }
    writeSetting(db, PROMO_INDIVIDUAL_ID, { years: cur }, by, at);
  }
  // 年度の計画 (今の年度と前の年度)
  for (const plan of [p.plan, p.prior]) {
    if (!plan) continue;
    const cur = readPlan(db, plan.fy);
    const budget = cur.budget.source === "screen" ? cur.budget : plan.budget;
    const old = new Map(cur.lines.map((l) => [l.id, l]));
    const ids = new Set(plan.lines.map((l) => l.id));
    const lines: PlanLine[] = [];
    for (const l of plan.lines) {
      const o = old.get(l.id);
      if (o && (o.updatedAt || o.areas.length || o.ordered || o.distributed)) lines.push(o);
      else lines.push({ ...l, createdBy: o?.createdBy ?? by, createdAt: o?.createdAt ?? at });
    }
    for (const l of cur.lines) if (!ids.has(l.id) && !removableLine(l)) lines.push(l);
    writeSetting(db, planId(plan.fy), { budget, lines }, by, at);
  }
}
