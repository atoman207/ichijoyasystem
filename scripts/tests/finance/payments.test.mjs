/**
 * 入金の管理 (お客様のご要望 2026-11-29「■1 支払方法・入金管理・領収書発行」「■3 入金登録の訂正」) のテスト
 *   node scripts/tests/finance/payments.test.mjs   (npm run test:finance)
 * 入金の状況・商品券 (自社の会計上の金額)・現場で受け取った現金の店舗での確認・入金の取消し・前受金と充当・決済会社からの入金のまとめての消込・金種表
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-payments-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "payments-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-payments",
  CRON_SECRET: "test-cron-payments",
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
const P = await imp("lib/payments.ts");
const S = await imp("lib/payment-status.ts");
const A = await imp("lib/accounting.ts");
const CC = await imp("lib/cash-count.ts");
const FORM = await imp("lib/payment-form.ts");
const PERM = await imp("lib/auth/permissions.ts");

const at = "2031-01-01T00:00:00.000Z";
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [
    { id: "tamana", code: "TM", name: "テスト玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
    { id: "koshi", code: "KS", name: "テスト合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
  ];
  const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
  db.users = [u("u_admin", "admin", "hq"), u("u_mgr", "store_manager", "tamana"), u("u_staff", "store_staff", "tamana"), u("u_mgr_k", "store_manager", "koshi")];
  db.customers = [{ id: "c1", code: "C-1", name: "テスト 永田", kana: "", type: "individual", phone: "", address: "", storeId: "tamana", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at }];
  db.orders = [{ id: "o1", number: "O-1", customerId: "c1", storeId: "tamana", title: "表替え", status: "invoiced", total: 300000, workerIds: [], progressNotes: [], createdBy: "u_staff", createdAt: at, updatedAt: at, salesDate: "2031-03-10", completedAt: "2031-03-10" }];
  db.invoices = [{ id: "i1", number: "I-1", customerId: "c1", storeId: "tamana", orderId: "o1", total: 300000, tax: 27272, paidAmount: 0, status: "issued", issueDate: "2031-03-10", dueDate: "2031-03-31", items: [], createdBy: "u_staff", createdAt: at, updatedAt: at }];
  return db;
}
const yen = (n) => n;

/* ================================================================== */
section("1. 入金の状況 (payment-status.ts)");
{
  const st = (p) => S.paymentState({ method: "cash", ...p });
  eq([st({}), st({ heldBy: "u" }), st({ heldBy: "u", depositedAt: at })], ["cash_in", "cash_held", "cash_in"], "現金: 入金済み / 現場で受領 (店舗での確認待ち) / 確認済み");
  eq([S.paymentState({ method: "card" }), S.paymentState({ method: "card", settledOn: "2031-01-02" }), S.paymentState({ method: "transfer" })], ["settle_wait", "settled", "bank"], "カード: 決済会社からの入金待ち → 入金完了、振込は入金確認済み");
  eq([S.paymentState({ method: "voucher", voucher: { kind: "own" } }), S.paymentState({ method: "voucher", voucher: { kind: "external" } }), S.paymentState({ method: "voucher", voucher: { kind: "external" }, settledOn: "2031-01-02" })], ["voucher_own", "voucher_wait", "voucher_redeemed"], "商品券: 自社 (換金なし) / 自治体など 換金待ち → 換金済み");
  eq([S.bookAmountOf({ method: "voucher", amount: 120000, voucher: { kind: "own", bookAmount: 100000 } }), S.bookAmountOf({ method: "voucher", amount: 120000, voucher: { kind: "own" } }), S.bookAmountOf({ method: "cash", amount: 5000 })], [100000, 120000, 5000], "会計上の金額: 自社の商品券は販売した額");
  eq([S.advanceState({ date: "2031-03-01" }, "2031-03-10"), S.advanceState({ date: "2031-03-10" }, "2031-03-10"), S.advanceState({ date: "2031-03-01" }, undefined)], ["applied", "none", "advance"], "前受金: 売上計上日より前の入金は充当済み、計上前は充当待ち");
}

/* ================================================================== */
section("2. 永田様の例: 商品券 12 万 (自社・10 万で販売) + 現金 18 万");
{
  const db = makeDb();
  const inv = db.invoices[0];
  let err = P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 120000, method: "voucher", voucher: { kind: "own", bookAmount: 100000 } });
  ok(!err, `商品券を登録 (${err ?? "ok"})`);
  err = P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 180000, method: "cash", heldBy: "u_staff" });
  ok(!err && inv.paidAmount === 300000 && inv.status === "paid" && db.orders[0].status === "paid", "現金と合わせて請求額 → 入金完了・案件も入金済み");
  eq(db.cashEntries.length, 0, "現場で受け取った現金はまだ現金出納帳に入れない (店舗での確認待ち)");
  const sum = S.casePayments(db.orders[0], db.invoices, db.payments, ["現金", "商品券"]);
  eq([sum.paid, sum.remaining, sum.byMethod.map((m) => `${m.label}${m.amount}`), sum.overall.label], [300000, 0, ["商品券120000", "現金180000"], "現金を受領 (店舗での確認待ち)"], "案件のまとめ: 方法ごとの金額と、店舗での確認待ち");
  const dep = P.depositCash(db, "u_mgr", db.payments.filter((p) => p.method === "cash").map((p) => p.id), "2031-03-11");
  eq([dep.count, dep.amount, db.cashEntries.length, db.cashEntries[0]?.date, db.cashEntries[0]?.amount], [1, 180000, 1, "2031-03-11", 180000], "店舗で確認 → 確認した日に現金出納帳へ 1 行");
  const dep2 = P.depositCash(db, "u_mgr", db.payments.map((p) => p.id), "2031-03-12");
  ok(dep2.count === 0 && db.cashEntries.length === 1, "2 回確認しても二重に記帳しない");
  eq(S.casePayments(db.orders[0], db.invoices, db.payments, []).overall.label, "入金完了", "確認のあとは入金完了");
  const rows = A.buildJournal(db, { from: "2031-03-01", to: "2031-03-31" });
  const voucher = rows.filter((r) => r.kind === "receipt" && /商品券/.test(r.memo));
  eq(voucher.map((r) => [r.debit.account, r.credit.account, r.debit.amount]), [["前受金", "売掛金", 100000], ["売上値引高", "売掛金", 20000]], "会計: 商品券は 前受金 10 万 (販売した額) + プレミアム分 2 万 / 売掛金 12 万");
  const cash = rows.find((r) => r.kind === "receipt" && /現金/.test(r.memo));
  eq([cash?.debit.account, cash?.credit.account, cash?.debit.amount], ["現金", "売掛金", 180000], "会計: 現金 18 万 / 売掛金");
}

/* ================================================================== */
section("3. 入金の取消し (訂正)");
{
  const db = makeDb();
  const inv = db.invoices[0];
  // 間違えて現金 30 万を登録 (店舗で受け取り = すぐに現金出納帳へ)
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 300000, method: "cash" });
  eq([inv.status, db.orders[0].status, db.cashEntries.length], ["paid", "paid", 1], "誤って現金 30 万を登録 (入金完了・現金出納帳に 1 行)");
  const p = db.payments[0];
  const r = P.voidPayment(db, "u_mgr", p.id, "内訳の誤り (商品券 12 万・現金 18 万が正しい)", "2031-03-12");
  ok(!r.error, `取り消す (${r.error ?? "ok"})`);
  eq([db.payments.length, inv.paidAmount, inv.status, db.orders[0].status], [0, 0, "issued", "invoiced"], "入金の記録を消し、請求の残高と案件の状態を戻す");
  const rev = db.cashEntries.find((c) => c.source === "payment_void");
  eq([db.cashEntries.length, rev?.direction, rev?.amount, rev?.date, rev?.account], [2, "out", 300000, "2031-03-12", "入金の取消し"], "現金出納帳は消さずに打ち消しの行 (出金)");
  const log = db.auditLogs.at(-1);
  ok(log.action === "delete" && log.entity === "payment" && log.changes.some((c) => c.field === "deletedRecord" && c.before.id === p.id), "変更履歴に取り消した入金の内容と理由");
  ok(P.voidPayment(db, "u_mgr", p.id, "x", "2031-03-12").error, "同じ入金は 2 回取り消せない");
  // 正しい内容で登録し直す
  P.applyPayment(db, "u_mgr", inv, { date: "2031-03-10", amount: 120000, method: "voucher", voucher: { kind: "own", bookAmount: 100000 } });
  P.applyPayment(db, "u_mgr", inv, { date: "2031-03-10", amount: 180000, method: "cash" });
  eq([inv.paidAmount, inv.status, db.orders[0].status, db.cashEntries.filter((c) => c.source === "payment").reduce((a, c) => a + c.amount, 0) - db.cashEntries.filter((c) => c.source === "payment_void").reduce((a, c) => a + c.amount, 0)], [300000, "paid", "paid", 180000], "登録し直すと入金完了・現金出納帳の現金の増減は 18 万");
  // 権限
  const user = (id) => db.users.find((u) => u.id === id);
  eq([PERM.canCorrectPayment(user("u_admin"), "tamana"), PERM.canCorrectPayment(user("u_mgr"), "tamana"), PERM.canCorrectPayment(user("u_staff"), "tamana"), PERM.canCorrectPayment(user("u_mgr_k"), "tamana")], [true, true, false, false], "取消し: 管理者・その店舗の店長 (店舗スタッフ・ほかの店舗の店長は不可)");
}

/* ================================================================== */
section("4. 前受金 (施工完了 = 売上計上の前の入金) と充当");
{
  const db = makeDb();
  const o = db.orders[0];
  o.status = "scheduled";
  delete o.salesDate;
  delete o.completedAt;
  const inv = db.invoices[0];
  inv.issueDate = "2031-02-20";
  P.applyPayment(db, "u_staff", inv, { date: "2031-02-25", amount: 100000, method: "transfer" });
  let rows = A.buildJournal(db, { from: "2031-02-01", to: "2031-03-31" });
  const rc = rows.find((r) => r.kind === "receipt");
  eq([rc?.debit.account, rc?.credit.account], ["普通預金", "前受金"], "施工完了の前の入金は 前受金");
  ok(!rows.some((r) => r.kind === "transfer"), "まだ充当しない");
  eq(S.casePayments(o, db.invoices, db.payments, []).lines[0].advance, "advance", "状況: 前受金 (充当待ち)");
  o.status = "invoiced";
  o.completedAt = "2031-03-10";
  o.salesDate = "2031-03-10";
  rows = A.buildJournal(db, { from: "2031-02-01", to: "2031-03-31" });
  const tr = rows.find((r) => r.kind === "transfer");
  eq([tr?.date, tr?.debit.account, tr?.credit.account, tr?.debit.amount], ["2031-03-10", "前受金", "売掛金", 100000], "施工完了 (売上計上日) に 前受金 → 売掛金 の振替");
  eq(rows.find((r) => r.kind === "receipt")?.credit.account, "前受金", "入金の仕訳は前受金のまま (二重に計上しない)");
  eq(S.casePayments(o, db.invoices, db.payments, []).lines[0].advance, "applied", "状況: 前受金は売上に充当済み");
}

/* ================================================================== */
section("5. 決済会社からの入金のまとめての消込");
{
  const db = makeDb();
  db.invoices.push({ ...db.invoices[0], id: "i2", number: "I-2", orderId: undefined, total: 50000, paidAmount: 0 });
  P.applyPayment(db, "u_staff", db.invoices[0], { date: "2031-03-10", amount: 300000, method: "card" });
  P.applyPayment(db, "u_staff", db.invoices[1], { date: "2031-03-11", amount: 50000, method: "paypay" });
  ok(db.payments.every((p) => S.awaitsSettlement(p)), "カード・電子決済は決済会社からの入金待ち");
  const r = P.settlePayments(db, "u_mgr", db.payments.map((p) => p.id), "2031-03-25", 343000);
  eq([r.count, r.amount, db.payments.every((p) => p.settledOn === "2031-03-25")], [2, 350000, true], "2 件をまとめて消込");
  ok(/差額 ¥7,000/.test(r.note) && db.payments.every((p) => p.settleNote === r.note), `通帳の入金との差 (手数料) はメモだけ (${r.note})`);
  ok(P.settlePayments(db, "u_mgr", db.payments.map((p) => p.id), "2031-03-26").error, "消込済みは選べない");
  const st = A.buildJournal(db, { from: "2031-03-01", to: "2031-03-31" }).filter((x) => x.kind === "settle");
  eq(st.map((x) => x.debit.amount), [300000, 50000], "会計: 決済会社からの入金は案件ごとに (手数料は通帳でまとめて仕訳)");
}

/* ================================================================== */
section("6. 金種表・入金のフォームの読み取り");
{
  const counts = CC.parseCounts((k) => ({ d10000: "12", d5000: "1", d1000: "3", d100: "４", d1: "-2" })[k] ?? "");
  eq([counts, CC.countTotal(counts)], [{ 10000: 12, 5000: 1, 1000: 3, 100: 4 }, 128400], "枚数から合計 (全角の数字も・負の値は 0)");
  const store = CC.withCount({}, "tamana", { date: "2031-03-11", counts, total: 128400, book: 130000, by: "u_mgr", at }, "2031-03-11");
  eq(CC.latestCount(store, "tamana", "2031-03-31")?.total, 128400, "いちばん新しい記録");
  const fd = new FormData();
  fd.set("voucherKind", "own");
  fd.set("voucherBook", "100,000");
  fd.set("fieldCash", "1");
  eq(FORM.paymentExtrasOf(fd, { id: "u_staff" }), { voucher: { kind: "own", bookAmount: 100000 }, heldBy: "u_staff" }, "フォーム: 自社の商品券の会計上の金額・現場で受け取った現金");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
