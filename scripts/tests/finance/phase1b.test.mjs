/**
 * 経理の第 1 段階の仕上げ (2026-12-04): 入金の内訳・総合振込の内訳・お客様の様式 (売上集計表・買掛一覧・振替伝票)・仕入先と以前の買掛残高の引き継ぎ のテスト
 *   node scripts/tests/finance/phase1b.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-phase1b-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "phase1b-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-phase1b",
  CRON_SECRET: "test-cron-phase1b",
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
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), sp: u.searchParams };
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




const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const DEP = await imp("lib/accountant/deposits.ts");
const TD = await imp("lib/accountant/transfer-detail.ts");
const AM = await imp("lib/ar-monthly.ts");
const APM = await imp("lib/payables/ap-monthly.ts");
const PLAN = await imp("lib/payables/schedule.ts");
const BUN = await imp("lib/accountant/bundle.ts");
const TS = await imp("lib/transfer-slips.ts");
const ACC = await imp("lib/accounting.ts");
const EP = await imp("lib/accounting-epson.ts");
const MG = await imp("lib/management.ts");
const TK = await imp("lib/payables/takeover.ts");
const TKB = await imp("lib/payables/takeover-batch.ts");
const OPEN = await imp("lib/payables/opening.ts");
const PERM = await imp("lib/auth/permissions.ts");
const XW = await imp("lib/xlsx-write.ts");
const XLSX = createRequire(import.meta.url)("xlsx");
const A_SUP = await imp("lib/actions/suppliers.ts");
const A_TK = await imp("lib/actions/takeover.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const ALL = () => true;
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, office, mgr];
  return db;
}
const CTX = (month, extra = {}) => ({ month, inScope: ALL, canViewPurchase: () => true, ...extra });
const cv = (c) => (c && typeof c === "object" ? c.v : c) ?? "";
const vals = (sheet) => sheet.rows.map((r) => r.map(cv));
/** 書き出した .xlsx を読み戻す (数式を含む) */
const back = (sheets) => XLSX.read(XW.writeXlsx(sheets), { cellFormula: true });
/** 数式を計算して、書いた値と比べる (SUM と 足し算・引き算だけ) */
function formulaErrors(wb) {
  const bad = [];
  for (const n of wb.SheetNames) {
    const ws = wb.Sheets[n];
    const val = (a) => Number(ws[a]?.v || 0);
    const range = (a, b) => XLSX.utils.encode_range ? Object.keys(ws).filter((k) => k[0] !== "!").filter((k) => { const c = XLSX.utils.decode_cell(k); const s = XLSX.utils.decode_cell(a); const e = XLSX.utils.decode_cell(b); return c.c >= s.c && c.c <= e.c && c.r >= s.r && c.r <= e.r; }).reduce((t, k) => t + (typeof ws[k].v === "number" ? ws[k].v : 0), 0) : 0;
    for (const k of Object.keys(ws)) {
      if (k[0] === "!" || !ws[k].f) continue;
      const expr = ws[k].f.replace(/SUM\(([A-Z]+\d+):([A-Z]+\d+)\)/g, (_, a, b) => `(${range(a, b)})`).replace(/[A-Z]+\d+/g, (a) => `(${val(a)})`);
      if (!/^[\d()+\-.,\s*/]+$/.test(expr)) {
        bad.push(`${n}!${k} ${ws[k].f}`);
        continue;
      }
      const got = Function(`return ${expr}`)();
      if (Math.abs(got - Number(ws[k].v || 0)) > 0.5) bad.push(`${n}!${k} ${ws[k].f} = ${got} / ${ws[k].v}`);
    }
  }
  return bad;
}

/* ---------------- 共通の記録 ---------------- */
function salesDb() {
  const db = makeDb();
  db.customers = ["青木 花子", "森 次郎", "みなと工務店"].map((name, i) => ({ id: `cu${i + 1}`, code: `C-${i + 1}`, name, kana: "", type: i === 2 ? "corporate" : "individual", storeId: "koshi", phone: "", email: "", postalCode: "", address: "", tags: [], notes: "", contacts: [], createdAt: at, updatedAt: at }));
  const order = (n, customerId, storeId, salesDate, total, o = {}) => ({ id: `o${n}`, number: `O-2031-000${n}`, customerId, storeId, title: `畳表替え ${n}`, status: "invoiced", salesDate, completedAt: salesDate, total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), items: [], history: [], progressNotes: [], source: "manual", workerIds: [], createdAt: at, updatedAt: at, ...o });
  db.orders = [order(1, "cu1", "koshi", "2031-10-03", 110000), order(2, "cu2", "tamana", "2031-10-05", 55000), order(3, "cu3", "koshi", "2031-10-06", 88000), order(4, "cu3", "koshi", "2031-10-10", 22000), order(5, "cu1", "chuo", "2031-10-20", 33000)];
  const inv = (n, customerId, storeId, total, o = {}) => ({ id: `i${n}`, number: `INV-2031-000${n}`, storeId, customerId, orderId: `o${n}`, status: "issued", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), issueDate: "2031-10-25", dueDate: "2031-11-30", items: [], createdAt: at, updatedAt: at, ...o });
  db.invoices = [inv(1, "cu1", "koshi", 110000), inv(2, "cu2", "tamana", 55000), inv(3, "cu3", "koshi", 110000, { orderId: undefined, orderIds: ["o3", "o4"] }), inv(5, "cu1", "chuo", 33000), inv(9, "cu2", "koshi", 9900, { orderId: undefined, status: "void" })];
  const pay = (id, invoiceId, o) => ({ id, invoiceId, recordedBy: "u_admin", createdAt: at, ...o });
  db.payments = [
    pay("p1", "i1", { method: "transfer", amount: 60000, date: "2031-10-28" }),
    pay("p2", "i2", { method: "card", amount: 55000, date: "2031-10-06", settledOn: "2031-10-20", settleId: "set1" }),
    pay("p3", "i3", { method: "transfer", amount: 110000, date: "2031-10-31", memo: "まとめ" }),
    pay("p4", "i1", { method: "paypay", amount: 50000, date: "2031-10-07", settledOn: "2031-10-20", settleId: "set1" }),
    pay("p5", "i5", { method: "voucher", amount: 12000, date: "2031-10-21", voucher: { kind: "own", bookAmount: 10000, soldCash: true, premiumWait: true }, settledOn: "2031-10-30" }),
    pay("p6", "i5", { method: "cash", amount: 21000, date: "2031-10-21" }),
    pay("p9", "i9", { method: "transfer", amount: 9900, date: "2031-10-28" }),
  ];
  db.settings.push({ id: "payment_settlements", value: { list: [{ id: "set1", date: "2031-10-20", kinds: ["card", "paypay"], gross: 105000, deposit: 103000, fee: 2000, paymentIds: ["p2", "p4"], storeIds: ["koshi", "tamana"], by: "u_admin", at }] }, updatedAt: at });
  db.cashEntries = [
    { id: "c0", number: "CASH-0", storeId: "koshi", date: "2031-10-01", direction: "in", amount: 50000, account: "前期繰越", description: "繰越", source: "opening", recordedBy: "u_admin", createdAt: at, updatedAt: at },
    { id: "c1", number: "CASH-1", storeId: "koshi", date: "2031-10-15", direction: "out", amount: 30000, account: "銀行預入", counterparty: "肥後/フ", description: "", source: "manual", recordedBy: "u_admin", createdAt: at, updatedAt: at },
    { id: "c2", number: "CASH-2", storeId: "koshi", date: "2031-09-20", direction: "out", amount: 7000, account: "銀行預入", counterparty: "肥後/フ", description: "繰越の前", source: "manual", recordedBy: "u_admin", createdAt: at, updatedAt: at },
  ];
  return db;
}

section("1. 入金の内訳 (通帳の入金ごと)");
{
  const db = salesDb();
  const r = DEP.depositReport(db, "2031-10", ALL);
  eq(r.list.map((d) => [d.kind, d.date, d.gross, d.fee, d.deposit, d.details.length]), [["cash", "2031-10-15", 30000, 0, 30000, 0], ["settle", "2031-10-20", 105000, 2000, 103000, 2], ["transfer", "2031-10-28", 60000, 0, 60000, 1], ["settle", "2031-10-30", 2000, 0, 2000, 1], ["transfer", "2031-10-31", 110000, 0, 110000, 1]], "振込・決済会社の振込 1 回ごと・商品券のプレミアム分・現金の預け入れ (無効の請求書と繰越より前は入れない)");
  eq(r.list[1].details.map((d) => [d.customer, d.invoiceNumber, d.orders, d.kind, d.amount]), [["森 次郎", "INV-2031-0002", "O-2031-0002 畳表替え 2", "カード・電子決済", 55000], ["青木 花子", "INV-2031-0001", "O-2031-0001 畳表替え 1", "PayPay", 50000]].map((x) => [x[0], x[1], x[2], r.list[1].details.find((d) => d.customer === x[0]).kind, x[4]]), "決済会社の 1 回の振込の中の、お客様・案件ごとの内訳");
  eq(r.list[1].details.reduce((a, d) => a + d.amount, 0), r.list[1].gross, "内訳の合計 = 対象額");
  ok(/まとめ請求 2 件 \(O-2031-0003・O-2031-0004\)/.test(r.list[4].details[0].orders), "まとめ請求は案件の番号を並べる");
  const m = AM.arMonthly(db, "2031-10", ALL);
  eq([r.byKind.transfer.deposit, r.byKind.settle.deposit, r.byKind.settle.fee], [m.receipts.transfer, m.receipts.settled, m.adjust.fee], "合計は 月次の売掛・未収入金 の振込・決済会社からの入金・手数料と同じ");
  eq(r.total.gross - r.total.fee, r.total.deposit, "対象額 − 手数料 = 入金額");
  eq(DEP.depositReport(db, "2031-10", (id) => id === "tamana").list.map((d) => [d.kind, d.details.length]), [["settle", 1]], "店舗で絞ると、その店舗のお客様の内訳だけ");
  db.settings.push({ id: "ar_opening", value: { month: "2031-09", importedAt: at, by: "u_admin", rows: [{ id: "r1", code: "1", name: "以前 太郎", kind: "個人", amount: 9000, receipts: [{ id: "x1", date: "2031-10-09", amount: 4000, method: "transfer", by: "u_admin", at }, { id: "x2", date: "2031-10-10", amount: 1000, method: "cash", by: "u_admin", at }] }, { id: "r2", code: "2", name: "以前 次郎", kind: "個人", amount: 5000, waiting: "card", receipts: [{ id: "x3", date: "2031-10-11", amount: 5000, method: "card", by: "u_admin", at }] }] }, updatedAt: at });
  const r2 = DEP.depositReport(db, "2031-10", ALL);
  eq(r2.list.filter((d) => d.kind === "opening").map((d) => [d.date, d.deposit, d.details[0].orders]), [["2031-10-09", 4000, "以前のシステムの売掛金"], ["2031-10-11", 5000, "以前のシステムの売掛金"]], "以前の売掛残高の振込と、カードの入金待ちの入金 (現金の回収は入れない)");
  const sheet = BUN.monthDocSheets(db, CTX("2031-10"), "deposits")[0];
  const v = vals(sheet);
  eq(v.find((x) => x[0] === "合計").slice(1, 5), [`${r2.total.count} 件`, r2.total.gross, r2.total.fee, r2.total.deposit], "Excel の合計");
  ok(v.some((x) => x[6] === "2 件") && v.some((x) => x[6] === "森 次郎" && x[11] === 55000), "Excel は 1 回の振込の行に続けて内訳の行");
}

section("2. 決済手数料の消費税 (PayPay = 課税・カード = 非課税)");
{
  const db = salesDb();
  const j = ACC.buildJournal(db, { from: "2031-10-20", to: "2031-10-20", kinds: ["receipt", "settle"] }).filter((x) => /手数料/.test(x.debit.account));
  eq(j.reduce((a, x) => a + x.debit.amount, 0), 2000, "手数料の合計");
  eq(j.map((x) => x.debit.tax).sort(), ["課対仕入10%", "非課税仕入"].sort(), "PayPay の手数料と カードの手数料で 消費税の区分が違う");
  const acc = ACC.accountingSettings(db);
  eq(j.map((x) => [x.debit.tax, EP.epsonTax(x.debit, acc).code]).sort(), [["課対仕入10%", "32"], ["非課税仕入", "00"]].sort(), "エプソン形式: 課税の手数料は課税仕入のコード");
  eq(ACC.buildJournal(db, { from: "2031-10-20", to: "2031-10-20", kinds: ["settle"] }).reduce((a, x) => a + x.debit.amount, 0), 105000, "借方の合計 (入金額 + 手数料) = 対象額");
}

/* ---------------- 支払 ---------------- */
function payDb() {
  const db = makeDb();
  const sup = (id, name, payProfile, o = {}) => ({ id, name, category: "畳表", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile, createdAt: at, updatedAt: at, ...o });
  db.suppliers = [sup("s1", "みなと材料", { code: "20", feeBearer: "theirs", fee: 165 }), sup("s2", "やま広告", { code: "3", bookAs: "accrued", feeBearer: "ours", fee: 330, nonInvoice: true }), sup("s3", "コードなし商店", {}), sup("s4", "でんき", {}, { payMethod: "debit" })];
  const pur = (o) => ({ number: `PUR-${o.id}`, supplierId: "s1", storeId: "koshi", taxAmount: 0, account: "畳材料", description: "", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at, scheduledPayDate: o.dueDate, ...o });
  db.purchases = [
    pur({ id: "a1", invoiceDate: "2031-09-30", dueDate: "2031-10-31", amount: 50000, status: "paid", paidAt: "2031-10-31", payMethod: "bulk_transfer" }),
    pur({ id: "a2", invoiceDate: "2031-10-31", dueDate: "2031-11-30", amount: 30000, splits: [{ storeId: "koshi", account: "畳材料", amount: 18000 }, { storeId: "tamana", account: "襖材料", amount: 12000 }] }),
    pur({ id: "a3", supplierId: "s2", invoiceDate: "2031-10-31", dueDate: "2031-11-30", amount: 22000, account: "広告宣伝費", storeId: "hq" }),
    pur({ id: "a4", supplierId: "s3", invoiceDate: "2031-10-15", dueDate: "2031-11-30", amount: 7000 }),
    pur({ id: "a5", supplierId: "s4", invoiceDate: "2031-10-15", dueDate: "2031-11-30", amount: 5000 }),
    pur({ id: "a6", invoiceDate: "2031-10-31", dueDate: "2031-12-31", amount: 4000 }),
  ];
  db.settings.push({ id: "pay_adjust:2031-11", value: { adjusts: [{ id: "x1", supplierId: "s1", method: "bulk_transfer", kind: "offset", amount: 1000, memo: "相殺", by: "u_admin", at }], fees: {} }, updatedAt: at });
  return db;
}

section("3. 総合振込の内訳 (仕入先・店舗・科目ごと)");
{
  const db = payDb();
  const d = TD.transferDetail(db, "2031-11");
  eq(d.rows.map((r) => [r.code, r.name, r.invoiced, r.offset, r.fee, r.feeBearer, r.transfer, r.outflow]), [["3", "やま広告", 22000, 0, 330, "ours", 22000, 22330], ["20", "みなと材料", 30000, 1000, 165, "theirs", 28835, 29000], ["", "コードなし商店", 7000, 0, 0, "ours", 7000, 7000]], "コードの順 (コードのない仕入先は最後)・口座振替と次の月の支払は入れない");
  eq(d.rows[1].lines.map((l) => [l.storeId, l.account, l.billed, l.amount, l.book]), [["koshi", "畳材料", "2031-10", 18000, "payable"], ["tamana", "襖材料", "2031-10", 12000, "payable"]], "請求書の 店舗 × 科目 の内訳");
  for (const r of d.rows) eq(r.lines.reduce((a, l) => a + l.amount, 0), r.invoiced, `${r.name}: 内訳の合計 = 請求額`);
  const t = d.totals;
  eq(t.transfer + t.feeTheirs + t.offset - t.add, t.invoiced, "振込額 + 先方負担の手数料 + 相殺 − 調整 = 請求額");
  eq(t.transfer + t.feeOurs + t.feeTheirs, t.outflow, "口座から出る額 = 振込額 + 手数料");
  const plan = PLAN.payPlan(db, "2031-11", {}).groups.find((g) => g.method === "bulk_transfer");
  eq([t.invoiced, t.transfer], [plan.rows.reduce((a, r) => a + r.invoiced, 0), plan.rows.reduce((a, r) => a + r.transfer, 0)], "支払予定表の総合振込と同じ");
  eq([d.byStore.reduce((a, x) => a + x.amount, 0), d.byAccount.reduce((a, x) => a + x.amount, 0), d.byBook.find((x) => x.book === "accrued").amount], [t.invoiced, t.invoiced, 22000], "店舗ごと・科目ごと・区分ごと");
  const v = vals(BUN.monthDocSheets(db, CTX("2031-11"), "transfer_detail")[0]);
  eq(v.find((x) => x[1] === "総計").slice(7, 15), [t.invoiced, t.offset, t.add, t.fee, "", t.transfer, t.outflow, t.paid], "Excel の総計");
  eq(v.find((x) => /消込額/.test(String(x[1])))[2], t.invoiced, "Excel の照合");
}

section("4. お客様の様式 (売上集計表・買掛一覧・振替伝票)");
{
  const db = payDb();
  const sheets = BUN.monthDocSheets(db, CTX("2031-10"), "ap_monthly");
  const v = vals(sheets[0]);
  eq(v[2], ["行ラベル", "合計 / 9月残", "合計 / 10月仕入", "合計 / 10月支払", "合計 / 10月残", "合計 / 11月支払"], "買掛一覧の見出し (前月残・仕入・支払・残・翌月支払)");
  const a = APM.apMonthly(db, "2031-10", { scope: "bulk" });
  const total = v.find((x) => x[0] === "総計");
  eq(total.slice(1, 6), [a.totals.opening, a.totals.purchases, a.totals.payments, a.totals.closing, 59000], "総計 = 買掛一覧・翌月支払 = 翌月までに支払う分 (翌々月の支払は入れない)");
  eq(a.totals.closing, 63000, "当月残");
  const det = vals(sheets[1]);
  ok(det.some((r) => r.includes("みなと材料") && r.includes("襖材料")) && det.some((r) => String(r.join("|")).includes("☆")), "明細のシート (店舗 × 科目・非インボイスの印)");
  eq(formulaErrors(back(sheets)), [], "買掛一覧の数式と値が合う");
  eq(BUN.monthDocCsvSheets(db, CTX("2031-10"), "ap_monthly").length, 1, "CSV は 1 つの表だけ");
  const sdb = salesDb();
  const sales = BUN.monthDocSheets(sdb, CTX("2031-10"), "sales_summary");
  eq(formulaErrors(back(sales)), [], "売上集計表の数式と値が合う");
  const sv = vals(sales[0]);
  eq([sv[0][0], sv[0][1], sv[0][2]], ["2031年", "10月", "売上集計表"], "売上集計表の見出し");
  eq(sv[1].slice(1, 6), ["本部", "合志店", "玉名店", "中央店", "西店"].map((n, i) => sv[1][i + 1]), "店舗の列");
  ok(/本部/.test(sv[1][1]) && /合志/.test(sv[1][2]) && /玉名/.test(sv[1][3]) && /中央/.test(sv[1][4]) && /西/.test(sv[1][5]), "店舗の並びはいまの表と同じ");
  eq(sv.find((r) => r[0] === "合計").at(8), sdb.orders.reduce((x, o) => x + o.total, 0), "税込の合計 = 当月売上");
  const slips = BUN.monthDocSheets(sdb, CTX("2031-10"), "transfer_slips");
  const sl = vals(slips[0]);
  const list = TS.transferSlips(sdb, TS.slipMonth("2031-10"));
  eq(sl[2], ["金額", "日付", "科目", "摘要", "", "", "科目", "金額"], "振替伝票の並び (借方 金額・日付・科目 / 摘要 / 貸方 科目・金額)");
  eq(sl.slice(3, 3 + list.length).map((r) => [r[0], r[2], r[6], r[7]]), list.map((x) => [x.amount, x.debit, x.credit, x.amount]), "振替伝票の行 = 振替伝票の明細");
  eq([sl.at(-1)[0], sl.at(-1)[7]], [list.reduce((x, y) => x + y.amount, 0), list.reduce((x, y) => x + y.amount, 0)], "借方の合計 = 貸方の合計");
  eq(formulaErrors(back(slips)), [], "振替伝票の数式と値が合う");
  ok(slips.length === 3 && BUN.monthDocCsvSheets(sdb, CTX("2031-10"), "transfer_slips").length === 2, "明細・残高の確認のシートも残る");
}

/* ---------------- 引き継ぎ ---------------- */
const MASTER = [
  ["取引先マスター"],
  ["コード", "取引先", "支払サイト(月)", "手数料負担", "手数料(円)", "非インボイス"],
  ["1", "みなと材料㈱", "1", "先方", "165", ""],
  ["2", "やま畳床 (有)", "2", "当方", "", ""],
  ["3", "広告のやまだ", "1", "", "", "非"],
  ["4", "もり襖店", "", "当方", "330", ""],
  ["4", "もり襖店 (重複)", "1", "", "", ""],
];
const LEDGER = [
  ["コード", "取引先", "店舗", "科目", "2031-08 仕入", "2031-08 支払", "2031-08 残高", "2031-09 仕入", "2031-09 支払", "2031-09 残高", "2031-10 仕入", "2031-10 支払", "2031-10 残高", "2031-11 仕入", "2031-11 支払", "2031-11 残高"],
  ["1", "みなと材料", "合志", "畳材料(団地分)ダンチ", "10,000", "", "10,000", "20,000", "10,000", "20,000", "30,000", "20,000", "30,000", "", "30,000", ""],
  ["1", "みなと材料", "玉名", "襖材料", "", "", "", "", "", "", "5,000", "", "5,000", "", "5,000", ""],
  ["2", "やま畳床", "合志", "畳材料", "7,000", "", "7,000", "8,000", "", "15,000", "9,000", "7,000", "17,000", "", "8,000", "9,000"],
  ["3", "広告のやまだ", "本部", "未払金", "", "", "", "", "", "", "22,000", "", "22,000", "", "", ""],
  ["4", "もり襖店", "謎", "襖材料", "", "", "", "", "", "", "3,000", "", "3,000", "", "", ""],
];
const PLANSHEET = [["支払予定表"], [], ["畳"], ["みなと材料"], ["やま畳床"], ["畳 計"], ["知らない商店"], ["リフォーム 計"]];
const TODAY = "2031-11-20";

section("5. 引き継ぎの読み取りと計画 (何も書かない)");
let file;
{
  file = TK.readTakeover([{ name: "マスタ", rows: MASTER }, { name: "月別買掛入力", rows: LEDGER }, { name: "支払.xlsx / 2031.10", rows: PLANSHEET }]);
  eq([file.suppliers.length, file.lines.length, file.months.length, file.planSheet], [4, 5, 4, "2031.10"], "仕入先・月別の行・月・支払予定表のシート");
  ok(file.problems.some((p) => /同じコード 4/.test(p)), "同じコードが 2 つあれば知らせる");
  eq([file.suppliers[0].feeBearer, file.suppliers[0].fee, file.suppliers[2].nonInvoice, file.lines[0].account], ["theirs", 165, true, "畳材料(団地分)"], "手数料・非インボイス・科目のふりがなを外す");
  eq([TK.latestBilledMonth(file), TK.prevMonthOf("2031-01"), TK.prevMonthOf("2031-03", 3)], ["2031-10", "2030-12", "2030-12"], "仕入の入っている一番新しい月");
  const db = makeDb();
  const before = JSON.stringify(db);
  const plan = TK.planTakeover(db, file, "2031-10", TODAY);
  eq(JSON.stringify(db), before, "計画は何も書かない");
  eq(plan.suppliers.map((s) => [s.code, s.action, s.values.payMonthOffset, s.values.payProfile.bookAs, s.values.payProfile.planGroup, s.values.payProfile.planOrder]), [["1", "create", 1, undefined, "tatami", 1], ["2", "create", 2, undefined, "tatami", 2], ["3", "create", 1, "accrued", undefined, undefined], ["4", "create", undefined, undefined, undefined, undefined]], "仕入先の支払条件・未払金・支払予定表の欄と並び");
  eq(plan.openings.map((o) => [o.code, o.billed, o.amount, o.book, o.dueDate, o.splits.length]), [["1", "2031-10", 35000, "payable", "2031-11-30", 2], ["2", "2031-09", 8000, "payable", "2031-11-30", 1], ["2", "2031-10", 9000, "payable", "2031-12-31", 1], ["3", "2031-10", 22000, "accrued", "2031-11-30", 1], ["4", "2031-10", 3000, "payable", "2031-11-30", 1]], "支払サイト 1 か月 = その月・2 か月 = 前の月とその月の請求が残る");
  eq([plan.totals, plan.blocked], [{ workbook: 77000, opening: 77000, diff: 0 }, undefined], "表の残高と一致");
  ok(["支払サイトが空", "店舗「謎」", "知らない商店"].every((t) => plan.problems.some((p) => p.includes(t))), "決められないところは知らせる");
  ok(/まだ入っていません/.test(TK.planTakeover(db, file, "2031-11", "2031-12-10").blocked), "仕入の入っていない月は取り込まない");
  ok(/まだ終わっていません/.test(TK.planTakeover(db, file, "2031-10", "2031-10-20").blocked), "終わっていない月は取り込まない");
  ok(TK.planTakeover(db, file, "2031-10", "2031-12-05").problems.some((p) => /支払日を過ぎた請求 4 件/.test(p)), "支払日を過ぎた分を知らせる");
  const bad = structuredClone(file);
  bad.lines[0].months["2031-10"].balance = 99000;
  const bp = TK.planTakeover(db, bad, "2031-10", TODAY);
  eq([bp.totals.diff, bp.checks.filter((c) => c.diff).map((c) => c.code)], [-69000, ["1"]], "残高の合わない仕入先を出す");
  const neg = structuredClone(file);
  neg.lines[4].months["2031-10"] = { bill: -3000, pay: 0, balance: -3000 };
  const np = TK.planTakeover(db, neg, "2031-10", TODAY);
  ok(!np.openings.some((o) => o.code === "4") && np.problems.some((p) => /マイナス/.test(p)), "マイナスの仕入は請求書にしない (知らせる)");
  const orphan = structuredClone(file);
  orphan.lines.push({ row: 9, code: "99", name: "なぞ", storeRaw: "合志", account: "畳材料", months: { "2031-10": { bill: 1, pay: 0, balance: 1 } } });
  ok(/取引先マスターにない/.test(TK.planTakeover(db, orphan, "2031-10", TODAY).blocked), "マスターにないコードの残高があれば取り込まない");
  eq([TK.supplierKey("みなと材料㈱"), TK.supplierKey("（株）ミナト・材料"), TK.supplierKey("有限会社 やま畳床")], ["みなと材料", "ミナト材料", "やま畳床"], "会社の種類・記号・空白を除いて照合");
  // 登録済みの仕入先
  const d2 = makeDb();
  d2.suppliers = [{ id: "x1", name: "株式会社みなと材料", category: "畳表", paymentTerms: "月末締め翌月25日払い", closingDay: 31, payMonthOffset: 1, payDay: 25, payMethod: "transfer", payProfile: { fee: 440 }, createdAt: at, updatedAt: at }, { id: "x2", name: "やま畳床", category: "", paymentTerms: "", closingDay: 31, createdAt: at, updatedAt: at }, { id: "x3", name: "もり襖店", category: "", closingDay: 31, createdAt: at, updatedAt: at }, { id: "x4", name: "もり襖店", category: "", closingDay: 31, createdAt: at, updatedAt: at }];
  const p2 = TK.planTakeover(d2, file, "2031-10", TODAY);
  eq(p2.suppliers.map((s) => [s.code, s.action, s.supplierId]), [["1", "fill", "x1"], ["2", "fill", "x2"], ["3", "create", undefined], ["4", "same", undefined]], "名前の同じ仕入先に当てる・同じ名前が 2 件なら登録しない (知らせる)");
  ok(p2.problems.some((p) => /同じ名前の仕入先が 2 件/.test(p)), "同じ名前が 2 件");
  TK.applySuppliers(d2, p2, () => "new", at);
  eq([d2.suppliers[0].name, d2.suppliers[0].payDay, d2.suppliers[0].payMethod, d2.suppliers[0].payProfile.fee, d2.suppliers[0].payProfile.code, d2.suppliers[1].payMethod, d2.suppliers[1].payMonthOffset], ["株式会社みなと材料", 25, "transfer", 440, "1", "bulk_transfer", 2], "登録済みの値は変えず、空の項目だけ入れる");
}

section("5b. 従来の買掛一覧 + 支払予定表から引き継ぐ (お客様のご連絡 2026-12-04「■5」)");
{
  // 買掛一覧の月の写しのシート (「13.9」= 令和13年9月 = 2031-09)。左から 5月残 → 6月仕入・支払・残 … (12 月の次は翌年)
  const months = ["6", "7", "8", "9", "10", "11", "12", "1"];
  const head = ["コード", "仕入れ先", "店舗", "科目", "5月残", ...months.flatMap((m) => [`${m}月仕入`, `${m}月支払`, `${m}月残`])];
  const row = (code, name, store, account, cells) => [code, name, store, account, "0", ...months.flatMap((m) => cells[m] ?? ["", "", "0"])];
  const LEDGER2 = [
    ["", "1ヶ月サイト：色なし"],
    ["【税込】", "2ヶ月サイト：色あり"],
    head,
    // 1 か月サイト: 9 月の仕入を 10 月に払う (10 月の支払は予定として入っている)
    row("1", "みなと材料", "合志", "畳材料", { 8: ["10,000", "", "10,000"], 9: ["20,000", "10,000", "20,000"], 10: ["", "20,000", "0"] }),
    // 2 か月サイト: 8 月・9 月の仕入が残る。10 月の支払は 8 月分だけ
    row("2", "やま", "玉名", "畳材料", { 8: ["7,000", "", "7,000"], 9: ["8,000", "", "15,000"], 10: ["", "7,000", "8,000"] }),
    row("2", "やま畳床", "玉名", "販売促進費", {}),
    // 支払が遅れた請求 (8 月分を 9 月に払わず、10 月に払う予定)
    row("3", "おくれ内装（工事）コウジ", "本部", "リフォーム外注", { 8: ["30,800", "", "30,800"], 9: ["", "", "30,800"], 10: ["", "30,800", "0"] }),
    // 残が仕入より多い (表の始まりより前の残)
    row("4", "まえの商店", "中央", "未払金", { 9: ["1,000", "", "5,000"], 10: ["", "5,000", "0"] }),
  ];
  const OLD = row("1", "みなと材料", "合志", "畳材料", { 8: ["99,999", "", "99,999"] });
  const PLAN2 = [
    ["", "", "令和13年10月 支払予定表", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "振込手数料一覧", "", "負担", "支払サイト（月）"],
    [],
    ["", "前月残", "9月仕入", "今月支払"],
    ["みなと材料", "", "20,000", "165", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "畳", "みなと材料", "165", "先方", "1"],
    ["やま畳床", "7,000", "8,000", "165", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "やま畳床", "495", "当方", "2"],
    ["畳 計"],
  ];
  const f2 = TK.readTakeover([
    { name: "買掛一覧R13年度.xlsx / 13.8", rows: [LEDGER2[0], LEDGER2[1], head, OLD] },
    { name: "買掛一覧R13年度.xlsx / 13.9", rows: LEDGER2 },
    { name: "買掛一覧R13年度.xlsx / 13.9買掛一覧", rows: [["行ラベル", "合計 / 10月支払"], ["1"], ["みなと材料", "20,000"]] },
    { name: "支払予定表.xlsx / 2031.10", rows: PLAN2 },
  ]);
  eq([f2.kind, f2.ledgerSheet, f2.lines.length, f2.months.slice(0, 2), f2.months.at(-1)], ["ledger", "13.9", 5, ["2031-05", "2031-06"], "2032-01"], "一番新しい月のシートだけを読む・年は表の名前 (令和) から・12 月の次は翌年");
  eq(f2.suppliers.map((x) => [x.code, x.name, x.site, x.fee, x.feeBearer]), [["1", "みなと材料", 1, 165, "theirs"], ["2", "やま畳床", 2, 495, "ours"], ["3", "おくれ内装(工事)", undefined, undefined, undefined], ["4", "まえの商店", undefined, undefined, undefined]], "仕入先 = 買掛一覧のコードと一番長い名前 (ふりがなは外す)・手数料と支払サイトは振込手数料一覧から");
  ok(f2.problems.some((p) => /非インボイス/.test(p)), "非インボイス (色) は読めないと知らせる");
  const db = makeDb();
  const p = TK.planTakeover(db, f2, "2031-09", TODAY);
  eq([p.source, p.totals, p.blocked], ["ledger", { workbook: 70800, opening: 70800, diff: 0 }, undefined], "表の「残」と引き継ぐ請求が一致");
  eq(p.openings.map((o) => [o.code, o.billed, o.amount, o.book, o.dueDate]), [
    ["1", "2031-09", 20000, "payable", "2031-10-31"],
    ["2", "2031-08", 7000, "payable", "2031-10-31"],
    ["2", "2031-09", 8000, "payable", "2031-11-30"],
    ["3", "2031-08", 30800, "payable", "2031-10-31"],
    ["4", "2031-09", 5000, "accrued", "2031-10-31"],
  ], "残を新しい月の仕入から順に割り当てる・支払予定日は買掛一覧の翌月の支払 (古い請求から) → なければ翌々月");
  ok(p.problems.some((x) => /まえの商店.*4,000 円多い/.test(x)), "残が仕入より多いときは知らせる (一番古い月に入れる)");
  ok(p.problems.some((x) => /支払サイトより遅れて残っている請求 .*おくれ内装\(工事\) 8月分/.test(x)), "支払サイトより遅れて残っている請求を知らせる");
  // 翌月の支払がまだ入っていない買掛一覧: 支払サイトから
  const f3 = structuredClone(f2);
  for (const l of f3.lines) delete l.months["2031-10"];
  f3.months = f3.months.filter((m) => m !== "2031-10");
  const p3 = TK.planTakeover(db, f3, "2031-09", TODAY);
  eq(p3.openings.filter((o) => o.code === "2").map((o) => o.dueDate), ["2031-10-31", "2031-11-30"], "翌月の支払がなければ支払サイト (2 か月) から");
  ok(p3.problems.some((x) => /支払がまだ入っていない/.test(x)), "そのことを知らせる");
  TK.applySuppliers(db, p, () => `s${db.suppliers.length}`, at);
  const list = TK.applyOpenings(db, p, "u_admin", at, () => "AP-x");
  eq([list.length, list[0].description], [5, "以前の買掛残高の引き継ぎ (9月分・買掛一覧の表から)"], "支払待ちの請求書にする (買掛一覧の表から)");
}

section("6. 引き継ぎの操作 (読み込む → 確かめる → 取り込む → 取り消す)");
{
  await store.mutate((x) => {
    const d = makeDb();
    for (const k of Object.keys(d)) x[k] = d[k];
  });
  // 操作は今日の日付で確かめるため、表の月を「先月まで」にずらす (2031-10 → 先月)
  const { toDateKey } = await imp("lib/format.ts");
  const today = toDateKey(new Date());
  const cur = today.slice(0, 7);
  const monthOf = { "2031-08": TK.prevMonthOf(cur, 3), "2031-09": TK.prevMonthOf(cur, 2), "2031-10": TK.prevMonthOf(cur, 1), "2031-11": cur };
  const last = monthOf["2031-10"];
  const num = (v) => (/^\d[\d,]*$/.test(v) ? Number(v.replace(/,/g, "")) : v);
  const shifted = LEDGER.map((r, i) => r.map((v, k) => (i === 0 ? v.replace(/^2031-\d\d/, (m) => monthOf[m]) : k >= 4 ? num(v) : v)));
  const xlsx = XW.writeXlsx([{ name: "取引先マスター", rows: MASTER }, { name: "メモ", rows: [["関係のない表"]] }, { name: "月別買掛入力", rows: shifted }]);
  const planX = XW.writeXlsx([{ name: "2031.10", rows: PLANSHEET }]);
  const upload = (files) => {
    const fd = new FormData();
    for (const [name, buf] of files) fd.append("files", new File([buf], name));
    return fd;
  };
  let r = await act(mgr, () => A_TK.readTakeoverFiles(upload([["買掛.xlsx", xlsx]])));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は引き継ぎできない");
  r = await act(office, () => A_TK.readTakeoverFiles(upload([["買掛.pdf", xlsx]])));
  ok(/Excel/.test(r.err ?? ""), "Excel でないファイルは断る");
  r = await act(office, () => A_TK.readTakeoverFiles(upload([["壊れた.xlsx", Buffer.from("PK壊れた")]])));
  ok(r.err && !/Error|undefined/.test(r.err), `壊れたファイルは分かる言葉で断る (${r.err})`);
  r = await act(office, () => A_TK.readTakeoverFiles(upload([["支払.xlsx", planX]])));
  ok(/仕入先の表が見つかりません.*買掛一覧/.test(r.err ?? ""), "仕入先の表 (買掛一覧・取引先マスター) のないファイルは断る");
  eq(store.getDb().suppliers.length, 0, "断ったときは何も登録しない");
  r = await act(office, () => A_TK.readTakeoverFiles(upload([["買掛.xlsx", xlsx], ["支払.xlsx", planX]])));
  const batch = r.sp?.get("batch");
  ok(batch && /仕入先 4 社/.test(r.msg ?? ""), `読み込み (${r.msg ?? r.err})`);
  const saved = await TKB.readTakeoverBatch(batch);
  eq([saved.file.suppliers.length, saved.file.lines.length, saved.file.planSheet, store.getDb().suppliers.length], [4, 5, "2031.10", 0], "読み込んだだけでは何も登録しない");
  eq(TK.planTakeover(store.getDb(), saved.file, last, today).totals, { workbook: 77000, opening: 77000, diff: 0 }, "Excel から読んでも残高が一致");
  eq([await TKB.readTakeoverBatch("../../x"), await TKB.readTakeoverBatch(undefined)], [null, null], "ほかのファイルは読めない");
  const go = (user, o) => act(user, () => A_TK.applyTakeover(form({ batch, month: last, ...o })));
  r = await go(office, { what: "suppliers" });
  ok(/確かめました/.test(r.err ?? "") && store.getDb().suppliers.length === 0, "確かめた印がなければ取り込まない");
  r = await go(mgr, { what: "suppliers", confirm: "on" });
  ok(r.err && store.getDb().suppliers.length === 0, "店長は送っても取り込めない");
  r = await go(office, { what: "openings", confirm: "on" });
  ok(/管理者/.test(r.err ?? "") && store.getDb().purchases.length === 0, "買掛残高は管理者だけ");
  r = await go(admin, { what: "openings", confirm: "on", month: cur });
  ok(r.err && store.getDb().purchases.length === 0 && store.getDb().suppliers.length === 0, `終わっていない月は断り、仕入先も登録しない (${r.err})`);
  r = await go(office, { what: "suppliers", confirm: "on" });
  ok(/4 社登録/.test(r.msg ?? ""), `仕入先だけを登録 (${r.msg ?? r.err})`);
  eq([store.getDb().suppliers.length, store.getDb().purchases.length, store.getDb().auditLogs.filter((a) => a.entity === "supplier").length], [4, 0, 4], "仕入先だけ・変更履歴も 1 社ずつ");
  r = await go(office, { what: "suppliers", confirm: "on" });
  ok(/新しく取り込むものはありません/.test(r.msg ?? "") && store.getDb().suppliers.length === 4, "もう一度実行しても増えない");
  r = await go(admin, { what: "openings", confirm: "on" });
  ok(/5 件 \(¥77,000\)/.test(r.msg ?? ""), `買掛残高を引き継ぐ (${r.msg ?? r.err})`);
  const db = store.getDb();
  eq([db.purchases.length, db.purchases.every((p) => OPEN.isOpeningPurchase(p) && p.status === "approved"), new Set(db.purchases.map((p) => p.number)).size, db.approvals.filter((a) => a.type === "purchase" && a.status === "approved").length], [5, true, 5, 5], "支払待ちの請求書になる (番号は重ならない・承認の記録も残る)");
  eq(await TKB.readTakeoverBatch(batch), null, "取り込んだあとは読み込んだ表を消す");
  eq(APM.apMonthly(db, last, { scope: "bulk" }).totals.closing, 77000, "買掛一覧の月末残 = 表の残高");
  eq(APM.apMonthly(db, cur, { scope: "bulk" }).totals.opening, 77000, "次の月の前月残");
  const plan = PLAN.payPlan(db, cur, {}).groups.find((g) => g.method === "bulk_transfer");
  eq(plan.rows.reduce((a, x) => a + x.invoiced, 0), 68000, "支払予定表に、今月払う分が入る (支払サイト 2 か月の分は次の月)");
  // 計上には数えない・支払の仕訳には入る
  const j = (kinds) => ACC.buildJournal(db, { from: `${monthOf["2031-08"]}-01`, to: `${cur}-31`, kinds });
  eq(j(["purchase"]).length, 0, "仕入の計上の仕訳に入れない (計上は引き継ぐ前の帳簿で済んでいる)");
  const rep = (d) => MG.managementReport(d, admin, { from: `${monthOf["2031-08"]}-01`, to: today });
  const dup = structuredClone(db);
  dup.purchases.push({ ...dup.purchases[0], id: "pur_normal", number: "AP-X", amount: 1234, splits: undefined });
  eq([rep(db).totals.purchases, rep(dup).totals.purchases], [0, 1234], "経営ダッシュボードの仕入に数えない (ふつうの請求書は数える)");
  await store.mutate((x) => {
    const p = x.purchases.find((y) => y.id === "ap_open_3_" + last.replace("-", "") + "a");
    p.status = "paid";
    p.paidAt = today;
    p.payMethod = "bulk_transfer";
  });
  eq(j(["payment"]).map((x) => [x.debit.account, x.credit.account, x.debit.amount]), [["未払金", "普通預金", 22000]], "支払の仕訳は 未払金 / 普通預金");
  // もう一度取り込んでも増えない
  r = await act(admin, () => A_TK.readTakeoverFiles(upload([["買掛.xlsx", xlsx]])));
  r = await act(admin, () => A_TK.applyTakeover(form({ batch: r.sp.get("batch"), month: last, what: "openings", confirm: "on" })));
  ok(/新しく取り込むものはありません/.test(r.msg ?? "") && store.getDb().purchases.length === 5, "同じ表をもう一度取り込んでも増えない");
  // 取り消し
  r = await act(office, () => A_TK.undoTakeover(form({ confirm: "on" })));
  ok(/管理者/.test(r.err ?? "") && store.getDb().purchases.length === 5, "取り消しは管理者だけ");
  r = await act(admin, () => A_TK.undoTakeover(form({})));
  ok(r.err && store.getDb().purchases.length === 5, "印がなければ取り消さない");
  r = await act(admin, () => A_TK.undoTakeover(form({ confirm: "on" })));
  eq([store.getDb().purchases.map((p) => p.status), /4 件を取り消しました.*1 件は残しています/.test(r.msg ?? ""), store.getDb().suppliers.length], [["paid"], true, 4], "未払いの分だけ取り消す (支払済みと仕入先は残る)");
  ok(store.getDb().auditLogs.filter((a) => a.action === "delete" && a.entity === "purchase").length === 4, "取り消しも変更履歴に残る");
  const d1 = await act(admin, () => A_TK.readTakeoverFiles(upload([["買掛.xlsx", xlsx]])));
  await act(admin, () => A_TK.discardTakeover(form({ batch: d1.sp.get("batch") })));
  eq(await TKB.readTakeoverBatch(d1.sp.get("batch")), null, "読み込んだ表を消せる");
}

section("7. 取引先コード (仕入先の画面)");
{
  const s1 = store.getDb().suppliers.find((s) => s.payProfile.code === "1");
  const f = (o = {}) => form({ name: s1.name, kind: "supplier", category: s1.category, paymentTerms: s1.paymentTerms, closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", supplierCode: "１", feeBearer: "theirs", fee: 165, planGroup: "tatami", planOrder: 1, ...o });
  let r = await act(admin, () => A_SUP.updateSupplier(s1.id, f({ phone: "096-000-0000" })));
  eq([r.err, store.getDb().suppliers.find((s) => s.id === s1.id).payProfile.code, store.getDb().suppliers.find((s) => s.id === s1.id).payProfile.fee], [null, "1", 165], "仕入先の画面で保存しても 取引先コード・手数料が残る (全角の数字も)");
  r = await act(admin, () => A_SUP.updateSupplier(s1.id, f({ supplierCode: "2" })));
  ok(/取引先コード 2 は「やま畳床/.test(r.err ?? "") && store.getDb().suppliers.find((s) => s.id === s1.id).payProfile.code === "1", "ほかの仕入先のコードは付けられない");
  r = await act(admin, () => A_SUP.createSupplier(f({ name: "新しい商店", supplierCode: "3" })));
  ok(/取引先コード 3/.test(r.err ?? "") && store.getDb().suppliers.length === 4, "新しい登録でも同じ");
  eq([PERM.canTakeOverPayables(admin), PERM.canTakeOverPayables(office), PERM.canTakeOverPayables(mgr), PERM.canTakeOverPayables({ ...admin, active: false })], [true, false, false, false], "買掛残高の引き継ぎは有効な管理者だけ");
}

section("8. 請求書のまとめてのメール (手元の SMTP サーバーで受け取って確かめる。外には送らない)");
{
  const { execFileSync } = await import("node:child_process");
  const tls = await import("node:tls");
  const key = path.join(work, "smtp.key");
  const crt = path.join(work, "smtp.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  const mails = [];
  const sockets = new Set();
  const server = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.setEncoding("latin1");
    let buf = "";
    let data = false;
    let cur = { to: [], raw: "" };
    sock.write("220 test ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d;
      for (;;) {
        if (data) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          cur.raw = buf.slice(0, end);
          buf = buf.slice(end + 5);
          data = false;
          mails.push(cur);
          cur = { to: [], raw: "" };
          sock.write("250 OK queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (/^EHLO/i.test(line)) sock.write("250-test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 20000000\r\n");
        else if (/^AUTH/i.test(line)) sock.write("235 ok\r\n");
        else if (/^RCPT TO:<([^>]+)>/i.test(line)) {
          const to = line.match(/<([^>]+)>/)[1];
          if (/^ng@/.test(to)) sock.write("550 no such user\r\n");
          else {
            cur.to.push(to);
            sock.write("250 ok\r\n");
          }
        } else if (/^DATA/i.test(line)) {
          data = true;
          sock.write("354 go\r\n");
        } else if (/^QUIT/i.test(line)) {
          sock.end("221 bye\r\n");
          return;
        } else sock.write("250 ok\r\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const A_BT = await imp("lib/actions/billing-today.ts");
  const SEND = await imp("lib/invoice-send.ts");
  Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(server.address().port), SMTP_SECURE: "true", SMTP_USER: "info@example.test", SMTP_PASSWORD: "x", MAIL_FROM: "info@example.test", NODE_TLS_REJECT_UNAUTHORIZED: "0" });
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  const d = salesDb();
  d.users = [admin, office, mgr];
  d.customers[0].email = "a@example.test";
  d.customers[1].email = "ng@example.test";
  d.customers[2].email = "b@example.test";
  d.customers[2].billingTerms = { closingDay: 20, payMonthOffset: 1, payDay: 31, sendBy: "email", sendTo: "keiri@example.test" };
  await store.mutate((x) => {
    for (const k of Object.keys(d)) x[k] = d[k];
  });
  let r = await act(admin, () => A_BT.mailInvoices(form({ ids: ["i1", "i2", "i3"] })));
  ok(/2 枚メールで送りました/.test(r.msg ?? "") && /INV-2031-0002/.test(r.err ?? ""), `3 枚のうち 2 枚を送り、届かない宛先を知らせる (${r.err})`);
  eq(mails.map((m) => m.to.join()).sort(), ["a@example.test", "keiri@example.test"], "お客様のメール・請求の送り先に 1 通ずつ");
  const b64 = (raw) => Buffer.from((raw.split(/\r\n\r\n/).find((x) => /^JVBERi/.test(x)) ?? "").split("\r\n--")[0].replace(/\s/g, ""), "base64");
  ok(mails.every((m) => /application\/pdf/.test(m.raw) && b64(m.raw).subarray(0, 5).toString() === "%PDF-" && b64(m.raw).length > 5000), "請求書の PDF が添付されている");
  ok(mails.every((m) => /^From: .*info@example\.test/m.test(m.raw) && /^Subject: /m.test(m.raw)), "送信元・件名");
  const state = (id) => SEND.sendIndex(store.getDb())(store.getDb().invoices.find((x) => x.id === id));
  ok(["i1", "i3"].every((id) => store.getDb().invoices.find((x) => x.id === id).sentAt) && !store.getDb().invoices.find((x) => x.id === "i2").sentAt, "送れた請求書だけが送付済みになる");
  eq([state("i1"), state("i3")], ["sent", "sent"], "送付の状況");
  eq([store.getDb().deliveries.map((x) => x.status).sort(), store.getDb().commLogs.filter((c) => /送付$/.test(c.subject)).length, store.getDb().auditLogs.filter((a) => a.action === "send").length], [["failed", "sent", "sent"], 2, 2], "送信履歴・やりとり履歴・変更履歴に残る");
  r = await act(admin, () => A_BT.mailInvoices(form({ ids: ["i9"] })));
  ok(/無効/.test(r.err ?? "") && mails.length === 2, "無効の請求書は送らない");
  r = await act(mgr, () => A_BT.mailInvoices(form({ ids: ["i2"] })));
  ok(/権限/.test(r.err ?? "") && mails.length === 2, "ほかの店舗の請求書は送れない");
  process.emitWarning = warn;
  globalThis.__ichijoyaSmtp?.transporter.close();
  for (const x of sockets) x.destroy();
  server.close();
  for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD", "MAIL_FROM", "NODE_TLS_REJECT_UNAUTHORIZED"]) delete process.env[k];
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
