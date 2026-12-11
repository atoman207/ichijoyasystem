import "server-only";
import { mutate, nowIso, syncDb } from "@/lib/db/store";
import { pushToUsers } from "@/lib/notify/push";
import { sharedTablesReady } from "./tables";
import { jstToday, markReminders, reminderHref, reminderText, unsentReminders, type DueReminder } from "./reminders";

/**
 * 共有の表の期限のお知らせのプッシュ通知 (1 つの行・1 人に 1 日 1 回)。
 * きっかけは画面の 1 分ごとの読み込み (/api/notifications/summary。10 分に 1 回まで) と定期の /api/cron/shared-table-reminders。
 * 日本時間の 7 時から 21 時のあいだだけ送る (夜中に鳴らさない)
 */

const THROTTLE_MS = 10 * 60_000;
const g = globalThis as unknown as { __sharedTableReminders?: { last: number; running: boolean } };
const state = (g.__sharedTableReminders ??= { last: 0, running: false });

const jstHour = (now: Date) => new Date(now.getTime() + 9 * 3600000).getUTCHours();

export async function runSharedTableReminders(now = new Date()): Promise<{ sent: number; skipped?: string }> {
  if (!sharedTablesReady()) return { sent: 0, skipped: "tables" };
  const h = jstHour(now);
  if (h < 7 || h >= 21) return { sent: 0, skipped: "night" };
  const today = jstToday(now);
  const db = await syncDb();
  if (!unsentReminders(db, today).length) return { sent: 0 };
  // 送る印を先に残す (同時に動いた別の処理と二重に送らない)
  const items: DueReminder[] = await mutate((d) => {
    const list = unsentReminders(d, today);
    if (list.length) markReminders(d, list, today, nowIso());
    return list;
  });
  for (const d of items) {
    const { title, body } = reminderText(d);
    await pushToUsers([d.userId], { title, body, url: reminderHref(d), tag: `stb-${d.rowId}`, priority: d.when === "today" }).catch((err) => console.warn("[shared-table-reminders] push failed:", (err as Error).message));
  }
  return { sent: items.length };
}

/** 画面の 1 分ごとの読み込みから呼ぶ (10 分に 1 回まで・同時に 1 つ。失敗しても画面には影響させない) */
export function triggerSharedTableReminders(): void {
  const t = Date.now();
  if (state.running || t - state.last < THROTTLE_MS) return;
  state.last = t;
  state.running = true;
  runSharedTableReminders()
    .catch((err) => console.warn("[shared-table-reminders] failed:", (err as Error).message))
    .finally(() => {
      state.running = false;
    });
}
