import type { AttendanceLineCalc, Database, User } from "@/lib/db/types";
import { kpiSettings } from "@/lib/kpi-settings";
import { matchEmployee } from "./leave";
import { attendanceEmployees, attendanceSettings, fixedOvertimeOf, fmtHm, hourlyRateOn, payLabelOf, staffCategory, staffNameKey, type ExtraStaff } from "./timecard";
import { incentiveNote, monthIncentives } from "./incentive-month";
import { extraLine, noteFor, previousOrder, type BuiltLine, type BuiltMonth } from "./attendance-build";
import type { CastimeRecord } from "./castime-record";

/**
 * キャスタイムの勤務記録表 (PDF) から、労務士へ送る勤務表を作る (新システムの打刻より前の月。2026 年 12 月分 = 11/21〜12/20)
 * ------------------------------------------------------------
 * 数字はキャスタイムの集計のまま、社内総合マニュアルの対応表で労務士の書式に写す (打刻から作る attendance-build.ts と同じ対応):
 * 出勤日数 = 出勤 (休日出勤を含む) / 欠勤 = 全日欠勤 / 遅刻・早退 = 遅刻 + 早退 の時間 / 残業 = シフト外残業 − 固定残業 (社員ごとの設定) /
 * 有給 = 有休の消化 / パートの出勤時間 = 勤務 / 備考 = 振休消化・休日出勤 (所休出勤 + 法休出勤)・独自休暇・深夜残業 と インセンティブ (新システムで計算。Google 口コミを含む)
 * 役員は載せない。並びは前の月の表の順。勤務記録表にない社員・アカウントのない社員は空の行 (手で入れる)
 */

export const CASTIME_SOURCE_LABEL = "キャスタイムの勤務記録表から作成";

export interface CastimeMatch {
  rec: CastimeRecord;
  user?: User;
  extra?: ExtraStaff;
  /** 載せない理由 (役員) */
  skip?: string;
  /** 社員が分からない */
  error?: string;
}

/** 勤務記録表の 1 人 → 社員 (氏名で。髙/高・空白の違いは同じ) */
export function matchCastimeRecords(db: Pick<Database, "users" | "stores" | "settings">, records: CastimeRecord[]): CastimeMatch[] {
  const s = attendanceSettings(db);
  const clerks = kpiSettings(db as Database).clerkUserIds;
  const users = attendanceEmployees(db);
  return records.map((rec) => {
    const m = matchEmployee(users, rec.name);
    if (m.user) {
      if (staffCategory(s, m.user, clerks) === "officer") return { rec, user: m.user, skip: "役員のため勤務表に載せません" };
      return { rec, user: m.user };
    }
    const k = staffNameKey(rec.name).replace(/髙/g, "高");
    const extra = s.extraStaff.find((e) => staffNameKey(e.name).replace(/髙/g, "高") === k || staffNameKey(e.key).replace(/髙/g, "高") === k);
    if (extra) return { rec, extra };
    return { rec, error: m.error ?? "社員が見つかりません" };
  });
}

function recordLine(db: Database, rec: CastimeRecord, sort: number, who: { user?: User; extra?: ExtraStaff; employeeNo?: string; part: boolean }, inc: string[], incCalc: Pick<AttendanceLineCalc, "incentiveSalary" | "incentiveCash" | "incentiveItems">, warnings: string[]): BuiltLine {
  const s = attendanceSettings(db);
  const clerks = kpiSettings(db).clerkUserIds;
  const fixed = who.user ? fixedOvertimeOf(s, who.user, clerks, rec.from) : { on: false, hours: 0, min: 0 as number, from: undefined as string | undefined };
  const part = who.part;
  const overtime = part ? 0 : fixed.on ? Math.max(0, rec.outsideMin - fixed.min) : rec.outsideMin;
  const holidayWorkDays = rec.scheduledOffWorkDays + rec.legalOffWorkDays;
  const specialDays = rec.taken.special || rec.specialLeave;
  const note = noteFor({ compDays: rec.taken.comp, holidayWorkDays, specialDays, specialReasons: [], nightMin: rec.nightMin }, inc);
  const le = rec.lateMin + rec.earlyMin;
  const w: string[] = [];
  const rate = part && who.user ? hourlyRateOn(s, who.user.id, rec.to)?.yen : who.extra?.hourlyRate;
  if (part && !rate) w.push("時給が未設定");
  if (!who.user && !who.extra) w.push("社員が見つかりません (勤務記録表の氏名のまま載せています)");
  if (!who.user && !part) w.push("アカウントのない社員のため固定残業を引いていません (残業はシフト外残業のまま)");
  if (rec.scheduled.paid || rec.scheduled.comp) w.push(`出力日より後の休暇の予定 (有休 ${rec.scheduled.paid} 日・振休 ${rec.scheduled.comp} 日) は新システムで申請・登録してください`);
  for (const x of w) warnings.push(`${rec.name}: ${x}`);
  return {
    kind: part ? "part" : "staff",
    sort,
    employeeNo: who.employeeNo,
    userId: who.user?.id,
    name: who.user?.name ?? who.extra?.name ?? rec.name,
    workDays: rec.attendDays,
    absenceDays: part ? undefined : rec.absentDays || undefined,
    lateEarly: part || le <= 0 ? undefined : fmtHm(le),
    overtime: part || overtime <= 0 ? undefined : fmtHm(overtime),
    workHours: part ? fmtHm(rec.workedMin) : undefined,
    hourlyRate: rate,
    paidLeaveDays: rec.taken.paid || undefined,
    note,
    source: "import",
    calc: {
      from: rec.from,
      to: rec.to,
      outsideMin: rec.outsideMin,
      fixedMin: fixed.on ? fixed.min : 0,
      targetMin: rec.outsideMin,
      fixedOn: part ? undefined : fixed.on,
      fixedFrom: fixed.from,
      scheduledOffMin: rec.scheduledOffMin,
      legalOffMin: rec.legalOffMin,
      nightMin: rec.nightMin,
      lateMin: rec.lateMin,
      earlyMin: rec.earlyMin,
      workedMin: rec.workedMin,
      holidayWorkDays,
      compUsedDays: rec.taken.comp,
      specialDays,
      paidRemaining: rec.remaining.paid,
      compRemaining: rec.remaining.comp,
      ...incCalc,
      warnings: w,
    },
  };
}

/** 勤務記録表から勤務表の月を作る (書き込まない。書き込みは attendance-build.ts の applyBuiltMonth) */
export function buildCastimeMonth(db: Database, records: CastimeRecord[], today: string): BuiltMonth {
  const yearMonth = records[0]?.yearMonth ?? "";
  const s = attendanceSettings(db);
  const clerks = kpiSettings(db).clerkUserIds;
  const from = records.map((r) => r.from).filter(Boolean).sort()[0] ?? "";
  const to = records.map((r) => r.to).filter(Boolean).sort().at(-1) ?? "";
  const users = attendanceEmployees(db).filter((u) => staffCategory(s, u, clerks) !== "officer");
  const incentives = monthIncentives(db, yearMonth, users, today, s);
  const { order, byName, numbers } = previousOrder(db, yearMonth);
  const matches = matchCastimeRecords(db, records);
  const warnings: string[] = [];
  if (s.startDate && to >= s.startDate) warnings.push(`勤務記録表の期間 (〜${to}) が打刻を使い始めた日 (${s.startDate}) と重なっています。重なる日は打刻と二重にならないよう確かめてください。`);
  const byUser = new Map(matches.filter((m) => m.user && !m.skip).map((m) => [m.user!.id, m]));
  const userKeys = new Set(users.map((u) => staffNameKey(u.name)));
  const extras = s.extraStaff.filter((e) => (!e.until || e.until >= yearMonth) && !userKeys.has(e.key));
  type Entry = { part: boolean; rank: number; user?: User; extra?: ExtraStaff; rec?: CastimeRecord };
  const entries: Entry[] = [
    ...users.map((u, i) => ({ part: staffCategory(s, u, clerks) === "part", rank: order.get(u.id) ?? byName.get(staffNameKey(u.name)) ?? 1000 + i, user: u, rec: byUser.get(u.id)?.rec })),
    ...extras.map((e, i) => ({ part: e.kind === "part", rank: byName.get(e.key) ?? 2000 + i, extra: e, rec: matches.find((m) => m.extra === e)?.rec })),
    ...matches.filter((m) => m.error).map((m, i) => ({ part: false, rank: byName.get(staffNameKey(m.rec.name)) ?? 3000 + i, rec: m.rec })),
  ].sort((a, b) => Number(a.part) - Number(b.part) || a.rank - b.rank);
  const lines: BuiltLine[] = entries.map((e, i) => {
    if (!e.rec) {
      if (e.extra) return extraLine(e.extra, i, from, to, warnings);
      const u = e.user!;
      const msg = "勤務記録表にありません。出勤日数などを手で入力してください";
      warnings.push(`${u.name}: ${msg}`);
      return { kind: e.part ? "part" : "staff", sort: i, employeeNo: s.profiles[u.id]?.employeeNo ?? numbers.get(u.id), userId: u.id, name: u.name, source: "manual", calc: { from, to, outsideMin: 0, fixedMin: 0, nightMin: 0, lateMin: 0, earlyMin: 0, workedMin: 0, holidayWorkDays: 0, compUsedDays: 0, specialDays: 0, incentiveSalary: 0, incentiveCash: 0, incentiveItems: [], warnings: [msg] } };
    }
    const inc = e.user ? incentives.persons.get(e.user.id) : undefined;
    const employeeNo = e.user ? (s.profiles[e.user.id]?.employeeNo ?? numbers.get(e.user.id)) : e.extra?.employeeNo;
    return recordLine(db, e.rec, i, { user: e.user, extra: e.extra, employeeNo, part: e.part }, incentiveNote(inc), { incentiveSalary: inc?.salary ?? 0, incentiveCash: inc?.cash ?? 0, incentiveItems: (inc?.items ?? []).map((x) => ({ label: x.label, yen: x.yen, pay: x.pay, detail: x.detail })) }, warnings);
  });
  for (const n of incentives.notes) warnings.push(n);
  return { yearMonth, from, to, payLabel: payLabelOf(yearMonth), lines, incentives, summaries: new Map(), warnings };
}

/** 取り込んだ結果の文 (画面の知らせ・変更履歴) */
export function castimeImportSummary(built: BuiltMonth, matches: CastimeMatch[]): string {
  const [y, m] = built.yearMonth.split("-").map(Number);
  const used = matches.filter((x) => !x.skip).length;
  const skipped = matches.filter((x) => x.skip).map((x) => `${x.rec.name} (${x.skip})`);
  const inc = [...built.incentives.persons.values()].reduce((t, p) => t + p.cash + p.salary, 0);
  return `キャスタイムの勤務記録表から ${y}年${m}月分の勤務表を作りました (${used} 人${skipped.length ? `・${skipped.join("・")}` : ""})。インセンティブ ${inc.toLocaleString("ja-JP")} 円を備考に入れました。${built.warnings.length ? `確かめること ${built.warnings.length} 件を見てから確定してください。` : "内容を確かめて確定してください。"}`;
}
