/**
 * お客様のご要望 2026-12-17 夜 (KPI のインセンティブ・クレーム・手直し・Google 口コミ)
 *   node scripts/tests/kpi-import/requests-1219.test.mjs   (npm run test:kpi-import)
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
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-kpi-1219-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "kpi-1219-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-kpi-1219",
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

const I = await imp("lib/incentive.ts");
const KS = await imp("lib/kpi-settings.ts");
const LV = await imp("lib/hr/leave.ts");
const LI = await imp("lib/hr/leave-import.ts");
const LB = await imp("lib/hr/leave-import-batch.ts");
const HA = await imp("lib/hr/apply.ts");

const FY = { from: "2025-12-01", to: "2026-11-30" };
const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" },
];
const mk = (id, name, storeId, role = "store_staff", extra = {}) => ({ id, name, kana: "", email: `${id}@x.jp`, role, storeId, title: "", active: true, ...extra });

section("1. ②③ の MVP は累計点数・口コミの MVP は累計件数で順位・賞金 (ランキングと同じ基準。お客様のご指示 2026-12-19)");
{
  const users = [mk("u_many", "架空 多数", "koshi"), mk("u_few", "架空 少数", "koshi"), mk("u_c", "架空 写真", "chuo"), mk("u_d", "架空 件数", "chuo")];
  let seq = 0;
  const card = (sales, craft, score) => ({ id: `sv${++seq}`, storeId: "koshi", postcardNo: String(14000 + seq), source: "manual", receivedAt: "2026-03-10T00:00:00Z", answeredOn: "2026-03-10", salesUserId: sales, deliveryUserIds: [craft], salesScore: score, craftsmanScore: score, phoneScore: 5, finishScore: 5 });
  // 多数: 10 枚 × 4 点 = 累計 40 点 (平均 4.0) / 少数: 2 枚 × 5 点 = 累計 10 点 (平均 5.0)
  const surveys = [...Array.from({ length: 10 }, () => card("u_many", "u_many", 4)), card("u_few", "u_few", 5), card("u_few", "u_few", 5)];
  const review = (userId, n, points) => Array.from({ length: n }, (_, i) => ({ id: `rv_${userId}_${i}`, postedOn: "2026-04-10", storeId: "chuo", userId, points, createdBy: "x", createdAt: "x", updatedAt: "x" }));
  // 口コミ: 写真 = 3 件 × 3 点 = 9 点 / 件数 = 4 件 × 1 点 = 4 点
  const db = { orders: [], customers: [], surveys, qualityIssues: [], reviews: [...review("u_c", 3, 3), ...review("u_d", 4, 1)], users, stores, settings: [] };
  const s = KS.kpiSettings(db);
  const r = I.computeIncentives(db, FY, s);
  const p = (id) => r.people.find((x) => x.userId === id);
  const line = (id, key) => p(id)?.lines.find((l) => l.key === key);
  eq(line("u_many", "salesMvp")?.yen, s.incentive.mvp.sales[0], "② MVP 1 位は累計 40 点の社員 (平均 4.0 でも)");
  eq(line("u_few", "salesMvp")?.yen, s.incentive.mvp.sales[1] ?? 0, "平均 5.0 でも累計 10 点の社員は 2 位");
  eq(line("u_many", "craftMvp")?.yen, s.incentive.mvp.craftsman[0], "③ MVP も累計点数");
  ok(/累計 40 点 · 1 位/.test(line("u_many", "salesMvp")?.note ?? ""), `MVP の説明に累計点数と順位 (${line("u_many", "salesMvp")?.note})`);
  // 口コミ MVP は年間の累計口コミ件数 (ポイントの合計ではない。お客様のご指示 2026-12-19 の訂正)
  eq(line("u_d", "reviewMvp")?.yen, s.incentive.mvp.reviews[0], "口コミ MVP 1 位は累計 4 件 (4 点) の社員 (ポイントの多い 3 件・9 点の社員ではない)");
  eq(line("u_c", "reviewMvp")?.yen, s.incentive.mvp.reviews[1] ?? 0, "口コミ 3 件・9 点の社員は 2 位");
  ok(/累計 4 件 \(4 点\) · 1 位/.test(line("u_d", "reviewMvp")?.note ?? ""), `口コミ MVP の説明に件数と順位 (${line("u_d", "reviewMvp")?.note})`);
  eq(r.rankings.find((k) => k.key === "reviews").rows.map((x) => [x.userId, x.points]), [["u_d", 4], ["u_c", 3]], "口コミのランキングも件数の順");
  // ランキングと MVP の順位が同じ
  for (const k of r.rankings) {
    const key = { sales: "salesMvp", craft: "craftMvp", reviews: "reviewMvp" }[k.key];
    for (const row of k.rows) ok(new RegExp(`· ${row.rank} 位`).test(line(row.userId, key)?.note ?? ""), `${k.label}: ランキング ${row.rank} 位 = MVP ${row.rank} 位 (${row.userId})`);
  }
  eq(r.rankings.find((k) => k.key === "sales").rows.map((x) => x.userId), ["u_many", "u_few"], "② のランキングも累計点数の順");
}

section("2. キャスタイムの CSV の入社日 → 雇い入れ日 → インセンティブの月割り");
{
  const users = [mk("u_old", "架空 古参", "koshi"), mk("u_may", "架空 五月", "chuo")];
  const csv = "﻿ユーザー名,入社日,一日所定労働時間,有休消化日数,出勤日数\n架空 古参,1995.2.16,8,1,20\n架空 五月,2026.5.21,8,0,18\n";
  const tables = LB.tablesOfFile("キャスタイム_20261202_1425.csv", new TextEncoder().encode(csv));
  const db = { orders: [], customers: [], surveys: [], qualityIssues: [], reviews: [], users, stores, settings: [], leaveRequests: [], leaveGrants: [], holidays: [], holidayWorks: [], auditLogs: [] };
  const plan = LI.planLeaveImport(db, tables, "2026-12-19");
  const got = plan.balances.filter((b) => b.user && b.hiredOn).map((b) => [b.user.id, b.hiredOn]);
  eq(got, [["u_old", "1995-02-16"], ["u_may", "2026-05-21"]], "CSV の「入社日」(1995.2.16 の書き方) を社員ごとに読める");
  const actor = { id: "system", name: "システム", role: "admin", storeId: "hq", active: true };
  for (const [id, d] of got) HA.setHireDate(db, actor, id, d);
  eq(LV.leaveProfile(db, users[1]).hiredOn, "2026-05-21", "雇い入れ日 (有給の設定) に入る");
  eq(LV.leaveProfile(db, users[1]).baseDate, "2026-11-21", "有給の基準日は入社の 6 か月後 (付与は作らない)");
  ok(!db.leaveGrants.length, "有給の付与は作らない");
  const s = KS.kpiSettings(db);
  const r = I.computeIncentives({ ...db, surveys: [{ id: "x1", storeId: "chuo", postcardNo: "1", source: "manual", receivedAt: "2026-08-10T00:00:00Z", answeredOn: "2026-08-10", salesUserId: "u_may", deliveryUserIds: ["u_may"], salesScore: 5, craftsmanScore: 5, phoneScore: 5, finishScore: 5 }] }, FY, s);
  const m = r.people.find((x) => x.userId === "u_may");
  ok(m && m.hire.monthIndex === 7 && m.hire.months === 7 && m.hire.eligible, "2026/5/21 入社 → 11 月の締めで 7 か月目 → 7 か月分を支給");
  const old = r.people.find((x) => x.userId === "u_old");
  ok(!old || !old.hire.prorated, "年度より前の入社は月割りしない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
