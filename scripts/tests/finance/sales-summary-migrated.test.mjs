/**
 * 月別売上集計表に移行した受注 (source = import。売上台帳・販売管理ソフトの売上) を入れる (お客様の決定 2026-12-05: 11 月はシステムの数字を正にする) のテスト
 *   node scripts/tests/finance/sales-summary-migrated.test.mjs   (npm run test:finance)
 * 1. 集計表は 売掛一覧の当月売上 + 移行した売上 (品目・店舗・消費税は経営ダッシュボードと同じ数え方)
 * 2. 移行した受注にひも付いた請求書は二重に数えない (受注で数える。売掛一覧と比べる値 arGross には入る)
 * 3. 売掛一覧・売掛の月次の表は変わらない・月末の確認の「一致」は arGross で比べる
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-summary-migrated-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "summary-migrated-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-summary-migrated",
  CRON_SECRET: "test-cron-summary-migrated",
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

const { TABLES } = await imp("lib/db/schema.ts");
const SUM = await imp("lib/sales-summary.ts");
const ARM = await imp("lib/ar-monthly.ts");
const ARL = await imp("lib/ar-ledger.ts");
const CLOSE = await imp("lib/accountant/month-close.ts");
const MG = await imp("lib/management.ts");

const at = "2031-01-01T00:00:00.000Z";
const ALL = () => true;
const admin = { id: "u_admin", name: "u_admin", kana: "", role: "admin", storeId: "hq", active: true, email: "a@example.test", createdAt: at, updatedAt: at };
let seq = 0;
function makeDb({ migrated = true } = {}) {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [
    { id: "koshi", code: "KS", name: "テスト合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
    { id: "tamana", code: "TM", name: "テスト玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
    { id: "hq", code: "HQ", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#555555", address: "", phone: "" },
  ];
  db.users = [admin];
  db.customers = [{ id: "c1", code: "C1", name: "架空 一郎", kana: "", type: "individual", phone: "", address: "", storeId: "koshi", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at }];
  const order = (o) => {
    const row = { id: o.id, number: `O-${++seq}`, customerId: "c1", storeId: "koshi", title: "張替え", status: "completed", total: 11000, category: "tatami", workerIds: [], progressNotes: [], createdBy: "u_admin", createdAt: at, updatedAt: at, contractDate: o.salesDate ?? "2031-03-01", ...o };
    if (o.salesDate) row.completedAt = o.salesDate;
    db.orders.push(row);
    return row;
  };
  const invoice = (i) => db.invoices.push({ number: `INV-${++seq}`, customerId: "c1", storeId: "koshi", orderId: "", subtotal: 0, paidAmount: 0, status: "issued", dueDate: "2031-04-30", createdBy: "u_admin", createdAt: at, updatedAt: at, ...i });
  // 新システムの売上 (売掛一覧に入る)
  order({ id: "s1", salesDate: "2031-03-05", status: "invoiced", total: 110000, category: "tatami" });
  invoice({ id: "v1", orderId: "s1", total: 110000, tax: 10000, issueDate: "2031-03-05" });
  // 受注のない請求書 (発行日で売上)
  invoice({ id: "v9", total: 5500, tax: 500, issueDate: "2031-03-28" });
  if (migrated) {
    const memo = (body) => [{ id: `pn${++seq}`, at, by: "u_admin", body }];
    // 畳と襖の明細 (税込)・10% の内税
    order({ id: "m1", source: "import", status: "paid", salesDate: "2031-03-12", total: 66000, category: "tatami", progressNotes: memo("売上台帳より取込\n明細 (税込): 畳 あおば 6×¥8,000=¥48,000 / 襖 張替え 3×¥6,000=¥18,000") });
    // 明細のない移行した受注 (種別で数える)・免税の登録 (消費税 0)
    order({ id: "m2", source: "import", status: "paid", storeId: "tamana", salesDate: "2031-03-25", total: 33000, category: "fusuma" });
    db.orderAttributions.push({ id: "att_m2", orderId: "m2", receivedStoreId: "tamana", workStoreId: "tamana", workKind: "normal", taxCategory: "exempt", updatedBy: "u_admin", updatedAt: at });
    // 移行した受注にひも付いた請求書 (受注で数える)
    order({ id: "m3", source: "import", status: "paid", salesDate: "2031-03-14", total: 22000, category: "curtain" });
    invoice({ id: "v3", orderId: "m3", total: 22000, tax: 2000, issueDate: "2031-03-15" });
    // 数えないもの: 取消・別の月
    order({ id: "m4", source: "import", status: "cancelled", salesDate: "2031-03-20", total: 99000, category: "tatami" });
    order({ id: "m5", source: "import", status: "paid", salesDate: "2031-02-27", total: 77000, category: "tatami" });
  } else {
    // 移行した受注のない写し: 請求書だけを残す (売掛一覧は請求書の発行日で数える)
    invoice({ id: "v3", orderId: "m3", total: 22000, tax: 2000, issueDate: "2031-03-15" });
  }
  return db;
}

/* ================================================================== */
section("1. 集計表 = 売掛一覧の当月売上 + 移行した売上");
const db = makeDb();
const s = SUM.salesSummary(db, "2031-03", ALL);
const m = ARM.arMonthly(db, "2031-03", ALL);
{
  eq(SUM.migratedSales(db, "2031-03", ALL).map((o) => o.id).sort(), ["m1", "m2", "m3"], "移行した受注は売上日がこの月・取消を除く");
  eq([s.migrated.orders, s.migrated.gross, s.migrated.tax], [3, 66000 + 33000 + 22000, 6000 + 0 + 2000], "移行した売上の件数・税込・消費税 (10% の内税・免税は 0)");
  eq(s.total.gross, 110000 + 5500 + 66000 + 33000 + 22000, "税込の合計 = 新システムの売上 + 受注のない請求書 + 移行した売上");
  eq(s.orders, 2 + 3, "件数 = 受注 (新システム 1 + 移行 3) + 受注のない請求書 1");
  eq([s.migrated.byStore.koshi.gross, s.migrated.byStore.tamana.gross], [88000, 33000], "店舗ごとの移行した売上 (施工店舗)");
  eq(s.total.net + s.total.tax, s.total.gross, "税別 + 消費税 = 税込");
  eq(s.rows.reduce((a, r) => a + r.gross, 0), s.total.gross, "品目の合計 = 合計");
  ok(s.rows.every((r) => Object.values(r.byStore).reduce((a, x) => a + x.gross, 0) === r.gross), "どの品目も店舗の合計 = 品目の合計");
  eq(Object.values(s.total.byStore).reduce((a, x) => a + x.gross, 0), s.total.gross, "店舗の合計 = 合計");
  const row = (id) => s.rows.find((r) => r.id === id);
  eq(row("fusuma").byStore.tamana, { net: 33000, tax: 0, gross: 33000 }, "明細のない移行した受注は種別 (襖)・免税の登録なら消費税 0");
  ok((row("fusuma").byStore.koshi?.gross ?? 0) === 18000 && (row("tatami").byStore.koshi?.gross ?? 0) >= 48000, "移行した受注の明細 (畳 48,000・襖 18,000) は明細の品目で");
  eq(row("curtain").byStore.koshi?.gross, 22000, "移行した受注 (カーテン) は受注で 1 回だけ");
  eq(row("misc").gross, 5500, "諸経費・その他は受注のない請求書だけ (移行した受注の請求書を足さない)");
}

/* ================================================================== */
section("2. 売掛一覧と比べる値 (arGross)");
{
  eq(s.migratedInvoiceGross, 22000, "移行した受注にひも付いた請求書 (売掛一覧には入る)");
  eq(s.arGross, s.total.gross - s.migrated.gross + s.migratedInvoiceGross, "arGross = 合計 − 移行した売上 + 移行した受注の請求書");
  eq([s.arGross, m.sales], [110000 + 5500 + 22000, 110000 + 5500 + 22000], "arGross = 売掛一覧の当月売上");
}

/* ================================================================== */
section("3. 売掛一覧・売掛の月次の表は変わらない");
{
  const plain = makeDb({ migrated: false });
  const m0 = ARM.arMonthly(plain, "2031-03", ALL);
  eq([m.sales, m.closing.total, m.diff], [m0.sales, m0.closing.total, m0.diff], "移行した受注を足しても当月売上・月末残高・差は同じ");
  const l = ARL.arLedger(db, m, "settle", undefined, ALL);
  const l0 = ARL.arLedger(plain, m0, "settle", undefined, ALL);
  eq([l.totals.sales, l.totals.closing], [l0.totals.sales, l0.totals.closing], "売掛一覧 (コンパスの形) の合計も同じ");
  const s0 = SUM.salesSummary(plain, "2031-03", ALL);
  eq([s0.migrated.gross, s0.arGross, s0.total.gross], [0, m0.sales, m0.sales], "移行した受注のない月は 合計 = arGross = 売掛一覧の当月売上 (今までどおり)");
}

/* ================================================================== */
section("4. 経営ダッシュボードと同じ売上・月末の確認");
{
  const r = MG.managementReport(db, admin, { from: "2031-03-01", to: "2031-03-31" }, new Date("2031-04-15T03:00:00Z"));
  eq([r.totals.sales, r.totals.importedSales], [110000 + 66000 + 33000 + 22000, 66000 + 33000 + 22000], "経営ダッシュボードの売上 = 集計表の受注の分 (移行した売上も同じ)");
  const checks = CLOSE.monthClose(db, admin, "2031-03", "2031-04-15");
  const c = checks.find((x) => x.id === "sales_match");
  ok(c && c.count === 0 && /一致/.test(c.detail) && /移行した売上/.test(c.detail), `月末の確認は売掛一覧と比べて一致・移行した売上を添える (${c?.detail})`);
  eq(c?.amount, s.total.gross, "月末の確認の金額は集計表の合計");
  const year = SUM.summaryYear(db, "2031-03", ALL);
  eq(year.find((y) => y.month === "2031-03")?.total, s.total.net, "年度の表の月の合計 (税別) も移行した売上を含む");
  ok(year.find((y) => y.month === "2031-02")?.total > 0, "前の月の移行した売上も年度の表に (手入力がなければ)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
