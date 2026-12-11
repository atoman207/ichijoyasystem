/**
 * Google 口コミの自動の取り込み・担当者の判定・返信のない口コミの知らせ・集計の確認のテスト (お客様のご要望 2026-12-11「■12」)
 *   node scripts/tests/kpi-import/google-reviews.test.mjs   (npm run test:kpi-import)
 * 1. 返信の文から担当者 (src/lib/review-staff.ts): 名乗る形の名前だけ・名乗りを触れただけより優先・同じ名字は決めない・
 *    「一畳屋をご利用いただいた◯◯さま」のような文から決めない・旧字体・読み (カナ)
 * 2. 取り込み (src/lib/google-reviews.ts): ポイント (星 + コメント。写真は人が決める)・口コミの ID はアカウントによらない・
 *    手入力の同じ口コミに結び付ける (ポイントは手入力のまま・匿名は名前で結び付けない)・人が選んだ担当者は変えないがポイントは Google の変更に合わせる・
 *    集計を始める日より前の口コミは集計に入れない
 * 3. 返信のない口コミの店舗への業務依頼と、返信を取り込んだら完了 (Google で消えた口コミは知らせない)
 * 4. 集計: 担当者未確定・集計を始める日より前・Google で消えた口コミは支給に入れない・店舗の付け替え・手入力との二重の確認・日本時間
 * 5. Google への接続 (OAuth) と取り込み (偽物の Google のサーバー。本物の Google に接続しない): 店舗の対応を保存するまで取り込まない・
 *    1 日 1 回の読み直しで消えた口コミ・写真ありは取り込みで変えない・同時に取り込まない・手入力の二重登録を断る
 * 6. スプレッドシートの取込: Google から取り込む期間の行は取り込まない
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
// 社員の名前はすべて架空
const users = [
  { id: "u_ot1", name: "試谷 健一", kana: "タメシタニ ケンイチ", active: true, email: "t1@example.co.jp", storeId: "koshi", role: "store_staff" },
  { id: "u_ot2", name: "試谷 誠", kana: "タメシタニ マコト", active: true, email: "t2@example.co.jp", storeId: "chuo", role: "store_staff" },
  { id: "u_ue", name: "見原 花代", kana: "ミハラ ハナヨ", active: true, email: "t3@example.co.jp", storeId: "koshi", role: "store_manager" },
  { id: "u_ma", name: "架澤 翔", active: true, email: "t4@example.co.jp", storeId: "koshi", role: "store_staff" },
  { id: "u_old", name: "架田 一", active: false, email: "t5@example.co.jp", storeId: "koshi", role: "store_staff" },
];
const su = users.filter((u) => u.active).map((u) => ({ id: u.id, name: u.name, kana: u.kana }));

/* ================================================================== */
section("1. 返信の文から担当者");
{
  const f = (t) => RS.staffFromReply(t, su);
  eq(f("一畳屋の架澤です。この度はありがとうございました。"), { status: "found", userId: "u_ma", name: "架澤" }, "「一畳屋の◯◯です」(名前は社員の登録の書き方)");
  eq(f("一畳屋 合志店 見原でございます").userId, "u_ue", "「一畳屋 合志店 ◯◯でございます」");
  eq(f("担当の架澤がお伺いしました").userId, "u_ma", "「担当の◯◯が」");
  eq(f("ありがとうございました。\n一畳屋 合志店　架澤").userId, "u_ma", "署名の行");
  eq(f("一畳屋の試谷です。").status, "ambiguous", "同じ名字の社員が 2 人 = 決めない (担当者未確定)");
  eq(f("一畳屋の試谷健一です").userId, "u_ot1", "氏名なら決まる");
  eq(f("一畳屋の架田です。"), { status: "unknown", name: "架田" }, "社員に当たらない名前 (退職者を含む) = 担当者未確定・名前は残す");
  eq(f("ご利用ありがとうございました。").status, "none", "名前がない");
  eq(f("一畳屋の架澤と見原がお伺いしました").status, "ambiguous", "2 人に触れただけ = 決めない");
  eq(f("架澤様のお宅の工事").status, "none", "名乗る形でない名前は使わない");
  eq(f("").status, "none", "返信なし");
  // 名乗り (強い) は触れただけ (弱い) より優先
  eq(f("一畳屋の試谷健一です。職人の架澤もお伺いしました。").userId, "u_ot1", "名乗った社員がいれば、ほかの社員に触れていてもその社員");
  eq(f("ありがとうございました 架澤です").userId, "u_ma", "空白のあとの「◯◯です」も名乗り");
  eq(f("合志店の見原です。またお願いします").userId, "u_ue", "「合志店の◯◯です」");
  // 旧字体・読み
  eq(f("一畳屋の架沢です").userId, "u_ma", "旧字体 (澤) と新字体 (沢) を同じとみなす");
  eq(RS.staffFromReply("一畳屋の髙山です", [{ id: "u_tk", name: "高山 次郎" }]).userId, "u_tk", "髙 = 高");
  eq(f("一畳屋のみはらです").userId, "u_ue", "読み (ひらがな) の名乗り");
  eq(f("一畳屋のミハラです").userId, "u_ue", "読み (カタカナ) の名乗り");
  eq(f("みはらがお伺いしました").status, "none", "読みの名前は名乗りの形だけ (触れただけでは決めない)");
  // 名前を取り違えない文
  const su2 = [...su, { id: "u_ta", name: "田中 試" }, { id: "u_mo", name: "森 試郎" }];
  const g = (t) => RS.staffFromReply(t, su2);
  eq(g("一畳屋をご利用いただいた田中さま、ありがとうございました。").status, "none", "「一畳屋をご利用いただいた◯◯さま」= お客様の名前 (決めない)");
  eq(g("一畳屋の畳は森の香りがします。").status, "none", "「一畳屋の畳は森の香り」から決めない");
  eq(g("一畳屋をご利用いただきまことにありがとうございました。").status, "none", "「まことに」を名前と取り違えない");
  eq(g("まるで森です。").status, "none", "文の途中の「◯◯です」は名乗りとみなさない");
  eq(g("ありがとうございました。森です。").userId, "u_mo", "句読点のあとの「◯◯です」は名乗り");
}

/* ================================================================== */
section("2. 取り込み");
{
  const db = {
    reviews: [
      { id: "rv_m", postedOn: "2031-02-10", storeId: "koshi", userId: "u_ue", reviewerName: "見本 花子", rating: 5, comment: "丁寧な対応でした", points: 2, createdBy: "u_ue", createdAt: T, updatedAt: T },
      { id: "rv_anon", postedOn: "2031-02-12", storeId: "koshi", userId: "u_ma", reviewerName: "匿名", comment: "早かった", points: 2, createdBy: "u_ue", createdAt: T, updatedAt: T },
    ],
    users,
  };
  const loc = { name: "locations/11", account: "accounts/1", title: "一畳屋 合志店", storeId: "koshi" };
  let n = 0;
  const id = () => `rv_g${++n}`;
  const raws = [
    { name: "accounts/1/locations/11/reviews/a", reviewer: { displayName: "架空 一郎" }, starRating: "FIVE", comment: "畳がきれいになりました", createTime: "2031-02-27T23:30:00Z", updateTime: "2031-02-27T23:30:00Z", reviewReply: { comment: "一畳屋の架澤です。ありがとうございました。", updateTime: "2031-02-28T01:00:00Z" } },
    { name: "accounts/1/locations/11/reviews/b", reviewer: { displayName: "例示 二郎" }, starRating: "FOUR", createTime: "2031-02-20T03:00:00Z", updateTime: "2031-02-20T03:00:00Z" },
    { name: "accounts/1/locations/11/reviews/c", reviewer: { displayName: "見本　花子" }, starRating: "FIVE", comment: "丁寧な対応でした (Translated by Google) Polite", createTime: "2031-02-09T05:00:00Z", updateTime: "2031-02-09T05:00:00Z", reviewReply: { comment: "一畳屋の試谷です" } },
    { name: "accounts/1/locations/11/reviews/d", reviewer: { displayName: "Google ユーザー", isAnonymous: true }, starRating: "THREE", createTime: "2031-02-12T02:00:00Z", updateTime: "2031-02-12T02:00:00Z" },
    { name: "accounts/1/locations/11/reviews/e", reviewer: { displayName: "以前 三郎" }, starRating: "FIVE", comment: "前の月", createTime: "2031-01-20T02:00:00Z", updateTime: "2031-01-20T02:00:00Z" },
  ];
  const opts = { countFrom: "2031-02-01" };
  const r = GR.upsertGoogleReviews(db, loc, raws, T, id, opts);
  eq(r.created.length, 4, "新しい口コミを作る (手入力と同じ口コミは作らない)");
  const by = (k) => db.reviews.find((x) => x.googleId === `locations/11/reviews/${k}`);
  const a = by("a");
  eq([a.postedOn, a.rating, a.hasPhoto, a.hasComment, a.points, a.userId, a.staffBy, a.source], ["2031-02-28", 5, false, true, 2, "u_ma", "reply", "google"], "投稿日 (日本時間)・星・コメント・2 点 (写真は人が決める)・返信の名前の担当者");
  const b = by("b");
  eq([b.points, b.userId, b.reply], [1, "", undefined], "星だけ = 1 点・返信なし = 担当者未確定");
  const m = db.reviews.find((x) => x.id === "rv_m");
  eq([m.googleId, m.userId, m.points, m.postedOn, m.reply, m.source], ["locations/11/reviews/c", "u_ue", 2, "2031-02-10", "一畳屋の試谷です", undefined], "以前に手入力した同じ口コミに結び付ける (入力日・担当者・ポイントは手入力のまま)");
  const d = by("d");
  eq([d?.reviewerName, db.reviews.find((x) => x.id === "rv_anon").googleId], ["匿名", undefined], "匿名の口コミは「匿名」の名前で手入力の口コミに結び付けない");
  const e = by("e");
  eq([e.uncounted, GR.isCountedReview(e), GR.uncountedLabel(e)], ["before_count", false, "集計の対象外 (集計を始める日より前)"], "集計を始める日より前の口コミは取り込むが集計に入れない");
  eq(GR.upsertGoogleReviews(db, loc, raws.map((x) => ({ ...x, name: x.name.replace("accounts/1/", "accounts/9/") })), T, id, opts).created.length, 0, "別のアカウントから読んでも同じ口コミ (ID は locations/…/reviews/…)");
  // 写真は人が決めた値のまま
  a.hasPhoto = true;
  a.points = GR.reviewPointsOf(a);
  GR.upsertGoogleReviews(db, loc, raws, T, id, opts);
  eq([a.hasPhoto, a.points], [true, 3], "人が「写真あり」にした口コミは取り込みで写真なしに戻さない");
  // 人が選んだ担当者は変えないが、ポイントは Google の変更に合わせる
  a.userId = "u_ot1";
  a.staffBy = "manual";
  raws[0] = { ...raws[0], starRating: "FOUR", comment: "", updateTime: "2031-03-01T00:00:00Z" };
  GR.upsertGoogleReviews(db, loc, raws, T, id, opts);
  eq([a.userId, a.rating, a.hasComment, a.points], ["u_ot1", 4, false, 2], "人が選んだ担当者は変えない・コメントを消した変更はポイントに入れる");
  // 手入力に結び付けた口コミは手入力のポイントのまま
  raws[2] = { ...raws[2], starRating: "ONE", comment: "", updateTime: "2031-03-01T00:00:00Z" };
  GR.upsertGoogleReviews(db, loc, raws, T, id, opts);
  eq([m.points, m.rating, m.comment], [2, 5, "丁寧な対応でした"], "手入力に結び付けた口コミは入力した内容・ポイントのまま");
  // 返信を取り込む
  b.unrepliedNotice = { at: T, threadId: "th_x" };
  raws[1] = { ...raws[1], comment: "早かったです", reviewReply: { comment: "一畳屋 合志店 見原でございます", updateTime: "2031-03-02T00:00:00Z" }, updateTime: "2031-03-02T00:00:00Z" };
  const r2 = GR.upsertGoogleReviews(db, loc, raws, T, id, opts);
  eq([b.userId, b.points, r2.replied.map((x) => x.id)], ["u_ue", 2, [b.id]], "あとからの返信で担当者が決まる (ポイントも取り込み直す)");
  eq(GR.upsertGoogleReviews(db, loc, raws, T, id, opts).updated.length, 0, "変わらなければ何もしない");
  eq(GR.originalText("Nice (Translated by Google) すてき"), "Nice", "Google の翻訳の文は除く");
  eq(GR.originalText("(Translated by Google) Nice\n\n(Original)\nすてき"), "すてき", "元の文 (Original) を使う");
  eq(GR.originalText("(Translated by Google) Nice"), "Nice", "翻訳の文だけのときはその文 (コメントなしにしない)");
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
      { id: "r5", googleId: "g5", postedOn: "2031-03-01", storeId: "chuo", userId: "u_ot2", reply: "一畳屋の試谷誠です", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
      { id: "r6", googleId: "g6", source: "google", removedAt: T, postedOn: "2031-03-01", storeId: "koshi", userId: "", points: 1, createdBy: "system", createdAt: T, updatedAt: T },
    ],
    settings: [{ id: "google_reviews", value: { unrepliedDays: 3, noticeFrom: "2031-02-15", locations: [] }, updatedAt: T }],
    threads: [],
    messages: [],
    stores: [{ id: "koshi", name: "合志店" }],
  };
  const due = GR.dueUnreplied(db, "2031-03-04");
  eq([...due.entries()].map(([s, rows]) => [s, rows.map((r) => r.id)]), [["koshi", ["r1"]]], "投稿から 3 日たった返信のない Google の口コミだけ (接続した日より前・手入力・返信あり・Google で消えた口コミは除く)");
  let k = 0;
  const t = GR.unrepliedThread(db, "koshi", due.get("koshi"), [users[2], users[3]], 3, T, (p) => `${p}_${++k}`);
  ok(t.assigneeStoreId === "koshi" && t.kind === "request" && t.assigneeIds.length === 2 && db.messages[0].mentions.length === 2 && /一畳屋の◯◯です/.test(db.messages[0].body), "店舗あての業務依頼 (だれか 1 人が報告すると全員の要対応から消える)・名前を書く案内");
  eq(db.reviews[0].unrepliedNotice.threadId, t.id, "知らせた印 (1 件につき 1 回)");
  eq(GR.dueUnreplied(db, "2031-03-04").size, 0, "2 回目は知らせない");
  db.reviews[0].reply = "一畳屋の架澤です";
  const done = GR.closeRepliedThreads(db, [db.reviews[0]], T, (p) => `${p}_${++k}`);
  ok(done.length === 1 && t.status === "done" && t.taskStatus === "confirmed", "返信を取り込んだら依頼を完了にする");
  // Google で消えた口コミも依頼を完了にする
  db.reviews[1].unrepliedNotice = undefined;
  const t2 = GR.unrepliedThread(db, "koshi", [db.reviews[1]], [users[2]], 3, T, (p) => `${p}_${++k}`);
  db.reviews[1].removedAt = T;
  ok(GR.closeRepliedThreads(db, [db.reviews[1]], T, (p) => `${p}_${++k}`).length === 1 && t2.status === "done", "Google で消えた口コミの依頼も完了にする");
}

/* ================================================================== */
section("4. 集計");
{
  const rs = [
    { id: "a", postedOn: "2031-02-03", storeId: "koshi", userId: "u_ma", points: 3, googleId: "x", source: "google", reply: "一畳屋の架澤です" },
    { id: "b", postedOn: "2031-02-05", storeId: "koshi", userId: "", points: 1, googleId: "y", source: "google" },
    { id: "c", postedOn: "2031-02-06", storeId: "koshi", userId: "", staffBy: "manual", points: 2, googleId: "z", source: "google", reply: "ありがとうございました" },
    { id: "d", postedOn: "2031-02-07", storeId: "koshi", userId: "u_ma", points: 3, googleId: "w", source: "google", reply: "一畳屋の架澤です", removedAt: T },
    { id: "e", postedOn: "2031-02-08", storeId: "koshi", userId: "u_ma", points: 2, googleId: "v", source: "google", reply: "一畳屋の架澤です", uncounted: "before_count" },
  ];
  const rows = KPI.reviewMonths(rs, 1000, null);
  eq(rows.map((r) => [r.userId, r.points, r.yen]), [["u_ma", 3, 3000]], "担当者未確定・担当者なし・Google で消えた・集計を始める日より前の口コミは支給に入れない (3 点 = 3,000 円)");
  const chk = GR.reviewMonthCheck(rs, "2031-02-01", "2031-02-28");
  eq([chk.unassigned.map((r) => r.id), chk.unreplied.map((r) => r.id)], [["b", "c"], ["b"]], "月の確認: 担当者未確定・返信なし (集計に入らない口コミは出さない)");
  const sk = KPI.staffKpis({ ...emptyDb(), users, reviews: rs }, { from: "2031-02-01", to: "2031-02-28" });
  eq([sk.find((x) => x.userId === "u_ma")?.reviews, sk.find((x) => x.userId === "u_ma")?.reviewPoints], [1, 3], "社員の KPI の口コミの件数・ポイントも同じ数え方");

  // Google で消えた口コミの印・店舗の付け替え・集計を始める日の付け直し
  const db = {
    reviews: [
      { id: "g1", googleId: "locations/11/reviews/1", source: "google", postedOn: "2031-02-10", storeId: "koshi", userId: "", points: 1 },
      { id: "g2", googleId: "locations/11/reviews/2", source: "google", postedOn: "2031-01-10", storeId: "koshi", userId: "", points: 1 },
      { id: "g3", googleId: "locations/12/reviews/3", source: "google", postedOn: "2031-02-10", storeId: "chuo", userId: "", points: 1 },
      { id: "h1", googleId: "locations/11/reviews/9", postedOn: "2031-02-10", storeId: "koshi", userId: "u_ma", points: 2 },
    ],
  };
  const gone = GR.markRemovedReviews(db, { name: "locations/11" }, new Set(["locations/11/reviews/1"]), T);
  eq(gone.map((r) => r.id), ["g2"], "1 日 1 回の読み直しで見つからない、その店舗の Google から作った口コミだけに印 (手入力に結び付けた口コミは除く)");
  GR.upsertGoogleReviews({ reviews: db.reviews, users }, { name: "locations/11", title: "x", storeId: "koshi" }, [{ name: "accounts/1/locations/11/reviews/2", starRating: "FIVE", createTime: "2031-01-10T01:00:00Z", updateTime: "2031-01-10T01:00:00Z" }], T, () => "rv_new");
  eq(db.reviews.find((r) => r.id === "g2").removedAt, undefined, "また見つかったら印を外す");
  eq([GR.refileLocationReviews(db, "locations/11", "nishi", T), db.reviews.map((r) => r.storeId)], [2, ["nishi", "nishi", "chuo", "koshi"]], "Google の店舗の対応を変えると、その店舗の Google から作った口コミを付け替える");
  eq([GR.applyCountFrom(db, "2031-02-01", T), db.reviews.map((r) => r.uncounted ?? null)], [1, [null, "before_count", null, null], ], "集計を始める日を変えると「集計の対象外」を付け直す (Google から作った口コミだけ)");

  // 手入力との二重の確認
  const dupDb = { reviews: [{ id: "x1", googleId: "locations/11/reviews/x", source: "google", storeId: "koshi", postedOn: "2031-02-10", reviewerName: "見本　花子", userId: "", points: 1 }] };
  ok(GR.googleDuplicateOf(dupDb, { storeId: "koshi", postedOn: "2031-02-15", reviewerName: "見本 花子" })?.id === "x1", "同じ店舗・同じ投稿者・7 日以内の取り込んだ口コミ = 二重");
  ok(!GR.googleDuplicateOf(dupDb, { storeId: "koshi", postedOn: "2031-02-18", reviewerName: "見本 花子" }) && !GR.googleDuplicateOf(dupDb, { storeId: "chuo", postedOn: "2031-02-10", reviewerName: "見本 花子" }) && !GR.googleDuplicateOf(dupDb, { storeId: "koshi", postedOn: "2031-02-10", reviewerName: "匿名" }), "8 日以上・別の店舗・匿名は二重とみなさない");
  const cs = { connectedAt: T, mappingConfirmedAt: T, countFrom: "2031-02-01", locations: [{ name: "locations/11", title: "x", storeId: "koshi" }] };
  ok(GR.googleCountsReview(cs, "koshi", "2031-02-01") && !GR.googleCountsReview(cs, "koshi", "2031-01-31") && !GR.googleCountsReview(cs, "chuo", "2031-02-10") && !GR.googleCountsReview({ ...cs, mappingConfirmedAt: undefined }, "koshi", "2031-02-10"), "Google から取り込んで集計する期間 = 接続・確認済み・対応のある店舗・集計を始める日以降");

  // 日本時間・設定
  eq([GR.jstToday(new Date("2031-02-28T15:30:00Z")), GR.jstToday(new Date("2031-02-28T14:59:00Z"))], ["2031-03-01", "2031-02-28"], "今日は日本時間");
  eq([GR.defaultCountFrom("2031-12-10"), GR.defaultCountFrom("2031-02-01")], ["2032-01-01", "2031-03-01"], "集計を始める日の既定 = 翌月 1 日");
  const st = GR.googleReviewSettings({ settings: [{ id: "google_reviews", value: { locations: [{ name: "accounts/1/locations/11", title: "A" }, { name: "accounts/2/locations/11", title: "A" }, { name: "locations/12", title: "B" }] } }] });
  eq(st.locations.map((l) => [l.name, l.account ?? null]), [["locations/11", "accounts/1"], ["locations/12", null]], "Google の店舗は locations/… で 1 つ (2 つのアカウントに同じ店舗があっても二重にしない)");
  eq(GR.stableReviewId({ name: "accounts/5/locations/11" }, { name: "accounts/7/locations/11/reviews/q" }), "locations/11/reviews/q", "口コミの ID にアカウントを入れない");
}

function emptyDb() {
  return { stores: [{ id: "koshi", name: "合志店" }], orders: [], surveys: [], qualityIssues: [], reviews: [], users: [], settings: [], schedule: [], customers: [] };
}

/* ================================================================== */
section("5. Google への接続と取り込み (偽物のサーバー)");
{
  const reqs = [];
  const rev1 = { name: "accounts/77/locations/701/reviews/r1", reviewer: { displayName: "架空 一郎" }, starRating: "FIVE", comment: "よかった", createTime: "2031-02-20T01:00:00Z", updateTime: "2031-02-20T01:00:00Z" };
  let reviewsB = [rev1];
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
    if (req.url.startsWith("/acct/accounts")) return send(200, { accounts: [{ name: "accounts/77", accountName: "一畳屋" }, { name: "accounts/78", accountName: "一畳屋 (別の管理者)" }] });
    if (req.url.startsWith("/info/accounts/77/locations")) return send(200, { locations: [{ name: "locations/701", title: "一畳屋 合志店", storefrontAddress: { administrativeArea: "熊本県", locality: "合志市" } }, { name: "locations/702", title: "一畳屋 本店ではない店" }] });
    if (req.url.startsWith("/info/accounts/78/locations")) return send(200, { locations: [{ name: "accounts/78/locations/701", title: "一畳屋 合志店" }] });
    if (req.url.startsWith("/v4/accounts/77/locations/701/reviews")) return send(200, { reviews: reviewsB, totalReviewCount: reviewsB.length });
    return send(404, { error: { message: "not found" } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokenFile = path.join(work, "gbp.json");
  Object.assign(process.env, { GOOGLE_OAUTH_CLIENT_ID: "cid.apps.example", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GBP_AUTH_URL: `${base}/auth`, GBP_TOKEN_URL: `${base}/token`, GBP_ACCOUNTS_URL: `${base}/acct`, GBP_INFO_URL: `${base}/info`, GBP_REVIEWS_URL: `${base}/v4`, GBP_TOKEN_FILE: tokenFile });
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  await store.mutate((d) => {
    for (const u of users) if (!d.users.some((x) => x.id === u.id)) d.users.push({ ...u, role: u.role, passwordHash: "", createdAt: T, updatedAt: T });
    if (!d.stores.some((s) => s.id === "koshi")) d.stores.push({ id: "koshi", name: "合志店", shortName: "合志", kind: "store" });
    if (!d.stores.some((s) => s.id === "chuo")) d.stores.push({ id: "chuo", name: "中央店", shortName: "中央", kind: "store" });
    d.reviews = d.reviews ?? [];
  });
  const GB = await imp("lib/google/business-reviews.ts");
  const A = await imp("lib/actions/google-reviews.ts");
  const K = await imp("lib/actions/kpi.ts");
  const admin = store.getDb().users.find((x) => x.role === "admin" && x.active);
  const fd = (o) => { const f = new FormData(); for (const [k2, v] of Object.entries(o)) f.set(k2, v); return f; };
  const act = async (p) => {
    try {
      await p;
      return {};
    } catch (e) {
      if (!e?.url) throw e;
      const u2 = new URL(e.url, "http://t");
      return { msg: u2.searchParams.get("msg") ?? "", err: u2.searchParams.get("err") ?? "" };
    }
  };
  globalThis.__testUser = admin;
  const u = new URL(GB.gbpAuthUrl("u_admin"));
  ok(u.searchParams.get("client_id") === "cid.apps.example" && u.searchParams.get("scope") === GB.GBP_SCOPE && u.searchParams.get("access_type") === "offline" && u.searchParams.get("redirect_uri") === "https://example.test/api/integrations/google-business/callback", "接続の画面への URL (読み取りに使う権限 business.manage・オフライン)");
  ok(GB.checkGbpState(u.searchParams.get("state"), "u_admin") && !GB.checkGbpState(u.searchParams.get("state"), "u_other") && !GB.checkGbpState("1.x", "u_admin"), "接続の確認の印 (始めた本人・15 分)");
  ok(!GB.gbpConnected() && (await GB.syncGoogleReviews({ force: true })).skipped === "not_connected", "接続の前は何もしない");
  const bad = await GB.finishGbpConnect("bad-code", "u_admin");
  ok(!bad.ok && !GB.gbpConnected(), "許可が受け取れなければ接続しない");
  const fin = await GB.finishGbpConnect("good-code", "u_admin");
  ok(fin.ok && fin.locations === 2 && GB.gbpConnected(), `接続して店舗の一覧を読む (2 つのアカウントにある同じ店舗は 1 つ。${JSON.stringify(fin)})`);
  ok((fs.statSync(tokenFile).mode & 0o777) === 0o600 && !JSON.stringify(store.getDb().settings).includes("rt-secret"), "更新用のトークンはサーバーのファイル (権限 600) だけに置き、データベースに入れない");
  const s1 = GR.googleReviewSettings(store.getDb());
  eq(s1.locations.map((l) => [l.name, l.title, l.storeId ?? null]), [["locations/701", "一畳屋 合志店", "koshi"], ["locations/702", "一畳屋 本店ではない店", null]], "Google の店舗の名前から店舗の案を作る (決まらない店舗は取り込まない)");
  ok(!s1.mappingConfirmedAt && s1.countFrom === GR.defaultCountFrom(GR.jstToday()), "接続しただけでは確認済みにしない・集計を始める日の案 = 翌月 1 日");
  let r = await GB.syncGoogleReviews({ force: true, today: "2031-02-21" });
  ok(r.skipped === "unconfirmed" && !reqs.some((x) => x.url.startsWith("/v4/")) && store.getDb().reviews.filter((x) => x.googleId).length === 0, `店舗の対応を保存するまで口コミを読まない (${JSON.stringify(r)})`);
  const setup = (o) => A.saveGoogleReviewSetup(fd({ returnTo: "/kpi/reviews", "loc:locations/701": "koshi", "loc:locations/702": "", unrepliedDays: "3", countFrom: "2031-02-15", ...o }));
  let res = await act(setup({ countFrom: "" }));
  ok(/集計を始める日/.test(res.err) && !GR.googleReviewSettings(store.getDb()).mappingConfirmedAt, "集計を始める日がなければ保存しない");
  res = await act(setup({}));
  const s2 = GR.googleReviewSettings(store.getDb());
  ok(/取り込みを始めました \(口コミ 1 件\)/.test(res.msg) && s2.mappingConfirmedAt && s2.countFrom === "2031-02-15", `保存すると確認済みにして取り込みを始める (${res.msg || res.err})`);
  ok(reqs.filter((x) => x.method !== "GET" && x.url !== "/token").length === 0, "Google 側を変える呼び出しはしない (読むだけ)");
  const rvOf = () => store.getDb().reviews.find((x) => x.googleId === "locations/701/reviews/r1");
  eq([rvOf()?.storeId, rvOf()?.uncounted ?? null, rvOf()?.source], ["koshi", null, "google"], "集計を始める日以降の口コミは集計に入れる");
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-21" });
  eq([r.created, r.updated, store.getDb().reviews.filter((x) => x.googleId).length], [0, 0, 1], "2 回目は何もしない");
  // 返信のない口コミ → 店舗に知らせる → 返信を取り込んで完了
  await store.mutate((d) => GR.writeGoogleReviewSettings(d, { noticeFrom: "2031-02-01" }, T));
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-24" });
  const th = store.getDb().threads.find((t) => t.title.startsWith("Google 口コミの返信"));
  ok(r.notified === 1 && th?.assigneeStoreId === "koshi", `返信のない口コミを店舗に知らせる (${JSON.stringify(r)})`);
  reviewsB = [{ ...rev1, reviewReply: { comment: "一畳屋の見原です", updateTime: "2031-02-25T00:00:00Z" } }];
  r = await GB.syncGoogleReviews({ force: true, today: "2031-02-25" });
  ok(r.closed === 1 && rvOf().userId === "u_ue" && store.getDb().threads.find((t) => t.id === th.id).status === "done", `返信を取り込んで担当者が決まり、依頼が完了する (${JSON.stringify(r)})`);
  // 写真あり (人が決める・取り込みで変えない)
  const id = rvOf().id;
  res = await act(A.setReviewPhoto(id, fd({ photo: "1", returnTo: "/kpi/reviews" })));
  eq([rvOf().hasPhoto, rvOf().points, /写真あり/.test(res.msg)], [true, 3, true], "「写真あり」にするとポイントが 1 点増える");
  await GB.syncGoogleReviews({ force: true, today: "2031-02-26" });
  eq([rvOf().hasPhoto, rvOf().points], [true, 3], "取り込み直しても「写真あり」のまま");
  // 担当者を選ぶ・Google の口コミは削除できない
  await act(A.setReviewStaff(id, fd({ staff: "u_ma", returnTo: "/kpi/reviews" })));
  eq([rvOf().userId, rvOf().staffBy, rvOf().points], ["u_ma", "manual", 3], "担当者を選ぶ (人が選んだ担当者。ポイントはそのまま)");
  await act(A.setReviewStaff(id, fd({ staff: "auto", returnTo: "/kpi/reviews" })));
  eq(rvOf().userId, "u_ue", "返信の名前で決め直す");
  const del = await act(K.deleteReview(id, fd({ returnTo: "/kpi/reviews" })));
  ok(/削除できません/.test(del.err) && Boolean(rvOf()), "Google から取り込んだ口コミは削除できない (次の取り込みで戻るため)");
  // 手入力の二重登録を断る
  const hand = (o) => K.createReview(fd({ returnTo: "/kpi/reviews", postedOn: "2031-02-22", userId: "u_ma", storeId: "koshi", rating: "5", ...o }));
  res = await act(hand({ reviewerName: "架空　一郎" }));
  ok(/Google から取り込んでいます/.test(res.err), `取り込んだ口コミと同じ店舗・投稿者・7 日以内の手入力は断る (${res.err})`);
  res = await act(hand({ reviewerName: "" }));
  ok(/ニックネーム/.test(res.err), "集計を始める日以降の手入力は投稿者のニックネームが要る");
  const before = store.getDb().reviews.length;
  res = await act(hand({ postedOn: "2031-02-10", reviewerName: "別の 人" }));
  ok(!res.err && store.getDb().reviews.length === before + 1, `集計を始める日より前の口コミは手入力できる (${res.err ?? res.msg})`);
  // 集計を始める日を変える → 集計の対象外の印を付け直す
  res = await act(setup({ countFrom: "2031-03-01" }));
  eq([rvOf().uncounted, KPI.reviewMonths([rvOf()], 1000, null).length], ["before_count", 0], "集計を始める日を後ろにすると、その前の口コミは集計から外れる");
  await act(setup({}));
  eq(rvOf().uncounted ?? null, null, "元に戻すと集計に入る");
  // 店舗の対応を変える → 付け替え
  res = await act(setup({ "loc:locations/701": "chuo" }));
  ok(rvOf().storeId === "chuo" && /1 件を新しい店舗に付け替え/.test(res.msg), `店舗の対応を変えると取り込んだ口コミを付け替える (${res.msg})`);
  await act(setup({}));
  // 1 日 1 回の読み直しで Google で消えた口コミ
  const rev2 = { name: "accounts/77/locations/701/reviews/r2", reviewer: { displayName: "例示 五郎" }, starRating: "FOUR", createTime: "2031-02-26T01:00:00Z", updateTime: "2031-02-26T01:00:00Z" };
  reviewsB = [reviewsB[0], rev2];
  await GB.syncGoogleReviews({ force: true, today: "2031-03-01" });
  const r2Of = () => store.getDb().reviews.find((x) => x.googleId === "locations/701/reviews/r2");
  ok(Boolean(r2Of()) && GR.isCountedReview(r2Of()), "2 件目を取り込む");
  reviewsB = [reviewsB[0]];
  r = await GB.syncGoogleReviews({ force: true, today: "2031-03-01" });
  ok(!r.fullSweep && !r2Of().removedAt, "同じ日の 2 回目 (新しい口コミだけを読む) では消えたとみなさない");
  r = await GB.syncGoogleReviews({ force: true, today: "2031-03-02" });
  ok(r.fullSweep && r.removed === 1 && r2Of().removedAt && !GR.isCountedReview(r2Of()) && GR.uncountedLabel(r2Of()) === "Google で削除された口コミ (集計の対象外)", `次の日の読み直しで Google で消えた口コミを集計から外す (${JSON.stringify(r)})`);
  // 同時に取り込まない (ほかのサーバーが取り込み中)
  fs.writeFileSync(`${tokenFile}.lock`, "other");
  r = await GB.syncGoogleReviews({ force: true, today: "2031-03-02" });
  ok(r.skipped === "running" && fs.existsSync(`${tokenFile}.lock`), "ほかのサーバーが取り込み中なら取り込まない");
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(`${tokenFile}.lock`, old, old);
  r = await GB.syncGoogleReviews({ force: true, today: "2031-03-02" });
  ok(r.ok && !r.skipped && !fs.existsSync(`${tokenFile}.lock`), `15 分より古い鍵は残っていても取り込む (${JSON.stringify(r)})`);
  // 定期の入口
  process.env.CRON_SECRET = "test-cron";
  const C = await imp("app/api/cron/google-reviews/route.ts");
  eq((await C.POST(new Request("http://t/api/cron/google-reviews", { method: "POST" }))).status, 401, "定期の入口は鍵が要る");
  eq((await C.POST(new Request("http://t/api/cron/google-reviews", { method: "POST", headers: { authorization: "Bearer test-cron" } }))).status, 200, "鍵があれば取り込む");
  // 接続し直しても、店舗の一覧が同じなら確認済みのまま
  ok((await GB.finishGbpConnect("good-code", "u_admin")).ok && GR.googleReviewSettings(store.getDb()).mappingConfirmedAt, "同じ店舗の一覧で接続し直しても確認済みのまま");
  GB.disconnectGbp();
  ok(!GB.gbpConnected() && !fs.existsSync(tokenFile), "接続を切るとトークンのファイルを消す");
  globalThis.__testUser = undefined;
  server.close();
}

/* ================================================================== */
section("6. スプレッドシートの取込");
{
  const PL = await imp("lib/survey-workbook/plan.ts");
  const rows = [
    ["事務入力日", "担当者", "ポイント", "お客様ニックネーム", "支払日", "確認者チェック"],
    ["2/10", "架澤", "2", "ニック一", "3/31", "済"],
    ["2/20", "架澤", "3", "ニック二", "3/31", "済"],
  ];
  const settings = [{ id: "google_reviews", value: { connectedAt: T, mappingConfirmedAt: T, countFrom: "2031-02-15", locations: [{ name: "locations/701", title: "一畳屋 合志店", storeId: "koshi" }] }, updatedAt: T }];
  const pdb = { orders: [], customers: [], users, qualityIssues: [], reviews: [], surveys: [], settings, surveyHistory: [], stores: [{ id: "koshi", name: "合志店" }] };
  const plan = PL.planWorkbook(pdb, [{ title: "Google口コミ集計", source: "Google口コミ集計.csv", rows }], { today: "2031-03-01", startYear: 2031 });
  eq([plan.reviews.create, plan.reviews.skipped], [1, 1], "Google から取り込む期間 (集計を始める日以降) の行は取り込まない");
  ok(plan.warnings.some((w) => /自動で取り込んでいる期間/.test(w)), "取り込まない行を知らせる");
  const plan2 = PL.planWorkbook({ ...pdb, settings: [] }, [{ title: "Google口コミ集計", source: "Google口コミ集計.csv", rows }], { today: "2031-03-01", startYear: 2031 });
  eq([plan2.reviews.create, plan2.reviews.skipped], [2, 0], "Google と接続していなければすべて取り込む");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
process.exit(0);
