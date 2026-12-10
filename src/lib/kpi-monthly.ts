import type { AuditChange, Database, StoreId } from "@/lib/db/types";
import { buildWorkReport } from "@/lib/ops-reports/work-report";
import { fiscalMonths } from "@/lib/kpi-basis";
import type { KpiSettings } from "@/lib/kpi-settings";
import { incentiveYearId } from "@/lib/incentive-year";
import { dateRange, monthEnd } from "@/lib/calendar";
import { addDays } from "@/lib/format";
import { isClosedDay } from "@/lib/schedule-capacity";
import { attendanceSettings, shiftMonth, staffCategory } from "@/lib/hr/timecard";

/**
 * 月次の手当 (KPI シートの「月間人日」「伝票件数」。月締め・翌月に現金で支給)
 * ------------------------------------------------------------
 * - 月間人日 (店舗): 人日の値 = 納品の枚数 ÷ 人日。基準 (既定 11) 以上の月は (2.5 万円 × 人数 − 総残業代) ÷ 人数 を 1 人あたりに支給
 *   人日の数え方 (お客様のご連絡 2026-12-09「■5 人日インセンティブ」。manDayFacts):
 *   ・枚数 = 納品の枚数 (納品ベース。予定表の納品の予定の 畳 + 襖類 (係数後) = 作業日報 /work-reports の納品の欄と同じ)
 *   ・人 = 店舗の所属人員 (店舗の職人。本部・役員・事務・パートは含めない。合志店は社長を除く 2 名)
 *   ・日 = 営業日 (休業日を除く。休日出勤の日を足す)
 *   ・休暇 = 有給などの単発の休暇は差し引かない。連続して 7 営業日以上休んだときだけ、その日数を差し引く
 *   人日の値が基準以上の月は自動でクリア。ただし総残業代 (システムにない) を入れるまでは支給しない (needsOvertime。0 円も入れる)
 * - 伝票件数 (事務): 月の伝票の件数 (個人以外 = 業者を含む) が 事務 1 人 110 件 × 人数 (既定 220 件) 以上の月は
 *   (1 万円 × 人数 − 総残業代) ÷ 人数。こちらは今までどおり実績の値かクリアの印を入れたときだけ支給
 * 事務・本部 (管理者) が実績の値・クリアの印・人数・総残業代・支給する勤務表の月 (payMonth。空 = 翌月) を入れて決める。
 * payMonth は支給が遅れた月を、あとの勤務表でまとめて支給するため (お客様のご連絡 2026-12-09: 合志店の 10 月分を 11 月分とあわせて 12 月末に)。
 * 保存先は年度の設定 (settings の id = incentive_<年度>) の monthly (src/lib/incentive-year.ts と同じ行)
 */

export type MonthlyUnit = StoreId | "office";

export interface MonthlyEntry {
  /** 実績の値 (人日・伝票件数)。空 = 目安の値で決める (人日) / 未入力 (伝票件数) */
  value?: number;
  /** クリアの印 (シートの「1」)。空 = 値と基準で決める */
  cleared?: boolean;
  /** 人数 (空 = 店舗の職人・事務担当の人数) */
  people?: number;
  /** 総残業代 (円) */
  overtime?: number;
  /** 支給する勤務表の月 (YYYY-MM。空 = 翌月) */
  payMonth?: string;
  note?: string;
}

export interface MonthlyRow {
  unit: MonthlyUnit;
  month: string;
  /** 目安の値 (人日 = 納品の枚数 ÷ 人日 / 伝票件数 = システムの受注の件数) */
  auto: number | null;
  /** 目安の内訳 */
  autoNote: string;
  /** 実績の値 (手入力。なければ空) */
  value: number | null;
  /** 目安の値なら基準以上 */
  autoClears: boolean;
  /** 基準 */
  threshold: number;
  cleared: boolean;
  /** クリアの決め方 (manual = 手で印を付けた / value = 実績の値と基準 / auto = 目安の人日と基準 / none = 未入力) */
  clearedBy: "manual" | "value" | "auto" | "none";
  people: number;
  overtime: number;
  /** 目安の人日でクリアしたが、総残業代が未入力 (入れるまで支給しない) */
  needsOvertime: boolean;
  /** 1 人あたりの支給額 (円) */
  perPerson: number;
  /** 支給する勤務表の月 (YYYY-MM) */
  payMonth: string;
  /** 支給する勤務表の月を手で決めた (遅れて支給) */
  payMonthSet: boolean;
  entry?: MonthlyEntry;
}

export const monthlyKey = (unit: MonthlyUnit, month: string) => `${unit}|${month}`;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 支給する勤務表の月として入れられるか (その月より後・12 か月以内) */
export function validPayMonth(month: string, payMonth: string): boolean {
  return MONTH_RE.test(payMonth) && payMonth > month && payMonth <= shiftMonth(month, 12);
}

export function readMonthlyEntries(db: Pick<Database, "settings">, fy: number): Record<string, MonthlyEntry> {
  const v = ((db.settings ?? []).find((s) => s.id === incentiveYearId(fy))?.value ?? {}) as { monthly?: Record<string, MonthlyEntry> };
  const out: Record<string, MonthlyEntry> = {};
  for (const [k, e] of Object.entries(v.monthly ?? {})) {
    if (!/^[a-z0-9_-]+\|\d{4}-\d{2}$/.test(k) || !e || typeof e !== "object") continue;
    const num = (x: unknown, max: number) => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= max ? x : undefined);
    const month = k.split("|")[1];
    const entry: MonthlyEntry = {
      value: num(e.value, 100000),
      cleared: typeof e.cleared === "boolean" ? e.cleared : undefined,
      people: num(e.people, 100),
      overtime: num(e.overtime, 100_000_000),
      payMonth: typeof e.payMonth === "string" && validPayMonth(month, e.payMonth) ? e.payMonth : undefined,
      note: typeof e.note === "string" && e.note ? e.note.slice(0, 200) : undefined,
    };
    if (Object.values(entry).some((x) => x !== undefined)) out[k] = entry;
  }
  return out;
}

/** 入力の内容を 1 行の文に (変更履歴の変更前・変更後) */
export function monthlyEntryText(e: MonthlyEntry | undefined): string {
  if (!e) return "未入力";
  const parts: string[] = [];
  if (e.value !== undefined) parts.push(`実績 ${e.value}`);
  if (e.cleared !== undefined) parts.push(e.cleared ? "クリア" : "未達");
  if (e.people !== undefined) parts.push(`${e.people} 人`);
  if (e.overtime !== undefined) parts.push(`総残業代 ${e.overtime.toLocaleString("ja-JP")} 円`);
  if (e.payMonth) parts.push(`${Number(e.payMonth.slice(0, 4))}年${Number(e.payMonth.slice(5))}月の勤務表で支給`);
  if (e.note) parts.push(`メモ: ${e.note}`);
  return parts.join("・") || "未入力";
}

/** 月次の手当の入力の変更 (変更履歴の changes。項目名 = 「合志 2026-10」) */
export function monthlyEntryChanges(stores: readonly { id: string; shortName?: string }[], before: Record<string, MonthlyEntry>, after: Record<string, MonthlyEntry>): AuditChange[] {
  const out: AuditChange[] = [];
  for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = monthlyEntryText(before[k]);
    const a = monthlyEntryText(after[k]);
    if (a === b) continue;
    const [unit, month] = k.split("|");
    out.push({ field: `${unit === "office" ? "事務" : (stores.find((x) => x.id === unit)?.shortName ?? unit)} ${month}`, before: b, after: a });
  }
  return out;
}

type MonthlyDb = Pick<Database, "schedule" | "orders" | "quotes" | "customers" | "users" | "settings" | "stores" | "jobSpecs" | "products" | "holidays" | "workReportDays"> &
  Partial<Pick<Database, "leaveRequests" | "holidayWorks">>;

/** 月の伝票の件数の目安 (システムの受注。キャンセルを除く・契約日の月・業者を含む) */
export function slipCount(db: Pick<Database, "orders">, month: string): number {
  return db.orders.filter((o) => o.status !== "cancelled" && o.contractDate?.slice(0, 7) === month).length;
}

/** 連続して休んだときだけ差し引く日数 (営業日) */
export const LONG_LEAVE_MIN_DAYS = 7;

export interface ManDayMember {
  userId: string;
  name: string;
  /** 休日出勤の日数 (半日 0.5) */
  holidayWork: number;
  /** 差し引いた休みの日数 (連続 7 営業日以上の休みのうち、その月の日) */
  longLeave: number;
  /** その人の人日 = 営業日 + 休日出勤 − 差し引いた休み */
  manDays: number;
}

export interface ManDayFacts {
  storeId: StoreId;
  month: string;
  /** 納品の畳 (表 + 新) */
  tatami: number;
  /** 納品の襖類 (係数後) */
  fusumaWeighted: number;
  /** 納品の枚数 = 畳 + 襖類 (係数後) */
  sheets: number;
  /** 営業日の日数 (休業日を除く) */
  businessDays: number;
  /** 所属人員 (店舗の職人) */
  members: ManDayMember[];
  manDays: number;
  /** 人日の値 = 枚数 ÷ 人日 (小数 1 桁)。人日が 0 なら null */
  value: number | null;
  /** 作業日報を作れなかった (予定がないなど) */
  noReport: boolean;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** 店舗の所属人員 (人日の「人」= 店舗の職人。本部・役員・事務・パートは含めない) */
export function manDayMembers(db: Pick<Database, "users" | "settings">, storeId: StoreId, clerkIds: readonly string[] = []): { id: string; name: string }[] {
  const att = attendanceSettings(db);
  return db.users.filter((u) => u.active && u.storeId === storeId && staffCategory(att, u, clerkIds) === "craft").map((u) => ({ id: u.id, name: u.name }));
}

/** 連続して LONG_LEAVE_MIN_DAYS 営業日以上休んだ日 (終日の休暇が続いた営業日。休業日は続きを切らない) のうち from〜to の日 */
export function longLeaveDays(db: Pick<Database, "holidays"> & Partial<Pick<Database, "leaveRequests">>, userId: string, from: string, to: string): string[] {
  const off = new Set<string>();
  for (const r of db.leaveRequests ?? []) {
    if (r.userId !== userId || r.status !== "approved" || r.slot !== "day") continue;
    for (const d of r.dates?.length ? r.dates : [r.date]) off.add(d);
  }
  if (!off.size) return [];
  // 月をまたぐ休みも続きとして数える (前後 60 日)
  const span = dateRange(addDays(from, -60), addDays(to, 60), 200).filter((d) => !isClosedDay(db, d));
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= LONG_LEAVE_MIN_DAYS) out.push(...run.filter((d) => d >= from && d <= to));
    run = [];
  };
  for (const d of span) {
    if (off.has(d)) run.push(d);
    else flush();
  }
  flush();
  return out;
}

/** 店舗・月の人日 (お客様の数え方。上の説明) */
export function manDayFacts(db: MonthlyDb, storeId: StoreId, month: string, clerkIds: readonly string[] = []): ManDayFacts {
  const from = `${month}-01`;
  const to = monthEnd(from);
  let tatami = 0;
  let fusumaWeighted = 0;
  let noReport = false;
  try {
    const r = buildWorkReport(db, storeId, month);
    tatami = r.totals.delivery.tatami;
    fusumaWeighted = r.totals.delivery.fusumaWeighted;
  } catch {
    noReport = true;
  }
  const businessDays = dateRange(from, to).filter((d) => !isClosedDay(db, d)).length;
  const members: ManDayMember[] = manDayMembers(db, storeId, clerkIds).map((u) => {
    const holidayWork = (db.holidayWorks ?? [])
      .filter((h) => h.userId === u.id && h.kind === "work" && h.date >= from && h.date <= to && isClosedDay(db, h.date))
      .reduce((a, h) => a + (h.slot === "day" ? 1 : 0.5), 0);
    const longLeave = longLeaveDays(db, u.id, from, to).length;
    return { userId: u.id, name: u.name, holidayWork, longLeave, manDays: Math.max(0, businessDays + holidayWork - longLeave) };
  });
  const manDays = members.reduce((a, m) => a + m.manDays, 0);
  const sheets = round1(tatami + fusumaWeighted);
  return { storeId, month, tatami, fusumaWeighted, sheets, businessDays, members, manDays, value: manDays > 0 ? round1(sheets / manDays) : null, noReport };
}

/** 人日の内訳の文 (画面の目安の欄) */
export function manDayNote(f: ManDayFacts): string {
  if (!f.members.length) return "店舗の職人がいません (人日を計算できません)";
  const hw = f.members.reduce((a, m) => a + m.holidayWork, 0);
  const ll = f.members.reduce((a, m) => a + m.longLeave, 0);
  return `納品: 畳 ${f.tatami} + 襖類 (係数後) ${f.fusumaWeighted} = ${f.sheets} 枚 ÷ 人日 ${f.manDays} (${f.members.length} 人 × 営業日 ${f.businessDays} 日${hw ? ` + 休日出勤 ${hw} 日` : ""}${ll ? ` − 連続 ${LONG_LEAVE_MIN_DAYS} 営業日以上の休み ${ll} 日` : ""})`;
}

/** 年度の月次の手当の表 (店舗 × 月の人日、事務 × 月の伝票件数)。今日より後の月は出さない */
export function monthlyAllowances(db: MonthlyDb, fy: number, s: KpiSettings, opts: { today: string; officePeople: number; storePeople?: (storeId: StoreId) => number; slipUntil?: string; months?: readonly string[] }): MonthlyRow[] {
  const rules = s.incentive.monthly;
  const entries = readMonthlyEntries(db, fy);
  // months = この月だけ (勤務表の支給のときは要る月だけ計算する。作業日報を店舗 × 月ごとに作るため)
  const months = fiscalMonths(fy, s.fiscalStartMonth).filter((m) => m <= opts.today.slice(0, 7) && (!opts.months || opts.months.includes(m)));
  const stores = db.stores.filter((x) => x.kind === "store");
  const rows: MonthlyRow[] = [];
  const pay = (cleared: boolean, yen: number, people: number, overtime: number) => (cleared && people > 0 ? Math.max(0, Math.round((yen * people - overtime) / people)) : 0);
  const payMonthOf = (month: string, e?: MonthlyEntry) => e?.payMonth ?? shiftMonth(month, 1);
  for (const month of months) {
    for (const st of stores) {
      const e = entries[monthlyKey(st.id, month)];
      const f = manDayFacts(db, st.id, month, s.clerkUserIds);
      const auto = f.noReport ? null : f.value;
      const autoNote = f.noReport ? "作業日報のデータなし" : manDayNote(f);
      const value = e?.value ?? null;
      const people = e?.people ?? opts.storePeople?.(st.id) ?? f.members.length;
      const autoClears = auto !== null && auto >= rules.manDayMin;
      const clearedBy: MonthlyRow["clearedBy"] = e?.cleared !== undefined ? "manual" : value !== null ? "value" : auto !== null ? "auto" : "none";
      const cleared = e?.cleared ?? (value !== null ? value >= rules.manDayMin : autoClears);
      const overtime = e?.overtime ?? 0;
      // 目安の人日でクリアした月は、総残業代を入れるまで支給しない (手で決めた月は今までどおり空 = 0 円)
      const needsOvertime = clearedBy === "auto" && cleared && e?.overtime === undefined;
      rows.push({ unit: st.id, month, auto, autoNote, value, autoClears, threshold: rules.manDayMin, cleared, clearedBy, people, overtime, needsOvertime, perPerson: needsOvertime ? 0 : pay(cleared, rules.manDayYen, people, overtime), payMonth: payMonthOf(month, e), payMonthSet: Boolean(e?.payMonth), entry: e });
    }
    // 事務の伝票件数の手当を廃止した月より後は出さない (勤怠の設定 incentives.slip.until。お客様のご回答 2026-11-30「11月分から廃止」)
    if (opts.slipUntil && month > opts.slipUntil) continue;
    const e = entries[monthlyKey("office", month)];
    const auto = slipCount(db, month);
    const people = e?.people ?? opts.officePeople;
    const threshold = rules.slipPerClerk * Math.max(1, people);
    const value = e?.value ?? null;
    const cleared = e?.cleared ?? (value !== null && value >= threshold);
    const overtime = e?.overtime ?? 0;
    rows.push({ unit: "office", month, auto, autoNote: "システムの受注の件数 (契約日の月・業者を含む。移行した伝票の数え方はシートと違うことがあるため目安)", value, autoClears: auto >= threshold, threshold, cleared, clearedBy: e?.cleared !== undefined ? "manual" : value !== null ? "value" : "none", people, overtime, needsOvertime: false, perPerson: pay(cleared, rules.slipYen, people, overtime), payMonth: payMonthOf(month, e), payMonthSet: Boolean(e?.payMonth), entry: e });
  }
  return rows;
}
