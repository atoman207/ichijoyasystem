/**
 * 経理の第 1 段階 (2026-12-03): 請求・送付 / 売掛の月次資料 / 支払の一元管理 / 月末の確認・税理士への一括出力 のテスト
 *   node scripts/tests/finance/phase1.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-phase1-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "phase1-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-phase1",
  CRON_SECRET: "test-cron-phase1",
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
const B = await imp("lib/billing.ts");
const BT = await imp("lib/billing-today.ts");
const SEND = await imp("lib/invoice-send.ts");
const ARM = await imp("lib/ar-monthly.ts");
const ARL = await imp("lib/ar-ledger.ts");
const OPEN = await imp("lib/ar-opening.ts");
const SUM = await imp("lib/sales-summary.ts");
const BOOK = await imp("lib/payables/book.ts");
const LED = await imp("lib/payables/ledger.ts");
const ARR = await imp("lib/payables/arrival.ts");
const REC = await imp("lib/payables/recurring.ts");
const APM = await imp("lib/payables/ap-monthly.ts");
const SCH = await imp("lib/payables/schedule.ts");
const MATCH = await imp("lib/payables/match.ts");
const CLOSE = await imp("lib/accountant/month-close.ts");
const BUNDLE = await imp("lib/accountant/bundle.ts");
const ACC = await imp("lib/accounting.ts");
const XW = await imp("lib/xlsx-write.ts");
const XR = await imp("lib/xlsx.ts");
const XLSX = createRequire(import.meta.url)("xlsx");
const P = await imp("lib/payments.ts");
const A_INV = await imp("lib/actions/invoices.ts");
const A_BT = await imp("lib/actions/billing-today.ts");
const A_BILL = await imp("lib/actions/billing.ts");
const A_PUR = await imp("lib/actions/purchases.ts");
const A_SUP = await imp("lib/actions/suppliers.ts");
const A_PAY = await imp("lib/actions/payables.ts");
const A_CASH = await imp("lib/actions/cashbook.ts");
const A_ACC = await imp("lib/actions/accountant.ts");
const { toDateKey } = await imp("lib/format.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi");
const ALL = () => true;
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [
    { id: "koshi", code: "KS", name: "合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
    { id: "tamana", code: "TM", name: "玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
    { id: "hq", code: "HQ", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#555555", address: "", phone: "" },
  ];
  db.users = [admin, mgr, staff];
  const c = (id, name, type, extra = {}) => ({ id, code: id.toUpperCase(), name, kana: "", type, phone: "", address: "", storeId: "koshi", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at, ...extra });
  db.customers = [c("c1", "個人 花子", "individual"), c("c2", "建設 太郎工業", "corporate", { billingTerms: { batch: true, closingDay: 20, payMonthOffset: 1, payDay: 31, sendBy: "email", sendTo: "keiri@example.test" } }), c("c3", "五日締 商事", "corporate", { billingTerms: { batch: true, closingDay: 31, every5: true, payMonthOffset: 1, payDay: 31 } })];
  return db;
}
let seq = 0;
const order = (db, o) => {
  const row = { id: o.id ?? `o${++seq}`, number: o.number ?? `O-${++seq}`, customerId: "c1", storeId: "koshi", title: "表替え", status: "completed", total: 110000, category: "tatami", workerIds: [], progressNotes: [], createdBy: "u_staff", createdAt: at, updatedAt: at, contractDate: "2031-03-01", ...o };
  if (o.salesDate) row.completedAt = o.salesDate;
  db.orders.push(row);
  return row;
};
const invoice = (db, i) => {
  const row = { id: i.id ?? `i${++seq}`, number: i.number ?? `INV-${++seq}`, customerId: "c1", storeId: "koshi", orderId: "", total: 110000, subtotal: 100000, tax: 10000, paidAmount: 0, status: "issued", issueDate: "2031-03-10", dueDate: "2031-03-31", sentVia: "mail", createdBy: "u_staff", createdAt: "2031-03-10T00:00:00.000Z", updatedAt: at, ...i };
  db.invoices.push(row);
  return row;
};
const purchase = (db, p) => {
  const row = { id: p.id ?? `p${++seq}`, number: p.number ?? `AP-${++seq}`, supplierId: "s1", storeId: "koshi", invoiceDate: "2031-03-31", dueDate: "2031-04-30", amount: 11000, taxAmount: 1000, description: "", status: "approved", source: "manual", registeredBy: "u_admin", account: "仕入高", createdAt: at, updatedAt: at, ...p };
  db.purchases.push(row);
  return row;
};

/* ================================================================== */
section("1. 請求の締め (5 日ごと) と請求の方法");
{
  eq(B.closingPeriods("2031-02", { closingDay: 31, every5: true }).map((p) => `${p.from.slice(8)}-${p.to.slice(8)}`), ["01-05", "06-10", "11-15", "16-20", "21-25", "26-28"], "5 日ごとの締めの期間 (2 月は 28 日まで)");
  eq(B.closingPeriods("2031-03", { closingDay: 20 }), [{ from: "2031-02-21", to: "2031-03-20" }], "20 日締めはこれまでどおり 1 回");
  eq([B.closingDateFor("2031-03-06", { closingDay: 31, every5: true }), B.closingDateFor("2031-03-31", { closingDay: 31, every5: true }), B.closingDateFor("2031-03-21", { closingDay: 20 })], ["2031-03-10", "2031-03-31", "2031-04-20"], "その日を含む締め日");
  const t = B.normalizeTerms({ batch: true, closingDay: 31, payMonthOffset: 1, payDay: 31, every5: true, sendBy: "form", sendTo: " 経理 ", sendMemo: "指定の用紙" });
  eq([t.every5, t.sendBy, t.sendTo, t.sendMemo], [true, "form", "経理", "指定の用紙"], "請求の方法・送り先・手順を持つ");
  eq(B.normalizeTerms({ batch: true, sendBy: "x" }).sendBy ?? null, null, "知らない方法は空にする");
  eq(B.batchDueDate("2031-03-10", t), "2031-04-30", "5 日ごとの締めの支払期限 (翌月末)");
  eq(B.termsText(t), "5 日ごとの締め 翌月末日払い", "条件の表示");
  const db = makeDb();
  order(db, { id: "a1", customerId: "c3", salesDate: "2031-03-03" });
  order(db, { id: "a2", customerId: "c3", salesDate: "2031-03-08" });
  order(db, { id: "a3", customerId: "c3", salesDate: "2031-02-27" });
  const g = B.batchGroups(db, "2031-03", ALL);
  eq(g.map((x) => [x.closingDate, x.orders.map((o) => o.order.id), x.orders.some((o) => o.earlier)]), [["2031-03-05", ["a3", "a1"], true], ["2031-03-10", ["a2"], false]], "締めごとに分かれ、前の締めの未請求は最初の締めに入る");
}

section("2. 送付の状況");
{
  const inv = { status: "issued", createdAt: "2031-03-10T00:00:00.000Z", sentVia: "mail" };
  eq([SEND.sendStateOf(inv), SEND.sendStateOf({ ...inv, sentAt: at }), SEND.sendStateOf({ ...inv, status: "void" }), SEND.sendStateOf({ ...inv, createdAt: "2026-11-01T00:00:00.000Z" })], ["unsent", "sent", "none", "legacy"], "未送付 / 送付済み / 無効は対象外 / 以前の請求書は記録なし");
  eq([SEND.sendStateOf({ ...inv, sentVia: "visit" }, "2031-03-11T00:00:00.000Z"), SEND.sendStateOf({ ...inv, sentVia: "visit", unsentAt: "2031-03-12T00:00:00.000Z" }, "2031-03-11T00:00:00.000Z"), SEND.sendStateOf(inv, "2031-03-11T00:00:00.000Z")], ["handed", "unsent", "unsent"], "手渡しは印刷でお渡し済み・未送付に戻せる・郵送は印刷だけでは送付済みにしない");
  const outs = [{ kind: "invoice", refId: "x", at: "2031-03-11T00:00:00Z" }, { kind: "invoice", doc: "delivery", refId: "x", at: "2031-03-20T00:00:00Z" }];
  eq(SEND.lastPrinted(outs).get("x"), "2031-03-11T00:00:00Z", "納品書の出力は数えない");
  const db = makeDb();
  eq([SEND.sendByOf(db.customers[1]).by, SEND.sendByOf(db.customers[0]).by, SEND.billingEmailOf(db.customers[1]), SEND.billingEmailOf({ email: "a@b.jp" })], ["email", "visit", "keiri@example.test", "a@b.jp"], "請求の方法と送り先のメール");
}

section("3. 今日の請求・送付");
{
  const db = makeDb();
  order(db, { id: "t1", customerId: "c2", salesDate: "2031-03-18" });
  order(db, { id: "t2", customerId: "c2", salesDate: "2031-03-25" });
  order(db, { id: "t3", customerId: "c1", salesDate: "2031-03-10" });
  const paid = order(db, { id: "t4", customerId: "c1", salesDate: "2031-03-01", status: "paid" });
  invoice(db, { id: "ip", orderId: paid.id, paidAmount: 110000, status: "paid" });
  const un = order(db, { id: "t5", customerId: "c1", salesDate: "2031-03-01", status: "invoiced" });
  invoice(db, { id: "iu", orderId: un.id, dueDate: "2031-03-15" });
  const pre = order(db, { id: "t6", customerId: "c1", status: "scheduled" });
  invoice(db, { id: "ipre", orderId: pre.id, sentVia: "visit", paidAmount: 50000 });
  const t = BT.todayBilling(db, "2031-03-22", ALL);
  eq(t.closings.map((g) => [g.customer.id, g.closingDate, g.from, g.dueDate, g.orders.map((o) => o.order.id)]), [["c2", "2031-03-20", "2031-02-21", "2031-04-30", ["t1"]]], "締め日を過ぎた取引先だけ (次の締めの案件は出さない)");
  eq(t.uninvoiced.map((r) => r.order.id), ["t3"], "案件ごとに請求するお客様の請求書のない完了案件");
  eq([t.unsent.map((r) => r.invoice.id), t.overdue.map((r) => [r.invoice.id, r.days])], [["iu"], [["iu", 7]]], "未送付と支払期限を過ぎた未入金");
  eq(t.excluded, { settled: 1, advance: 1 }, "支払い済み・施工完了前の前受は自動で外す");
}

section("4. まとめての発行・メール・送付済み (操作)");
{
  const db0 = makeDb();
  order(db0, { id: "b1", customerId: "c2", salesDate: "2026-11-10" });
  order(db0, { id: "b2", customerId: "c2", salesDate: "2026-11-15" });
  const ready = { workStaff: { survey: { userIds: [], none: true }, pickup: { userIds: [], none: true }, delivery: { userIds: [], none: true }, install: { userIds: [], none: true }, confirmedAt: at, confirmedBy: "u_admin" }, posting: { status: "none", at, by: "u_admin" } };
  order(db0, { id: "b3", customerId: "c1", salesDate: "2026-11-20" });
  order(db0, { id: "b4", customerId: "c1", salesDate: "2026-11-20", ...ready });
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  let t = BT.todayBilling(store.getDb(), toDateKey(new Date()), ALL);
  let r = await act(staff, () => A_BT.issueClosings(form({ keys: t.closings.map((g) => g.key) })));
  ok(/店長・本部/.test(r.err ?? ""), "店舗スタッフはまとめて発行できない");
  r = await act(admin, () => A_BT.issueClosings(form({ keys: t.closings.map((g) => g.key) })));
  const made = store.getDb().invoices.find((i) => i.customerId === "c2");
  ok(/1 枚発行/.test(r.msg ?? "") && made?.orderIds?.length === 2 && made.periodTo === "2026-11-20" && made.sentVia === "email", `締めのまとめ請求をまとめて発行 (${r.msg ?? r.err})`);
  eq(store.getDb().orders.filter((o) => o.customerId === "c2").map((o) => o.status), ["invoiced", "invoiced"], "案件は請求済になる");
  r = await act(admin, () => A_BT.issueClosings(form({ keys: t.closings.map((g) => g.key) })));
  ok(r.err && store.getDb().invoices.length === 1, "もう一度押しても二重に発行しない");
  r = await act(admin, () => A_BT.issueUninvoiced(form({ orderIds: ["b3", "b4"] })));
  ok(store.getDb().invoices.some((i) => i.orderId === "b4") && !store.getDb().invoices.some((i) => i.orderId === "b3") && /発行できなかった/.test(r.err ?? ""), `担当・ポスティングの未確定の案件は発行せず知らせる (${r.err})`);
  const state = SEND.sendIndex(store.getDb());
  const inv4 = store.getDb().invoices.find((i) => i.orderId === "b4");
  eq([state(made), state(inv4)], ["unsent", "unsent"], "発行しただけでは未送付");
  ok(!/お送りしました/.test(store.getDb().commLogs.map((c) => c.body).join()), "発行の記録に「お送りしました」と書かない");
  r = await act(admin, () => A_BT.mailInvoices(form({ ids: [made.id] })));
  ok(/送信設定がありません/.test(r.err ?? ""), "メールの設定がなければ送らない");
  r = await act(mgr, () => A_INV.markInvoicesSent(form({ ids: [made.id, inv4.id], channel: "mail", how: "郵送", sentOn: toDateKey(new Date()) })));
  ok(/2 件/.test(r.msg ?? "") && store.getDb().invoices.every((i) => i.sentAt && i.sentBy === "u_mgr"), "まとめて送付済みにする");
  ok(store.getDb().commLogs.filter((c) => /送付$/.test(c.subject)).length === 2, "やりとり履歴に残る");
  r = await act(mgr, () => A_INV.unmarkInvoiceSent(made.id, form({})));
  eq(SEND.sendIndex(store.getDb())(store.getDb().invoices.find((i) => i.id === made.id)), "unsent", "未送付に戻せる");
  r = await act(mgr, () => A_INV.logInvoiceContact(made.id, form({ kind: "send", channel: "mail" })));
  ok(store.getDb().invoices.find((i) => i.id === made.id).sentAt, "送付の記録でも送付済みになる");
  r = await act(mgr, () => A_INV.logInvoiceContact(made.id, form({ kind: "reminder", channel: "phone", returnTo: "/invoices/today#overdue" })));
  ok(r.path === "/invoices/today" && /督促/.test(r.msg ?? ""), "督促の記録は元の画面へ戻る");
  r = await act(admin, () => A_INV.markInvoicesSent(form({ ids: [made.id], sentOn: "2099-01-01" })));
  ok(r.err, "先の日付では送付済みにできない");
  r = await act(admin, () => A_BILL.updateBillingTerms("c1", form({ closingDay: 31, payMonthOffset: 1, payDay: 31, sendBy: "email", sendTo: "まちがい" })));
  ok(/メールアドレス/.test(r.err ?? ""), "メールで送るときの送り先はメールアドレスだけ");
  r = await act(admin, () => A_BILL.updateBillingTerms("c1", form({ closingDay: 31, payMonthOffset: 1, payDay: 31, sendBy: "form", sendMemo: "指定の用紙に記入" })));
  const c1 = store.getDb().customers.find((c) => c.id === "c1");
  ok(c1.billingTerms.sendBy === "form" && /請求の方法を設定/.test(store.getDb().auditLogs.at(-1).summary) && !B.batchTerms(c1), "案件ごとの請求のお客様にも請求の方法を登録できる");
}

section("5. 月の売掛一覧 (コンパスの形)・入金の種類ごと・売上集計表");
{
  const db = makeDb();
  order(db, { id: "m0", customerId: "c2", salesDate: "2031-02-10", status: "invoiced", total: 55000 });
  invoice(db, { id: "v0", orderId: "m0", customerId: "c2", total: 55000, tax: 5000, issueDate: "2031-02-28", dueDate: "2031-03-31" });
  order(db, { id: "m1", customerId: "c1", salesDate: "2031-03-05", status: "invoiced", total: 110000, category: "tatami" });
  invoice(db, { id: "v1", orderId: "m1", total: 110000, tax: 10000, issueDate: "2031-03-05", items: [{ id: "x", name: "畳 表替え", qty: 6, unit: "畳", unitPrice: 8000, amount: 48000 }] });
  order(db, { id: "m2", customerId: "c1", storeId: "tamana", salesDate: "2031-03-20", status: "invoiced", total: 22000, category: "fusuma" });
  invoice(db, { id: "v2", orderId: "m2", storeId: "tamana", total: 22000, tax: 2000, issueDate: "2031-03-20" });
  db.payments = [
    { id: "pa", invoiceId: "v0", date: "2031-03-31", amount: 55000, method: "transfer", recordedBy: "u", createdAt: at },
    { id: "pb", invoiceId: "v1", date: "2031-03-05", amount: 60000, method: "card", recordedBy: "u", createdAt: at },
    { id: "pc", invoiceId: "v2", date: "2031-03-20", amount: 22000, method: "cash", recordedBy: "u", createdAt: at },
  ];
  const m = ARM.arMonthly(db, "2031-03", ALL);
  eq([m.diff, m.mismatches.length], [0, 0], "残高は一致");
  const bank = ARL.arLedger(db, m, "bank", undefined, ALL);
  const settle = ARL.arLedger(db, m, "settle", undefined, ALL);
  eq(bank.rows.map((r) => [r.code, r.opening, r.receipts, r.sales, r.closing]), [["C1", 0, 22000, 132000, 110000], ["C2", 55000, 55000, 0, 0]], "銀行の入金で減らす (コンパスと同じ): カードは入金まで残る");
  eq(settle.rows.map((r) => [r.code, r.closing]), [["C1", 50000], ["C2", 0]], "決済の日に減らす数え方");
  ok(bank.rows.concat(settle.rows).every((r) => r.opening + r.sales - r.receipts === r.closing), "どの行も 前残 + 売上 − 入金 = 当残");
  eq([bank.totals.sales, bank.totals.closing], [m.sales, m.closing.total], "合計は月次の表と一致");
  // 税理士に渡す形 = 決済の日 (税理士事務所の回答 2026-12-03「■2」)
  eq([settle.totals.closing, settle.totals.closing + m.closing.uncollected], [m.closing.receivable, bank.totals.closing], "決済の日: 当残 = 月末の売掛金。未収入金を足すと銀行の入金日の当残と同じ");
  eq([ARL.AR_BASIS, ARL.arBasisOf(undefined), ARL.arBasisOf("x"), ARL.arBasisOf("bank")], ["settle", "settle", "settle", "bank"], "既定は決済の日・銀行の入金日は選んだときだけ");
  const ctx = { month: "2031-03", inScope: ALL, canViewPurchase: () => true };
  const vals = (sheet) => sheet.rows.at(-1).map((c) => (c && typeof c === "object" ? c.v : c));
  eq([vals(BUNDLE.monthDocSheets(db, ctx, "ar_ledger")[0])[8], vals(BUNDLE.monthDocSheets(db, ctx, "ar_ledger_bank")[0])[8]], [50000, 110000], "一括出力の売掛一覧は決済の日の当残");
  eq(vals(BUNDLE.monthDocSheets(db, ctx, "uncollected")[0])[5], 60000, "カードの 60,000 は未収入金の明細に出る");
  const x = ARL.arLedgerRows(bank.rows, "2031-03");
  eq([x[0], x.at(-1).slice(5, 9), x[1][9]], [["得意先区分", "ID", "得意先コード", "得意先名（漢字）", "得意先名（カナ）", "前残", "当月入金", "当月売上", "当残", "対象年月"], [55000, 77000, 132000, 110000], "2031 年 03 月"], "列はコンパスの CSV と同じ");
  const k = ARL.receiptKinds(db, "2031-03", ALL);
  eq(k.rows.filter((r) => r.total).map((r) => [r.kind, r.total, r.byStore]), [["cash", 22000, { tamana: 22000 }], ["transfer", 55000, { koshi: 55000 }], ["card", 60000, { koshi: 60000 }]], "入金の種類ごと・店舗ごと");
  const s = SUM.salesSummary(db, "2031-03", ALL);
  eq([s.total.gross, s.total.gross === m.sales, s.total.net + s.total.tax === s.total.gross], [132000, true, true], "売上集計表の税込合計 = 売掛一覧の当月売上");
  eq([s.rows.find((r) => r.id === "fusuma").byStore.tamana, s.stores.map((x) => x.name)], [{ net: 20000, tax: 2000, gross: 22000 }, ["本部", "合志店", "玉名店"]], "品目 × 店舗 (本部が先頭)");
  eq(s.rows.reduce((a, r) => a + r.gross, 0), s.total.gross, "品目の合計 = 合計");
  eq(SUM.fiscalMonths("2031-03").slice(0, 2).concat(SUM.fiscalMonths("2031-03").at(-1)), ["2030-07", "2030-08", "2031-06"], "年度は 7 月〜翌 6 月");
  db.settings.push({ id: SUM.SUMMARY_PRIOR_ID, value: { months: { "2030-07": { tatami: 10, fusuma: 20, other: 30 } } }, updatedAt: at });
  eq(SUM.summaryYear(db, "2031-03", ALL).filter((r) => r.source !== "none").map((r) => [r.month, r.total, r.source]), [["2030-07", 60, "prior"], ["2031-02", s.total.net === 0 ? 0 : 50000, "system"], ["2031-03", 120000, "system"]], "以前の月は手入力の数字");
}

section("6. 以前の売掛残高 (コンパスの CSV)");
{
  const rows = [["得意先区分", "ID", "得意先コード", "得意先名（漢字）", "得意先名（カナ）", "前残", "当月入金", "当月売上", "当残", "対象年月"], ["建設", "", "19", "福田 建設", "ﾌｸﾀﾞ", "1", "0", "0", "1000", "2031 年 02 月"], ["個人", "", "662", "個人 花子", "ﾊﾅｺ", "0", "5", "5", "0", "2031 年 02 月"], ["", "", "", "", "", "", "", "", "1000", ""]];
  const p = OPEN.parseCompassAr(rows);
  eq([p.month, p.rows.length, p.total, p.fileTotal, p.rows[0].kana], ["2031-02", 1, 1000, 1000, "フクダ"], "当残のある得意先だけ・対象年月・ファイルの合計");
  ok(OPEN.parseCompassAr([["a"]]).error, "見出しのないファイルは断る");
  const o = { month: "2031-02", by: "u", at, rows: [{ id: "r1", code: "19", name: "福田 建設", amount: 1000, receipts: [{ id: "q", date: "2031-03-10", amount: 400, method: "transfer", by: "u", at }] }] };
  eq(OPEN.openingInMonth(o, "2031-03", ALL).map((r) => [r.opening, r.receipts, r.closing]), [[1000, 400, 600]], "月の動き");
  eq([OPEN.openingInMonth(o, "2031-02", ALL).length, OPEN.openingInMonth(o, "2031-04", ALL)[0].opening, OPEN.openingInMonth(o, "2031-03", (id) => id === "koshi").length], [0, 600, 0], "引き継いだ月より後だけ・店舗の決まっていない残高は全店舗のときだけ");
  const db = makeDb();
  const l = ARL.arLedger(db, ARM.arMonthly(db, "2031-03", ALL), "bank", o, ALL);
  eq(l.rows.map((r) => [r.name, r.opening, r.receipts, r.closing, r.carried]), [["福田 建設", 1000, 400, 600, 600]], "売掛一覧の前残に入る");
  // コンパスの残高のうちカードの入金待ち = 未収入金。決済の日の売掛一覧には入れず、未収入金の明細に出す
  const w = { ...o, rows: [...o.rows, { id: "r2", code: "662", name: "個人 花子", amount: 5000, waiting: "card", receipts: [{ id: "q2", date: "2031-03-15", amount: 2000, method: "transfer", by: "u", at }] }] };
  const am = ARM.arMonthly(db, "2031-03", ALL);
  eq([ARL.arLedger(db, am, "settle", w, ALL).totals.closing, ARL.arLedger(db, am, "bank", w, ALL).totals.closing], [600, 3600], "入金待ちの行は決済の日の売掛一覧に入れない (銀行の入金日の数え方では入る)");
  eq(OPEN.openingWaiting(w, "2031-03", ALL).map((x) => [x.kind, x.amount]), [["card", 3000]], "月末の入金待ちの残り");
  db.settings.push({ id: OPEN.AR_OPENING_ID, value: w, updatedAt: at });
  const us = BUNDLE.monthDocSheets(db, { month: "2031-03", inScope: ALL, canViewPurchase: () => true }, "uncollected")[0].rows.map((r) => r.map((c) => (c && typeof c === "object" ? c.v : c)));
  eq([us.at(-2), us.at(-1)[5]], [["(以前の残高)", "カード", "", "", "個人 花子", 3000], 3000], "未収入金の明細に以前の残高の行");
  eq([OPEN.isWaitingKind("paypay"), OPEN.isWaitingKind(""), OPEN.isWaitingKind("toString")], [true, false, false], "種類の値");
}

section("6b. 銀行への振込 1 回ごとの仕訳 (税理士事務所の回答 2026-12-03「■3」)");
{
  const db = makeDb();
  for (const [n, storeId, amount, method] of [[1, "koshi", 60000, "card"], [2, "koshi", 30000, "paypay"], [3, "tamana", 10001, "card"]]) {
    order(db, { id: `b${n}`, customerId: "c1", storeId, salesDate: "2031-03-05", status: "paid", total: amount });
    invoice(db, { id: `bv${n}`, orderId: `b${n}`, storeId, total: amount, tax: 0, issueDate: "2031-03-05" });
    db.payments.push({ id: `bp${n}`, invoiceId: `bv${n}`, date: "2031-03-05", amount, method, recordedBy: "u", createdAt: at, settledOn: "2031-03-15", settleId: "stl1" });
  }
  // まとめての記録のない以前の確認 (1 件ずつ)
  order(db, { id: "b4", customerId: "c1", salesDate: "2031-03-05", status: "paid", total: 5000 });
  invoice(db, { id: "bv4", orderId: "b4", total: 5000, tax: 0, issueDate: "2031-03-05" });
  db.payments.push({ id: "bp4", invoiceId: "bv4", date: "2031-03-05", amount: 5000, method: "card", recordedBy: "u", createdAt: at, settledOn: "2031-03-16" });
  db.settings.push({ id: "payment_settlements", value: { list: [{ id: "stl1", date: "2031-03-15", kinds: ["card", "paypay"], gross: 100001, deposit: 97001, fee: 3000, paymentIds: ["bp1", "bp2", "bp3"], storeIds: ["koshi", "tamana"], by: "u", at }] }, updatedAt: at });
  const st = (q = {}) => ACC.buildJournal(db, { from: "2031-03-01", to: "2031-03-31", kinds: ["settle"], ...q });
  const line = (r) => `${r.date} ${r.debit.account}/${r.credit.account} ${r.debit.amount} ${r.debit.dept ?? ""}`.trim();
  const all = st();
  eq(all.filter((r) => r.ref === "stl1").map(line).sort(), ["2031-03-15 普通預金/未収入金 87300 合志店", "2031-03-15 支払手数料/未収入金 1800 合志店", "2031-03-15 支払手数料/未収入金 900 合志店", "2031-03-15 普通預金/未収入金 9701 玉名店", "2031-03-15 支払手数料/未収入金 300 玉名店"].sort(), "振込 1 回 (2 店舗・3 件) = 店舗ごとに 普通預金・支払手数料 / 未収入金 (手数料はカードと電子決済で税区分が違うので分ける)");
  eq(all.filter((r) => r.ref === "stl1" && r.debit.account === "支払手数料").map((r) => `${r.debit.tax} ${r.debit.amount} ${r.credit.tax}`).sort(), ["課対仕入10% 900 対象外", "非課税仕入 1800 対象外", "非課税仕入 300 対象外"], "手数料の税区分: PayPay = 課税仕入 10%・カード = 非課税仕入");
  const total = (rows, account) => rows.filter((r) => r.ref === "stl1" && r.debit.account === account).reduce((a, r) => a + r.debit.amount, 0);
  eq([total(all, "普通預金"), total(all, "支払手数料")], [97001, 3000], "合計 = 通帳の入金額・手数料");
  eq([total(st({ storeId: "koshi" }), "普通預金") + total(st({ storeId: "tamana" }), "普通預金"), total(st({ storeId: "koshi" }), "支払手数料") + total(st({ storeId: "tamana" }), "支払手数料")], [97001, 3000], "店舗ごとに出しても合計は同じ (以前は複数の店舗の振込の手数料が抜けた)");
  eq(all.filter((r) => r.ref !== "stl1").map(line), ["2031-03-16 普通預金/未収入金 5000 合志店"], "振込の記録のない以前の確認は 1 件ずつのまま");
  ok(all.filter((r) => r.ref === "stl1").every((r) => /3 件 \(対象 100,001 円・手数料 3,000 円・入金 97,001 円\)/.test(r.memo)), "摘要に 件数・対象額・手数料・入金額");
  db.settings.push({ id: "accounting", value: { storeAsDepartment: false }, updatedAt: at });
  eq(st().filter((r) => r.ref === "stl1").map(line).sort(), ["2031-03-15 普通預金/未収入金 97001", "2031-03-15 支払手数料/未収入金 2100", "2031-03-15 支払手数料/未収入金 900"].sort(), "部門を使わなければ 通帳の 1 行 = 仕訳 1 行 + 手数料 (税区分ごと)");
  db.settings.find((x) => x.id === "accounting").value.taxFeeCard = "課対仕入10%";
  eq(st().filter((r) => r.ref === "stl1" && r.debit.account === "支払手数料").map((r) => [r.debit.tax, r.debit.amount]), [["課対仕入10%", 3000]], "税区分の設定をそろえると手数料は 1 行");
  eq(st({ from: "2031-03-16", to: "2031-03-31" }).map(line), ["2031-03-16 普通預金/未収入金 5000"], "期間の外の振込は出さない");
}

section("7. 計上の区分・店舗 × 科目の内訳・月の買掛一覧");
{
  eq([BOOK.bookAsOfMethod("bulk_transfer"), BOOK.bookAsOfMethod(undefined), BOOK.bookAsOfMethod("debit"), BOOK.bookAsOfMethod("cash")], ["payable", "payable", "expense", "expense"], "支払方法からの自動の区分 (総合振込・未設定 = 買掛金、ほかは支払時に計上)");
  eq(
    [
      BOOK.bookAsOf({ status: "paid", payMethod: "transfer", invoiceDate: "2031-03-31", paidAt: "2031-03-31" }, { payMethod: "bulk_transfer" }),
      BOOK.bookAsOf({ status: "paid", payMethod: "transfer", invoiceDate: "2031-03-31", paidAt: "2031-04-10" }, { payMethod: "bulk_transfer" }),
      BOOK.bookAsOf({ status: "paid", payMethod: "transfer", invoiceDate: "2031-03-31", paidAt: "2031-04-10" }, { payMethod: "transfer" }),
    ],
    ["expense", "payable", "expense"],
    "総合振込の仕入先に都度振込で払った: 同じ月なら支払時に計上・翌月なら計上済みの買掛金のまま",
  );
  eq([BOOK.bookAsOf({ status: "approved", bookAs: "accrued" }, { payMethod: "bulk_transfer" }), BOOK.bookAsOf({ status: "approved" }, { payMethod: "bulk_transfer", payProfile: { bookAs: "expense" } })], ["accrued", "expense"], "請求書の区分 → 仕入先の設定の順");
  const st = ["koshi", "tamana"];
  eq(BOOK.cleanSplits([{ storeId: "koshi", account: "畳材料", amount: 6000 }, { storeId: "koshi", account: "畳材料", amount: 1000 }, { storeId: "tamana", account: "襖材料", amount: 4000 }], 11000, st, ["畳材料", "襖材料"]).splits, [{ storeId: "koshi", account: "畳材料", amount: 7000 }, { storeId: "tamana", account: "襖材料", amount: 4000 }], "同じ店舗・科目はまとめる");
  ok(BOOK.cleanSplits([{ storeId: "koshi", account: "畳材料", amount: 6000 }], 11000, st, ["畳材料"]).error, "合計が請求書と合わなければ断る");
  const db = makeDb();
  db.suppliers = [{ id: "s1", name: "畳材料店", category: "", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", payProfile: { cycle: "monthly", feeBearer: "theirs", fee: 165 } }, { id: "s4", name: "広告社", category: "", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", payProfile: { bookAs: "accrued" } }, { id: "s2", name: "電力", category: "", paymentTerms: "", closingDay: 31, payMethod: "debit" }, { id: "s3", name: "佐藤", category: "", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", payProfile: { feeBearer: "ours", fee: 165 } }];
  purchase(db, { id: "p1", invoiceDate: "2031-02-28", amount: 11000, status: "paid", paidAt: "2031-03-31", payMethod: "bulk_transfer" });
  purchase(db, { id: "p2", invoiceDate: "2031-03-31", amount: 22000, splits: [{ storeId: "koshi", account: "畳材料", amount: 12000 }, { storeId: "tamana", account: "襖材料", amount: 10000 }] });
  purchase(db, { id: "p3", supplierId: "s2", invoiceDate: "2031-03-15", amount: 5000 });
  purchase(db, { id: "p4", invoiceDate: "2031-03-10", amount: 999, status: "rejected" });
  const a = APM.apMonthly(db, "2031-03", { scope: "bulk" });
  eq(a.suppliers.map((s) => [s.name, s.opening, s.purchases, s.payments, s.closing]), [["畳材料店", 11000, 22000, 11000, 22000]], "総合振込の買掛一覧 (口座振替・却下は載せない)");
  eq(a.suppliers[0].rows.map((r) => [r.storeId, r.account, r.opening, r.purchases, r.payments, r.closing]), [["koshi", "仕入高", 11000, 0, 11000, 0], ["koshi", "畳材料", 0, 12000, 0, 12000], ["tamana", "襖材料", 0, 10000, 0, 10000]], "仕入先 × 店舗 × 科目");
  eq([a.check.diff, APM.apMonthly(db, "2031-03", { scope: "accrued" }).totals.closing, APM.apMonthly(db, "2031-03", { scope: "all" }).totals.closing], [0, 0, 27000], "未払いの一覧と一致・未払金 (口座振替は載せない)・すべて");
  // 総合振込の未払金 (広告など) も税理士に渡す買掛一覧に載る (お客様の買掛一覧と同じ範囲)
  {
    const d2 = structuredClone(db);
    purchase(d2, { id: "p6", number: "PUR-p6", supplierId: "s4", invoiceDate: "2031-03-25", amount: 8800 });
    purchase(d2, { id: "p7", number: "PUR-p7", invoiceDate: "2031-02-28", amount: 3300, status: "paid", paidAt: "2031-03-10", payMethod: "transfer" });
    purchase(d2, { id: "p8", number: "PUR-p8", invoiceDate: "2031-03-05", amount: 4400, status: "paid", paidAt: "2031-03-12", payMethod: "transfer" });
    const x = APM.apMonthly(d2, "2031-03", { scope: "bulk" });
    eq(x.suppliers.map((s) => [s.name, s.books, s.opening, s.purchases, s.payments, s.closing]).sort(), [["広告社", ["accrued"], 0, 8800, 0, 8800], ["畳材料店", ["payable"], 14300, 22000, 14300, 22000]], "総合振込の未払金も載る・前の月に計上した分を都度振込で払っても残が合う・同じ月に都度振込で払った分は載せない");
    eq([x.check.diff, x.byBook.map((r) => [r.book, r.closing]).sort(), APM.apMonthly(d2, "2031-02", { scope: "bulk" }).totals.closing], [0, [["accrued", 8800], ["payable", 22000]], x.totals.opening], "買掛金・未払金の別・前の月の残と一致");
    const jr = ACC.buildJournal(d2, { from: "2031-02-01", to: "2031-03-31", kinds: ["purchase", "payment"] });
    eq(jr.filter((r) => r.ref === "PUR-p6").map((r) => r.credit.account), ["未払金"], "未払金の仕入先は 科目 / 未払金");
    eq(jr.filter((r) => ["PUR-p7", "PUR-p8"].includes(r.ref)).map((r) => [r.ref, r.kind, r.debit.account, r.credit.account]), [["PUR-p7", "purchase", "仕入高", "買掛金"]], "都度振込の支払は通帳から (前の月に計上した分だけが残る)");
    const sh = (await imp("lib/accountant/sheets.ts")).apMonthlySheet(d2, { month: "2031-03", inScope: () => true, canViewPurchase: () => true }, "bulk");
    ok(sh.rows.some((r) => r.map((c) => (c && typeof c === "object" ? c.v : c)).includes("未払金")), "Excel の買掛一覧に区分 (買掛金・未払金) が出る");
  }
  eq(APM.apMonthly(db, "2031-03", { scope: "bulk", storeId: "tamana" }).totals.closing, 10000, "店舗で絞れる (内訳の店舗)");
  eq(APM.apMonthly(db, "2031-04", { scope: "bulk" }).totals.opening, a.totals.closing, "翌月の前月残 = 当月残");
  // 支払予定表
  db.suppliers[0].payProfile.feeBearer = "theirs";
  purchase(db, { id: "p5", supplierId: "s3", invoiceDate: "2031-03-20", dueDate: "2031-04-25", amount: 33000 });
  db.settings.push({ id: "pay_adjust:2031-04", value: { adjusts: [{ id: "x1", supplierId: "s3", method: "bulk_transfer", kind: "offset", amount: 3000, memo: "相殺", by: "u", at }], fees: {} }, updatedAt: at });
  const pl = SCH.payPlan(db, "2031-04", {});
  const bulk = pl.groups.find((g) => g.method === "bulk_transfer");
  eq(bulk.rows.map((r) => [r.name, r.invoiced, r.offset, r.fee, r.transfer, r.outflow, SCH.clearedOf(r)]).sort(), [["佐藤", 33000, 3000, 165, 30000, 30165, 33000], ["畳材料店", 22000, 0, 165, 21835, 22000, 22000]].sort(), "先方負担は振込額から引く・当方負担は別に払う・相殺しても消込額は請求額");
  eq(pl.groups.map((g) => g.method), ["bulk_transfer", "debit"], "支払方法別");
  // 会計データ: 内訳・区分
  const j = ACC.buildJournal(db, { from: "2031-03-31", to: "2031-03-31", kinds: ["purchase"] });
  eq(j.map((r) => [r.debit.account, r.debit.amount, r.debit.taxAmount, r.debit.dept, r.credit.account]), [["畳材料", 12000, 545, "合志店", "買掛金"], ["襖材料", 10000, 455, "玉名店", "買掛金"]], "仕訳は店舗・科目の内訳ごと (消費税は按分)");
  db.purchases.find((p) => p.id === "p3").bookAs = "accrued";
  eq(ACC.buildJournal(db, { from: "2031-03-15", to: "2031-03-15", kinds: ["purchase"] })[0].credit.account, "未払金", "区分を未払金にした仕入は貸方が未払金");
  db.purchases.find((p) => p.id === "p3").bookAs = undefined;
  eq(ACC.buildJournal(db, { from: "2031-03-15", to: "2031-03-15", kinds: ["purchase"] }).length, 0, "口座振替の仕入は請求日に計上しない (通帳から支払の内容で仕訳)");
}

section("8. 請求書の到着チェック・定期の支払");
{
  const db = makeDb();
  db.suppliers = [{ id: "s1", name: "毎月", category: "", paymentTerms: "", closingDay: 31, payProfile: { cycle: "monthly", arriveDay: 10 } }, { id: "s2", name: "隔月", category: "", paymentTerms: "", closingDay: 31, payProfile: { cycle: "bimonthly", baseMonth: 2 } }, { id: "s3", name: "たまに", category: "", paymentTerms: "", closingDay: 31, payProfile: { cycle: "irregular" } }];
  eq(ARR.arrivalRows(db, "2031-02", "2031-03-10").map((r) => [r.supplier.id, r.state, r.expected]).sort(), [["s1", "waiting", "2031-03-10"], ["s2", "waiting", "2031-03-10"]], "届く日までは到着前");
  eq(ARR.arrivalRows(db, "2031-02", "2031-03-11").map((r) => r.state), ["missing", "missing"], "届く日を過ぎたら未着");
  eq(ARR.arrivalRows(db, "2031-03", "2031-03-11").map((r) => r.supplier.id), ["s1"], "2 か月ごとの仕入先は基準の月だけ");
  purchase(db, { id: "z1", invoiceDate: "2031-03-05" });
  eq([ARR.billMonth({ invoiceDate: "2031-03-05" }), ARR.billMonth({ invoiceDate: "2031-03-31" }), ARR.billMonth({ invoiceDate: "2031-01-10" })], ["2031-02", "2031-03", "2030-12"], "1〜10 日の請求書は前の月の分");
  eq(ARR.arrivalRows(db, "2031-02", "2031-03-11").find((r) => r.supplier.id === "s1").state, "registered", "登録すると登録済み");
  db.settings.push({ id: "bill_arrival:2031-02", value: { marks: { s2: { status: "none", by: "u", at } } }, updatedAt: at });
  eq(ARR.missingBills(db, "2031-03-11").filter((x) => x.month === "2031-02").length, 0, "取引なしの印を付けると未着から外れる");
  db.settings.push({ id: "recurring_payments", value: { items: [{ id: "r1", name: "複合機", storeId: "hq", account: "リース料", amount: 20000, method: "debit", day: 31, every: 1, from: "2031-01", active: true }, { id: "r2", name: "保険", storeId: "koshi", account: "雑費", amount: 0, method: "debit", day: 27, every: 3, from: "2031-01", to: "2031-06", active: true }], done: { "r1:2031-02": { status: "paid", date: "2031-02-28", amount: 21000, by: "u", at } } }, updatedAt: at });
  eq(REC.recurringRows(db, "2031-02", "2031-04").map((r) => [r.item.id, r.date, r.amount, r.status]), [["r1", "2031-02-28", 21000, "paid"], ["r1", "2031-03-31", 20000, "planned"], ["r2", "2031-04-27", 0, "planned"], ["r1", "2031-04-30", 20000, "planned"]], "末日・3 か月ごと・支払済みの記録");
  db.settings.at(-1).value.items[0].supplierId = "s1";
  purchase(db, { id: "z2", supplierId: "s1", invoiceDate: "2031-03-20", dueDate: "2031-03-31", amount: 20000 });
  eq(REC.recurringRows(db, "2031-03", "2031-03")[0].purchase?.id, "z2", "その月の請求書を登録していれば請求書が正");
  const led = LED.payLedger(db, admin, "2031-03-15", { months: { from: "2031-03", to: "2031-03" } });
  eq(led.filter((r) => r.kind === "recurring").length, 0, "台帳に二重に並べない");
}

section("9. 支払の台帳・二重登録・現金の支払 (操作)");
{
  const db0 = makeDb();
  db0.suppliers = [{ id: "s1", name: "株式会社 森材木", kana: "モリザイモク", category: "", paymentTerms: "", closingDay: 31, payMethod: "cash" }, { id: "s2", name: "総合商店", category: "", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer" }];
  purchase(db0, { id: "q1", amount: 5500, invoiceDate: "2026-11-20", dueDate: "2026-11-30" });
  purchase(db0, { id: "q2", amount: 5500, invoiceDate: "2026-11-25", dueDate: "2026-12-31", status: "received" });
  purchase(db0, { id: "q3", supplierId: "s2", amount: 5500, invoiceDate: "2026-11-25", dueDate: "2026-12-31" });
  db0.expenses = [{ id: "e1", number: "E-1", storeId: "koshi", submittedBy: "u_staff", date: "2026-12-01", vendor: "ホームセンター", amount: 1200, taxAmount: 109, account: "消耗品費", paymentMethod: "cash", description: "ねじ", status: "paid", source: "manual", paidAt: "2026-12-02", createdAt: at, updatedAt: at }];
  db0.cashEntries = [{ id: "k1", number: "CASH-1", storeId: "koshi", date: "2026-12-01", direction: "out", amount: 800, account: "消耗品費", counterparty: "文具店", description: "", source: "manual", recordedBy: "u_staff", createdAt: at, updatedAt: at }, { id: "k2", number: "CASH-2", storeId: "koshi", date: "2026-12-01", direction: "out", amount: 50000, account: "銀行預入", description: "", source: "manual", recordedBy: "u_staff", createdAt: at, updatedAt: at }];
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  const led = LED.payLedger(store.getDb(), admin, "2026-12-03");
  eq(led.map((r) => [r.kind, r.payee, r.state]).sort(), [["purchase", "株式会社 森材木", "late"], ["purchase", "株式会社 森材木", "check"], ["purchase", "総合商店", "planned"], ["expense", "ホームセンター", "paid"], ["cash", "文具店", "paid"]].sort(), "仕入・経費・現金出納帳の支払が 1 つの一覧に (銀行への預け入れは除く)");
  eq(LED.payLedger(store.getDb(), mgr, "2026-12-03").length, 5, "店長は自店舗の支払を見る");
  eq(LED.filterPayRows(led, { state: "open" }).length, 3, "未払いの絞り込み");
  eq([LED.filterPayRows(led, { method: "cash" }).length, LED.filterPayRows(led, { q: "もり" }).length, LED.filterPayRows(led, { q: "5,500" }).length, LED.filterPayRows(led, { book: "payable" }).length], [4, 0, 3, 1], "支払の区分・金額・計上の区分で絞れる");
  const c = MATCH.payCandidates(store.getDb(), "koshi", { name: "森材木", amount: 5500 });
  eq(c.map((x) => [x.purchaseId, x.payable]), [["q1", true], ["q2", false]], "名前と金額の候補 (承認前は選べない)");
  eq(MATCH.payCandidates(store.getDb(), "koshi", { amount: 5500 }).map((x) => x.purchaseId), ["q1", "q2"], "金額だけの一致は総合振込の仕入先を出さない");
  eq(MATCH.payCandidates(store.getDb(), "tamana", { name: "森材木" }).length, 0, "ほかの店舗の請求書は出さない");
  let r = await act(staff, () => A_CASH.createCashEntry(form({ storeId: "koshi", direction: "out", date: "2026-12-03", amount: 5000, accountOut: "仕入 (現金払い)", payPurchaseId: "q1" })));
  ok(/金額が請求書/.test(r.err ?? "") && store.getDb().purchases.find((p) => p.id === "q1").status === "approved", "金額が違うと断る (何も変えない)");
  r = await act(staff, () => A_CASH.createCashEntry(form({ storeId: "koshi", direction: "out", date: "2026-12-03", amount: 5500, accountOut: "仕入 (現金払い)", payPurchaseId: "q2" })));
  ok(/承認/.test(r.err ?? ""), "承認前の請求書は支払済みにできない");
  r = await act(staff, () => A_CASH.createCashEntry(form({ storeId: "koshi", direction: "out", date: "2026-12-03", amount: 5500, accountOut: "仕入 (現金払い)", payPurchaseId: "q1" })));
  const q1 = () => store.getDb().purchases.find((p) => p.id === "q1");
  const line = store.getDb().cashEntries.find((x) => x.source === "purchase" && x.sourceId === "q1");
  ok(q1().status === "paid" && q1().payMethod === "cash" && line?.amount === 5500 && line.direction === "out", `記帳すると支払済み + 出金 1 行 (${r.msg ?? r.err})`);
  r = await act(staff, () => A_CASH.createCashEntry(form({ storeId: "koshi", direction: "out", date: "2026-12-03", amount: 5500, accountOut: "仕入 (現金払い)", payPurchaseId: "q1" })));
  ok(r.err && store.getDb().cashEntries.filter((x) => x.sourceId === "q1").length === 1, "二重払いを防ぐ");
  r = await act(admin, () => A_CASH.deleteCashEntry(line.id, form({})));
  ok(q1().status === "approved" && !q1().paidAt && /支払待ちに戻しました/.test(r.msg ?? ""), "行を消すと支払待ちに戻る");
  // 二重登録
  eq(MATCH.similarPurchases(store.getDb(), { supplierId: "s1", amount: 5500, invoiceDate: "2026-11-20" }).map((x) => [x.purchase.id, x.level]), [["q1", "same"], ["q2", "near"]], "同じ仕入先・同じ金額・同じ日 = 二重の疑い");
  eq(MATCH.similarPurchases(store.getDb(), { supplierId: "s1", amount: 5500, invoiceDate: "2026-11-20", exceptId: "q1" }).map((x) => x.level), ["near"], "自分は除く");
  const base = { supplierId: "s1", storeId: "koshi", invoiceDate: "2026-11-20", dueDate: "2026-12-31", amount: 5500, account: "畳材料", intent: "save" };
  r = await act(admin, () => A_PUR.createPurchase(form(base)));
  ok(/同じ仕入先・同じ金額・同じ請求日/.test(r.err ?? ""), "確かめるまで登録しない");
  r = await act(admin, () => A_PUR.createPurchase(form({ ...base, confirmSame: "1", bookAs: "accrued", splits: JSON.stringify([{ storeId: "koshi", account: "畳材料", amount: 3000 }, { storeId: "tamana", account: "襖材料", amount: 2500 }]) })));
  const made = store.getDb().purchases.at(-1);
  ok(made.bookAs === "accrued" && made.splits.length === 2 && made.account === "畳材料", `確かめれば登録できる・区分と内訳も残る (${r.msg ?? r.err})`);
  r = await act(admin, () => A_PUR.createPurchase(form({ ...base, amount: 9900, splits: JSON.stringify([{ storeId: "koshi", account: "畳材料", amount: 1 }]) })));
  ok(/合いません/.test(r.err ?? ""), "内訳の合計が合わなければ断る");
  r = await act(mgr, () => A_PUR.updatePurchaseAllocation(made.id, form({ account: "畳材料", bookAs: "payable" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "内訳の変更は本部・管理者だけ");
  r = await act(admin, () => A_PUR.updatePurchaseAllocation(made.id, form({ account: "襖材料", bookAs: "payable", splits: "" })));
  ok(store.getDb().purchases.find((p) => p.id === made.id).bookAs === "payable" && !store.getDb().purchases.find((p) => p.id === made.id).splits, "内訳・区分を直せる");
  // 仕入先の設定
  r = await act(admin, () => A_SUP.updateSupplier("s2", form({ name: "総合商店", closingDay: 31, cycle: "monthly", arriveDay: 8, via: "billone", feeBearer: "theirs", fee: 165, nonInvoice: "on", bookAs: "payable", payMethod: "bulk_transfer" })));
  eq(store.getDb().suppliers.find((s) => s.id === "s2").payProfile, { cycle: "monthly", arriveDay: 8, via: "billone", feeBearer: "theirs", fee: 165, nonInvoice: true, bookAs: "payable" }, `仕入先の支払の設定 (${r.msg ?? r.err})`);
  ok(store.getDb().auditLogs.at(-1).changes.some((x) => x.field === "payProfile.via"), "変更履歴に残る");
  // 到着・定期・相殺
  r = await act(admin, () => A_PAY.markArrival(form({ month: "2026-11", supplierId: "s2", status: "none", note: "取引なし" })));
  eq(ARR.arrivalMarks(store.getDb().settings, "2026-11").s2.status, "none", "取引なしの印");
  r = await act(admin, () => A_PAY.markArrival(form({ month: "2026-11", supplierId: "s2", status: "" })));
  ok(!ARR.arrivalMarks(store.getDb().settings, "2026-11").s2, "印を外せる");
  r = await act(mgr, () => A_PAY.saveRecurring(form({ name: "x", day: 27, from: "2026-12", storeId: "koshi" })));
  ok(r.err, "定期の支払の登録は本部・管理者だけ");
  r = await act(admin, () => A_PAY.saveRecurring(form({ name: "複合機", day: 27, from: "2026-11", storeId: "hq", amount: 20000, account: "リース料", method: "debit", every: 1 })));
  const rec = REC.recurringOf(store.getDb().settings).items[0];
  ok(rec?.name === "複合機" && rec.active, `定期の支払を登録 (${r.msg ?? r.err})`);
  r = await act(admin, () => A_PAY.markRecurring(form({ key: `${rec.id}:2026-11`, status: "paid", date: "2026-11-27", amount: 20350 })));
  eq(REC.recurringRows(store.getDb(), "2026-11", "2026-11").map((x) => [x.status, x.amount]), [["paid", 20350]], "支払済みの記録 (実際の金額)");
  r = await act(admin, () => A_PAY.saveRecurring(form({ id: rec.id, name: "複合機", day: 27, from: "2026-11", storeId: "hq", amount: 20000, account: "リース料", method: "debit", every: 1 })));
  eq([REC.recurringOf(store.getDb().settings).items[0].active, REC.recurringRows(store.getDb(), "2026-11", "2026-12").length], [false, 1], "停止しても記録した月は残る");
  r = await act(admin, () => A_PAY.savePayAdjust(form({ month: "2026-12", supplierId: "s2", kind: "offset", amount: 500, memo: "" })));
  ok(/理由/.test(r.err ?? ""), "相殺は理由が必要");
  r = await act(admin, () => A_PAY.savePayAdjust(form({ month: "2026-12", supplierId: "s2", kind: "offset", method: "bulk_transfer", amount: 500, memo: "売掛金と相殺" })));
  const row = SCH.payPlan(store.getDb(), "2026-12", {}).groups.find((g) => g.method === "bulk_transfer").rows[0];
  eq([row.invoiced, row.offset, row.fee, row.transfer, SCH.clearedOf(row)], [5500, 500, 165, 4835, 5500], "相殺と先方負担の手数料");
  r = await act(admin, () => A_PAY.savePayFee(form({ month: "2026-12", supplierId: "s2", fee: 0 })));
  eq(SCH.payPlan(store.getDb(), "2026-12", {}).groups.find((g) => g.method === "bulk_transfer").rows[0].transfer, 5000, "手数料の手直し");
}

section("10. 月末の確認・税理士への一括出力");
{
  const checks = CLOSE.monthClose(store.getDb(), admin, "2026-11", "2026-12-15");
  ok(checks.length >= 15 && checks.find((c) => c.id === "ar_diff")?.state === "ok" && checks.find((c) => c.id === "sales_match")?.state === "ok" && checks.find((c) => c.id === "ap_check")?.state === "ok", `残高・売上・買掛の一致を自動で確かめる (${checks.length} 項目)`);
  ok(checks.find((c) => c.id === "purchase_late").count >= 1 && checks.find((c) => c.id === "purchase_pending").count >= 1, "支払の漏れ・支払依頼前を出す");
  let r = await act(mgr, () => A_ACC.markClose(form({ month: "2026-11", id: "purchase_late", label: "x" })));
  ok(r.err, "確認の印は本部・管理者だけ");
  r = await act(admin, () => A_ACC.markClose(form({ month: "2026-11", id: "purchase_late", label: "x" })));
  eq(CLOSE.closeMarks(store.getDb().settings, "2026-11").purchase_late.by, "u_admin", "確認した人が残る");
  ok(CLOSE.monthClose(store.getDb(), mgr, "2026-11", "2026-12-15").length > 10, "店長も自店舗の確認ができる");
  {
    // 月の途中で開いたとき: 今日より後の予定日・期限は「もれ」に数えない (月末を過ぎたら数える)
    const lateEnd = CLOSE.monthClose(store.getDb(), admin, "2026-11", "2026-12-15").find((c) => c.id === "purchase_late").count;
    const lateMid = CLOSE.monthClose(store.getDb(), admin, "2026-11", "2026-11-02").find((c) => c.id === "purchase_late");
    ok(lateMid.count < lateEnd && /今日の時点/.test(lateMid.label), `月の途中は今日の時点で数える (${lateMid.count} / 月末 ${lateEnd})`);
  }
  r = await act(admin, () => A_ACC.savePriorSummary(form({ priorMonth: "2026-09", tatami: 8348140, fusuma: 3134847, other: 1777228 })));
  eq(SUM.summaryYear(store.getDb(), "2026-11", ALL).find((x) => x.month === "2026-09").total, 13260215, "以前の月の売上集計");
  const csv = new File([new TextEncoder().encode("得意先区分,ID,得意先コード,得意先名（漢字）,得意先名（カナ）,前残,当月入金,当月売上,当残,対象年月\r\n個人,,662,個人 花子,ﾊﾅｺ,0,0,0,3000,2026 年 11 月\r\n")], "a.csv");
  const fd = form({});
  fd.set("file", csv);
  r = await act(admin, () => A_ACC.importArOpening(fd));
  const o = OPEN.arOpeningOf(store.getDb().settings);
  ok(o?.rows[0]?.customerId === "c1" && o.month === "2026-11", `コンパスの CSV を取り込み、お客様とつなぐ (${r.msg ?? r.err})`);
  r = await act(admin, () => A_ACC.recordArOpening(form({ id: o.rows[0].id, date: "2026-12-02", amount: 4000, method: "transfer" })));
  ok(/超えて/.test(r.err ?? ""), "残りを超える回収は断る");
  r = await act(admin, () => A_ACC.recordArOpening(form({ id: o.rows[0].id, date: "2026-12-02", amount: 1000, method: "transfer" })));
  eq(OPEN.openingBalance(OPEN.arOpeningOf(store.getDb().settings).rows[0]), 2000, "回収の記録");
  const fd2 = form({});
  fd2.set("file", csv);
  r = await act(admin, () => A_ACC.importArOpening(fd2));
  eq(OPEN.arOpeningOf(store.getDb().settings).rows[0].receipts.length, 1, "取り込み直しても回収の記録は残る");
  r = await act(admin, () => A_ACC.recordArOpening(form({ id: o.rows[0].id, intent: "waiting", waiting: "card" })));
  eq([OPEN.arOpeningOf(store.getDb().settings).rows[0].waiting, /未収入金/.test(r.msg ?? "")], ["card", true], "カードの入金待ち (未収入金) にする");
  const fd3 = form({});
  fd3.set("file", csv);
  r = await act(admin, () => A_ACC.importArOpening(fd3));
  eq([OPEN.arOpeningOf(store.getDb().settings).rows[0].waiting, OPEN.arOpeningOf(store.getDb().settings).rows[0].receipts.length], ["card", 1], "取り込み直しても種類は残る");
  r = await act(admin, () => A_ACC.recordArOpening(form({ id: o.rows[0].id, intent: "waiting", waiting: "" })));
  eq(OPEN.arOpeningOf(store.getDb().settings).rows[0].waiting, undefined, "売掛金に戻す");
  // 給与台帳は登録も一括出力もしない (お客様のご指示 2026-12-03)。種類で送っても、名前でも断る
  const FILES = await imp("lib/accountant/files.ts");
  ok(!FILES.ACCOUNTANT_FILE_KINDS.includes("給与台帳") && FILES.ACCOUNTANT_FILE_KINDS[0] === "銀行の明細", "資料の種類に給与台帳はなく、銀行の明細はある");
  for (const [kind, name] of [["給与台帳", "11月.pdf"], ["その他", "給与台帳 11月.pdf"], ["銀行の明細", "令和8年11月分賃金台帳.xlsx"], ["その他", "台帳（給与）.pdf"]]) {
    const pay = form({ month: "2026-11", kind });
    pay.append("files", new File([Buffer.from("%PDF-1.4 x")], "銀行 11月.pdf"));
    pay.append("files", new File([Buffer.from("%PDF-1.4 x")], name));
    r = await act(admin, () => A_ACC.addAccountantFile(pay));
    ok(/給与台帳はシステムに登録しません/.test(r.err ?? ""), `給与台帳は登録しない (${kind} ${name})`);
  }
  eq(FILES.accountantFiles(store.getDb().settings, "2026-11").length, 0, "断ったときは、一緒に選んだ資料も登録しない");
  for (const name of ["普通預金 入出金明細 11月.pdf", "給与振込の入出金明細.csv", "固定資産台帳.xlsx"]) ok(!FILES.isPayrollLedger({ kind: "銀行の明細", name }), `給与台帳でない資料は断らない (${name})`);
  const up = form({ month: "2026-11", kind: "銀行の明細" });
  up.append("files", new File([Buffer.from("%PDF-1.4 x")], "普通預金 11月.pdf"));
  r = await act(admin, () => A_ACC.addAccountantFile(up));
  ok(/1 件/.test(r.msg ?? ""), `添付の資料 (${r.msg ?? r.err})`);
  const bad = form({ month: "2026-11" });
  bad.append("files", new File([Buffer.from("x")], "a.exe"));
  r = await act(admin, () => A_ACC.addAccountantFile(bad));
  ok(/登録できない種類/.test(r.err ?? ""), "使えない種類のファイルは断る");
  const b = await BUNDLE.buildBundle(store.getDb(), admin, "2026-11");
  ok(b.files.length === 17 && b.files.some((f) => /会社のカードの購入明細/.test(f)) && b.files.some((f) => /広告宣伝費の内訳/.test(f)) && b.files.some((f) => /銀行の明細/.test(f)) && b.files.some((f) => /振替伝票/.test(f)) && b.zip.length > 5000, `一式の ZIP (${b.files.length} ファイル)`);
  // 以前に置かれた給与台帳が残っていても、一式には入れない (本体は銀行の明細と同じファイルを指す = 読めないためではない)
  const acfRow = store.getDb().settings.find((s) => s.id === "accountant_files:2026-11");
  const acf = acfRow.value;
  acfRow.value = { files: [...acf.files, { ...acf.files[0], id: "acf_pay", kind: "給与台帳", name: "11月.pdf" }] };
  const b2 = await BUNDLE.buildBundle(store.getDb(), admin, "2026-11");
  ok(b2.files.length === 17 && !b2.files.some((f) => /給与/.test(f)) && !b2.missing.length, "残っている給与台帳は一式に入れない");
  acfRow.value = acf;
  if (process.env.PHASE1_OUT) fs.writeFileSync(process.env.PHASE1_OUT, b.zip);
  for (const doc of Object.keys(BUNDLE.MONTH_DOCS)) {
    const sheets = BUNDLE.monthDocSheets(store.getDb(), BUNDLE.sheetCtx(admin, "2026-11"), doc);
    const buf = XW.writeXlsx(sheets);
    const wb = XLSX.read(buf);
    ok(wb.SheetNames.length === sheets.length && wb.SheetNames.every((n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1 }).length > 0) && XR.readXlsx(buf).length === sheets.length, `${BUNDLE.MONTH_DOCS[doc]} の Excel を読み戻せる (${sheets.length} シート)`);
  }
  const scoped = BUNDLE.monthDocSheets(store.getDb(), BUNDLE.sheetCtx(mgr, "2026-11"), "cashbook");
  eq(scoped.map((s) => s.name), ["2026.11合志"], "店長の出力は自店舗だけ");
  const f = (await imp("lib/accountant/files.ts")).accountantFiles(store.getDb().settings, "2026-11")[0];
  r = await act(admin, () => A_ACC.removeAccountantFile(form({ month: "2026-11", id: f.id })));
  eq((await imp("lib/accountant/files.ts")).accountantFiles(store.getDb().settings, "2026-11").length, 0, "添付の資料を消せる");
}

section("総合振込 (全銀協の形式のファイル)");
{
  const Z = await imp("lib/payables/zengin.ts");
  const T = await imp("lib/payables/transfer.ts");
  const A_T = await imp("lib/actions/bulk-transfer.ts");
  const ROUTE = await imp("app/api/payables/transfer/route.ts");
  // 文字
  eq(Z.toZenginText("株式会社").bad.length > 0, true, "漢字はカナにできない (知らせる)");
  eq(
    [Z.toZenginText("カ)タタミヤ").text, Z.toZenginText("カ）たたみや　ほんてん").text, Z.toZenginText("ｶ)ﾀﾀﾐﾔ").text, Z.toZenginText("ガッツ・ヴォー").text, Z.toZenginText("プラス abc−1").text, Z.toZenginText("ヲー").text],
    ["ｶ)ﾀﾀﾐﾔ", "ｶ)ﾀﾀﾐﾔ ﾎﾝﾃﾝ", "ｶ)ﾀﾀﾐﾔ", "ｶﾞﾂﾂ.ｳﾞｵ-", "ﾌﾟﾗｽ ABC-1", "ｵ-"],
    "全角・ひらがな・小さい文字・長音・中点を、銀行で使える半角の文字にそろえる",
  );
  // 口座
  const bank = Z.cleanBank({ bankCode: "０１８２", bankName: "ヒゴ", branchCode: "1", branchName: "ほんてん", type: "1", number: "12345", holder: "カ)タタミザイリョウ" });
  eq(bank, { bankCode: "0182", bankName: "ヒゴ", branchCode: "001", branchName: "ほんてん", type: "1", number: "0012345", holder: "ｶ)ﾀﾀﾐｻﾞｲﾘﾖｳ" }, "口座の入力をそろえる (桁・全角・名義)");
  eq([Z.cleanBank({ type: "1" }), Z.bankProblems(undefined).length, Z.bankProblems({ ...bank, number: "0000000" }).length, Z.bankProblems({ ...bank, holder: "畳材料" }).length, Z.bankProblems(bank).length], [undefined, 1, 1, 1, 0], "空の口座・番号なし・漢字の名義を知らせる");
  // ファイル (肥後銀行の作成基準の桁)
  const sender = { clientCode: "0000012345", clientName: "ｲﾁｼﾞﾖｳﾔ", bankCode: "0182", bankName: "ﾋｺﾞ", branchCode: "001", type: "1", number: "7654321", codeKind: "0", newline: "crlf" };
  const r0 = Z.zenginRecords(sender, "2031-04-30", [{ bank, amount: 21835 }, { bank: { ...bank, bankName: "漢字銀行", type: "2", number: "0000007" }, amount: 30000 }]);
  eq([r0.error, r0.records.map((x) => [...x].length), r0.total], [undefined, [120, 120, 120, 120, 120], 51835], "1 レコード 120 桁・ヘッダー / データ / トレーラ / エンド");
  const [h, d1, d2, tr, en] = r0.records.map((x) => [...x]);
  const cut = (a, from, n) => a.slice(from, from + n).join("");
  eq([cut(h, 0, 4), cut(h, 4, 10), cut(h, 14, 40).trimEnd(), cut(h, 54, 4), cut(h, 58, 4), cut(h, 62, 15).trimEnd(), cut(h, 77, 3), cut(h, 80, 15).trim(), cut(h, 95, 1), cut(h, 96, 7), cut(h, 103, 17)], ["1210", "0000012345", "ｲﾁｼﾞﾖｳﾔ", "0430", "0182", "ﾋｺﾞ", "001", "", "1", "7654321", " ".repeat(17)], "ヘッダー: 種別 21・会社コード・会社名・振込指定日・取引銀行と支店・口座");
  eq([cut(d1, 0, 5), cut(d1, 5, 15).trimEnd(), cut(d1, 20, 3), cut(d1, 23, 15).trimEnd(), cut(d1, 38, 4), cut(d1, 42, 1), cut(d1, 43, 7), cut(d1, 50, 30).trimEnd(), cut(d1, 80, 10), cut(d1, 90, 1), cut(d1, 91, 20), cut(d1, 111, 9)], ["20182", "ﾋｺﾞ", "001", "ﾎﾝﾃﾝ", "    ", "1", "0012345", "ｶ)ﾀﾀﾐｻﾞｲﾘﾖｳ", "0000021835", "0", "0".repeat(20), " ".repeat(9)], "データ: 振込先・預金種目・口座番号・受取人・金額");
  eq([cut(d2, 5, 15).trim(), cut(d2, 42, 1)], ["", "2"], "カナにできない銀行名は省略 (スペース)・当座は 2");
  eq([tr.join(""), en.join("")], [`8${"000002"}${"000000051835"}${" ".repeat(101)}`, `9${" ".repeat(119)}`], "トレーラ: 件数・合計 / エンド");
  const bytes = Z.zenginBytes(r0.records, "crlf");
  eq([bytes.length, Z.zenginBytes(r0.records, "none").length, bytes[120], bytes[121], bytes[14], Buffer.from(bytes.slice(0, 4)).toString("latin1")], [610, 600, 13, 10, 0xb2, "1210"], "改行あり / なし・半角カナは 1 バイト (Shift_JIS)");
  ok(/会社コード/.test(Z.zenginRecords({ ...sender, clientCode: "123" }, "2031-04-30", [{ bank, amount: 1 }]).error) && /金額/.test(Z.zenginRecords(sender, "2031-04-30", [{ bank, amount: 0 }]).error) && /口座/.test(Z.zenginRecords(sender, "2031-04-30", [{ bank: { ...bank, branchCode: "" }, amount: 1 }]).error), "不備があればファイルを作らない");
  eq(Z.holderTruncated({ ...bank, holder: "ｱ".repeat(31) }), true, "30 文字を超える名義を知らせる");
  // 銀行の休業日
  const closed = T.bankClosed({ settings: [] });
  eq(["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-31", "2027-01-01", "2027-01-04", "2026-11-23"].map(closed), [true, true, false, true, true, false, true], "銀行の休業日 (土日・祝日・12/31〜1/3)");
  eq(T.bankDayOnOrBefore({ settings: [] }, "2027-01-02"), "2026-12-30", "前の営業日");

  // 操作: 口座の登録 → 作成 → 出力 → 支払完了・取り消し
  const todayKey = toDateKey(new Date());
  const nextMonth = (() => {
    const [y, m] = todayKey.split("-").map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  })();
  const due = T.bankDayOnOrBefore({ settings: [] }, `${nextMonth}-25`);
  const inv = `${todayKey.slice(0, 7)}-01`;
  const db0 = makeDb();
  const sup = (id, name, extra = {}) => ({ id, name, category: "畳表", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", payProfile: { feeBearer: "theirs", fee: 165, bank: { ...bank, number: `000000${id.slice(1)}` } }, ...extra });
  db0.suppliers = [sup("s1", "畳材料店"), sup("s2", "広告社", { payProfile: { bookAs: "accrued", feeBearer: "ours", fee: 330, bank: { ...bank, number: "0000002" } } }), sup("s3", "口座なし商店", { payProfile: {} }), sup("s4", "都度振込店", { payMethod: "transfer" })];
  purchase(db0, { id: "b1", number: "AP-B1", supplierId: "s1", invoiceDate: inv, dueDate: due, amount: 22000 });
  purchase(db0, { id: "b2", number: "AP-B2", supplierId: "s1", invoiceDate: inv, dueDate: due, amount: 11000 });
  purchase(db0, { id: "b3", number: "AP-B3", supplierId: "s2", invoiceDate: inv, dueDate: due, amount: 33000 });
  purchase(db0, { id: "b4", number: "AP-B4", supplierId: "s3", invoiceDate: inv, dueDate: due, amount: 5000 });
  purchase(db0, { id: "b5", number: "AP-B5", supplierId: "s1", invoiceDate: inv, dueDate: due, amount: 7000, status: "pending_approval" });
  purchase(db0, { id: "b6", number: "AP-B6", supplierId: "s4", invoiceDate: inv, dueDate: due, amount: 9000 });
  purchase(db0, { id: "b7", number: "AP-B7", supplierId: "s2", invoiceDate: "2026-09-01", dueDate: "2026-09-30", amount: 1000 });
  db0.settings.push({ id: `pay_adjust:${nextMonth}`, value: { adjusts: [{ id: "x1", supplierId: "s2", method: "bulk_transfer", kind: "offset", amount: 3000, memo: "相殺", by: "u_admin", at }], fees: {} }, updatedAt: at });
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  const cand = T.transferCandidates(store.getDb(), nextMonth);
  eq(cand.map((c) => [c.name, c.invoices.map((i) => [i.number, i.selectable, i.late]), c.bankProblems.length]).sort(), [["口座なし商店", [["AP-B4", true, false]], 1], ["広告社", [["AP-B7", true, true], ["AP-B3", true, false]], 0], ["畳材料店", [["AP-B1", true, false], ["AP-B2", true, false], ["AP-B5", false, false]], 0]].sort(), "候補: 総合振込だけ・承認前は選べない・前の月までの未払い・口座の不備");
  const ids = ["b1", "b2", "b3"];
  const built = T.buildTransferRows(store.getDb(), nextMonth, ids);
  eq([built.error, built.rows.map((r) => [r.name, r.invoiced, r.offset, r.fee, r.amount]).sort(), built.total], [undefined, [["広告社", 33000, 3000, 330, 30000], ["畳材料店", 33000, 0, 165, 32835]].sort(), 62835], "仕入先ごとに 1 件: 先方負担は手数料を引く・当方負担は引かない・相殺を引く");
  const plan = SCH.payPlan(store.getDb(), nextMonth, {}).groups.find((g) => g.method === "bulk_transfer").rows.filter((r) => r.name === "広告社")[0];
  eq(plan.transfer, 30000, "支払予定表の振込額と同じ");
  ok(/口座/.test(T.buildTransferRows(store.getDb(), nextMonth, ["b4"]).error) && /承認/.test(T.buildTransferRows(store.getDb(), nextMonth, ["b5"]).error) && /支払予定にない/.test(T.buildTransferRows(store.getDb(), nextMonth, ["b6"]).error) && /選んで/.test(T.buildTransferRows(store.getDb(), nextMonth, []).error), "口座なし・承認前・総合振込でない請求書は断る");
  let r = await act(mgr, () => A_T.createTransfer(form({ month: nextMonth, date: due, expected: 62835, purchaseId: ids })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は作れない");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: due, expected: 62000, purchaseId: ids })));
  ok(/合計/.test(r.err ?? ""), "画面の合計と違えば作らない");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: todayKey, expected: 62835, purchaseId: ids })));
  ok(/明日以降/.test(r.err ?? ""), "振込指定日は明日以降");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: `${Number(nextMonth.slice(0, 4)) + (nextMonth.endsWith("-01") ? 0 : 1)}-01-01`, expected: 62835, purchaseId: ids })));
  ok(/休業日|明日以降/.test(r.err ?? ""), "銀行の休業日は断る");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: due, expected: 62835, purchaseId: ids })));
  ok(/作成しました \(2 件 · ¥62,835\)/.test(r.msg ?? ""), `作成 (${r.msg ?? r.err})`);
  let b = T.transferBatches(store.getDb().settings)[0];
  eq([b.no, b.date, b.count, b.total], [`FB-${due.slice(0, 4)}${due.slice(5, 7)}-1`, due, 2, 62835], "番号・振込指定日・件数・合計");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: due, expected: 62835, purchaseId: ids })));
  ok(/すでに総合振込/.test(r.err ?? ""), "同じ請求書を 2 回入れない");
  r = await act(admin, () => A_PUR.markPurchasePaid("b1", form({ paidAt: todayKey, payMethod: "transfer" })));
  ok(/総合振込 FB-/.test(r.err ?? ""), "振込に入っている請求書は、ほかの方法で支払完了にできない");
  // 承認済みの請求書の訂正 (お客様のご連絡 2026-12-04「■4」: 訂正の請求書・請求額と違う額を払うとき)
  r = await act(admin, () => A_PUR.reopenPurchase("b1", form({ reason: "訂正の請求書" })));
  ok(/総合振込 FB-/.test(r.err ?? "") && store.getDb().purchases.find((p) => p.id === "b1").status === "approved", "総合振込に入っている請求書は、先に振込を取り消すまで訂正に戻さない");
  r = await act(mgr, () => A_PUR.reopenPurchase("b6", form({ reason: "訂正の請求書" })));
  ok(/本部・管理者/.test(r.err ?? ""), "店長は訂正に戻せない");
  r = await act(admin, () => A_PUR.reopenPurchase("b6", form({ reason: "" })));
  ok(/理由/.test(r.err ?? ""), "理由は必須");
  r = await act(admin, () => A_PUR.reopenPurchase("b6", form({ reason: "訂正の請求書 (8,000円) が届いた" })));
  const b6 = store.getDb().purchases.find((p) => p.id === "b6");
  ok(b6.status === "disputed" && /修正する/.test(r.msg ?? "") && store.getDb().auditLogs.some((a) => a.entityId === "b6" && /訂正.*8,000円/.test(a.summary)), "差戻し (照会中) に戻し、理由を変更履歴に残す");
  r = await act(admin, () => A_PUR.reopenPurchase("b6", form({ reason: "もう一度" })));
  ok(/支払承認済み/.test(r.err ?? ""), "支払待ちでない請求書は戻さない");
  r = await act(admin, () => A_PUR.markPurchasePaid("b6", form({ paidAt: todayKey, payMethod: "transfer" })));
  ok(/支払承認済み/.test(r.err ?? "") && store.getDb().purchases.find((p) => p.id === "b6").status === "disputed", "照会中のあいだは支払完了にできない (直して承認を通してから)");
  // 出力
  const get = async (user, id) => {
    globalThis.__testUser = user;
    try {
      return await ROUTE.GET(new Request(`http://test.local/api/payables/transfer?id=${id}`));
    } finally {
      globalThis.__testUser = undefined;
    }
  };
  let res = await get(admin, b.id);
  ok(res.status === 303 && /振込元の設定/.test(decodeURIComponent(res.headers.get("location"))), "振込元の設定がなければ出力しない");
  r = await act(admin, () => A_T.saveTransferSender(form({ clientCode: "12345", clientName: "一畳屋", bankCode: "0182", branchCode: "001", returnTo: "/payables?tab=transfer" })));
  ok(/会社名に使えない文字/.test(r.err ?? ""), `会社名が漢字なら断る (${r.err ?? r.msg})`);
  r = await act(admin, () => A_T.saveTransferSender(form({ clientCode: "12345", clientName: "イチジョウヤ", bankCode: "0182", branchCode: "1", type: "1", number: "7654321", codeKind: "0", newline: "crlf" })));
  eq([T.transferSender(store.getDb().settings).clientCode, T.transferSender(store.getDb().settings).clientName, T.transferSender(store.getDb().settings).branchCode], ["0000012345", "ｲﾁｼﾞﾖｳﾔ", "001"], "振込元の設定 (桁・カナをそろえる)");
  eq((await get(mgr, b.id)).status, 403, "店長は出力できない");
  res = await get(admin, b.id);
  const body = Buffer.from(await res.arrayBuffer());
  eq([res.status, body.length, body.slice(0, 4).toString("latin1"), body.slice(122 * 3, 122 * 3 + 19).toString("latin1")], [200, 122 * 5, "1210", "8000002000000062835"], "ファイル: 120 桁 + 改行・件数と合計が一致");
  eq(T.transferBatches(store.getDb().settings)[0].outputs.length, 1, "出力の記録");
  ok(store.getDb().auditLogs.some((l) => l.action === "export" && l.entityId === b.id), "出力を変更履歴に残す");
  // 口座を変えたら出力を断る → 取り消して作り直す
  const s1 = store.getDb().suppliers.find((s) => s.id === "s1");
  const bankForm = (over = {}) => form({ name: "畳材料店", category: "畳表", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", feeBearer: "theirs", fee: 165, bankCode: "0182", branchCode: "002", accountType: "1", accountNumber: "777", accountHolder: "カ)タタミ", active: "on", ...over });
  r = await act(admin, () => A_SUP.updateSupplier("s1", bankForm({ accountHolder: "畳" })));
  ok(/口座名義/.test(r.err ?? "") && s1.payProfile.bank.number === "0000001", "名義が漢字の口座は登録しない");
  r = await act(admin, () => A_SUP.updateSupplier("s1", bankForm()));
  const sAfter = store.getDb().suppliers.find((s) => s.id === "s1");
  ok(/変更しました/.test(r.msg ?? "") && sAfter.payProfile.bank.number === "0000777" && sAfter.payProfile.bank.branchCode === "002", "仕入先の口座を登録");
  ok(store.getDb().auditLogs.some((l) => l.entityId === "s1" && (l.changes ?? []).some((c) => c.field === "payProfile.bank" && /0000001/.test(c.before) && /0000777/.test(c.after))), "口座の変更前後を変更履歴に残す");
  res = await get(admin, b.id);
  ok(res.status === 303 && /口座が、この振込を作ったあとに変わっています/.test(decodeURIComponent(res.headers.get("location"))), "作ったあとに口座が変わった振込は出力しない");
  r = await act(admin, () => A_T.cancelTransfer(form({ id: b.id })));
  ok(/理由/.test(r.err ?? ""), "取り消しは理由が必要");
  r = await act(admin, () => A_T.cancelTransfer(form({ id: b.id, reason: "口座の変更" })));
  ok(/取り消しました/.test(r.msg ?? "") && store.getDb().purchases.filter((p) => ids.includes(p.id)).every((p) => p.status === "approved"), "取り消しても請求書は支払待ちのまま");
  eq((await get(admin, b.id)).status, 303, "取り消した振込は出力しない");
  r = await act(admin, () => A_T.createTransfer(form({ month: nextMonth, date: due, expected: 62835, purchaseId: ids })));
  b = T.transferBatches(store.getDb().settings).find((x) => !x.cancelled);
  eq(b?.no, `FB-${due.slice(0, 4)}${due.slice(5, 7)}-2`, "作り直すと次の番号 (相殺も引き継ぐ)");
  r = await act(admin, () => A_T.markTransferPaid(form({ id: b.id, paidAt: due })));
  ok(/今日まで/.test(r.err ?? ""), "先の日付では支払完了にできない");
  r = await act(admin, () => A_T.markTransferPaid(form({ id: b.id, paidAt: todayKey })));
  const paid = store.getDb().purchases.filter((p) => ids.includes(p.id));
  ok(/3 枚を支払完了/.test(r.msg ?? "") && paid.every((p) => p.status === "paid" && p.paidAt === todayKey && p.payMethod === "bulk_transfer" && p.payReference === `総合振込 ${b.no}`), "まとめて支払完了 (総合振込)");
  r = await act(admin, () => A_T.markTransferPaid(form({ id: b.id, paidAt: todayKey })));
  ok(/すでに支払完了/.test(r.err ?? ""), "2 回は支払完了にできない");
  eq((await get(admin, b.id)).status, 303, "支払完了の振込のファイルは出力しない");
  r = await act(admin, () => A_T.cancelTransfer(form({ id: b.id, reason: "x" })));
  ok(/取り消せません/.test(r.err ?? ""), "支払完了の振込は取り消せない");
  const pj = ACC.buildJournal(store.getDb(), { from: todayKey, to: todayKey, kinds: ["payment"] });
  eq(pj.map((x) => [x.ref, x.debit.account, x.credit.account, x.debit.amount]).sort(), [["AP-B1", "買掛金", "普通預金", 22000], ["AP-B2", "買掛金", "普通預金", 11000], ["AP-B3", "未払金", "普通預金", 33000]], "仕訳: 買掛金・未払金 / 普通預金 (消込額 = 請求額)");
  eq(T.transferCandidates(store.getDb(), nextMonth).map((c) => [c.name, c.offset]).sort(), [["口座なし商店", 0], ["広告社", 0], ["畳材料店", 0]].sort(), "使った相殺は次の振込に重ねない");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n✗ ${fails.length} 件失敗 (成功 ${pass})\n  - ${fails.join("\n  - ")}` : `\n✓ すべて成功 (${pass})`);
process.exit(fails.length ? 1 : 0);
