/**
 * お客様のご連絡 2026-12-17 (■2 正式名称 / ■4 FAX 送付状の送信元 / ■5 予定の担当者の初期値 / ■7 売上着地見込み / ■8 問い合わせの日程の判定 / ■9 持込・引上げ / ■10 打刻ボタン 1 つ)
 *   node scripts/tests/schedule/requests-1217.test.mjs   (npm run test:schedule)
 * データはすべて架空
 */
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
for (const k of Object.keys(process.env)) if (/^(OPENAI_|ANTHROPIC_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|SMTP_|LINE_)/.test(k)) delete process.env[k];
process.env.DATA_BACKEND = "json";
process.env.TZ = "Asia/Tokyo";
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
const jst = (s) => new Date(`${s}+09:00`);

const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store", color: "#3340b8", address: "熊本県合志市架空1-1", phone: "096-000-0001" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store", color: "#14a39a", address: "熊本県熊本市中央区架空2-2", phone: "" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#888888", address: "熊本県熊本市中央区架空3-3", phone: "096-000-0003" },
];
const user = (id, role, storeId, extra = {}) => ({ id, name: `社員${id}`, email: `${id}@example.test`, role, storeId, active: true, ...extra });
const admin = user("u_admin", "admin", "hq");
const hqStaff = user("u_hq2", "hq_staff", "hq");
const staffK = user("u_k", "store_staff", "koshi");
const users = [admin, hqStaff, staffK];

/* ================================================================== */
section("■5 予定の担当者の初期値 = 未定 (本部の予定を自分で入れる人だけ自分)");
const SD = await imp("lib/schedule-default.ts");
const dbSD = { settings: [{ id: "schedule_default", value: { users: { u_admin: "hq" } } }], stores, users };
eq(SD.defaultEventAssignees(dbSD, staffK, "koshi"), [], "店舗スタッフが自店舗の予定を登録 → 未定");
eq(SD.defaultEventAssignees(dbSD, admin, "hq"), ["u_admin"], "初期表示を本部にした本部の社員が本部の予定 → 自分");
eq(SD.defaultEventAssignees(dbSD, admin, "koshi"), [], "同じ社員でも店舗の予定 → 未定");
eq(SD.defaultEventAssignees(dbSD, hqStaff, "hq"), [], "社員ごとの初期表示のない本部の社員 → 未定");
const dbSD2 = { ...dbSD, settings: [{ id: "schedule_default", value: { users: { u_admin: "hq" }, selfAssign: [] } }] };
eq(SD.defaultEventAssignees(dbSD2, admin, "hq"), [], "設定で外せば本部の予定も未定");

/* ================================================================== */
section("■9 予定の種類「持込」「引上げ」");
const C = await imp("lib/constants.ts");
eq([C.SCHEDULE_KIND.carry_in?.label, C.SCHEDULE_KIND.pull_back?.label], ["持込", "引上げ"], "名前");
eq([C.SCHEDULE_KIND.carry_in?.group, C.SCHEDULE_KIND.pull_back?.group], ["case", "case"], "案件の予定");

/* ================================================================== */
section("■7 売上着地見込み (工事完了予定日の月)");
const SO = await imp("lib/sales-outlook.ts");
const order = (id, o) => ({ id, number: id.toUpperCase(), storeId: "koshi", customerId: "c1", title: "畳表替え", total: 110000, status: "scheduled", source: "system", contractDate: "2026-12-01", ...o });
const dbSO = {
  stores, users, settings: [], quotes: [], invoices: [], orderAttributions: [],
  customers: [{ id: "c1", name: "架空 太郎", storeId: "koshi", type: "individual" }],
  orders: [
    order("o1", { status: "completed", salesDate: "2026-12-05" }),
    order("o2", { scheduledEnd: "2026-12-20" }),
    order("o3", { scheduledStart: "2027-01-10" }),
    order("o4", { scheduledEnd: "2026-12-10", status: "in_progress" }),
    order("o5", { status: "confirmed" }),
    order("o6", { scheduledEnd: "2027-09-01" }),
    order("o7", { status: "cancelled", scheduledEnd: "2026-12-20" }),
    order("o8", { status: "completed", salesDate: "2027-01-05", storeId: "chuo" }),
  ],
};
const now = jst("2026-12-17T10:00:00");
const ol = SO.salesOutlook(dbSO, admin, { tax: "in" }, now);
const dec = ol.months[0];
const jan = ol.months[1];
eq(ol.months.map((m) => m.month).slice(0, 3), ["2026-12", "2027-01", "2027-02"], "当月から 6 か月");
eq([dec.actual, dec.actualCount], [110000, 1], "当月の売上実績 = 売上日が 12 月の受注");
eq([dec.planned, dec.plannedCount], [220000, 2], "当月の売上予定 = 完了予定 12/20 + 予定日を過ぎた 12/10");
eq([dec.overdueCount, dec.overdue], [1, 110000], "予定日を過ぎた受注は別にも数える");
eq(dec.forecast, 330000, "着地見込み = 実績 + 予定");
eq([jan.planned, jan.actual, jan.forecast], [110000, 110000, 220000], "翌月 = 施工開始日しかない受注 + 中央店の売上");
eq([ol.later.plannedCount, ol.undated.count], [1, 1], "表の後の月・日程未定は別");
eq(dec.byStore.koshi?.forecast, 330000, "店舗別");
const moved = SO.salesOutlook({ ...dbSO, orders: dbSO.orders.map((o) => (o.id === "o2" ? { ...o, scheduledEnd: "2027-02-03" } : o)) }, admin, { tax: "in" }, now);
eq([moved.months[0].planned, moved.months[2].planned], [110000, 110000], "完了予定日を変えると、変えた月に移る");
const rows = SO.outlookCsvRows(ol, (m) => m);
ok(rows[0].includes("着地見込み") && rows.length === 9, "CSV (見出し + 6 か月 + それより後 + 日程未定)");

/* ================================================================== */
section("■8 問い合わせにつなげずに登録した同じお客様の予定も日程とみなす");
const F = await imp("lib/inquiry-flow.ts");
const inq = { id: "inq1", number: "INQ-1", storeId: "koshi", customerId: "c1", status: "in_progress", receivedAt: "2026-12-14T00:00:00.000Z", summary: "畳", channel: "phone" };
const req = { id: "th1", kind: "request", relatedType: "inquiry", relatedId: "inq1", status: "open", taskStatus: "confirmed", createdAt: "2026-12-14T01:00:00.000Z", title: "日程", assigneeIds: ["u_k"] };
const ev = (o) => ({ id: "ev1", kind: "survey", date: "2026-12-18", title: "現調", storeId: "koshi", customerId: "c1", assigneeIds: ["u_k"], createdAt: "2026-12-15T00:00:00.000Z", ...o });
const base = { threads: [req], users, stores, quotes: [], orders: [], inquiries: [inq], customers: dbSO.customers };
const st = (schedule) => F.inquiryFlow(inq, F.flowIndex({ ...base, schedule }), now).state;
ok(st([]) !== "scheduled", "予定がなければ日程確定にならない");
eq(st([ev({})]), "scheduled", "同じお客様の、どの案件にもつながっていない予定 → 日程確定");
ok(st([ev({ createdAt: "2026-12-01T00:00:00.000Z" })]) !== "scheduled", "受付より前に登録した予定は数えない");
ok(st([ev({ quoteId: "q_other" })]) !== "scheduled", "ほかの案件につながった予定は数えない");
eq(st([ev({ inquiryId: "inq1" })]), "scheduled", "つながった予定は今までどおり");

/* ================================================================== */
section("■10 打刻ボタン 1 つ・同じボタンで取り消す");
const T = await imp("lib/hr/timecard-apply.ts");
eq(T.RESTAMP_UNDO_SECONDS, 10, "取り消せるのは 10 秒");
const dbT = { attendanceDays: [], holidayWorks: [], settings: [], auditLogs: [], users, stores, holidays: [], leaveRequests: [] };
const at = jst("2026-12-17T08:01:00");
T.stamp(dbT, staffK, "in", at);
ok(Boolean(dbT.attendanceDays[0]?.clockIn), "出勤を打刻");
let threw = "";
try {
  T.undoRecentStamp(dbT, staffK, "out", undefined, new Date(at.getTime() + 5000));
} catch (e) {
  threw = e.message;
}
ok(threw.includes("取り消せる打刻がありません"), "押していない退勤は取り消せない");
T.undoRecentStamp(dbT, staffK, "in", undefined, new Date(at.getTime() + 5000));
eq([dbT.attendanceDays[0].clockIn, dbT.attendanceDays[0].log.at(-1).kind], [undefined, "clear"], "5 秒後にもう一度押す → 出勤を取り消し (記録は残す)");
T.stamp(dbT, staffK, "in", new Date(at.getTime() + 8000));
ok(Boolean(dbT.attendanceDays[0].clockIn), "取り消したあと、また出勤を打刻できる");
threw = "";
try {
  T.undoRecentStamp(dbT, staffK, "in", { id: "dev1", name: "合志店の端末" }, new Date(at.getTime() + 9000));
} catch (e) {
  threw = e.message;
}
ok(threw !== "", "本人が押した打刻は、ほかの端末から取り消せない");

/* ================================================================== */
section("■2 正式名称 (発注書の宛名)");
const SN = await imp("lib/supplier-name.ts");
eq(SN.supplierFormalName({ name: "タケ", formalName: "株式会社架空商事" }), "株式会社架空商事", "正式名称があればそれ");
eq(SN.supplierFormalName({ name: "架空商事" }), "架空商事", "なければ呼び名");
eq(SN.expandLegalAbbr("(株) 架空商事"), "株式会社架空商事", "(株) → 株式会社");
eq(SN.expandLegalAbbr("架空工業㈲"), "架空工業有限会社", "㈲ → 有限会社");
const SF = await imp("lib/supplier-formal.ts");
const dbSF = {
  suppliers: [{ id: "s1", name: "架空商事" }, { id: "s2", name: "ナゾ", formalName: "株式会社ナゾ" }, { id: "s3", name: "全然違う" }],
  documents: [
    { id: "d1", kind: "supplier_invoice", extracted: { supplier: "株式会社 架空商事", _inbox: { supplierId: "s1" } } },
    { id: "d3", kind: "supplier_invoice", extracted: { supplier: "別の会社", _inbox: { supplierId: "s3" } } },
  ],
  purchases: [],
};
const plan = SF.planFormalNames(dbSF);
const byId = Object.fromEntries(plan.map((r) => [r.supplierId, r]));
eq([byId.s1?.how, byId.s1?.next], ["invoice", "株式会社架空商事"], "請求書の発行元から正式名称");
eq(byId.s2?.how, "kept", "登録済みの正式名称は変えない");
ok(byId.s3?.how === "skipped", "呼び名と違う会社名は使わない (人が決める)");
eq(SF.planFormalNames(dbSF, { s3: "有限会社全然違う" }).find((r) => r.supplierId === "s3")?.how, "given", "指定した正式名称は使う");

/* ================================================================== */
section("■4 FAX 送付状の送信元 (会社名 一畳屋・合志店の住所・全店共通の FAX)");
const DS = await imp("lib/doc-settings.ts");
const d0 = DS.documentSettings({ settings: [], stores });
eq([d0.faxCoverCompany, d0.faxCoverStoreId], ["一畳屋", "koshi"], "既定 = 会社名 一畳屋・住所は合志店");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
