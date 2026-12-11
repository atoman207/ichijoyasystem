import type { SharedColumn, SharedFilter, SharedFilterOp, SharedSort, SharedTotal, SharedValue, SharedView } from "@/lib/db/types-shared";
import { choiceKey, fmtMoney, fmtNumber, half, isEmptyValue, numericOf, parseDateText, parseNumberText } from "./columns";

/**
 * 共有の表の並べ替え・絞り込み・検索・合計 (画面・印刷・書き出し・AI アシスタントで同じ計算)。import は型と columns.ts だけ
 */

export interface QueryRow {
  id: string;
  seq: number;
  cells: Record<string, SharedValue>;
  /** セルの表示の文字 (列の ID → 文字) */
  text: Record<string, string>;
}

export interface QueryState {
  sort: SharedSort[];
  filters: SharedFilter[];
  search?: string;
}

export const FILTER_OPS: { op: SharedFilterOp; label: string; needsValue: boolean }[] = [
  { op: "contains", label: "を含む", needsValue: true },
  { op: "eq", label: "と同じ", needsValue: true },
  { op: "ne", label: "と違う", needsValue: true },
  { op: "gte", label: "以上", needsValue: true },
  { op: "lte", label: "以下", needsValue: true },
  { op: "gt", label: "より大きい (後)", needsValue: true },
  { op: "lt", label: "より小さい (前)", needsValue: true },
  { op: "empty", label: "が空欄", needsValue: false },
  { op: "notEmpty", label: "が空欄でない", needsValue: false },
];

const norm = (s: string) => choiceKey(s);

/** 列の値の比べ方 (数・日付・チェックは値で、ほかは表示の文字で) */
function compareCell(col: SharedColumn, a: QueryRow, b: QueryRow): number {
  const va = a.cells[col.id];
  const vb = b.cells[col.id];
  const ea = isEmptyValue(va) && col.type !== "check";
  const eb = isEmptyValue(vb) && col.type !== "check";
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1; // 空欄は後ろ
  if (col.type === "number" || col.type === "money") return (numericOf(va) ?? 0) - (numericOf(vb) ?? 0);
  if (col.type === "check") return (va === true ? 1 : 0) - (vb === true ? 1 : 0);
  if (col.type === "date") return String(va).localeCompare(String(vb));
  if (col.type === "choice" && col.choices?.length) {
    const ia = col.choices.indexOf(String(va));
    const ib = col.choices.indexOf(String(vb));
    if (ia >= 0 && ib >= 0) return ia - ib;
  }
  return (a.text[col.id] ?? "").localeCompare(b.text[col.id] ?? "", "ja");
}

/** 絞り込みの 1 つの条件に合うか */
export function matchFilter(col: SharedColumn, row: QueryRow, f: SharedFilter, baseYear = new Date().getFullYear()): boolean {
  const v = row.cells[col.id];
  const text = row.text[col.id] ?? "";
  const empty = col.type === "check" ? v !== true : isEmptyValue(v);
  if (f.op === "empty") return empty;
  if (f.op === "notEmpty") return !empty;
  const want = (f.value ?? "").trim();
  if (col.type === "check") {
    const on = /^(✓|はい|済|true|1|on|〇|○)$/i.test(half(want));
    if (f.op === "eq") return (v === true) === on;
    if (f.op === "ne") return (v === true) !== on;
    return text.includes(want);
  }
  if (f.op === "contains") return norm(text).includes(norm(want));
  if (col.type === "number" || col.type === "money" || col.type === "date") {
    let a: number | string | null;
    let b: number | string | null;
    if (col.type === "date") {
      a = typeof v === "string" ? v : null;
      const p = parseDateText(want, { baseYear });
      b = p.ok ? p.value : null;
    } else {
      a = numericOf(v);
      const p = parseNumberText(want);
      b = p.ok ? p.value : null;
    }
    if (b === null) return f.op === "eq" ? norm(text) === norm(want) : f.op === "ne" ? norm(text) !== norm(want) : false;
    if (a === null) return f.op === "ne";
    const c = a < b ? -1 : a > b ? 1 : 0;
    if (f.op === "eq") return c === 0;
    if (f.op === "ne") return c !== 0;
    if (f.op === "gt") return c > 0;
    if (f.op === "gte") return c >= 0;
    if (f.op === "lt") return c < 0;
    if (f.op === "lte") return c <= 0;
    return false;
  }
  if (col.type === "multi" && Array.isArray(v) && (f.op === "eq" || f.op === "ne")) {
    const has = (v as string[]).some((x) => norm(x) === norm(want));
    return f.op === "eq" ? has : !has;
  }
  const c = (text || "").localeCompare(want, "ja");
  if (f.op === "eq") return norm(text) === norm(want);
  if (f.op === "ne") return norm(text) !== norm(want);
  if (f.op === "gt") return c > 0;
  if (f.op === "gte") return c >= 0;
  if (f.op === "lt") return c < 0;
  if (f.op === "lte") return c <= 0;
  return true;
}

/** 検索の言葉 (空白で区切った言葉がすべてどこかの列にある行) */
export function matchSearch(row: QueryRow, columns: SharedColumn[], search: string): boolean {
  const words = search.split(/[\s　]+/).map(norm).filter(Boolean);
  if (!words.length) return true;
  const all = norm(columns.map((c) => row.text[c.id] ?? "").join(" "));
  return words.every((w) => all.includes(w));
}

/** 絞り込み・検索・並べ替え (並べ替えのない行は追加した順) */
export function applyQuery<T extends QueryRow>(rows: T[], columns: SharedColumn[], q: QueryState, baseYear?: number): T[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const filters = q.filters.filter((f) => byId.has(f.col));
  let out = rows.filter((r) => filters.every((f) => matchFilter(byId.get(f.col)!, r, f, baseYear)) && (!q.search || matchSearch(r, columns, q.search)));
  const sort = q.sort.filter((s) => byId.has(s.col));
  out = [...out].sort((a, b) => {
    for (const s of sort) {
      const c = compareCell(byId.get(s.col)!, a, b);
      if (c !== 0) return s.dir === "desc" ? -c : c;
    }
    return a.seq - b.seq;
  });
  return out;
}

/** 合計・件数・平均の値 (表示の文字)。件数は空欄でないセル (チェックはチェックした数) */
export function totalOf(col: SharedColumn, rows: QueryRow[], kind: SharedTotal): string {
  if (kind === "count") {
    const n = rows.filter((r) => (col.type === "check" ? r.cells[col.id] === true : !isEmptyValue(r.cells[col.id]))).length;
    return `${n.toLocaleString("ja-JP")} 件`;
  }
  const nums = rows.map((r) => numericOf(r.cells[col.id])).filter((x): x is number => x !== null);
  if (!nums.length) return "-";
  const sum = nums.reduce((a, b) => a + b, 0);
  const v = kind === "sum" ? sum : sum / nums.length;
  return col.type === "money" ? fmtMoney(v) : fmtNumber(Math.round(v * 100) / 100);
}

/** 合計を出せる種類 (数値・金額は合計・平均も、ほかは件数だけ) */
export const totalsFor = (col: Pick<SharedColumn, "type">): SharedTotal[] => (col.type === "number" || col.type === "money" ? ["sum", "avg", "count"] : ["count"]);

/** 保存した表示 → 並べ替え・絞り込みの状態 */
export const viewState = (v: Pick<SharedView, "sort" | "filters" | "search"> | undefined): QueryState => ({ sort: v?.sort ?? [], filters: v?.filters ?? [], search: v?.search });

/** 画面の状態の文字 (印刷・書き出しの URL の ?state=。base64url の JSON) を読む。読めない値は捨てる */
export function parseStateParam(s: string | undefined | null): (QueryState & { hidden?: string[]; totals?: Record<string, SharedTotal> }) | null {
  if (!s) return null;
  try {
    const json = typeof Buffer !== "undefined" ? Buffer.from(s, "base64url").toString("utf8") : new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    const o = JSON.parse(json) as Record<string, unknown>;
    const ops = new Set(FILTER_OPS.map((x) => x.op));
    const sort = Array.isArray(o.sort) ? (o.sort as SharedSort[]).filter((x) => x && typeof x.col === "string" && (x.dir === "asc" || x.dir === "desc")).slice(0, 5) : [];
    const filters = Array.isArray(o.filters) ? (o.filters as SharedFilter[]).filter((x) => x && typeof x.col === "string" && ops.has(x.op)).map((x) => ({ col: x.col, op: x.op, value: typeof x.value === "string" ? x.value.slice(0, 200) : undefined })).slice(0, 20) : [];
    const hidden = Array.isArray(o.hidden) ? (o.hidden as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 100) : undefined;
    const totals: Record<string, SharedTotal> = {};
    if (o.totals && typeof o.totals === "object") for (const [k, v] of Object.entries(o.totals as Record<string, unknown>).slice(0, 100)) if (v === "sum" || v === "count" || v === "avg") totals[k] = v;
    return { sort, filters, search: typeof o.search === "string" ? o.search.slice(0, 200) : undefined, hidden, totals };
  } catch {
    return null;
  }
}

/** 画面の状態 → ?state= の文字 (ブラウザー) */
export function stateParam(q: QueryState & { hidden?: string[]; totals?: Record<string, SharedTotal> }): string {
  const json = JSON.stringify({ sort: q.sort, filters: q.filters, search: q.search || undefined, hidden: q.hidden?.length ? q.hidden : undefined, totals: q.totals && Object.keys(q.totals).length ? q.totals : undefined });
  const b64 = typeof Buffer !== "undefined" ? Buffer.from(json, "utf8").toString("base64") : btoa(Array.from(new TextEncoder().encode(json), (b) => String.fromCharCode(b)).join(""));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
