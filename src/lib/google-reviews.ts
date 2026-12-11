import type { Database, GoogleReview, StoreId, Thread, User } from "@/lib/db/types";
import { staffFromReply, type ReviewStaffResult, type ReviewStaffUser } from "@/lib/review-staff";

/**
 * Google 口コミの自動の取り込み・集計 (お客様のご要望 2026-12-11「■12」)
 * ------------------------------------------------------------
 * - 取り込む項目: 投稿日・投稿された店舗 (Google の店舗 → システムの店舗の対応は設定)・星の数・写真の有無・コメントの有無・返信の文・返信の有無
 * - ポイント = 星の評価 1 + 写真 1 + コメント 1 (最大 3 点 × 1,000 円。勤務表の口コミのインセンティブ = src/lib/hr/incentive-month.ts)
 * - 担当者は返信の文に書いた名前だけで決める (src/lib/review-staff.ts)。返信がない・名前がない・決まらない = 担当者未確定 (userId = "") で、
 *   支給には入れない。人が担当者を選んだ口コミ (staffBy = manual) は取り込みで変えない
 * - 以前に画面で手入力した口コミ (googleId なし) と同じ口コミ (同じ店舗・投稿日が 3 日以内・投稿者の名前かコメントの始まりが同じ) は、
 *   新しく作らずに結び付ける (入力日・担当者・ポイントは手入力のまま = 支給済みの月を動かさない)
 * - 返信のない口コミは、投稿から unrepliedDays 日 (既定 3) たったら投稿された店舗の社員に業務依頼で知らせる (1 件につき 1 回)。
 *   接続した日より前の口コミは知らせない。返信を取り込んだら依頼を完了にする
 * 設定は settings の id = google_reviews (Google のアカウント・店舗の対応・日数・取り込みの記録)。Google の鍵 (更新用のトークン) は
 * データベースに置かず、サーバーのファイル (src/lib/google/business-reviews.ts)。このファイルはデータを読み書きする関数だけで、外部に接続しない
 */

export const GOOGLE_REVIEWS_ID = "google_reviews";
export const UNREPLIED_DAYS_DEFAULT = 3;

export interface GoogleReviewLocation {
  /** accounts/<アカウント>/locations/<店舗> */
  name: string;
  title: string;
  address?: string;
  storeId?: StoreId;
}

export interface GoogleReviewSettings {
  locations: GoogleReviewLocation[];
  /** 返信がないことを知らせるまでの日数 (投稿日から) */
  unrepliedDays: number;
  /** この日より前に投稿された口コミは返信がなくても知らせない (接続した日) */
  noticeFrom?: string;
  accounts?: { name: string; title?: string }[];
  connectedBy?: string;
  connectedAt?: string;
  lastSyncAt?: string;
  lastOkAt?: string;
  lastError?: string;
  /** 前回の取り込みの件数 */
  lastResult?: { created: number; updated: number; notified: number };
}

type SettingsDb = Pick<Database, "settings">;

export function googleReviewSettings(db: SettingsDb): GoogleReviewSettings {
  const v = (db.settings.find((s) => s.id === GOOGLE_REVIEWS_ID)?.value ?? {}) as Partial<GoogleReviewSettings>;
  const days = Number(v.unrepliedDays);
  return {
    ...v,
    locations: Array.isArray(v.locations) ? v.locations.filter((l) => l && typeof l.name === "string") : [],
    unrepliedDays: Number.isFinite(days) && days >= 1 && days <= 30 ? Math.round(days) : UNREPLIED_DAYS_DEFAULT,
  };
}

export function writeGoogleReviewSettings(db: SettingsDb, patch: Partial<GoogleReviewSettings>, now: string): GoogleReviewSettings {
  const next = { ...googleReviewSettings(db), ...patch };
  const row = db.settings.find((s) => s.id === GOOGLE_REVIEWS_ID);
  if (row) {
    row.value = next;
    row.updatedAt = now;
  } else db.settings.push({ id: GOOGLE_REVIEWS_ID, value: next, updatedAt: now });
  return next;
}

/** Google の店舗の名前 → システムの店舗 (店舗の名前・略称が含まれていて 1 つに決まるとき) */
export function guessStore(db: Pick<Database, "stores">, title: string, address?: string): StoreId | undefined {
  const t = `${title} ${address ?? ""}`.normalize("NFKC").replace(/\s+/g, "");
  const hits = db.stores.filter((s) => s.kind !== "hq" && [s.name, s.shortName].filter(Boolean).some((n) => t.includes(String(n).normalize("NFKC").replace(/\s+/g, "").replace(/店$/, ""))));
  return hits.length === 1 ? hits[0].id : undefined;
}

/* ---------------- Google の口コミ → システムの口コミ ---------------- */

/** Google の API の口コミ (My Business API v4 の Review。写真は reviewMediaItems) */
export interface GoogleReviewRaw {
  name: string;
  reviewId?: string;
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  starRating?: string | number;
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string } | null;
  reviewMediaItems?: unknown[];
  mediaItems?: unknown[];
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

export function starOf(v: string | number | undefined): number | undefined {
  const n = typeof v === "number" ? v : STARS[String(v ?? "").toUpperCase()] ?? Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : undefined;
}

/** 日時 → 日本時間の日付 */
export function jstDateOf(iso: string | undefined): string | undefined {
  const d = iso ? new Date(iso) : undefined;
  if (!d || Number.isNaN(d.getTime())) return undefined;
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

/** Google が付ける翻訳の文 (「(Translated by Google)」の後ろ・「(Original)」の前) を除いた元の文 */
export function originalText(s: string | undefined): string {
  const t = String(s ?? "").trim();
  const orig = /\(Original\)\s*([\s\S]*)$/.exec(t);
  if (orig) return orig[1].trim();
  return t.replace(/\s*\(Translated by Google\)[\s\S]*$/, "").trim();
}

/** 星の評価 1 + 写真 1 + コメント 1 */
export function reviewPointsOf(r: { rating?: number; hasComment?: boolean; comment?: string; hasPhoto?: boolean }): number {
  return (r.rating ? 1 : 0) + (r.hasComment || (r.comment ?? "").trim() ? 1 : 0) + (r.hasPhoto ? 1 : 0);
}

export function hasPhotoOf(raw: GoogleReviewRaw): boolean {
  return (Array.isArray(raw.reviewMediaItems) && raw.reviewMediaItems.length > 0) || (Array.isArray(raw.mediaItems) && raw.mediaItems.length > 0);
}

/** 名前で担当者を探す社員 (有効な社員。システムの利用者を除く) */
export function reviewStaffUsers(users: User[]): ReviewStaffUser[] {
  return users.filter((u) => u.active && u.id !== "system" && !u.email.toLowerCase().endsWith(".example")).map((u) => ({ id: u.id, name: u.name }));
}

export function isReviewUnassigned(r: Pick<GoogleReview, "userId">): boolean {
  return !r.userId;
}

/** 返信がない (Google から取り込んだ口コミだけ。手入力の口コミは返信の有無が分からない) */
export function isReviewUnreplied(r: Pick<GoogleReview, "googleId" | "reply">): boolean {
  return Boolean(r.googleId) && !(r.reply ?? "").trim();
}

/** 担当者を返信の文から決め直す (画面の「返信の名前に戻す」。人が選んだ印も外す) */
export function applyReplyStaff(r: GoogleReview, users: ReviewStaffUser[]): void {
  r.staffBy = undefined;
  applyStaff(r, staffFromReply(r.reply, users));
}

/** 担当者を返信の文から決め直す (人が選んだ口コミは変えない) */
function applyStaff(r: GoogleReview, staff: ReviewStaffResult): boolean {
  if (r.staffBy === "manual") return false;
  const userId = staff.status === "found" ? staff.userId! : "";
  const staffName = staff.name;
  const changed = r.userId !== userId || (r.staffName ?? undefined) !== staffName || r.staffBy !== "reply";
  r.userId = userId;
  r.staffName = staffName;
  r.staffBy = "reply";
  return changed;
}

const nameFold = (s: string | undefined) => String(s ?? "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();
const dayDiff = (a: string, b: string) => Math.abs((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400_000);

/** 以前に手入力した同じ口コミ (googleId なし) */
function manualTwin(db: Pick<Database, "reviews">, storeId: StoreId, postedOn: string, reviewer: string, comment: string): GoogleReview | undefined {
  const who = nameFold(reviewer);
  const head = nameFold(comment).slice(0, 20);
  const cands = db.reviews.filter((r) => !r.googleId && r.storeId === storeId && dayDiff(r.postedOn, postedOn) <= 3 && ((who && nameFold(r.reviewerName) === who) || (head.length >= 8 && nameFold(r.comment).slice(0, 20) === head)));
  return cands.length === 1 ? cands[0] : undefined;
}

export interface UpsertResult {
  created: GoogleReview[];
  updated: GoogleReview[];
  /** 返信を取り込んだ口コミ (知らせた依頼を完了にする) */
  replied: GoogleReview[];
}

/**
 * Google の口コミを取り込む (同じ口コミは googleId で 1 件。何度実行しても同じ)。
 * newId = 口コミの ID を作る関数 (rv_…)
 */
export function upsertGoogleReviews(db: Pick<Database, "reviews" | "users">, loc: GoogleReviewLocation & { storeId: StoreId }, raws: GoogleReviewRaw[], now: string, newId: () => string): UpsertResult {
  const users = reviewStaffUsers(db.users);
  const out: UpsertResult = { created: [], updated: [], replied: [] };
  for (const raw of raws) {
    if (!raw?.name) continue;
    const postedOn = jstDateOf(raw.createTime) ?? jstDateOf(raw.updateTime);
    if (!postedOn) continue;
    const comment = originalText(raw.comment);
    const reply = originalText(raw.reviewReply?.comment ?? "");
    const rating = starOf(raw.starRating);
    const hasPhoto = hasPhotoOf(raw);
    const reviewerName = raw.reviewer?.isAnonymous ? "匿名" : (raw.reviewer?.displayName ?? "").trim() || undefined;
    const staff = staffFromReply(reply, users);
    let r = db.reviews.find((x) => x.googleId === raw.name);
    if (!r) {
      const twin = manualTwin(db, loc.storeId, postedOn, reviewerName ?? "", comment);
      if (twin) {
        // 手入力の口コミ: 入力日・担当者・ポイントは手入力のまま (支給済みの月を動かさない)。Google の情報と返信だけを結び付ける
        twin.googleId = raw.name;
        twin.reply = reply || undefined;
        twin.repliedAt = reply ? raw.reviewReply?.updateTime : undefined;
        twin.hasComment = Boolean(comment) || twin.hasComment;
        twin.googleUpdatedAt = raw.updateTime;
        twin.staffBy = twin.staffBy ?? "manual";
        if (!twin.staffName && staff.name) twin.staffName = staff.name;
        twin.updatedAt = now;
        out.updated.push(twin);
        continue;
      }
      r = {
        id: newId(),
        postedOn,
        storeId: loc.storeId,
        userId: "",
        reviewerName,
        rating,
        comment: comment || undefined,
        hasComment: Boolean(comment),
        hasPhoto,
        points: 0,
        googleId: raw.name,
        reply: reply || undefined,
        repliedAt: reply ? raw.reviewReply?.updateTime : undefined,
        googleUpdatedAt: raw.updateTime,
        createdBy: "system",
        createdAt: now,
        updatedAt: now,
      };
      applyStaff(r, staff);
      r.points = reviewPointsOf(r);
      db.reviews.push(r);
      out.created.push(r);
      continue;
    }
    const hadReply = Boolean((r.reply ?? "").trim());
    const before = JSON.stringify([r.rating, r.comment, r.hasComment, r.hasPhoto, r.reply, r.reviewerName, r.userId, r.staffName, r.points, r.storeId]);
    // 手入力から結び付けた口コミ (staffBy = manual) は内容と返信だけを新しくし、ポイントは変えない
    const manual = r.staffBy === "manual";
    if (!manual) {
      r.rating = rating;
      r.comment = comment || undefined;
      r.hasComment = Boolean(comment);
      r.hasPhoto = hasPhoto;
      r.reviewerName = reviewerName;
      r.storeId = loc.storeId;
      applyStaff(r, staff);
      r.points = reviewPointsOf(r);
    } else if (!r.staffName && staff.name) r.staffName = staff.name;
    r.reply = reply || undefined;
    r.repliedAt = reply ? raw.reviewReply?.updateTime : undefined;
    r.googleUpdatedAt = raw.updateTime;
    if (JSON.stringify([r.rating, r.comment, r.hasComment, r.hasPhoto, r.reply, r.reviewerName, r.userId, r.staffName, r.points, r.storeId]) !== before) {
      r.updatedAt = now;
      out.updated.push(r);
      if (!hadReply && r.reply) out.replied.push(r);
    }
  }
  return out;
}

/* ---------------- 返信のない口コミの知らせ ---------------- */

const addDaysKey = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** 知らせる口コミ (返信なし・投稿から日数がたった・まだ知らせていない・接続した日より後の投稿) を店舗ごとに */
export function dueUnreplied(db: Pick<Database, "reviews" | "settings">, today: string): Map<StoreId, GoogleReview[]> {
  const s = googleReviewSettings(db);
  const out = new Map<StoreId, GoogleReview[]>();
  for (const r of db.reviews) {
    if (!isReviewUnreplied(r) || r.unrepliedNotice) continue;
    if (s.noticeFrom && r.postedOn < s.noticeFrom) continue;
    if (addDaysKey(r.postedOn, s.unrepliedDays) > today) continue;
    out.set(r.storeId, [...(out.get(r.storeId) ?? []), r]);
  }
  return out;
}

export function reviewLine(r: Pick<GoogleReview, "postedOn" | "rating" | "reviewerName" | "comment" | "hasPhoto">): string {
  const md = `${Number(r.postedOn.slice(5, 7))}/${Number(r.postedOn.slice(8, 10))}`;
  return `・${md} ${r.rating ? "★".repeat(r.rating) : ""} ${r.reviewerName ?? "お客様"} 様${r.comment ? `「${r.comment.replace(/\s+/g, " ").slice(0, 40)}${r.comment.length > 40 ? "…" : ""}」` : " (コメントなし)"}${r.hasPhoto ? " (写真あり)" : ""}`;
}

/**
 * 店舗の社員への業務依頼 (店舗あて。だれか 1 人が報告すると全員の要対応から消える)。
 * targets = 店舗の社員 (src/lib/inquiry-requests.ts の requestTargets)。口コミに知らせた印を付ける
 */
export function unrepliedThread(db: Pick<Database, "threads" | "messages" | "stores" | "reviews">, storeId: StoreId, reviews: GoogleReview[], targets: User[], days: number, now: string, newId: (p: string) => string): Thread {
  const store = db.stores.find((s) => s.id === storeId);
  const id = newId("th");
  const t: Thread = {
    id,
    title: `Google 口コミの返信: ${store?.name ?? storeId} ${reviews.length} 件`,
    kind: "request",
    storeId,
    createdBy: "system",
    participants: targets.map((u) => u.id),
    status: "open",
    createdAt: now,
    updatedAt: now,
    assigneeIds: targets.map((u) => u.id),
    assigneeStoreId: storeId,
    purpose: "other",
    taskStatus: "requested",
  };
  db.threads.push(t);
  const body = [
    `Google の口コミに返信していません (投稿から ${days} 日)。`,
    ...reviews.map(reviewLine),
    "",
    "返信の文には「一畳屋の◯◯です」のように担当者の名前を書いてください (名前で口コミのインセンティブの担当者を決めます)。",
    "返信は Google のビジネス プロフィールから。返信を取り込むと、この依頼は自動で完了になります。",
    "口コミの一覧: /kpi/reviews?unreplied=1",
  ].join("\n");
  db.messages.push({ id: newId("msg"), threadId: id, userId: "system", body, at: now, mentions: targets.map((u) => u.id) });
  for (const r of reviews) {
    const row = db.reviews.find((x) => x.id === r.id);
    if (row) row.unrepliedNotice = { at: now, threadId: id };
  }
  return t;
}

/** 返信を取り込んだ口コミの依頼: 依頼のすべての口コミに返信があれば完了にする。完了にした依頼 */
export function closeRepliedThreads(db: Pick<Database, "threads" | "messages" | "reviews">, replied: GoogleReview[], now: string, newId: (p: string) => string): Thread[] {
  const ids = new Set(replied.map((r) => r.unrepliedNotice?.threadId).filter((x): x is string => Boolean(x)));
  const done: Thread[] = [];
  for (const tid of ids) {
    const t = db.threads.find((x) => x.id === tid);
    if (!t || t.status === "done" || t.taskStatus === "confirmed") continue;
    const rows = db.reviews.filter((r) => r.unrepliedNotice?.threadId === tid);
    if (rows.some((r) => isReviewUnreplied(r))) continue;
    t.taskStatus = "confirmed";
    t.status = "done";
    t.reportedAt ??= now;
    t.acknowledgedAt ??= now;
    t.confirmedAt = now;
    t.confirmedBy = "system";
    t.updatedAt = now;
    db.messages.push({ id: newId("msg"), threadId: t.id, userId: "system", body: "口コミへの返信を確認しました (依頼を完了にしました)。", at: now, mentions: [], event: "confirm" });
    done.push(t);
  }
  return done;
}

/* ---------------- 集計の確認 (月ごと) ---------------- */

export interface ReviewMonthCheck {
  /** 担当者未確定 (支給に入らない) */
  unassigned: GoogleReview[];
  /** 返信なし (Google から取り込んだ口コミ) */
  unreplied: GoogleReview[];
}

export function reviewMonthCheck(reviews: GoogleReview[], from: string, to: string): ReviewMonthCheck {
  const inRange = reviews.filter((r) => r.postedOn >= from && r.postedOn <= to);
  return { unassigned: inRange.filter(isReviewUnassigned), unreplied: inRange.filter(isReviewUnreplied) };
}
