import type { Database, User } from "@/lib/db/types";
import type { SharedTable } from "@/lib/db/types-shared";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { displayValue } from "./columns";

/**
 * 共有の表の期限のお知らせ (日付の列 × 社員の列。オイル交換・点検の予定など)
 * ------------------------------------------------------------
 * 日付が今日の行 (前日にも知らせる表は明日の行も) を、社員の列の人に知らせる。済みの印 (チェックの列) の入った行は知らせない。
 * ベル (ヘッダー) は見るたびに計算し、プッシュ通知は 1 つの行につき 1 日 1 回 (送った印は settings の id = shared_table_reminders)。
 * import は型と permissions・columns だけ (テストで直接呼ぶ)
 */

export const REMINDER_STATE_ID = "shared_table_reminders";
/** 送った印を残す日数 */
const KEEP_DAYS = 7;

export interface DueReminder {
  tableId: string;
  tableName: string;
  rowId: string;
  seq: number;
  userId: string;
  /** 行の日付 (YYYY-MM-DD) */
  date: string;
  when: "today" | "before";
  /** 行の要約 (はじめの数列) */
  summary: string;
}

/** 日本時間の今日 (YYYY-MM-DD) */
export const jstToday = (now = new Date()) => new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10);

const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

type Db = Pick<Database, "sharedTables" | "sharedRows" | "users" | "stores">;

/** 今日知らせる行 (表・行・社員ごと) */
export function dueReminders(db: Db, today: string): DueReminder[] {
  const tomorrow = nextDay(today);
  const users = new Map<string, User>(db.users.map((u) => [u.id, u]));
  const labels = { user: (id: string) => users.get(id)?.name, store: (id: string) => db.stores.find((s) => s.id === id)?.name, record: () => undefined };
  const tables = (db.sharedTables ?? []).filter((t) => !t.deletedAt && t.reminder?.enabled);
  if (!tables.length) return [];
  const byTable = new Map<string, SharedTable>(tables.map((t) => [t.id, t]));
  const out: DueReminder[] = [];
  for (const r of db.sharedRows ?? []) {
    const t = byTable.get(r.tableId);
    if (!t || r.deletedAt) continue;
    const rem = t.reminder!;
    const date = r.cells[rem.dateCol];
    if (typeof date !== "string") continue;
    const when = date === today ? "today" : rem.dayBefore && date === tomorrow ? "before" : null;
    if (!when) continue;
    if (rem.doneCol && r.cells[rem.doneCol] === true) continue;
    const person = r.cells[rem.personCol];
    const u = typeof person === "string" ? users.get(person) : undefined;
    if (!u || !u.active || !canViewSharedTable(u, t)) continue;
    const summary = t.columns
      .filter((c) => c.id !== rem.dateCol && c.id !== rem.personCol && c.type !== "file" && c.type !== "record")
      .slice(0, 3)
      .map((c) => displayValue(c, r.cells[c.id] ?? null, labels))
      .filter(Boolean)
      .join(" / ")
      .slice(0, 80);
    out.push({ tableId: t.id, tableName: t.name, rowId: r.id, seq: r.seq, userId: u.id, date, when, summary });
  }
  return out;
}

/** プッシュ通知の印 (1 つの行・1 人に 1 日 1 回) */
export const reminderKey = (d: Pick<DueReminder, "rowId" | "userId">, today: string) => `${d.rowId}|${d.userId}|${today}`;

export function readSent(db: Pick<Database, "settings">): Record<string, string> {
  const v = (db.settings ?? []).find((s) => s.id === REMINDER_STATE_ID)?.value;
  const out: Record<string, string> = {};
  if (v && typeof v === "object") for (const [k, at] of Object.entries(v as Record<string, unknown>)) if (typeof at === "string") out[k] = at;
  return out;
}

/** まだ送っていないお知らせ */
export function unsentReminders(db: Db & Pick<Database, "settings">, today: string): DueReminder[] {
  const sent = readSent(db);
  return dueReminders(db, today).filter((d) => !sent[reminderKey(d, today)]);
}

/** 送った印を残す (古い印は消す) */
export function markReminders(db: Pick<Database, "settings">, items: DueReminder[], today: string, now: string) {
  const floor = new Date(Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  const next: Record<string, string> = {};
  for (const [k, at] of Object.entries(readSent(db))) if ((k.split("|")[2] ?? "") >= floor) next[k] = at;
  for (const d of items) next[reminderKey(d, today)] = now;
  const row = db.settings.find((s) => s.id === REMINDER_STATE_ID);
  if (row) Object.assign(row, { value: next, updatedBy: "system", updatedAt: now });
  else db.settings.push({ id: REMINDER_STATE_ID, value: next, updatedBy: "system", updatedAt: now });
}

/** お知らせの文 */
export function reminderText(d: DueReminder): { title: string; body: string } {
  const md = `${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8, 10))}`;
  return {
    title: d.when === "today" ? `今日 (${md}) が期限です: ${d.tableName}` : `明日 (${md}) が期限です: ${d.tableName}`,
    body: `${d.seq} 行目${d.summary ? ` ${d.summary}` : ""}`,
  };
}

export const reminderHref = (d: Pick<DueReminder, "tableId" | "rowId">) => `/tables/${d.tableId}/rows/${d.rowId}`;
