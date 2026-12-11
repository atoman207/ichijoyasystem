"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import { canAccessStore, canManageIntegrations, canManageKpi } from "@/lib/auth/permissions";
import type { AuditChange, StoreId } from "@/lib/db/types";
import { GOOGLE_REVIEWS_ID, applyReplyStaff, googleReviewSettings, reviewPointsOf, reviewStaffUsers, writeGoogleReviewSettings } from "@/lib/google-reviews";
import { disconnectGbp, syncGoogleReviews } from "@/lib/google/business-reviews";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * Google 口コミの取り込みの操作 (お客様のご要望 2026-12-11「■12」。src/lib/google-reviews.ts・src/lib/google/business-reviews.ts)
 * - 店舗の対応・知らせる日数・接続を切る: 管理者 / 今すぐ取り込む: 店長・本部・管理者 / 担当者を選ぶ: 店長・本部・管理者 (その店舗の口コミ)
 */

const BACK = "/kpi/reviews";

export async function saveGoogleReviewSetup(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), BACK)}#google`;
  if (!canManageIntegrations(user)) fail(back, "Google の店舗の対応は管理者が決めます。");
  const days = Number(str(formData, "unrepliedDays"));
  if (!Number.isInteger(days) || days < 1 || days > 30) fail(back, "返信がないことを知らせる日数は 1〜30 日で入れてください。");
  await mutate((db) => {
    const cur = googleReviewSettings(db);
    const stores = new Set(db.stores.map((s) => s.id));
    const locations = cur.locations.map((l) => {
      const v = str(formData, `loc:${l.name}`);
      return { ...l, storeId: v && stores.has(v) ? (v as StoreId) : undefined };
    });
    const changes: AuditChange[] = [];
    for (const l of locations) {
      const before = cur.locations.find((x) => x.name === l.name)?.storeId;
      if (before !== l.storeId) changes.push({ field: `店舗の対応 ${l.title}`, before: before ?? null, after: l.storeId ?? null });
    }
    if (cur.unrepliedDays !== days) changes.push({ field: "unrepliedDays", before: cur.unrepliedDays, after: days });
    if (!changes.length) return;
    const at = nowIso();
    writeGoogleReviewSettings(db, { locations, unrepliedDays: days }, at);
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: GOOGLE_REVIEWS_ID, entityLabel: "Google 口コミの取り込み", summary: "Google 口コミの取り込みの設定を変更", changes });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "保存しました。"));
}

export async function syncGoogleReviewsNow(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), BACK)}#google`;
  if (!canManageKpi(user)) fail(back, "取り込みは店長・本部・管理者が行えます。");
  const r = await syncGoogleReviews({ force: true });
  revalidatePath(BACK);
  if (!r.ok) fail(back, `取り込めませんでした: ${r.error ?? "不明なエラー"}`);
  if (r.skipped === "not_connected") fail(back, "Google に接続していません。");
  if (r.skipped === "no_locations") fail(back, "Google の店舗とシステムの店舗の対応を決めてください。");
  if (r.skipped === "running") fail(back, "取り込みの途中です。しばらくしてから確かめてください。");
  redirect(withMsg(back, `取り込みました (新しい口コミ ${r.created ?? 0} 件・更新 ${r.updated ?? 0} 件${r.notified ? `・返信のない口コミを店舗に知らせた ${r.notified} 件` : ""})。`));
}

export async function disconnectGoogleReviews(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), BACK)}#google`;
  if (!canManageIntegrations(user)) fail(back, "接続を切るのは管理者です。");
  disconnectGbp();
  await mutate((db) => {
    const at = nowIso();
    writeGoogleReviewSettings(db, { connectedAt: undefined, connectedBy: undefined }, at);
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: GOOGLE_REVIEWS_ID, entityLabel: "Google 口コミの取り込み", summary: "Google との接続を切りました (取り込んだ口コミは残します)" });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "Google との接続を切りました。取り込んだ口コミは残っています。"));
}

/** 担当者を選ぶ (返信の名前で決まらなかった口コミなど)。none = 担当者なし (支給しない) / auto = 返信の名前に戻す */
export async function setReviewStaff(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageKpi(user)) fail(back, "担当者を選ぶのは店長・本部・管理者です。");
  const v = str(formData, "staff");
  let msg = "";
  await mutate((db) => {
    const r = db.reviews.find((x) => x.id === id);
    if (!r) fail(back, "口コミが見つかりません。");
    if (!canAccessStore(user, r.storeId)) fail(back, "この店舗の口コミの担当者は選べません。");
    const before = { userId: r.userId, staffBy: r.staffBy };
    if (v === "auto") {
      if (!r.googleId) fail(back, "手入力の口コミは返信の名前で決められません。");
      r.staffBy = undefined;
      applyReplyStaff(r, reviewStaffUsers(db.users));
      msg = r.userId ? `返信の名前で決めました (${db.users.find((u) => u.id === r.userId)?.name ?? ""})。` : "返信の名前で決めるように戻しました (返信の名前では決まらないため、担当者未確定です)。";
    } else if (v === "none") {
      r.userId = "";
      r.staffBy = "manual";
      msg = "担当者なし (支給しない) にしました。";
    } else {
      const staff = db.users.find((u) => u.id === v && u.active);
      if (!staff) fail(back, "担当者を選んでください。");
      r.userId = staff.id;
      r.staffBy = "manual";
      msg = `担当者を ${staff.name} にしました。`;
    }
    if (r.googleId && r.staffBy !== "manual") r.points = reviewPointsOf(r);
    r.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "review", entityId: r.id, entityLabel: `Google 口コミ ${r.postedOn}`, summary: `Google 口コミの担当者: ${msg}`, storeId: r.storeId, changes: [{ field: "userId", before: before.userId || null, after: r.userId || null }, { field: "staffBy", before: before.staffBy ?? null, after: r.staffBy ?? null }] });
  });
  revalidatePath("/kpi");
  redirect(withMsg(back, msg));
}
