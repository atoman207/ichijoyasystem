import type { SharedAccess, SharedColumn, SharedColumnType, SharedFile, SharedRecordRef, SharedTotal, SharedValue } from "@/lib/db/types-shared";

/**
 * 共有の表の列 (種類・入力の読み取り・入力のきまりの確かめ・表示)
 * ------------------------------------------------------------
 * 画面 (入力の欄・並べ替え・絞り込み) とサーバー (保存の前の確かめ・取込) で同じ関数を使う。import は型だけ。
 * 保存の前の確かめはサーバーで必ず行う (画面の確かめを信用しない): src/lib/shared-tables/ops.ts
 */

export const COLUMN_TYPES: { type: SharedColumnType; label: string; hint: string }[] = [
  { type: "text", label: "文字", hint: "1 行の文字 (1,000 文字まで)" },
  { type: "longtext", label: "長い文", hint: "改行のある文 (1 万文字まで)" },
  { type: "number", label: "数値", hint: "数 (カンマ・全角の数字も読み取ります)" },
  { type: "money", label: "金額", hint: "円 (整数)" },
  { type: "date", label: "日付", hint: "2026/12/10・令和8年12月10日・12/10 (年なし) も読み取ります" },
  { type: "choice", label: "選択肢 (1 つ)", hint: "決めた選択肢から 1 つ" },
  { type: "multi", label: "選択肢 (複数)", hint: "決めた選択肢から複数" },
  { type: "check", label: "チェック", hint: "チェックを入れる / 外す" },
  { type: "user", label: "社員", hint: "社員を選ぶ" },
  { type: "store", label: "店舗", hint: "店舗を選ぶ" },
  { type: "record", label: "お客様・案件", hint: "お客様・案件を探して紐付け" },
  { type: "file", label: "写真・ファイル", hint: "写真の撮影・ファイルの登録" },
  { type: "url", label: "URL", hint: "https:// で始まるリンク" },
];

export const TYPE_LABEL = Object.fromEntries(COLUMN_TYPES.map((t) => [t.type, t.label])) as Record<SharedColumnType, string>;

export const ACCESS_LABEL: Record<SharedAccess, string> = {
  all: "全員",
  manager: "店長以上",
  hq: "本部以上",
  admin: "管理者のみ",
  stores: "特定の店舗",
};

export const TOTAL_LABEL: Record<SharedTotal, string> = { sum: "合計", count: "件数", avg: "平均" };

/** 1 つの表の列・行の上限 */
export const MAX_COLUMNS = 60;
export const MAX_ROWS = 5000;
export const MAX_CHOICES = 100;
export const MAX_TEXT = 1000;
export const MAX_LONGTEXT = 10000;
export const MAX_FILES_PER_CELL = 20;

export const isColumnType = (t: unknown): t is SharedColumnType => typeof t === "string" && COLUMN_TYPES.some((x) => x.type === t);

/* ---------------- 文字の読み取り (全角・和暦・カンマ) ---------------- */

/** 全角の英数字・記号を半角に、前後の空白を除く */
export const half = (s: string) => s.normalize("NFKC").trim();

/** 「〃」「同上」(上の行と同じ) */
export function isDitto(raw: string): boolean {
  return /^(〃+|”|″|"|''|ゝ|々|同上|同じ|上に同じ|do\.?)$/i.test(raw.trim());
}

export type Parsed<T> = { ok: true; value: T; note?: string } | { ok: false; reason: string };

/** 数の文字 (1,234・１２３４・1,234円・¥1,234・△500・(500)・12.5%・1.2万) */
export function parseNumberText(raw: string): Parsed<number> {
  let s = half(raw).replace(/[\s,，]/g, "");
  if (!s) return { ok: false, reason: "空欄" };
  let neg = false;
  let note: string | undefined;
  if (/^[△▲-]/.test(s)) {
    neg = true;
    s = s.slice(1);
  } else if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/^[¥￥$]/, "").replace(/(円|個|枚|件|台|本|人|名|回|km|ｋｍ|kg|台)$/i, "");
  let scale = 1;
  if (/万$/.test(s)) {
    scale = 10000;
    s = s.slice(0, -1);
  } else if (/千$/.test(s)) {
    scale = 1000;
    s = s.slice(0, -1);
  }
  if (/%$/.test(s)) {
    s = s.slice(0, -1);
    note = "% を外しました";
  }
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) return { ok: false, reason: "数として読めません" };
  const n = Number(s) * scale * (neg ? -1 : 1);
  if (!Number.isFinite(n)) return { ok: false, reason: "数として読めません" };
  return { ok: true, value: Math.round(n * 10000) / 10000, note };
}

const ERA: Record<string, number> = { M: 1867, 明治: 1867, 明: 1867, T: 1911, 大正: 1911, 大: 1911, S: 1925, 昭和: 1925, 昭: 1925, H: 1988, 平成: 1988, 平: 1988, R: 2018, 令和: 2018, 令: 2018 };

const pad = (n: number) => String(n).padStart(2, "0");

function makeDate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || y < 1868 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Excel の日付 (1900 年 1 月 1 日 = 1 の日数) → YYYY-MM-DD */
export function serialToDate(n: number): string | null {
  if (!Number.isFinite(n) || n < 1 || n > 120000) return null;
  const ms = Math.round((Math.floor(n) - 25569) * 86400000);
  const d = new Date(ms);
  return makeDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * 日付の文字 → YYYY-MM-DD。
 * 2026-12-10・2026/12/10・2026年12月10日・2026.12.10・R8.12.10・令和8年12月10日・R 8 12 10 (年号・年・月・日が別のセル)・H28 1 (日なし = 1 日)・
 * 12/10・12月10日 (年なし = opts.baseYear)・Excel の日数 (opts.serial のとき)
 */
export function parseDateText(raw: string, opts: { baseYear: number; serial?: boolean } = { baseYear: new Date().getFullYear() }): Parsed<string> {
  const s = half(raw).replace(/\s*\((月|火|水|木|金|土|日)\)\s*$/, "").replace(/[（(][月火水木金土日][）)]/, "");
  if (!s) return { ok: false, reason: "空欄" };
  const r = parseDateCore(s, opts);
  if (r.ok || r.reason !== "日付として読めません") return r;
  // 日付のあとの書き添え (「2022/2/3（見積）」「2026/6/26請求」) は外して読む
  let t = s.replace(/\s*[（(【［\[][^）)】］\]]*[）)】］\]]\s*$/, "").trim();
  const tail = /[ぁ-んァ-ヶ一-龥]+$/.exec(t);
  if (tail && tail[0] !== "日") t = t.slice(0, -tail[0].length).trim();
  if (t === s || !/\d/.test(t)) return r;
  const again = parseDateCore(t, opts);
  if (!again.ok) return r;
  const dropped = s.slice(t.length).trim() || s;
  return { ok: true, value: again.value, note: [again.note, `「${dropped.slice(0, 20)}」の書き添えは外しました`].filter(Boolean).join("。") };
}

function parseDateCore(s: string, opts: { baseYear: number; serial?: boolean }): Parsed<string> {
  let m: RegExpExecArray | null;
  // 2026-12-10 / 2026/12/10 / 2026.12.10 / 2026年12月10日 (時刻つきも)
  if ((m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s))) {
    const v = makeDate(Number(m[1]), Number(m[2]), Number(m[3]));
    return v ? { ok: true, value: v } : { ok: false, reason: "ありえない日付です" };
  }
  // 2026年12月 / 2026/12 (日なし)
  if ((m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*月?$/.exec(s))) {
    const v = makeDate(Number(m[1]), Number(m[2]), 1);
    return v ? { ok: true, value: v, note: "日の記載がないため 1 日にしました" } : { ok: false, reason: "ありえない日付です" };
  }
  // 和暦: R8.12.10 / 令和8年12月10日 / R 8 12 10 / H28 1 / 令和元年
  if ((m = /^(明治|大正|昭和|平成|令和|明|大|昭|平|令|[MTSHR])\s*(元|\d{1,2})\s*[年.\-/\s]?\s*(?:(\d{1,2})\s*[月.\-/\s]?\s*(?:(\d{1,2})\s*日?)?)?$/i.exec(s))) {
    const base = ERA[m[1].toUpperCase()] ?? ERA[m[1]];
    const y = base + (m[2] === "元" ? 1 : Number(m[2]));
    if (!m[3]) return { ok: false, reason: "月の記載がありません" };
    const v = makeDate(y, Number(m[3]), m[4] ? Number(m[4]) : 1);
    if (!v) return { ok: false, reason: "ありえない日付です" };
    return { ok: true, value: v, note: m[4] ? undefined : "日の記載がないため 1 日にしました" };
  }
  // 12/10 / 12月10日 (年なし)
  if ((m = /^(\d{1,2})\s*[/月.]\s*(\d{1,2})\s*日?$/.exec(s))) {
    const v = makeDate(opts.baseYear, Number(m[1]), Number(m[2]));
    return v ? { ok: true, value: v, note: `年の記載がないため ${opts.baseYear} 年にしました` } : { ok: false, reason: "ありえない日付です" };
  }
  // Excel の日数
  if (opts.serial && /^\d{4,6}(\.\d+)?$/.test(s)) {
    const v = serialToDate(Number(s));
    return v ? { ok: true, value: v } : { ok: false, reason: "日付として読めません" };
  }
  // 20261210
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) {
    const v = makeDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (v) return { ok: true, value: v };
  }
  return { ok: false, reason: "日付として読めません" };
}

const TRUE_WORDS = new Set(["true", "1", "yes", "y", "はい", "✓", "✔", "☑", "レ", "済", "済み", "完了", "〇", "○", "◯", "on", "x"]);
const FALSE_WORDS = new Set(["false", "0", "no", "n", "いいえ", "未", "未済", "×", "✕", "☐", "□", "off", "-", "ー", "―"]);

export function parseCheckText(raw: string): Parsed<boolean> {
  const s = half(raw).toLowerCase();
  if (!s || FALSE_WORDS.has(s)) return { ok: true, value: false };
  if (TRUE_WORDS.has(s)) return { ok: true, value: true };
  return { ok: false, reason: "チェックの値 (✓・済・はい など) として読めません" };
}

/** 選択肢の照合の鍵 (全角・半角・大文字小文字・空白・中黒の違いを無視) */
export function choiceKey(s: string): string {
  return half(s)
    .toLowerCase()
    .replace(/[\s　・･･_\-‐ー－~〜]/g, "")
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

/** 文字を列の選択肢にする (書き方の違い = aliases・鍵の一致)。当たらなければ null */
export function matchChoice(col: Pick<SharedColumn, "choices" | "aliases">, raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const choices = col.choices ?? [];
  if (choices.includes(s)) return s;
  const alias = col.aliases?.[s] ?? Object.entries(col.aliases ?? {}).find(([k]) => choiceKey(k) === choiceKey(s))?.[1];
  if (alias && choices.includes(alias)) return alias;
  const key = choiceKey(s);
  return choices.find((c) => choiceKey(c) === key) ?? null;
}

/** 複数の選択肢の区切り */
export const splitMulti = (raw: string) => raw.split(/[,，、;；\n／/|｜]+/).map((x) => x.trim()).filter(Boolean);

/* ---------------- 社員・店舗・お客様の照合 ---------------- */

export interface PersonOption {
  id: string;
  name: string;
  kana?: string;
  active?: boolean;
  storeId?: string;
}
export interface StoreOption {
  id: string;
  name: string;
  shortName?: string;
}

const nameKey = (s: string) => half(s).replace(/[\s　]/g, "").replace(/(さん|様|殿|君)$/, "");

/** 社員: ID・氏名・名字・名前 (有効な社員で 1 人に決まるとき) */
export function matchUser(users: PersonOption[], raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const byId = users.find((u) => u.id === s);
  if (byId) return byId.id;
  const k = nameKey(s);
  if (!k) return null;
  const active = users.filter((u) => u.active !== false);
  const exact = active.filter((u) => nameKey(u.name) === k || (u.kana && nameKey(u.kana) === k));
  if (exact.length === 1) return exact[0].id;
  const parts = active.filter((u) => u.name.split(/[\s　]+/).some((p) => p && nameKey(p) === k));
  if (parts.length === 1) return parts[0].id;
  return null;
}

/** 店舗: ID・名前・略称・「店」を外した名前 */
export function matchStore(stores: StoreOption[], raw: string): string | null {
  const s = half(raw);
  if (!s) return null;
  const k = s.replace(/店$/, "");
  return stores.find((x) => x.id === s || x.name === s || x.shortName === s || x.name.replace(/店$/, "") === k || (x.shortName ?? "").replace(/店$/, "") === k || x.name.split("・")[0] === s)?.id ?? null;
}

/* ---------------- 入力の読み取りと確かめ ---------------- */

export interface ValueCtx {
  users: PersonOption[];
  stores: StoreOption[];
  /** 年のない日付 (12/10) の年 */
  baseYear: number;
}

export const isRecordRef = (v: unknown): v is SharedRecordRef => !!v && typeof v === "object" && !Array.isArray(v) && ((v as SharedRecordRef).kind === "customer" || (v as SharedRecordRef).kind === "case") && typeof (v as SharedRecordRef).id === "string";
export const isFileList = (v: unknown): v is SharedFile[] => Array.isArray(v) && v.every((x) => !!x && typeof x === "object" && typeof (x as SharedFile).key === "string");

export function isEmptyValue(v: SharedValue | undefined): boolean {
  return v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && v.length === 0);
}

/**
 * 画面・貼り付け・取込の入力 (文字・数・真偽・お客様の参照) を列の値にする。入力のきまり (必須・範囲・選択肢) もここで確かめる。
 * 写真・ファイルの列は文字から作れない (登録の入口 /api/tables/upload だけ)
 */
export function parseInput(col: SharedColumn, raw: unknown, ctx: ValueCtx): Parsed<SharedValue> {
  const r = parseRaw(col, raw, ctx);
  if (!r.ok) return r;
  const err = checkRules(col, r.value);
  return err ? { ok: false, reason: err } : r;
}

function parseRaw(col: SharedColumn, raw: unknown, ctx: ValueCtx): Parsed<SharedValue> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (col.type === "file") return isFileList(raw) ? { ok: true, value: raw } : { ok: false, reason: "写真・ファイルは「写真・ファイルを登録」から登録してください" };
  if (col.type === "record") {
    if (raw === "") return { ok: true, value: null };
    if (isRecordRef(raw)) return { ok: true, value: { kind: raw.kind, id: raw.id } };
    if (typeof raw === "string") {
      const m = /^(customer|case):(.+)$/.exec(raw.trim());
      if (m) return { ok: true, value: { kind: m[1] as SharedRecordRef["kind"], id: m[2] } };
    }
    return { ok: false, reason: "お客様・案件は検索して選んでください" };
  }
  if (col.type === "check") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    return parseCheckText(String(raw));
  }
  if (col.type === "multi") {
    const list = Array.isArray(raw) ? raw.map(String) : splitMulti(String(raw));
    const out: string[] = [];
    const bad: string[] = [];
    for (const x of list) {
      const c = matchChoice(col, x);
      if (c) {
        if (!out.includes(c)) out.push(c);
      } else bad.push(x);
    }
    if (bad.length) return { ok: false, reason: `選択肢にない値です: ${bad.slice(0, 3).join("・")}` };
    return { ok: true, value: out.length ? out : null };
  }
  if (typeof raw === "number") {
    if (col.type === "number" || col.type === "money") return Number.isFinite(raw) ? numberValue(col, raw) : { ok: false, reason: "数として読めません" };
    if (col.type === "date") {
      const v = serialToDate(raw);
      return v ? { ok: true, value: v } : { ok: false, reason: "日付として読めません" };
    }
    raw = String(raw);
  }
  if (typeof raw === "boolean") raw = raw ? "✓" : "";
  if (typeof raw !== "string") return { ok: false, reason: "読み取れない値です" };
  const s = raw.replace(/\r\n?/g, "\n");
  if (!s.trim()) return { ok: true, value: null };
  switch (col.type) {
    case "text":
      return { ok: true, value: s.replace(/\n+/g, " ").trim() };
    case "longtext":
      return { ok: true, value: s.replace(/\s+$/, "").replace(/^\n+/, "") };
    case "url": {
      const u = half(s);
      try {
        const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`);
        if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "http:// か https:// のリンクだけ入れられます" };
        return { ok: true, value: url.toString() };
      } catch {
        return { ok: false, reason: "URL として読めません" };
      }
    }
    case "number":
    case "money": {
      const n = parseNumberText(s);
      if (!n.ok) return n;
      const v = numberValue(col, n.value);
      return v.ok && n.note ? { ...v, note: n.note } : v;
    }
    case "date":
      return parseDateText(s, { baseYear: ctx.baseYear, serial: true });
    case "choice": {
      const c = matchChoice(col, s);
      return c ? { ok: true, value: c } : { ok: false, reason: `選択肢にない値です: ${s.slice(0, 30)}` };
    }
    case "user": {
      const id = matchUser(ctx.users, s);
      return id ? { ok: true, value: id } : { ok: false, reason: `社員が見つかりません: ${s.slice(0, 30)}` };
    }
    case "store": {
      const id = matchStore(ctx.stores, s);
      return id ? { ok: true, value: id } : { ok: false, reason: `店舗が見つかりません: ${s.slice(0, 30)}` };
    }
  }
  return { ok: false, reason: "読み取れない値です" };
}

function numberValue(col: SharedColumn, n: number): Parsed<number> {
  if (col.type === "money") {
    const r = Math.round(n);
    return { ok: true, value: r, note: r !== n ? "円未満を四捨五入しました" : undefined };
  }
  return { ok: true, value: n };
}

/** 入力のきまり (必須・範囲・選択肢・文字数) */
export function checkRules(col: SharedColumn, v: SharedValue): string | null {
  if (isEmptyValue(v) && col.type !== "check") return col.required ? `「${col.name}」は必ず入れてください` : null;
  if (col.type === "check") return col.required && v !== true ? `「${col.name}」はチェックが必要です` : null;
  if ((col.type === "number" || col.type === "money") && typeof v === "number") {
    if (col.min !== undefined && v < col.min) return `「${col.name}」は ${col.min.toLocaleString("ja-JP")} 以上にしてください`;
    if (col.max !== undefined && v > col.max) return `「${col.name}」は ${col.max.toLocaleString("ja-JP")} 以下にしてください`;
  }
  if ((col.type === "text" || col.type === "url") && typeof v === "string" && v.length > MAX_TEXT) return `「${col.name}」は ${MAX_TEXT.toLocaleString("ja-JP")} 文字までです`;
  if (col.type === "longtext" && typeof v === "string" && v.length > MAX_LONGTEXT) return `「${col.name}」は ${MAX_LONGTEXT.toLocaleString("ja-JP")} 文字までです`;
  if (col.type === "choice" && typeof v === "string" && !(col.choices ?? []).includes(v)) return `「${col.name}」は選択肢から選んでください`;
  if (col.type === "multi" && Array.isArray(v) && v.some((x) => typeof x !== "string" || !(col.choices ?? []).includes(x))) return `「${col.name}」は選択肢から選んでください`;
  if (col.type === "date" && typeof v === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return `「${col.name}」の日付の形が正しくありません`;
  if (col.type === "file" && Array.isArray(v) && v.length > MAX_FILES_PER_CELL) return `「${col.name}」は ${MAX_FILES_PER_CELL} 件までです`;
  return null;
}

/* ---------------- 表示 ---------------- */

export interface LabelCtx {
  user: (id: string) => string | undefined;
  store: (id: string) => string | undefined;
  record: (ref: SharedRecordRef) => string | undefined;
}

export const fmtNumber = (n: number) => n.toLocaleString("ja-JP", { maximumFractionDigits: 4 });
export const fmtMoney = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
export const fmtDateValue = (s: string) => s.replaceAll("-", "/");

/** セルの表示の文字 (並べ替え・絞り込み・書き出し・印刷も同じ文字) */
export function displayValue(col: Pick<SharedColumn, "type">, v: SharedValue | undefined, labels: LabelCtx): string {
  if (v === null || v === undefined || v === "") return "";
  switch (col.type) {
    case "number":
      return typeof v === "number" ? fmtNumber(v) : String(v);
    case "money":
      return typeof v === "number" ? fmtMoney(v) : String(v);
    case "date":
      return typeof v === "string" ? fmtDateValue(v) : "";
    case "check":
      return v === true ? "✓" : "";
    case "multi":
      return Array.isArray(v) ? (v as string[]).join("、") : String(v);
    case "user":
      return typeof v === "string" ? (labels.user(v) ?? "(登録のない社員)") : "";
    case "store":
      return typeof v === "string" ? (labels.store(v) ?? v) : "";
    case "record":
      return isRecordRef(v) ? (labels.record(v) ?? "(見られないお客様・案件)") : "";
    case "file":
      return isFileList(v) ? (v.length ? `${v.length} 件 (${v.map((f) => f.fileName).slice(0, 2).join("・")}${v.length > 2 ? " ほか" : ""})` : "") : "";
    default:
      return String(v);
  }
}

/** 入力の欄に入れる文字 (編集を始めたとき) */
export function editText(col: Pick<SharedColumn, "type">, v: SharedValue | undefined, labels: LabelCtx): string {
  if (v === null || v === undefined) return "";
  if (col.type === "number" || col.type === "money") return typeof v === "number" ? String(v) : "";
  if (col.type === "date") return typeof v === "string" ? v : "";
  if (col.type === "multi") return Array.isArray(v) ? (v as string[]).join("、") : "";
  return displayValue(col, v, labels);
}

/** 数の値 (合計・平均・範囲の絞り込み) */
export const numericOf = (v: SharedValue | undefined): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
