/**
 * お客様に確かめた売上日・入金の訂正 (お客様のご回答 2026-12-04「■2」「■3」。src/lib/ledger-corrections.ts・/api/cron/data-fix?task=ledger-corrections) のテスト
 *   node scripts/tests/finance/ledger-corrections.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-ledger-corrections-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "ledger-corrections-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-ledger",
  CRON_SECRET: "test-cron-ledger",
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
const L = await imp("lib/ledger-corrections.ts");
const C = await imp("lib/cashbook.ts");
const S = await imp("lib/payment-status.ts");

const at = "2031-01-01T00:00:00.000Z";
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [{ id: "koshi", code: "KS", name: "テスト合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" }];
  db.users = [{ id: "u_admin", name: "u_admin", kana: "", role: "admin", storeId: "hq", active: true, email: "a@example.test", createdAt: at, updatedAt: at }];
  db.customers = [{ id: "c1", code: "C-1", name: "テスト 吉野", kana: "", type: "individual", phone: "", address: "", storeId: "koshi", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at }];
  const order = (id, n, total, salesDate) => ({ id, number: n, customerId: "c1", storeId: "koshi", title: "障子張替え", status: "invoiced", total, workerIds: [], progressNotes: [], createdBy: "u_admin", createdAt: at, updatedAt: at, salesDate, completedAt: salesDate });
  const inv = (id, n, orderId, total, issueDate) => ({ id, number: n, customerId: "c1", storeId: "koshi", orderId, total, tax: 0, paidAmount: 0, status: "issued", issueDate, dueDate: "2031-12-31", items: [], createdBy: "u_admin", createdAt: at, updatedAt: at });
  db.orders = [order("o1", "O-1", 22000, "2031-03-03"), order("o2", "O-2", 31460, "2031-02-25"), order("o3", "O-3", 9900, "2031-02-27")];
  db.invoices = [inv("i1", "I-1", "o1", 22000, "2031-03-02"), inv("i2", "I-2", "o2", 31460, "2031-03-03"), inv("i3", "I-3", "o3", 9900, "2031-02-27")];
  // 現場で受け取った現金 (以前の形。店舗での確認待ち) と、帳簿の起点 (繰越) 3/1
  db.payments = [{ id: "p_old", invoiceId: "i1", date: "2031-03-02", amount: 22000, method: "cash", memo: "領収書 R-1 (現金)", heldBy: "u_admin", recordedBy: "u_admin", createdAt: at }];
  db.invoices[0].paidAmount = 22000;
  db.invoices[0].status = "paid";
  db.cashEntries = [{ id: "cash_open", number: "CASH-1", storeId: "koshi", date: "2031-03-01", direction: "in", amount: 500000, account: "前月からの繰越", description: "繰越", source: "opening", recordedBy: "u_admin", createdAt: at, updatedAt: at }];
  return db;
}
const balance = (db) => db.cashEntries.filter((c) => C.inBook(c, C.bookStartOf(db.cashEntries, "koshi"))).reduce((a, c) => a + C.signed(c), 0);

section("1. 売上日・現金の入金日 (繰越より前)・カードの入金");
{
  const db = makeDb();
  const spec = {
    salesDates: [{ order: "O-2", date: "2031-02-26", reason: "確認" }],
    payments: [
      { invoice: "I-1", date: "2031-02-28", amount: 22000, method: "cash", replace: "p_old", memo: "領収書 R-1 (現金)", reason: "入金日は2/28" },
      { invoice: "I-2", date: "2031-02-25", amount: 31460, method: "card", reason: "カードの利用明細" },
    ],
  };
  const plan = L.planLedgerCorrections(db, spec);
  eq([plan.problems, plan.salesDates.length, plan.payments.length], [[], 1, 2], "確認: 売上日 1 件・入金 2 件、問題なし");
  const bal0 = balance(db);
  const r = L.applyLedgerCorrections(db, "u_admin", spec, "2031-03-05");
  eq(r.done.length, 3, "3 件を反映");
  eq([db.orders[1].salesDate, db.orders[1].completedAt], ["2031-02-26", "2031-02-26"], "売上日 (施工完了日も同じ日だったので一緒に) を直す");
  const p1 = db.payments.filter((p) => p.invoiceId === "i1");
  eq(p1.map((p) => [p.date, p.method, p.amount, p.heldBy ?? null, p.memo]), [["2031-02-28", "cash", 22000, null, "領収書 R-1 (現金)"]], "現場で預かり中の入金を取り消し、2/28 の現金の入金として登録し直す (領収書の印は残す)");
  const line = db.cashEntries.find((c) => c.source === "payment" && c.sourceId === p1[0].id);
  eq([line?.date, C.inBook(line, "2031-03-01"), balance(db) === bal0], ["2031-02-28", false, true], "現金出納帳の行は繰越より前 = 帳簿の外。残高は変わらない");
  const p2 = db.payments.find((p) => p.invoiceId === "i2");
  eq([p2.method, p2.date, S.paymentState(p2), db.invoices[1].status, db.orders[1].status], ["card", "2031-02-25", "settle_wait", "paid", "paid"], "カード: 決済日の入金・入金待ち (未収入金)、請求書と受注は入金済み");
  eq(db.auditLogs.map((a) => `${a.action}:${a.entity}`), ["update:order", "delete:payment", "create:payment", "create:payment"], "変更履歴: 売上日・入金の取消し・入金 2 件");
  const again = L.planLedgerCorrections(db, spec);
  eq([again.salesDates.length, again.payments.length, again.skipped.length, again.problems], [0, 0, 3, []], "もう一度: 何もしない (反映済み)");
}

section("2. 断るもの");
{
  const db = makeDb();
  const bad = (spec) => L.planLedgerCorrections(db, spec).problems.join(" / ");
  ok(/現金出納帳の画面/.test(bad({ payments: [{ invoice: "I-3", date: "2031-03-02", amount: 9900, method: "cash", reason: "x" }] })), "繰越のあとの現金は断る (現金出納帳の画面で記帳)");
  ok(/残高/.test(bad({ payments: [{ invoice: "I-3", date: "2031-02-27", amount: 10000, method: "cash", reason: "x" }] })), "請求の残りより多い入金は断る");
  ok(/見つかりません/.test(bad({ payments: [{ invoice: "I-9", date: "2031-02-27", amount: 100, method: "card", reason: "x" }] })), "ない請求書は断る");
  ok(/この請求書にありません/.test(bad({ payments: [{ invoice: "I-3", date: "2031-02-27", amount: 9900, method: "cash", replace: "p_old", reason: "x" }] })), "ほかの請求書の入金は取り消さない");
  ok(/voucher/.test(bad({ payments: [{ invoice: "I-3", date: "2031-02-27", amount: 9900, method: "voucher", reason: "x" }] })), "商品券は内容 (voucher) がないと断る");
  ok(/現金出納帳の画面/.test(bad({ payments: [{ invoice: "I-3", date: "2031-02-27", amount: 9900, method: "voucher", voucher: { kind: "own", bookAmount: 8000, soldCash: true }, reason: "x" }] })), "その場で現金で販売した商品券は断る (現金出納帳で)");
  ok(/ここでは登録しません/.test(bad({ payments: [{ invoice: "I-3", date: "2031-02-27", amount: 9900, method: "other", reason: "x" }] })), "その他の支払方法はここでは登録しない");
  db.cashEntries.push({ id: "cash_x", number: "CASH-2", storeId: "koshi", date: "2031-03-02", direction: "in", amount: 22000, account: "売掛金回収 (現金入金)", description: "I-1 の入金", source: "payment", sourceId: "p_old", recordedBy: "u_admin", createdAt: at, updatedAt: at });
  ok(/現金出納帳に記帳済み/.test(bad({ payments: [{ invoice: "I-1", date: "2031-02-28", amount: 22000, method: "cash", replace: "p_old", reason: "x" }] })), "現金出納帳に記帳済みの入金は取り消さない (画面の訂正で)");
  const before = JSON.stringify(db);
  L.applyLedgerCorrections(db, "u_admin", { payments: [{ invoice: "I-3", date: "2031-03-02", amount: 9900, method: "cash", reason: "x" }] }, "2031-03-05");
  ok(JSON.stringify(db) === before, "問題があるときは何も書かない");
}

section("3. 振込の入金日の訂正と銀行の明細の行 (前受金になる入金。お客様のご依頼 2026-12-06)");
{
  const db = makeDb();
  db.payments.push({ id: "p_tr", invoiceId: "i2", date: "2031-03-03", amount: 31460, method: "transfer", memo: "領収書 R-9 (振込)", recordedBy: "u_admin", createdAt: at });
  db.invoices[1].paidAmount = 31460;
  db.invoices[1].status = "paid";
  db.settings.push({ id: "bank_lines:bka_t:2031-02", value: { lines: [{ id: "bl_t", accountId: "bka_t", date: "2031-02-20", dir: "in", amount: 31460, description: "振込", payer: "ﾃｽﾄ", seq: 1, fp: "f", importId: "bi" }] }, updatedBy: "u_admin", updatedAt: at });
  const spec = { payments: [{ invoice: "I-2", date: "2031-02-20", amount: 31460, method: "transfer", reason: "振込の日 (通帳)", memo: "領収書 R-9 (振込)", replace: "p_tr", bankLine: "bl_t" }] };
  eq(L.planLedgerCorrections(db, { payments: [{ ...spec.payments[0], bankLine: "bl_x" }] }).problems.length, 1, "ない明細の行は断る");
  eq(L.planLedgerCorrections(db, { payments: [{ ...spec.payments[0], date: "2031-02-21" }] }).problems.length, 1, "明細の行と日付が違えば断る");
  const r = L.applyLedgerCorrections(db, "u_admin", spec, "2031-03-05");
  eq(r.problems, [], "問題なし");
  const p = db.payments.find((x) => x.invoiceId === "i2");
  eq([p.date, p.memo, db.payments.filter((x) => x.invoiceId === "i2").length], ["2031-02-20", "領収書 R-9 (振込)", 1], "入金日を直し、領収書のメモを残す");
  const line = db.settings.find((x) => x.id === "bank_lines:bka_t:2031-02").value.lines[0];
  eq([line.match?.kind, line.match?.refs[0]?.id, line.match?.created], ["payment", p.id, false], "銀行の明細の行を新しい入金に結び付ける");
  eq(L.planLedgerCorrections(db, spec).skipped.length, 1, "もう一度実行しても同じ");
}

section("4. 自社の商品券 + 商品券の代金を含む振込 (清田様の例。お客様のご回答 2026-12-07: 6 万円分を 5 万円で購入・差額 1 万円はプレミアム分)");
{
  const db = makeDb();
  db.invoices[1].total = 70000;
  db.orders[1].total = 70000;
  // 請求 70,000 = 商品券 60,000 (額面) + 振込の入金 10,000。振込 60,000 = 請求の入金 10,000 + 商品券の代金 50,000
  db.settings.push({ id: "bank_lines:bka_t:2031-02", value: { lines: [{ id: "bl_v", accountId: "bka_t", date: "2031-02-25", dir: "in", amount: 60000, description: "振込", payer: "ﾃｽﾄ", seq: 1, fp: "f", importId: "bi" }] }, updatedBy: "u_admin", updatedAt: at });
  const voucher = { invoice: "I-2", date: "2031-02-25", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, premiumWait: true }, reason: "商品券 6 万円分 (5 万円で販売)", memo: "畳プレミアム商品券" };
  const transfer = { invoice: "I-2", date: "2031-02-25", amount: 10000, method: "transfer", bankLine: "bl_v", bankRest: 55000, bankNote: "商品券の代金", reason: "振込" };
  ok(/合いません/.test(L.planLedgerCorrections(db, { payments: [voucher, transfer] }).problems.join(" / ")), "明細の行の金額 ≠ 入金額 + 請求書のない額 は断る");
  ok(/bankNote/.test(L.planLedgerCorrections(db, { payments: [{ ...transfer, amount: 15000, bankRest: 50000, bankNote: "" }] }).problems.join(" / ")), "請求書のない額には理由が要る");
  ok(/残高/.test(L.planLedgerCorrections(db, { payments: [voucher, { ...transfer, amount: 15000, bankRest: 50000 }, { invoice: "I-2", date: "2031-02-26", amount: 1000, method: "card", reason: "x" }] }).problems.join(" / ")), "同じ請求書の入金は合わせて残りまで");
  ok(/販売した額/.test(L.planLedgerCorrections(db, { payments: [{ ...voucher, voucher: { kind: "own", premiumWait: true } }] }).problems.join(" / ")), "プレミアム分は後日入金なのに販売した額がなければ断る");
  const spec = { payments: [voucher, { ...transfer, amount: 10000, bankRest: 50000 }] };
  db.invoices[1].total = 70000;
  const r = L.applyLedgerCorrections(db, "u_admin", spec, "2031-03-05");
  eq(r.problems, [], "問題なし");
  const ps = db.payments.filter((x) => x.invoiceId === "i2");
  eq(ps.map((p) => [p.method, p.amount, p.voucher ?? null]), [["voucher", 60000, { kind: "own", bookAmount: 50000, premiumWait: true }], ["transfer", 10000, null]], "商品券 (額面・販売した額・プレミアム分は後日入金) と振込の入金");
  eq([db.invoices[1].paidAmount, db.invoices[1].status], [70000, "paid"], "請求書は入金済み");
  eq(db.cashEntries.length, 1, "現金出納帳には記帳しない (販売の代金は振込)");
  const line = db.settings.find((x) => x.id === "bank_lines:bka_t:2031-02").value.lines[0];
  eq([line.match?.refs.map((x) => x.amount), /請求書のない 50000 円: 商品券の代金/.test(line.match?.note ?? "")], [[10000], true], "銀行の明細の行に振込の入金を結び付け、残りの理由を残す");
  eq(S.uncollectedAmount(ps[0]), 10000, "プレミアム分 1 万円は入金待ち (未収入金)");
  eq(L.planLedgerCorrections(db, spec).skipped.length, 2, "もう一度実行しても同じ");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
