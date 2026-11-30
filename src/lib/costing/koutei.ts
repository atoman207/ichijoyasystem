/**
 * リフォーム工事の工程表 (オプション機能「AI によるリフォーム見積の作成」第 1 段階 (7)。お客様の「工事予定日・工程表.xlsx」の書式)
 * ------------------------------------------------------------
 * 見積の工事項目 (解体 → 土間 → フェンス → カーポート など) から 工程 (行の見出し・棒に書く文字・日数・順番) の案を作り、
 * 着工日から休業日を避けて日程を組む。日付の計算はすべてここ (AI は工程の並びと日数の案を出すだけ)。
 * - 工程の始め方: after = 基準の工程 (空なら前の工程すべて) が終わった次の作業日から (待ち = 養生などの日数をあける) /
 *   with = 基準の工程と同じ日に始める (電気・給排水など別の職人が並んで入る) / date = 開始日を指定
 * - 休業日 (休日カレンダー) は作業しない (工程ごとに「休業日も作業する」を選べる)
 * - 表の形はお客様の工程表と同じ: 1 行 = 工事 (A 列の見出し)、日付の列に棒 (重ならない工程は同じ行、重なる工程は次の行)
 * import なし (画面・サーバー・テストで共通)。テストは npm run test:costing (koutei.test.mjs)
 */

export type KoteiMode = "after" | "with" | "date";

export interface KoteiTask {
  id: string;
  /** 行の見出し (工程表の A 列: 解体工事・ダイニングキッチン工事 など) */
  group: string;
  /** 棒に書く文字 (床・天井・壁 / キッチン組 など。空なら見出しのまま) */
  label: string;
  /** 作業日数 (休業日を除いた日数。1〜60) */
  days: number;
  mode: KoteiMode;
  /** 基準の工程 (after・with)。空 = after は前の工程すべてのあと・with は直前の工程と同じ日 */
  ref?: string;
  /** 待ちの日数 (after のとき。コンクリートの養生など。作業日で数える) */
  lag?: number;
  /** 開始日 (mode = date) */
  start?: string;
  /** 協力業者 (業者名) */
  vendor?: string;
  /** 見積の項目 (原価・粗利の計算の項目 ID・見積の明細の行番号) */
  itemIds?: string[];
  note?: string;
  /** 休業日も作業する */
  workOnClosed?: boolean;
}

export interface KoteiState {
  /** 着工日 (YYYY-MM-DD) */
  start: string;
  tasks: KoteiTask[];
  /** 備考 (工程表の下の欄) */
  remarks: string;
}

export const KOUTEI_REMARKS = "※工程は多少変動の可能性有り";
export const MAX_TASKS = 40;
export const MAX_DAYS = 60;
/** 工程表の 1 枚の日数 (お客様の工程表は B〜S 列の 18 日) */
export const SHEET_DAYS = 18;

/** 区分ごとの工程の目安 (設定で変えられる。costing の区分の key → 工程) */
export interface KoteiPreset {
  /** 原価・粗利の計算の区分の key (calc.ts の categories)。"*" はどの区分にも当たらないとき */
  category: string;
  /** 行の見出し */
  group: string;
  /** 並び (小さいほど先) */
  order: number;
  days: number;
  /** 前の工程と同時に始める */
  parallel?: boolean;
  /** この言葉の項目は待ち (養生) の日数を足す: 「コンクリ:3」 */
  cure?: { words: string[]; days: number };
}

export const DEFAULT_KOUTEI_PRESETS: KoteiPreset[] = [
  { category: "demolition", group: "解体・撤去工事", order: 10, days: 2 },
  { category: "earth", group: "土工事・土間工事", order: 20, days: 3, cure: { words: ["土間", "コンクリ", "ｺﾝｸﾘ", "基礎"], days: 3 } },
  { category: "interior", group: "内装工事", order: 30, days: 3 },
  { category: "equipment", group: "電気・設備工事", order: 35, days: 1, parallel: true },
  { category: "product", group: "商品の取付工事", order: 40, days: 2 },
  { category: "other", group: "その他の工事", order: 50, days: 1 },
];

/* ------------------------------------------------------------------ */
/* 日付                                                                */
/* ------------------------------------------------------------------ */

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const ymd = (d: string) => d.split("-").map(Number) as [number, number, number];
export const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
export function addDays(d: string, n: number): string {
  const [y, m, day] = ymd(d);
  return new Date(Date.UTC(y, m - 1, day + n)).toISOString().slice(0, 10);
}
export const weekdayOf = (d: string) => {
  const [y, m, day] = ymd(d);
  return WD[new Date(Date.UTC(y, m - 1, day)).getUTCDay()];
};
/** 12/20 */
export const mdOf = (d: string) => `${ymd(d)[1]}/${ymd(d)[2]}`;
/** 12月20日（火） */
export const jpDateOf = (d: string) => `${ymd(d)[1]}月${ymd(d)[2]}日（${weekdayOf(d)}）`;

type Closed = (date: string) => boolean;

/** 画面の休業日の判定 (サーバーで作った休業日の一覧 from〜to。範囲の外は日曜だけ) */
export function closedFromList(v: { closed: string[]; closedFrom: string; closedTo: string }): Closed {
  const set = new Set(v.closed);
  return (d) => {
    if (d >= v.closedFrom && d <= v.closedTo) return set.has(d);
    const [y, m, day] = ymd(d);
    return new Date(Date.UTC(y, m - 1, day)).getUTCDay() === 0;
  };
}

/** d 以降の最初の作業日 */
function workdayFrom(d: string, closed: Closed, any: boolean): string {
  let x = d;
  for (let i = 0; i < 120 && !any && closed(x); i++) x = addDays(x, 1);
  return x;
}

/* ------------------------------------------------------------------ */
/* 日程の計算                                                          */
/* ------------------------------------------------------------------ */

export interface KoteiTaskPlan {
  id: string;
  start: string;
  end: string;
  /** 作業する日 (休業日を除く) */
  dates: string[];
}

export interface KoteiPlan {
  tasks: KoteiTaskPlan[];
  start?: string;
  end?: string;
  /** 作業日数 (全体。休業日を除く) */
  workdays: number;
  warnings: string[];
}

/** 工程の日程を組む。closed = 休業日か (休日カレンダー) */
export function planKotei(state: KoteiState, closed: Closed): KoteiPlan {
  const warnings: string[] = [];
  const done = new Map<string, KoteiTaskPlan>();
  const out: KoteiTaskPlan[] = [];
  const ids = new Set(state.tasks.map((t) => t.id));
  const base = isDate(state.start) ? state.start : undefined;
  if (!base) warnings.push("着工日を入れてください。");
  const start0 = base ?? "2000-01-01";
  state.tasks.forEach((t, i) => {
    const prev = i > 0 ? out[i - 1] : undefined;
    // 基準の工程: 自分より前の工程だけ (後ろの工程・自分を指したら直前の工程)
    let refPlan = prev;
    if (t.ref) {
      const r = done.get(t.ref);
      if (r) refPlan = r;
      else if (ids.has(t.ref)) warnings.push(`「${t.label || t.group}」の基準の工程が後ろにあるため、直前の工程を基準にしました。`);
    }
    const any = Boolean(t.workOnClosed);
    let from: string;
    if (t.mode === "date" && isDate(t.start)) {
      from = t.start;
      if (base && from < base) warnings.push(`「${t.label || t.group}」の開始日 ${mdOf(from)} が着工日より前です。`);
    } else if (t.mode === "with" && refPlan) {
      from = refPlan.start;
    } else if (refPlan) {
      // 基準の工程 (指定がなければ、前の工程すべて = 同時に進めた工程も含めて最後に終わる日) の次の作業日 + 待ちの日数 (作業日で数える)
      const end = t.ref && done.has(t.ref) ? refPlan.end : out.reduce((m, x) => (x.end > m ? x.end : m), refPlan.end);
      from = workdayFrom(addDays(end, 1), closed, any);
      for (let k = 0; k < Math.max(0, Math.min(30, Math.round(t.lag ?? 0))); k++) from = workdayFrom(addDays(from, 1), closed, any);
    } else {
      from = start0;
    }
    from = workdayFrom(from, closed, any);
    const days = Math.max(1, Math.min(MAX_DAYS, Math.round(t.days || 1)));
    const dates: string[] = [];
    let d = from;
    for (let guard = 0; dates.length < days && guard < 400; guard++) {
      if (any || !closed(d)) dates.push(d);
      d = addDays(d, 1);
    }
    const p: KoteiTaskPlan = { id: t.id, start: dates[0] ?? from, end: dates.at(-1) ?? from, dates };
    done.set(t.id, p);
    out.push(p);
  });
  const all = new Set(out.flatMap((p) => p.dates));
  const starts = out.map((p) => p.start).sort();
  const ends = out.map((p) => p.end).sort();
  return { tasks: out, start: starts[0], end: ends.at(-1), workdays: all.size, warnings };
}

/** 予定表に載せる区切り (工程ごとに、続いた作業日のまとまり。休業日で分ける) */
export function eventSegments(plan: KoteiPlan): { taskId: string; from: string; to: string; n: number }[] {
  const out: { taskId: string; from: string; to: string; n: number }[] = [];
  for (const p of plan.tasks) {
    let seg: { taskId: string; from: string; to: string; n: number } | undefined;
    for (const d of p.dates) {
      if (seg && addDays(seg.to, 1) === d) seg.to = d;
      else {
        seg = { taskId: p.id, from: d, to: d, n: out.filter((x) => x.taskId === p.id).length };
        out.push(seg);
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 表 (お客様の工程表の形)                                              */
/* ------------------------------------------------------------------ */

export interface GanttBar {
  taskId: string;
  /** 列 (0 = 1 日目) */
  col: number;
  span: number;
  label: string;
  /** 前の枚から続く・次の枚に続く */
  cont?: "left" | "right" | "both";
}

export interface GanttRow {
  group: string;
  /** 見出しの行の 1 行目か (2 行目以降は見出しを空にする) */
  first: boolean;
  bars: GanttBar[];
}

export interface GanttPage {
  days: { date: string; md: string; day: number; month: number; wd: string; closed: boolean }[];
  rows: GanttRow[];
}

/**
 * 工程表の表を作る。1 枚 = days 日 (既定 18 日 = お客様の工程表)。
 * 行 = 見出し (同じ見出しの工程は、日が重ならなければ同じ行・重なれば次の行)。棒 = 工程の最初の作業日〜最後の作業日 (間の休業日も含めて 1 本)
 */
export function ganttPages(state: KoteiState, plan: KoteiPlan, closed: Closed, days = SHEET_DAYS): GanttPage[] {
  if (!plan.start || !plan.end) return [];
  const total = Math.min(366, Math.round((Date.parse(`${plan.end}T00:00:00Z`) - Date.parse(`${plan.start}T00:00:00Z`)) / 86400000) + 1);
  // 見出しごとの行 (重ならないものを同じ行に)
  const lanes: { group: string; bars: { taskId: string; s: number; e: number; label: string }[] }[] = [];
  const order: string[] = [];
  const byId = new Map(plan.tasks.map((p) => [p.id, p]));
  const off = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${plan.start}T00:00:00Z`)) / 86400000);
  for (const t of state.tasks) {
    const p = byId.get(t.id);
    if (!p || !p.dates.length) continue;
    const group = t.group.trim() || "工事";
    if (!order.includes(group)) order.push(group);
    const s = off(p.start);
    const e = off(p.end);
    const mine = lanes.filter((l) => l.group === group);
    const lane = mine.find((l) => l.bars.every((b) => e < b.s || s > b.e));
    const bar = { taskId: t.id, s, e, label: t.label.trim() };
    if (lane) lane.bars.push(bar);
    else lanes.push({ group, bars: [bar] });
  }
  const sorted = order.flatMap((g) => lanes.filter((l) => l.group === g));
  const pages: GanttPage[] = [];
  for (let p0 = 0; p0 < total; p0 += days) {
    const n = Math.min(days, total - p0);
    const dayList = Array.from({ length: days }, (_, i) => {
      const date = addDays(plan.start!, p0 + i);
      const [, m, d] = ymd(date);
      return { date, md: mdOf(date), day: d, month: m, wd: weekdayOf(date), closed: i < n && closed(date) };
    });
    const seen = new Set<string>();
    const rows: GanttRow[] = sorted.map((l) => {
      const first = !seen.has(l.group);
      seen.add(l.group);
      const bars: GanttBar[] = l.bars
        .filter((b) => b.e >= p0 && b.s < p0 + n)
        .map((b) => {
          const col = Math.max(0, b.s - p0);
          const end = Math.min(n - 1, b.e - p0);
          const left = b.s < p0;
          const right = b.e > p0 + n - 1;
          return { taskId: b.taskId, col, span: end - col + 1, label: b.label, ...(left || right ? { cont: left && right ? "both" : left ? "left" : "right" } : {}) } as GanttBar;
        })
        .sort((a, b) => a.col - b.col);
      return { group: l.group, first, bars };
    });
    pages.push({ days: dayList, rows });
  }
  return pages;
}

/* ------------------------------------------------------------------ */
/* 案 (AI なし: 区分ごとの目安)                                         */
/* ------------------------------------------------------------------ */

export interface KoteiSourceItem {
  id: string;
  name: string;
  spec?: string;
  qty?: number;
  unit?: string;
  /** 区分 (原価・粗利の計算の区分の key。なければ品名から) */
  category?: string;
  categoryLabel?: string;
}

/** 現場管理費・諸経費・法定福利費など、工程にならない項目 */
export const NOT_WORK_RE = /諸経費|現場管理|法定福利|管理費|共通仮設|値引|出精|運搬費$|交通費|駐車|重機回送|回送|輸送費/;

/**
 * 見積の項目から工程の案を作る (AI が使えないとき・AI の答えが使えないとき)。
 * 区分ごとに 1 つの工程 (目安の日数。土間・コンクリートの項目があれば次の工程の前に養生の日数)、区分の目安の順に並べる
 */
export function ruleDraft(items: KoteiSourceItem[], presets: KoteiPreset[], start: string, nid: () => string): KoteiState {
  const byCat = new Map<string, KoteiSourceItem[]>();
  for (const it of items) {
    if (NOT_WORK_RE.test(it.name.normalize("NFKC"))) continue;
    const key = presets.some((p) => p.category === it.category) ? it.category! : "other";
    byCat.set(key, [...(byCat.get(key) ?? []), it]);
  }
  const pre = (key: string) => presets.find((p) => p.category === key) ?? presets.find((p) => p.category === "other") ?? { category: key, group: "工事", order: 99, days: 1 };
  const keys = [...byCat.keys()].sort((a, b) => pre(a).order - pre(b).order);
  const tasks: KoteiTask[] = [];
  let lagNext = 0;
  for (const key of keys) {
    const p = pre(key);
    const its = byCat.get(key)!;
    const names = [...new Set(its.map((i) => i.name.replace(/工事$|工$/, "").trim()).filter(Boolean))];
    const label = names.slice(0, 3).join("・") + (names.length > 3 ? " ほか" : "");
    const extra = Math.max(0, Math.min(5, Math.floor((its.length - 1) / 3)));
    tasks.push({ id: nid(), group: p.group, label, days: Math.min(MAX_DAYS, p.days + extra), mode: p.parallel && tasks.length ? "with" : "after", ...(lagNext && !p.parallel ? { lag: lagNext } : {}), itemIds: its.map((i) => i.id) });
    if (!p.parallel) lagNext = p.cure && its.some((i) => p.cure!.words.some((w) => `${i.name} ${i.spec ?? ""}`.normalize("NFKC").includes(w.normalize("NFKC")))) ? p.cure.days : 0;
  }
  return { start, tasks, remarks: KOUTEI_REMARKS };
}

/* ------------------------------------------------------------------ */
/* 入力のそろえ方                                                      */
/* ------------------------------------------------------------------ */

const s = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function cleanKotei(raw: unknown, fallbackStart: string): KoteiState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const tasks: KoteiTask[] = (Array.isArray(r.tasks) ? r.tasks : []).slice(0, MAX_TASKS).flatMap((x) => {
    const t = (x ?? {}) as Record<string, unknown>;
    const id = s(t.id, 40);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const mode: KoteiMode = t.mode === "with" || t.mode === "date" ? t.mode : "after";
    const days = Math.max(1, Math.min(MAX_DAYS, Math.round(Number(t.days) || 1)));
    const lag = Math.max(0, Math.min(30, Math.round(Number(t.lag) || 0)));
    const group = s(t.group, 40) || "工事";
    return [
      {
        id,
        group,
        label: s(t.label, 60),
        days,
        mode,
        ...(s(t.ref, 40) ? { ref: s(t.ref, 40) } : {}),
        ...(lag ? { lag } : {}),
        ...(mode === "date" && isDate(t.start) ? { start: t.start as string } : {}),
        ...(s(t.vendor, 60) ? { vendor: s(t.vendor, 60) } : {}),
        ...(Array.isArray(t.itemIds) ? { itemIds: (t.itemIds as unknown[]).map((v) => s(v, 40)).filter(Boolean).slice(0, 60) } : {}),
        ...(s(t.note, 200) ? { note: s(t.note, 200) } : {}),
        ...(t.workOnClosed ? { workOnClosed: true } : {}),
      },
    ];
  });
  // 存在しない基準の工程は外す
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) if (t.ref && (!ids.has(t.ref) || t.ref === t.id)) delete t.ref;
  return { start: isDate(r.start) ? (r.start as string) : fallbackStart, tasks, remarks: typeof r.remarks === "string" ? r.remarks.trim().slice(0, 400) : KOUTEI_REMARKS };
}

export function cleanPresets(raw: unknown): KoteiPreset[] {
  if (!Array.isArray(raw)) return DEFAULT_KOUTEI_PRESETS;
  const out = raw.flatMap((x) => {
    const p = (x ?? {}) as Record<string, unknown>;
    const category = s(p.category, 30);
    const group = s(p.group, 40);
    if (!category || !group) return [];
    const cure = p.cure && typeof p.cure === "object" ? (p.cure as Record<string, unknown>) : undefined;
    const cureDays = Math.max(0, Math.min(10, Math.round(Number(cure?.days) || 0)));
    const words = Array.isArray(cure?.words) ? (cure!.words as unknown[]).map((w) => s(w, 20)).filter(Boolean) : [];
    return [{ category, group, order: Math.round(Number(p.order) || 50), days: Math.max(1, Math.min(MAX_DAYS, Math.round(Number(p.days) || 1))), ...(p.parallel ? { parallel: true } : {}), ...(cureDays && words.length ? { cure: { words, days: cureDays } } : {}) }];
  });
  return out.length ? out.slice(0, 30) : DEFAULT_KOUTEI_PRESETS;
}

/** AI の答え (工程の案) → 工程。番号の基準 (refIndex) は前の工程だけ・日数と待ちは範囲に収める */
export interface RawKoteiTask {
  group?: string;
  label?: string;
  days?: number;
  mode?: string;
  refIndex?: number | null;
  lag?: number | null;
  vendor?: string;
  itemIds?: string[];
  note?: string;
}

export function fromAiTasks(raw: RawKoteiTask[], items: KoteiSourceItem[], start: string, nid: () => string): { state: KoteiState; warnings: string[] } {
  const warnings: string[] = [];
  const known = new Set(items.map((i) => i.id));
  const tasks: KoteiTask[] = [];
  for (const [i, t] of raw.slice(0, MAX_TASKS).entries()) {
    const group = s(t.group, 40);
    if (!group) continue;
    const ref = typeof t.refIndex === "number" && Number.isInteger(t.refIndex) && t.refIndex >= 0 && t.refIndex < tasks.length ? tasks[t.refIndex].id : undefined;
    if (typeof t.refIndex === "number" && t.refIndex >= i) warnings.push(`${i + 1} 番目の工程の基準が後ろの工程だったため、直前の工程にしました。`);
    const days = Math.max(1, Math.min(MAX_DAYS, Math.round(Number(t.days) || 1)));
    const lag = Math.max(0, Math.min(30, Math.round(Number(t.lag) || 0)));
    tasks.push({
      id: nid(),
      group,
      label: s(t.label, 60),
      days,
      mode: t.mode === "with" && tasks.length ? "with" : "after",
      ...(ref ? { ref } : {}),
      ...(lag ? { lag } : {}),
      ...(s(t.vendor, 60) ? { vendor: s(t.vendor, 60) } : {}),
      itemIds: (t.itemIds ?? []).map((x) => s(x, 40)).filter((x) => known.has(x)),
      ...(s(t.note, 200) ? { note: s(t.note, 200) } : {}),
    });
  }
  const used = new Set(tasks.flatMap((t) => t.itemIds ?? []));
  const missing = items.filter((it) => !used.has(it.id) && !NOT_WORK_RE.test(it.name.normalize("NFKC")));
  if (missing.length) warnings.push(`工程に入っていない見積の項目があります: ${missing.slice(0, 6).map((m) => m.name).join("・")}${missing.length > 6 ? " ほか" : ""}。必要なら工程に足してください。`);
  return { state: { start, tasks, remarks: KOUTEI_REMARKS }, warnings };
}
