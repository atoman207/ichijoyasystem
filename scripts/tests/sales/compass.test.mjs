/**
 * コンパスと新システムの売上の照合 (src/lib/compass-check.ts) と、個人のお客様の重複の統合の手直し (一般売上・keepCustomer) のテスト
 * (お客様のご要望 2026-12-04「コンパスと新システムの年度別・月別・店舗別の売上を照合し、差異がある場合は、その理由が分かる状態に」
 *  「個人のお客様の売上統合はご提案の方針で」「名字だけで登録されている約1,700件の売上も正しいお客様への付け替えを」)
 *   node scripts/tests/sales/compass.test.mjs   (npm run test:sales)
 * 1. 照合: 理由ごとの差 (台帳だけ・新システムだけ・売上日の違い・金額・端数・未計上・取消・見つからない・使い始めより前・集計表)・差 = 理由の合計 (月・年度・店舗)
 * 2. 付け替え: 伝票の得意先が「一般売上」の受注は付け替えない (台帳のお客様のまま)
 * 3. 統合: 「一般売上」の組・keepCustomer の組はお客様を台帳のまま
 * 4. 開発担当用の手直し (/api/cron/data-fix?task=compass-check): 確認 → 保存 → Excel
 * データは架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-compass-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "compass-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-compass",
  CRON_SECRET: "test-cron-secret",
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

const CC = await imp("lib/compass-check.ts");
const RL = await imp("lib/sales-relink.ts");
const RC = await imp("lib/sales-reconcile.ts");
const T = "2030-01-01T00:00:00.000Z";
const cust = (id, code, name, extra = {}) => ({ id, code, name, kana: "", phone: "", postalCode: "", address: "", storeId: "tamana", type: "individual", preferredChannel: "phone", tags: [], notes: "", createdAt: T, updatedAt: T, ...extra });
const slipNote = (no) => ({ id: `pn_s${no}_fp${no}`, at: T, userId: "u", kind: "complete", body: `販売管理ソフトの売上明細より取込 (伝票№${no})` });
const ledgerNote = (id) => ({ id: `pn_${id}`, at: T, userId: "u", kind: "complete", body: "売上台帳より取込 (玉名店 売上.xlsx#2030.1!1)" });
const ledger = (id, number, customerId, total, salesDate, slipNos = [], extra = {}) => ({ id, number, customerId, storeId: "tamana", title: "畳", category: "tatami", total, status: "paid", contractDate: salesDate, salesDate, workerIds: [], progressNotes: [ledgerNote(id), ...slipNos.map(slipNote)], createdBy: "u", createdAt: T, updatedAt: T, source: "import", sourceRef: "売上台帳 玉名店", ...extra });
const slipOrder = (no, customerId, total, salesDate, extra = {}) => ({ id: `o_s${no}`, number: `S-${no}`, customerId, storeId: "koshi", title: "畳", category: "tatami", total, status: "paid", contractDate: salesDate, salesDate, workerIds: [], progressNotes: [slipNote(no)], createdBy: "u", createdAt: T, updatedAt: T, source: "import", sourceRef: `売上明細 伝票№${no}`, ...extra });

/* ================================================================== */
section("1. 照合 (compass-check.ts)");
{
  const db = {
    customers: [cust("c_1", "C-1", "架空 一郎"), cust("c_2", "C-2", "見本 二郎")],
    orders: [
      ledger("o_a", "O-2030-0001", "c_1", 11000, "2030-08-10", ["101"]), // 同じ売上 (差なし)
      ledger("o_b", "O-2030-0002", "c_1", 22000, "2030-09-02", ["102"]), // 売上日の違い (コンパス 8 月 → 9 月)
      ledger("o_c", "O-2030-0003", "c_1", 5000, "2030-08-20", ["103"]), // 金額の違い (台帳 5,000 / 伝票 4,000)
      ledger("o_d", "O-2030-0004", "c_1", 3350, "2030-08-21", ["104"]), // 端数 (伝票 3,300)
      ledger("o_e", "O-2030-0005", "c_1", 7000, "2030-08-22"), // 台帳だけ
      { ...ledger("o_f", "O-2030-0006", "c_2", 8800, "2030-12-05"), source: undefined, sourceRef: undefined, progressNotes: [] }, // 新システムで登録
      slipOrder("105", "c_2", 6600, "2030-08-25"), // 伝票の受注 (差なし。店舗は合志店)
      slipOrder("106", "c_2", 1100, "2030-08-26", { status: "cancelled", deleted: { at: T, by: "u", reason: "二重登録" } }), // 取消
      { ...slipOrder("107", "c_2", 2200, ""), salesDate: undefined, status: "in_progress" }, // 未計上
    ],
  };
  const data = {
    slips: [
      { no: "101", date: "2030-08-10", gross: 11000 },
      { no: "102", date: "2030-08-30", gross: 22000 },
      { no: "103", date: "2030-08-20", gross: 4000, taxGuess: true },
      { no: "104", date: "2030-08-21", gross: 3300 },
      { no: "105", date: "2030-08-25", gross: 6600 },
      { no: "106", date: "2030-08-26", gross: 1100 },
      { no: "107", date: "2030-08-27", gross: 2200 },
      { no: "108", date: "2030-08-28", gross: 990, name: "どこにもない" }, // 見つからない
      { no: "109", date: "2005-03-31", gross: 50000, name: "繰越" }, // 使い始めより前
    ],
    monthly: [{ month: "2030-08", net: 0, gross: 50000 }], // 集計表 (伝票の合計 51,190 と 1,190 の差)
  };
  const c = CC.compassCheck(db, data);
  const r = c.totals.reasons;
  eq([r.ledger_only, r.system_only, r.amount, r.rounding, r.cancelled, r.unsold, r.not_found, r.before_start, r.date], [7000, 8800, 1000, 50, -1100, -2200, -990, -50000, 0], "理由ごとの差 (全期間。売上日の違いは全期間では 0)");
  const sumReasons = (x) => Object.values(x.reasons).reduce((a, b) => a + b, 0);
  ok([c.totals, ...c.years, ...c.months].every((x) => x.diff === sumReasons(x)), "差 = 理由の合計 (全期間・年度・月)");
  ok(c.months.every((m) => Object.values(m.byStore).every((s) => s.diff === sumReasons(s))), "店舗ごとも 差 = 理由の合計");
  const aug = c.months.find((m) => m.key === "2030-08");
  eq([aug.compass, aug.compassSlips, aug.compassSummary, aug.reasons.summary, aug.reasons.date], [50000, 51190, 50000, 1190, -22000], "8 月: コンパスは集計表の金額・集計表との差・9 月にずれた売上");
  eq(c.months.find((m) => m.key === "2030-09").reasons.date, 22000, "9 月: 売上日の違い (+)");
  eq([aug.byStore.tamana.compass, aug.byStore.koshi.compass, aug.byStore[""].compass], [11000 + 22000 + 4000 + 3300, 6600 + 1100 + 2200, 990], "伝票の店舗 = 持っている受注の店舗 (どの受注にもない伝票は店舗なし)");
  eq(c.years.map((y) => y.key), ["FY2004", "FY2030"], "年度 = 7 月〜翌 6 月");
  eq(c.details.filter((d) => d.reason === "date").map((d) => [d.orderNumber, d.compassMonth, d.month]), [["O-2030-0002", "2030-08", "2030-09"]], "差の明細: 売上日の違い");
  eq(c.details.find((d) => d.reason === "amount").note !== undefined, true, "消費税の扱いが決まらない伝票の注記");
  eq(c.details.find((d) => d.reason === "cancelled").note, "二重登録", "取り消した理由");
  eq(c.taxGuessed, { count: 1, amount: 4000 }, "消費税の扱いを決められなかった伝票の数と金額");
  // Excel のシート
  const sheets = CC.compassCheckSheets(c, (id) => ({ tamana: "玉名店", koshi: "合志店" })[id] ?? id);
  eq(sheets.map((s) => s.name), ["説明", "年度別", "月別", "店舗別", "月別・店舗別", "差の明細"], "Excel のシート");
  // CSV の読み取り
  const monthly = CC.compassMonthlyFromCsv("月,区分,a,b,税抜,税込\n2030年8月,合計,,,45455,50000\n2030年9月,合計,,,0,0\n");
  eq(monthly, [{ month: "2030-08", net: 45455, gross: 50000 }, { month: "2030-09", net: 0, gross: 0 }], "集計表の CSV");
  ok(CC.normalizeCompassData({ slips: [{ no: "1", date: "2030-01-01", gross: 1 }, { no: "1", date: "2030-01-01", gross: 1 }], monthly: [] }) === null, "伝票の番号の重複は受け取らない");
}

/* ================================================================== */
section("2. 付け替え: 伝票の得意先が「一般売上」なら台帳のお客様のまま (sales-relink.ts)");
{
  const db = {
    customers: [cust("c_aaaaaaaaaaa1", "C-9001", "架空"), cust("c_s1", "T-1", "一般売上"), cust("c_s2", "T-2", "架空 太郎")],
    orders: [ledger("o_l1", "O-2030-0101", "c_aaaaaaaaaaa1", 1000, "2030-01-10", ["201"]), ledger("o_l2", "O-2030-0102", "c_aaaaaaaaaaa1", 2000, "2030-01-11", ["202"])],
    schedule: [],
    auditLogs: [],
  };
  const plan = RL.planSlipRelink(db, [{ no: "201", customerCode: "1" }, { no: "202", customerCode: "2" }]);
  eq(plan.moves.map((m) => m.orderNumber), ["O-2030-0102"], "得意先が決まる受注だけ付け替える");
  eq(plan.generic.map((g) => [g.orderNumber, g.code]), [["O-2030-0101", "1"]], "一般売上の受注は付け替えない");
  ok(RL.isGenericCustomer({ name: "一般 売上" }) && !RL.isGenericCustomer({ name: "一般社団法人" }), "一般売上の見分け");
}

/* ================================================================== */
section("3. 統合: 一般売上・keepCustomer の組はお客様を台帳のまま (sales-reconcile.ts)");
{
  const make = () => ({
    customers: [cust("c_aaaaaaaaaaa1", "C-9001", "大村"), cust("c_s1", "T-1", "一般売上"), cust("c_s2", "T-2", "架空 太郎")],
    orders: [
      ledger("o_l1", "O-2030-0201", "c_aaaaaaaaaaa1", 1000, "2030-01-10"),
      slipOrder("301", "c_s1", 1000, "2030-01-10"),
      ledger("o_l2", "O-2030-0202", "c_aaaaaaaaaaa1", 2000, "2030-01-12"),
      slipOrder("302", "c_s2", 2000, "2030-01-12"),
    ],
    schedule: [],
    surveys: [],
    attachments: [],
    commLogs: [],
    invoices: [],
    auditLogs: [],
  });
  const pair = (l, s, extra = {}) => ({ ledgerIds: [l], slipOrderIds: [s], ledgerTotal: 0, slipTotal: 0, month: "2030-01", reason: "test", toSlipCustomer: true, ...extra });
  let db = make();
  RC.applyReconcile(db, [pair("o_l1", "o_s301")], { now: T });
  eq([db.orders.find((o) => o.id === "o_l1").customerId, db.orders.some((o) => o.id === "o_s301")], ["c_aaaaaaaaaaa1", false], "一般売上の組: 伝票の受注はまとめ、お客様は台帳のまま");
  db = make();
  RC.applyReconcile(db, [pair("o_l2", "o_s302", { keepCustomer: true })], { now: T });
  eq(db.orders.find((o) => o.id === "o_l2").customerId, "c_aaaaaaaaaaa1", "keepCustomer の組: お客様は台帳のまま");
  db = make();
  RC.applyReconcile(db, [pair("o_l2", "o_s302")], { now: T });
  eq(db.orders.find((o) => o.id === "o_l2").customerId, "c_s2", "ふつうの組: お客様は伝票の得意先");
}

/* ================================================================== */
section("4. 開発担当用の手直し (/api/cron/data-fix?task=compass-check)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  await store.mutate((d) => {
    d.customers.push(cust("c_1", "C-1", "架空 一郎"));
    d.orders.push(ledger("o_a", "O-2030-0001", "c_1", 11000, "2030-08-10", ["101"]), ledger("o_e", "O-2030-0005", "c_1", 7000, "2030-08-22"));
  });
  const body = { slips: [{ no: "101", date: "2030-08-10", gross: 11000 }, { no: "108", date: "2030-08-28", gross: 990 }], monthly: [], source: "架空の CSV" };
  const call = (qs, b = body) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=compass-check${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-secret", "content-type": "application/json" }, body: JSON.stringify(b) }));
  const store2 = await imp("lib/compass-store.ts");
  let j = await (await call("")).json();
  eq([j.applied, j.totals.reasons.ledger_only, j.totals.reasons.not_found, j.totals.diff === Object.values(j.totals.reasons).reduce((a, b) => a + b, 0)], [false, 7000, -990, true], "確認だけ: 差と理由 (差 = 理由の合計)");
  eq(await store2.readCompassData(), null, "確認では保存しない");
  j = await (await call("&apply=1")).json();
  ok(j.applied, "保存");
  const saved = await store2.readCompassData();
  eq([saved.slips.length, saved.source, typeof saved.savedAt], [2, "架空の CSV", "string"], "保存したデータ (サーバーのディスク)");
  ok(store.getDb().auditLogs.some((a) => a.entityId === "compass_check"), "変更履歴");
  const x = await call("&xlsx=1");
  eq([x.status, x.headers.get("content-type").includes("spreadsheetml")], [200, true], "保存したデータの Excel");
  eq((await call("", { slips: "x" })).status, 400, "読めない本文は断る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
