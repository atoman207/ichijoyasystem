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
  eq(voucher.map((r) => [r.debit.account, r.credit.account, r.debit.amount]), [["商品券", "売掛金", 100000], ["売上値引高", "売掛金", 20000]], "会計: 商品券は 商品券 10 万 (販売した額) + 入金されないプレミアム分 2 万 / 売掛金 12 万");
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
  eq(st.map((x) => `${x.debit.account}/${x.credit.account}:${x.debit.amount}`).sort(), ["支払手数料/未収入金:1000", "支払手数料/未収入金:6000", "普通預金/未収入金:343000"], "会計: 決済会社からの入金は 1 回の振込ごとに 普通預金 (通帳の入金 = 343,000)・支払手数料 / 未収入金 (対象額 350,000)。手数料は税区分ごと");
  eq(st.filter((x) => x.debit.account === "支払手数料").map((x) => `${x.debit.tax}:${x.debit.amount}`).sort(), ["課対仕入10%:1000", "非課税仕入:6000"], "手数料の税区分: 電子決済 = 課税仕入 10%・カード = 非課税仕入 (割合で分ける)");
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
  eq(FORM.paymentExtrasOf(fd), { voucher: { kind: "own", bookAmount: 100000 } }, "フォーム: 自社の商品券の会計上の金額 (「現場で受け取った現金」は 2026-12-02 にやめた)");
}

/* ================================================================== */
section("7. 現金出納帳の繰越 = 帳簿の起点 (お客様のご連絡 2026-12-01「■1」)");
{
  const CB = await imp("lib/cashbook.ts");
  const e = (id, date, direction, amount, source = "payment", createdAt = at) => ({ id, number: id, storeId: "koshi", date, direction, amount, account: source === "opening" ? "前期繰越" : "売掛金回収 (現金入金)", description: "", source, recordedBy: "u_mgr_k", createdAt, updatedAt: createdAt });
  // 合志店の例: 帳簿を始める前 (11/28) に現金の入金を記録 → 12/1 にスプレッドシートの繰越を登録 (12/1 の現場の現金の確認は繰越より先に登録)
  const entries = [
    e("c_before", "2031-11-28", "in", 117700),
    e("c_held", "2031-12-01", "in", 9900, "payment", "2031-12-01T09:57:00.000Z"),
    e("c_open", "2031-12-01", "in", 595230, "opening", "2031-12-01T09:59:00.000Z"),
    e("c_out", "2031-12-02", "out", 5000, "manual"),
  ];
  eq(CB.bookStartOf(entries, "koshi"), "2031-12-01", "帳簿の起点 = 繰越の日");
  eq(CB.sortCash(entries).map((c) => c.id), ["c_before", "c_open", "c_held", "c_out"], "同じ日は繰越が先 (その日の始まりの手元現金)");
  const dec = CB.cashMonth(entries, "koshi", "2031-12");
  eq([dec.opening, dec.totalIn, dec.totalOut, dec.closing, dec.rows.map((r) => r.balance)], [0, 605130, 5000, 600130, [595230, 605130, 600130]], "12 月: 前月からの繰越は 0 (11/28 の入金は繰越の額に含まれる)、繰越 → 当日の入金 → 出金の順に積み上げる");
  const nov = CB.cashMonth(entries, "koshi", "2031-11");
  eq([nov.opening, nov.totalIn, nov.closing, nov.rows.map((r) => r.beforeStart)], [0, 0, 0, [true]], "11 月: 繰越より前の記帳は出すが残高・合計に数えない");
  eq([CB.cashBalance(entries, "koshi", "2031-11-30"), CB.cashBalance(entries, "koshi", "2031-12-01"), CB.cashBalance(entries, "koshi", "2031-12-31")], [0, 605130, 600130], "今日の残高 (金種表の帳簿) も繰越から");
  const noOpening = entries.filter((c) => c.source !== "opening");
  eq([CB.bookStartOf(noOpening, "koshi"), CB.cashBalance(noOpening, "koshi", "2031-12-31")], [undefined, 122600], "繰越のない店舗はこれまでどおりすべての記帳を数える");
  // 玉名店の例: 繰越より前の入金と銀行預入 (差し引き 0) は残高に影響しない
  const tm = [e("t1", "2031-11-28", "in", 542200), e("t2", "2031-11-30", "out", 542200, "manual"), e("t3", "2031-12-01", "in", 422769, "opening")].map((c) => ({ ...c, storeId: "tamana" }));
  eq(CB.cashBalance(tm, "tamana", "2031-12-01"), 422769, "繰越の前の入金と預け入れは数えない (繰越の額のまま)");
}

/* ================================================================== */
section("8. カード・電子決済は決済会社からの入金まで「入金済」と出さない (お客様のご連絡 2026-12-01「■2」)");
{
  const RW = await imp("lib/receipt-wait.ts");
  const db = makeDb();
  const inv = db.invoices[0];
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 300000, method: "card" });
  eq([inv.status, db.orders[0].status], ["paid", "paid"], "カードで支払い: 請求書・受注の状態は入金済 (お客様からの売掛はない)");
  let idx = RW.receiptWaitIndex(db);
  eq([idx.invoice(inv)?.label, idx.order(db.orders[0])?.label], ["カード決済済・入金待ち", "カード決済済・入金待ち"], "表示は「カード決済済・入金待ち」");
  P.settlePayments(db, "u_mgr", db.payments.map((p) => p.id), "2031-03-25", 296700);
  idx = RW.receiptWaitIndex(db);
  eq([idx.invoice(inv), idx.order(db.orders[0])], [undefined, undefined], "決済会社からの入金を消し込むと「入金済」");
  eq(
    [
      S.receiptWait([{ method: "paypay" }])?.label,
      S.receiptWait([{ method: "voucher", voucher: { kind: "external" } }])?.label,
      S.receiptWait([{ method: "voucher", voucher: { kind: "own" } }]),
      S.receiptWait([{ method: "cash", heldBy: "u_staff" }])?.label,
      S.receiptWait([{ method: "cash", heldBy: "u_staff", depositedAt: at }]),
      S.receiptWait([{ method: "transfer" }]),
    ],
    ["電子決済済・入金待ち", "商品券受領・換金待ち", undefined, "現金受領・店舗確認待ち", undefined, undefined],
    "電子決済・自治体などの商品券・現場の現金も、届くまで待ちの表示 (自社の商品券・振込・確認済みの現金は入金済)",
  );
  const db2 = makeDb();
  P.applyPayment(db2, "u_staff", db2.invoices[0], { date: "2031-03-10", amount: 100000, method: "card" });
  eq([db2.invoices[0].status, RW.receiptWaitIndex(db2).invoice(db2.invoices[0])], ["partially_paid", undefined], "一部入金はこれまでどおり「一部入金」");
}

/* ================================================================== */
section("9. 現場で受け取った現金の記帳を消すと「店舗での確認待ち」に戻る");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const CA = await imp("lib/actions/cashbook.ts");
  const now = new Date().toISOString();
  let sid = "";
  await store.mutate((x) => {
    sid = x.stores.find((s) => s.kind === "store")?.id ?? x.stores[0].id;
    x.users.push({ id: "u_cb_admin", name: "試験 管理者", email: "u_cb_admin@example.test", role: "admin", storeId: "hq", active: true, createdAt: now, updatedAt: now });
    x.customers.push({ id: "c_cb", code: "C-9901", name: "架空 様", kana: "", phone: "", address: "", storeId: sid, type: "individual", preferredChannel: "phone", tags: [], createdAt: now, updatedAt: now });
    x.invoices.push({ id: "i_cb", number: "I-CB-1", customerId: "c_cb", storeId: sid, total: 9900, tax: 900, paidAmount: 0, status: "issued", issueDate: "2031-12-01", dueDate: "2031-12-31", items: [], createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
    const inv = x.invoices.find((i) => i.id === "i_cb");
    P.applyPayment(x, "u_cb_admin", inv, { date: "2031-12-01", amount: 9900, method: "cash", heldBy: "u_cb_admin" });
    const pay = x.payments.find((p) => p.invoiceId === "i_cb");
    P.depositCash(x, "u_cb_admin", [pay.id], "2031-12-01");
  });
  const pay = () => store.getDb().payments.find((p) => p.invoiceId === "i_cb");
  const line = store.getDb().cashEntries.find((c) => c.source === "payment" && c.sourceId === pay().id);
  ok(line && pay().depositedAt && !S.awaitsDeposit(pay()), "店舗で確認 → 現金出納帳に記帳");
  const r = await act(store.getDb().users.find((x) => x.id === "u_cb_admin"), () => CA.deleteCashEntry(line.id, form({ returnTo: `/cashbook?store=${sid}` })));
  ok(r.msg && !r.err, `記帳を削除 (${r.msg ?? r.err})`);
  eq([S.awaitsDeposit(pay()), pay().depositedAt ?? null, store.getDb().cashEntries.some((c) => c.sourceId === pay().id)], [true, null, false], "入金は「店舗での確認待ち」に戻る (もう一度確認して記帳できる)");
  ok(/確認待ち」に戻しました/.test(store.getDb().auditLogs.at(-1)?.summary ?? ""), "変更履歴にも残す");
}

/* ================================================================== */
section("10. 現金は現金出納帳への記帳で入金が確定する (現金の入金予定)");
{
  const store = await imp("lib/db/store.ts");
  const CE = await imp("lib/cash-expected.ts");
  const CA = await imp("lib/actions/cashbook.ts");
  const PA = await imp("lib/actions/payments.ts");
  const now = new Date().toISOString();
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  let sid = "";
  await store.mutate((x) => {
    sid = x.stores.find((s) => s.kind === "store")?.id ?? x.stores[0].id;
    const other = x.stores.find((s) => s.kind === "store" && s.id !== sid)?.id ?? "hq";
    x.users.push({ id: "u_ce_other", name: "試験 他店", email: "u_ce_other@example.test", role: "store_staff", storeId: other, active: true, createdAt: now, updatedAt: now });
    const order = (id, plannedPayment, siteInfo) => x.orders.push({ id, number: id, customerId: "c_cb", storeId: sid, title: "畳", status: "invoiced", total: 22000, plannedPayment, siteInfo, source: "system", createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
    const invoice = (id, orderId) => x.invoices.push({ id, number: id.toUpperCase(), customerId: "c_cb", storeId: sid, orderId, total: 22000, tax: 2000, paidAmount: 0, status: "issued", issueDate: "2031-12-02", dueDate: "2031-12-31", items: [], createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
    order("o_ce_cash", "cash");
    order("o_ce_card", "card");
    order("o_ce_site", "transfer", { paymentMethods: ["現金", "カード"] });
    invoice("i_ce_cash", "o_ce_cash");
    invoice("i_ce_card", "o_ce_card");
    invoice("i_ce_site", "o_ce_site");
    x.receipts ??= [];
    x.receipts.push({ id: "rc_ce1", number: "R-CE-1", invoiceId: "i_ce_card", orderId: "o_ce_card", customerId: "c_cb", storeId: sid, issueDate: "2031-12-02", addressee: "架空", honorific: "様", purpose: "畳代として", amount: 22000, tax: 2000, parts: [{ method: "cash", amount: 12000 }, { method: "card", amount: 10000 }], status: "issued", createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
  });
  const db = () => store.getDb();
  const mine = () => CE.expectedCash(db(), sid).filter((e) => e.invoiceId.startsWith("i_ce_"));
  eq(mine().map((e) => [e.invoiceId, e.basis, e.amount]), [["i_ce_card", "receipt", 12000], ["i_ce_cash", "plan", 22000], ["i_ce_site", "plan", 22000]], "入金予定: 領収書を発行した現金が先・現金払いの予定 (受注の入金の予定方法・現場の情報の支払い方法)");
  const admin = db().users.find((x) => x.id === "u_cb_admin");
  const no = await act(db().users.find((x) => x.id === "u_ce_other"), () => PA.postCashReceipts(form({ invoiceId: "i_ce_cash", "amount:i_ce_cash": "22000", date: today })));
  ok(/ほかの店舗/.test(no.err ?? ""), "ほかの店舗の社員は記帳できない");
  const none = await act(admin, () => PA.postCashReceipts(form({ date: today })));
  ok(/選んでください/.test(none.err ?? ""), "選ばなければ記帳しない");
  // 一部だけ集金 (残りは入金予定のまま)
  const part = await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_ce_cash", "amount:i_ce_cash": "10000", date: today })));
  const inv = () => db().invoices.find((i) => i.id === "i_ce_cash");
  eq([Boolean(part.msg), inv().paidAmount, inv().status, mine().find((e) => e.invoiceId === "i_ce_cash")?.amount], [true, 10000, "partially_paid", 12000], "一部だけ受け取った: 受け取った額で入金確定・残りは入金予定のまま");
  const line = db().cashEntries.find((c) => c.source === "payment" && c.sourceId === db().payments.find((p) => p.invoiceId === "i_ce_cash")?.id);
  eq([line?.amount, line?.direction, line?.date, line?.storeId], [10000, "in", today, sid], "現金出納帳に 1 件 1 行 (記帳の日・請求書の店舗)");
  // 領収書の現金: memo に領収書の番号
  await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_ce_card", "amount:i_ce_card": "12000", date: today })));
  eq(db().payments.filter((p) => p.invoiceId === "i_ce_card").map((p) => [p.method, p.amount, p.memo]), [["cash", 12000, "領収書 R-CE-1 (現金)"]], "領収書を発行した現金の記帳は領収書とつながる");
  eq(mine().some((e) => e.invoiceId === "i_ce_card"), false, "領収書の現金を記帳したあと、残り (カード) は現金の予定にしない");
  // 現金からカードに変わった: 請求書の画面でカードの入金 → 入金予定から消える
  await store.mutate((x) => P.applyPayment(x, "u_cb_admin", x.invoices.find((i) => i.id === "i_ce_site"), { date: today, amount: 22000, method: "card" }));
  eq(mine().some((e) => e.invoiceId === "i_ce_site"), false, "カードで支払われた請求書は現金の入金予定から消える");
  // 記帳の行を消す = 入金の確定の取消し
  const del = await act(admin, () => CA.deleteCashEntry(line.id, form({ returnTo: `/cashbook?store=${sid}` })));
  eq([/入金予定/.test(del.msg ?? ""), inv().paidAmount, inv().status, db().payments.some((p) => p.invoiceId === "i_ce_cash"), db().cashEntries.some((c) => c.source === "payment_void" && c.storeId === sid && c.amount === 10000)], [true, 0, "issued", false, false], "現金出納帳の入金の行を消すと入金の確定も取り消す (未入金に戻る・打ち消しの行は作らない)");
  eq(mine().find((e) => e.invoiceId === "i_ce_cash")?.amount, 22000, "もう一度入金予定に出る");
}

/* ================================================================== */
section("11. 複数の支払方法・商品券のその場の販売・手で記帳した入金の消込・決済手数料・月次の表 (2026-12-02 ■3〜■7)");
{
  const store = await imp("lib/db/store.ts");
  const CE = await imp("lib/cash-expected.ts");
  const CA = await imp("lib/actions/cashbook.ts");
  const PA = await imp("lib/actions/payments.ts");
  const AM = await imp("lib/cash-ar-match.ts");
  const ST = await imp("lib/settlements.ts");
  const MO = await imp("lib/ar-monthly.ts");
  const now = new Date().toISOString();
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const first = `${month}-01`;
  let sid = "";
  await store.mutate((x) => {
    sid = x.stores.find((s) => s.kind === "store")?.id ?? x.stores[0].id;
    x.customers.push({ id: "c_mx", code: "C-9911", name: "架空 山田", kana: "カクウ ヤマダ", phone: "", address: "", storeId: sid, type: "individual", preferredChannel: "phone", tags: [], createdAt: now, updatedAt: now });
    const add = (n, total) => {
      x.orders.push({ id: `o_mx${n}`, number: `O-MX-${n}`, customerId: "c_mx", storeId: sid, title: "畳", status: "invoiced", total, salesDate: first, completedAt: first, plannedPayment: "cash", source: "system", createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
      x.invoices.push({ id: `i_mx${n}`, number: `I-MX-${n}`, customerId: "c_mx", storeId: sid, orderId: `o_mx${n}`, total, tax: Math.floor(total / 11), paidAmount: 0, status: "issued", issueDate: first, dueDate: today, items: [], createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
    };
    add(1, 300000); // 現金 10 万 + カード 20 万
    add(2, 160000); // 現金 10 万 + 商品券 6 万 (5 万で販売・プレミアム 1 万は後日入金)
    add(3, 44000); // 現金出納帳から直接入金
    add(4, 33000); // 手で記帳した売掛金回収の行をあとから消込
  });
  const db = () => store.getDb();
  const admin = db().users.find((x) => x.id === "u_cb_admin");
  const inv = (n) => db().invoices.find((i) => i.id === `i_mx${n}`);
  const pays = (n) => db().payments.filter((p) => p.invoiceId === `i_mx${n}`);
  const lines = (n) => db().cashEntries.filter((c) => c.source === "payment" && pays(n).some((p) => p.id === c.sourceId));
  const before = MO.arMonthly(db(), month);
  eq(before.diff, 0, "月次の表: はじめの状態で 計算した月末残高 = 一覧の月末残高");

  // ■4 現金 10 万 + カード 20 万
  const over = await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_mx1", "amount:i_mx1": "100000", "om1:i_mx1": "card", "oa1:i_mx1": "250000", date: today })));
  ok(/請求の残り/.test(over.err ?? ""), "内訳の合計が請求の残りを超えると記帳しない");
  const mix = await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_mx1", "amount:i_mx1": "100,000", "om1:i_mx1": "card", "oa1:i_mx1": "200000", date: today })));
  eq([Boolean(mix.msg), inv(1).status, pays(1).map((p) => `${p.method}:${p.amount}`).sort(), lines(1).map((c) => c.amount)], [true, "paid", ["card:200000", "cash:100000"], [100000]], "売上 30 万 = 現金 10 万 + カード 20 万: 現金出納帳には 10 万だけ・売掛金は 30 万消える");
  eq(S.awaitsSettlement(pays(1).find((p) => p.method === "card")), true, "カード 20 万は決済会社からの入金待ち (未収入金)");

  // ■5 売上 16 万 = 現金 10 万 + 商品券 6 万 (5 万で販売・その場で使用・プレミアム 1 万は後日入金)
  await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_mx2", "amount:i_mx2": "100000", "om1:i_mx2": "voucher", "oa1:i_mx2": "60000", "vk:i_mx2": "own", "vb:i_mx2": "50000", "vs:i_mx2": "1", "vp:i_mx2": "1", date: today })));
  const v = pays(2).find((p) => p.method === "voucher");
  eq([inv(2).status, inv(2).paidAmount, v?.voucher], ["paid", 160000, { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true }], "売掛金の回収 16 万 (現金 10 万 + 商品券 6 万)");
  eq(lines(2).map((c) => `${c.account}:${c.amount}`).sort(), ["商品券:50000", "売掛金回収 (現金入金):100000"], "現金出納帳: 商品券 5 万 + 売掛金 10 万 = 実際の現金 15 万");
  eq([S.paymentState(v), S.uncollectedKind(v), S.uncollectedAmount(v)], ["premium_wait", "premium", 10000], "プレミアム分 1 万は入金待ち (未収入金)");
  const j = A.buildJournal(db(), { from: today, to: today }).filter((r) => r.ref === "I-MX-2");
  const set = A.accountingSettings(db());
  eq(j.map((r) => `${r.debit.account}/${r.credit.account}:${r.debit.amount}`).sort(), [`${set.cash}/${set.receivable}:100000`, `${set.cash}/${set.voucherOwn}:50000`, `${set.voucherOwn}/${set.receivable}:60000`].sort(), "仕訳: 現金 15 万・商品券 (額面) 6 万 / 売掛金");

  // ■3 現金出納帳から直接入金 → 候補 → 消込
  eq(AM.arCandidates(db(), sid, { name: "山田", amount: 44000 }).slice(0, 1).map((c) => [c.number, c.nameMatch, c.amountMatch]), [["I-MX-3", true, true]], "相手先・金額から売掛金の候補 (名前も金額も合うものが先)");
  const noPick = await act(admin, () => CA.createCashEntry(form({ storeId: sid, direction: "in", date: today, amount: "44000", accountIn: "売掛金回収 (現金入金)", counterparty: "山田", description: "", returnTo: `/cashbook?store=${sid}` })));
  ok(/請求書を選んで/.test(noPick.err ?? "") && /I-MX-3/.test(noPick.err ?? ""), "売掛金回収を請求書なしで記帳しようとすると断る (候補を知らせる)");
  const direct = await act(admin, () => CA.createCashEntry(form({ storeId: sid, direction: "in", date: today, amount: "44000", accountIn: "雑収入", counterparty: "山田", description: "", arInvoiceId: "i_mx3", returnTo: `/cashbook?store=${sid}` })));
  eq([/消し込みました/.test(direct.msg ?? ""), inv(3).status, lines(3).map((c) => `${c.account}:${c.amount}`)], [true, "paid", ["売掛金回収 (現金入金):44000"]], "請求書を選んで記帳 → 入金の記録と現金出納帳の行が同時にでき、売掛金が消える");
  // 請求書のない売掛金
  const none = await act(admin, () => CA.createCashEntry(form({ storeId: sid, direction: "in", date: today, amount: "5000", accountIn: "売掛金回収 (現金入金)", counterparty: "以前のお客様", description: "", arNone: "1", returnTo: `/cashbook?store=${sid}` })));
  ok(Boolean(none.msg) && !AM.unlinkedCashReceipts(db(), sid).some((c) => c.amount === 5000), "請求書のない売掛金の回収は確かめたうえで記帳 (反映されていない入金に出さない)");
  // 以前に手で記帳した行 (売掛金に反映されていない入金) の消込
  await store.mutate((x) => x.cashEntries.push({ id: "cash_old1", number: "CASH-OLD-1", storeId: sid, date: today, direction: "in", amount: 33000, account: "売掛金回収 (現金入金)", counterparty: "架空 山田", description: "", source: "manual", recordedBy: "u_cb_admin", createdAt: now, updatedAt: now }));
  eq(AM.unlinkedCashReceipts(db(), sid).map((c) => c.id), ["cash_old1"], "手で記帳した売掛金回収で、請求書の入金になっていない行を見つける");
  const count = db().cashEntries.length;
  const rec = await act(admin, () => CA.reconcileCashEntry("cash_old1", form({ invoiceId: "i_mx4", returnTo: `/cashbook?store=${sid}` })));
  const old = db().cashEntries.find((c) => c.id === "cash_old1");
  eq([Boolean(rec.msg), inv(4).status, db().cashEntries.length, old.source, old.sourceId === pays(4)[0]?.id, AM.unlinkedCashReceipts(db(), sid).length], [true, "paid", count, "payment", true, 0], "消し込む: その行が請求書の入金になる (行は増えない・売掛金が消える)");

  // ■3 訂正: 入金を取り消すと売掛金の消込も戻る
  const fix = await act(admin, () => PA.cancelPayment(pays(3)[0].id, form({ reason: "金額の誤り", returnTo: `/cashbook?store=${sid}` })));
  eq([/売掛金の消込も戻しました/.test(fix.msg ?? ""), inv(3).status, inv(3).paidAmount, CE.expectedCash(db(), sid).some((e) => e.invoiceId === "i_mx3")], [true, "issued", 0, true], "記帳の訂正 (取消し): 売掛金の消込も戻り、現金の入金予定に戻る");
  await act(admin, () => PA.postCashReceipts(form({ invoiceId: "i_mx3", "amount:i_mx3": "44000", date: today })));

  // ■6 決済会社からの入金 (対象額 20 万・手数料 6,400・通帳 193,600)
  const card = pays(1).find((p) => p.method === "card");
  const tooMuch = await act(admin, () => PA.settlePaymentsBulk(form({ paymentId: card.id, settledOn: today, deposit: "210000", returnTo: "/finance?tab=settlement" })));
  ok(/より多く/.test(tooMuch.err ?? ""), "通帳の金額が選んだ合計より多いときは消し込まない");
  await act(admin, () => PA.settlePaymentsBulk(form({ paymentId: card.id, settledOn: today, deposit: "193600", memo: "支払明細 1", returnTo: "/finance?tab=settlement" })));
  const b = ST.settlementsOf(db().settings).at(-1);
  eq([b.gross, b.fee, b.deposit, b.kinds, pays(1).find((p) => p.method === "card").settleId === b.id], [200000, 6400, 193600, ["card"], true], "1 回の振込の記録: 入金の対象額・支払手数料・実際の銀行入金額");
  const sj = A.buildJournal(db(), { from: today, to: today, kinds: ["settle"] }).filter((r) => r.ref === "I-MX-1" || r.ref === b.id);
  eq(sj.map((r) => `${r.debit.account}/${r.credit.account}:${r.debit.amount}`).sort(), [`${set.bank}/${set.cardReceivable}:193600`, `${set.settleFee}/${set.cardReceivable}:6400`].sort(), "仕訳: 普通預金 193,600 (通帳の入金)・支払手数料 6,400 / 未収入金 20 万");
  const uc = ST.uncollectedAsOf(db(), today, (id) => id === sid);
  eq([uc.byKind.card.amount >= 0, uc.items.some((x) => x.payment.id === card.id), uc.items.find((x) => x.invoiceId === "i_mx2")?.amount], [true, false, 10000], "未収入金の残高: 消し込んだカードは消え、プレミアム分 1 万が残る");

  // ■7 月次の表
  const m = MO.arMonthly(db(), month);
  eq(m.diff, 0, `月次の表: 計算した月末残高 = 一覧の月末残高 (差 ${m.diff}・不一致 ${JSON.stringify(m.mismatches.slice(0, 3))})`);
  eq([m.sales - before.sales, m.receipts.cash - before.receipts.cash, m.receipts.voucherCash - before.receipts.voucherCash, m.receipts.settled - before.receipts.settled, m.adjust.fee - before.adjust.fee, m.uncollected.closing.premium - before.uncollected.closing.premium], [0, 100000 + 100000 + 44000 + 33000, 50000, 193600, 6400, 10000], "月次の表: 現金・商品券の販売・決済会社からの銀行入金 (手数料を引いたあと)・手数料・プレミアム分の残高");
  ok(MO.arMonthlyCsv(m, () => "x").some((r) => r[0] === "差 (一覧 − 計算)" && r[1] === 0), "月次の表の CSV に差の行");
  // 消込の取消し → 入金待ちに戻る
  const cancel = await act(admin, () => PA.cancelSettlement(b.id, form({ reason: "金額の誤り", returnTo: "/finance?tab=settlement" })));
  eq([Boolean(cancel.msg), S.awaitsSettlement(pays(1).find((p) => p.method === "card")), ST.settlementsOf(db().settings).some((x) => x.id === b.id), MO.arMonthly(db(), month).diff], [true, true, false, 0], "消込の取消し: 入金待ちに戻り、記録が消える (月次の表も一致のまま)");
  // 商品券の現金の行を消すと商品券の入金ごと取り消す
  const vline = lines(2).find((c) => c.account === "商品券");
  await act(admin, () => CA.deleteCashEntry(vline.id, form({ returnTo: `/cashbook?store=${sid}` })));
  eq([pays(2).map((p) => p.method), inv(2).paidAmount, inv(2).status], [["cash"], 100000, "partially_paid"], "商品券の現金の行を消すと、商品券の入金 (売掛金の消込 6 万) も取り消す");
}

/* ================================================================== */
section("12. 「全額を現金」の入金を 現金 + その場で販売した商品券 に直す (お客様のご依頼 2026-12-02。voucher-fix.ts)");
{
  const VF = await imp("lib/voucher-fix.ts");
  const db = makeDb();
  db.receipts = [];
  const inv = db.invoices[0];
  inv.total = 158400;
  db.orders[0].total = 158400;
  // いまの状態: 領収書・入金は現金 158,400 (現場で受領・店舗の確認待ち)、現金出納帳には手で 2 行
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 158400, method: "cash", memo: "領収書 R-1 (現金)", heldBy: "u_staff" });
  db.receipts.push({ id: "r1", number: "R-1", invoiceId: "i1", orderId: "o1", customerId: "c1", storeId: "tamana", issueDate: "2031-03-10", addressee: "テスト 永田", honorific: "様", purpose: "畳代として", amount: 158400, tax: 14400, parts: [{ method: "cash", amount: 158400 }], status: "issued", createdBy: "u_staff", createdAt: at, updatedAt: at });
  const line = (id, number, amount, account, description, counterparty) => ({ id, number, storeId: "tamana", date: "2031-03-10", direction: "in", amount, account, description, counterparty, source: "manual", recordedBy: "u_staff", createdAt: at, updatedAt: at });
  db.cashEntries.push(line("ce1", "CASH-1", 50000, "その他の入金", "永田様", "商品券6万"), line("ce2", "CASH-2", 98400, "売掛金回収 (現金入金)", "永田様"));
  const input = { invoice: "I-1", cashLine: "CASH-2", saleLine: "CASH-1", face: 60000, premiumWait: true };
  ok(!VF.planVoucherFix(db, { ...input, face: 70000 }).ok, "現金 + 額面が請求の金額と合わなければ直さない");
  const plan = VF.planVoucherFix(db, input);
  eq([plan.ok, plan.steps.length], [true, 4], "確認: 4 つの手順 (入金の取消し・現金の行・商品券・領収書の内訳)");
  const done = VF.applyVoucherFix(db, "system", input, "2031-03-11");
  ok(done.ok, "訂正を反映");
  eq([inv.status, inv.paidAmount, db.orders[0].status], ["paid", 158400, "paid"], "請求書・案件は入金済みのまま");
  eq(db.payments.map((p) => `${p.method}:${p.amount}`).sort(), ["cash:98400", "voucher:60000"], "入金 = 現金 98,400 + 商品券 60,000");
  eq(db.payments.find((p) => p.method === "voucher").voucher, { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true }, "商品券 = 自社・販売した額 5 万・その場で販売・プレミアム分は入金待ち");
  eq(db.cashEntries.map((c) => `${c.number}:${c.account}:${c.amount}:${c.source}`).sort(), ["CASH-1:商品券:50000:payment", "CASH-2:売掛金回収 (現金入金):98400:payment"], "現金出納帳: 行は増やさず、同じ番号の 2 行が入金の行になる (残高は変わらない)");
  ok(/I-1 商品券の販売/.test(db.cashEntries[0].description) && /商品券6万/.test(db.cashEntries[0].description), "商品券の行の摘要に請求書の番号と元の書き込みを残す");
  eq(db.receipts[0].parts.map((p) => `${p.method}:${p.amount}`), ["cash:98400", "voucher:60000"], "領収書の内訳 (番号・金額はそのまま)");
  eq([db.receipts[0].number, db.receipts[0].amount, db.receipts[0].status], ["R-1", 158400, "issued"], "領収書の番号・領収金額は変えない");
  const set = A.accountingSettings(db);
  const j = A.buildJournal(db, { from: "2031-03-01", to: "2031-03-31" }).filter((r) => r.kind !== "sales" && r.ref === "I-1");
  eq(j.map((r) => `${r.debit.account}/${r.credit.account}:${r.debit.amount}`).sort(), [`${set.cash}/${set.receivable}:98400`, `${set.cash}/${set.voucherOwn}:50000`, `${set.voucherOwn}/${set.receivable}:60000`].sort(), "仕訳: 現金 98,400 / 売掛金・現金 5 万 / 商品券・商品券 6 万 (額面) / 売掛金");
  ok(!VF.planVoucherFix(db, input).ok, "2 回目は何もしない (すでに直した)");
}

section("13. 現金 + 畳プレミアム商品券 (領収書 → 現金出納帳で 1 回だけ記帳 → 消込・訂正。お客様のご質問 2026-12-03)");
{
  const store = await imp("lib/db/store.ts");
  const CE = await imp("lib/cash-expected.ts");
  const PA = await imp("lib/actions/payments.ts");
  const RA = await imp("lib/actions/receipts.ts");
  const IA = await imp("lib/actions/invoices.ts");
  const R = await imp("lib/receipts.ts");
  const ST = await imp("lib/settlements.ts");
  const MO = await imp("lib/ar-monthly.ts");
  const CB = await imp("lib/cashbook.ts");
  const now = new Date().toISOString();
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  let sid = "";
  await store.mutate((x) => {
    sid = x.stores.find((s) => s.kind === "store")?.id ?? x.stores[0].id;
    x.customers.push({ id: "c_pv", code: "C-9931", name: "架空 商品券", kana: "", phone: "", address: "", storeId: sid, type: "individual", preferredChannel: "phone", tags: [], createdAt: now, updatedAt: now });
    const add = (n, total, extra = {}) => {
      x.orders.push({ id: `o_pv${n}`, number: `O-PV-${n}`, customerId: "c_pv", storeId: sid, title: "畳表替え", status: "invoiced", total, salesDate: today, completedAt: today, siteInfo: { paymentMethods: ["現金", "商品券"] }, source: "system", createdBy: "u_cb_admin", createdAt: now, updatedAt: now, ...extra });
      x.invoices.push({ id: `i_pv${n}`, number: `I-PV-${n}`, customerId: "c_pv", storeId: sid, orderId: `o_pv${n}`, total, subtotal: total, tax: Math.floor(total / 11), paidAmount: 0, status: "issued", issueDate: today, dueDate: today, items: [], createdBy: "u_cb_admin", createdAt: now, updatedAt: now });
    };
    add(1, 158400);
    add(2, 60000); // 商品券だけ
    add(3, 100000); // 以前に販売した商品券
    add(4, 80000, { siteInfo: { paymentMethods: ["カード", "商品券"] } });
    add(5, 70000); // 請求書の画面から
  });
  const db = () => store.getDb();
  const admin = db().users.find((x) => x.id === "u_cb_admin");
  const inv = (n) => db().invoices.find((i) => i.id === `i_pv${n}`);
  const pays = (n) => db().payments.filter((p) => p.invoiceId === `i_pv${n}`);
  const rcOf = (n) => db().receipts.filter((r) => r.invoiceId === `i_pv${n}` && r.status === "issued");
  const lines = (n) => db().cashEntries.filter((c) => c.source === "payment" && pays(n).some((p) => p.id === c.sourceId));
  const exp = (n) => CE.expectedCash(db(), sid).find((e) => e.invoiceId === `i_pv${n}`);
  const bal = () => CB.cashBalance(db().cashEntries, sid, today);
  const issue = (n, amount, parts, extra = {}) => act(admin, () => RA.issueReceipt(form({ invoiceId: `i_pv${n}`, amount: String(amount), parts: JSON.stringify(parts), issueDate: today, addressee: "架空 商品券", honorific: "様", purpose: "畳工事代", alsoRecord: "1", returnTo: `/invoices/i_pv${n}`, ...extra })));
  const post = (n, o) => act(admin, () => PA.postCashReceipts(form(Object.fromEntries([["invoiceId", `i_pv${n}`], ["date", today], ...Object.entries(o).map(([k, v]) => [`${k}:i_pv${n}`, v])]))));
  const good = { amount: "98400", om1: "voucher", oa1: "60000", vk: "own", vb: "50000", vs: "1", vp: "1" };

  // 領収書: 現金 98,400 + 商品券 60,000。開いたままの以前の画面 (商品券の欄つき) から送られても入金にしない
  let r = await issue(1, 158400, [{ method: "cash", amount: 98400 }, { method: "voucher", amount: 60000 }], { voucherKind: "own", voucherBook: "50000", voucherSold: "1" });
  eq([Boolean(r.err), pays(1).length, lines(1).length, inv(1).paidAmount], [false, 0, 0, 0], `領収書の発行では 現金も商品券も入金にしない (現金出納帳にも入らない) ${r.err ?? ""}`);
  ok(/現金 ¥98,400・商品券 ¥60,000 は入金予定/.test(r.msg ?? "") && /現金出納帳/.test(r.msg ?? ""), `現金と商品券をまとめて現金出納帳で記帳すると案内する (${r.msg})`);
  eq([exp(1)?.amount, exp(1)?.others, exp(1)?.voucher, exp(1)?.remaining], [98400, [{ method: "voucher", amount: 60000 }], true, 158400], "現金の入金予定: 現金 98,400 と商品券 60,000 (額面) が初めから入る");
  ok(R.receiptChecks(db(), inv(1)).some((c) => /現金 ¥98,400・商品券 ¥60,000 は入金予定/.test(c.text)), "請求書の画面にも 現金・商品券は入金予定と出る");
  r = await act(admin, () => RA.recordReceiptPayments(rcOf(1)[0].id, form({ date: today })));
  eq([pays(1).length, Boolean(r.msg)], [0, true], "「カード・電子決済・振込などの入金を記録」を押しても商品券は入金にしない (以前は自治体の商品券 = 換金待ちになっていた)");

  // 入れ忘れ・入れ間違いは断る (何も書かない)
  const b0 = bal();
  for (const [label, o, re] of [
    ["販売した額が空欄", { ...good, vb: "" }, /販売した額/],
    ["販売した額が 0", { ...good, vb: "0" }, /販売した額/],
    ["販売した額が額面を超える", { ...good, vb: "70000" }, /額面まで/],
    ["プレミアム分がないのに後日入金", { ...good, vb: "60000" }, /プレミアム分はありません/],
    ["商品券の代金まで現金に足した", { ...good, amount: "148400" }, /請求の残り/],
    ["商品券を 2 つの欄に分けた", { ...good, oa1: "30000", om2: "voucher", oa2: "30000" }, /1 つの欄/],
  ]) {
    r = await post(1, o);
    ok(re.test(r.err ?? "") && pays(1).length === 0 && lines(1).length === 0 && bal() === b0, `${label}: 断って何も書かない (${r.err})`);
  }

  // 正しい記帳
  r = await post(1, good);
  ok(/現金 ¥98,400 と 商品券の代金 ¥50,000 \(合計 ¥148,400\) を現金出納帳に記帳し、入金を確定しました/.test(r.msg ?? ""), `知らせの金額が帳簿と合う (${r.msg})`);
  const v1 = pays(1).find((p) => p.method === "voucher");
  eq([Boolean(r.err), inv(1).status, inv(1).paidAmount, db().orders.find((o) => o.id === "o_pv1").status], [false, "paid", 158400, "paid"], `記帳すると売掛金 158,400 が消え、請求書・案件が入金済みに ${r.err ?? ""}`);
  eq(lines(1).map((c) => `${c.account}:${c.amount}:${c.date === today}`).sort(), ["商品券:50000:true", "売掛金回収 (現金入金):98400:true"], "現金出納帳に 売掛金回収 98,400 + 商品券 50,000 の 2 行");
  eq([bal() - b0, v1?.voucher, S.uncollectedAmount(v1), exp(1)], [148400, { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true }, 10000, undefined], "手元の現金 +148,400・プレミアム分 10,000 は未収入金・入金予定からは消える");
  const set = A.accountingSettings(db());
  eq(A.buildJournal(db(), { from: today, to: today }).filter((x) => x.ref === "I-PV-1" && x.kind !== "sales").map((x) => `${x.debit.account}/${x.credit.account}:${x.debit.amount}`).sort(), [`${set.cash}/${set.receivable}:98400`, `${set.cash}/${set.voucherOwn}:50000`, `${set.voucherOwn}/${set.receivable}:60000`].sort(), "仕訳: 現金/売掛金 98,400・現金/商品券 50,000・商品券/売掛金 60,000 (額面)");
  eq(R.receiptChecks(db(), inv(1)).filter((c) => c.tone === "warn"), [], "領収書の内訳と入金の記録が一致 (注意が出ない)");
  eq(MO.arMonthly(db(), month).diff, 0, "月次の表: 計算した月末残高 = 一覧の月末残高");
  r = await post(1, good);
  ok(Boolean(r.err) && pays(1).length === 2 && lines(1).length === 2, `もう一度押しても二重に記帳しない (${r.err})`);

  // 商品券の行だけを訂正 → 現金の入金予定に戻り、商品券だけ記帳し直せる
  r = await act(admin, () => PA.cancelPayment(v1.id, form({ reason: "プレミアム分の選び間違い", returnTo: `/cashbook?store=${sid}` })));
  eq([Boolean(r.err), bal() - b0, inv(1).paidAmount, exp(1)?.amount, exp(1)?.others], [false, 98400, 98400, 0, [{ method: "voucher", amount: 60000 }]], "商品券の行だけ取り消す: 現金は 98,400 に戻り、商品券が「現金の入金予定」に戻る (現金 0)");
  r = await post(1, { ...good, amount: "0" });
  eq([Boolean(r.err), bal() - b0, inv(1).status, lines(1).length], [false, 148400, "paid", 2], `商品券だけを記帳し直せる ${r.err ?? ""}`);
  // 現金の行だけを訂正
  const c1 = pays(1).find((p) => p.method === "cash");
  await act(admin, () => PA.cancelPayment(c1.id, form({ reason: "金額の誤り", returnTo: `/cashbook?store=${sid}` })));
  eq([exp(1)?.amount, exp(1)?.others, bal() - b0], [98400, [], 50000], "現金の行だけ取り消す: 現金 98,400 だけが入金予定に戻る (商品券は記帳済みのまま)");
  r = await post(1, { amount: "98400" });
  eq([Boolean(r.err), bal() - b0, inv(1).status], [false, 148400, "paid"], "現金だけを記帳し直せる");

  // プレミアム分の消込
  const v1b = pays(1).find((p) => p.method === "voucher");
  ok(ST.uncollectedAsOf(db(), today, (id) => id === sid).items.some((x) => x.payment.id === v1b.id && x.amount === 10000), "プレミアム分 10,000 が入金待ち (未収入金) の一覧に出る");
  r = await act(admin, () => PA.settlePaymentsBulk(form({ paymentId: v1b.id, settledOn: today, deposit: "10000", returnTo: "/finance?tab=settlement" })));
  eq([Boolean(r.err), S.paymentState(pays(1).find((p) => p.method === "voucher")), bal() - b0, MO.arMonthly(db(), month).diff], [false, "premium_in", 148400, 0], "通帳に入ったら消し込む: 入金完了・現金出納帳は動かない");

  // 商品券だけで支払い (現金の内訳なし)
  await issue(2, 60000, [{ method: "voucher", amount: 60000 }]);
  eq([pays(2).length, exp(2)?.amount, exp(2)?.others], [0, 0, [{ method: "voucher", amount: 60000 }]], "商品券だけの領収書も「現金の入金予定」に出る (現金 0)");
  const b2 = bal();
  await post(2, { ...good, amount: "0" });
  eq([inv(2).status, bal() - b2, lines(2).map((c) => `${c.account}:${c.amount}`)], ["paid", 50000, ["商品券:50000"]], "現金出納帳には商品券の代金 50,000 だけ");

  // 以前に販売した商品券 (代金は受け取っていない)・プレミアム分は自社の負担
  await issue(3, 100000, [{ method: "cash", amount: 40000 }, { method: "voucher", amount: 60000 }]);
  const b3 = bal();
  await post(3, { ...good, amount: "40000", vs: "0", vp: "0" });
  eq([inv(3).status, bal() - b3, pays(3).find((p) => p.method === "voucher")?.voucher], ["paid", 40000, { kind: "own", bookAmount: 50000 }], "以前に販売した商品券: 商品券の代金は現金出納帳に記帳しない");

  // カード + 商品券の予定 (領収書の前)
  eq([exp(4)?.basis, exp(4)?.amount, exp(4)?.voucher], ["plan", 0, true], "支払予定がカード + 商品券の案件も「現金の入金予定」に出る (現金 0・商品券の欄を開く)");
  await issue(4, 80000, [{ method: "card", amount: 20000 }, { method: "voucher", amount: 60000 }]);
  eq([pays(4).map((p) => `${p.method}:${p.amount}`), exp(4)?.others], [["card:20000"], [{ method: "voucher", amount: 60000 }]], "領収書の発行でカードだけ入金を記録し、商品券は現金出納帳で記帳する");

  // 請求書の画面の「入金を登録」で自社の商品券: 販売した額が必須
  r = await act(admin, () => IA.recordPayment("i_pv5", form({ date: today, amount: "60000", method: "voucher", voucherKind: "own", voucherSold: "1" })));
  ok(/販売した額/.test(r.err ?? "") && pays(5).length === 0, `請求書の画面でも販売した額の空欄は断る (${r.err})`);
  r = await act(admin, () => IA.recordPayment("i_pv5", form({ date: today, amount: "60000", method: "voucher", voucherKind: "own", voucherBook: "50000", voucherSold: "1", voucherPremiumWait: "1" })));
  eq([Boolean(r.err), lines(5).map((c) => `${c.account}:${c.amount}`)], [false, ["商品券:50000"]], "販売した額を入れれば登録できる");
  eq(MO.arMonthly(db(), month).diff, 0, "月次の表: 最後まで一致");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
