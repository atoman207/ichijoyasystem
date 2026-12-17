"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import { canManageSettings } from "@/lib/auth/permissions";
import { SCHEDULE_DEFAULT_ID, scheduleDefaultChanges, scheduleDefaultSettings, selfAssignUsers, validScheduleStore, writeScheduleDefault, type ScheduleDefaultSettings } from "@/lib/schedule-default";
import { fail, requireActionUser, str, withMsg } from "./guards";

/**
 * 予定表の初期表示の店舗の設定 (お客様のご要望 2026-12-01「■2」。src/lib/schedule-default.ts)。管理者。
 * hq = 本部・管理者の初期表示 (空 = 既定の最初の店舗)、u.<社員 ID> = 社員ごとの初期表示 (空 = 決まりどおり)
 */
export async function updateScheduleDefault(formData: FormData) {
  const back = "/schedule/capacity?tab=default";
  const user = await requireActionUser();
  if (!canManageSettings(user)) fail(back, "予定表の初期表示の店舗は管理者が変更できます。");
  const db0 = getDb();
  const hq = str(formData, "hq");
  if (hq && !validScheduleStore(db0, hq)) fail(back, "本部・管理者の初期表示の店舗が見つかりません。");
  const before = scheduleDefaultSettings(db0);
  const users: Record<string, string> = {};
  // 画面にない社員 (無効にしたアカウントなど) の指定は残す
  for (const [id, v] of Object.entries(before.users)) if (!formData.has(`u.${id}`)) users[id] = v;
  for (const [key, raw] of formData.entries()) {
    if (!key.startsWith("u.") || typeof raw !== "string" || !raw) continue;
    const id = key.slice(2);
    if (!db0.users.some((u) => u.id === id)) continue;
    if (!validScheduleStore(db0, raw)) fail(back, "選んだ店舗が見つかりません。画面を読み込み直してください。");
    users[id] = raw;
  }
  // 自分を担当者の初期値にする社員 (お客様のご要望 2026-12-17「■5」。チェックの欄 self.<社員 ID>。画面にない社員の指定は残す)
  const selfAssign = formData.has("selfSent")
    ? [...(before.selfAssign ?? [...selfAssignUsers(db0)]).filter((id) => !formData.has(`selfShown.${id}`)), ...[...formData.keys()].filter((k) => k.startsWith("self.")).map((k) => k.slice(5)).filter((id) => db0.users.some((u) => u.id === id))]
    : before.selfAssign;
  const next: ScheduleDefaultSettings = { ...(hq ? { hq } : {}), users, ...(selfAssign ? { selfAssign: [...new Set(selfAssign)] } : {}) };
  let changed = 0;
  await mutate((db) => {
    const changes = scheduleDefaultChanges(db, scheduleDefaultSettings(db), next);
    changed = changes.length;
    if (!changes.length) return;
    writeScheduleDefault(db, next, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: SCHEDULE_DEFAULT_ID, entityLabel: "予定表の初期表示の店舗", summary: `予定表の初期表示の店舗を変更 (${changes.length} 件)`, changes });
  });
  revalidatePath("/schedule");
  revalidatePath("/schedule/capacity");
  redirect(withMsg(back, changed ? "予定表の初期表示の店舗・担当者の初期値を保存しました。次に予定表を開いたときから使います。" : "変更はありませんでした。"));
}
