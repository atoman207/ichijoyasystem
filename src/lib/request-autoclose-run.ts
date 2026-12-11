import "server-only";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { Database } from "@/lib/db/types";
import { handledRequests, type HandledRequest } from "@/lib/request-autoclose";

/**
 * 案件の対応が済んだ依頼を完了にする (お客様のご要望 2026-12-11「■3」。判定は src/lib/request-autoclose.ts)。
 * 依頼のスレッドに理由を書き (依頼した人へのメンションはしない)、変更履歴に残す。チャットの要対応・問い合わせの「依頼待ち」から消える。
 * きっかけ: 画面の通知の確認 (/api/notifications/summary。1 分に 1 回まで)
 */
export function closeHandledRequest(db: Database, h: HandledRequest): void {
  const t = db.threads.find((x) => x.id === h.thread.id);
  if (!t) return;
  const now = nowIso();
  const before = t.taskStatus;
  t.taskStatus = "confirmed";
  t.status = "done";
  t.reportedAt ??= now;
  t.acknowledgedAt ??= now;
  t.confirmedAt = now;
  t.confirmedBy = SYSTEM_USER;
  t.updatedAt = now;
  db.messages.push({ id: newId("msg"), threadId: t.id, userId: SYSTEM_USER, body: `この案件は対応が進んでいるため、依頼を自動で完了にしました (${h.reason})。`, at: now, mentions: [], event: "confirm" });
  addAudit(db, { userId: SYSTEM_USER, action: "status", entity: "thread", entityId: t.id, entityLabel: t.title, summary: `業務依頼を自動で完了 (${h.reason})`, storeId: t.storeId, changes: [{ field: "taskStatus", before: before ?? null, after: "confirmed" }] });
}

export async function runRequestAutoClose(now: Date = new Date()): Promise<number> {
  // 書き込みの前に、対象があるかだけを確かめる (ふだんは 0 件。書き込みの待ちを作らない)
  if (!handledRequests(getDb(), now).length) return 0;
  return mutate((db) => {
    const hits = handledRequests(db, now);
    for (const h of hits) closeHandledRequest(db, h);
    return hits.length;
  });
}

const THROTTLE_MS = 60_000;
const g = globalThis as unknown as { __requestAutoClose?: { last: number; running: boolean } };
const state = (g.__requestAutoClose ??= { last: 0, running: false });

export function triggerRequestAutoClose(): void {
  const t = Date.now();
  if (state.running || t - state.last < THROTTLE_MS) return;
  state.last = t;
  state.running = true;
  runRequestAutoClose()
    .then((n) => {
      if (n) console.info(`[request-autoclose] closed ${n} handled request(s)`);
    })
    .catch((err) => console.warn("[request-autoclose] failed:", (err as Error).message))
    .finally(() => {
      state.running = false;
    });
}
