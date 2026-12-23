import type { Database, LeaveSlot, LeaveType, User } from "@/lib/db/types";
import { attendanceSettings } from "./timecard";
import type { CastimeRecord } from "./castime-record";
import { LEAVE_SLOT, LEAVE_TYPE, addMonthsKey, currentBaseOn, daysBetweenKeys, fmtDays, hrSettings, isDateKey, leaveDates, leaveEmployees, leaveSlotFromSchedule, leaveTypeFromScheduleTitle, matchEmployee, md, overlappingLeave, parseDateLoose, parseDaysLoose, parseOpeningImport, serviceMonths, shiftDays, statutoryGrantDays, type OpeningRow } from "./leave";

/**
 * 勤怠システム (キャスタイムなど) の CSV・Excel からの引き継ぎ (お客様のご要望 2026-12-01「■4 勤怠管理のデータ引き継ぎ」)
 * ------------------------------------------------------------
 * 見出しの言葉から列を見分ける (列の順番・余分な列は問わない)。2 種類:
 * - balance: 社員ごとの 入社日・基準日 (有給付与日)・有給の残日数 (当年度分・繰越分)・振休の残日数・時点
 * - leaves: 承認済みの休暇 (社員・種類・日付・終了日・終日 / 前半 / 後半・理由・状態)。承認済みの行だけ、承認済みとして登録し予定表にも載せる
 * 読み取り → 画面で行ごとに確かめる (行ごとに直す・取り込まない) → 取り込む。純粋な関数だけ (書き込みは apply.ts。テスト・画面・操作で共通)
 *
 * キャスタイムの「休暇残数」の CSV (お客様から 2026-12-01 にお預かりした形):
 *   1 行目「2024-12-02~2026-12-01に付与された残数」(付与日の期間) / 見出し「ユーザー名,有休残り日数,独自休暇残り日数」
 * - 時点 = 期間の終わりの日 (その日までの承認済みの休暇は残数に入っている)
 * - 有休残り日数は当年度分と繰越分の合計。1 回の付与 (法定の日数) より多いときは内訳が要る (繰越分は 1 年早く期限が来るため)。
 *   付与日の期間を 1 年ずつにして 2 回出した CSV を一緒に選ぶと、新しい期間 = 当年度分・前の期間 = 繰越分 として合わせる
 * - 独自休暇の残りは取り込まない (特別休暇は日数を持たない)。退職した社員・アカウントのない社員の行は対象外
 *
 * キャスタイムの月次の集計の CSV (お客様から 2026-12-02 にお預かりした形。ファイル名「…_2026年12月_20261202_1425.csv」):
 *   見出し「ユーザー名,入社日,一日所定労働時間,有休消化日数,出勤日数,…,有休残時間(集計時点)(日数単位管理),有休付与時間(集計月)…,振休残時間(集計時点)(日数単位管理)」
 * - 使うのは 入社日・有休残 (集計時点。日数)・振休残 (集計時点。日数) だけ。消化・付与・出勤日数・残業などの月の集計の列は読まない
 *   (「有休消化日数」を有給の残り、「振休消化時間」を振休の残り、「…(集計時点)」を時点の列と読み違えない)
 * - 時点の列はないので、ファイル名の出力日 (20261202) を時点にする (fileAsOf)
 * - 有休残は当年度分と繰越分の合計のまま = 1 回の付与より多い社員は内訳が要る (休暇残数の CSV と同じ)
 */

export interface ImportTable {
  /** ファイル名 (貼り付けは「貼り付け」) */
  name: string;
  rows: string[][];
  /**
   * fifo = 有給の残りが合計だけで、古い付与から使う決まりの勤怠システム (キャスタイムの勤務記録表)。
   * 1 回の付与より多い残りは 当年度分 = 今回の付与の日数・繰越分 = 残り に分ける (古い付与から使うため、繰越分が残っている間は今回の付与は減っていない)
   */
  split?: "fifo";
}

/**
 * キャスタイムの勤務記録表 (PDF) の 休暇残時間 (集計時点 = 締めの日) → 残日数の表 (有給の残りは合計だけ → 古い付与から使う決まりで分ける)。
 * 出力日時点の残りは使わない (締めの日より後の休暇は新システムで申請・登録する)
 */
export function castimeBalanceTable(records: CastimeRecord[], fileName: string): ImportTable {
  return {
    name: `${fileName} (勤務記録表 ${records[0]?.yearMonth.replace("-", "年")}月分)`,
    split: "fifo",
    rows: [["ユーザー名", "有休残り日数", "振休残り日数", "時点"], ...records.map((r) => [r.name, String(r.remaining.paid), String(r.remaining.comp), r.to])],
  };
}

export type ImportKind = "balance" | "leaves" | "unknown";

const norm = (s: string) => s.normalize("NFKC").replace(/[\s　・()（）「」\[\]【】:：/／_-]/g, "").toLowerCase();

/** 見出しの言葉 (前から順に調べる。長い言葉を先に) */
const HEAD: Record<string, RegExp> = {
  no: /^(社員|従業員|スタッフ|職員)(番号|コード|no)$|^no$/,
  user: /^(社員|従業員|スタッフ|職員|氏|名|申請者|対象者|ユーザー)(名|氏名|前|)?(氏名|名|)$|^(氏名|名前|社員|ユーザー)$|ログインid/,
  hired: /入社|雇い?入れ?|採用日/,
  base: /基準日|付与日|付与年月日/,
  current: /(当年度?|今年度?|本年度?|今期|新規付与)分?.*(残|日数)?|有[休給].*当年/,
  carry: /繰り?越|前年度?分?|昨年/,
  comp: /振休|振替|代休/,
  paid: /^(有[休給]|年休|年次有給)(休暇)?.*(残|日数)/,
  special: /^(独自|特別)休暇.*(残|日数)/,
  asOf: /時点|集計日|出力日|現在日|締日/,
  weekly: /所定労働日数|週.*日数/,
  type: /(休暇|申請|休み)?(種類|種別|タイプ|区分名)|休暇名|休暇$/,
  date: /^(日付|対象日|取得日|休暇日|休む日|申請対象日|年月日|開始日|休暇開始日?|開始)$/,
  end: /^(終了日|休暇終了日?|終了|まで)$/,
  slot: /範囲|全日|半日|午前午後|時間帯|^区分$|単位/,
  reason: /理由|備考|コメント|メモ/,
  status: /状態|ステータス|承認|申請状況/,
};

export interface HeadMap {
  row: number;
  kind: ImportKind;
  col: Partial<Record<keyof typeof HEAD, number>>;
}

/** 見出しの行を探す (先頭 15 行。社員の列がある行) */
export function findHead(t: ImportTable): HeadMap | undefined {
  for (let i = 0; i < Math.min(15, t.rows.length); i++) {
    const cells = t.rows[i].map(norm);
    const col: HeadMap["col"] = {};
    const used = new Set<number>();
    const take = (k: keyof typeof HEAD, not?: RegExp) => {
      const j = cells.findIndex((c, n) => c && !used.has(n) && HEAD[k].test(c) && !(not && not.test(c)));
      if (j >= 0) {
        col[k] = j;
        used.add(j);
      }
    };
    take("no");
    take("user", /店舗|部署|所属/);
    if (col.user === undefined && col.no === undefined) continue;
    // 休暇の一覧 (種類と日付がある) と、残日数の一覧を分ける
    const joined = cells.join("|");
    const leaves = /種類|種別|タイプ|休暇名/.test(joined) && /日付|対象日|取得日|休暇日|開始/.test(joined);
    if (leaves) {
      take("date");
      take("end");
      take("slot");
      take("status", /者|日時|日$|コメント/);
      take("type", /範囲/);
      take("reason");
      if (col.date !== undefined && col.type !== undefined) return { row: i, kind: "leaves", col };
    }
    // 月の集計の列 (消化・付与・取得) は残日数ではない。「有休残時間(集計時点)」は時点の列ではない
    const NOT: Partial<Record<keyof typeof HEAD, RegExp>> = { current: /繰/, comp: /有|消化|付与|取得/, base: /日数/, paid: /消化|付与|取得/, asOf: /残|有[休給]|振休|消化|付与/, carry: /消化|付与|取得/ };
    for (const k of ["hired", "base", "carry", "current", "comp", "asOf", "weekly", "paid", "special"] as const) take(k, NOT[k]);
    if (["hired", "base", "current", "carry", "comp", "paid"].some((k) => col[k as keyof typeof HEAD] !== undefined)) return { row: i, kind: "balance", col };
  }
  return undefined;
}

/** 付与日の期間 (キャスタイムの CSV の 1 行目) */
export interface GrantPeriod {
  from: string;
  to: string;
}

/** 取込の確認の画面で直した行 (読み込んだファイルの一時保存に持つ。空の項目は読み取った値のまま) */
export interface BalanceEdit {
  hired?: string;
  base?: string;
  current?: string;
  carry?: string;
  comp?: string;
  /** この行は取り込まない */
  skip?: boolean;
  reason: string;
  /** 直す前の読み取り (表示用) */
  before?: string;
  by: string;
  at: string;
}

/** 行の印 (ファイル名と行の番号) */
export const balanceRowKey = (file: string, line: number) => `${file}#${line}`;

export interface BalancePlanRow {
  /** balanceRowKey */
  key: string;
  file: string;
  line: number;
  raw: string;
  user?: User;
  /** 対象外 (退職した社員・アカウントのない社員・「取り込まない」にした行)。登録しない */
  skipped?: string;
  /** 確認の画面で直した内容 */
  edit?: BalanceEdit;
  /** 付与日の期間 (キャスタイムの CSV) */
  period?: GrantPeriod;
  hiredOn?: string;
  /** 基準日 (残日数の列がないファイルのとき) */
  baseDate?: string;
  weeklyDays?: number;
  /** 残日数の取込 (残日数の列があるとき。src/lib/hr/leave.ts の parseOpeningImport と同じ決まり) */
  opening?: OpeningRow;
  errors: string[];
  warnings: string[];
}

export interface LeavePlanRow {
  file: string;
  line: number;
  raw: string;
  user?: User;
  leaveType?: LeaveType;
  date?: string;
  endDate?: string;
  slot: LeaveSlot;
  reason?: string;
  /** new = 登録する / same = 登録済み / skip = 承認済みでないなど (登録しない) / error */
  status: "new" | "same" | "skip" | "error";
  note?: string;
}

export interface LeaveImportPlan {
  balances: BalancePlanRow[];
  leaves: LeavePlanRow[];
  /** 残日数の時点より後に予定表へ入れた有給・振休 (締めのあとの休暇。残日数から差し引く) */
  scheduleLeaves: LeavePlanRow[];
  problems: string[];
}

type Who = { user?: User; error?: string; skip?: string };

/** 氏名を比べる形 (空白・全角半角・髙/高 の違いを除く) */
const nameKey = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/髙/g, "高").replace(/﨑/g, "崎").toLowerCase();

/** 社員を氏名・ログイン ID・社員番号 (労務士の勤務表の No) で探す。退職した社員 (無効のアカウント)・アカウントのない社員 (勤務表だけ) は対象外 */
function finder(db: Pick<Database, "users" | "stores" | "settings">) {
  const users = leaveEmployees(db);
  const att = attendanceSettings(db);
  const byNo = new Map<string, User>();
  for (const [id, p] of Object.entries(att.profiles)) {
    const u = users.find((x) => x.id === id);
    if (u && p.employeeNo) byNo.set(String(Number(p.employeeNo.replace(/\D/g, "")) || p.employeeNo), u);
  }
  const noKey = (no: string) => String(Number(no.replace(/\D/g, "")) || no);
  const outside = (name: string, no: string): string | undefined => {
    const k = name ? nameKey(name) : "";
    const gone = k ? db.users.find((u) => !u.active && !u.signupStatus && nameKey(u.name) === k) : undefined;
    if (gone) return `${gone.name} さんは退職 (アカウントが無効) のため対象外です`;
    const extra = att.extraStaff.find((x) => (k && (nameKey(x.name) === k || nameKey(x.key) === k)) || (no && x.employeeNo && noKey(x.employeeNo) === noKey(no)));
    if (extra) return `${extra.name} さんはアカウントのない社員 (労務士へ送る勤務表だけ${extra.until ? `・${Number(extra.until.slice(0, 4))}年${Number(extra.until.slice(5, 7))}月分まで` : ""}) のため対象外です`;
    return undefined;
  };
  return (name: string, no: string): Who => {
    if (name) {
      const m = matchEmployee(users, name);
      if (m.user) return m;
      const n = no ? byNo.get(noKey(no)) : undefined;
      if (n) return { user: n };
      const skip = outside(name, no);
      return skip ? { skip } : m;
    }
    const u = no ? byNo.get(noKey(no)) : undefined;
    if (u) return { user: u };
    const skip = no ? outside("", no) : undefined;
    if (skip) return { skip };
    return { error: no ? `社員番号「${no}」の社員がいません (勤怠 → 設定 の No)` : "社員が空です" };
  };
}

/** キャスタイムの CSV の 1 行目「2024-12-02~2026-12-01に付与された残数」から付与日の期間 (見出しより上の行) */
export function grantPeriodOf(t: ImportTable, headRow: number): GrantPeriod | undefined {
  const text = t.rows.slice(0, Math.max(0, headRow)).map((r) => r.join(" ")).join(" ").normalize("NFKC");
  if (!/付与/.test(text)) return undefined;
  const m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?\s*[~〜～]\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/.exec(text);
  if (!m) return undefined;
  const key = (y: string, mo: string, d: string) => `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const from = key(m[1], m[2], m[3]);
  const to = key(m[4], m[5], m[6]);
  return isDateKey(from) && isDateKey(to) && from <= to ? { from, to } : undefined;
}

/** ファイル名の出力日 (「…_20261202_1425.csv」「…2026-12-02….csv」) = 残日数の時点。今日より先・読めないときは undefined */
export function fileAsOf(name: string, today: string): string | undefined {
  const s = name.normalize("NFKC");
  // 数字の続き (時刻「1425」・ほかの番号) の一部は日付にしない (後読みの正規表現は使わない)
  const hits = [...s.matchAll(/(^|\D)(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?!\d)/g)].map((m) => `${m[2]}-${m[3]}-${m[4]}`).filter((k) => isDateKey(k) && k <= today);
  return hits.at(-1);
}

const slash = (d: string) => d.replace(/-/g, "/");
const BASE_MISSING = "本年基準日を入れてください";

/** 2026/12/21・12/21 (年なし = 今日に近い年)・2026年12月21日・令和8年12月21日 → YYYY-MM-DD。「(月)」などの曜日・時刻は外す */
export function parseImportDate(raw: string, today: string): string | undefined {
  const s = raw.normalize("NFKC").trim().replace(/[(（][日月火水木金土][)）]/g, "").replace(/[T\s]\d{1,2}:\d{2}(:\d{2})?.*$/, "");
  const full = parseDateLoose(s);
  if (full) return full;
  const serial = /^\d{5}(\.\d+)?$/.test(s) ? Number(s) : 0;
  if (serial > 30000 && serial < 80000) {
    const k = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
    return isDateKey(k) ? k : undefined;
  }
  const m = /^(\d{1,2})[/月-](\d{1,2})日?$/.exec(s);
  if (!m) return undefined;
  const y = Number(today.slice(0, 4));
  const list = [y - 1, y, y + 1].map((yy) => `${yy}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`).filter(isDateKey);
  return list.sort((a, b) => Math.abs(Date.parse(a) - Date.parse(today)) - Math.abs(Date.parse(b) - Date.parse(today)))[0];
}

/** 「11.5」「11日と4時間」(8 時間 = 1 日。半日単位に) → 11.5。読めないときは undefined */
function days(raw: string): string {
  const s = raw.normalize("NFKC").trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*日(?:と)?\s*(\d+(?:\.\d+)?)\s*時間$/.exec(s);
  if (m) return String(Number(m[1]) + Math.round((Number(m[2]) / 8) * 2) / 2);
  return s.replace(/日間?$/, "");
}

type BalanceField = "hired" | "base" | "current" | "carry" | "paid" | "comp" | "asOf" | "weekly" | "special";

/** 残日数の表の 1 行 (ファイルから読んだまま。1 年ずつの 2 つの表は 1 行に合わせる) */
interface BalanceInput {
  file: string;
  line: number;
  raw: string;
  name: string;
  who: Who;
  v: Partial<Record<BalanceField, string>>;
  period?: GrantPeriod;
  /** ファイル名の出力日 (時点の列も付与日の期間もない表) */
  nameAsOf?: string;
  /** 1 年ずつに分けた残数の表の、新しい期間 (当年度分) の行 */
  year?: boolean;
  /** 当年度分の表だけで、繰越分の表がない */
  needCarry?: boolean;
  /** 合計を古い付与から使う決まりで分ける (ImportTable.split) */
  fifo?: boolean;
}

export function planLeaveImport(db: Pick<Database, "users" | "stores" | "settings" | "leaveRequests" | "leaveGrants" | "holidays" | "holidayWorks"> & { schedule?: Database["schedule"] }, tables: ImportTable[], today: string, edits: Record<string, BalanceEdit> = {}): LeaveImportPlan {
  const out: LeaveImportPlan = { balances: [], leaves: [], scheduleLeaves: [], problems: [] };
  const find = finder(db);
  const heads = tables.map((t) => findHead(t));
  const periods = tables.map((t, i) => (heads[i] ? grantPeriodOf(t, heads[i]!.row) : undefined));
  // 付与日の期間が 1 年以内の、合計だけの残数の表 = 1 年ずつに分けて出した表 (新しい期間 = 当年度分・その前 = 繰越分)
  const yearly = tables
    .map((_, i) => i)
    .filter((i) => {
      const h = heads[i];
      const p = periods[i];
      return h?.kind === "balance" && p && h.col.paid !== undefined && h.col.current === undefined && h.col.carry === undefined && daysBetweenKeys(p.from, p.to) <= 366;
    })
    .sort((a, b) => periods[b]!.to.localeCompare(periods[a]!.to));
  const role = new Map<number, "current" | "carry" | "extra">();
  if (yearly.length) {
    const [cur, prev, ...rest] = yearly;
    role.set(cur, "current");
    const pc = periods[cur]!;
    if (prev === undefined) {
      out.problems.push(`${tables[cur].name}: 付与日の期間が 1 年 (${slash(pc.from)}〜${slash(pc.to)}) の残数です。繰越分 (その前の 1 年 ${slash(shiftDays(pc.from, -365))}〜${slash(shiftDays(pc.from, -1))}) の CSV もいっしょに選んでください (2 つで当年度分と繰越分に分けて取り込みます)。`);
    } else {
      role.set(prev, "carry");
      const pp = periods[prev]!;
      if (shiftDays(pp.to, 1) !== pc.from) out.problems.push(`${tables[prev].name} (${slash(pp.from)}〜${slash(pp.to)}) と ${tables[cur].name} (${slash(pc.from)}〜${slash(pc.to)}) の期間が続いていません。付与日の期間を 1 年ずつ、続けて出してください。`);
    }
    for (const i of rest) {
      role.set(i, "extra");
      out.problems.push(`${tables[i].name}: 1 年ずつの残数の表は新しい 2 つ (当年度分・繰越分) だけを使います。この表は使いません。`);
    }
  }
  const inputs: BalanceInput[] = [];
  /** 繰越分の表の値 (社員 → 行) */
  const carryRows: BalanceInput[] = [];
  tables.forEach((t, ti) => {
    const head = heads[ti];
    if (!head) {
      out.problems.push(`${t.name}: 見出しの行が見つかりません (「氏名」と、「入社日・基準日・当年度分・繰越分・振休」または「休暇の種類・日付」の列が要ります)。`);
      return;
    }
    if (role.get(ti) === "extra") return;
    const get = (r: string[], k: keyof typeof HEAD) => (head.col[k] === undefined ? "" : (r[head.col[k]!] ?? "").trim());
    t.rows.slice(head.row + 1).forEach((r, i) => {
      if (!r.some((c) => (c ?? "").trim())) return;
      const line = head.row + 2 + i;
      const name = get(r, "user");
      const no = get(r, "no");
      if (!name && !no) return;
      if (/^(合計|計|平均)$/.test(norm(name))) return;
      const who = find(name, no);
      const raw = r.filter((c) => (c ?? "").trim()).join(" | ").slice(0, 160);
      if (head.kind === "balance") {
        const v: BalanceInput["v"] = {};
        for (const k of ["hired", "base", "current", "carry", "paid", "comp", "asOf", "weekly", "special"] as const) {
          const x = get(r, k);
          if (x) v[k] = x;
        }
        const input: BalanceInput = { file: t.name, line, raw, name, who, v, period: periods[ti], nameAsOf: periods[ti] ? undefined : fileAsOf(t.name, today), fifo: t.split === "fifo" };
        if (role.get(ti) === "carry") carryRows.push(input);
        else {
          if (role.get(ti) === "current") {
            input.v.current = v.paid ?? "0";
            delete input.v.paid;
            input.year = true;
            input.needCarry = !yearly.some((x) => role.get(x) === "carry");
          }
          inputs.push(input);
        }
        return;
      }
      out.leaves.push(planLeaveRow(db, t.name, line, raw, who, { type: get(r, "type"), date: get(r, "date"), end: get(r, "end"), slot: get(r, "slot"), reason: get(r, "reason"), status: get(r, "status") }, today, out.leaves));
    });
  });
  // 1 年ずつの 2 つの表を合わせる (繰越分の表にだけいる社員 = 当年度分 0 日)
  if (carryRows.length) {
    const same = (a: BalanceInput, b: BalanceInput) => (a.who.user && b.who.user ? a.who.user.id === b.who.user.id : nameKey(a.name) === nameKey(b.name));
    for (const c of carryRows) {
      const hit = inputs.find((x) => x.year && x.v.carry === undefined && same(x, c));
      if (hit) {
        hit.v.carry = c.v.paid ?? "0";
        hit.raw = `${hit.raw} / 繰越分の表 ${c.line} 行目: ${c.raw}`.slice(0, 200);
      } else {
        // 時点は当年度分の表の期間の終わり (繰越分の表の期間のままだと時点が 1 年早くなり、繰越分がその時点で時効になっていた)
        const curIx = [...role].find(([, r]) => r === "current")?.[0];
        inputs.push({ ...c, period: curIx !== undefined ? periods[curIx] : c.period, year: true, v: { ...c.v, current: "0", carry: c.v.paid ?? "0", paid: undefined }, raw: `繰越分の表: ${c.raw}` });
      }
    }
  }
  // 当年度分の表にだけいる社員 (入社して 1 年たたない社員など) は繰越分 0 日
  for (const x of inputs) if (x.year && !x.needCarry && x.v.carry === undefined) x.v.carry = "0";
  for (const x of inputs) out.balances.push(planBalanceRow(db, x, today, edits[balanceRowKey(x.file, x.line)], out.balances));
  // 残日数の時点より前の休暇は、残日数にもう入っている (二重に引かない)。キャスタイムの CSV は期間の終わりの日の休暇まで入っている
  for (const l of out.leaves) {
    if (l.status !== "new" || !l.user || !l.date) continue;
    const b = out.balances.find((x) => x.user?.id === l.user!.id && !x.skipped);
    const asOf = b?.opening?.asOf ?? db.leaveGrants.filter((g) => g.userId === l.user!.id && g.kind === "opening").map((g) => g.grantDate).sort().at(-1);
    const through = b?.period && b.opening?.asOf === b.period.to;
    if (asOf && (l.date < asOf || (through && l.date === asOf)) && l.leaveType !== "special") {
      l.status = "skip";
      l.note = `残日数の時点 (${md(asOf)}${through ? " まで" : ""}) の休暇です (残日数に入っているため登録しません)`;
    }
  }
  out.scheduleLeaves = planScheduleLeaveHandover(db, out, today);
  return out;
}

/** 社員の残日数の時点 (今回の取込 → 済みの切り替え時点) */
function openingAsOfOf(db: Pick<Database, "leaveGrants" | "settings">, plan: LeaveImportPlan, userId: string): string | undefined {
  const row = plan.balances.find((b) => b.user?.id === userId && !b.skipped && b.opening?.asOf);
  if (row?.opening?.asOf) return row.opening.asOf;
  const grant = db.leaveGrants.filter((g) => g.userId === userId && g.kind === "opening").map((g) => g.grantDate).sort().at(-1);
  return grant ?? hrSettings(db).profiles[userId]?.openingAsOf;
}

/**
 * 残日数の時点より後の、予定表の「休暇」を引き継ぎの行にする。
 * 時点までの休暇は残日数に入っているので登録しない。種類の分からない「休み」も登録しない
 */
export function planScheduleLeaveHandover(
  db: Pick<Database, "users" | "stores" | "settings" | "leaveRequests" | "leaveGrants" | "holidays"> & { schedule?: Database["schedule"] },
  plan: LeaveImportPlan,
  today: string,
): LeavePlanRow[] {
  const events = [...(db.schedule ?? [])].filter((e) => e.kind === "leave").sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const rows: LeavePlanRow[] = [];
  const linked = new Set(db.leaveRequests.filter((r) => r.eventId && (r.status === "approved" || r.status === "pending")).map((r) => r.eventId!));
  const importAsOf = plan.balances.map((b) => b.opening?.asOf).filter((d): d is string => Boolean(d)).sort()[0];
  for (const [i, e] of events.entries()) {
    const file = "予定表";
    const line = i + 1;
    const raw = `${e.date} ${e.title}`.slice(0, 160);
    const uid = e.assigneeIds.length === 1 ? e.assigneeIds[0] : undefined;
    const user = uid ? leaveEmployees(db).find((u) => u.id === uid) : undefined;
    const row: LeavePlanRow = { file, line, raw, user, slot: leaveSlotFromSchedule(e), status: "skip", date: e.date, endDate: e.endDate && e.endDate > e.date ? e.endDate : undefined };
    const asOf = user ? openingAsOfOf(db, plan, user.id) : undefined;
    const after = asOf ?? importAsOf;
    if (!after || e.date <= after) continue;
    if (!user) {
      rows.push({ ...row, status: "skip", note: "担当の社員が 1 人に決まらないため登録しません" });
      continue;
    }
    if (linked.has(e.id)) {
      rows.push({ ...row, status: "same", note: "休暇の申請に結び付いています" });
      continue;
    }
    const leaveType = leaveTypeFromScheduleTitle(e.title);
    if (!leaveType) {
      rows.push({ ...row, status: "skip", note: "有給・振休・特別休暇の区別が題名から分からないため登録しません" });
      continue;
    }
    if (!asOf) {
      rows.push({ ...row, status: "skip", note: "この社員の残日数の時点がまだないため登録しません" });
      continue;
    }
    const planned = planLeaveRow(db, file, line, raw, { user }, { type: `${LEAVE_TYPE[leaveType].label}${row.slot === "am" ? " (前半)" : row.slot === "pm" ? " (後半)" : ""}`, date: e.date, end: row.endDate ?? "", slot: row.slot === "day" ? "終日" : row.slot === "am" ? "午前" : "午後", reason: e.title, status: "承認済み" }, today, [...plan.leaves, ...rows]);
    rows.push(planned.status === "new" ? { ...planned, note: "予定表の休暇を登録します (残日数から差し引きます)" } : planned);
  }
  return rows;
}

/** 残日数の 1 行を確かめる (直した内容を当ててから) */
function planBalanceRow(db: Pick<Database, "users" | "stores" | "settings">, x: BalanceInput, today: string, edit: BalanceEdit | undefined, before: BalancePlanRow[]): BalancePlanRow {
  const who = x.who;
  const row: BalancePlanRow = { key: balanceRowKey(x.file, x.line), file: x.file, line: x.line, raw: x.raw, user: who.user, errors: [], warnings: [], period: x.period, edit };
  if (who.skip) return { ...row, skipped: who.skip };
  if (edit?.skip) return { ...row, skipped: `取り込まない (${edit.reason})` };
  // 分からない社員の行も、読み取った値は出す (登録はしない)
  if (who.error || !who.user) row.errors.push(who.error ?? "社員が分かりません");
  const v = { ...x.v };
  /** 当年度分・繰越分を直した (内訳を人が決めた) */
  let split = false;
  if (edit) {
    for (const k of ["hired", "base", "comp"] as const) if (edit[k]) v[k] = edit[k];
    if (edit.current !== undefined || edit.carry !== undefined) {
      // 片方だけ入れたとき: 合計だけの行は合計との差、内訳のある行は読み取った値
      const total = !v.current && !v.carry && v.paid ? parseDaysLoose(days(v.paid)) : undefined;
      const c = edit.current ?? (total !== undefined ? String(total - Number(edit.carry)) : (v.current ?? "0"));
      const k = edit.carry ?? (total !== undefined ? String(total - Number(c)) : (v.carry ?? "0"));
      if (Number(c) < 0 || Number(k) < 0) row.errors.push(`直した日数が読み取った合計 (${fmtDays(total ?? 0)}) より多くなっています。当年度分と繰越分を両方入れてください`);
      v.current = String(Math.max(0, Number(c)));
      v.carry = String(Math.max(0, Number(k)));
      delete v.paid;
      split = true;
    }
  }
  const user = who.user;
  if (v.hired) {
    row.hiredOn = parseImportDate(v.hired, today);
    if (!row.hiredOn) row.errors.push(`入社日「${v.hired}」が日付として読めません`);
    else if (row.hiredOn > today) row.errors.push(`入社日「${v.hired}」が先の日付です`);
  }
  if (v.weekly) {
    const n = Number(days(v.weekly));
    if (Number.isInteger(n) && n >= 1 && n <= 5) row.weeklyDays = n;
    else row.warnings.push(`週の所定労働日数「${v.weekly}」は使いません (1〜5)`);
  }
  const special = v.special ? parseDaysLoose(days(v.special)) : 0;
  if (special) row.warnings.push(`独自休暇の残り ${fmtDays(special)} は取り込みません (特別休暇は日数を管理しません。必要なときは「有給・休暇」で特別休暇として申請・登録します)`);
  const { current: cur = "", carry = "", paid = "", comp = "", base = "", asOf = "" } = v;
  if (cur || carry || comp || (paid && !cur)) {
    const asKey = asOf ? (parseImportDate(asOf, today) ?? asOf) : (x.period?.to ?? x.nameAsOf ?? "");
    if (!asOf && !x.period && x.nameAsOf) row.warnings.push(`時点はファイル名の出力日から ${slash(x.nameAsOf)} としました`);
    // 本年基準日: 列 → 入社日 (この表・社員の設定の基準日) から時点以前の最後の記念日 → 社員の設定 (parseOpeningImport)
    const prof = (user && hrSettings(db).profiles[user.id]) || {};
    let baseKey = base ? (parseImportDate(base, today) ?? base) : "";
    if (!baseKey && row.hiredOn) {
      const anchor = prof.baseDate ?? addMonthsKey(row.hiredOn, 6);
      const b = currentBaseOn(anchor, isDateKey(asKey) ? asKey : today);
      if (b) {
        baseKey = b;
        row.warnings.push(`本年基準日は${prof.baseDate ? "社員の設定の基準日" : "入社日の 6 か月後"}から ${slash(b)} としました`);
      }
    }
    const openingOf = (c: string, k: string) => {
      const line6 = [user?.id ?? x.name, baseKey, days(c), days(k), asKey, comp ? days(comp) : ""].map((t) => t.replace(/[\t\n]/g, " ")).join("\t");
      return parseOpeningImport(db, `社員\t本年基準日\t当年度\t繰越\t時点\t振休\n${line6}`, today)[0];
    };
    let op = openingOf(cur || (carry ? "" : paid), carry);
    if (op) {
      op.line = x.line;
      op.note = edit?.reason;
      row.opening = op;
      const hired = row.hiredOn ?? prof.hiredOn ?? (user && isDateKey(user.hiredOn) ? user.hiredOn : undefined);
      row.errors.push(
        ...op.errors
          .filter((e) => user || !e.startsWith(BASE_MISSING))
          .map((e) => (e.startsWith(BASE_MISSING) ? "入社日 (雇い入れ日) か本年基準日 (直近の有給の付与日) が要ります。ファイルにないときは「直す」で入れるか、社員の「雇い入れ日・基準日」を登録してから読み込み直してください" : e))
          .filter((e) => !row.errors.includes(e)),
      );
      row.warnings.push(...op.warnings);
      // 1 回の付与の法定の日数 (入社日が分かれば勤続年数から。分からなければ最大の 20 日 (比例付与は表の最大))
      const weekly = row.weeklyDays ?? prof.weeklyDays ?? 5;
      const months = hired && op.baseDate ? serviceMonths(hired, op.baseDate) : undefined;
      const one = months !== undefined && statutoryGrantDays(months, weekly) > 0 ? statutoryGrantDays(months, weekly) : statutoryGrantDays(78, weekly);
      if (split && op.current > one) row.warnings.push(`当年度分 ${fmtDays(op.current)} は法定の付与日数 (${fmtDays(one)}) より多くなっています。会社で多く付与しているとき以外は、内訳を確かめてください`);
      if (user && !cur && paid && !carry && x.fifo && op.current > one) {
        // 古い付与から使う決まり: 繰越分が残っている = 今回の付与は使っていない → 当年度分 = 今回の付与の日数・繰越分 = 残り
        const total = op.current;
        const prev = months === undefined ? one : months >= 18 ? statutoryGrantDays(months - 12, weekly) : 0;
        const k = total - one;
        if (k > prev) {
          row.errors.push(`有給の残り ${fmtDays(total)}は、今回の付与 (${fmtDays(one)}) と前回の付与 (${fmtDays(prev)}) の合計より多くなっています。当年度分と繰越分の内訳を「直す」で入れてください`);
        } else {
          const again = openingOf(String(one), String(k));
          if (again) {
            again.line = x.line;
            again.note = edit?.reason;
            op = again;
            row.opening = again;
            row.errors.push(...again.errors.filter((e) => !row.errors.includes(e) && !e.startsWith(BASE_MISSING)));
          }
          row.warnings.push(`有給の残り ${fmtDays(total)}を、当年度分 ${fmtDays(one)}・繰越分 ${fmtDays(k)} に分けました (古い付与から使うため、今回の付与 ${fmtDays(one)}${months === undefined ? " (入社日が分からないため最大の日数)" : ""} はまだ使っていません)。違うときは「直す」で内訳を入れてください`);
        }
      } else if (user && !cur && paid && !carry) {
        // 合計だけ: 1 回の付与 (法定の日数) より多ければ、必ず繰越分が入っている (すべて当年度分にすると、期限の来た日数が 1 年長く残る)
        const total = op.current;
        if (total > one) {
          row.errors.push(`有給の残り ${fmtDays(total)}は 1 回の付与 (${fmtDays(one)}) より多く、繰越分が入っています。当年度分と繰越分の内訳を「直す」で入れるか、付与日の期間を 1 年ずつにした CSV を 2 つ選んでください (繰越分は 1 年早く期限が来るため)`);
        } else if (total > 0) {
          row.warnings.push(x.fifo ? "有給の残りは今回の付与の日数以下のため、すべて当年度分 (本年基準日から 2 年) としました (古い付与から使うため、繰越分は使い切っています)" : "当年度分と繰越分に分かれていないため、すべて当年度分 (本年基準日から 2 年) としました。繰越分があるときは「直す」で内訳を入れてください");
        }
      }
      if (x.needCarry && !(edit && (edit.current !== undefined || edit.carry !== undefined))) row.errors.push("繰越分の表がありません (付与日の期間がその前の 1 年の CSV もいっしょに選ぶか、「直す」で繰越分を入れてください)");
    }
  } else if (base) {
    // 残日数の列がないファイル (入社日・基準日だけ)
    row.baseDate = parseImportDate(base, today);
    if (!row.baseDate) row.errors.push(`基準日「${base}」が日付として読めません`);
  }
  if (user && before.some((b) => b.user?.id === user.id && !b.skipped)) row.errors.push("同じ社員の行が 2 回あります");
  return row;
}

const typeOf = (raw: string): LeaveType | undefined => {
  const s = norm(raw);
  if (!s) return undefined;
  if (/有[休給]|年休|年次/.test(s)) return "paid";
  if (/振休|振替|代休/.test(s)) return "comp";
  return "special";
};

const slotOf = (raw: string): LeaveSlot | undefined => {
  const s = norm(raw);
  if (!s || /全日|終日|1日|1\.0|^1$/.test(s)) return "day";
  if (/前半|午前|^am$/.test(s)) return "am";
  if (/後半|午後|^pm$/.test(s)) return "pm";
  return undefined;
};

function planLeaveRow(
  db: Pick<Database, "leaveRequests" | "holidays">,
  file: string,
  line: number,
  raw: string,
  who: Who,
  c: { type: string; date: string; end: string; slot: string; reason: string; status: string },
  today: string,
  before: LeavePlanRow[],
): LeavePlanRow {
  const row: LeavePlanRow = { file, line, raw, user: who.user, slot: "day", status: "error" };
  const bad = (note: string): LeavePlanRow => ({ ...row, status: "error", note });
  if (who.skip) return { ...row, status: "skip", note: who.skip };
  if (who.error || !who.user) return bad(who.error ?? "社員が分かりません");
  row.leaveType = typeOf(c.type);
  if (!row.leaveType) return bad("休暇の種類が空です");
  // 「2026/12/29〜2026/12/30」のように 1 つの欄に期間があるとき
  const [d1, d2] = c.date.split(/[〜~～]/).map((x) => x.trim());
  row.date = parseImportDate(d1 ?? "", today);
  if (!row.date) return bad(`日付「${c.date}」が読めません`);
  const endRaw = c.end || d2 || "";
  if (endRaw) {
    row.endDate = parseImportDate(endRaw, today);
    if (!row.endDate) return bad(`終了日「${endRaw}」が読めません`);
    if (row.endDate < row.date) return bad("終了日が開始日より前です");
    if (row.endDate === row.date) row.endDate = undefined;
  }
  // 区分の欄がなければ、種類の言葉 (「有休 (前半)」) から
  const slot = slotOf(c.slot) ?? (c.slot ? undefined : "day");
  const typed = /前半|午前/.test(c.type) ? "am" : /後半|午後/.test(c.type) ? "pm" : undefined;
  if (!slot && !typed) return bad(`区分「${c.slot}」が読めません (終日・午前・午後 / 全日・前半・後半)`);
  row.slot = typed ?? slot!;
  if (row.endDate && row.slot !== "day") return bad("半日の休暇は 1 日ずつにしてください");
  row.reason = c.reason.slice(0, 200) || (row.leaveType === "special" ? c.type.slice(0, 60) : undefined);
  const st = norm(c.status);
  if (st && !/承認済|承認$|^承認|確定|approved|完了|ok/.test(st)) return { ...row, status: "skip", note: `状態が「${c.status}」のため登録しません (承認済みだけ)` };
  if (/未承認|否認|却下|取消|取り消|申請中|承認待/.test(st)) return { ...row, status: "skip", note: `状態が「${c.status}」のため登録しません (承認済みだけ)` };
  const dates = leaveDates(db, row.date, row.endDate, row.slot);
  if (!dates.length) return bad("期間がすべて休業日です");
  const dup = overlappingLeave(db, who.user.id, dates, row.slot);
  if (dup) {
    const same = dup.leaveType === row.leaveType && dup.slot === row.slot && dup.date === row.date;
    return same ? { ...row, status: "same", note: `登録済み (${dup.number})` } : bad(`同じ日に別の休暇があります (${dup.number} ${LEAVE_TYPE[dup.leaveType].label})`);
  }
  const clash = before.find((x) => x.status === "new" && x.user?.id === who.user!.id && x.date && leaveDates(db, x.date, x.endDate, x.slot).some((d) => dates.includes(d)) && (x.slot === "day" || row.slot === "day" || x.slot === row.slot));
  if (clash) return bad(`${clash.line} 行目と同じ日です`);
  return { ...row, status: "new", note: undefined };
}

/** 1 行の説明 (確認の画面) */
export function leavePlanText(l: LeavePlanRow): string {
  return [l.user?.name ?? "?", l.leaveType ? LEAVE_TYPE[l.leaveType].label : "", l.date ? `${l.date.replace(/-/g, "/")}${l.endDate ? `〜${l.endDate.replace(/-/g, "/")}` : ""}` : "", LEAVE_SLOT[l.slot], l.reason ?? ""].filter(Boolean).join(" ");
}

export function balancePlanText(b: BalancePlanRow): string {
  if (b.skipped) return "";
  const o = b.opening;
  const base = b.baseDate;
  return [b.hiredOn ? `入社 ${b.hiredOn.replace(/-/g, "/")}` : "", o?.baseDate ? `基準日 ${o.baseDate.replace(/-/g, "/")}` : base ? `基準日 ${base.replace(/-/g, "/")}` : "", o ? `当年度分 ${fmtDays(o.current)} · 繰越分 ${fmtDays(o.carry)} (${o.asOf.replace(/-/g, "/")} 時点)` : "", o?.comp !== undefined ? `振休 ${fmtDays(o.comp)}` : "", b.weeklyDays ? `週 ${b.weeklyDays} 日` : ""].filter(Boolean).join(" · ");
}

export const baseDateOf = (b: BalancePlanRow): string | undefined => b.opening?.baseDate ?? b.baseDate;
