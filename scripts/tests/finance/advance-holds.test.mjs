/**
 * 案件の前受金 (請求書の発行前に受け取った振込。お客様のご依頼 2026-12-06「前受金」。src/lib/advance-holds.ts・advance-holds-apply.ts) のテスト
 *   node scripts/tests/finance/advance-holds.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-advance-holds-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "advance-holds-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-advance",
  CRON_SECRET: "test-cron-advance",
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
const AH = await imp("lib/advance-holds.ts");
const AA = await imp("lib/advance-holds-apply.ts");
const OPS = await imp("lib/cashless/ops.ts");
const ACC = await imp("lib/accounting.ts");
const TS = await imp("lib/transfer-slips.ts");
const ARM = await imp("lib/ar-monthly.ts");
const DEP = await imp("lib/accountant/deposits.ts");
const BL = await imp("lib/bank/lines.ts");

const at = "2031-01-01T00:00:00.000Z";
const now = "2031-12-10T01:00:00.000Z";
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [{ id: "koshi", code: "KS", name: "テスト合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" }];
  db.users = [{ id: "u_admin", name: "u_admin", kana: "", role: "admin", storeId: "hq", active: true, email: "a@example.test", createdAt: at, updatedAt: at }];
  db.customers = [{ id: "c1", code: "C-1", name: "テスト工業 浦田", kana: "", type: "corporate", phone: "", address: "", storeId: "koshi", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at }];
  db.inquiries = [{ id: "inq_a1", number: "INQ-2031-0001", customerId: "c1", contactName: "テスト工業 浦田", channel: "phone", storeId: "koshi", category: "tatami", summary: "畳の表替え", detail: "", status: "in_progress", receivedAt: "2031-11-10T01:00:00.000Z", createdBy: "u_admin", updatedAt: at }];
  db.settings.push({ id: "bank_lines:bka_t:2031-11", value: { lines: [
    { id: "bl_1", accountId: "bka_t", date: "2031-11-16", dir: "in", amount: 18700, description: "振込", payer: "ﾃｽﾄｺｳｷﾞﾖｳ", seq: 1, fp: "f1", importId: "bi1" },
    { id: "bl_2", accountId: "bka_t", date: "2031-11-20", dir: "in", amount: 5500, description: "振込", payer: "ﾃｽﾄ", seq: 2, fp: "f2", importId: "bi1" },
  ] }, updatedBy: "u_admin", updatedAt: at });
  return db;
}
const addCaseOrder = (db, { total = 33000, salesDate = "2031-12-09" } = {}) => {
  db.quotes.push({ id: "q_a1", number: "QT-2031-0001", version: 1, customerId: "c1", storeId: "koshi", inquiryId: "inq_a1", title: "畳表替え", category: "tatami", items: [{ id: "q_a1_1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 5000, amount: 30000 }], subtotal: 30000, discount: 0, tax: 3000, total, status: "accepted", createdBy: "u_admin", createdAt: at, updatedAt: at, orderId: "o_a1" });
  db.orders.push({ id: "o_a1", number: "OR-2031-0001", customerId: "c1", storeId: "koshi", quoteId: "q_a1", title: "畳表替え", category: "tatami", contractDate: "2031-12-01", total, status: "invoiced", salesDate, completedAt: salesDate, workerIds: [], progressNotes: [], createdBy: "u_admin", createdAt: at, updatedAt: at, invoiceId: "inv_a1" });
  db.invoices.push({ id: "inv_a1", number: "INV-2031-0001", customerId: "c1", storeId: "koshi", orderId: "o_a1", total, tax: 3000, paidAmount: 0, status: "issued", issueDate: salesDate, dueDate: "2031-12-31", items: [], createdBy: "u_admin", createdAt: at, updatedAt: at });
};

section("前受金の登録 (案件の問い合わせの番号・銀行の明細の行と結び付け)");
const db = makeDb();
{
  const plan = AA.planAdvanceHold(db, { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700, bankLine: "bl_1" });
  eq(plan.problems, [], "問題なし");
  eq([plan.hold?.recordId, plan.hold?.storeId, plan.hold?.customerName, plan.hold?.payer], ["inq_a1", "koshi", "テスト工業 浦田", "ﾃｽﾄｺｳｷﾞﾖｳ"], "案件の店舗・お客様・振込依頼人");
  ok(AA.planAdvanceHold(db, { record: "INQ-9999", date: "2031-11-16", amount: 1 }).problems.length === 1, "ない案件は断る");
  ok(AA.planAdvanceHold(db, { record: "INQ-2031-0001", date: "2031-11-16", amount: 20000, bankLine: "bl_1" }).problems.some((x) => x.includes("日付・金額")), "明細の行と金額が違えば断る");
  const r = AA.addAdvanceHold(db, "u_admin", { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700, bankLine: "bl_1", memo: "引取り予定" }, now);
  ok(!r.error && r.hold && r.applied === 0, "登録 (請求書がまだないので入金にはしない)");
  const line = BL.findBankLine(db.settings, "bl_1");
  eq([line.match?.kind, line.match?.refs[0]?.type, line.match?.created], ["payment", "advance_hold", false], "銀行の明細の行は前受金に結び付く (取り消しても記録は消えない)");
  const again = AA.addAdvanceHold(db, "u_admin", { record: "inq_a1", date: "2031-11-16", amount: 18700 }, now);
  ok(again.existed && AH.advanceHolds(db.settings).length === 1, "同じ前受金は 2 回登録しない (何度実行しても同じ)");
  ok(db.auditLogs.some((a) => a.entity === "advance_hold" && a.action === "create"), "変更履歴");
}

section("請求書の発行前: 仕訳・前受金の一覧・売掛金の月次の表・入金の内訳");
{
  const rows = ACC.buildJournal(db, { from: "2031-11-01", to: "2031-11-30" });
  const row = rows.find((r) => r.key?.startsWith("ah:"));
  const s = ACC.accountingSettings(db);
  eq([row?.date, row?.debit.account, row?.credit.account, row?.debit.amount], ["2031-11-16", s.bank, s.advance, 18700], "仕訳 普通預金 / 前受金 (受け取った日)");
  const adv = TS.openAdvances(db, "2031-11-30");
  eq(adv.map((a) => [a.caseRecordId, a.amount]), [["inq_a1", 18700]], "まだ売上になっていない前受金の一覧に入る");
  const mv = TS.accountMoves(db, { from: "2031-11-01", to: "2031-11-30" }).find((m) => m.account === s.advance);
  eq([mv?.closing, mv?.list, mv?.diff], [18700, 18700, 0], "前受金の残高と一覧が合う (差 0)");
  const m = ARM.arMonthly(db, "2031-11");
  eq([m.receipts.transfer, m.advance.received, m.diff], [18700, 18700, 0], "月次の表: 振込の入金 = 前受金の増 (売掛金は変わらない)");
  const d = DEP.depositReport(db, "2031-11", () => true);
  ok(d.list.some((x) => x.id.startsWith("adv_") && x.deposit === 18700), "入金の内訳 (通帳の入金 1 行) に入る");
  eq(TS.openAdvances(db, "2031-11-15").length, 0, "受け取る前の日の時点では一覧に入らない");
}

section("請求書を発行したとき: 受け取った日の入金として記録 (前受金 → 売上日に売掛金へ振替)");
{
  addCaseOrder(db);
  const r = OPS.applyOrderHolds(db, now, ["o_a1"]);
  eq(r.recorded, 1, "入金を 1 件記録");
  const p = db.payments.find((x) => x.invoiceId === "inv_a1");
  eq([p?.date, p?.amount, p?.method], ["2031-11-16", 18700, "transfer"], "受け取った日・金額・振込");
  const inv = db.invoices.find((i) => i.id === "inv_a1");
  eq([inv.paidAmount, inv.status], [18700, "partially_paid"], "請求書の入金額 (残り 14,300)");
  const h = AH.advanceHolds(db.settings)[0];
  ok(h.paymentId === p.id && h.invoiceId === "inv_a1" && h.appliedAt === now, "前受金に入金の記録を残す");
  const line = BL.findBankLine(db.settings, "bl_1");
  eq(line.match?.refs.map((x) => [x.type, x.id]), [["payment", p.id]], "銀行の明細の行は入金の記録に結び付け直す");
  const nov = ACC.buildJournal(db, { from: "2031-11-01", to: "2031-11-30" });
  const s = ACC.accountingSettings(db);
  ok(!nov.some((x) => x.key?.startsWith("ah:")), "前受金の仮の仕訳はなくなる (二重にしない)");
  const rec = nov.filter((x) => x.kind === "receipt");
  eq(rec.map((x) => [x.date, x.debit.account, x.credit.account, x.debit.amount]), [["2031-11-16", s.bank, s.advance, 18700]], "11 月の仕訳は同じ (入金の記録の 普通預金 / 前受金)");
  const dec = ACC.buildJournal(db, { from: "2031-12-01", to: "2031-12-31" });
  ok(dec.some((x) => x.slip === "advance" && x.date === "2031-12-09" && x.debit.amount === 18700), "売上日に振替伝票 (前受金 → 売掛金)");
  eq(TS.openAdvances(db, "2031-11-30").map((a) => [a.invoiceId, a.amount]), [["inv_a1", 18700]], "11 月末の前受金の一覧は請求書の入金で 1 件");
  eq(ARM.arMonthly(db, "2031-11").advance.received, 18700, "月次の表も同じ");
  const again = OPS.applyOrderHolds(db, now, ["o_a1"]);
  eq([again.recorded, db.payments.length], [0, 1], "もう一度呼んでも二重に記録しない");
}

section("人が先に同じ入金を記録していた・残りが足りない・取り消し");
{
  const d2 = makeDb();
  AA.addAdvanceHold(d2, "u_admin", { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700 }, now);
  addCaseOrder(d2);
  d2.payments.push({ id: "pay_manual", invoiceId: "inv_a1", date: "2031-11-16", amount: 18700, method: "transfer", recordedBy: "u_admin", createdAt: at });
  d2.invoices[0].paidAmount = 18700;
  d2.invoices[0].status = "partially_paid";
  const r = OPS.applyOrderHolds(d2, now);
  eq([r.recorded, r.linked, d2.payments.length, AH.advanceHolds(d2.settings)[0].paymentId], [0, 1, 1, "pay_manual"], "同じ日・金額の振込の入金があればひも付けるだけ");

  const d3 = makeDb();
  AA.addAdvanceHold(d3, "u_admin", { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700 }, now);
  addCaseOrder(d3, { total: 11000 });
  eq([OPS.applyOrderHolds(d3, now).recorded, d3.payments.length], [0, 0], "請求の残りより前受金が多ければ記録しない (前受金のまま残す)");

  const d4 = makeDb();
  const h = AA.addAdvanceHold(d4, "u_admin", { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700, bankLine: "bl_1" }, now).hold;
  ok(AA.cancelAdvanceHold(d4, "u_admin", h.id, "", now).error, "取り消しは理由が必要");
  ok(!AA.cancelAdvanceHold(d4, "u_admin", h.id, "金額の誤り", now).error, "取り消し");
  ok(!BL.findBankLine(d4.settings, "bl_1").match, "銀行の明細の結び付けも外す");
  eq([ACC.buildJournal(d4, { from: "2031-11-01", to: "2031-11-30" }).length, TS.openAdvances(d4, "2031-11-30").length], [0, 0], "取り消した前受金は仕訳・一覧に入らない");
  const re = AA.addAdvanceHold(d4, "u_admin", { record: "INQ-2031-0001", date: "2031-11-16", amount: 18700 }, now);
  ok(re.hold && !re.existed && re.hold.id !== h.id, "取り消したあとは別の ID で登録し直せる");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
