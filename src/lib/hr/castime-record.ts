/**
 * キャスタイムの「勤務記録表」(勤務記録一括出力の PDF。1 人 = 1 ページ) の読み取り (お客様のご依頼 2026-12-21)
 * ------------------------------------------------------------
 * PDF の文字 (pdftotext -layout) から、社員ごとの 集計 (勤務日数・勤務時間)・休暇 (消化・付与・残)・日ごとの記録 を読む。import なしの純粋な関数
 * (テスト・画面・操作で共通。PDF から文字を取り出すのは castime-store.ts)。
 * 使い道: ① 新システムより前の月 (2026 年 12 月分 = 11/21〜12/20) の労務士へ送る勤務表 (castime-month.ts)
 * ② 有給・振休の残日数の引き継ぎ (休暇残時間 (集計時点) = 締めの日の残り。leave-import.ts)
 * ③ 出勤表 (simple-sheet.ts) の表示
 */

export interface CastimeDay {
  /** YYYY-MM-DD */
  date: string;
  /** 曜日 (日〜土) */
  weekday: string;
  /** シフト「08:00～17:20」(休みの日は空) */
  shiftStart?: string;
  shiftEnd?: string;
  /** 実績 (打刻) */
  in?: string;
  out?: string;
  /** 勤務状況 (「勤務」「勤務(有休)」「所休」「法休(振休消化 08/30)」など。キャスタイムの表記のまま) */
  status: string;
  workedMin: number;
  breakMin: number;
  /** シフト外 (残業) */
  outsideMin: number;
}

export interface CastimeLeave {
  paid: number;
  comp: number;
  daikyu: number;
  special: number;
}

export interface CastimeRecord {
  /** ページ (1 から) */
  page: number;
  dept: string;
  name: string;
  memberId?: string;
  /** 集計対象月 (YYYY-MM) */
  yearMonth: string;
  /** 出力日 (YYYY-MM-DD) */
  outputOn?: string;
  /** 日ごとの記録の最初・最後の日 (締めの期間) */
  from: string;
  to: string;
  /** 勤務日数 */
  attendDays: number;
  absentDays: number;
  lateDays: number;
  earlyDays: number;
  nightDays: number;
  scheduledOffWorkDays: number;
  legalOffWorkDays: number;
  scheduledOffDays: number;
  legalOffDays: number;
  /** 勤務時間 (分) */
  workedMin: number;
  breakMin: number;
  shiftMin: number;
  regularMin: number;
  overtimeMin: number;
  /** シフト外残業 (労務士の書式の残業 = これ − 固定残業) */
  outsideMin: number;
  legalInOvertimeMin: number;
  legalOverOvertimeMin: number;
  nightMin: number;
  scheduledOffMin: number;
  legalOffMin: number;
  absentMin: number;
  absenceMin: number;
  lateMin: number;
  earlyMin: number;
  /** 休暇 (日) */
  taken: CastimeLeave;
  granted: CastimeLeave;
  /** 休暇残 (集計時点 = 締めの日) */
  remaining: CastimeLeave;
  /** 休暇残 / 消化予定 (出力日時点。予定 = 出力日より後に申請済みの休暇) */
  outputRemaining: CastimeLeave;
  scheduled: CastimeLeave;
  /** 特殊日集計 (休業・教育・特別休暇) */
  specialClosed: number;
  specialTraining: number;
  specialLeave: number;
  days: CastimeDay[];
}

export interface CastimeParse {
  records: CastimeRecord[];
  problems: string[];
}

const HM = /^(\d+):(\d{2})$/;
const minOf = (s: string): number => {
  const m = HM.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};
const DAYS_RE = /(\d+(?:\.\d+)?)日/g;
const daysIn = (s: string) => [...s.matchAll(DAYS_RE)].map((m) => Number(m[1]));
const timesIn = (s: string) => s.match(/\b\d+:\d{2}\b/g) ?? [];
const pad = (n: number | string) => String(n).padStart(2, "0");
const leave = (a: number[], i: number): CastimeLeave => ({ paid: a[i] ?? 0, comp: a[i + 1] ?? 0, daikyu: a[i + 2] ?? 0, special: a[i + 3] ?? 0 });

const HEAD_RE = /部署名\s+(.*?)\s+氏名\s+(.+?)\s+(?:会員ID\s+(\S+)\s+)?勤務記録表\s+集計対象月\s+(\d{4})年(\d{1,2})月(?:\s+出力日\s+(\d{4})年(\d{1,2})月(\d{1,2})日)?/;
const DAY_RE = /^\s*(\d{1,2})月(\d{1,2})日\((.)\)\s+(\S+)\s+(\S+)\s+(.*)$/;

/** 1 日の行 (「11月21日(土) 08:00～17:20 07:45～17:20 勤務(振休) 9:20 0:00 0:00 …」) */
function parseDay(line: string, yearMonth: string): CastimeDay | undefined {
  const m = DAY_RE.exec(line);
  if (!m) return undefined;
  const [, mo, d, wd, shift, actual, rest] = m;
  // 勤務状況は最初の時間 (h:mm) の前まで (「法休(振休消化 08/30)」のように空白を含む)
  const t = /(?:^|\s)\d+:\d{2}(?=\s|$)/.exec(rest);
  const statusEnd = t ? t.index : rest.length;
  const status = rest.slice(0, statusEnd).trim();
  const times = timesIn(rest.slice(statusEnd));
  const ty = Number(yearMonth.slice(0, 4));
  const tm = Number(yearMonth.slice(5, 7));
  const year = Number(mo) > tm ? ty - 1 : ty;
  const range = (s: string) => {
    const r = /^(\d{1,2}:\d{2})[～~〜](\d{1,2}:\d{2})$/.exec(s);
    return r ? [r[1].padStart(5, "0"), r[2].padStart(5, "0")] : [];
  };
  const [shiftStart, shiftEnd] = range(shift);
  const [inT, outT] = range(actual);
  return {
    date: `${year}-${pad(mo)}-${pad(d)}`,
    weekday: wd,
    shiftStart,
    shiftEnd,
    in: inT,
    out: outT,
    status,
    workedMin: minOf(times[0] ?? ""),
    breakMin: minOf(times[1] ?? ""),
    outsideMin: minOf(times[2] ?? ""),
  };
}

/** pdftotext -layout の文字 → 社員ごとの記録 */
export function parseCastimeText(text: string): CastimeParse {
  const lines = text.normalize("NFC").replace(/\r\n?/g, "\n").split(/\n|\f/);
  const records: CastimeRecord[] = [];
  const problems: string[] = [];
  let cur: CastimeRecord | undefined;
  let want: "counts" | "leave" | "special" | undefined;
  let page = 0;
  const done = () => {
    if (!cur) return;
    if (!cur.days.length) problems.push(`${cur.page} ページ目 (${cur.name}): 日ごとの記録が読めませんでした`);
    else {
      cur.from = cur.days[0].date;
      cur.to = cur.days[cur.days.length - 1].date;
    }
    records.push(cur);
    cur = undefined;
  };
  for (const line of lines) {
    const h = HEAD_RE.exec(line);
    if (h) {
      done();
      page++;
      const zero: CastimeLeave = { paid: 0, comp: 0, daikyu: 0, special: 0 };
      cur = {
        page,
        dept: h[1].trim(),
        name: h[2].trim(),
        memberId: h[3],
        yearMonth: `${h[4]}-${pad(h[5])}`,
        outputOn: h[6] ? `${h[6]}-${pad(h[7])}-${pad(h[8])}` : undefined,
        from: "",
        to: "",
        attendDays: 0, absentDays: 0, lateDays: 0, earlyDays: 0, nightDays: 0, scheduledOffWorkDays: 0, legalOffWorkDays: 0, scheduledOffDays: 0, legalOffDays: 0,
        workedMin: 0, breakMin: 0, shiftMin: 0, regularMin: 0, overtimeMin: 0, outsideMin: 0, legalInOvertimeMin: 0, legalOverOvertimeMin: 0, nightMin: 0, scheduledOffMin: 0, legalOffMin: 0, absentMin: 0, absenceMin: 0, lateMin: 0, earlyMin: 0,
        taken: zero, granted: zero, remaining: zero, outputRemaining: zero, scheduled: zero,
        specialClosed: 0, specialTraining: 0, specialLeave: 0,
        days: [],
      };
      want = undefined;
      continue;
    }
    if (!cur) continue;
    if (/^\s*出勤\s+全日欠勤/.test(line)) {
      want = "counts";
      continue;
    }
    if (/^\s*有休\s+振休\s+代休/.test(line)) {
      want = "leave";
      continue;
    }
    if (/^\s*休業\s+教育\s+特別休暇/.test(line)) {
      want = "special";
      continue;
    }
    if (want === "counts" && line.trim()) {
      want = undefined;
      const d = daysIn(line);
      const t = timesIn(line).map(minOf);
      if (d.length < 9 || t.length < 15) {
        problems.push(`${cur.page} ページ目 (${cur.name}): 勤務日数・勤務時間の行が読めませんでした`);
        continue;
      }
      [cur.attendDays, cur.absentDays, cur.lateDays, cur.earlyDays, cur.nightDays, cur.scheduledOffWorkDays, cur.legalOffWorkDays, cur.scheduledOffDays, cur.legalOffDays] = d;
      [cur.workedMin, cur.breakMin, cur.shiftMin, cur.regularMin, cur.overtimeMin, cur.outsideMin, cur.legalInOvertimeMin, cur.legalOverOvertimeMin, cur.nightMin, cur.scheduledOffMin, cur.legalOffMin, cur.absentMin, cur.absenceMin, cur.lateMin, cur.earlyMin] = t;
      continue;
    }
    if (want === "leave" && line.trim()) {
      want = undefined;
      const d = daysIn(line);
      if (d.length < 20 || timesIn(line).length) {
        problems.push(`${cur.page} ページ目 (${cur.name}): 休暇の行が読めませんでした (休暇数は「日」の表示で出力してください)`);
        continue;
      }
      cur.taken = leave(d, 0);
      cur.granted = leave(d, 4);
      cur.remaining = leave(d, 8);
      cur.outputRemaining = { paid: d[12], comp: d[14], daikyu: d[16], special: d[18] };
      cur.scheduled = { paid: d[13], comp: d[15], daikyu: d[17], special: d[19] };
      continue;
    }
    if (want === "special" && line.trim()) {
      want = undefined;
      const d = daysIn(line);
      [cur.specialClosed = 0, cur.specialTraining = 0, cur.specialLeave = 0] = d;
      continue;
    }
    const day = parseDay(line, cur.yearMonth);
    if (day) cur.days.push(day);
  }
  done();
  if (!records.length) problems.push("キャスタイムの勤務記録表として読めませんでした (「部署名」「氏名」「集計対象月」の見出しが見つかりません)");
  const months = [...new Set(records.map((r) => r.yearMonth))];
  if (months.length > 1) problems.push(`集計対象月が 1 つではありません (${months.join("・")})。月ごとに出力した PDF を選んでください`);
  return { records, problems };
}

/** 勤務状況の区分 (出勤表の表示) */
export type CastimeDayKind = "work" | "off" | "paid" | "paid_half" | "comp" | "holiday_work" | "absent";

export function castimeDayKind(status: string): CastimeDayKind {
  const s = status.replace(/\s/g, "");
  if (/^欠勤/.test(s)) return "absent";
  if (/^(所休出勤|法休出勤|予定\(休出\))/.test(s)) return "holiday_work";
  if (/^有休/.test(s)) return "paid";
  if (/^勤務.*有休/.test(s)) return "paid_half";
  if (/振休消化|^振休/.test(s)) return "comp";
  if (/^勤務/.test(s)) return "work";
  return "off";
}
