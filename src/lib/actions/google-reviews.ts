"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import { canAccessStore, canManageIntegrations, canManageKpi } from "@/lib/auth/permissions";
import type { AuditChange, StoreId } from "@/lib/db/types";
import { GOOGLE_REVIEWS_ID, isDeptLocation, applyCountFrom, applyReplyStaff, googleReviewSettings, isGoogleCreated, refileLocationReviews, reviewPointsOf, reviewStaffUsers, unlinkedHandReviews, writeGoogleReviewSettings } from "@/lib/google-reviews";
import { disconnectGbp, syncGoogleReviews } from "@/lib/google/business-reviews";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * Google 口コミの取り込みの操作 (お客様のご要望 2026-12-11「■12」。src/lib/google-reviews.ts・src/lib/google/business-reviews.ts)
 * - 店舗の対応・集計を始める日・知らせる日数・接続を切る: 管理者 (保存すると取り込みを始める) / 今すぐ取り込む: 店長・本部・管理者 /
 *   担当者を選ぶ・写真あり: 店長・本部・管理者 (その店舗の口コミ)
 */

const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

const BACK = "/kpi/reviews";

export async function saveGoogleReviewSetup(formData: FormData) {
  const user = await requireActionUser();
  const back = `${safeReturn(str(formData, "returnTo"), BACK)}#google`;
  if (!canManageIntegrations(user)) fail(back, "Google の店舗の対応は管理者が決めます。");
  const days = Number(str(formData, "unrepliedDays"));
  if (!Number.isInteger(days) || days < 1 || days > 30) fail(back, "返信がないことを知らせる日数は 1〜30 日で入れてください。");
  const countFrom = str(formData, "countFrom");
  if (!isDate(countFrom)) fail(back, "口コミの集計を始める日を入れてください (この日より前に投稿された口コミは、手入力・スプレッドシートで集計済みとして数えません)。");
  let firstConfirm = false;
  let refiled = 0;
  await mutate((db) => {
    const cur = googleReviewSettings(db);
    const stores = new Set(db.stores.map((s) => s.id));
    const locations = cur.locations.map((l) => {
      const v = str(formData, `loc:${l.name}`);
      // 部署の口コミ (ショールームなど。返信に名前がなくても担当者未確定にしない)。欄のない古い画面は今のまま
      const dept = formData.has("deptSent") ? formData.get(`dept:${l.name}`) === "on" : l.dept;
      return { ...l, storeId: v && stores.has(v) ? (v as StoreId) : undefined, dept };
    });
    const at = nowIso();
    const changes: AuditChange[] = [];
    for (const l of locations) {
      const before = cur.locations.find((x) => x.name === l.name)?.storeId;
      const prev = cur.locations.find((x) => x.name === l.name);
      if (prev && isDeptLocation(prev) !== isDeptLocation(l)) changes.push({ field: `部署の口コミ ${l.title}`, before: isDeptLocation(prev) ? "部署の口コミ" : "店舗の口コミ", after: isDeptLocation(l) ? "部署の口コミ" : "店舗の口コミ" });
      if (before === l.storeId) continue;
      changes.push({ field: `店舗の対応 ${l.title}`, before: before ?? null, after: l.storeId ?? null });
      // 店舗の対応を変えた Google の店舗の口コミは、新しい店舗に付け替える (取り込まないにしたときは今の店舗のまま)
      if (l.storeId) refiled += refileLocationReviews(db, l.name, l.storeId, at);
    }
    if (cur.unrepliedDays !== days) changes.push({ field: "unrepliedDays", before: cur.unrepliedDays, after: days });
    if (cur.countFrom !== countFrom) {
      changes.push({ field: "countFrom", before: cur.countFrom ?? null, after: countFrom });
      applyCountFrom(db, countFrom, at);
    }
    firstConfirm = !cur.mappingConfirmedAt;
    if (firstConfirm) changes.push({ field: "店舗の対応の確認", before: null, after: "確認済み (取り込みを始める)" });
    if (!changes.length) return;
    writeGoogleReviewSettings(db, { locations, unrepliedDays: days, countFrom, mappingConfirmedAt: at, mappingConfirmedBy: user.id, lastError: undefined }, at);
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: GOOGLE_REVIEWS_ID, entityLabel: "Google 口コミの取り込み", summary: `Google 口コミの取り込みの設定を変更${refiled ? ` (口コミ ${refiled} 件を新しい店舗に付け替え)` : ""}`, changes });
  });
  revalidatePath(BACK);
  // 集計を始める日以降の手入力・スプレッドシートの口コミで、Google の口コミと結び付かなかったもの (同じ口コミなら二重に数える)
  const handNote = () => {
    const n = unlinkedHandReviews(getDb()).length;
    return n ? ` 集計を始める日以降に手入力・スプレッドシートで登録した口コミが ${n} 件あります。Google から取り込んだ口コミと同じなら、手入力の口コミを削除してください (二重に数えます)。` : "";
  };
  if (firstConfirm) {
    // 店舗の対応を確かめたので取り込みを始める
    const r = await syncGoogleReviews({ force: true });
    revalidatePath(BACK);
    if (!r.ok) fail(back, `保存しました。口コミの取り込みでエラー: ${r.error ?? "不明なエラー"}`);
    redirect(withMsg(back, r.skipped === "no_locations" ? "保存しました。取り込む店舗がありません (Google の店舗にシステムの店舗を選んでください)。" : `保存して取り込みを始めました (口コミ ${r.created ?? 0} 件)。${handNote()}`));
  }
  redirect(withMsg(back, `保存しました。${refiled ? `口コミ ${refiled} 件を新しい店舗に付け替えました。` : ""}${handNote()}`));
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
  if (r.skipped === "unconfirmed") fail(back, "Google の店舗とシステムの店舗の対応を管理者が確かめて「保存する」を押すまで、口コミは取り込みません。");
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
    // Google から作った口コミのポイントは星・コメント・写真から (手入力・スプレッドシートから結び付けた口コミは手入力のポイントのまま)
    if (isGoogleCreated(r)) r.points = reviewPointsOf(r);
    r.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "review", entityId: r.id, entityLabel: `Google 口コミ ${r.postedOn}`, summary: `Google 口コミの担当者: ${msg}`, storeId: r.storeId, changes: [{ field: "userId", before: before.userId || null, after: r.userId || null }, { field: "staffBy", before: before.staffBy ?? null, after: r.staffBy ?? null }] });
  });
  revalidatePath("/kpi");
  redirect(withMsg(back, msg));
}

/** 写真あり・なし (Google の API には写真の有無がないため、Google から取り込んだ口コミは人が決める。取り込みで変えない) */
export async function setReviewPhoto(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canManageKpi(user)) fail(back, "写真の有無を決めるのは店長・本部・管理者です。");
  const on = str(formData, "photo") === "1";
  let msg = "";
  await mutate((db) => {
    const r = db.reviews.find((x) => x.id === id);
    if (!r) fail(back, "口コミが見つかりません。");
    if (!canAccessStore(user, r.storeId)) fail(back, "この店舗の口コミは変えられません。");
    if (!isGoogleCreated(r)) fail(back, "手入力の口コミの写真は、登録のときの内容のままです。");
    if (Boolean(r.hasPhoto) === on) return;
    const before = { hasPhoto: Boolean(r.hasPhoto), points: r.points };
    r.hasPhoto = on;
    r.points = reviewPointsOf(r);
    r.updatedAt = nowIso();
    msg = on ? `写真ありにしました (${r.points} 点)。` : `写真なしにしました (${r.points} 点)。`;
    addAudit(db, { userId: user.id, action: "update", entity: "review", entityId: r.id, entityLabel: `Google 口コミ ${r.postedOn}`, summary: `Google 口コミの写真: ${msg}`, storeId: r.storeId, changes: [{ field: "hasPhoto", before: before.hasPhoto, after: on }, { field: "points", before: before.points, after: r.points }] });
  });
  revalidatePath("/kpi");
  redirect(withMsg(back, msg || "変更はありません。"));
}
