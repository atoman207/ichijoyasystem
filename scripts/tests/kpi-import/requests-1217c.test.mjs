/**
 * お客様のご要望 2026-12-17 夜 (KPI のインセンティブ・クレーム・手直し・Google 口コミ)
 *   node scripts/tests/kpi-import/requests-1217c.test.mjs   (npm run test:kpi-import)
 * 1. 入社の時期 (入社月 = 1 か月目・締めの月で 4 か月目から支給・在籍の月数で月割り)
 * 2. 支給額 0 円の社員 (点数は出す・順位に入れない) と集計から外す社員 (一覧に出さない)・部門ごとのベスト 5
 * 3. 発生由来が点検 (点検電話・点検 DM) のクレーム・手直しは集計しない
 * 4. 予定表の小さな画面からのクレーム・手直しの登録 (Server Action)
 * 5. ショールーム (部署) の口コミは担当者未確定にしない
 * データはすべて架空 (一時フォルダーの JSON)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-kpi-1217c-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "kpi-1217c-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-kpi-1217c",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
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
async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    await fn();
    return { msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else if (v !== undefined && v !== null) fd.set(k, String(v));
  }
  return fd;
};

const H = await imp("lib/incentive-hire.ts");
const I = await imp("lib/incentive.ts");
const KS = await imp("lib/kpi-settings.ts");
const KC = await imp("lib/kpi-core.ts");
const GR = await imp("lib/google-reviews.ts");

const FY = { from: "2025-12-01", to: "2026-11-30" };

section("1. 入社の時期と支給の月数");
{
  const may = H.hireInfo("2026-05-20", FY);
  eq([may.monthIndex, may.months, may.eligible, may.prorated], [7, 7, true, true], "5 月入社 → 11 月の締めで 7 か月目 → 7 か月分を支給");
  const aug = H.hireInfo("2026-08-01", FY);
  eq([aug.monthIndex, aug.eligible], [4, true], "8 月入社 → 4 か月目 = 支給の対象");
  const sep = H.hireInfo("2026-09-30", FY);
  eq([sep.monthIndex, sep.eligible], [3, false], "9 月入社 → 3 か月目 = まだ支給しない (入社日が月末でも入社月は 1 か月目)");
  eq(H.hireInfo("2025-12-25", FY).months, 12, "年度の始まりの月に入社 → 12 か月分");
  eq(H.hireInfo("2020-04-01", FY).prorated, false, "年度より前の入社 → 月割りしない");
  eq(H.hireInfo(undefined, FY).months, 12, "入社日の登録なし → 12 か月分");
  eq(H.hireInfo("2026-12-10", FY).employed, false, "締めの日より後の入社 → この年度は在籍なし");
  ok(/7 か月目 → 7 か月分/.test(H.hireNote(may, FY.to) ?? ""), "画面の説明に入社何か月目と支給の月数");
}

section("2. 支給額 0 円・集計から外す・ランキング");
const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" },
];
const mk = (id, name, storeId, role = "store_staff", extra = {}) => ({ id, name, kana: "", email: `${id}@x.jp`, role, storeId, title: "", active: true, ...extra });
const users = [mk("u_a", "架空 一郎", "koshi"), mk("u_b", "架空 二郎", "koshi"), mk("u_z", "架空 社長", "koshi", "admin"), mk("u_x", "架空 パート", "koshi"), mk("u_n", "架空 新人", "chuo", "store_staff", { hiredOn: "2026-05-20" }), mk("u_s", "架空 九月", "chuo", "store_staff", { hiredOn: "2026-09-02" })];
let seq = 0;
const card = (sales, craft, score, month = "2026-03") => ({ id: `sv${++seq}`, storeId: "koshi", postcardNo: String(14000 + seq), source: "manual", receivedAt: `${month}-10T00:00:00Z`, answeredOn: `${month}-10`, salesUserId: sales, deliveryUserIds: [craft], salesScore: score, craftsmanScore: score, phoneScore: 5, finishScore: 5 });
const surveys = [card("u_a", "u_b", 5), card("u_a", "u_b", 5), card("u_z", "u_b", 5), card("u_z", "u_a", 5), card("u_z", "u_a", 5), card("u_x", "u_a", 5), card("u_n", "u_n", 5, "2026-07"), card("u_n", "u_n", 5, "2026-08"), card("u_s", "u_s", 5, "2026-10")];
const review = (userId, n) => Array.from({ length: n }, (_, i) => ({ id: `rv_${userId}_${i}`, postedOn: "2026-04-10", storeId: "koshi", userId, points: 3, createdBy: "x", createdAt: "x", updatedAt: "x" }));
const settings = [{ id: "kpi", value: { excludedUserIds: ["u_x"], zeroPayUserIds: ["u_z"] } }];
const db1 = { orders: [], customers: [], surveys, qualityIssues: [], reviews: [...review("u_z", 5), ...review("u_a", 2), ...review("u_x", 4)], users, stores, settings };
const s1 = KS.kpiSettings(db1);
eq([s1.excludedUserIds, s1.zeroPayUserIds], [["u_x"], ["u_z"]], "設定: 外す社員と 0 円の社員");
const r1 = I.computeIncentives(db1, FY, s1);
const p = (id) => r1.people.find((x) => x.userId === id);
ok(!p("u_x"), "集計から外す社員は一覧に出さない");
ok(p("u_z") && p("u_z").total === 0 && p("u_z").lines.every((l) => l.yen === 0), "0 円の社員は一覧に出し、どの項目も 0 円");
ok(p("u_z").salesSum === 15 && p("u_z").reviewCount === 5, "0 円の社員の点数 (② の累計 15 点・口コミ 5 件) は表示する");
eq(p("u_z").withheld, "支給対象外 (点数のみ表示)", "0 円の理由");
const salesRank = r1.rankings.find((k) => k.key === "sales");
ok(!salesRank.rows.some((x) => x.userId === "u_z"), "0 円の社員はランキングに入れない");
eq(salesRank.rows[0].userId, "u_a", "② 営業対応のランキング 1 位は累計点数の多い社員 (0 円の社員を除く)");
const reviewMvp = p("u_a").lines.find((l) => l.key === "reviewMvp");
ok(reviewMvp && reviewMvp.yen === s1.incentive.mvp.reviews[0], "口コミ MVP の 1 位の賞金は 0 円の社員を除いた 1 位 (件数の多い 0 円の社員に取られない)");
ok(r1.rankings.every((k) => k.rows.length <= 5), "ランキングは各部門 5 人まで");
// 入社 7 か月目の社員 (② の金額は 7/12)
const n = p("u_n");
ok(n && n.hire.months === 7 && n.segments[0].months === 7, "5 月入社の社員は所属の項目を 7 か月で月割り");
const nSales = n.lines.find((l) => l.key === "sales");
eq(nSales.yen, Math.round(s1.incentive.score[0][1] * 7 / 12), "② の金額も 7/12 (入社 7 か月分)");
const sp = p("u_s");
ok(sp && sp.total === 0 && /4 か月目/.test(sp.withheld ?? ""), "9 月入社 (締めで 3 か月目) は 0 円");
ok(!r1.rankings.some((k) => k.rows.some((x) => x.userId === "u_s")), "入社 3 か月目までの社員はランキング・順位に入れない");

section("3. 発生由来が点検のクレーム・手直し");
ok(KC.isInspectionOrigin("点検電話") && KC.isInspectionOrigin("点検DM") && KC.isInspectionOrigin("点検ＤＭ"), "点検電話・点検DM (全角) は点検");
ok(!KC.isInspectionOrigin("電話") && !KC.isInspectionOrigin(undefined), "ふつうの電話・空欄は点検でない");
ok(!KC.countedIssue({ counted: true, origin: "点検電話" }), "発生由来が点検なら、記録のみの印がなくても集計しない");
ok(KC.countedIssue({ counted: undefined, origin: "電話" }) && !KC.countedIssue({ counted: false, origin: "電話" }), "ほかは今までどおり (記録のみの印)");
const q = (id, origin, kind = "claim") => ({ id, number: id, storeId: "koshi", kind, points: kind === "claim" ? 2 : 1, occurredOn: "2026-03-01", responsibleUserIds: [], description: "x", status: "open", reportedBy: "x", createdAt: "x", updatedAt: "x", origin, siteName: id });
const r2 = I.computeIncentives({ ...db1, qualityIssues: [q("q1", "電話"), q("q2", "点検DM"), q("q3", "点検電話", "rework")] }, FY, s1);
eq(r2.units.find((u) => u.unit === "koshi").qualityCount, 1, "点検がきっかけの記録はクレーム率・ポイントに入らない");

section("4. 予定表の小さな画面からの登録");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const A = await imp("lib/actions/kpi.ts");
const order = db().orders.find((o) => ["confirmed", "scheduled", "completed"].includes(o.status) && o.storeId !== "hq");
const staffUser = db().users.find((u) => u.active && u.role === "store_staff");
const before = db().qualityIssues.length;
const ret = "/schedule?view=week&qe=ev1";
let r = await act(staffUser, () => A.createCaseQualityIssue(form({ returnTo: ret, recordId: order.id, kind: "claim_rework", occurredOn: "2026-12-17", description: "へりの浮き", cause: "確認不足", countermeasure: "納品前に確認", origin: "電話", responsibleUserIds: [staffUser.id] })));
ok(r.msg && !r.err && r.path === "/schedule", `登録して予定表に戻る (${r.msg ?? r.err})`);
const added = db().qualityIssues[db().qualityIssues.length - 1];
ok(db().qualityIssues.length === before + 1 && added.orderId === order.id && added.storeId === order.storeId, "受注にひも付き、店舗は受注の店舗");
eq([added.kind, added.description, added.cause, added.countermeasure, added.origin, added.counted], ["claim_rework", "へりの浮き", "確認不足", "納品前に確認", "電話", true], "内容・原因・対策・発生由来が一覧の記録に入る");
ok(db().orders.find((o) => o.id === order.id).progressNotes.some((x) => /クレーム＋手直しを登録/.test(x.body)), "受注の経過メモにも残す");
r = await act(staffUser, () => A.createCaseQualityIssue(form({ returnTo: ret, recordId: order.id, kind: "rework", occurredOn: "2026-12-17", description: "点検で見つけた傷", origin: "点検電話" })));
const rec = db().qualityIssues[db().qualityIssues.length - 1];
ok(rec.counted === false && /記録しました/.test(r.msg ?? ""), "発生由来が点検電話なら記録のみ (集計しない) と知らせる");
r = await act(staffUser, () => A.createCaseQualityIssue(form({ returnTo: ret, recordId: order.id, kind: "rework", occurredOn: "2026-12-17", description: "x" })));
ok(r.err && /発生由来/.test(r.err), "発生由来を選ばないと登録しない");
r = await act(staffUser, () => A.createCaseQualityIssue(form({ returnTo: ret, recordId: order.id, kind: "rework", occurredOn: "2026-12-17", description: "", origin: "電話" })));
ok(r.err && /内容/.test(r.err), "内容が空なら登録しない");

section("5. ショールーム (部署) の口コミ");
const gs = { locations: [{ name: "locations/1", title: "一畳屋 合志店", storeId: "koshi" }, { name: "locations/2", title: "一畳屋 ショールーム", storeId: "chuo" }] };
ok(GR.isDeptLocation(gs.locations[1]) && !GR.isDeptLocation(gs.locations[0]), "名前に「ショールーム」の Google の店舗は部署の口コミ (既定)");
ok(!GR.isDeptLocation({ ...gs.locations[1], dept: false }), "設定で部署の口コミを外せる");
const showroom = { googleId: "locations/2/reviews/r1", userId: "", postedOn: "2026-12-10", storeId: "chuo", points: 2 };
const shop = { googleId: "locations/1/reviews/r2", userId: "", postedOn: "2026-12-10", storeId: "koshi", points: 2 };
ok(!GR.reviewNeedsStaff(showroom, gs) && GR.reviewNeedsStaff(shop, gs), "ショールームの名前のない口コミは担当者未確定にしない (ほかの店舗は未確定)");
ok(!GR.reviewNeedsStaff({ ...showroom, userId: "u_a" }, gs), "名前のある返信はその社員の口コミ");
const chk = GR.reviewMonthCheck([showroom, shop], "2026-12-01", "2026-12-31", gs);
eq(chk.unassigned.map((r) => r.googleId), ["locations/1/reviews/r2"], "集計の確認の担当者未確定にショールームの口コミを数えない");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  -", f);
  process.exit(1);
}
