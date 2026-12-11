/**
 * 販促の計画・町別反応率のデータ (settings の行。表は増やさない)
 *
 * - promo_towns              町名の一覧 (世帯数) と書き方の読み替え
 * - promo_areas              店舗ごとの反応率エリア (いくつかの町名の集まり)
 * - promo_vendors            配布の業者 (ポスティング・新聞折込・フリーペーパー)
 * - promo_vendor_areas:<ID>  業者ごとの発注エリア (業者の区域表の単位。町名の集まり + 世帯数)
 * - promo_plan:<年度>         年間チラシ計画 (予算・店舗の配分・単価・計画の行)
 * - promo_reaction_history   町別反応率の過去の年 (スプレッドシートから取り込んだ値)
 * - promo_reaction_forecast  翌年度の予測反応率 (エリアごとに人が決めた値)
 * - promo_individual         個人件数売上の目標・前年実績 (スプレッドシートの値・人が決めた値)
 * - promo_plan_import        スプレッドシートの取込 (読み込んだファイルと前回の結果)
 *
 * このファイルは画面・サーバー・テストで共通に使う (サーバー専用の import をしない)
 */
import type { Database } from "@/lib/db/types";
import type { TownAlias } from "./towns";

type SettingsDb = Pick<Database, "settings">;

export const PROMO_TOWNS_ID = "promo_towns";
export const PROMO_AREAS_ID = "promo_areas";
export const PROMO_VENDORS_ID = "promo_vendors";
export const vendorAreasId = (vendorId: string) => `promo_vendor_areas:${vendorId}`;
export const planId = (fy: number) => `promo_plan:${fy}`;
export const PROMO_REACTION_HISTORY_ID = "promo_reaction_history";
export const PROMO_REACTION_FORECAST_ID = "promo_reaction_forecast";
export const PROMO_INDIVIDUAL_ID = "promo_individual";
export const PROMO_PLAN_IMPORT_ID = "promo_plan_import";

export type PromoMedium = "posting" | "newspaper" | "freepaper" | "other";
export const PROMO_MEDIA: PromoMedium[] = ["posting", "newspaper", "freepaper", "other"];
export const PROMO_MEDIUM_LABEL: Record<PromoMedium, string> = { posting: "ポスティング", newspaper: "新聞折込", freepaper: "フリーペーパー折込", other: "その他" };

/** shared = 按分 (全店の予算) / store = 店舗別 (店舗の費用) */
export type PromoAlloc = "shared" | "store";
export const PROMO_ALLOC_LABEL: Record<PromoAlloc, string> = { shared: "按分", store: "店舗別" };

export interface PromoTown {
  name: string;
  households?: number;
}

export interface PromoTownSet {
  towns: PromoTown[];
  aliases: TownAlias[];
}

/** 反応率エリア (店舗ごと。スプレッドシートの町別反応率の 1 行) */
export interface ResponseArea {
  id: string;
  storeId: string;
  /** スプレッドシートの書き方のまま (画面の名前) */
  name: string;
  /** 町名の書き方 (towns.ts の matchScore で住所の町名と照合する) */
  towns: string[];
  /** 除く町名 */
  exclude: string[];
  /** 町名に分けられなかった書き方 (国道の以北・一部など。人が確かめる) */
  review: string[];
  group?: string;
  order: number;
  note?: string;
}

export interface PromoVendor {
  id: string;
  name: string;
  medium: PromoMedium;
  note?: string;
}

/** 業者の発注エリア (区域表の 1 行) */
export interface VendorArea {
  id: string;
  /** 業者の区域表の名前 (例: 京町１丁目1～10) */
  name: string;
  /** 区域表の番号 */
  code?: string;
  /** 含む町名 */
  towns: string[];
  /** 世帯数 (配布できる部数の目安) */
  households?: number;
  /** 地区 (ハイコムの地区・販売店の市郡など。業者のファイルから) */
  district?: string;
  /** 町名を業者のファイルの名前から決めた (画面で直すまで、新しいファイルの読み込みで決め直す) */
  townsAuto?: boolean;
  /** 名前から町名を推し量らない (新聞の販売店。町名を入れるまで町別反応率では「町名に配れなかった部数」) */
  noGuess?: boolean;
}

export interface Stamp {
  by: string;
  at: string;
}

export interface PlanAreaCopies {
  /** 発注エリアの ID (業者の区域表から選んだとき) */
  vendorAreaId?: string;
  name: string;
  copies: number;
}

/** 年間チラシ計画の 1 行 (店舗 × 配布日 × 種類) */
export interface PlanLine {
  id: string;
  storeId: string;
  /** 配布日 (YYYY-MM-DD) */
  date: string;
  /** スプレッドシートの日付の書き方 (9/3.4 など) */
  dateText?: string;
  medium: PromoMedium;
  vendorId?: string;
  /** チラシの内容 (通常・プレミアム・イベント…) */
  content: string;
  alloc: PromoAlloc;
  /** 部数 (発注エリアごとの部数があればその合計) */
  copies: number;
  areas: PlanAreaCopies[];
  note?: string;
  /** 業者に発注した */
  ordered?: Stamp;
  /** 配布が済んだ (町別反応率の実績) */
  distributed?: Stamp;
  /** 発注エリアごとの部数を業者の部数表のファイルから入れた (ファイルの名前・ファイルの合計を行の部数に合わせたときの元の合計) */
  areaFiles?: { names: string[]; scaledFrom?: number; by: string; at: string };
  source?: "import" | "screen";
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface MediumPrice {
  /** 1 部あたりの印刷費 (円) */
  print?: number;
  /** 1 部あたりの配布・折込の費用 (円) */
  delivery?: number;
}

export interface PromoBudget {
  /** 按分予算の部数 (全店) */
  totalCopies?: number;
  /** 店舗ごとの配分部数 */
  stores: Record<string, number>;
  prices: Partial<Record<PromoMedium, MediumPrice>>;
  /** 店舗 × 種類 の配布できる最大の部数 (スプレッドシートの MAX の表) */
  max: Record<string, Partial<Record<PromoMedium, number>>>;
  note?: string;
  /** import = スプレッドシートの値のまま / screen = 画面で直した (取込で上書きしない) */
  source?: "import" | "screen";
}

export interface PromoPlanYear {
  fy: number;
  budget: PromoBudget;
  lines: PlanLine[];
}

export interface ReactionValue {
  copies?: number;
  customers?: number;
  /** 反応率 (件数 ÷ 部数 × 100) */
  rate?: number;
}

export interface ReactionHistoryArea {
  /** 暦年 → 実績 */
  actual: Record<string, ReactionValue>;
  /** 年度 → 予測・配布予定 */
  plan: Record<string, ReactionValue>;
}

export interface ReactionHistory {
  areas: Record<string, ReactionHistoryArea>;
  /** 取り込んだ実績の暦年 */
  years: number[];
  importedAt?: string;
  importedBy?: string;
}

/** 年度 → エリア → 予測反応率 */
export type ReactionForecast = Record<string, Record<string, number>>;

export interface IndividualMonth {
  /** 目標の件数 */
  target?: number;
  /** 前年実績の件数 (スプレッドシートの値。なければシステムの前年の値) */
  prior?: number;
}

export interface IndividualStoreYear {
  /** 目標の客単価 (税別) */
  unitTarget?: number;
  /** 前年の客単価 (スプレッドシートの見出しの値) */
  unitPrior?: number;
  months: Record<string, IndividualMonth>;
  /** 画面で直した (スプレッドシートの取込で上書きしない) */
  manual?: boolean;
}

/** 年度 → 店舗 → 目標 */
export type IndividualTargets = Record<string, Record<string, IndividualStoreYear>>;

export interface PlanImportFile {
  key: string;
  name: string;
  size: number;
}

export interface PlanImportState {
  /** 読み込んだ (まだ取り込んでいない) ファイル */
  pending?: { files: PlanImportFile[]; by: string; at: string };
  last?: { names: string[]; by: string; at: string; summary: string };
}

/* ---------------- 読み書き ---------------- */

const valueOf = (db: SettingsDb, id: string): Record<string, unknown> => ((db.settings ?? []).find((s) => s.id === id)?.value ?? {}) as Record<string, unknown>;

export function writeSetting(db: SettingsDb, id: string, value: Record<string, unknown>, by: string, at: string): void {
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = value;
    row.updatedBy = by;
    row.updatedAt = at;
  } else db.settings.push({ id, value, updatedBy: by, updatedAt: at });
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const stamp = (v: unknown): Stamp | undefined => {
  const o = v as Partial<Stamp> | undefined;
  return o && typeof o.by === "string" && typeof o.at === "string" ? { by: o.by, at: o.at } : undefined;
};
const medium = (v: unknown): PromoMedium => (PROMO_MEDIA.includes(v as PromoMedium) ? (v as PromoMedium) : "other");

export function readTowns(db: SettingsDb): PromoTownSet {
  const v = valueOf(db, PROMO_TOWNS_ID);
  const towns = (Array.isArray(v.towns) ? v.towns : []).map((t) => ({ name: str((t as PromoTown).name), households: num((t as PromoTown).households) })).filter((t) => t.name);
  const aliases = (Array.isArray(v.aliases) ? v.aliases : []).map((a) => ({ from: str((a as TownAlias).from), to: str((a as TownAlias).to) })).filter((a) => a.from && a.to);
  return { towns, aliases };
}

export function readAreas(db: SettingsDb): ResponseArea[] {
  const v = valueOf(db, PROMO_AREAS_ID);
  return (Array.isArray(v.areas) ? v.areas : [])
    .map((a, i) => {
      const o = a as Partial<ResponseArea>;
      return { id: str(o.id), storeId: str(o.storeId), name: str(o.name), towns: strs(o.towns), exclude: strs(o.exclude), review: strs(o.review), group: str(o.group) || undefined, order: num(o.order) ?? i, note: str(o.note) || undefined };
    })
    .filter((a) => a.id && a.storeId && a.name)
    .sort((a, b) => a.order - b.order);
}

export function readVendors(db: SettingsDb): PromoVendor[] {
  const v = valueOf(db, PROMO_VENDORS_ID);
  return (Array.isArray(v.vendors) ? v.vendors : []).map((x) => ({ id: str((x as PromoVendor).id), name: str((x as PromoVendor).name), medium: medium((x as PromoVendor).medium), note: str((x as PromoVendor).note) || undefined })).filter((x) => x.id && x.name);
}

export function readVendorAreas(db: SettingsDb, vendorId: string): VendorArea[] {
  const v = valueOf(db, vendorAreasId(vendorId));
  return (Array.isArray(v.areas) ? v.areas : [])
    .map((x) => {
      const o = x as Partial<VendorArea>;
      return { id: str(o.id), name: str(o.name), code: str(o.code) || undefined, towns: strs(o.towns), households: num(o.households), ...(str(o.district) ? { district: str(o.district) } : {}), ...(o.townsAuto === true ? { townsAuto: true } : {}), ...(o.noGuess === true ? { noGuess: true } : {}) };
    })
    .filter((x) => x.id && x.name);
}

export function allVendorAreas(db: SettingsDb): Map<string, VendorArea & { vendorId: string }> {
  const out = new Map<string, VendorArea & { vendorId: string }>();
  for (const vd of readVendors(db)) for (const a of readVendorAreas(db, vd.id)) out.set(a.id, { ...a, vendorId: vd.id });
  return out;
}

const emptyBudget = (): PromoBudget => ({ stores: {}, prices: {}, max: {} });

function areaFilesOf(v: unknown): PlanLine["areaFiles"] {
  const o = v as Partial<NonNullable<PlanLine["areaFiles"]>> | undefined;
  if (!o || typeof o !== "object") return undefined;
  const names = strs(o.names);
  if (!names.length) return undefined;
  const from = num(o.scaledFrom);
  return { names, ...(from !== undefined ? { scaledFrom: from } : {}), by: str(o.by), at: str(o.at) };
}

export function readPlan(db: SettingsDb, fy: number): PromoPlanYear {
  const v = valueOf(db, planId(fy));
  const b = (v.budget ?? {}) as Partial<PromoBudget>;
  const budget: PromoBudget = emptyBudget();
  budget.totalCopies = num(b.totalCopies);
  for (const [k, n] of Object.entries(b.stores ?? {})) if (num(n) !== undefined) budget.stores[k] = n as number;
  for (const m of PROMO_MEDIA) {
    const p = (b.prices ?? {})[m];
    if (p) budget.prices[m] = { print: num(p.print), delivery: num(p.delivery) };
  }
  for (const [k, row] of Object.entries(b.max ?? {})) {
    const r: Partial<Record<PromoMedium, number>> = {};
    for (const m of PROMO_MEDIA) if (num((row as Record<string, unknown>)?.[m]) !== undefined) r[m] = (row as Record<string, number>)[m];
    budget.max[k] = r;
  }
  budget.note = str(b.note) || undefined;
  budget.source = b.source === "import" ? "import" : b.source === "screen" ? "screen" : undefined;
  const lines: PlanLine[] = (Array.isArray(v.lines) ? v.lines : [])
    .map((x) => {
      const o = x as Partial<PlanLine>;
      const areas = (Array.isArray(o.areas) ? o.areas : []).map((a) => ({ vendorAreaId: str(a.vendorAreaId) || undefined, name: str(a.name), copies: num(a.copies) ?? 0 })).filter((a) => a.name);
      return {
        id: str(o.id),
        storeId: str(o.storeId),
        date: str(o.date),
        dateText: str(o.dateText) || undefined,
        medium: medium(o.medium),
        vendorId: str(o.vendorId) || undefined,
        content: str(o.content),
        alloc: o.alloc === "store" ? "store" : "shared",
        copies: num(o.copies) ?? 0,
        areas,
        note: str(o.note) || undefined,
        ordered: stamp(o.ordered),
        distributed: stamp(o.distributed),
        areaFiles: areaFilesOf(o.areaFiles),
        source: o.source === "import" ? "import" : o.source === "screen" ? "screen" : undefined,
        createdBy: str(o.createdBy),
        createdAt: str(o.createdAt),
        updatedBy: str(o.updatedBy) || undefined,
        updatedAt: str(o.updatedAt) || undefined,
      } satisfies PlanLine;
    })
    .filter((l) => l.id && l.storeId && /^\d{4}-\d{2}-\d{2}$/.test(l.date))
    .sort((a, b) => a.date.localeCompare(b.date) || a.storeId.localeCompare(b.storeId) || a.id.localeCompare(b.id));
  return { fy, budget, lines };
}

/** 計画のある年度 */
export function planYears(db: SettingsDb): number[] {
  return (db.settings ?? [])
    .map((s) => /^promo_plan:(\d{4})$/.exec(s.id)?.[1])
    .filter((x): x is string => Boolean(x))
    .map(Number)
    .sort((a, b) => a - b);
}

export function readHistory(db: SettingsDb): ReactionHistory {
  const v = valueOf(db, PROMO_REACTION_HISTORY_ID);
  const areas: Record<string, ReactionHistoryArea> = {};
  const val = (x: unknown): ReactionValue => {
    const o = (x ?? {}) as ReactionValue;
    return { copies: num(o.copies), customers: num(o.customers), rate: num(o.rate) };
  };
  for (const [id, a] of Object.entries((v.areas ?? {}) as Record<string, Partial<ReactionHistoryArea>>)) {
    const actual: Record<string, ReactionValue> = {};
    const plan: Record<string, ReactionValue> = {};
    for (const [y, x] of Object.entries(a.actual ?? {})) actual[y] = val(x);
    for (const [y, x] of Object.entries(a.plan ?? {})) plan[y] = val(x);
    areas[id] = { actual, plan };
  }
  const years = (Array.isArray(v.years) ? v.years : []).filter((y): y is number => typeof y === "number").sort((a, b) => a - b);
  return { areas, years, importedAt: str(v.importedAt) || undefined, importedBy: str(v.importedBy) || undefined };
}

export function readForecast(db: SettingsDb): ReactionForecast {
  const v = valueOf(db, PROMO_REACTION_FORECAST_ID);
  const out: ReactionForecast = {};
  for (const [fy, m] of Object.entries((v.years ?? {}) as Record<string, Record<string, unknown>>)) {
    const r: Record<string, number> = {};
    for (const [id, x] of Object.entries(m ?? {})) if (num(x) !== undefined) r[id] = x as number;
    out[fy] = r;
  }
  return out;
}

export function readIndividual(db: SettingsDb): IndividualTargets {
  const v = valueOf(db, PROMO_INDIVIDUAL_ID);
  const out: IndividualTargets = {};
  for (const [fy, stores] of Object.entries((v.years ?? {}) as Record<string, Record<string, Partial<IndividualStoreYear>>>)) {
    const s: Record<string, IndividualStoreYear> = {};
    for (const [sid, y] of Object.entries(stores ?? {})) {
      const months: Record<string, IndividualMonth> = {};
      for (const [m, x] of Object.entries(y?.months ?? {})) {
        const t = num((x as IndividualMonth)?.target);
        const p = num((x as IndividualMonth)?.prior);
        if (t !== undefined || p !== undefined) months[m] = { target: t, prior: p };
      }
      s[sid] = { unitTarget: num(y?.unitTarget), unitPrior: num(y?.unitPrior), months, ...(y?.manual ? { manual: true } : {}) };
    }
    out[fy] = s;
  }
  return out;
}

export function readImportState(db: SettingsDb): PlanImportState {
  const v = valueOf(db, PROMO_PLAN_IMPORT_ID) as PlanImportState;
  const files = Array.isArray(v.pending?.files) ? v.pending!.files.filter((f) => typeof f?.key === "string" && typeof f?.name === "string") : [];
  return { pending: files.length ? { files, by: str(v.pending?.by), at: str(v.pending?.at) } : undefined, last: v.last?.at ? { ...v.last, names: strs(v.last.names) } : undefined };
}

/* ---------------- ID ---------------- */

/** 文字から決まる短い印 (同じ内容は何度取り込んでも同じ ID) */
export function stableKey(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

export const areaIdOf = (storeId: string, name: string) => `ra_${storeId}_${stableKey(name.normalize("NFKC").replace(/\s+/g, ""))}`;
export const vendorIdOf = (name: string) => `pv_${stableKey(name.normalize("NFKC").replace(/\s+/g, ""))}`;
export const vendorAreaIdOf = (vendorId: string, name: string) => `va_${stableKey(`${vendorId}|${name.normalize("NFKC").replace(/\s+/g, "")}`)}`;

/** 計画の行の部数 (発注エリアの部数があればその合計) */
export const lineCopies = (l: Pick<PlanLine, "copies" | "areas">): number => (l.areas.length ? l.areas.reduce((a, x) => a + x.copies, 0) : l.copies);

/** 年度の開始の日と終わりの日 */
export function fyRange(fy: number, startMonth: number): { from: string; to: string } {
  const from = `${fy}-${String(startMonth).padStart(2, "0")}-01`;
  const endY = startMonth === 1 ? fy : fy + 1;
  const endM = startMonth === 1 ? 12 : startMonth - 1;
  const last = new Date(Date.UTC(endY, endM, 0)).getUTCDate();
  return { from, to: `${endY}-${String(endM).padStart(2, "0")}-${String(last).padStart(2, "0")}` };
}
