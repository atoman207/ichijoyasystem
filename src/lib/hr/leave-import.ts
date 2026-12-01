import type { Database, LeaveSlot, LeaveType, User } from "@/lib/db/types";
import { attendanceSettings } from "./timecard";
import { LEAVE_SLOT, LEAVE_TYPE, fmtDays, isDateKey, leaveEmployees, matchEmployee, md, overlappingLeave, leaveDates, parseDateLoose, parseOpeningImport, type OpeningRow } from "./leave";

/**
 * 勤怠システム (キャスタイムなど) の CSV・Excel からの引き継ぎ (お客様のご要望 2026-12-01「■4 勤怠管理のデータ引き継ぎ」)
 * ------------------------------------------------------------
 * 見出しの言葉から列を見分ける (列の順番・余分な列は問わない)。2 種類:
 * - balance: 社員ごとの 入社日・基準日 (有給付与日)・有給の残日数 (当年度分・繰越分)・振休の残日数・時点
 * - leaves: 承認済みの休暇 (社員・種類・日付・終了日・終日 / 前半 / 後半・理由・状態)。承認済みの行だけ、承認済みとして登録し予定表にも載せる
 * 読み取り → 画面で行ごとに確かめる → 取り込む。純粋な関数だけ (書き込みは apply.ts。テスト・画面・操作で共通)
 */

export interface ImportTable {
  /** ファイル名 (貼り付けは「貼り付け」) */
  name: string;
  rows: string[][];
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
    for (const k of ["hired", "base", "carry", "current", "comp", "asOf", "weekly", "paid"] as const) take(k, k === "current" ? /繰/ : k === "comp" ? /有/ : k === "base" ? /日数/ : undefined);
    if (["hired", "base", "current", "carry", "comp", "paid"].some((k) => col[k as keyof typeof HEAD] !== undefined)) return { row: i, kind: "balance", col };
  }
  return undefined;
}

export interface BalancePlanRow {
  file: string;
  line: number;
  raw: string;
  user?: User;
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
  problems: string[];
}

/** 社員を氏名・ログイン ID・社員番号 (労務士の勤務表の No) で探す */
function finder(db: Pick<Database, "users" | "stores" | "settings">) {
  const users = leaveEmployees(db);
  const byNo = new Map<string, User>();
  for (const [id, p] of Object.entries(attendanceSettings(db).profiles)) {
    const u = users.find((x) => x.id === id);
    if (u && p.employeeNo) byNo.set(String(Number(p.employeeNo.replace(/\D/g, "")) || p.employeeNo), u);
  }
  return (name: string, no: string): { user?: User; error?: string } => {
    if (name) {
      const m = matchEmployee(users, name);
      if (m.user) return m;
      const n = no ? byNo.get(String(Number(no.replace(/\D/g, "")) || no)) : undefined;
      return n ? { user: n } : m;
    }
    const u = no ? byNo.get(String(Number(no.replace(/\D/g, "")) || no)) : undefined;
    return u ? { user: u } : { error: no ? `社員番号「${no}」の社員がいません (勤怠 → 設定 の No)` : "社員が空です" };
  };
}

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

export function planLeaveImport(db: Pick<Database, "users" | "stores" | "settings" | "leaveRequests" | "leaveGrants" | "holidays" | "holidayWorks">, tables: ImportTable[], today: string): LeaveImportPlan {
  const out: LeaveImportPlan = { balances: [], leaves: [], problems: [] };
  const find = finder(db);
  for (const t of tables) {
    const head = findHead(t);
    if (!head) {
      out.problems.push(`${t.name}: 見出しの行が見つかりません (「氏名」と、「入社日・基準日・当年度分・繰越分・振休」または「休暇の種類・日付」の列が要ります)。`);
      continue;
    }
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
        const row: BalancePlanRow = { file: t.name, line, raw, user: who.user, errors: who.error ? [who.error] : [], warnings: [] };
        const hired = get(r, "hired");
        if (hired) {
          row.hiredOn = parseImportDate(hired, today);
          if (!row.hiredOn) row.errors.push(`入社日「${hired}」が日付として読めません`);
          else if (row.hiredOn > today) row.errors.push(`入社日「${hired}」が先の日付です`);
        }
        const weekly = get(r, "weekly");
        if (weekly) {
          const n = Number(days(weekly));
          if (Number.isInteger(n) && n >= 1 && n <= 5) row.weeklyDays = n;
          else row.warnings.push(`週の所定労働日数「${weekly}」は使いません (1〜5)`);
        }
        const cur = get(r, "current");
        const carry = get(r, "carry");
        const paid = get(r, "paid");
        const comp = get(r, "comp");
        const base = get(r, "base");
        const asOf = get(r, "asOf");
        if (cur || carry || comp || (paid && !cur)) {
          const baseKey = base ? (parseImportDate(base, today) ?? base) : "";
          const asKey = asOf ? (parseImportDate(asOf, today) ?? asOf) : "";
          const line6 = [who.user?.id ?? name, baseKey, days(cur || (carry ? "" : paid)), days(carry), asKey, comp ? days(comp) : ""].map((c) => c.replace(/[\t\n]/g, " ")).join("\t");
          const op = parseOpeningImport(db, `社員\t本年基準日\t当年度\t繰越\t時点\t振休\n${line6}`, today)[0];
          if (op) {
            op.line = line;
            row.opening = op;
            row.errors.push(...op.errors.filter((e) => !row.errors.includes(e)));
            row.warnings.push(...op.warnings);
            if (!cur && paid && !carry) row.warnings.push("当年度分と繰越分に分かれていないため、すべて当年度分 (基準日から 2 年) としました");
          }
        } else if (base) {
          // 残日数の列がないファイル (入社日・基準日だけ)
          row.baseDate = parseImportDate(base, today);
          if (!row.baseDate) row.errors.push(`基準日「${base}」が日付として読めません`);
        }
        if (who.user && out.balances.some((x) => x.user?.id === who.user!.id)) row.errors.push("同じ社員の行が 2 回あります");
        out.balances.push(row);
        return;
      }
      out.leaves.push(planLeaveRow(db, t.name, line, raw, who, { type: get(r, "type"), date: get(r, "date"), end: get(r, "end"), slot: get(r, "slot"), reason: get(r, "reason"), status: get(r, "status") }, today, out.leaves));
    });
  }
  // 残日数の時点より前の休暇は、残日数にもう入っている (二重に引かない)
  for (const l of out.leaves) {
    if (l.status !== "new" || !l.user || !l.date) continue;
    const b = out.balances.find((x) => x.user?.id === l.user!.id)?.opening;
    const asOf = b?.asOf ?? db.leaveGrants.filter((g) => g.userId === l.user!.id && g.kind === "opening").map((g) => g.grantDate).sort().at(-1);
    if (asOf && l.date < asOf && l.leaveType !== "special") {
      l.status = "skip";
      l.note = `残日数の時点 (${md(asOf)}) より前の休暇です (残日数に入っているため登録しません)`;
    }
  }
  return out;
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
  who: { user?: User; error?: string },
  c: { type: string; date: string; end: string; slot: string; reason: string; status: string },
  today: string,
  before: LeavePlanRow[],
): LeavePlanRow {
  const row: LeavePlanRow = { file, line, raw, user: who.user, slot: "day", status: "error" };
  const bad = (note: string): LeavePlanRow => ({ ...row, status: "error", note });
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
  const o = b.opening;
  const base = b.baseDate;
  return [b.hiredOn ? `入社 ${b.hiredOn.replace(/-/g, "/")}` : "", o?.baseDate ? `基準日 ${o.baseDate.replace(/-/g, "/")}` : base ? `基準日 ${base.replace(/-/g, "/")}` : "", o ? `当年度分 ${fmtDays(o.current)} · 繰越分 ${fmtDays(o.carry)} (${o.asOf.replace(/-/g, "/")} 時点)` : "", o?.comp !== undefined ? `振休 ${fmtDays(o.comp)}` : "", b.weeklyDays ? `週 ${b.weeklyDays} 日` : ""].filter(Boolean).join(" · ");
}

export const baseDateOf = (b: BalancePlanRow): string | undefined => b.opening?.baseDate ?? b.baseDate;
