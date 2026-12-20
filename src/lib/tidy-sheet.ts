import type { Database, User } from "@/lib/db/types";
import { tidyItemKey, type TidyItemDef } from "@/lib/tidy";

/**
 * 整理整頓チェックシート (印刷用・月次)。お客様のご連絡 2026-12-17「■1」。
 * ------------------------------------------------------------
 * - 毎月の日付・曜日を自動で入れた空欄の表を印刷する (現場は印刷して手で〇△×を記入)
 * - チェック項目は店舗ごと (設定は翌月以降も引き継ぐ)
 * - 区画 (area): 合志店のように場所ごとに 1 枚ずつ (畳工場・襖工場・軽トラと畳表在庫・事務所とトイレ)
 * - 当番 (areas[].rotation): 区画ごとに週 (月曜はじまり) ごとの担当の順番。rotationFrom の週が順番の 1 人目で、月をまたいでも続ける
 * - 担当 (item.assigneeKey): その人の持ち物の行 (包丁・軽トラ など)。印刷は担当の名前
 * - 人員が変わったら担当者枠の社員を差し替えるだけ (項目・当番の順番はそのまま)
 * - 既定は社内資料「整理整頓チェックシート2025.2～2026.12」の店舗ごとのシート (社員の名前は担当A〜C の枠にする)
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
  /** 枠のキー (人員が変わっても同じ。項目の assigneeKey・当番の順番と対応) */
  key: string;
  /** 印刷に出す名前 (「担当A」など。社員を選ぶと社員名を出す) */
  label: string;
  /** いまの担当社員 (任意。変わったら差し替えるだけ) */
  userId?: string;
}

export interface TidySheetItem extends TidyItemDef {
  /** 区画 (印刷の 1 枚。空なら区画なし) */
  area?: string;
  /** その人の持ち物の行 (包丁・軽トラ など)。空なら全員共通 */
  assigneeKey?: string;
}

export interface TidySheetArea {
  name: string;
  /** 週ごとの当番の順番 (担当者枠のキー) */
  rotation: string[];
}

export interface TidyStoreSheet {
  items: TidySheetItem[];
  assignees: TidySheetAssignee[];
  /** 区画ごとの当番 (区画の並びは項目の並び) */
  areas?: TidySheetArea[];
  /** 当番の順番の 1 人目の週 (この日を含む月曜はじまりの週) */
  rotationFrom?: string;
  /** この店舗の項目を最後に保存した日時・人 */
  updatedAt?: string;
  updatedBy?: string;
}

export interface TidySheetSettings {
  /** 店舗ごとの項目・担当。ない店舗は既定 (defaultTidySheet) */
  byStore: Record<string, TidyStoreSheet>;
  /** まだ社内の確定前 */
  provisional: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

/** 項目のキー (区画・まとまり・担当が違えば同じ名前でも別の項目) */
export function tidySheetItemKey(label: string, group?: string, area?: string, assigneeKey?: string): string {
  return tidyItemKey(label, `${area ? `${area}/` : ""}${group ?? ""}${assigneeKey ? `|${assigneeKey}` : ""}`);
}

const item = (group: string | undefined, label: string, opts: { area?: string; assigneeKey?: string } = {}): TidySheetItem => ({
  key: tidySheetItemKey(label, group, opts.area, opts.assigneeKey),
  label,
  ...(group ? { group } : {}),
  ...(opts.area ? { area: opts.area } : {}),
  ...(opts.assigneeKey ? { assigneeKey: opts.assigneeKey } : {}),
});

/** 中央店・西店・玉名店に共通の項目 (社内資料の各店舗のシートの 定位置確認・道具数確認) */
export const SAMPLE_TIDY_SHEET_ITEMS: TidySheetItem[] = [
  ...["デスク", "テーブル", "見本棚", "紙棚", "車", "作業台A", "作業台B"].map((l) => item("定位置確認", l)),
  ...["調整", "紙切り", "板戸・障子はがし", "枠外し", "網戸張り", "枠打ち", "板戸張り"].map((l) => item("道具数確認", l)),
];

const others = (labels: string[]) => labels.map((l) => item("その他", l));

/** 合志店の担当者枠 (社内資料では 3 名で分担。社員は画面で選ぶ) */
const KOSHI_ASSIGNEES: TidySheetAssignee[] = [
  { key: "a_1", label: "担当A" },
  { key: "a_2", label: "担当B" },
  { key: "a_3", label: "担当C" },
];

function koshiItems(): TidySheetItem[] {
  const [A, B, C] = KOSHI_ASSIGNEES.map((a) => a.key);
  const tatami = "畳工場";
  const fusuma = "襖工場";
  const truck = "軽トラ・畳表在庫（2F）";
  const office = "事務所・トイレ";
  const at = (area: string) => (group: string | undefined, labels: string[]) => labels.map((l) => item(group, l, { area }));
  const own = (area: string, group: string, keys: string[]) => keys.map((k) => item(group, group, { area, assigneeKey: k }));
  return [
    ...at(tatami)(undefined, ["掃除セット（4カ所）", "ゴミ置き（ほうき類）", "表切り台（メルター）", "台車置き（敷き合わせ）", "表棚（黒袋）", "検助置き", "框補修台", "差し・定規", "両框裁断", "両框逢着（メルター台）", "両平", "角とじ", "両返し", "糸切り", "リード・ホープ", "刃物台", "糸棚", "台（ホープ横）", "ヘリ棚", "工具棚①", "工具棚②", "材木棚", "パネルソー"]),
    ...own(tatami, "包丁", [B, C, A]),
    ...at(fusuma)("工具箱", ["アミ戸張り（2カ所）", "紙切り", "板戸ハガシ", "枠外し", "枠打ち", "板戸張り"]),
    ...at(fusuma)("棚", ["枠外し", "枠打ち", "紙張り", "紙置き", "材料", "アミ戸ゴム", "のり", "掃除用具", "バケツ周り", "乾燥機裏"]),
    ...at(fusuma)("調整", ["工具カーゴ", "台下"]),
    ...at(fusuma)("バックヤード", ["アミ戸在庫", "障子在庫", "クロス一式", "ブルーシート棚", "キャタツ・ジャッキ", "台車周り", "その他工具"]),
    ...own(truck, "軽トラ", [C, A, B]),
    ...at(truck)("軽トラ", ["洗車（月）", "外部水道周り"]),
    ...at(truck)("畳表在庫 2F", ["包装紙・バンド・黒袋", "パレット", "畳表配置", "ヘリ棚", "ほうき", "除湿機 水"]),
    ...at(truck)("曜日ごと", ["機械油さし（火）", "トイレ掃除（金）", "外回り掃除（水）"]),
    ...at(office)("デスク", ["デスク1", "デスク2", "デスク3", "事務2", "デスク4", "伝票・採寸", "テーブル（2台）"]),
    ...at(office)("棚", ["カタログ", "社員荷物置き", "履き物", "個人の棚", "チラシ・タオル", "採寸道具", "事務伝票"]),
    ...at(office)("その他", ["給湯室", "喫煙所", "トイレ", "事務確認"]),
  ];
}

/**
 * 店舗の既定のシート (社内資料「整理整頓チェックシート2025.2～2026.12」の 12 月のシート)。
 * 合志店の当番は 2026 年 12 月のシートの順 (畳工場 A→B→C・襖工場 B→C→A・軽トラ / 事務所 C→A→B)
 */
export function defaultTidySheet(storeId: string): TidyStoreSheet {
  if (storeId === "koshi") {
    const [A, B, C] = KOSHI_ASSIGNEES.map((a) => a.key);
    return {
      items: koshiItems(),
      assignees: KOSHI_ASSIGNEES.map((a) => ({ ...a })),
      areas: [
        { name: "畳工場", rotation: [A, B, C] },
        { name: "襖工場", rotation: [B, C, A] },
        { name: "軽トラ・畳表在庫（2F）", rotation: [C, A, B] },
        { name: "事務所・トイレ", rotation: [C, A, B] },
      ],
      rotationFrom: "2026-11-30",
    };
  }
  const extra: Record<string, string[]> = {
    chuo: ["のぼり立てる", "チラシおき", "窓ふき", "美観・外掃除", "洗車（第1月曜）", "美観・内（第1月曜）", "草むしり（毎週月曜）", "チラシ入替（毎週月曜）"],
    nishi: ["のぼり立てる", "ゴミ拾い", "チラシおき", "草むしり（毎週月曜）", "チラシ入替（毎週月曜）", "掃き掃除・外（月・水・金）", "洗車（第4月曜）", "窓ふき（月末）"],
    tamana: ["カウンター", "引手棚", "ダイニング", "流し台", "コンプレッサー", "のぼり立てる", "草むしり（毎週月曜）", "チラシ入替（毎週月曜）", "洗車（最終月曜）", "窓ふき（最終月曜）", "看板拭き（最終月曜）", "掃除・外（毎日）", "掃除・内"],
  };
  return { items: [...SAMPLE_TIDY_SHEET_ITEMS.map((x) => ({ ...x })), ...others(extra[storeId] ?? [])], assignees: [] };
}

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

/** 今日から見て「印刷する月」の既定 = 当月 (25 日以降は翌月) */
export function tidySheetDefaultMonth(today = new Date()): string {
  const jst = new Date(today.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  const y = jst.getFullYear();
  const m = jst.getMonth() + 1;
  const day = jst.getDate();
  if (day >= 25) {
    const n = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
    return `${n.y}-${String(n.m).padStart(2, "0")}`;
  }
  return `${y}-${String(m).padStart(2, "0")}`;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const cut = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");

function readAssignee(x: unknown): TidySheetAssignee | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Partial<TidySheetAssignee>;
  const label = cut(o.label, 40);
  if (!label) return undefined;
  const key = cut(o.key, 40) || `a${tidyItemKey(label)}`;
  const userId = cut(o.userId, 80);
  return { key, label, ...(userId ? { userId } : {}) };
}

function readItem(x: unknown): TidySheetItem | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Partial<TidySheetItem>;
  const label = cut(o.label, 120);
  if (!label) return undefined;
  const group = cut(o.group, 40) || undefined;
  const area = cut(o.area, 40) || undefined;
  const assigneeKey = cut(o.assigneeKey, 40) || undefined;
  const key = cut(o.key, 40) || tidySheetItemKey(label, group, area, assigneeKey);
  return { key, label, ...(group ? { group } : {}), ...(area ? { area } : {}), ...(assigneeKey ? { assigneeKey } : {}) };
}

/** 保存する店舗のシート (画面の編集欄の JSON・設定の値)。項目が 1 つもなければ undefined */
export function readTidyStoreSheet(v: unknown): TidyStoreSheet | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as { items?: unknown; assignees?: unknown; areas?: unknown; rotationFrom?: unknown; updatedAt?: unknown; updatedBy?: unknown };
  const items = Array.isArray(o.items) ? o.items.map(readItem).filter((x): x is TidySheetItem => Boolean(x)) : [];
  if (!items.length) return undefined;
  const assignees = (Array.isArray(o.assignees) ? o.assignees.map(readAssignee).filter((x): x is TidySheetAssignee => Boolean(x)) : []).slice(0, 12);
  const seen = new Set<string>();
  const uniq = items.filter((it) => (seen.has(it.key) ? false : (seen.add(it.key), true))).slice(0, 200);
  const keys = new Set(assignees.map((a) => a.key));
  const used = new Set(uniq.map((i) => i.area).filter(Boolean));
  const areas: TidySheetArea[] = [];
  for (const a of Array.isArray(o.areas) ? o.areas : []) {
    const name = cut((a as TidySheetArea)?.name, 40);
    if (!name || !used.has(name) || areas.some((x) => x.name === name)) continue;
    const rotation = (Array.isArray((a as TidySheetArea).rotation) ? (a as TidySheetArea).rotation : []).map((k) => cut(k, 40)).filter((k) => keys.has(k)).slice(0, 12);
    if (rotation.length) areas.push({ name, rotation });
  }
  const rotationFrom = typeof o.rotationFrom === "string" && DATE_RE.test(o.rotationFrom) ? o.rotationFrom : undefined;
  return {
    items: uniq,
    assignees,
    ...(areas.length ? { areas } : {}),
    ...(areas.length && rotationFrom ? { rotationFrom } : {}),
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
      const s = readTidyStoreSheet(sheet);
      if (s) byStore[sid] = s;
    }
  }
  return { byStore, provisional: v?.provisional !== false, updatedAt: row?.updatedAt, updatedBy: row?.updatedBy };
}

/** 店舗のチェックシート (未設定なら社内資料のその店舗のシート) */
export function tidyStoreSheet(db: Pick<Database, "settings">, storeId: string): TidyStoreSheet {
  return tidySheetSettings(db).byStore[storeId] ?? defaultTidySheet(storeId);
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

/** 印刷の項目名。持ち物の行 (包丁・軽トラ など、項目名 = まとまり) は担当の名前だけ、それ以外は「項目（名前）」 */
export function tidyItemPrintLabel(it: TidySheetItem, sheet: Pick<TidyStoreSheet, "assignees">, users: Pick<User, "id" | "name">[]): string {
  if (!it.assigneeKey) return it.label;
  const a = sheet.assignees.find((x) => x.key === it.assigneeKey);
  const name = a ? tidyAssigneeLabel(a, users) : it.assigneeKey;
  return it.label === it.group ? name : `${it.label}（${name}）`;
}

/** 1970-01-01 からの日数 */
const dayNum = (d: string) => Math.floor(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86400000);
/** その日を含む週の月曜 (1970-01-01 は木曜) */
const mondayNum = (d: string) => {
  const n = dayNum(d);
  return n - (((n + 3) % 7) + 7) % 7;
};

/** 当番の週の区切り (その月の日を月曜はじまりの週で分け、週ごとの当番の担当者枠) */
export function tidyRotationWeeks(month: string, rotation: string[], rotationFrom?: string): { from: string; days: number; assigneeKey?: string }[] {
  const days = tidySheetDays(month);
  const out: { from: string; days: number; assigneeKey?: string; monday: number }[] = [];
  const base = rotationFrom && DATE_RE.test(rotationFrom) ? mondayNum(rotationFrom) : undefined;
  for (const d of days) {
    const mon = mondayNum(d.date);
    const last = out[out.length - 1];
    if (last && last.monday === mon) {
      last.days++;
      continue;
    }
    const idx = base === undefined ? 0 : (mon - base) / 7;
    const assigneeKey = rotation.length ? rotation[((idx % rotation.length) + rotation.length) % rotation.length] : undefined;
    out.push({ from: d.date, days: 1, monday: mon, ...(assigneeKey ? { assigneeKey } : {}) });
  }
  return out.map((w) => ({ from: w.from, days: w.days, ...(w.assigneeKey ? { assigneeKey: w.assigneeKey } : {}) }));
}

export interface TidySheetPage {
  area?: string;
  /** 当番 (週ごとの名前)。当番のない区画は undefined */
  weeks?: { from: string; days: number; name: string }[];
  items: TidySheetItem[];
}

/** 印刷の 1 枚ずつ (区画ごと。区画なしの項目は先頭の 1 枚) */
export function tidySheetPages(sheet: TidyStoreSheet, users: Pick<User, "id" | "name">[], month: string): TidySheetPage[] {
  const order: (string | undefined)[] = [];
  for (const it of sheet.items) if (!order.includes(it.area)) order.push(it.area);
  order.sort((a, b) => (a === undefined ? -1 : b === undefined ? 1 : 0));
  return order.map((area) => {
    const items = sheet.items.filter((i) => i.area === area);
    const rot = area ? sheet.areas?.find((a) => a.name === area)?.rotation : undefined;
    if (!rot?.length) return { ...(area ? { area } : {}), items };
    const name = (key?: string) => {
      const a = sheet.assignees.find((x) => x.key === key);
      return a ? tidyAssigneeLabel(a, users) : "";
    };
    const weeks = tidyRotationWeeks(month, rot, sheet.rotationFrom).map((w) => ({ from: w.from, days: w.days, name: name(w.assigneeKey) }));
    return { area, weeks, items };
  });
}

const splitNames = (s: string) => s.split(/[,、，/／\s→]+/).map((x) => x.trim()).filter(Boolean);

/**
 * 貼り付け文 → 店舗の項目。
 * 「区画: 畳工場」で 1 枚を切る・「当番: 担当A, 担当B」でその区画の週ごとの順番・「■定位置確認」でまとまり・
 * 行の最後の「@担当A」でその人の持ち物の行 (「担当: 担当A」の行から下の項目もその人の行)
 */
export function parseTidySheetText(text: string): { items: TidySheetItem[]; assignees: TidySheetAssignee[]; areas: TidySheetArea[]; skipped: string[] } {
  const items: TidySheetItem[] = [];
  const assignees: TidySheetAssignee[] = [];
  const areas: TidySheetArea[] = [];
  const skipped: string[] = [];
  let group: string | undefined;
  let area: string | undefined;
  let blockAssignee: string | undefined;
  const slot = (label: string): string => {
    const l = label.trim().slice(0, 40);
    const key = `a${tidyItemKey(l)}`;
    if (!assignees.some((a) => a.key === key)) assignees.push({ key, label: l });
    return key;
  };
  const AREA_RE = /^(?:区画|シート|場所)\s*[:：]\s*(.+)$/;
  const ROT_RE = /^(?:当番|週の当番|順番)\s*[:：]\s*(.+)$/;
  const ASSIGN_RE = /^(?:担当|分担)\s*[:：]?\s*(.+)$/;
  const GROUP_RE = /^(?:[■◆#]+\s*(.+?)|【(.+?)】|\[(.+?)\]|(.+?)[:：])\s*$/;
  const BULLET_RE = /^(?:[\d０-９]+[.．)）、\s]+|[・\-‐－*＊□☐✓✔○◯●◇]+\s*)/;
  const OWNER_RE = /\s*@\s*([^@]+)$/;
  for (const raw of (text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.normalize("NFKC").replace(/\t/g, " ").trim();
    if (!line) continue;
    const ar = AREA_RE.exec(line);
    if (ar) {
      area = ar[1].trim().slice(0, 40) || undefined;
      group = undefined;
      blockAssignee = undefined;
      continue;
    }
    const rot = ROT_RE.exec(line);
    if (rot) {
      if (!area) continue;
      const rotation = splitNames(rot[1]).map(slot).slice(0, 12);
      const cur = areas.find((a) => a.name === area);
      if (cur) cur.rotation = rotation;
      else if (rotation.length) areas.push({ name: area, rotation });
      continue;
    }
    const asg = ASSIGN_RE.exec(line);
    if (asg) {
      blockAssignee = asg[1].trim() ? slot(asg[1]) : undefined;
      continue;
    }
    const g = GROUP_RE.exec(line);
    if (g && !BULLET_RE.test(line)) {
      group = (g[1] ?? g[2] ?? g[3] ?? g[4] ?? "").trim().slice(0, 40) || undefined;
      continue;
    }
    let label = line.replace(BULLET_RE, "").trim();
    let assigneeKey = blockAssignee;
    const own = OWNER_RE.exec(label);
    if (own) {
      assigneeKey = slot(own[1]);
      label = label.slice(0, own.index).trim();
    }
    label = label.slice(0, 120);
    if (!label) continue;
    const key = tidySheetItemKey(label, group, area, assigneeKey);
    if (items.some((x) => x.key === key)) {
      skipped.push(label);
      continue;
    }
    items.push({ key, label, ...(group ? { group } : {}), ...(area ? { area } : {}), ...(assigneeKey ? { assigneeKey } : {}) });
  }
  return { items: items.slice(0, 200), assignees: assignees.slice(0, 12), areas: areas.filter((a) => items.some((i) => i.area === a.name)), skipped };
}

/** 店舗の項目を貼り付け文に戻す */
export function tidySheetText(sheet: TidyStoreSheet): string {
  const out: string[] = [];
  const label = (key: string) => sheet.assignees.find((x) => x.key === key)?.label ?? key;
  let group: string | undefined;
  let area: string | undefined;
  let first = true;
  for (const it of sheet.items) {
    if (first || (it.area ?? "") !== (area ?? "")) {
      area = it.area;
      group = undefined;
      if (area) {
        if (out.length) out.push("");
        out.push(`区画: ${area}`);
        const rot = sheet.areas?.find((a) => a.name === area)?.rotation;
        if (rot?.length) out.push(`当番: ${rot.map(label).join(", ")}`);
      }
    }
    first = false;
    if ((it.group ?? "") !== (group ?? "")) {
      if (it.group) out.push(`■${it.group}`);
      group = it.group;
    }
    out.push(`${it.label}${it.assigneeKey ? ` @${label(it.assigneeKey)}` : ""}`);
  }
  return out.join("\n");
}
