/**
 * お客様のご回答 2026-12-10 (■1〜■4) のテスト
 *   node scripts/tests/kpi-import/requests-1210.test.mjs   (npm run test:kpi-import)
 * 1. 月間人日: 納品ベース・所属人員 (店舗の職人だけ)・営業日 + 休日出勤・連続 7 営業日以上の休みだけ差し引く
 * 2. 月次の手当: 目安の人日で自動のクリア (総残業代を入れるまで支給しない)・支給する勤務表の月 (遅れて支給)
 * 3. 勤務表の月次の手当: 前月の分 + 遅らせた月の分を、その店舗の職人に
 * 4. 予定表の店舗 (本部に所属する社員だけの予定は本部の予定表だけ)
 * 5. ポスティングの KPI (週 = 月〜日・集計日 = 配った日・個人のお客様・店舗別 / 担当者別・目標の履歴)
 * 6. 販促の商品の KPI (1 物件に 2 種類 = それぞれ 1 件・物件件数は 1 件)・Excel
 * 7. 画面の操作 (Server Action): ポスティングの目標の保存・取消し (権限)、月次の手当の支給月
 * 8. 開発担当の手直し (data-fix の manday-allowance・posting-targets)
 * データはすべて架空 (一時フォルダーの JSON)。外部への送信の設定は消す
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-1210-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "requests-1210-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-1210",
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

const KS = await imp("lib/kpi-settings.ts");
const KM = await imp("lib/kpi-monthly.ts");
const IM = await imp("lib/hr/incentive-month.ts");
const SV = await imp("lib/schedule-view.ts");
const PK = await imp("lib/posting-kpi.ts");
const PKX = await imp("lib/posting-kpi-xlsx.ts");
const PP = await imp("lib/ops-reports/promo-products.ts");
const XW = await imp("lib/xlsx-write.ts");

const stores = ["koshi", "chuo", "nishi", "tamana"].map((id) => ({ id, name: `${id}店`, shortName: id, kind: "store" })).concat([{ id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" }]);
const now = "2031-03-01T00:00:00.000Z";
let seq = 0;
const ev = (x) => ({ id: `ev${++seq}`, title: "予定", kind: "delivery", storeId: "koshi", assigneeIds: [], source: "manual", createdAt: now, createdBy: "kadm", ...x });
const leave = (userId, dates, x = {}) => ({ id: `lv${++seq}`, number: `LV-${seq}`, userId, storeId: "koshi", leaveType: "paid", date: dates[0], slot: "day", dates, days: dates.length, status: "approved", createdAt: now, createdBy: userId, ...x });
const hwork = (userId, date, x = {}) => ({ id: `hw${++seq}`, userId, storeId: "koshi", kind: "work", date, slot: "day", days: 1, createdBy: userId, createdAt: now, ...x });

const users = [
  { id: "k1", name: "職人一", storeId: "koshi", role: "store_staff", active: true },
  { id: "k2", name: "職人二", storeId: "koshi", role: "store_manager", active: true },
  { id: "kadm", name: "社長", storeId: "koshi", role: "admin", active: true },
  { id: "kpart", name: "パート", storeId: "koshi", role: "store_staff", active: true },
  { id: "kclerk", name: "事務", storeId: "koshi", role: "store_staff", active: true },
  { id: "kold", name: "退職", storeId: "koshi", role: "store_staff", active: false },
  { id: "c1", name: "中央職人", storeId: "chuo", role: "store_staff", active: true },
  { id: "hq1", name: "本部担当", storeId: "hq", role: "admin", active: true },
];
const baseDb = () => ({
  stores,
  users,
  settings: [
    { id: "attendance_settings", value: { profiles: { kpart: { category: "part" } } } },
    { id: "kpi", value: { clerkUserIds: ["kclerk"] } },
  ],
  // 休業日: 3/2・3/9・3/16 (日曜) と 3/20 (祝日)。登録の最後 (3/20) より後は日曜だけ休み
  holidays: ["2031-03-02", "2031-03-09", "2031-03-16", "2031-03-20"].map((date, i) => ({ id: `h${i}`, date, label: "休み" })),
  schedule: [
    ev({ date: "2031-03-05", title: "A様 畳 表替え6" }),
    ev({ date: "2031-03-12", title: "B様 畳 表替え10" }),
    ev({ date: "2031-03-13", title: "C様 襖 張替4" }),
    ev({ date: "2031-03-14", title: "D様 障子 張替4" }),
    ev({ date: "2031-03-15", kind: "pickup", title: "E様 畳 表替え8" }),
    ev({ date: "2031-04-01", title: "F様 畳 表替え6" }),
    ev({ date: "2031-03-06", storeId: "chuo", title: "G様 畳 表替え150" }),
    ev({ date: "2031-03-07", storeId: "chuo", title: "H様 畳 表替え150" }),
  ],
  orders: [],
  quotes: [],
  inquiries: [],
  customers: [],
  jobSpecs: [],
  products: [],
  workReportDays: [],
  reviews: [],
  holidayWorks: [
    hwork("k1", "2031-03-09"),
    hwork("k1", "2031-03-20", { slot: "am", days: 0.5 }),
    hwork("k2", "2031-03-11"),
    hwork("k1", "2031-03-23", { kind: "opening" }),
  ],
  leaveRequests: [
    // 職人二: 3/24〜4/2 の営業日を続けて (3/30 は日曜) = 9 日 → 3 月の 7 日を差し引く
    leave("k2", ["2031-03-24", "2031-03-25", "2031-03-26", "2031-03-27", "2031-03-28", "2031-03-29", "2031-03-31", "2031-04-01", "2031-04-02"]),
    // 職人一: 6 日だけ (3/3〜3/8) → 差し引かない
    leave("k1", ["2031-03-03", "2031-03-04", "2031-03-05", "2031-03-06", "2031-03-07", "2031-03-08"]),
    leave("k1", ["2031-03-10", "2031-03-11", "2031-03-12", "2031-03-13", "2031-03-14", "2031-03-15", "2031-03-17", "2031-03-18"], { status: "rejected" }),
    leave("k1", ["2031-03-21"], { slot: "am", days: 0.5 }),
  ],
});

/* ================================================================== */
section("1. 月間人日 (納品ベース・所属人員・営業日 + 休日出勤・連続 7 営業日以上の休み)");
{
  const db = baseDb();
  const s = KS.kpiSettings(db);
  eq(s.clerkUserIds, ["kclerk"], "事務担当 (KPI の設定)");
  eq(KM.manDayMembers(db, "koshi", s.clerkUserIds).map((m) => m.id), ["k1", "k2"], "所属人員 = 店舗の職人 (役員・パート・事務・退職・本部は入れない)");
  const f = KM.manDayFacts(db, "koshi", "2031-03", s.clerkUserIds);
  eq([f.tatami, f.fusumaWeighted, f.sheets], [16, 6, 22], "枚数 = 納品だけ (畳 6 + 10・襖 4 + 障子 4 × 0.5。引取・翌月・ほかの店舗は数えない)");
  eq(f.businessDays, 25, "営業日 = 31 日 − 休業日 6 日 (登録の 4 日 + 登録より後の日曜 3/23・3/30)");
  const m1 = f.members.find((m) => m.userId === "k1");
  const m2 = f.members.find((m) => m.userId === "k2");
  eq([m1.holidayWork, m1.longLeave, m1.manDays], [1.5, 0, 26.5], "職人一: 休日出勤 1.5 日 (休業日の終日 + 半日。営業日の出勤・繰越は数えない)・6 日の休みは差し引かない");
  eq([m2.holidayWork, m2.longLeave, m2.manDays], [0, 7, 18], "職人二: 連続 9 営業日の休みのうち 3 月の 7 日を差し引く (月をまたいでも続きとして数える)");
  eq([f.manDays, f.value], [44.5, 0.5], "人日 = 26.5 + 18、人日の値 = 22 ÷ 44.5");
  ok(/納品: 畳 16 \+ 襖類 \(係数後\) 6 = 22 枚 ÷ 人日 44\.5 \(2 人 × 営業日 25 日 \+ 休日出勤 1\.5 日 − 連続 7 営業日以上の休み 7 日\)/.test(KM.manDayNote(f)), "内訳の文");
  const c = KM.manDayFacts(db, "chuo", "2031-03", s.clerkUserIds);
  eq([c.members.length, c.sheets, c.manDays, c.value], [1, 300, 25, 12], "中央店: 1 人・300 枚 ÷ 25 人日 = 12");
  eq(KM.manDayFacts(db, "nishi", "2031-03").value, null, "職人のいない店舗は計算しない (null)");
}

/* ================================================================== */
section("2. 月次の手当 (自動のクリア・総残業代・支給する勤務表の月)");
{
  const db = baseDb();
  const s = KS.kpiSettings(db);
  let rows = KM.monthlyAllowances(db, 2031, s, { today: "2031-04-10", officePeople: 1 });
  const row = (u, m) => rows.find((x) => x.unit === u && x.month === m);
  eq([row("koshi", "2031-03").auto, row("koshi", "2031-03").cleared, row("koshi", "2031-03").clearedBy, row("koshi", "2031-03").people, row("koshi", "2031-03").payMonth], [0.5, false, "auto", 2, "2031-04"], "合志店 3 月: 目安 0.5 < 11 → 未達・人数 = 所属人員 2・支給は翌月の勤務表");
  eq([row("chuo", "2031-03").cleared, row("chuo", "2031-03").needsOvertime, row("chuo", "2031-03").perPerson], [true, true, 0], "中央店 3 月: 目安 12 ≥ 11 → クリア。ただし総残業代を入れるまで支給しない");
  db.settings.push({ id: "incentive_2031", value: { monthly: { "chuo|2031-03": { overtime: 5000 }, "koshi|2031-02": { cleared: true, people: 2, overtime: 0, payMonth: "2031-04", note: "遅れて支給" } } } });
  rows = KM.monthlyAllowances(db, 2031, s, { today: "2031-04-10", officePeople: 1 });
  eq([row("chuo", "2031-03").needsOvertime, row("chuo", "2031-03").perPerson, row("chuo", "2031-03").clearedBy], [false, 20000, "auto"], "総残業代 5,000 円を入れる → (2.5 万 × 1 − 5,000) ÷ 1");
  eq([row("koshi", "2031-02").clearedBy, row("koshi", "2031-02").perPerson, row("koshi", "2031-02").payMonth, row("koshi", "2031-02").payMonthSet], ["manual", 25000, "2031-04", true], "合志店 2 月: クリアの印・総残業代 0 → 2.5 万円、支給は 4 月の勤務表 (遅れて支給)");
  eq(KM.monthlyAllowances(db, 2031, s, { today: "2031-04-10", officePeople: 1, months: ["2031-03"] }).map((r) => r.month).filter((m, i, a) => a.indexOf(m) === i), ["2031-03"], "months = 要る月だけ計算する");
  eq([KM.validPayMonth("2031-02", "2031-03"), KM.validPayMonth("2031-02", "2031-02"), KM.validPayMonth("2031-02", "2032-02"), KM.validPayMonth("2031-02", "2032-03"), KM.validPayMonth("2031-02", "2031-3")], [true, false, true, false, false], "支給する勤務表の月 = その月より後・12 か月以内");
  const changes = KM.monthlyEntryChanges(stores, { "koshi|2031-02": { cleared: true } }, { "koshi|2031-02": { cleared: true, payMonth: "2031-04" }, "chuo|2031-03": { overtime: 0 } });
  eq(changes.map((c) => c.field), ["chuo 2031-03", "koshi 2031-02"], "変更履歴の項目 (店舗 月)");
  eq(changes.find((c) => c.field === "koshi 2031-02").after, "クリア・2031年4月の勤務表で支給", "変更履歴の値の文");
}

/* ================================================================== */
section("3. 勤務表の月次の手当 (前月の分 + 遅らせた月の分)");
{
  const db = baseDb();
  db.settings.push({ id: "incentive_2031", value: { monthly: { "chuo|2031-03": { overtime: 5000 }, "koshi|2031-02": { cleared: true, people: 2, overtime: 0, payMonth: "2031-04" }, "koshi|2031-03": { cleared: true, people: 2, overtime: 0 } } } });
  const staff = users.filter((u) => u.active);
  const apr = IM.monthIncentives(db, "2031-04", staff, "2031-04-25");
  const yenOf = (id) => apr.persons.get(id)?.items.filter((i) => i.key === "manDay").map((i) => i.yen) ?? [];
  eq([yenOf("k1"), yenOf("k2"), yenOf("c1")], [[25000, 25000], [25000, 25000], [20000]], "4 月の勤務表: 合志店の職人に 2 月分 (遅れて支給) と 3 月分、中央店の職人に 3 月分");
  eq([yenOf("kadm"), yenOf("kpart"), yenOf("kclerk"), yenOf("hq1")], [[], [], [], []], "役員・パート・事務・本部の社員には付けない");
  ok(apr.persons.get("k1").items.some((i) => /月間人日の手当 2月 \(1 人あたり・遅れて支給\)/.test(i.detail)), "遅れて支給した月が分かる");
  eq([apr.persons.get("k1").cash, apr.ranges.allowance], [50000, "2月・3月分"], "現金で 5 万円・何月分か");
  const mar = IM.monthIncentives(db, "2031-03", staff, "2031-03-25");
  eq(mar.persons.get("k1").items.filter((i) => i.key === "manDay").length, 0, "3 月の勤務表には 2 月分を入れない (4 月に遅らせた)");
  ok(mar.notes.some((n) => /2月分の月次の手当は、2031年4月の勤務表で支給します/.test(n)), "遅らせたことを勤務表の注意に書く");
  const noOt = baseDb();
  const apr2 = IM.monthIncentives(noOt, "2031-04", staff, "2031-04-25");
  eq(apr2.persons.get("c1").items.length, 0, "総残業代の入っていない自動のクリアは支給しない");
  ok(apr2.notes.some((n) => /chuoの 3月の月間人日は基準以上ですが、総残業代が入っていない/.test(n)), "総残業代を入れるよう注意に書く");
}

/* ================================================================== */
section("4. 予定表の店舗 (本部に所属する社員の予定)");
{
  const db = {
    stores,
    users,
    quotes: [{ id: "q1", estimatorId: "hq1" }, { id: "q2", estimatorId: "k1" }],
    orders: [{ id: "o1", quoteId: "q1" }],
    inquiries: [{ id: "i1", assignedUserId: "hq1" }, { id: "i2", quoteId: "q2" }],
  };
  const v = SV.scheduleViewIndex(db);
  eq([v.hqId, [...v.hqUsers]], ["hq", ["hq1"]], "本部の社員 = 本部に所属する有効な社員");
  const at = (x) => v.storesOf({ storeId: "koshi", assigneeIds: [], kind: "survey", ...x });
  eq(at({ assigneeIds: ["hq1"] }), ["hq"], "本部の社員だけの予定 → 本部の予定表だけ");
  eq(at({ assigneeIds: ["hq1", "k1"] }), ["koshi", "hq"], "店舗の社員と一緒 → 店舗と本部の両方");
  eq(at({ assigneeIds: ["k1"] }), ["koshi"], "店舗の社員だけ → 店舗");
  eq(at({ quoteId: "q1" }), ["hq"], "担当者のいない見積の予定で、見積担当が本部の社員 → 本部");
  eq(at({ orderId: "o1" }), ["hq"], "受注の見積の見積担当でも決める");
  eq(at({ inquiryId: "i1" }), ["hq"], "問い合わせの担当でも決める");
  eq(at({ inquiryId: "i2" }), ["koshi"], "見積担当が店舗の社員 → 店舗");
  eq(at({ kind: "delivery", quoteId: "q1" }), ["koshi"], "引取・納品などは担当者がいなければ店舗のまま (施工は施工エリアの店舗)");
  eq(at({ companyWide: true, assigneeIds: ["hq1"] }), ["koshi"], "全社共通の予定は振り分けない");
  ok(v.onStore({ storeId: "koshi", assigneeIds: ["hq1"], kind: "visit" }, "hq") && !v.onStore({ storeId: "koshi", assigneeIds: ["hq1"], kind: "visit" }, "koshi"), "onStore");
  eq(v.primaryOf({ storeId: "koshi", assigneeIds: ["hq1", "k1"], kind: "pickup" }), "koshi", "主の店舗 = 先頭 (両方のときは店舗)");
  const noHq = SV.scheduleViewIndex({ ...db, users: users.filter((u) => u.id !== "hq1") });
  eq(noHq.storesOf({ storeId: "koshi", assigneeIds: ["k1"], kind: "survey" }), ["koshi"], "本部の社員がいなければ今までどおり");
}

/* ================================================================== */
section("5. ポスティングの KPI");
{
  const order = (id, x) => ({ id, number: `OR-${id}`, customerId: "ci", storeId: "koshi", status: "completed", total: 1, createdAt: now, updatedAt: now, createdBy: "k1", workerIds: [], ...x });
  const posting = (entries, x = {}) => ({ status: entries ? "done" : "none", entries: entries ?? [], updatedAt: "2031-03-04T01:00:00.000Z", updatedBy: "k1", ...x });
  const ws = (x) => ({ survey: [], pickup: [], delivery: [], install: [], confirmedAt: now, ...x });
  const db = {
    stores,
    users,
    customers: [{ id: "ci", name: "個人 太郎", type: "individual" }, { id: "cc", name: "株式会社テスト", type: "corporate" }],
    quotes: [],
    inquiries: [],
    settings: [],
    schedule: [
      ev({ kind: "pickup", date: "2031-03-05", orderId: "o2", assigneeIds: ["k2"] }),
      ev({ kind: "survey", date: "2031-03-01", orderId: "o4", storeId: "chuo", assigneeIds: ["hq1"] }),
      ev({ kind: "pickup", date: "2031-03-06", orderId: "o9", assigneeIds: ["k1"] }),
      ev({ kind: "pickup", date: "2031-03-06", orderId: "o10", assigneeIds: ["k1"], storeId: "koshi" }),
    ],
    orders: [
      order("o1", { posting: posting([{ userId: "k1", count: 40 }, { userId: "hq1", count: 20 }], { date: "2031-03-04" }), workStaff: ws({ survey: ["hq1"], pickup: ["k1"], delivery: ["k2"] }) }),
      order("o2", { posting: posting(null, { date: "2031-03-06" }) }),
      order("o3", { customerId: "cc", posting: posting([{ userId: "k1", count: 100 }], { date: "2031-03-05" }) }),
      order("o4", { storeId: "chuo", salesDate: "2031-03-07", posting: posting([{ userId: "c1", count: 30 }]) }),
      order("o5", { status: "cancelled", posting: posting([{ userId: "k1", count: 99 }], { date: "2031-03-05" }) }),
      order("o6", { deleted: { at: now, by: "kadm", reason: "x" }, posting: posting([{ userId: "k1", count: 99 }], { date: "2031-03-05" }) }),
      order("o7", { storeId: "chuo", posting: posting([{ userId: "c1", count: 10 }], { date: "2031-02-26" }) }),
      // 配った日・売上日がない → 入力した日 (日本時間。UTC 20:00 = 翌日 5:00 の日曜) で数える
      order("o8", { posting: posting([{ userId: "k1", count: 50 }], { updatedAt: "2031-03-08T20:00:00.000Z" }), workStaff: ws({ pickup: ["k1"] }) }),
      order("o9", {}),
      order("o10", { source: "import" }),
    ],
  };
  eq(PK.postingWeek("2031-03-06"), { from: "2031-03-03", to: "2031-03-09" }, "週 = 月曜〜日曜");
  eq(PK.postingWeek("2031-03-09"), { from: "2031-03-03", to: "2031-03-09" }, "日曜はその週の最後の日");
  eq(PK.defaultPostingWeek("2031-03-12"), { from: "2031-03-03", to: "2031-03-09" }, "会議で見る既定の週 = 先週");
  eq(PK.postingDateOf({ posting: { date: undefined, updatedAt: "2031-03-08T20:00:00.000Z" } }), "2031-03-09", "集計日: 配った日 → 売上日 → 入力した日 (日本時間)");
  const list = PK.postingProperties(db, "2031-03-03", "2031-03-09");
  eq(list.map((p) => p.orderId), ["o1", "o2", "o4", "o8"], "週の物件 = 個人のお客様の受注 (法人・取消・削除・ほかの週は数えない)");
  eq(list.map((p) => p.sheets), [60, 0, 30, 50], "配布枚数 (配れなかった物件は 0)");
  eq(list.map((p) => p.visitors), [["hq1", "k1"], ["k2"], ["hq1"], ["k1"]], "引取・現地見積に行った人 (確定した作業の担当、なければ予定の担当者)");
  eq(PK.cleanTarget("４.５枚"), 4.5, "目標の値 (全角・「枚」)");
  eq([PK.cleanTarget("0"), PK.cleanTarget("abc"), PK.cleanTarget(101)], [undefined, undefined, undefined], "0・数でない・100 より大きい値は使わない");

  // 目標 (適用を始める週の履歴)
  const set = { stores: {}, users: {} };
  const done = PK.applyPostingTargetChanges(set, [{ kind: "store", id: "koshi", value: 4 }, { kind: "store", id: "chuo", value: 2 }, { kind: "user", id: "hq1", value: 3 }], "2031-03-05", "kadm", now);
  eq([done.length, set.stores.koshi[0].from], [3, "2031-03-03"], "使い始める週 = 選んだ日の週の月曜");
  eq(PK.applyPostingTargetChanges(set, [{ kind: "store", id: "koshi", value: 4 }], "2031-03-03", "kadm", now).length, 0, "同じ値は書かない");
  PK.applyPostingTargetChanges(set, [{ kind: "store", id: "koshi", value: 5 }], "2031-03-10", "kadm", now);
  eq([PK.targetOn(set.stores.koshi, "2031-02-24"), PK.targetOn(set.stores.koshi, "2031-03-03"), PK.targetOn(set.stores.koshi, "2031-03-10")], [undefined, 4, 5], "前の週は目標なし・変えた週から新しい目標 (前の週の判定は変わらない)");
  PK.applyPostingTargetChanges(set, [{ kind: "store", id: "chuo", value: null }], "2031-03-17", "kadm", now);
  eq(PK.targetOn(set.stores.chuo, "2031-03-17"), undefined, "目標なしにした週から目標なし");
  ok(PK.removePostingTargetEntry(set, "store", "koshi", "2031-03-10") && PK.targetOn(set.stores.koshi, "2031-03-10") === 4, "変更の取消し → 前の目標に戻る");
  const t = PK.resolveTargets(set, "2031-03-03");
  eq(t, { stores: { koshi: 4, chuo: 2 }, users: { hq1: 3 } }, "その週に使う目標");

  const st = PK.storePostingStats(list, ["koshi", "chuo", "nishi", "tamana"], t);
  const row = (id) => st.find((r) => r.storeId === id);
  eq([row("koshi").properties, row("koshi").notPosted, row("koshi").sheets, row("koshi").avg], [3, 1, 110, 36.7], "合志店: 3 物件 (うち配れず 1)・110 枚・1 物件あたり 36.7");
  eq([row("koshi").target, row("koshi").achieved, row("koshi").rate], [4, true, 918], "目標 4 枚 → 達成 (達成率)");
  eq([row("chuo").avg, row("chuo").achieved], [30, true], "中央店");
  eq([row("nishi").properties, row("nishi").avg, row("nishi").achieved], [0, null, undefined], "物件のない店舗は平均なし (判定しない)");
  eq([row("all").properties, row("all").sheets, row("all").avg, row("all").target], [4, 140, 35, undefined], "全店 (目標なし)");
  const staffRows = PK.staffPostingStats(list, t);
  const sr = (id) => staffRows.find((r) => r.userId === id);
  eq([sr("hq1").properties, sr("hq1").sheets, sr("hq1").avg, sr("hq1").target, sr("hq1").achieved], [2, 20, 10, 3, true], "本部の担当: 現地見積の 2 物件・配った 20 枚 → 平均 10・個人の目標 3 → 達成");
  eq([sr("k1").properties, sr("k1").sheets, sr("k1").avg, sr("k1").target], [2, 90, 45, undefined], "職人一: 引取の 2 物件・90 枚 (個人の目標なし = 店舗で判断)");
  eq([sr("k2").properties, sr("k2").sheets, sr("k2").avg], [1, 0, 0], "職人二: 引取に行った物件 1・配った枚数 0");
  eq([sr("c1").properties, sr("c1").sheets, sr("c1").avg], [0, 30, null], "配っただけの人 (引取・現地見積なし) は物件 0・平均なし");
  eq(PK.postingMissing(db, "2031-03-03", "2031-03-09").map((m) => m.orderId), ["o9"], "引取があってポスティングが未入力の物件 (移行した受注は除く)");

  db.settings.push({ id: "posting_kpi", value: { ...set } });
  const r = PK.postingKpiReport(db, "2031-03-06", { weeks: 3 });
  eq([r.from, r.to, r.prevFrom, r.prevTo], ["2031-03-03", "2031-03-09", "2031-02-24", "2031-03-02"], "週と前週");
  eq(r.stores.map((x) => x.storeId), ["koshi", "chuo", "nishi", "tamana", "all"], "店舗の並び (本部は物件がなければ出さない・全店が最後)");
  eq(r.prevStores.find((x) => x.storeId === "chuo").sheets, 10, "前週の集計");
  eq(r.trend.map((w) => [w.from, w.stores.find((x) => x.storeId === "all").properties]), [["2031-02-17", 0], ["2031-02-24", 1], ["2031-03-03", 4]], "週ごとの推移");
  eq(r.trend[2].stores.find((x) => x.storeId === "koshi").target, 4, "推移もその週の目標で判定");
  const names = { store: (id) => id, user: (id) => id, userStore: () => "", customerVisible: (sid) => sid !== "chuo" };
  const sheets = PKX.postingKpiSheets(r, names, "2031-03-12");
  eq(sheets.map((x) => x.name), ["全店舗の比較", "担当者別", "推移", "物件の明細"], "Excel のシート");
  const detail = sheets[3].rows.map((x) => x.map((c) => (c && typeof c === "object" ? c.v : c)));
  ok(detail.some((x) => x.includes("(閲覧の範囲外)")) && detail.some((x) => x.includes("個人 太郎")), "見られない店舗のお客様の名前は出さない");
  const buf = XW.writeXlsx(sheets);
  ok(buf.length > 1000 && buf.subarray(0, 2).toString() === "PK", "Excel のファイルを作れる");
}

/* ================================================================== */
section("6. 販促の商品の KPI (1 物件に 2 種類 = それぞれ 1 件・物件件数は 1 件)");
{
  const s = PP.promoKpiSettings({ settings: [] });
  const item = (cat, product, qty, amount) => ({ cat, product, qty, unitPrice: qty ? amount / qty : 0, amount });
  const fact = (id, salesDate, items) => ({ id, storeId: "koshi", salesDate, customerId: "c_i", status: "paid", items });
  const facts = [
    fact("m1", "2031-07-05", [item("tatami", "畳 きずな", 6, 66000), item("tatami", "畳 なごみ", 4, 36000), item("tatami", "畳 きずな", 2, 22000), item("tatami", "畳 ヘリ無し新調", 2, 44000), item("fusuma", "襖 しずか 片面", 2, 11000), item("fusuma", "襖 のぞみ 両面", 2, 22000)]),
    fact("m2", "2031-07-06", [item("tatami", "畳 きずな", 6, 66000)]),
    fact("m3", "2031-07-07", [item("fusuma", "襖 しずか 片面", 4, 22000), item("fusuma", "襖 引き手交換", 2, 2200)]),
    fact("m4", "2031-07-08", [item("tatami", "畳 防虫加工", 6, 13200)]),
  ];
  const k = PP.productKpis(facts, new Map([["c_i", { type: "individual" }]]), ["koshi"], PP.promoFyMonths(2031, 7), s);
  const jul = k[0].months[0];
  eq(jul.omote, { きずな: 2, なごみ: 1, 全ヘリ無し: 1 }, "畳表: 1 物件にきずな・なごみ・ヘリ無しがあれば、それぞれ 1 件 (同じ種類の 2 行は 1 件)");
  eq(jul.omoteOrders, 2, "畳表の物件件数は 1 物件 1 件 (付属だけの物件は数えない)");
  eq([jul.fusuma, jul.fusumaOrders], [{ しずか系: 2, のぞみ系: 1 }, 2], "襖紙も同じ (引手だけの明細は種類にしない)");
  eq([k[0].total.omoteOrders, k[0].total.omote.きずな], [2, 2], "累計にも物件件数");
  const RP = await imp("lib/ops-reports/promo-report.ts");
  eq(RP.mixCols(["なごみ", "きずな"], { きずな: 1, 特注: 2 }), ["なごみ", "きずな", "特注"], "設定にない種類の列も出す");
  eq([RP.pctText(1, 2), RP.pctText(1, 0)], ["50.0%", "-"], "比率 = 種類の件数 ÷ 物件件数");
}

/* ================================================================== */
section("7. 画面の操作 (Server Action)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const postingActions = await imp("lib/actions/posting-kpi.ts");
  const kpiActions = await imp("lib/actions/kpi.ts");
  const admin = db().users.find((u) => u.role === "admin" && u.active);
  const hqStaff = db().users.find((u) => u.role === "hq_staff" && u.active);
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active);
  const staff = db().users.find((u) => u.role === "store_staff" && u.active);
  const other = db().stores.find((s) => s.kind === "store" && s.id !== mgr.storeId);
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      await fn();
      return { msg: null, err: null };
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { path: u.pathname, hash: u.hash, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  }
  const form = (obj, multi = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
    for (const [k, list] of Object.entries(multi)) for (const v of list) fd.append(k, String(v));
    return fd;
  };
  const target = () => PK.resolveTargets(PK.readPostingTargetSet(db()), "2031-03-03");
  let r = await act(mgr, () => postingActions.savePostingTargets(form({ from: "2031-03-05", [`st_${mgr.storeId}`]: "4", returnTo: "/kpi/posting?week=2031-03-03" }, { stores: [mgr.storeId] })));
  ok(r.msg && /2031\/03\/03 の週から/.test(r.msg) && target().stores[mgr.storeId] === 4, "店長は自店舗の目標を保存できる (選んだ日の週の月曜から)");
  r = await act(mgr, () => postingActions.savePostingTargets(form({ from: "2031-03-05", [`st_${other.id}`]: "2" }, { stores: [other.id] })));
  ok(r.err && /権限/.test(r.err) && target().stores[other.id] === undefined, "店長はほかの店舗の目標を変えられない");
  r = await act(mgr, () => postingActions.savePostingTargets(form({ from: "2031-03-05", newUser: staff.id, newUserTarget: "3" })));
  ok(r.err && /個人の目標/.test(r.err), "店長は個人の目標を変えられない");
  r = await act(staff, () => postingActions.savePostingTargets(form({ from: "2031-03-05", [`st_${staff.storeId}`]: "9" }, { stores: [staff.storeId] })));
  ok(r.err && /権限/.test(r.err), "店舗スタッフは目標を変えられない");
  r = await act(hqStaff, () => postingActions.savePostingTargets(form({ from: "2031-03-03", [`st_${other.id}`]: "7", newUser: admin.id, newUserTarget: "３" }, { stores: [other.id] })));
  ok(r.msg && target().stores[other.id] === 7 && target().users[admin.id] === 3, "本部スタッフはすべての店舗の目標と個人の目標を保存できる");
  r = await act(hqStaff, () => postingActions.savePostingTargets(form({ from: "2031-03-03", [`st_${other.id}`]: "abc" }, { stores: [other.id] })));
  ok(r.err && /0 より大きい数/.test(r.err) && target().stores[other.id] === 7, "数でない目標は断る (保存しない)");
  r = await act(hqStaff, () => postingActions.savePostingTargets(form({ from: "2031-03-03", [`st_${other.id}`]: "7" }, { stores: [other.id] })));
  ok(r.msg && /変わっていません/.test(r.msg), "同じ値は保存しない");
  const log = db().auditLogs.filter((l) => l.entityId === "posting_kpi");
  ok(log.length === 2 && log.every((l) => l.changes?.length) && log.some((l) => l.changes.some((c) => /個人の目標/.test(c.field) && c.after === "3 枚")), "変更履歴 (変更前・変更後)");
  r = await act(admin, () => postingActions.removePostingTarget(form({ kind: "store", id: other.id, from: "2031-03-03" })));
  ok(r.msg && target().stores[other.id] === undefined, "管理者は目標の変更を取り消せる");
  r = await act(mgr, () => postingActions.removePostingTarget(form({ kind: "user", id: admin.id, from: "2031-03-03" })));
  ok(r.err && target().users[admin.id] === 3, "店長は個人の目標の変更を取り消せない");

  // 月次の手当の支給月 (管理者)
  const fy = 2031;
  const month = "2030-12";
  const store1 = db().stores.find((s) => s.kind === "store");
  const key = `${store1.id}|${month}`;
  r = await act(admin, () => kpiActions.saveMonthlyAllowances(fy, form({ [`mc_${key}`]: "1", [`mp_${key}`]: "2", [`mo_${key}`]: "0", [`mpay_${key}`]: "2031-02" }, { mkeys: [key] })));
  const saved = KM.readMonthlyEntries(db(), fy)[key];
  eq([r.msg ? "ok" : r.err, saved?.cleared, saved?.people, saved?.overtime, saved?.payMonth], ["ok", true, 2, 0, "2031-02"], "支給する勤務表の月を保存できる");
  ok(db().auditLogs.some((l) => l.entityId === `incentive_${fy}` && l.changes?.some((c) => c.field === `${store1.shortName} ${month}` && /2031年2月の勤務表で支給/.test(c.after))), "変更履歴に変更前・変更後");
  r = await act(admin, () => kpiActions.saveMonthlyAllowances(fy, form({ [`mpay_${key}`]: "2030-11" }, { mkeys: [key] })));
  ok(r.err && /支給する勤務表の月/.test(r.err) && KM.readMonthlyEntries(db(), fy)[key].payMonth === "2031-02", "その月より前の支給月は断る");
  r = await act(mgr, () => kpiActions.saveMonthlyAllowances(fy, form({ [`mc_${key}`]: "0" }, { mkeys: [key] })));
  ok(r.err && KM.readMonthlyEntries(db(), fy)[key].cleared === true, "店長は月次の手当を変えられない (管理者だけ)");
}

/* ================================================================== */
section("8. 開発担当の手直し (data-fix)");
{
  const store = await imp("lib/db/store.ts");
  const db = () => store.getDb();
  const DF = await imp("lib/data-fix/kpi-1210.ts");
  const call = async (fn, q, body) => {
    const res = await fn(new URL(`http://test.local/api/cron/data-fix?${q}`), new Request("http://test.local/api/cron/data-fix", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    return res.json();
  };
  const st = db().stores.find((s) => s.kind === "store");
  // 過ぎた月 (今日より後の月は手当の表に出さない)。年度 = 12 月始まり (2026 年度 = 2025-12〜2026-11)
  const body = { entries: [{ unit: st.id, month: "2026-01", cleared: true, people: 2, overtime: 0, payMonth: "2026-03", note: "確認", reason: "お客様のご連絡" }] };
  let j = await call(DF.mandayAllowanceFix, "task=manday-allowance", body);
  ok(j.ok && !j.applied && j.changes.length === 1 && j.preview.rows.some((r) => r.unit === st.id && r.month === "2026-01" && r.perPerson === 25000 && r.payMonth === "2026-03") && j.preview.pay.some((p) => p.sheetMonth === "2026-03"), "確認だけ (変えたあとの手当の表と支給する勤務表)");
  eq(KM.readMonthlyEntries(db(), 2026)[`${st.id}|2026-01`], undefined, "確認では書かない");
  j = await call(DF.mandayAllowanceFix, "task=manday-allowance&apply=1", body);
  ok(j.ok && j.applied && KM.readMonthlyEntries(db(), 2026)[`${st.id}|2026-01`]?.payMonth === "2026-03", "apply=1 で書く");
  ok(db().auditLogs.some((l) => l.entityId === "incentive_2026" && l.changes?.length && /お客様のご連絡/.test(l.summary)), "変更履歴 (理由・変更前後)");
  j = await call(DF.mandayAllowanceFix, "task=manday-allowance&apply=1", body);
  ok(j.ok && j.unchanged, "同じ内容は書かない (何度実行しても同じ)");
  j = await call(DF.mandayAllowanceFix, "task=manday-allowance&apply=1", { entries: [{ unit: st.id, month: "2026-01", payMonth: "2025-12", reason: "x" }] });
  ok(!j.ok && j.problems.some((p) => /payMonth/.test(p)), "正しくない支給月は断る");
  j = await call(DF.mandayAllowanceFix, "task=manday-allowance", { entries: [{ unit: "nowhere", month: "2031-01", reason: "x" }] });
  ok(!j.ok && j.problems.length, "ない店舗は断る");
  const hq1 = db().users.find((u) => u.active && u.role === "admin");
  const tb = { from: "2031-03-04", stores: { [st.id]: 6 }, users: { [hq1.id]: 2.5 }, reason: "お客様のご回答" };
  j = await call(DF.postingTargetsFix, "task=posting-targets", tb);
  ok(j.ok && !j.applied && j.from === "2031-03-03" && j.after.stores[st.id] === 6, "目標: 確認だけ (週の月曜から)");
  j = await call(DF.postingTargetsFix, "task=posting-targets&apply=1", tb);
  const t2 = PK.resolveTargets(PK.readPostingTargetSet(db()), "2031-03-03");
  ok(j.applied && t2.stores[st.id] === 6 && t2.users[hq1.id] === 2.5, "apply=1 で書く");
  j = await call(DF.postingTargetsFix, "task=posting-targets&apply=1", tb);
  ok(j.ok && j.unchanged, "同じ目標は書かない");
  j = await call(DF.postingTargetsFix, "task=posting-targets", { from: "2031-03-04", stores: { [st.id]: "abc" }, reason: "x" });
  ok(!j.ok && j.problems.length, "正しくない値は断る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
