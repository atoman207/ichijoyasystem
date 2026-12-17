import type { Database, User } from "@/lib/db/types";
import { tidyItemKey, type TidyItemDef } from "@/lib/tidy";

/**
 * 整理整頓チェックシート (印刷用・月次)。お客様のご連絡 2026-12-17「■1」。
 * ------------------------------------------------------------
 * - 毎月の日付・曜日を自動で入れた空欄の表を印刷する (現場は印刷して手で〇△×を記入)
 * - チェック項目は店舗ごと (設定は翌月以降も引き継ぐ)
 * - 合志店のように項目が多いときは担当者枠を作り、項目を割り振る (人員変更は枠の社員だけ差し替え)
 * - 社内資料「整理整頓チェックシート2025.2～2026.12」から読み取った項目を既定にする
 * import なし (画面・印刷・テストから読める)
 */

export const TIDY_SHEET_SETTING_ID = "tidy_sheet";

export const TIDY_SHEET_WEEKDAY = ["日", "月", "火", "水", "木", "金", "土"] as const;

/** 記入の凡例 (社内資料の玉名チェックシート) */
export const TIDY_SHEET_LEGEND = [
  { mark: "〇", label: "直せていた" },
  { mark: "△", label: "移動してた" },
  { mark: "×", label: "なくなってた" },
] as const;

export interface TidySheetAssignee {
  /** 枠のキー (人員が変わっても同じ。項目の assigneeKey と対応) */
  key: string;
  /** 印刷に出す名前 (「担当A」など。社員を選ぶと社員名を出すこともできる) */
  label: string;
  /** いまの担当社員 (任意。変わったら差し替えるだけ) */
  userId?: string;
}

export interface TidySheetItem extends TidyItemDef {
  /** 担当者枠 (合志店の分担。空なら全員共通) */
  assigneeKey?: string;
}

export interface TidyStoreSheet {
  items: TidySheetItem[];
  assignees: TidySheetAssignee[];
  /** この店舗の項目を最後に保存した日時・人 */
  updatedAt?: string;
  updatedBy?: string;
}

export interface TidySheetSettings {
  /** 店舗ごとの項目・担当。ない店舗は SAMPLE_TIDY_SHEET */
  byStore: Record<string, TidyStoreSheet>;
  /** まだ社内の確定前 */
  provisional: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

const item = (group: string, label: string, assigneeKey?: string): TidySheetItem => ({
  key: tidyItemKey(label, group),
  label,
  group,
  ...(assigneeKey ? { assigneeKey } : {}),
});

/**
 * 社内資料「整理整頓チェックシート2025.2～2026.12」(12月 玉名 チェックシート) から読み取った項目 (定位置確認・道具数確認・そのほか)。
 * 項目を保存していない店舗はこの項目で印刷する (店舗ごとに直して保存すれば、翌月以降もその内容)。
 * 合志店の分担は、担当者枠を作ったうえで項目の「担当」を画面で割り振る
 */
export const SAMPLE_TIDY_SHEET_ITEMS: TidySheetItem[] = [
  item("定位置確認", "デスク"),
  item("定位置確認", "テーブル"),
  item("定位置確認", "見本棚"),
  item("定位置確認", "紙棚"),
  item("定位置確認", "車"),
  item("定位置確認", "作業台A"),
  item("定位置確認", "作業台B"),
  item("道具数確認", "調整"),
  item("道具数確認", "紙切り"),
  item("道具数確認", "板戸・障子はがし"),
  item("道具数確認", "枠外し"),
  item("道具数確認", "網戸張り"),
  item("道具数確認", "枠打ち"),
  item("道具数確認", "板戸張り"),
  item("その他", "カウンター"),
  item("その他", "引手棚"),
  item("その他", "ダイニング"),
  item("その他", "流し台"),
  item("その他", "コンプレッサー"),
];

export const SAMPLE_TIDY_SHEET: TidyStoreSheet = { items: SAMPLE_TIDY_SHEET_ITEMS, assignees: [] };

/** YYYY-MM → その月の日 (日付・曜日)。曜日は Asia/Tokyo */
export function tidySheetDays(month: string): { date: string; day: number; weekday: string; weekend: boolean }[] {
  if (!/^\d{4}-\d{2}$/.test(month)) return [];
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out: { date: string; day: number; weekday: string; weekend: boolean }[] = [];
  for (let d = 1; d <= last; d++) {
    // JST 正午で曜日を決める (UTC 日付ずれを避ける)
    const wd = new Date(`${month}-${String(d).padStart(2, "0")}T12:00:00+09:00`).getDay();
    out.push({
      date: `${month}-${String(d).padStart(2, "0")}`,
      day: d,
      weekday: TIDY_SHEET_WEEKDAY[wd],
      weekend: wd === 0 || wd === 6,
    });
  }
  return out;
}

/** YYYY-MM の翌月 */
export function tidyNextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

/** 印刷の 1 ブロックの行 (見出し = 定位置確認・道具数確認 などのまとまりの最初に 1 行) */
export type TidySheetLine = { kind: "group"; label: string } | { kind: "item"; item: TidySheetItem };

/** 項目の並びに、まとまり (group) の見出しの行を挟む。並びは保存した順のまま */
export function tidySheetLines(items: TidySheetItem[]): TidySheetLine[] {
  const out: TidySheetLine[] = [];
  let group: string | undefined;
  for (const it of items) {
    if (it.group && it.group !== group) out.push({ kind: "group", label: it.group });
    group = it.group;
    out.push({ kind: "item", item: it });
  }
  return out;
}

/** 今日から見て「印刷する月」の既定 = 翌月 (新しい月になったら当月でもよいので、1 日以降は当月) */
export function tidySheetDefaultMonth(today = new Date()): string {
  const jst = new Date(today.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  const y = jst.getFullYear();
  const m = jst.getMonth() + 1;
  const day = jst.getDate();
  // 月末近く (25 日以降) は翌月を出す。それ以外は当月
  if (day >= 25) {
    const n = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
    return `${n.y}-${String(n.m).padStart(2, "0")}`;
  }
  return `${y}-${String(m).padStart(2, "0")}`;
}

function readAssignee(x: unknown): TidySheetAssignee | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Partial<TidySheetAssignee>;
  const label = typeof o.label === "string" ? o.label.trim().slice(0, 40) : "";
  if (!label) return undefined;
  const key = typeof o.key === "string" && o.key.trim() ? o.key.trim().slice(0, 40) : `a${tidyItemKey(label)}`;
  const userId = typeof o.userId === "string" && o.userId.trim() ? o.userId.trim() : undefined;
  return { key, label, ...(userId ? { userId } : {}) };
}

function readItem(x: unknown): TidySheetItem | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Partial<TidySheetItem>;
  const label = typeof o.label === "string" ? o.label.trim().slice(0, 120) : "";
  if (!label) return undefined;
  const group = typeof o.group === "string" && o.group.trim() ? o.group.trim().slice(0, 40) : undefined;
  const assigneeKey = typeof o.assigneeKey === "string" && o.assigneeKey.trim() ? o.assigneeKey.trim().slice(0, 40) : undefined;
  // 担当の違う同じ名前の項目 (分担で 2 人が同じ場所を見る) は別の項目
  const key = typeof o.key === "string" && o.key.trim() ? o.key.trim() : tidyItemKey(label, `${group ?? ""}${assigneeKey ? `|${assigneeKey}` : ""}`);
  return { key, label, ...(group ? { group } : {}), ...(assigneeKey ? { assigneeKey } : {}) };
}

/** 保存する店舗のシート (画面の編集欄の JSON・設定の値)。項目が 1 つもなければ undefined */
export function readTidyStoreSheet(v: unknown): TidyStoreSheet | undefined {
  return readStoreSheet(v);
}

function readStoreSheet(v: unknown): TidyStoreSheet | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as { items?: unknown; assignees?: unknown; updatedAt?: unknown; updatedBy?: unknown };
  const items = Array.isArray(o.items) ? o.items.map(readItem).filter((x): x is TidySheetItem => Boolean(x)) : [];
  if (!items.length) return undefined;
  const assignees = Array.isArray(o.assignees) ? o.assignees.map(readAssignee).filter((x): x is TidySheetAssignee => Boolean(x)) : [];
  // 同じキーの項目は後勝ちにしない (先頭を残す)
  const seen = new Set<string>();
  const uniq = items.filter((it) => (seen.has(it.key) ? false : (seen.add(it.key), true))).slice(0, 120);
  return {
    items: uniq,
    assignees: assignees.slice(0, 12),
    ...(typeof o.updatedAt === "string" ? { updatedAt: o.updatedAt } : {}),
    ...(typeof o.updatedBy === "string" ? { updatedBy: o.updatedBy } : {}),
  };
}

export function tidySheetSettings(db: Pick<Database, "settings">): TidySheetSettings {
  const row = (db.settings ?? []).find((s) => s.id === TIDY_SHEET_SETTING_ID);
  const v = row?.value as { byStore?: Record<string, unknown>; provisional?: unknown } | undefined;
  const byStore: Record<string, TidyStoreSheet> = {};
  if (v?.byStore && typeof v.byStore === "object") {
    for (const [sid, sheet] of Object.entries(v.byStore)) {
      const s = readStoreSheet(sheet);
      if (s) byStore[sid] = s;
    }
  }
  return {
    byStore,
    provisional: v?.provisional !== false,
    updatedAt: row?.updatedAt,
    updatedBy: row?.updatedBy,
  };
}

/** 店舗のチェックシート (未設定なら見本の項目) */
export function tidyStoreSheet(db: Pick<Database, "settings">, storeId: string): TidyStoreSheet {
  return tidySheetSettings(db).byStore[storeId] ?? { items: SAMPLE_TIDY_SHEET_ITEMS.map((x) => ({ ...x })), assignees: [] };
}

/** 印刷・記録に使う項目 (TidyItemDef 互換) */
export function tidySheetItemsAsDefs(sheet: TidyStoreSheet): TidyItemDef[] {
  return sheet.items.map(({ key, label, group }) => ({ key, label, ...(group ? { group } : {}) }));
}

/** 担当者枠の表示名 (社員が付いていれば社員名) */
export function tidyAssigneeLabel(a: TidySheetAssignee, users: Pick<User, "id" | "name">[]): string {
  if (a.userId) {
    const u = users.find((x) => x.id === a.userId);
    if (u?.name) return u.name;
  }
  return a.label;
}

/** 印刷用に、担当 → 項目の順に並べる (担当なしは先頭) */
export function tidySheetPrintRows(sheet: TidyStoreSheet, users: Pick<User, "id" | "name">[]): { assignee?: string; items: TidySheetItem[] }[] {
  const by: Map<string, TidySheetItem[]> = new Map();
  const none: TidySheetItem[] = [];
  for (const it of sheet.items) {
    if (!it.assigneeKey) {
      none.push(it);
      continue;
    }
    const list = by.get(it.assigneeKey) ?? [];
    list.push(it);
    by.set(it.assigneeKey, list);
  }
  const out: { assignee?: string; items: TidySheetItem[] }[] = [];
  if (none.length) out.push({ items: none });
  for (const a of sheet.assignees) {
    const items = by.get(a.key);
    if (items?.length) out.push({ assignee: tidyAssigneeLabel(a, users), items });
  }
  // 設定から外れた担当キーに付いた項目
  for (const [key, items] of by) {
    if (sheet.assignees.some((a) => a.key === key)) continue;
    out.push({ assignee: key, items });
  }
  return out;
}

/** 貼り付け文 → 店舗の項目 (■見出し・担当:名前 の行で担当枠を切る) */
export function parseTidySheetText(text: string): { items: TidySheetItem[]; assignees: TidySheetAssignee[]; skipped: string[] } {
  const items: TidySheetItem[] = [];
  const assignees: TidySheetAssignee[] = [];
  const skipped: string[] = [];
  let group: string | undefined;
  let assigneeKey: string | undefined;
  const GROUP_RE = /^(?:[■◆#]+\s*(.+?)|【(.+?)】|\[(.+?)\]|(.+?)[:：])\s*$/;
  const ASSIGN_RE = /^(?:担当|分担)\s*[:：]?\s*(.+)$/;
  const BULLET_RE = /^(?:[\d０-９]+[.．)）、\s]+|[・\-‐－*＊□☐✓✔○◯●◇]+\s*)/;
  for (const raw of (text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.normalize("NFKC").replace(/\t/g, " ").trim();
    if (!line) continue;
    const asg = ASSIGN_RE.exec(line);
    if (asg) {
      const label = asg[1].trim().slice(0, 40);
      if (!label) continue;
      const key = `a${tidyItemKey(label)}`;
      if (!assignees.some((a) => a.key === key)) assignees.push({ key, label });
      assigneeKey = key;
      continue;
    }
    const g = GROUP_RE.exec(line);
    if (g && !BULLET_RE.test(line) && !ASSIGN_RE.test(line)) {
      group = (g[1] ?? g[2] ?? g[3] ?? g[4] ?? "").trim().slice(0, 40) || undefined;
      continue;
    }
    const label = line.replace(BULLET_RE, "").trim().slice(0, 120);
    if (!label) continue;
    const key = tidyItemKey(label, group);
    if (items.some((x) => x.key === key)) {
      skipped.push(label);
      continue;
    }
    items.push({ key, label, ...(group ? { group } : {}), ...(assigneeKey ? { assigneeKey } : {}) });
  }
  return { items: items.slice(0, 120), assignees: assignees.slice(0, 12), skipped };
}

/** 店舗の項目を貼り付け文に戻す */
export function tidySheetText(sheet: TidyStoreSheet): string {
  const out: string[] = [];
  let group: string | undefined;
  let assigneeKey: string | undefined;
  const emitAssignee = (key?: string) => {
    if ((key ?? "") === (assigneeKey ?? "")) return;
    assigneeKey = key;
    if (!key) return;
    const a = sheet.assignees.find((x) => x.key === key);
    out.push("");
    out.push(`担当: ${a?.label ?? key}`);
  };
  for (const it of sheet.items) {
    emitAssignee(it.assigneeKey);
    if ((it.group ?? "") !== (group ?? "")) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      if (it.group) out.push(`■${it.group}`);
      group = it.group;
    }
    out.push(it.label);
  }
  return out.join("\n").replace(/^\n+/, "");
}
