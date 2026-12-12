"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import { canCheckMigratedEvents } from "@/lib/auth/permissions";
import { markMigratedChecks, MIGRATED_CHECK_SETTING } from "@/lib/schedule-sheet/migrated-check";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * スプレッドシートから移行した予定のお客様を確かめた印 (画面 /schedule/migrated。src/lib/schedule-sheet/migrated-check.ts)。
 * ids = 同じお客様の予定 (カンマ区切り)、undo = 1 で印を外す。印は確認の記録だけで、予定・お客様は変えない
 */
export async function checkMigratedEvents(formData: FormData) {
  const back = safeReturn(str(formData, "back"), "/schedule/migrated");
  const target = back.startsWith("/schedule/migrated") ? back : "/schedule/migrated";
  const user = await requireActionUser();
  if (!canCheckMigratedEvents(user)) fail(target, "この操作はできません。");
  const ids = str(formData, "ids").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
  if (!ids.length) fail(target, "確かめる予定を選んでください。画面を読み込み直してください。");
  const undo = str(formData, "undo") === "1";
  const label = str(formData, "label").slice(0, 80);
  const db0 = getDb();
  if (!ids.every((id) => db0.schedule.some((e) => e.id === id))) fail(target, "予定が見つかりません。ほかの方が予定を変更・削除した可能性があります。画面を読み込み直してください。");
  let n = 0;
  await mutate((db) => {
    n = markMigratedChecks(db, ids, !undo, user.id, nowIso());
    if (!n) return;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: MIGRATED_CHECK_SETTING,
      entityLabel: "移行した予定のお客様の確認",
      summary: `${label || "移行した予定"}: ${undo ? "確認を取り消しました" : "お客様が正しいことを確認しました"} (予定 ${n} 件)`,
      changes: [{ field: "migratedCheck", before: undo ? ids.join(",") : null, after: undo ? null : ids.join(",") }],
    });
  });
  revalidatePath("/schedule/migrated");
  revalidatePath("/schedule");
  redirect(withMsg(target, n ? (undo ? "確認を取り消しました。" : `${label || "お客様"}: 確認しました。`) : "変更はありませんでした。"));
}
