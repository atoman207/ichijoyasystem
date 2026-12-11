/**
 * Google 口コミの自動の取り込み・担当者の判定・返信のない口コミの知らせ・集計の確認のテスト (お客様のご要望 2026-12-11「■12」)
 *   node scripts/tests/kpi-import/google-reviews.test.mjs   (npm run test:kpi-import)
 * 1. 返信の文から担当者 (src/lib/review-staff.ts): 名乗る形の名前だけ・同じ名字は決めない・社員に当たらない名前
 * 2. 取り込み (src/lib/google-reviews.ts): ポイント (星 + 写真 + コメント)・手入力の同じ口コミに結び付ける・人が選んだ担当者は変えない
 * 3. 返信のない口コミの店舗への業務依頼と、返信を取り込んだら完了
 * 4. 集計: 担当者未確定は支給に入れない・勤務表のインセンティブの注意
 * 5. Google への接続 (OAuth) と取り込み (偽物の Google のサーバー。本物の Google に接続しない)
 * データは架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-gbp-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "gbp-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-gbp",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|WEB_PUSH|VAPID|PUSH_)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
const fails = [];
const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log("  ✓", msg);
  } else {
    fails.push(msg);
    console.log("  ✗", msg);
  }
};
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
const section = (t) => console.log(`\n■ ${t}`);

import http from "node:http";

const RS = await imp("lib/review-staff.ts");
const GR = await imp("lib/google-reviews.ts");
const KPI = await imp("lib/kpi.ts");
const T = "2031-03-01T00:00:00.000Z";
const users = [
  { id: "u_ot1", name: "大谷 健一", active: true, email: "otani@example.co.jp", storeId: "koshi", role: "store_staff" },
  { id: "u_ot2", name: "大谷 誠", active: true, email: "otani2@example.co.jp", storeId: "chuo", role: "store_staff" },
  { id: "u_ue", name: "上原 光子", active: true, email: "uehara@example.co.jp", storeId: "koshi", role: "store_manager" },
  { id: "u_ma", name: "松澤 翔", active: true, email: "matsuzawa@example.co.jp", storeId: "koshi", role: "store_staff" },
  { id: "u_old", name: "田中 一", active: false, email: "tanaka@example.co.jp", storeId: "koshi", role: "store_staff" },
];
const su = users.filter((u) => u.active).map((u) => ({ id: u.id, name: u.name }));

/* ================================================================== */
section("1. 返信の文から担当者");
{
  const f = (t) => RS.staffFromReply(t, su);
  eq(f("一畳屋の松澤です。この度はありがとうございました。"), { status: "found", userId: "u_ma", name: "松澤" }, "「一畳屋の◯◯です」");
  eq(f("一畳屋 合志店 上原でございます").userId, "u_ue", "「一畳屋 合志店 ◯◯でございます」");
  eq(f("担当の松澤がお伺いしました").userId, "u_ma", "「担当の◯◯が」");
  eq(f("ありがとうございました。\n一畳屋 合志店　松澤").userId, "u_ma", "署名の行");
  eq(f("一畳屋の大谷です。").status, "ambiguous", "同じ名字の社員が 2 人 = 決めない (担当者未確定)");
  eq(f("一畳屋の大谷健一です").userId, "u_ot1", "氏名なら決まる");
  eq(f("一畳屋の田中です。"), { status: "unknown", name: "田中" }, "社員に当たらない名前 (退職者を含む) = 担当者未確定・名前は残す");
  eq(f("ご利用ありがとうございました。").status, "none", "名前がない");
  eq(f("一畳屋の松澤と上原がお伺いしました").status, "ambiguous", "2 人が名乗った = 決めない");
  eq(f("松澤様のお宅の工事").status, "none", "名乗る形でない名前は使わない");
  eq(f("").status, "none", "返信なし");
}

/* ================================================================== */
section("2. 取り込み");
let created;
{
  const db = { reviews: [{ id: "rv_m", postedOn: "2031-02-10", storeId: "koshi", userId: "u_ue", reviewerName: "見本 花子", rating: 5, comment: "丁寧な対応でした", points: 2, createdBy: "u_ue", createdAt: T, updatedAt: T }], users };
  const loc = { name: "accounts/1/locations/11", title: "一畳屋 合志店", storeId: "koshi" };
  let n = 0;
  const raws = [
    { name: "accounts/1/locations/11/reviews/a", reviewer: { displayName: "架空 一郎" }, starRating: "FIVE", comment: "畳がきれいになりました", createTime: "2031-02-27T23:30:00Z", updateTime: "2031-02-27T23:30:00Z", reviewMediaItems: [{ x: 1 }], reviewReply: { comment: "一畳屋の松澤です。ありがとうございました。", updateTime: "2031-02-28T01:00:00Z" } },
    { name: "accounts/1/locations/11/reviews/b", reviewer: { displayName: "例示 二郎" }, starRating: "FOUR", createTime: "2031-02-20T03:00:00Z", updateTime: "2031-02-20T03:00:00Z" },
    { name: "accounts/1/locations/11/reviews/c", reviewer: { displayName: "見本 花子" }, starRating: "FIVE", comment: "丁寧な対応でした (Translated by Google) Polite", createTime: "2031-02-09T05:00:00Z", updateTime: "2031-02-09T05:00:00Z", reviewReply: { comment: "一畳屋の大谷です" } },
  ];
  const r = GR.upsertGoogleReviews(db, loc, raws, T, () => `rv_g${++n}`);
  created = r.created;
  eq(r.created.length, 2, "新しい口コミを作る");
  const a = db.reviews.find((x) => x.googleId?.endsWith("/a"));
  eq([a.postedOn, a.rating, a.hasPhoto, a.hasComment, a.points, a.userId, a.staffBy], ["2031-02-28", 5, true, true, 3, "u_ma", "reply"], "投稿日 (日本時間)・星・写真・コメント・3 点・返信の名前の担当者");
  const b = db.reviews.find((x) => x.googleId?.endsWith("/b"));
  eq([b.points, b.userId, b.reply], [1, "", undefined], "星だけ = 1 点・返信なし = 担当者未確定");
  const m = db.reviews.find((x) => x.id === "rv_m");
  eq([m.googleId, m.userId, m.points, m.postedOn, m.reply], ["accounts/1/locations/11/reviews/c", "u_ue", 2, "2031-02-10", "一畳屋の大谷です"], "以前に手入力した同じ口コミに結び付ける (入力日・担当者・ポイントは手入力のまま)");
  eq(db.reviews.length, 3, "同じ口コミを二重にしない");
  // 返信を取り込む・人が選んだ担当者は変えない
  b.unrepliedNotice = { at: T, threadId: "th_x" };
  raws[1] = { ...raws[1], comment: "早かったです", reviewReply: { comment: "一畳屋 合志店 上原でございます", updateTime: "2031-03-02T00:00:00Z" }, updateTime: "2031-03-02T00:00:00Z" };
  a.userId = "u_ot1";
  a.staffBy = "manual";
  const r2 = GR.upsertGoogleReviews(db, loc, raws, T, () => `rv_g${++n}`);
  eq([b.userId, b.points, r2.replied.map((x) => x.id)], ["u_ue", 2, [b.id]], "あとからの返信で担当者が決まる (ポイントも取り込み直す)");
  eq(a.userId, "u_ot1", "人が選んだ担当者は取り込みで変えない");
  eq(GR.upsertGoogleReviews(db, loc, raws, T, () => `rv_g${++n}`).updated.length, 0, "変わらなければ何もしない");
  eq(GR.originalText("Nice (Translated by Google) すてき"), "Nice", "Google の翻訳の文は除く");
  eq(GR.originalText("(Translated by Google) Nice\n\n(Original)\nすてき"), "すてき", "元の文 (Original) を使う");
}

/* ================================================================== */
section("3. 返信のない口コミの知らせ");
{
  const db = {
    reviews: [
      { id: "r1", googleId: "g1", postedOn: "2031-03-01", storeId: "koshi", userId: "", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
      { id: "r2", googleId: "g2", postedOn: "2031-03-03", storeId: "koshi", userId: "", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
      { id: "r3", googleId: "g3", postedOn: "2031-02-01", storeId: "koshi", userId: "", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
      { id: "r4", postedOn: "2031-03-01", storeId: "koshi", userId: "u_ma", points: 1, createdBy: "u", createdAt: T, updatedAt: T },
      { id: "r5", googleId: "g5", postedOn: "2031-03-01", storeId: "chuo", userId: "u_ot2", reply: "一畳屋の大谷誠です", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
    ],
    settings: [{ id: "google_reviews", value: { unrepliedDays: 3, noticeFrom: "2031-02-15", locations: [] }, updatedAt: T }],
    threads: [],
    messages: [],
    stores: [{ id: "koshi", name: "合志店" }],
  };
  const due = GR.dueUnreplied(db, "2031-03-04");
  eq([...due.entries()].map(([s, rows]) => [s, rows.map((r) => r.id)]), [["koshi", ["r1"]]], "投稿から 3 日たった返信のない Google の口コミだけ (接続した日より前・手入力・返信ありは除く)");
  let k = 0;
  const t = GR.unrepliedThread(db, "koshi", due.get("koshi"), [users[2], users[3]], 3, T, (p) => `${p}_${++k}`);
  ok(t.assigneeStoreId === "koshi" && t.kind === "request" && t.assigneeIds.length === 2 && db.messages[0].mentions.length === 2 && /一畳屋の◯◯です/.test(db.messages[0].body), "店舗あての業務依頼 (だれか 1 人が報告すると全員の要対応から消える)・名前を書く案内");
  eq(db.reviews[0].unrepliedNotice.threadId, t.id, "知らせた印 (1 件につき 1 回)");
  eq(GR.dueUnreplied(db, "2031-03-04").size, 0, "2 回目は知らせない");
  db.reviews[0].reply = "一畳屋の松澤です";
  const done = GR.closeRepliedThreads(db, [db.reviews[0]], T, (p) => `${p}_${++k}`);
  ok(done.length === 1 && t.status === "done" && t.taskStatus === "confirmed", "返信を取り込んだら依頼を完了にする");
}

/* ================================================================== */
section("4. 集計");
{
  const rs = [
    { id: "a", postedOn: "2031-02-03", storeId: "koshi", userId: "u_ma", points: 3, googleId: "x", reply: "一畳屋の松澤です" },
    { id: "b", postedOn: "2031-02-05", storeId: "koshi", userId: "", points: 1, googleId: "y" },
    { id: "c", postedOn: "2031-02-06", storeId: "koshi", userId: "", staffBy: "manual", points: 2, googleId: "z", reply: "ありがとうございました" },
  ];
  const rows = KPI.reviewMonths(rs, 1000, null);
  eq(rows.map((r) => [r.userId, r.points, r.yen]), [["u_ma", 3, 3000]], "担当者未確定・担当者なしは支給に入れない (3 点 = 3,000 円)");
  const chk = GR.reviewMonthCheck(rs, "2031-02-01", "2031-02-28");
  eq([chk.unassigned.map((r) => r.id), chk.unreplied.map((r) => r.id)], [["b", "c"], ["b"]], "月の確認: 担当者未確定・返信なし");
}

/* ================================================================== */
section("5. Google への接続と取り込み (偽物のサーバー)");
{
  const reqs = [];
  let reviewsB = [
    { name: "accounts/77/locations/701/reviews/r1", reviewer: { displayName: "架空 一郎" }, starRating: "FIVE", comment: "よかった", createTime: "2031-02-20T01:00:00Z", updateTime: "2031-02-20T01:00:00Z" },
  ];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    reqs.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? "", body });
    const send = (code, j) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(j));
    };
    if (req.url === "/token") {
      const p = new URLSearchParams(body);
      if (p.get("grant_type") === "authorization_code") return p.get("code") === "good-code" ? send(200, { access_token: "at1", refresh_token: "rt-secret", expires_in: 3600, scope: "https://www.googleapis.com/auth/business.manage" }) : send(400, { error: "invalid_grant" });
      return send(200, { access_token: "at2", expires_in: 3600 });
    }
    if (!/^Bearer at[12]$/.test(req.headers.authorization ?? "")) return send(401, { error: { message: "no auth" } });
    if (req.url.startsWith("/acct/accounts")) return send(200, { accounts: [{ name: "accounts/77", accountName: "一畳屋" }] });
    if (req.url.startsWith("/info/accounts/77/locations")) return send(200, { locations: [{ name: "locations/701", title: "一畳屋 合志店", storefrontAddress: { administrativeArea: "熊本県", locality: "合志市" } }, { name: "locations/702", title: "一畳屋 本店ではない店" }] });
    if (req.url.startsWith("/v4/accounts/77/locations/701/reviews")) return send(200, { reviews: reviewsB, totalReviewCount: reviewsB.length });
    return send(404, { error: { message: "not found" } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { GOOGLE_OAUTH_CLIENT_ID: "cid.apps.example", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GBP_AUTH_URL: `${base}/auth`, GBP_TOKEN_URL: `${base}/token`, GBP_ACCOUNTS_URL: `${base}/acct`, GBP_INFO_URL: `${base}/info`, GBP_REVIEWS_URL: `${base}/v4`, GBP_TOKEN_FILE: path.join(work, "gbp.json") });
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  await store.mutate((d) => {
    for (const u of users) if (!d.users.some((x) => x.id === u.id)) d.users.push({ ...u, kana: "", role: u.role, passwordHash: "", createdAt: T, updatedAt: T });
    if (!d.stores.some((s) => s.id === "koshi")) d.stores.push({ id: "koshi", name: "合志店", shortName: "合志", kind: "store" });
    d.reviews = d.reviews ?? [];
  });
  const GB = await imp("lib/google/business-reviews.ts");
  const u = new URL(GB.gbpAuthUrl("u_admin"));
  ok(u.searchParams.get("client_id") === "cid.apps.example" && u.searchParams.get("scope") === GB.GBP_SCOPE && u.searchParams.get("access_type") === "offline" && u.searchParams.get("redirect_uri") === "https://example.test/api/integrations/google-business/callback", "接続の画面への URL (読み取りに使う権限 business.manage・オフライン)");
  ok(GB.checkGbpState(u.searchParams.get("state"), "u_admin") && !GB.checkGbpState(u.searchParams.get("state"), "u_other") && !GB.checkGbpState("1.x", "u_admin"), "接続の確認の印 (始めた本人・15 分)");
  ok(!GB.gbpConnected() && (await GB.syncGoogleReviews({ force: true })).skipped === "not_connected", "接続の前は何もしない");
  const bad = await GB.finishGbpConnect("bad-code", "u_admin");
  ok(!bad.ok && !GB.gbpConnected(), "許可が受け取れなければ接続しない");
  const fin = await GB.finishGbpConnect("good-code", "u_admin");
  ok(fin.ok && fin.locations === 2 && GB.gbpConnected(), `接続して店舗の一覧を読む (${JSON.stringify(fin)})`);
  ok((fs.statSync(path.join(work, "gbp.json")).mode & 0o777) === 0o600 && !JSON.stringify(store.getDb().settings).includes("rt-secret"), "更新用のトークンはサーバーのファイル (権限 600) だけに置き、データベースに入れない");
  const s1 = GR.googleReviewSettings(store.getDb());
  eq(s1.locations.map((l) => [l.title, l.storeId ?? null]), [["一畳屋 合志店", "koshi"], ["一畳屋 本店ではない店", null]], "Google の店舗の名前から店舗を決める (決まらない店舗は取り込まない)");
  let r = await GB.syncGoogleReviews({ force: true, today: "2031-02-21" });
  ok(r.ok && r.created === 1, `取り込む (${JSON.stringify(r)})`);
  ok(reqs.filter((x) => x.method !== "GET" && x.url !== "/token").length === 0, "Google 側を変える呼び出しはしない (読むだけ)");
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-21" });
  eq([r.created, r.updated, store.getDb().reviews.filter((x) => x.googleId).length], [0, 0, 1], "2 回目は何もしない");
  // 接続した日より後の口コミで、3 日たって返信がない → 店舗に知らせる
  await store.mutate((d) => GR.writeGoogleReviewSettings(d, { noticeFrom: "2031-02-01" }, T));
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-24" });
  const th = store.getDb().threads.find((t) => t.title.startsWith("Google 口コミの返信"));
  ok(r.notified === 1 && th?.assigneeStoreId === "koshi", `返信のない口コミを店舗に知らせる (${JSON.stringify(r)})`);
  reviewsB = [{ ...reviewsB[0], reviewReply: { comment: "一畳屋の上原です", updateTime: "2031-02-25T00:00:00Z" } }];
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-25" });
  const rv = store.getDb().reviews.find((x) => x.googleId);
  ok(r.closed === 1 && rv.userId === "u_ue" && store.getDb().threads.find((t) => t.id === th.id).status === "done", `返信を取り込んで担当者が決まり、依頼が完了する (${JSON.stringify(r)})`);
  // 画面の操作: 担当者を選ぶ・Google の口コミは削除できない
  globalThis.__testUser = store.getDb().users.find((x) => x.role === "admin");
  const A = await imp("lib/actions/google-reviews.ts");
  const K = await imp("lib/actions/kpi.ts");
  const fd = (o) => { const f = new FormData(); for (const [k2, v] of Object.entries(o)) f.set(k2, v); return f; };
  const run = async (p) => { try { await p; return ""; } catch (e) { return String(e?.digest ?? e?.message ?? e); } };
  await run(A.setReviewStaff(rv.id, fd({ staff: "u_ma", returnTo: "/kpi/reviews" })));
  eq([store.getDb().reviews.find((x) => x.id === rv.id).userId, store.getDb().reviews.find((x) => x.id === rv.id).staffBy], ["u_ma", "manual"], "担当者を選ぶ (人が選んだ担当者)");
  await run(A.setReviewStaff(rv.id, fd({ staff: "auto", returnTo: "/kpi/reviews" })));
  eq(store.getDb().reviews.find((x) => x.id === rv.id).userId, "u_ue", "返信の名前で決め直す");
  const del = await run(K.deleteReview(rv.id, fd({ returnTo: "/kpi/reviews" })));
  ok(/削除できません/.test(decodeURIComponent(del)) && store.getDb().reviews.some((x) => x.id === rv.id), "Google から取り込んだ口コミは削除できない (次の取り込みで戻るため)");
  // 定期の入口
  process.env.CRON_SECRET = "test-cron";
  const C = await imp("app/api/cron/google-reviews/route.ts");
  eq((await C.POST(new Request("http://t/api/cron/google-reviews", { method: "POST" }))).status, 401, "定期の入口は鍵が要る");
  eq((await C.POST(new Request("http://t/api/cron/google-reviews", { method: "POST", headers: { authorization: "Bearer test-cron" } }))).status, 200, "鍵があれば取り込む");
  GB.disconnectGbp();
  ok(!GB.gbpConnected() && !fs.existsSync(path.join(work, "gbp.json")), "接続を切るとトークンのファイルを消す");
  server.close();
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
process.exit(0);
