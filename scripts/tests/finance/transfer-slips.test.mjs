/**
 * 振替伝票の自動作成 (お客様のご質問・ご要望 2026-12-03: 商品券の使用・前受金の充当の振替伝票と、税理士への月次提出資料) のテスト
 *   node scripts/tests/finance/transfer-slips.test.mjs   (npm run test:finance)
 * 仕訳 (accounting.ts) と振替伝票 (transfer-slips.ts)・残高の照合・出力の控え・商品券の入金の登録の直し (voucher-fix.ts の planVoucherRepair)
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-slips-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "slips-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-slips",
  CRON_SECRET: "test-cron-slips",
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
const A = await imp("lib/accounting.ts");
const T = await imp("lib/transfer-slips.ts");
const ST = await imp("lib/settlements.ts");
const AR = await imp("lib/ar-ap.ts");
const VF = await imp("lib/voucher-fix.ts");
const X = await imp("lib/xlsx.ts");
const XW = await imp("lib/xlsx-write.ts");

const at = "2031-01-01T00:00:00.000Z";
/** 受注 1 件 + 請求書 1 枚を足す (salesDate がなければまだ売上になっていない) */
function add(db, n, { total, salesDate, issueDate = "2031-03-01", storeId = "tamana", customerId = "c1", source }) {
  db.orders.push({ id: `o${n}`, number: `O-${n}`, customerId, storeId, title: "表替え", status: salesDate ? "invoiced" : "scheduled", total, workerIds: [], progressNotes: [], createdBy: "u_staff", createdAt: at, updatedAt: at, ...(salesDate ? { salesDate, completedAt: salesDate } : {}), ...(source ? { source } : {}) });
  db.invoices.push({ id: `i${n}`, number: `I-${n}`, customerId, storeId, orderId: `o${n}`, total, tax: Math.round(total / 11), paidAmount: 0, status: "issued", issueDate, dueDate: "2031-12-31", items: [], createdBy: "u_staff", createdAt: at, updatedAt: at });
  return db.invoices.at(-1);
}
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [
    { id: "tamana", code: "TM", name: "テスト玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
    { id: "koshi", code: "KS", name: "テスト合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
  ];
  const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
  db.users = [u("u_admin", "admin", "hq"), u("u_mgr", "store_manager", "tamana"), u("u_staff", "store_staff", "tamana")];
  db.customers = [{ id: "c1", code: "C-1", name: "テスト 山田", kana: "", type: "individual", phone: "", address: "", storeId: "tamana", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at }];
  return db;
}
const MAR = T.slipMonth("2031-03");
const FEB = T.slipMonth("2031-02");
const line = (x) => `${x.date} ${x.debit}/${x.credit} ${x.amount}`;
const jl = (db, q) => A.buildJournal(db, q).filter((r) => r.kind !== "sales").map((r) => `${r.date} ${r.debit.account}/${r.credit.account} ${r.debit.amount}`);
const move = (db, q, account) => T.accountMoves(db, q).find((m) => m.account === account);
/** 仕訳の売掛金の残高 = 売掛一覧の残高 (基準日) */
const arCheck = (db, asOf, msg) => {
  const s = A.accountingSettings(db);
  let bal = 0;
  for (const r of A.buildJournal(db, { from: "2000-01-01", to: asOf })) {
    if (r.debit.account === s.receivable) bal += r.debit.amount;
    if (r.credit.account === s.receivable) bal -= r.credit.amount;
  }
  eq(bal, AR.receivablesAsOf(db, asOf, () => true).totals.balance, msg);
};

section("1. 商品券の使用 (現金 + その場で販売した畳プレミアム商品券)");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 158400, salesDate: "2031-03-10", issueDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 98400, method: "cash" });
  const e = P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } });
  ok(!e && inv.status === "paid", "現金 98,400 + 商品券 60,000 (5 万円で販売) を登録");
  const slips = T.transferSlips(db, MAR);
  eq(slips.map(line), ["2031-03-10 商品券/売掛金 60000"], "振替伝票は 商品券 60,000 / 売掛金 60,000 の 1 枚 (額面。マニュアルの形)");
  eq([slips[0].kind, slips[0].ref, slips[0].dept, /山田/.test(slips[0].memo), /プレミアム分 10,000円 入金待ち/.test(slips[0].memo)], ["voucher", "I-1", "テスト玉名店", true, true], "摘要にお客様・請求書・プレミアム分");
  eq(jl(db, MAR).sort(), ["2031-03-10 商品券/売掛金 60000", "2031-03-10 現金/商品券 50000", "2031-03-10 現金/売掛金 98400"].sort(), "仕訳: 販売の代金は 現金 / 商品券 (現金出納帳に出るので振替伝票にしない)");
  eq([move(db, MAR, "商品券").closing, move(db, MAR, "商品券").list, move(db, MAR, "商品券").diff], [10000, 10000, 0], "商品券の残高 10,000 = まだ銀行に入っていないプレミアム分");
  arCheck(db, MAR.to, "仕訳の売掛金の残高 = 売掛一覧");
  const CASH = A.cashJournalAccountOf(db);
  eq(db.cashEntries.map((c) => `${c.account}→${CASH(c)}`), ["売掛金回収 (現金入金)→売掛金", "商品券→商品券"], "現金出納帳の会計の科目: 売掛金・商品券");
  // プレミアム分が銀行に入った
  const r = P.settlePayments(db, "u_mgr", db.payments.filter((p) => p.method === "voucher").map((p) => p.id), "2031-04-15", 10000);
  ok(!r.error, "プレミアム分の消込");
  const APR = T.slipMonth("2031-04");
  eq([T.transferSlips(db, APR).length, jl(db, APR)], [0, ["2031-04-15 普通預金/商品券 10000"]], "プレミアム分の入金は通帳 (普通預金 / 商品券) = 振替伝票なし");
  eq([move(db, APR, "商品券").opening, move(db, APR, "商品券").closing, move(db, APR, "商品券").diff], [10000, 0, 0], "商品券の残高は 0 に");
  // 取り消すと振替伝票も消える
  P.voidPayment(db, "u_mgr", db.payments.find((p) => p.method === "cash").id, "x", "2031-03-20");
  eq(T.transferSlips(db, MAR).length, 1, "現金の取消しでは変わらない");
}

section("2. 自治体などの商品券・プレミアム分が入金されない商品券・以前に販売した商品券");
{
  const db = makeDb();
  const a = add(db, 1, { total: 10000, salesDate: "2031-03-05" });
  P.applyPayment(db, "u_staff", a, { date: "2031-03-05", amount: 10000, method: "voucher", voucher: { kind: "external", issuer: "テスト市" } });
  eq(T.transferSlips(db, MAR).map(line), ["2031-03-05 商品券/売掛金 10000"], "自治体の商品券: 商品券 / 売掛金");
  ok(/テスト市/.test(T.transferSlips(db, MAR)[0].memo), "摘要に発行元");
  P.settlePayments(db, "u_mgr", [db.payments[0].id], "2031-03-30", 10000);
  eq(jl(db, { from: "2031-03-30", to: "2031-03-31" }), ["2031-03-30 普通預金/商品券 10000"], "換金: 普通預金 / 商品券 (マニュアルの 勘定科目 商品券)");
  eq(move(db, MAR, "商品券").diff, 0, "残高が一致");

  const b = add(db, 2, { total: 60000, salesDate: "2031-03-06" });
  P.applyPayment(db, "u_staff", b, { date: "2031-03-06", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true } });
  eq(T.transferSlips(db, MAR).filter((x) => x.ref === "I-2").map(line), ["2031-03-06 商品券/売掛金 50000", "2031-03-06 売上値引高/売掛金 10000"], "プレミアム分が入金されない: 商品券 (販売した額) と 売上値引高 の 2 枚");
  eq(move(db, MAR, "商品券").diff, 0, "残高が一致");

  const c = add(db, 3, { total: 60000, salesDate: "2031-03-07" });
  P.applyPayment(db, "u_staff", c, { date: "2031-03-07", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, premiumWait: true } });
  eq([T.transferSlips(db, MAR).filter((x) => x.ref === "I-3").map(line), move(db, MAR, "商品券").diff], [["2031-03-07 商品券/売掛金 60000"], 50000], "以前に販売した商品券: 同じ振替伝票 (販売の記録がこのシステムにない分だけ残高に差が出て分かる)");
  arCheck(db, MAR.to, "仕訳の売掛金の残高 = 売掛一覧");
}

section("3. 前受金 (月をまたぐ入金) の売掛金への充当");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 300000, issueDate: "2031-02-20" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-02-25", amount: 100000, method: "cash" });
  eq([T.transferSlips(db, FEB).length, jl(db, FEB)], [0, ["2031-02-25 現金/前受金 100000"]], "受け取ったときは 現金 / 前受金 (現金出納帳に出るので振替伝票なし)");
  eq([T.openAdvances(db, FEB.to).map((x) => `${x.number}:${x.amount}`), move(db, FEB, "前受金").closing, move(db, FEB, "前受金").diff], [["I-1:100000"], 100000, 0], "2 月末の前受金 100,000 (一覧と一致)");
  eq(A.cashJournalAccountOf(db)(db.cashEntries[0]), "前受金", "現金出納帳の会計の科目も前受金");
  arCheck(db, FEB.to, "2 月末: 仕訳の売掛金 = 売掛一覧");
  // 売上確定 (3/10)
  Object.assign(db.orders[0], { status: "invoiced", salesDate: "2031-03-10", completedAt: "2031-03-10" });
  const slips = T.transferSlips(db, MAR);
  eq(slips.map(line), ["2031-03-10 前受金/売掛金 100000"], "売上確定すると、売上日に 前受金 100,000 / 売掛金 100,000 の振替伝票が自動でできる");
  ok(slips[0].kind === "advance" && /前受金/.test(slips[0].memo) && /山田/.test(slips[0].memo) && /2031-02-25 現金/.test(slips[0].memo), `摘要にお客様・受け取った日・方法 (${slips[0].memo})`);
  eq([T.openAdvances(db, MAR.to).length, move(db, MAR, "前受金").opening, move(db, MAR, "前受金").closing, move(db, MAR, "前受金").diff], [0, 100000, 0, 0], "3 月末の前受金は 0");
  eq(jl(db, FEB), ["2031-02-25 現金/前受金 100000"], "2 月の仕訳は変わらない (提出済みの月)");
  arCheck(db, MAR.to, "3 月末: 仕訳の売掛金 = 売掛一覧");
  // 売上日を直すと振替伝票の日付も変わる
  db.orders[0].salesDate = "2031-03-20";
  eq(T.transferSlips(db, MAR).map(line), ["2031-03-20 前受金/売掛金 100000"], "売上日を直すと振替伝票も変わる");
  db.orders[0].salesDate = "2031-02-28";
  eq([T.transferSlips(db, MAR).length, T.transferSlips(db, FEB).length, jl(db, FEB)], [0, 0, ["2031-02-25 現金/売掛金 100000"]], "売上日を同じ月にすると振替伝票は要らない");
}

section("4. 同じ月のうちに売上になった入金は振替伝票なし (マニュアルの決まり)・設定");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 86600, salesDate: "2031-03-12", issueDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 86600, method: "cash" });
  eq([T.transferSlips(db, MAR).length, jl(db, MAR)], [0, ["2031-03-10 現金/売掛金 86600"]], "3/10 入金・3/12 売上: 現金 / 売掛金 だけ");
  eq(A.cashJournalAccountOf(db)(db.cashEntries[0]), "売掛金", "現金出納帳の会計の科目は売掛金");
  arCheck(db, MAR.to, "月末: 仕訳の売掛金 = 売掛一覧");
  db.settings = [{ id: "accounting", value: { advanceAcrossMonths: false }, updatedAt: at }];
  eq([T.transferSlips(db, MAR).map(line), jl(db, MAR).sort()], [["2031-03-12 前受金/売掛金 86600"], ["2031-03-10 現金/前受金 86600", "2031-03-12 前受金/売掛金 86600"].sort()], "設定で外すと、同じ月でも前受金にする");
  arCheck(db, MAR.to, "設定を外しても 仕訳の売掛金 = 売掛一覧");
}

section("5. 商品券で前受・カードの前受・カードの振替");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 200000, issueDate: "2031-02-20" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-02-25", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } });
  P.applyPayment(db, "u_staff", inv, { date: "2031-02-26", amount: 40000, method: "card" });
  eq(T.transferSlips(db, FEB).map(line), ["2031-02-25 商品券/前受金 60000", "2031-02-26 未収入金/前受金 40000"], "月をまたぐ前受: 商品券 / 前受金・未収入金 / 前受金");
  Object.assign(db.orders[0], { status: "invoiced", salesDate: "2031-03-10", completedAt: "2031-03-10" });
  eq(T.transferSlips(db, MAR).map(line), ["2031-03-10 前受金/売掛金 60000", "2031-03-10 前受金/売掛金 40000"], "売上日に 前受金 / 売掛金");
  eq([move(db, MAR, "前受金").closing, move(db, MAR, "前受金").diff, move(db, MAR, "商品券").diff, move(db, MAR, "未収入金").diff], [0, 0, 0, 0], "前受金・商品券・未収入金の残高が一致");
  P.settlePayments(db, "u_mgr", [db.payments.find((p) => p.method === "card").id], "2031-03-25", 38800);
  eq(jl(db, { from: "2031-03-25", to: "2031-03-25" }).sort(), ["2031-03-25 支払手数料/未収入金 1200", "2031-03-25 普通預金/未収入金 38800"].sort(), "カードの振込は通帳 (振替伝票にしない)");
  const keyset = new Set([...T.transferSlips(db, FEB), ...T.transferSlips(db, MAR)].map((x) => x.key));
  eq(keyset.size, 4, "伝票のキーは重ならない");
  db.settings.push({ id: "accounting", value: { slipCards: false }, updatedAt: at });
  eq([T.transferSlips(db, FEB).map((x) => x.kind), jl(db, FEB).includes("2031-02-26 未収入金/前受金 40000")], [["voucher"], true], "設定でカードを振替伝票から外せる (仕訳には残る)");
  arCheck(db, MAR.to, "仕訳の売掛金 = 売掛一覧");
}

section("6. 科目名の設定 (プレミアム分を未収入金にする税理士事務所)");
{
  const db = makeDb();
  db.settings = [{ id: "accounting", value: { voucherReceivable: "未収入金", voucherOwn: "商品券勘定" }, updatedAt: at }];
  const inv = add(db, 1, { total: 60000, salesDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-10", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } });
  eq(T.transferSlips(db, MAR).map(line), ["2031-03-10 商品券勘定/売掛金 50000", "2031-03-10 未収入金/売掛金 10000"], "科目が違えば 2 行に分ける");
  eq([move(db, MAR, "商品券勘定").diff, move(db, MAR, "未収入金").closing, move(db, MAR, "未収入金").diff], [0, 10000, 0], "残高が一致");
  const d = A.accountingSettings({ settings: [] });
  eq([d.voucherOwn, d.voucherReceivable, d.advance, d.advanceAcrossMonths, d.slipCards, d.storeAsDepartment], ["商品券", "商品券", "前受金", true, true, true], "既定の科目・設定");
  eq(A.accountingSettings({ settings: [{ id: "accounting", value: { storeAsDepartment: false } }] }).advanceAcrossMonths, true, "以前の設定 (新しい項目なし) は既定のまま");
}

section("7. 確かめること (振替伝票の漏れ)");
{
  const db = makeDb();
  const a = add(db, 1, { total: 120000, salesDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", a, { date: "2031-03-10", amount: 120000, method: "voucher", voucher: { kind: "own" } });
  const b = add(db, 2, { total: 5000, salesDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", b, { date: "2031-03-10", amount: 5000, method: "other" });
  add(db, 3, { total: 100000, salesDate: "2031-03-10" });
  db.receipts = [{ id: "r3", number: "R-3", invoiceId: "i3", storeId: "tamana", customerId: "c1", issueDate: "2031-03-11", addressee: "テスト", amount: 100000, parts: [{ method: "cash", amount: 40000 }, { method: "voucher", amount: 60000 }], status: "issued", createdBy: "u_staff", createdAt: at, updatedAt: at }];
  db.cashEntries.push({ id: "c9", number: "CASH-9", storeId: "tamana", date: "2031-03-12", direction: "in", amount: 50000, account: "その他の入金", description: "商品券 6 万", source: "manual", recordedBy: "u_staff", createdAt: at, updatedAt: at });
  const c = T.slipChecks(db, MAR);
  eq([c.length, /I-1.*販売した額/.test(c.map((x) => x.text).join("|")), c.some((x) => /I-2/.test(x.text) && /その他/.test(x.text)), c.some((x) => /I-3/.test(x.text) && /¥60,000/.test(x.text)), c.some((x) => /CASH-9/.test(x.text))], [4, true, true, true, true], "販売した額のない商品券・その他の入金・未記帳の領収書の商品券・手で記帳した商品券");
  eq(T.slipChecks(db, { ...MAR, storeId: "koshi" }).length, 0, "店舗で絞る");
  eq(T.slipChecks(db, FEB).length, 0, "ほかの月には出さない");
}

section("8. 出力した内容の控え・出力のあとの変更・Excel");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 300000, issueDate: "2031-02-20", salesDate: "2031-03-10" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-02-25", amount: 100000, method: "transfer" });
  const inv2 = add(db, 2, { total: 60000, salesDate: "2031-03-11", storeId: "koshi" });
  P.applyPayment(db, "u_staff", inv2, { date: "2031-03-11", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } });
  eq(T.transferSlips(db, { ...MAR, storeId: "koshi" }).map(line), ["2031-03-11 商品券/売掛金 60000"], "店舗で絞る");
  eq(T.transferSlips(db, MAR).map((x) => x.no), [1, 2], "通し番号");
  T.recordSlipExport(db, "2031-03", "u_admin", at);
  const prev = () => T.slipExports(db.settings)["2031-03"];
  eq([prev().rows.length, T.slipChanges(prev(), T.transferSlips(db, MAR)).length], [2, 0], "出力したときの控え・変更なし");
  db.orders[0].salesDate = "2031-03-15";
  P.voidPayment(db, "u_mgr", db.payments.find((p) => p.method === "voucher").id, "x", "2031-03-20");
  const inv3 = add(db, 3, { total: 10000, salesDate: "2031-03-20" });
  P.applyPayment(db, "u_staff", inv3, { date: "2031-03-20", amount: 10000, method: "voucher", voucher: { kind: "external" } });
  eq(T.slipChanges(prev(), T.transferSlips(db, MAR)).map((c) => c.type).sort(), ["added", "changed", "removed"], "出力のあとの 追加・変更・なくなった伝票");
  T.recordSlipExport(db, "2031-03", "u_admin", at);
  T.recordSlipExport(db, "2031-02", "u_admin", at);
  eq([T.slipChanges(prev(), T.transferSlips(db, MAR)).length, Object.keys(T.slipExports(db.settings)).length, db.settings.filter((s) => s.id === T.SLIP_EXPORTS_ID).length], [0, 2, 1], "出力し直すと控えも新しくなる・月ごと・設定は 1 行");
  const book = X.readXlsx(XW.writeXlsx([T.transferSlipSheet(db, MAR), T.slipBalanceSheet(db, MAR)]));
  const rows = [...book[0].rows.values()].map((r) => [...r.values()]);
  eq(book.map((b) => b.name), ["振替伝票 (明細)", "前受金・商品券の残高"], "Excel のシート");
  ok(rows.some((r) => r.includes("前受金") && r.includes("売掛金") && r.includes("100000")) && rows.some((r) => r.includes("商品券") && r.includes("10000")) && rows.some((r) => r.includes("合計") && r.includes("110000")), "Excel に伝票と合計 (金額は数のまま)");
  ok(/2031年3月分/.test(rows[0].join("")) && /全店舗/.test(rows[0].join("")), "見出しに月と店舗");
  // 仕訳の CSV にも振替伝票の印
  const g = A.genericRows(A.buildJournal(db, MAR));
  eq([g[0].at(-1), g.slice(1).map((r) => r.at(-1)).filter(Boolean).sort()], ["振替伝票", ["前受金の充当", "商品券の使用"].sort()], "仕訳の CSV の最後の列に振替伝票の区分");
  eq(A.yayoiRows(A.buildJournal(db, MAR)).every((r) => r.length === 25 || r.length === 26), true, "弥生会計の形式の項目の数は変わらない");
}

section("9. 売上計上日の決め方 (月次の表とそろえる)");
{
  const db = makeDb();
  const inv = add(db, 1, { total: 30000, salesDate: "2031-03-05", issueDate: "2031-03-08", source: "import" });
  P.applyPayment(db, "u_staff", inv, { date: "2031-03-20", amount: 30000, method: "transfer" });
  eq(jl(db, MAR), ["2031-03-20 普通預金/売掛金 30000"], "移行した受注の請求書 (発行日で売上を計上) の入金は売掛金の回収 (ずっと前受金にしない)");
  eq(T.openAdvances(db, MAR.to).length, 0, "前受金の一覧に出さない");
  arCheck(db, MAR.to, "仕訳の売掛金 = 売掛一覧");
}

section("10. 商品券の入金の登録の形をそろえる (繰越より前の入金)");
{
  const db = makeDb();
  db.cashEntries.push({ id: "op", number: "CASH-OP", storeId: "tamana", date: "2031-04-01", direction: "in", amount: 400000, account: "前期繰越", description: "帳簿の開始時の手元現金", source: "opening", recordedBy: "u_mgr", createdAt: at, updatedAt: at });
  const CB = await imp("lib/cashbook.ts");
  const bal = () => CB.cashBalance(db.cashEntries, "tamana", "2031-12-31");
  const rec = (n, total, cash, face) => (db.receipts ??= []).push({ id: `r${n}`, number: `R-${n}`, invoiceId: `i${n}`, storeId: "tamana", customerId: "c1", issueDate: "2031-03-28", addressee: "テスト", amount: total, parts: [{ method: "cash", amount: cash }, { method: "voucher", amount: face }], status: "issued", createdBy: "u_staff", createdAt: at, updatedAt: at });
  // ① 全額を現金 ② 換金待ちの商品券 ③ 販売した額のない自社の商品券 ④ 繰越のあとの入金
  const i1 = add(db, 1, { total: 231000, salesDate: "2031-03-28" });
  P.applyPayment(db, "u_staff", i1, { date: "2031-03-28", amount: 231000, method: "cash" });
  rec(1, 231000, 171000, 60000);
  const i2 = add(db, 2, { total: 250000, salesDate: "2031-03-28" });
  P.applyPayment(db, "u_staff", i2, { date: "2031-03-30", amount: 130000, method: "cash" });
  P.applyPayment(db, "u_staff", i2, { date: "2031-03-30", amount: 120000, method: "voucher", voucher: { kind: "external" } });
  rec(2, 250000, 130000, 120000);
  const i3 = add(db, 3, { total: 204600, salesDate: "2031-03-30" });
  P.applyPayment(db, "u_staff", i3, { date: "2031-03-30", amount: 84600, method: "cash" });
  P.applyPayment(db, "u_staff", i3, { date: "2031-03-30", amount: 120000, method: "voucher", voucher: { kind: "own" } });
  rec(3, 204600, 84600, 120000);
  const i4 = add(db, 4, { total: 100000, salesDate: "2031-04-02" });
  P.applyPayment(db, "u_staff", i4, { date: "2031-04-02", amount: 100000, method: "cash" });
  rec(4, 100000, 40000, 60000);
  const b0 = bal();
  const IN = [
    { invoice: "I-1", cash: 171000, face: 60000, sale: 50000, premiumWait: true },
    { invoice: "I-2", cash: 130000, face: 120000, sale: 100000, premiumWait: true },
    { invoice: "I-3", cash: 84600, face: 120000, sale: 100000, premiumWait: true },
  ];
  const snap = JSON.stringify(db);
  eq(IN.map((x) => VF.planVoucherRepair(db, x).ok), [true, true, true], "3 通りとも直せる (確認)");
  eq(JSON.stringify(db), snap, "確認だけでは何も変えない");
  ok(!VF.planVoucherRepair(db, { ...IN[0], cash: 170500 }).ok && !VF.planVoucherRepair(db, { ...IN[0], sale: 70000 }).ok && !VF.planVoucherRepair(db, { ...IN[0], invoice: "I-99" }).ok, "金額が合わない・販売した額が額面より大きい・ない請求書は断る");
  ok(!VF.planVoucherRepair(db, { invoice: "I-4", cash: 40000, face: 60000, sale: 50000, premiumWait: true }).ok, "繰越のあとの入金 (いまの残高が変わる) は断る");
  const cashIds = db.payments.filter((p) => p.method === "cash" && p.invoiceId !== "i1").map((p) => p.id);
  for (const x of IN) ok(VF.applyVoucherRepair(db, "system", x, "2031-04-05").ok, `${x.invoice} を直した`);
  eq(bal() - b0, 0, "現金出納帳の残高は変わらない");
  ok(db.cashEntries.filter((c) => c.source !== "opening" && c.sourceId && !db.payments.some((p) => p.invoiceId === "i4" && p.id === c.sourceId)).every((c) => c.date < "2031-04-01"), "足した行・取消しの行はすべて繰越より前の日付");
  eq([i1, i2, i3].map((i) => [i.paidAmount, i.status, db.orders.find((o) => o.id === i.orderId).status]), [[231000, "paid", "paid"], [250000, "paid", "paid"], [204600, "paid", "paid"]], "請求書・案件は入金済みのまま");
  eq(db.payments.filter((p) => p.method === "voucher").map((p) => [p.invoiceId, p.date, p.amount, p.voucher]), [["i1", "2031-03-28", 60000, { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true }], ["i2", "2031-03-30", 120000, { kind: "own", bookAmount: 100000, soldCash: true, premiumWait: true }], ["i3", "2031-03-30", 120000, { kind: "own", bookAmount: 100000, soldCash: true, premiumWait: true }]], "商品券: 自社・販売した額・その場で販売・プレミアム分は入金待ち (入金日はそのまま)");
  eq(cashIds.every((id) => db.payments.some((p) => p.id === id)), true, "合っていた現金の入金はそのまま");
  eq(T.transferSlips(db, MAR).map(line), ["2031-03-28 商品券/売掛金 60000", "2031-03-30 商品券/売掛金 120000", "2031-03-30 商品券/売掛金 120000"], "振替伝票 3 枚");
  eq([ST.uncollectedAsOf(db, MAR.to).byKind.premium.amount, ST.uncollectedAsOf(db, MAR.to).byKind.voucher.amount, move(db, MAR, "商品券").diff], [50000, 0, 0], "プレミアム分の入金待ち 50,000・換金待ちは 0");
  ok(IN.every((x) => !VF.planVoucherRepair(db, x).ok), "2 回目は断る");
  ok(db.auditLogs.filter((a) => a.action === "delete" && a.entity === "payment").length === 3, "取り消した入金は変更履歴に残る");
  arCheck(db, MAR.to, "仕訳の売掛金 = 売掛一覧");
}

section("11. 画面の出力 (API)・設定の保存");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const route = await imp("app/api/accounting/route.ts");
  const month = "2031-03";
  await store.mutate((d) => {
    const sid = d.stores.find((s) => s.kind !== "hq").id;
    const u = d.users.find((x) => x.role === "admin");
    d.customers.push({ id: "c_ts", code: "C-TS", name: "テスト 振替", kana: "", type: "individual", phone: "", address: "", storeId: sid, tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at });
    add(d, "_ts", { total: 60000, salesDate: "2031-03-10", storeId: sid, customerId: "c_ts" });
    P.applyPayment(d, u.id, d.invoices.find((i) => i.id === "i_ts"), { date: "2031-03-10", amount: 60000, method: "voucher", voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } });
  });
  const get = async (user, qs) => {
    globalThis.__testUser = user;
    try {
      return await route.GET(new Request(`http://test.local/api/accounting?${qs}`));
    } finally {
      globalThis.__testUser = undefined;
    }
  };
  const admin = db().users.find((x) => x.role === "admin");
  const staff = db().users.find((x) => x.role === "store_staff");
  eq((await get(staff, `kind=slips&from=${month}-01&to=${month}-31`)).status, 403, "店舗スタッフは出力できない");
  const res = await get(admin, `kind=slips&from=${month}-01&to=${month}-31`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sheets = X.readXlsx(buf);
  eq(sheets.map((x) => x.name), ["振替伝票", "振替伝票 (明細)", "前受金・商品券の残高"], "Excel のシート (いまの様式・明細・残高)");
  const form0 = [...sheets[0].rows.values()].map((r) => [...r.values()].join("|"));
  ok(form0.some((r) => r === "金額|日付|科目|摘要|科目|金額") && form0.some((r) => /^60000\|\d+\|商品券\|.*\|売掛金\|60000$/.test(r)), "振替伝票の様式 (借方の金額・日付・科目 → 摘要 → 貸方の科目・金額)");
  const sheet = [...sheets[1].rows.values()].map((r) => [...r.values()].join("|"));
  ok(res.status === 200 && /spreadsheetml/.test(res.headers.get("content-type")) && sheet.some((r) => /商品券\|60000\|売掛金\|60000/.test(r) && /テスト 振替/.test(r)), "Excel の出力");
  eq([T.slipExports(db().settings)[month]?.rows.length > 0, db().auditLogs.at(-1).entity, db().auditLogs.at(-1).action], [true, "accounting", "export"], "控えと変更履歴");
  const before = T.slipExports(db().settings)[month].at;
  await get(admin, `kind=slips&from=${month}-01&to=${month}-15`);
  eq(T.slipExports(db().settings)[month].at, before, "1 か月分でない出力では控えを変えない");
  const csv = new TextDecoder().decode(await (await get(admin, `kind=cashbook&from=${month}-01&to=${month}-31`)).arrayBuffer());
  ok(/勘定科目 \(会計データ\)/.test(csv), "現金出納帳の CSV に会計の科目");
  const SO = await imp("lib/actions/settings-ops.ts");
  const cur = A.accountingSettings(db());
  const base = Object.fromEntries(Object.keys(A.ACCOUNTING_LABEL).map((k) => [k, cur[k]]));
  const r = await act(admin, () => SO.updateAccountingSettings(form({ ...base, storeAsDepartment: "on", slipCards: "on" })));
  eq([Boolean(r.err), A.accountingSettings(db()).advanceAcrossMonths, A.accountingSettings(db()).slipCards], [false, false, true], `設定の保存 (${r.err ?? r.msg})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
