"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import { canEditPostingStoreTarget, canEditPostingUserTarget } from "@/lib/auth/permissions";
import { weekStart } from "@/lib/calendar";
import { fmtDate } from "@/lib/format";
import {
  POSTING_KPI_ID,
  applyPostingTargetChanges,
  cleanTarget,
  postingTargetChanges,
  readPostingTargetSet,
  removePostingTargetEntry,
  writePostingTargetSet,
  type PostingTargetChange,
} from "@/lib/posting-kpi";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

/** 目標の欄の値 → 数 (空 = 目標なし)。読めない値は断る */
function targetField(raw: string, label: string, back: string): number | null {
  const t = raw.normalize("NFKC").trim();
  if (!t) return null;
  const n = cleanTarget(t);
  if (n === undefined) fail(back, `${label} の目標「${raw.trim()}」は 0 より大きい数で入力してください (例: 4 / 4.5)。`);
  return n;
}

/**
 * ポスティングの目標 (1 物件あたりの平均配布枚数) を保存する (KPI → ポスティング の「目標」)。
 * from = 適用を始める週 (その週の月曜にそろえる)。それより前の週の判定は変わらない。
 * st_<店舗> = 店舗の目標 (空 = 目標なし)、us_<社員> = 個人の目標、newUser + newUserTarget = 個人の目標を足す
 */
export async function savePostingTargets(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), "/kpi/posting")}#targets`;
  const fromRaw = str(formData, "from").normalize("NFKC").trim();
  if (!isDate(fromRaw)) fail(back, "目標を使い始める週の日付を入力してください。");
  const from = weekStart(fromRaw);
  let done = 0;
  await mutate((db) => {
    const set = readPostingTargetSet(db);
    const changes: PostingTargetChange[] = [];
    for (const id of new Set(formData.getAll("stores").map(String))) {
      const s = db.stores.find((x) => x.id === id);
      if (!s || !formData.has(`st_${id}`)) continue;
      if (!canEditPostingStoreTarget(user, s.id)) fail(back, `${s.shortName ?? s.name} の目標を変える権限がありません。`);
      changes.push({ kind: "store", id: s.id, value: targetField(str(formData, `st_${id}`), s.shortName ?? s.name, back) });
    }
    const userIds = new Set(formData.getAll("users").map(String));
    const newUser = str(formData, "newUser");
    if (userIds.size || newUser) {
      if (!canEditPostingUserTarget(user)) fail(back, "個人の目標を変える権限がありません (管理者・本部スタッフ)。");
      for (const id of userIds) {
        const u = db.users.find((x) => x.id === id);
        if (!u || !formData.has(`us_${id}`)) continue;
        changes.push({ kind: "user", id: u.id, value: targetField(str(formData, `us_${id}`), u.name, back) });
      }
      if (newUser) {
        const u = db.users.find((x) => x.id === newUser && x.active);
        if (!u) fail(back, "個人の目標を設定する社員を選んでください。");
        const v = targetField(str(formData, "newUserTarget"), u.name, back);
        if (v === null) fail(back, `${u.name} さんの目標の枚数を入力してください。`);
        changes.push({ kind: "user", id: u.id, value: v });
      }
    }
    const now = nowIso();
    const applied = applyPostingTargetChanges(set, changes, from, user.id, now);
    done = applied.length;
    if (!applied.length) return;
    writePostingTargetSet(db, set, user.id, now);
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: POSTING_KPI_ID,
      entityLabel: "ポスティングの目標",
      summary: `ポスティングの目標を変更 (${fmtDate(from)} の週から・${applied.length} 件)`,
      changes: postingTargetChanges(db, applied, from),
    });
  });
  revalidatePath("/kpi/posting");
  redirect(withMsg(back, done ? `目標を保存しました (${fmtDate(from)} の週から)。` : "目標は変わっていません。"));
}

/** 目標の変更を取り消す (その週から始めた変更を消す。前の目標に戻る) */
export async function removePostingTarget(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), "/kpi/posting")}#targets`;
  const kind = str(formData, "kind") === "user" ? "user" : "store";
  const id = str(formData, "id");
  const from = str(formData, "from");
  if (!isDate(from)) fail(back, "取り消す目標が見つかりません。");
  await mutate((db) => {
    if (kind === "store") {
      const s = db.stores.find((x) => x.id === id);
      if (!s) fail(back, "取り消す目標が見つかりません。");
      if (!canEditPostingStoreTarget(user, s.id)) fail(back, `${s.shortName ?? s.name} の目標を変える権限がありません。`);
    } else if (!canEditPostingUserTarget(user)) fail(back, "個人の目標を変える権限がありません (管理者・本部スタッフ)。");
    const set = readPostingTargetSet(db);
    const hit = removePostingTargetEntry(set, kind, id, from);
    if (!hit) fail(back, "取り消す目標が見つかりません (ほかの人が先に取り消した可能性があります)。");
    writePostingTargetSet(db, set, user.id, nowIso());
    const label = kind === "store" ? `店舗の目標 ${db.stores.find((x) => x.id === id)?.shortName ?? id}` : `個人の目標 ${db.users.find((x) => x.id === id)?.name ?? id}`;
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: POSTING_KPI_ID,
      entityLabel: "ポスティングの目標",
      summary: `ポスティングの目標の変更を取り消し (${label}・${fmtDate(from)} の週から)`,
      changes: [{ field: `${label} (${from.slice(5).replace("-", "/")} の週から)`, before: hit.value === null ? "なし" : `${hit.value} 枚`, after: "(取消し)" }],
    });
  });
  revalidatePath("/kpi/posting");
  redirect(withMsg(back, "目標の変更を取り消しました。"));
}
