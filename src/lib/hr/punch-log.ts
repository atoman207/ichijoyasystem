import type { AttendanceLogEntry, Database, User } from "@/lib/db/types";
import { shiftDays } from "./leave";
import { attendanceEmployees } from "./timecard";

/**
 * 打刻の記録 (お客様のご質問 2026-12-01「誰が・いつ・どの端末で打刻したのか、取り消しがあった場合の履歴も管理者側で確認できるのか」)
 * ------------------------------------------------------------
 * attendance_days.log (打刻・押し間違いの取消し・打刻修正・休憩の変更・承認の取消し。記録は消さない) を 1 操作 1 行にする。
 * 勤怠 →「打刻の記録」と CSV (/api/attendance/punch-log) で共通。見られる社員は呼ぶ側が渡す (canViewAttendanceOf)。
 * 打刻端末の記録は、端末の画面で押された名前の社員の打刻として残る (端末ではログインしないため、実際に押した人は記録できない)
 */

export type PunchLogKind = "all" | "stamp" | "changes";

export interface PunchLogRow {
  /** 操作の日時 (ISO) */
  at: string;
  /** 勤務日 */
  date: string;
  userId: string;
  userName: string;
  storeId: string;
  kind: AttendanceLogEntry["kind"];
  /** 出勤 / 退勤 / 取消し / 修正 / 休憩の変更 */
  label: string;
  value?: string;
  before?: string;
  via: AttendanceLogEntry["via"];
  /** 打刻端末 / 本人の端末 (ログイン) / 申請の承認 / 承認者が直接 */
  viaLabel: string;
  deviceId?: string;
  device?: string;
  /** 操作した人 (打刻端末・本人の打刻は本人、申請・承認者が直接は承認した人) */
  byId: string;
  byName: string;
  /** 申請 (番号と申請した人) */
  request?: { number: string; requestedBy: string };
  note?: string;
}

export const PUNCH_LOG_LABEL: Record<AttendanceLogEntry["kind"], string> = { in: "出勤", out: "退勤", clear: "取消し", fix: "修正", breaks: "休憩の変更" };
export const PUNCH_VIA_LABEL: Record<AttendanceLogEntry["via"], string> = { device: "打刻端末", stamp: "本人の端末 (ログイン)", request: "申請の承認", admin: "承認者が直接" };

/** 1 回に見る期間の上限 (勤務日。画面と CSV) */
export const PUNCH_LOG_MAX_DAYS = 400;

/** 2026/12/21 08:02:15 (日本時間) */
export function jstStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

export interface PunchLogQuery {
  /** 勤務日の範囲 */
  from: string;
  to: string;
  /** 見られる社員 (この中だけ) */
  users: Pick<User, "id" | "name" | "storeId">[];
  /** 社員を 1 人に絞る */
  userId?: string;
  /** 端末の ID / "personal" = 本人の端末 (ログイン) / "approval" = 申請・承認者 */
  device?: string;
  kind?: PunchLogKind;
}

/** 記録を見られる社員: 今の社員と、期間に記録のある社員 (退職した社員も) のうち can が許す人 */
export function punchLogUsers(db: Pick<Database, "users" | "stores" | "attendanceDays">, from: string, to: string, can: (u: User) => boolean): User[] {
  const ids = new Set([...attendanceEmployees(db).map((u) => u.id), ...db.attendanceDays.filter((r) => r.date >= from && r.date <= to).map((r) => r.userId)]);
  return db.users.filter((u) => ids.has(u.id) && can(u));
}

/** 打刻の記録 (新しい操作が先) */
export function punchLogRows(db: Pick<Database, "attendanceDays" | "attendanceRequests" | "users">, q: PunchLogQuery): PunchLogRow[] {
  const to = q.to < q.from ? q.from : q.to > shiftDays(q.from, PUNCH_LOG_MAX_DAYS) ? shiftDays(q.from, PUNCH_LOG_MAX_DAYS) : q.to;
  const users = new Map(q.users.map((u) => [u.id, u]));
  const nameOf = (id: string) => users.get(id)?.name ?? db.users.find((u) => u.id === id)?.name ?? (id === "system" ? "システム" : "-");
  const reqs = new Map(db.attendanceRequests.map((r) => [r.id, r]));
  const out: PunchLogRow[] = [];
  for (const rec of db.attendanceDays) {
    if (rec.date < q.from || rec.date > to || !users.has(rec.userId) || (q.userId && rec.userId !== q.userId)) continue;
    const u = users.get(rec.userId)!;
    for (const l of rec.log ?? []) {
      if (q.kind === "stamp" && l.kind !== "in" && l.kind !== "out") continue;
      if (q.kind === "changes" && (l.kind === "in" || l.kind === "out")) continue;
      if (q.device === "personal" ? l.via !== "stamp" : q.device === "approval" ? l.via !== "request" && l.via !== "admin" : q.device ? l.deviceId !== q.device : false) continue;
      const r = l.requestId ? reqs.get(l.requestId) : undefined;
      out.push({
        at: l.at,
        date: rec.date,
        userId: rec.userId,
        userName: u.name,
        storeId: rec.storeId ?? u.storeId,
        kind: l.kind,
        label: PUNCH_LOG_LABEL[l.kind] ?? l.kind,
        value: l.value,
        before: l.before,
        via: l.via,
        viaLabel: PUNCH_VIA_LABEL[l.via] ?? l.via,
        deviceId: l.deviceId,
        device: l.device,
        byId: l.by,
        byName: nameOf(l.by),
        request: r ? { number: r.number, requestedBy: nameOf(r.requestedBy) } : undefined,
        note: l.note,
      });
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || b.date.localeCompare(a.date) || a.userName.localeCompare(b.userName, "ja"));
}

/** 1 行の「内容」(出勤 08:02 / 退勤 なし (前: 退勤 17:25)) */
export function punchLogText(r: Pick<PunchLogRow, "kind" | "label" | "value" | "before">): string {
  if (r.kind === "breaks") return `とらなかった休憩: ${breaksText(r.value)} (前: ${breaksText(r.before)})`;
  const v = r.kind === "in" || r.kind === "out" ? `${r.label} ${r.value ?? ""}`.trim() : (r.value ?? "");
  return [v, r.before && `(前: ${r.before})`].filter(Boolean).join(" ");
}

/** 休憩の番号 (0 から) の並び「0,2」→「1・3 番目」 */
const breaksText = (v?: string) => {
  const ns = (v ?? "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0);
  return ns.length ? `${ns.map((n) => n + 1).join("・")} 番目` : "なし";
};

/** 操作した人の説明 (打刻端末は「端末で名前を選択」) */
export function punchLogActor(r: Pick<PunchLogRow, "via" | "byId" | "byName" | "userId" | "request">): string {
  if (r.via === "device") return r.byId === r.userId ? "本人の名前で打刻 (端末)" : r.byName;
  if (r.via === "stamp") return r.byId === r.userId ? "本人" : r.byName;
  const who = r.via === "request" ? `承認: ${r.byName}` : r.byName;
  return r.request ? `${who} (申請 ${r.request.number}・申請者 ${r.request.requestedBy})` : who;
}
