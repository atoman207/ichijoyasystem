import type { Database, GoogleReview, StoreId, Thread, User } from "@/lib/db/types";
import { staffFromReply, type ReviewStaffResult, type ReviewStaffUser } from "@/lib/review-staff";

/**
 * Google 口コミの自動の取り込み・集計 (お客様のご要望 2026-12-11「■12」)
 * ------------------------------------------------------------
 * - 取り込む項目: 投稿日・投稿された店舗 (Google の店舗 → システムの店舗の対応は設定)・星の数・コメントの有無・返信の文・返信の有無。
 *   写真の有無は Google の API から分からないため、一覧で人が「写真あり」にする (取り込みで変えない)
 * - ポイント = 星の評価 1 + 写真 1 + コメント 1 (最大 3 点 × 1,000 円。勤務表の口コミのインセンティブ = src/lib/hr/incentive-month.ts)
 * - 担当者は返信の文に書いた名前だけで決める (src/lib/review-staff.ts)。返信がない・名前がない・決まらない = 担当者未確定 (userId = "") で、
 *   支給には入れない。人が担当者を選んだ口コミ (staffBy = manual) は担当者だけを取り込みで変えない (星・コメントの変更はポイントに入れる)
 * - 集計を始める日 (countFrom。既定は接続した日の翌月 1 日) より前に投稿された口コミは、参考に取り込むだけで集計に入れない
 *   (それまでの口コミは手入力・スプレッドシートで集計済みのため。二重に数えない = isCountedReview)
 * - 以前に画面で手入力した口コミ (googleId なし) と同じ口コミ (同じ店舗・投稿日が 3 日以内・投稿者の名前かコメントの始まりが同じ。匿名は名前で比べない) は、
 *   新しく作らずに結び付ける (入力日・担当者・ポイントは手入力のまま = 支給済みの月を動かさない)
 * - Google で消えた口コミ (1 日 1 回すべてを読み直したときに見つからない) は removedAt の印を付けて集計から外す (記録は残す)
 * - 返信のない口コミは、投稿から unrepliedDays 日 (既定 3) たったら投稿された店舗の社員に業務依頼で知らせる (1 件につき 1 回)。
 *   接続した日より前の口コミは知らせない。返信を取り込んだら依頼を完了にする
 * 設定は settings の id = google_reviews (Google のアカウント・店舗の対応・日数・取り込みの記録)。Google の鍵 (更新用のトークン) は
 * データベースに置かず、サーバーのファイル (src/lib/google/business-reviews.ts)。このファイルはデータを読み書きする関数だけで、外部に接続しない
 */

export const GOOGLE_REVIEWS_ID = "google_reviews";
export const UNREPLIED_DAYS_DEFAULT = 3;

export interface GoogleReviewLocation {
  /** locations/<店舗> (Google の店舗の ID。アカウントが変わっても同じ) */
  name: string;
  /** 口コミを読むアカウント (accounts/<アカウント>) */
  account?: string;
  title: string;
  address?: string;
  storeId?: StoreId;
  /**
   * 部署の口コミ (お客様のご要望 2026-12-17 夜「■3」: ショールーム = 営業エリアは中央店・担当は本部)。返信に担当者の名前がなくても
   * 「担当者未確定」にしない (支給はしない・口コミの件数には入れる)。名前があればその社員の口コミとして数える。
   * 空 = 名前に「ショールーム」を含む Google の店舗 (isDeptLocation)
   */
  dept?: boolean;
}

export interface GoogleReviewSettings {
  locations: GoogleReviewLocation[];
  /** 返信がないことを知らせるまでの日数 (投稿日から) */
  unrepliedDays: number;
  /** この日より前に投稿された口コミは返信がなくても知らせない (接続した日。日本時間) */
  noticeFrom?: string;
  /** 集計を始める日 (この日より前に投稿された口コミは集計に入れない。既定は接続した日の翌月 1 日。日本時間) */
  countFrom?: string;
  /** 管理者が店舗の対応を確かめて保存した (これより前は取り込まない) */
  mappingConfirmedAt?: string;
  mappingConfirmedBy?: string;
  /** すべての口コミを読み直した日 (1 日 1 回。Google で消えた口コミ・あとからの返信を拾う) */
  lastFullSweepOn?: string;
  accounts?: { name: string; title?: string }[];
  connectedBy?: string;
  connectedAt?: string;
  lastSyncAt?: string;
  lastOkAt?: string;
  lastError?: string;
  /** 前回の取り込みの件数 */
  lastResult?: { created: number; updated: number; notified: number; removed?: number };
}

type SettingsDb = Pick<Database, "settings">;

/** Google の店舗の名前をそろえる (accounts/<a>/locations/<l> → locations/<l> + account) */
export function normalizeLocation(l: GoogleReviewLocation): GoogleReviewLocation {
  const m = /^(accounts\/[^/]+)\/(locations\/[^/]+)$/.exec(l.name);
  return m ? { ...l, name: m[2], account: l.account ?? m[1] } : l;
}

export function googleReviewSettings(db: SettingsDb): GoogleReviewSettings {
  const v = (db.settings.find((s) => s.id === GOOGLE_REVIEWS_ID)?.value ?? {}) as Partial<GoogleReviewSettings>;
  const days = Number(v.unrepliedDays);
  const seen = new Set<string>();
  return {
    ...v,
    locations: Array.isArray(v.locations)
      ? v.locations
          .filter((l) => l && typeof l.name === "string")
          .map(normalizeLocation)
          .filter((l) => (seen.has(l.name) ? false : (seen.add(l.name), true)))
      : [],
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

/** 日本時間の今日 */
export function jstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

/** 集計を始める日の既定 = 接続した日 (日本時間) の翌月 1 日 (それまでの月は手入力・スプレッドシートで集計する) */
export function defaultCountFrom(today: string): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/**
 * Google の店舗の名前 → システムの店舗 (店舗の名前・略称が Google の店舗の名前に含まれていて 1 つに決まるとき)。
 * 住所は見ない (「西」「中央」は住所によく出るため)。最後は管理者が画面で確かめて保存する
 */
export function guessStore(db: Pick<Database, "stores">, title: string): StoreId | undefined {
  const t = title.normalize("NFKC").replace(/\s+/g, "");
  const hits = db.stores.filter((s) => s.kind !== "hq" && [s.name, s.shortName].filter(Boolean).some((n) => t.includes(String(n).normalize("NFKC").replace(/\s+/g, "").replace(/店$/, ""))));
  return hits.length === 1 ? hits[0].id : undefined;
}

/* ---------------- Google の口コミ → システムの口コミ ---------------- */

/** Google の API の口コミ (My Business API v4 の Review。写真の有無は含まれない) */
export interface GoogleReviewRaw {
  name: string;
  reviewId?: string;
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  starRating?: string | number;
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string } | null;
}

/** 口コミの ID (locations/<店舗>/reviews/<口コミ>。アカウントの部分は使わない = 接続し直しても同じ) */
export function stableReviewId(loc: Pick<GoogleReviewLocation, "name">, raw: Pick<GoogleReviewRaw, "name" | "reviewId">): string {
  const rid = raw.reviewId || /\/reviews\/([^/]+)$/.exec(raw.name)?.[1] || raw.name;
  return `${normalizeLocation({ name: loc.name, title: "" }).name}/reviews/${rid}`;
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

/** Google が付ける翻訳の文 (「(Translated by Google)」の後ろ・「(Original)」の前) を除いた元の文。翻訳の文しかないときはその文 */
export function originalText(s: string | undefined): string {
  const t = String(s ?? "").trim();
  const orig = /\(Original\)\s*([\s\S]*)$/.exec(t);
  if (orig) return orig[1].trim();
  const before = t.replace(/\s*\(Translated by Google\)[\s\S]*$/, "").trim();
  if (before) return before;
  return t.replace(/^\(Translated by Google\)\s*/, "").trim();
}

/** 星の評価 1 + 写真 1 + コメント 1 */
export function reviewPointsOf(r: { rating?: number; hasComment?: boolean; comment?: string; hasPhoto?: boolean }): number {
  return (r.rating ? 1 : 0) + (r.hasComment || (r.comment ?? "").trim() ? 1 : 0) + (r.hasPhoto ? 1 : 0);
}

/** 名前で担当者を探す社員 (有効な社員。システムの利用者を除く) */
export function reviewStaffUsers(users: User[]): ReviewStaffUser[] {
  return users.filter((u) => u.active && u.id !== "system" && !u.email.toLowerCase().endsWith(".example")).map((u) => ({ id: u.id, name: u.name, kana: u.kana || undefined }));
}

/**
 * 集計 (ポイント・件数・支給・KPI) に入れる口コミ。入れないのは
 * - Google で消えた口コミ (removedAt)
 * - 集計を始める日より前に投稿された、Google から取り込んだ口コミ (uncounted = before_count。手入力・スプレッドシートで集計済み)
 * 口コミを数えるところは必ずこれを通す (src/lib/kpi.ts・incentive.ts・hr/incentive-month.ts・kpi-sheet.ts・画面)
 */
export function isCountedReview(r: Pick<GoogleReview, "removedAt" | "uncounted">): boolean {
  return !r.removedAt && !r.uncounted;
}

/** 集計に入らない理由 (画面の表示) */
export function uncountedLabel(r: Pick<GoogleReview, "removedAt" | "uncounted">): string | undefined {
  if (r.removedAt) return "Google で削除された口コミ (集計の対象外)";
  if (r.uncounted) return "集計の対象外 (集計を始める日より前)";
  return undefined;
}

/** Google から取り込んで作った口コミ (手入力・スプレッドシートの口コミに結び付けたものではない) */
export function isGoogleCreated(r: Pick<GoogleReview, "googleId" | "source">): boolean {
  return Boolean(r.googleId) && r.source === "google";
}

export function isReviewUnassigned(r: Pick<GoogleReview, "userId">): boolean {
  return !r.userId;
}

/** 部署の口コミを受ける Google の店舗か (設定 dept。空 = 名前に「ショールーム」) */
export function isDeptLocation(l: Pick<GoogleReviewLocation, "dept" | "title">): boolean {
  return l.dept ?? /ショールーム/.test(String(l.title ?? "").normalize("NFKC"));
}

/** 部署 (ショールームなど) の Google の店舗に投稿された口コミ */
export function isDeptReview(r: Pick<GoogleReview, "googleId">, s: Pick<GoogleReviewSettings, "locations">): boolean {
  if (!r.googleId) return false;
  return s.locations.some((l) => isDeptLocation(l) && r.googleId!.startsWith(`${l.name}/`));
}

/**
 * 担当者を確かめる必要のある口コミ (担当者がいない・人が「担当者なし」を選んでいない・部署の口コミでない)。
 * 部署の口コミは返信に名前がなくてよい (支給しない・件数には入れる)
 */
export function reviewNeedsStaff(r: Pick<GoogleReview, "userId" | "staffBy" | "googleId">, s: Pick<GoogleReviewSettings, "locations">): boolean {
  return isReviewUnassigned(r) && r.staffBy !== "manual" && !isDeptReview(r, s);
}

/** 返信がない (Google から取り込んだ口コミだけ。手入力の口コミは返信の有無が分からない。Google で消えた口コミは除く) */
export function isReviewUnreplied(r: Pick<GoogleReview, "googleId" | "reply" | "removedAt">): boolean {
  return Boolean(r.googleId) && !r.removedAt && !(r.reply ?? "").trim();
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

/** 以前に手入力した同じ口コミ (googleId なし)。匿名の口コミは名前で比べない */
function manualTwin(db: Pick<Database, "reviews">, storeId: StoreId, postedOn: string, reviewer: string, comment: string, anonymous: boolean): GoogleReview | undefined {
  const who = anonymous ? "" : nameFold(reviewer);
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

/** 集計を始める日より前の、Google から取り込んだ口コミの印 */
const uncountedOf = (postedOn: string, countFrom: string | undefined): GoogleReview["uncounted"] => (countFrom && postedOn < countFrom ? "before_count" : undefined);

/**
 * Google の口コミを取り込む (同じ口コミは googleId で 1 件。何度実行しても同じ)。
 * newId = 口コミの ID を作る関数 (rv_…)。opts.countFrom = 集計を始める日 (より前の口コミは集計に入れない)
 */
export function upsertGoogleReviews(db: Pick<Database, "reviews" | "users">, loc: GoogleReviewLocation & { storeId: StoreId }, raws: GoogleReviewRaw[], now: string, newId: () => string, opts: { countFrom?: string } = {}): UpsertResult {
  const users = reviewStaffUsers(db.users);
  const out: UpsertResult = { created: [], updated: [], replied: [] };
  for (const raw of raws) {
    if (!raw?.name) continue;
    const postedOn = jstDateOf(raw.createTime) ?? jstDateOf(raw.updateTime);
    if (!postedOn) continue;
    const gid = stableReviewId(loc, raw);
    const comment = originalText(raw.comment);
    const reply = originalText(raw.reviewReply?.comment ?? "");
    const rating = starOf(raw.starRating);
    const anonymous = Boolean(raw.reviewer?.isAnonymous);
    const reviewerName = anonymous ? "匿名" : (raw.reviewer?.displayName ?? "").trim() || undefined;
    const staff = staffFromReply(reply, users);
    let r = db.reviews.find((x) => x.googleId === gid);
    if (!r) {
      const twin = manualTwin(db, loc.storeId, postedOn, reviewerName ?? "", comment, anonymous);
      if (twin) {
        // 手入力の口コミ: 入力日・担当者・ポイントは手入力のまま (支給済みの月を動かさない)。Google の情報と返信だけを結び付ける
        twin.googleId = gid;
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
        hasPhoto: false,
        points: 0,
        googleId: gid,
        source: "google",
        uncounted: uncountedOf(postedOn, opts.countFrom),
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
    const fields = (x: GoogleReview) => JSON.stringify([x.rating, x.comment, x.hasComment, x.hasPhoto, x.reply, x.reviewerName, x.userId, x.staffName, x.points, x.storeId, x.uncounted ?? null, x.removedAt ?? null]);
    const before = fields(r);
    if (isGoogleCreated(r)) {
      // Google から作った口コミ: 星・コメントの変更はポイントに入れる (写真は人が決めた値のまま)。担当者は人が選んでいれば変えない (applyStaff)
      r.rating = rating;
      r.comment = comment || undefined;
      r.hasComment = Boolean(comment);
      r.reviewerName = reviewerName;
      r.storeId = loc.storeId;
      r.uncounted = uncountedOf(r.postedOn, opts.countFrom);
      applyStaff(r, staff);
      r.points = reviewPointsOf(r);
    } else if (!r.staffName && staff.name) r.staffName = staff.name; // 手入力・スプレッドシートから結び付けた口コミ: 内容とポイントは手入力のまま
    // 1 日 1 回の読み直しで見つかった = Google にある
    r.removedAt = undefined;
    r.reply = reply || undefined;
    r.repliedAt = reply ? raw.reviewReply?.updateTime : undefined;
    r.googleUpdatedAt = raw.updateTime;
    if (fields(r) !== before) {
      r.updatedAt = now;
      out.updated.push(r);
      if (!hadReply && r.reply) out.replied.push(r);
    }
  }
  return out;
}

/**
 * すべての口コミを読み直したとき (1 日 1 回): その店舗の Google から作った口コミで、Google に見つからないものに removedAt の印を付ける
 * (集計から外す。記録は残す)。印を付けた口コミ
 */
export function markRemovedReviews(db: Pick<Database, "reviews">, loc: Pick<GoogleReviewLocation, "name">, seenIds: Set<string>, now: string): GoogleReview[] {
  const prefix = `${normalizeLocation({ name: loc.name, title: "" }).name}/reviews/`;
  const out: GoogleReview[] = [];
  for (const r of db.reviews) {
    if (!isGoogleCreated(r) || !r.googleId!.startsWith(prefix) || r.removedAt || seenIds.has(r.googleId!)) continue;
    r.removedAt = now;
    r.updatedAt = now;
    out.push(r);
  }
  return out;
}

/** Google の店舗の対応を変えたとき: その店舗から取り込んだ口コミを新しい店舗に付け替える。付け替えた件数 */
export function refileLocationReviews(db: Pick<Database, "reviews">, locName: string, storeId: StoreId, now: string): number {
  const prefix = `${normalizeLocation({ name: locName, title: "" }).name}/reviews/`;
  let n = 0;
  for (const r of db.reviews) {
    if (!isGoogleCreated(r) || !r.googleId!.startsWith(prefix) || r.storeId === storeId) continue;
    r.storeId = storeId;
    r.updatedAt = now;
    n++;
  }
  return n;
}

/** 集計を始める日を変えたとき: Google から作った口コミの「集計の対象外」の印を付け直す。変えた件数 */
export function applyCountFrom(db: Pick<Database, "reviews">, countFrom: string | undefined, now: string): number {
  let n = 0;
  for (const r of db.reviews) {
    if (!isGoogleCreated(r)) continue;
    const u = uncountedOf(r.postedOn, countFrom);
    if ((r.uncounted ?? undefined) === u) continue;
    r.uncounted = u;
    r.updatedAt = now;
    n++;
  }
  return n;
}

/**
 * この店舗・投稿日の口コミを Google から取り込んで集計する (接続していて、店舗の対応を確かめて保存し、集計を始める日以降の投稿)。
 * 手入力 (createReview) とスプレッドシートの取込 (survey-workbook/plan.ts) で二重に数えないために使う
 */
export function googleCountsReview(s: GoogleReviewSettings, storeId: StoreId, postedOn: string): boolean {
  return Boolean(s.connectedAt && s.mappingConfirmedAt && s.countFrom && postedOn >= s.countFrom && s.locations.some((l) => l.storeId === storeId));
}

/**
 * 手入力・スプレッドシートで登録した口コミのうち、Google から取り込む期間 (googleCountsReview) にあって Google の口コミと結び付いていないもの。
 * 同じ口コミなら二重に数えるため、設定の保存のあとに知らせる
 */
export function unlinkedHandReviews(db: Pick<Database, "reviews" | "settings">): GoogleReview[] {
  const s = googleReviewSettings(db);
  return db.reviews.filter((r) => !r.googleId && isCountedReview(r) && googleCountsReview(s, r.storeId, r.postedOn));
}

/**
 * 手入力の口コミと同じ口コミを Google から取り込んでいないか (同じ店舗・投稿者の名前が同じ・投稿日が前後 7 日。集計に入る口コミだけ)。
 * 手入力の登録 (src/lib/actions/kpi.ts の createReview) で二重に数えないように断る
 */
export function googleDuplicateOf(db: Pick<Database, "reviews">, e: { storeId: StoreId; postedOn: string; reviewerName?: string }): GoogleReview | undefined {
  const who = nameFold(e.reviewerName);
  if (!who || who === nameFold("匿名")) return undefined;
  return db.reviews.find((r) => isGoogleCreated(r) && isCountedReview(r) && r.storeId === e.storeId && nameFold(r.reviewerName) === who && dayDiff(r.postedOn, e.postedOn) <= 7);
}

/* ---------------- 返信のない口コミの知らせ ---------------- */

const addDaysKey = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** 知らせる口コミ (返信なし・投稿から日数がたった・まだ知らせていない・接続した日より後の投稿) を店舗ごとに */
export function dueUnreplied(db: Pick<Database, "reviews" | "settings">, today: string): Map<StoreId, GoogleReview[]> {
  const s = googleReviewSettings(db);
  const out = new Map<StoreId, GoogleReview[]>();
  for (const r of db.reviews) {
    if (!isReviewUnreplied(r) || r.unrepliedNotice || r.removedAt) continue;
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

/** 返信を取り込んだ (または Google で消えた) 口コミの依頼: 依頼のすべての口コミに返信があれば (消えた口コミは除く) 完了にする。完了にした依頼 */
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
    const removed = rows.some((r) => r.removedAt);
    db.messages.push({ id: newId("msg"), threadId: t.id, userId: "system", body: removed ? "口コミへの返信を確認しました (Google で削除された口コミは返信の対象から外しました)。依頼を完了にしました。" : "口コミへの返信を確認しました (依頼を完了にしました)。", at: now, mentions: [], event: "confirm" });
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

export function reviewMonthCheck(reviews: GoogleReview[], from: string, to: string, s?: Pick<GoogleReviewSettings, "locations">): ReviewMonthCheck {
  const inRange = reviews.filter((r) => isCountedReview(r) && r.postedOn >= from && r.postedOn <= to);
  // 部署 (ショールーム) の口コミは担当者がいなくてよい
  return { unassigned: inRange.filter((r) => isReviewUnassigned(r) && !(s && isDeptReview(r, s))), unreplied: inRange.filter(isReviewUnreplied) };
}
