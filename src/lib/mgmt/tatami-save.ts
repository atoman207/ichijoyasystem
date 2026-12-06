import "server-only";
import { addAudit, nowIso } from "@/lib/db/store";
import type { Database, Order, User } from "@/lib/db/types";
import { fail } from "@/lib/actions/guards";
import { tatamiChoicesChanged, tatamiChoicesFromForm, tatamiChoicesText, tatamiConfirmRows, tatamiReadiness } from "./tatami-confirm";
import { syncOrderCostRequests } from "./cost-requests";

/**
 * 売上確定のときの畳の材料 (縁の品番・畳床) の保存 (mutate の中で呼ぶ。売上確定・請求書発行の画面 = src/lib/actions/sales.ts と、受注の画面の施工完了 = actions/orders.ts)。
 * require = 売上確定するとき: 欄がすべて決まっていなければ断る (src/lib/mgmt/tatami-confirm.ts)。
 * 原価表にない縁・畳床・明細の銘柄は「原価未設定」として本部・管理者に知らせる (src/lib/mgmt/cost-requests.ts)
 */
export function applyTatamiChoices(db: Database, user: Pick<User, "id">, o: Order, fd: FormData | undefined, back: string, opts: { require: boolean; date: string; note?: string }): { changed: boolean; added: number } {
  const rows = tatamiConfirmRows(db, o, opts.date);
  if (!rows.length) return { changed: false, added: 0 };
  const now = nowIso();
  let changed = false;
  if (fd) {
    const r = tatamiChoicesFromForm(fd, db, rows, opts.date, user.id, now);
    if (r.errors.length) fail(back, r.errors[0]);
    if (r.value && tatamiChoicesChanged(o.tatamiMaterials, r.value)) {
      const before = tatamiChoicesText(db, o.tatamiMaterials, rows);
      o.tatamiMaterials = r.value;
      o.updatedAt = now;
      addAudit(db, {
        userId: user.id,
        action: "update",
        entity: "order",
        entityId: o.id,
        entityLabel: o.number,
        summary: `畳の材料 (縁の品番・畳床) を登録${opts.note ? ` ${opts.note}` : ""}`,
        storeId: o.storeId,
        changes: [{ field: "tatamiMaterials", before: before || null, after: tatamiChoicesText(db, r.value, rows) || null }],
      });
      changed = true;
    }
  }
  if (opts.require) {
    const ready = tatamiReadiness(db, o, opts.date);
    if (!ready.ok) fail(back, ready.reason!);
  }
  const s = syncOrderCostRequests(db, o, user.id, now);
  return { changed, added: s.added };
}
