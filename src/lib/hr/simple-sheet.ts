import { LEAVE_SLOT, LEAVE_TYPE } from "./leave";
import { clock, fmtHm, WEEKDAY_JA, weekdayOf, type PeriodSummary } from "./timecard";
import { castimeDayKind, type CastimeRecord } from "./castime-record";

/**
 * 出勤表 (お客様のご要望 2026-12-21「上部の数字や項目が多く、どこを見ればよいか分かりにくい。出勤日数・実働時間・残業時間・有給・振休の取得と残日数が一目で分かる、シンプルな出勤表に」)
 * ------------------------------------------------------------
 * 上に大きく 5 つ (出勤日数・実働時間・残業時間・有給・振休) → あるときだけ 休日出勤・欠勤・遅刻早退・特別休暇 → 日ごとの表 (区分・出勤・退勤・休憩・実働・残業・メモ)。
 * 打刻の月は periodSummary から、打刻を使う前の月はキャスタイムの勤務記録表 (castime-record.ts) から同じ形に。画面 (勤務表) と印刷で共通
 */

export type SheetTone = "work" | "off" | "leave" | "holiday" | "absent" | "none";

export interface SheetDay {
  date: string;
  weekday: string;
  /** 区分 (出勤・休日・有給・有給 (半日)・振休・休日出勤・欠勤 など) */
  label: string;
  tone: SheetTone;
  in?: string;
  out?: string;
  breakMin: number;
  workedMin: number;
  overtimeMin: number;
  memo: string;
}

export interface SimpleSheet {
  source: "timecard" | "castime";
  from: string;
  to: string;
  part: boolean;
  attendDays: number;
  workedMin: number;
  /** 実際の残業 (シフト外残業。固定残業を引く前) */
  overtimeMin: number;
  /** 固定残業 (分。適用しない = undefined) と、それを超えた残業 (労務士へ送る残業) */
  fixedMin?: number;
  overFixedMin: number;
  holidayWorkDays: number;
  absentDays: number;
  lateEarlyMin: number;
  specialDays: number;
  paidTaken: number;
  compTaken: number;
  /** 締めの日の残り (見られない人には undefined) */
  paidRemaining?: number;
  compRemaining?: number;
  days: SheetDay[];
}

const join = (a: (string | false | undefined)[]) => a.filter(Boolean).join("・");

export function simpleFromSummary(sum: PeriodSummary, showBalance: boolean): SimpleSheet {
  const part = sum.category === "part";
  const days: SheetDay[] = sum.days.map((d) => {
    const leaves = d.leaves.map((l) => `${LEAVE_TYPE[l.type].label}${l.slot === "day" ? "" : ` (${LEAVE_SLOT[l.slot]})`}`);
    const off = d.dayType !== "work";
    let label = "";
    let tone: SheetTone = "none";
    if (d.absent) [label, tone] = ["欠勤", "absent"];
    else if (d.holidayWork) [label, tone] = [`休日出勤${d.holidayWork.slot === "day" ? "" : ` (${LEAVE_SLOT[d.holidayWork.slot]})`}`, "holiday"];
    else if (d.fullLeave) [label, tone] = [leaves.join("・"), "leave"];
    else if (off) [label, tone] = [d.holiday ?? "休日", "off"];
    else if (d.attended || d.inMin !== undefined) [label, tone] = [leaves.length ? `出勤・${leaves.join("・")}` : "出勤", leaves.length ? "leave" : "work"];
    else if (leaves.length) [label, tone] = [leaves.join("・"), "leave"];
    return {
      date: d.date,
      weekday: WEEKDAY_JA[weekdayOf(d.date)],
      label,
      tone,
      in: d.inMin !== undefined ? clock(d.inMin) : undefined,
      out: d.outMin !== undefined ? clock(d.outMin) : undefined,
      breakMin: d.breakMin,
      workedMin: d.workedMin,
      overtimeMin: d.outsideMin,
      memo: join([d.lateMin > 0 && `遅刻 ${fmtHm(d.lateMin)}`, d.earlyMin > 0 && `早退 ${fmtHm(d.earlyMin)}`, d.missing && "打刻漏れ", d.pending.length > 0 && "申請中", d.special && d.special.name]),
    };
  });
  return {
    source: "timecard",
    from: sum.from,
    to: sum.to,
    part,
    attendDays: sum.attendDays,
    workedMin: sum.workedMin,
    overtimeMin: part ? sum.outsideMin : sum.targetMin,
    fixedMin: sum.fixed.on ? sum.fixedMin : undefined,
    overFixedMin: sum.overtimeMin,
    holidayWorkDays: sum.holidayWorkDays,
    absentDays: sum.absentDays,
    lateEarlyMin: sum.lateMin + sum.earlyMin,
    specialDays: sum.specialDays,
    paidTaken: sum.paidDays,
    compTaken: sum.compDays,
    paidRemaining: showBalance ? sum.paidRemaining : undefined,
    compRemaining: showBalance ? sum.compRemaining : undefined,
    days,
  };
}

const CASTIME_LABEL = { work: "出勤", off: "休日", paid: "有給", paid_half: "出勤・有給 (半日)", comp: "振休", holiday_work: "休日出勤", absent: "欠勤" } as const;
const PLAIN_STATUS = new Set(["勤務", "所休", "法休", "有休", "欠勤", "所休出勤", "法休出勤", "勤務(有休)"]);
const CASTIME_TONE: Record<keyof typeof CASTIME_LABEL, SheetTone> = { work: "work", off: "off", paid: "leave", paid_half: "leave", comp: "leave", holiday_work: "holiday", absent: "absent" };

/** キャスタイムの勤務記録表の 1 人 → 出勤表 (fixed = 固定残業の分。適用しないときは undefined) */
export function simpleFromCastime(rec: CastimeRecord, opts: { part: boolean; fixedMin?: number; showBalance: boolean }): SimpleSheet {
  const days: SheetDay[] = rec.days.map((d) => {
    const k = castimeDayKind(d.status);
    return {
      date: d.date,
      weekday: d.weekday,
      label: CASTIME_LABEL[k],
      tone: CASTIME_TONE[k],
      in: d.in,
      out: d.out,
      breakMin: d.breakMin,
      workedMin: d.workedMin,
      overtimeMin: d.outsideMin,
      // 区分に表せないキャスタイムの表記 (「勤務(振休)」「法休(振休消化 08/30)」「所休(有休付与)」など) はそのまま
      memo: PLAIN_STATUS.has(d.status) ? "" : d.status,
    };
  });
  return {
    source: "castime",
    from: rec.from,
    to: rec.to,
    part: opts.part,
    attendDays: rec.attendDays,
    workedMin: rec.workedMin,
    overtimeMin: rec.outsideMin,
    fixedMin: opts.part ? undefined : opts.fixedMin,
    overFixedMin: opts.part ? 0 : Math.max(0, rec.outsideMin - (opts.fixedMin ?? 0)),
    holidayWorkDays: rec.scheduledOffWorkDays + rec.legalOffWorkDays,
    absentDays: rec.absentDays,
    lateEarlyMin: rec.lateMin + rec.earlyMin,
    specialDays: rec.taken.special || rec.specialLeave,
    paidTaken: rec.taken.paid,
    compTaken: rec.taken.comp,
    paidRemaining: opts.showBalance ? rec.remaining.paid : undefined,
    compRemaining: opts.showBalance ? rec.remaining.comp : undefined,
    days,
  };
}

/** 勤務記録表で見るか (その月の締めの日が打刻を使い始めた日より前) */
export function beforeTimecards(startDate: string | undefined, to: string): boolean {
  return Boolean(startDate && to < startDate);
}
