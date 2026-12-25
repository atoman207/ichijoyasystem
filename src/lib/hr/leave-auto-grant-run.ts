import "server-only";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { toDateKey } from "@/lib/format";
import { hrSettings } from "./leave";
import { applyAutoGrants, autoGrantSummary, planAutoGrants } from "./leave-auto-grant";
import { hrTablesReady } from "./tables";

/**
 * 有給の自動の付与を動かす (src/lib/hr/leave-auto-grant.ts)。
 * きっかけ: ① 定期処理 /api/cron/leave-grant (毎日 0:01。run-task.sh の attendance-trial のあとに続けて呼ぶ)
 * ② 画面の 1 分ごとの /api/notifications/summary (10 分に 1 回まで)。どちらからでも 1 つの付与日に 1 回だけ
 */
const THROTTLE_MS = 10 * 60_000;
const state = { last: 0, running: false };

export async function runLeaveAutoGrant(now = new Date()): Promise<{ granted: { userId: string; date: string; days: number }[] }> {
  const today = toDateKey(now);
  const db0 = getDb();
  if (!hrTablesReady() || !hrSettings(db0).autoGrant || !planAutoGrants(db0, today).due.length) return { granted: [] };
  const grants = await mutate((db) => {
    const list = applyAutoGrants(db, today, SYSTEM_USER, nowIso(), newId);
    for (const g of list) {
      const u = db.users.find((x) => x.id === g.userId);
      addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "leave_grant", entityId: g.id, entityLabel: `${u?.name ?? ""} 有給の付与 ${g.grantDate}`, summary: autoGrantSummary(g), storeId: u?.storeId });
    }
    return list;
  });
  return { granted: grants.map((g) => ({ userId: g.userId, date: g.grantDate, days: g.days })) };
}

/** 画面の 1 分ごとの読み込みから呼ぶ (応答は待たない) */
export function triggerLeaveAutoGrant(): void {
  const t = Date.now();
  if (state.running || t - state.last < THROTTLE_MS) return;
  state.last = t;
  state.running = true;
  runLeaveAutoGrant()
    .catch((err) => console.warn("[leave-auto-grant] failed:", (err as Error).message))
    .finally(() => {
      state.running = false;
    });
}
