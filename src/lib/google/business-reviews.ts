import "server-only";
import fs from "node:fs";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { addAudit, getDb, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import { serverDataDir } from "@/lib/chat/db";
import { appBaseUrl, linkSecret } from "@/lib/notify/config";
import { taskNotices } from "@/lib/notify/events";
import { sendAndRecord, type Outgoing } from "@/lib/notify/send";
import { requestTargets } from "@/lib/inquiry-requests";
import { closeRepliedThreads, defaultCountFrom, dueUnreplied, googleReviewSettings, guessStore, jstToday, markRemovedReviews, stableReviewId, unrepliedThread, upsertGoogleReviews, writeGoogleReviewSettings, type GoogleReviewLocation, type GoogleReviewRaw } from "@/lib/google-reviews";
import type { StoreId } from "@/lib/db/types";

/**
 * Google ビジネス プロフィールの口コミの取り込み (お客様のご要望 2026-12-11「■12」。決まりは src/lib/google-reviews.ts)
 * ------------------------------------------------------------
 * - Google の API を使うには、お客様の Google Cloud のプロジェクトで「Google Business Profile API」の利用の申請が承認されていること、
 *   OAuth のクライアント (GOOGLE_OAUTH_CLIENT_ID・GOOGLE_OAUTH_CLIENT_SECRET。承認済みのリダイレクト URI = <APP_BASE_URL>/api/integrations/google-business/callback)、
 *   ビジネス プロフィールのオーナー・管理者の Google アカウントでの接続 (管理者が KPI → Google 口コミ の「Google のアカウントで接続する」) が要る
 * - 権限は business.manage。読むのは アカウント・店舗 (ビジネス プロフィール)・口コミだけで、口コミへの返信の書き込みなど Google 側を変える呼び出しはしない
 * - 更新用のトークンはデータベースに置かず、サーバーのファイル (GBP_TOKEN_FILE → /srv/ichijoya/data/google-business.json。権限 600)
 * - きっかけ: 画面の 1 分ごとの読み込み (/api/notifications/summary。30 分に 1 回まで) と定期の /api/cron/google-reviews。接続していなければ何もしない
 * - 接続のあと、管理者が Google の店舗とシステムの店舗の対応を確かめて保存するまでは取り込まない (mappingConfirmedAt)
 * - 1 日 1 回 (日本時間) はすべての口コミを読み直し、Google で消えた口コミに印を付け、あとから付いた返信も拾う
 * - 3000 番と 3001 番が同じトークンのファイルを使うため、取り込みはファイルの鍵 (<トークンのファイル>.lock。15 分で古いとみなす) で 1 つずつ
 * - 接続先の URL は環境変数で変えられる (テストは偽物のサーバー)
 */

export const GBP_SCOPE = "https://www.googleapis.com/auth/business.manage";
const env = (k: string) => (process.env[k] ?? "").trim();
const url = {
  auth: () => env("GBP_AUTH_URL") || "https://accounts.google.com/o/oauth2/v2/auth",
  token: () => env("GBP_TOKEN_URL") || "https://oauth2.googleapis.com/token",
  accounts: () => (env("GBP_ACCOUNTS_URL") || "https://mybusinessaccountmanagement.googleapis.com/v1").replace(/\/+$/, ""),
  info: () => (env("GBP_INFO_URL") || "https://mybusinessbusinessinformation.googleapis.com/v1").replace(/\/+$/, ""),
  reviews: () => (env("GBP_REVIEWS_URL") || "https://mybusiness.googleapis.com/v4").replace(/\/+$/, ""),
};

export function gbpClient(): { id: string; secret: string } | undefined {
  const id = env("GOOGLE_OAUTH_CLIENT_ID");
  const secret = env("GOOGLE_OAUTH_CLIENT_SECRET");
  return id && secret ? { id, secret } : undefined;
}

export function gbpRedirectUri(): string {
  return `${appBaseUrl()}/api/integrations/google-business/callback`;
}

/* ---------------- 更新用のトークン (サーバーのファイル) ---------------- */

interface TokenFile {
  refreshToken: string;
  scope?: string;
  savedAt: string;
  savedBy: string;
}

function tokenPath(): string {
  const e = env("GBP_TOKEN_FILE");
  if (e) return e;
  const bot = env("CHATBOT_DB_PATH");
  if (bot && !path.resolve(bot).startsWith("/srv/ichijoya/")) return path.join(path.dirname(path.resolve(bot)), "google-business.json");
  const dir = serverDataDir();
  return dir ? path.join(dir, "google-business.json") : path.join(process.cwd(), "data", "google-business.json");
}

function readToken(): TokenFile | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(tokenPath(), "utf8")) as TokenFile;
    return v?.refreshToken ? v : undefined;
  } catch {
    return undefined;
  }
}

function writeToken(t: TokenFile): void {
  const p = tokenPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(t), { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

export function gbpConnected(): boolean {
  return Boolean(readToken());
}

/* ---------------- 取り込みの鍵 (ほかのサーバーと同時に取り込まない) ---------------- */

const LOCK_STALE_MS = 15 * 60_000;

/** 鍵を取る (取れなければ undefined)。返した関数で外す */
function acquireSyncLock(): (() => void) | undefined {
  const p = `${tokenPath()}.lock`;
  const mine = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, mine, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(p, "utf8") === mine) fs.rmSync(p, { force: true });
        } catch {
          /* もうない */
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      try {
        if (Date.now() - fs.statSync(p).mtimeMs <= LOCK_STALE_MS) return undefined;
        fs.rmSync(p, { force: true });
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function disconnectGbp(): void {
  try {
    fs.rmSync(tokenPath(), { force: true });
  } catch {
    /* ない */
  }
  cache.access = undefined;
}

/* ---------------- 接続 (OAuth) ---------------- */

const STATE_MAX_MS = 15 * 60_000;
const stateSig = (userId: string, exp: number) => createHmac("sha256", linkSecret()).update(`gbp-oauth:${userId}:${exp}`).digest("base64url");

export function gbpState(userId: string, now = Date.now()): string {
  const exp = now + STATE_MAX_MS;
  return `${exp}.${stateSig(userId, exp)}`;
}

export function checkGbpState(state: string, userId: string, now = Date.now()): boolean {
  const [expRaw, sig] = String(state ?? "").split(".");
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < now || !sig) return false;
  const want = Buffer.from(stateSig(userId, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function gbpAuthUrl(userId: string): string | undefined {
  const c = gbpClient();
  if (!c) return undefined;
  const q = new URLSearchParams({ client_id: c.id, redirect_uri: gbpRedirectUri(), response_type: "code", scope: GBP_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true", state: gbpState(userId) });
  return `${url.auth()}?${q}`;
}

async function tokenRequest(body: Record<string, string>): Promise<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string }> {
  const res = await fetch(url.token(), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000) });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) return { error: String(j.error ?? res.status), error_description: String(j.error_description ?? "") };
  return j as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
}

const cache: { access?: { token: string; exp: number } } = {};

/** 接続の最後の段階: 認可コード → トークン。更新用のトークンを保存して、アカウントと店舗を読む */
export async function finishGbpConnect(code: string, userId: string): Promise<{ ok: true; locations: number } | { ok: false; error: string }> {
  const c = gbpClient();
  if (!c) return { ok: false, error: "Google の接続の設定 (クライアント ID) がありません" };
  const t = await tokenRequest({ code, client_id: c.id, client_secret: c.secret, redirect_uri: gbpRedirectUri(), grant_type: "authorization_code" });
  if (t.error || !t.access_token) return { ok: false, error: `Google から許可を受け取れませんでした (${t.error ?? "トークンなし"})` };
  const refresh = t.refresh_token ?? readToken()?.refreshToken;
  if (!refresh) return { ok: false, error: "Google から更新用のトークンを受け取れませんでした。もう一度「接続する」からやり直してください" };
  if (t.scope && !t.scope.split(/\s+/).includes(GBP_SCOPE)) return { ok: false, error: "ビジネス プロフィールの管理の許可がありません。接続の画面ですべての項目を許可してください" };
  writeToken({ refreshToken: refresh, scope: t.scope, savedAt: nowIso(), savedBy: userId });
  cache.access = { token: t.access_token, exp: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 120) * 1000 };
  try {
    const found = await listAllLocations();
    await mutate((db) => {
      const cur = googleReviewSettings(db);
      const at = nowIso();
      const today = jstToday();
      // 店舗の対応: 前に決めた対応 → Google の店舗の名前から推測 (推測は管理者が確かめて保存するまで使わない)
      const locations: GoogleReviewLocation[] = found.locations.map((l) => ({ ...l, storeId: cur.locations.find((x) => x.name === l.name)?.storeId ?? guessStore(db, l.title) }));
      // 店舗の一覧が前と違えば、もう一度確かめてもらう
      const sameList = cur.mappingConfirmedAt && locations.length === cur.locations.length && locations.every((l) => cur.locations.some((x) => x.name === l.name));
      writeGoogleReviewSettings(
        db,
        {
          accounts: found.accounts,
          locations,
          connectedBy: userId,
          connectedAt: at,
          noticeFrom: cur.noticeFrom ?? today,
          countFrom: cur.countFrom ?? defaultCountFrom(today),
          ...(sameList ? {} : { mappingConfirmedAt: undefined, mappingConfirmedBy: undefined }),
          lastError: undefined,
        },
        at,
      );
      addAudit(db, { userId, action: "update", entity: "setting", entityId: "google_reviews", entityLabel: "Google 口コミの取り込み", summary: `Google のビジネス プロフィールに接続 (店舗 ${locations.length} か所: ${locations.map((l) => l.title).join("・")})` });
    });
    return { ok: true, locations: found.locations.length };
  } catch (err) {
    return { ok: false, error: `接続しましたが、店舗の一覧を読めませんでした (${(err as Error).message})` };
  }
}

async function accessToken(): Promise<string> {
  if (cache.access && cache.access.exp > Date.now()) return cache.access.token;
  const c = gbpClient();
  const rt = readToken();
  if (!c || !rt) throw new Error("Google に接続していません");
  const t = await tokenRequest({ refresh_token: rt.refreshToken, client_id: c.id, client_secret: c.secret, grant_type: "refresh_token" });
  if (t.error || !t.access_token) throw new Error(t.error === "invalid_grant" ? "Google の接続が切れています。管理者がもう一度接続してください" : `Google の許可を更新できませんでした (${t.error ?? "トークンなし"})`);
  cache.access = { token: t.access_token, exp: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 120) * 1000 };
  return t.access_token;
}

async function getJson(u: string): Promise<Record<string, unknown>> {
  const res = await fetch(u, { headers: { authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(30_000) });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const e = (j.error ?? {}) as { message?: string; status?: string };
    if (res.status === 403) throw new Error(`Google の API を使う許可がありません (${e.status ?? "403"}。API の利用の申請の承認・ビジネス プロフィールのオーナー / 管理者での接続を確かめてください)`);
    if (res.status === 429) throw new Error("Google の API の回数の上限です。しばらくしてから取り込みます");
    throw new Error(`Google の API の応答 ${res.status}${e.message ? ` (${e.message})` : ""}`);
  }
  return j;
}

/** アカウント → 店舗 (ビジネス プロフィール)。name = locations/<店舗> (2 つのアカウントに同じ店舗があれば 1 つ)・account = 口コミを読むアカウント */
async function listAllLocations(): Promise<{ accounts: { name: string; title?: string }[]; locations: GoogleReviewLocation[] }> {
  const accounts: { name: string; title?: string }[] = [];
  let pageToken = "";
  for (let i = 0; i < 10; i++) {
    const j = await getJson(`${url.accounts()}/accounts?pageSize=20${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    for (const a of (j.accounts as { name?: string; accountName?: string }[] | undefined) ?? []) if (a.name) accounts.push({ name: a.name, title: a.accountName });
    pageToken = String(j.nextPageToken ?? "");
    if (!pageToken) break;
  }
  const locations: GoogleReviewLocation[] = [];
  for (const a of accounts) {
    pageToken = "";
    for (let i = 0; i < 10; i++) {
      const j = await getJson(`${url.info()}/${a.name}/locations?readMask=name,title,storefrontAddress&pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
      for (const l of (j.locations as { name?: string; title?: string; storefrontAddress?: { addressLines?: string[]; locality?: string; administrativeArea?: string } }[] | undefined) ?? []) {
        if (!l.name) continue;
        const id = l.name.replace(/^.*locations\//, "");
        const addr = l.storefrontAddress;
        const name = `locations/${id}`;
        if (!locations.some((x) => x.name === name)) locations.push({ name, account: a.name, title: l.title ?? id, address: addr ? [addr.administrativeArea, addr.locality, ...(addr.addressLines ?? [])].filter(Boolean).join("") : undefined });
      }
      pageToken = String(j.nextPageToken ?? "");
      if (!pageToken) break;
    }
  }
  return { accounts, locations };
}

/**
 * 店舗の口コミ (新しく更新された順)。since があれば新しい 200 件と、前回の取り込みの 2 日前より後に更新された口コミ。
 * since がなければ全部 (1 日 1 回の読み直し・はじめて。最大 1,000 件)。complete = 最後のページまで読んだ (Google で消えた口コミを判定してよい)
 */
async function listReviews(loc: GoogleReviewLocation, since?: string): Promise<{ raws: GoogleReviewRaw[]; complete: boolean }> {
  const out: GoogleReviewRaw[] = [];
  const stop = since ? new Date(Date.parse(since) - 2 * 86400_000).toISOString() : undefined;
  const parent = loc.account ? `${loc.account}/${loc.name}` : loc.name;
  let pageToken = "";
  let complete = false;
  for (let i = 0; i < 20; i++) {
    const j = await getJson(`${url.reviews()}/${parent}/reviews?pageSize=50&orderBy=${encodeURIComponent("updateTime desc")}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    const rows = (j.reviews as GoogleReviewRaw[] | undefined) ?? [];
    out.push(...rows);
    pageToken = String(j.nextPageToken ?? "");
    if (!pageToken || !rows.length) {
      complete = true;
      break;
    }
    // 返信の追加で口コミの更新日時が変わらないことがあるため、新しい 200 件 (4 ページ) はいつも読む (あとからの返信で担当者を決め直す)
    if (stop && i >= 3 && rows.every((r) => (r.updateTime ?? r.createTime ?? "") < stop)) break;
  }
  return { raws: out, complete: complete && !since };
}

/* ---------------- 取り込み ---------------- */

export interface GbpSyncResult {
  ok: boolean;
  /** unconfirmed = 管理者が店舗の対応を確かめて保存する前 */
  skipped?: "not_connected" | "running" | "throttled" | "no_locations" | "unconfirmed";
  created?: number;
  updated?: number;
  notified?: number;
  closed?: number;
  /** Google で消えた口コミ (1 日 1 回の読み直し) */
  removed?: number;
  /** すべての口コミを読み直した */
  fullSweep?: boolean;
  error?: string;
}

const state: { running: boolean; last: number } = (globalThis as { __ichijoyaGbp?: { running: boolean; last: number } }).__ichijoyaGbp ??= { running: false, last: 0 };
const THROTTLE_MS = 30 * 60_000;

export async function syncGoogleReviews(opts: { force?: boolean; today?: string } = {}): Promise<GbpSyncResult> {
  if (!gbpConnected() || !gbpClient()) return { ok: true, skipped: "not_connected" };
  if (state.running) return { ok: true, skipped: "running" };
  if (!opts.force && Date.now() - state.last < THROTTLE_MS) return { ok: true, skipped: "throttled" };
  // ほかのサーバー (3000 番・3001 番) と同時に取り込まない
  const release = acquireSyncLock();
  if (!release) return { ok: true, skipped: "running" };
  state.running = true;
  state.last = Date.now();
  const runAt = nowIso();
  try {
    const db0 = await syncDb();
    const s = googleReviewSettings(db0);
    if (!s.mappingConfirmedAt) {
      await mutate((db) => writeGoogleReviewSettings(db, { lastSyncAt: runAt, lastError: "Google の店舗とシステムの店舗の対応を確かめて「保存する」を押してください (保存するまで口コミは取り込みません)" }, runAt));
      return { ok: true, skipped: "unconfirmed" };
    }
    const locs = s.locations.filter((l): l is GoogleReviewLocation & { storeId: StoreId } => Boolean(l.storeId));
    if (!locs.length) {
      await mutate((db) => writeGoogleReviewSettings(db, { lastSyncAt: runAt, lastError: "Google の店舗とシステムの店舗の対応を決めてください" }, runAt));
      return { ok: true, skipped: "no_locations" };
    }
    const today = opts.today ?? jstToday();
    // 1 日 1 回はすべてを読み直す (Google で消えた口コミ・前の 200 件より古い口コミへのあとからの返信)
    const full = !s.lastFullSweepOn || s.lastFullSweepOn < today;
    const fetched: { loc: GoogleReviewLocation & { storeId: StoreId }; raws: GoogleReviewRaw[]; complete: boolean }[] = [];
    for (const loc of locs) fetched.push({ loc, ...(await listReviews(loc, full ? undefined : s.lastOkAt)) });
    const outgoing: Outgoing[] = [];
    const result = await mutate((db) => {
      const at = nowIso();
      const cur = googleReviewSettings(db);
      let created = 0;
      let updated = 0;
      let closed = 0;
      let removed = 0;
      for (const f of fetched) {
        // 取り込みのあいだに店舗の対応が変わっていたら今の対応で
        const loc = { ...f.loc, storeId: cur.locations.find((l) => l.name === f.loc.name)?.storeId ?? f.loc.storeId };
        const r = upsertGoogleReviews(db, loc, f.raws, at, () => newId("rv"), { countFrom: cur.countFrom });
        created += r.created.length;
        updated += r.updated.length;
        const gone = f.complete ? markRemovedReviews(db, loc, new Set(f.raws.map((x) => stableReviewId(loc, x))), at) : [];
        removed += gone.length;
        closed += closeRepliedThreads(db, [...r.replied, ...gone], at, newId).length;
        for (const x of r.created) addAudit(db, { userId: "system", action: "import", entity: "review", entityId: x.id, entityLabel: `Google 口コミ ${x.postedOn}`, summary: `Google の口コミを取り込み (${loc.title} / ${x.rating ? `星 ${x.rating}` : "星なし"} / ${x.points} 点 / ${x.userId ? `担当 ${x.staffName ?? ""}` : "担当者未確定"}${x.uncounted ? " / 集計を始める日より前のため集計の対象外" : ""})`, storeId: x.storeId });
        for (const x of gone) addAudit(db, { userId: "system", action: "update", entity: "review", entityId: x.id, entityLabel: `Google 口コミ ${x.postedOn}`, summary: `Google で口コミが見つからなくなったため、集計の対象から外しました (${loc.title} / ${x.points} 点)`, storeId: x.storeId, changes: [{ field: "removedAt", before: null, after: at }] });
      }
      // 返信のない口コミの知らせ (店舗ごとに 1 件の業務依頼)
      let notified = 0;
      for (const [storeId, rows] of dueUnreplied(db, today)) {
        const targets = requestTargets(db, storeId);
        if (!targets.length) continue;
        const t = unrepliedThread(db, storeId, rows, targets, googleReviewSettings(db).unrepliedDays, at, newId);
        outgoing.push(...taskNotices(db, t, "system", "request", `Google の口コミ ${rows.length} 件に返信していません。`));
        notified += rows.length;
      }
      writeGoogleReviewSettings(db, { lastSyncAt: at, lastOkAt: runAt, lastError: undefined, lastResult: { created, updated, notified, removed }, ...(full ? { lastFullSweepOn: today } : {}) }, at);
      return { created, updated, notified, closed, removed, fullSweep: full };
    });
    if (outgoing.length) await sendAndRecord(outgoing, "system").catch((err) => console.warn("[google-reviews] notice failed:", (err as Error).message));
    return { ok: true, ...result };
  } catch (err) {
    const msg = (err as Error).message;
    console.warn("[google-reviews]", msg);
    await mutate((db) => writeGoogleReviewSettings(db, { lastSyncAt: runAt, lastError: msg }, runAt)).catch(() => undefined);
    return { ok: false, error: msg };
  } finally {
    state.running = false;
    release();
  }
}

/** 画面の 1 分ごとの読み込みから (30 分に 1 回まで・接続しているときだけ。応答は待たない) */
export function triggerGoogleReviews(): void {
  if (state.running || Date.now() - state.last < THROTTLE_MS || !gbpClient() || !gbpConnected()) return;
  void syncGoogleReviews().catch((err) => console.warn("[google-reviews] failed:", (err as Error).message));
}

/** 画面の表示用 (接続の準備・接続・最後の取り込み) */
export function gbpStatus() {
  const s = googleReviewSettings(getDb());
  return { clientReady: Boolean(gbpClient()), connected: gbpConnected(), redirectUri: gbpRedirectUri(), settings: s };
}
