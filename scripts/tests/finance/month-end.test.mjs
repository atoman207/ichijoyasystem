/**
 * 今月末の支払一覧と支払の準備 (お客様のご連絡 2026-12-19「今月末の支払いを漏れなく、二重払いもなく」) のテスト
 *   node scripts/tests/finance/month-end.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-monthend-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "monthend-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-monthend",
  CRON_SECRET: "test-cron-monthend",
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
const SUP = await imp("lib/suppliers.ts");
const ME = await imp("lib/payables/month-end.ts");
const MP = await imp("lib/payables/month-end-prepare.ts");
const MX = await imp("lib/payables/month-end-xlsx.ts");
const TR = await imp("lib/payables/transfer.ts");
const CO = await imp("lib/payables/carryover.ts");
const XW = await imp("lib/xlsx-write.ts");
const A_PUR = await imp("lib/actions/purchases.ts");
const A_ME = await imp("lib/actions/month-end.ts");

const at = "2026-11-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const staff = u("u_staff", "store_staff", "koshi");
const stores = [
  { id: "koshi", code: "KS", name: "合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
  { id: "tamana", code: "TM", name: "玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
  { id: "hq", code: "HQ", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#555555", address: "", phone: "" },
];
const bank = (n) => ({ bankCode: "0182", bankName: "ﾋｺﾞ", branchCode: "101", branchName: "ﾎﾝﾃﾝ", type: "1", number: n, holder: "ﾃｽﾄ" });
const pur = (id, extra) => ({ id, number: id.toUpperCase(), supplierId: "s2", storeId: "koshi", invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 1000, taxAmount: 0, account: "仕入高", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at, ...extra });
let seq = 0;
const doc = (id, supplierId, ex, meta = {}) => ({ id, kind: "supplier_invoice", fileName: meta.fileName ?? `${id}.pdf`, uploadedBy: "u_admin", storeId: "hq", uploadedAt: `2026-12-1${(seq++ % 9)}T00:00:00.000Z`, status: meta.status ?? "extracted", confidence: 0.95, extracted: { supplier: "請求元", ...ex, _inbox: { via: "upload", sourceKey: `up_${id}`, receivedAt: at, origName: `${id}.pdf`, origSha: id, part: 1, parts: 1, split: "single", ...(supplierId ? { supplierId, supplierBy: "manual" } : {}) } } });
const batch = (id, date, rows) => ({ id: `bulk_transfer:${id}`, value: { id, no: id.toUpperCase(), month: date.slice(0, 7), date, rows, count: rows.length, total: rows.reduce((a, r) => a + r.amount, 0), by: "u_admin", at: `${date}T00:00:00.000Z`, outputs: [], paid: { date, by: "u_admin", at } }, updatedAt: at });
const row = (supplierId, pay, purchaseIds = [], fee = 0) => ({ supplierId, name: supplierId, purchaseIds, invoiced: pay, offset: 0, add: 0, adjustIds: [], fee, feeBearer: fee ? "theirs" : "ours", amount: pay - fee, bank: bank("1111111"), books: [], pay });

function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = stores;
  db.users = [admin, staff];
  db.suppliers = [
    // 翌々月末払い・先方負担
    { id: "s1", name: "深山商店", kana: "ミヤマ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 2, payDay: 31, payMethod: "bulk_transfer", payProfile: { bank: bank("1000001"), feeBearer: "theirs", fee: 165 } },
    // 翌月末払い・当方負担
    { id: "s2", name: "浦野商店", kana: "ウラノ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile: { bank: bank("1000002"), feeBearer: "ours", fee: 165, bankFeeBearer: "theirs" } },
    // 口座振替
    { id: "s3", name: "電話会社", kana: "デンワ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "debit" },
    // 口座なし
    { id: "s4", name: "拓光", kana: "タクコウ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile: { feeBearer: "ours", fee: 495 } },
  ];
  return db;
}

section("1. 前の月の締めの請求書の支払日 (billDueDate)");
{
  const t1 = { closingDay: 31, payMonthOffset: 1, payDay: 31 };
  eq([SUP.billDueDate("2026-12-01", t1), SUP.billDueDate("2026-12-10", t1), SUP.billDueDate("2026-12-11", t1), SUP.billDueDate("2026-11-30", t1)], ["2026-12-31", "2026-12-31", "2027-01-31", "2026-12-31"], "月末締め: 1〜10 日の発行は前の月の締め (12/1 発行 → 12/31 払い)");
  eq(SUP.billDueDate("2026-01-05", { closingDay: 31, payMonthOffset: 2, payDay: 31 }), "2027-02-28".replace("2027", "2026"), "1 月の初めの発行は前の年の 12 月締め (翌々月末 = 2 月末)");
  eq(SUP.billDueDate("2026-12-05", { closingDay: 20, payMonthOffset: 1, payDay: 15 }), SUP.dueDateFor("2026-12-05", { closingDay: 20, payMonthOffset: 1, payDay: 15 }), "20 日締めの仕入先は今までどおり");
  eq(SUP.billDueDate("2026-12-05", { closingDay: 31, payMonthOffset: null, payDay: 31 }), "2026-12-05", "都度払いは請求日");
}

function scenario() {
  const db = makeDb();
  db.purchases = [
    // s2: 10 月分は 12/1 の総合振込で払った (仕入請求書に結び付いていない) / 11 月分は今月末
    pur("p_oct", { invoiceDate: "2026-10-31", dueDate: "2026-11-30", amount: 3300 }),
    pur("p_nov", { invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 22000 }),
    // s2: 12/1 発行 (11 月締め) なのに発行日から計算した支払期限 (1/31) で登録
    pur("p_late", { invoiceDate: "2026-12-01", dueDate: "2027-01-31", amount: 5000, status: "received" }),
    // s1: 繰越だけの請求書を登録してしまったもの
    pur("p_carryonly", { supplierId: "s1", invoiceDate: "2026-11-30", dueDate: "2027-01-31", amount: 61864, documentId: "d_carryonly" }),
  ];
  db.settings.push(batch("b1201", "2026-12-01", [row("s1", 300000 + 61864, [], 165), row("s2", 3300)]));
  db.documents = [
    // 登録済みの繰越だけの請求書の元
    { ...doc("d_carryonly", "s1", { invoiceNumber: "C-1", invoiceDate: "2026-11-30", amount: 61864, carryover: 61864, currentAmount: 0 }), status: "confirmed", linkedId: "p_carryonly", linkedType: "purchase" },
    // s1: 繰越 1,000,000 + 当月分 250,000 (翌々月払い: 当月分は 1/31、繰越の残りは今月末)
    doc("d_s1", "s1", { invoiceNumber: "M-11", invoiceDate: "2026-11-30", amount: 1250000, carryover: 1000000, currentAmount: 250000, addressee: "株式会社一畳屋 合志店 御中", items: [{ name: "畳表", qty: 10, unitPrice: 25000, amount: 250000 }] }),
    // s2: 12/3 発行 = 11 月締め → 今月末
    doc("d_s2", "s2", { invoiceNumber: "U-12", invoiceDate: "2026-12-03", amount: 137482, items: [{ name: "木材", qty: 1, unitPrice: 137482, amount: 137482 }] }),
    // 同じ請求書を 2 回
    doc("d_s2_twin", "s2", { invoiceNumber: "U-12", invoiceDate: "2026-12-03", amount: 137482 }),
    // 2 ページ目 (金額なし)
    doc("d_s4", "s4", { invoiceDate: "2026-11-30", amount: 261800, items: [{ name: "工事", qty: 1, unitPrice: 238000, amount: 238000 }] }, { fileName: "takko (1-2).pdf" }),
    doc("d_s4_p2", "s4", { invoiceDate: "2026-11-30" }, { fileName: "takko (2-2).pdf" }),
    // 口座振替
    doc("d_s3", "s3", { invoiceDate: "2026-12-11", amount: 16506 }),
    // 仕入先が決まらない
    doc("d_unknown", undefined, { supplier: "Coding8", invoiceNumber: "20261218-1", invoiceDate: "2026-12-15", amount: 33000 }),
    // 読み取れなかった
    doc("d_failed", "s2", {}, { status: "failed" }),
  ];
  return db;
}

section("2. 今月末の支払一覧 (monthEndPlan)");
{
  const db = scenario();
  const plan = ME.monthEndPlan(db, "2026-12", "2026-12-19");
  eq([plan.monthEndDate, plan.payDate], ["2026-12-31", "2026-12-30"], "12/31 は銀行の休業日 → 振込指定日は 12/30");
  const s1 = plan.suppliers.find((r) => r.supplierId === "s1");
  const s2 = plan.suppliers.find((r) => r.supplierId === "s2");
  const s4 = plan.suppliers.find((r) => r.supplierId === "s4");
  // s1: 繰越 1,000,000 + 同じ締めのほかの店舗の請求書の繰越 61,864 − 12/1 の支払 361,864 = 700,000 が今月末 (当月分 250,000 は 1/31)
  eq(s1?.items.map((i) => [i.kind, i.amount, i.dueDate]), [["carry", 700000, "2026-12-31"]], "翌々月払い: 繰越 (店舗ごとの請求書の合計) のうち 12/1 に払っていない分だけ今月末");
  ok(plan.excluded.some((e) => e.reason === "later" && e.supplierId === "s1" && e.amount === 250000 && e.date === "2027-01-31"), "当月分は来月以降として外す");
  eq([s1?.payAmount, s1?.fee, s1?.transfer, s1?.feeBearer], [700000, 165, 699835, "theirs"], "先方負担: 振込額 = 支払金額 − 手数料");
  // s2: 11 月分 22,000 + 12/3 発行 137,482 + 12/1 発行の登録 5,000 (支払日を直して数える)
  eq(s2?.items.map((i) => [i.kind, i.amount]).sort(), [["bill", 137482], ["purchase", 22000], ["purchase", 5000]].sort(), "翌月払い: 11 月締めの請求書 (月の初めの発行を含む)");
  ok(s2?.items.find((i) => i.purchaseId === "p_late")?.dueFix === "2026-12-31", "1 か月遅い支払期限の登録を見つける");
  eq([s2?.transfer, s2?.outflow], [164482, 164647], "当方負担: 振込額 = 支払金額、口座から出る額 = + 手数料");
  ok(plan.excluded.some((e) => e.reason === "paid" && e.paidBy?.purchaseId === "p_oct"), "12/1 の総合振込で払った 10 月分は外す (支払済みにできる)");
  ok(plan.excluded.some((e) => e.reason === "paid" && e.withdraw === "p_carryonly"), "繰越だけの請求書の登録は外して取り下げを案内");
  ok(plan.excluded.some((e) => e.reason === "duplicate" && /2 回取り込まれて/.test(e.text)), "同じ請求書の二重の取り込みは外す");
  ok(plan.excluded.some((e) => e.reason === "duplicate" && /続きのページ/.test(e.text)), "2 ページ目は外す");
  ok(plan.excluded.some((e) => e.reason === "debit" && e.supplierId === "s3"), "口座振替は外す");
  eq(s4?.payAmount, 261800, "口座のない仕入先も一覧に入れる");
  ok(plan.problems.some((p) => p.level === "check" && p.supplierId === "s4" && /口座/.test(p.text)), "口座がなければ手入力を案内");
  ok(plan.problems.some((p) => p.level === "check" && p.supplierId === "s2" && /受取人マスタ/.test(p.text)), "手数料の負担が銀行の受取人マスタと違えば知らせる");
  ok(!plan.problems.some((p) => p.name === "Coding8") && plan.excluded.some((e) => e.reason === "later" && e.name === "Coding8" && e.pickKey === "d:d_unknown"), "仕入先が未登録でも支払日で分ける (12/15 の請求書は 1/31 = 来月以降。「今月末に支払う」にできる)");
  ok(plan.problems.some((p) => p.level === "block" && /読み取れていません/.test(p.text)), "読み取れなかった請求書は要対応");
  eq(plan.totals.payAmount, 700000 + 164482 + 261800, "合計 = 仕入先ごとの支払金額の合計");
  eq(plan.spot.length, 0, "都度振込がなければ別の一覧は空");
  ok(!plan.suppliers.some((r) => r.ready), "未登録・受領の請求書があれば支払の準備が必要");
  ok(!plan.problems.some((p) => /まだ取り込まれていません/.test(p.text) && (p.supplierId === "s1" || p.supplierId === "s2")), "11 月分の請求書がある仕入先は知らせない");
  {
    const db2 = scenario();
    db2.suppliers.push({ id: "s6", name: "石川製畳", kana: "イシカワ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile: { bank: bank("1000006"), feeBearer: "theirs", fee: 165 } });
    db2.settings.find((x) => x.id === "bulk_transfer:b1201").value.rows.push(row("s6", 144540));
    db2.settings.push({ id: "bill_notices:2026-12", value: { list: [{ id: "n1", month: "2026-12", receivedAt: at, fromName: "電話会社のお知らせ", subject: "ご請求額のお知らせ", status: "open" }] }, updatedAt: at });
    const p2 = ME.monthEndPlan(db2, "2026-12", "2026-12-19");
    ok(p2.problems.some((p) => p.supplierId === "s6" && /11月分の請求書がまだ取り込まれていません/.test(p.text)), "12/1 に払ったのに 11 月分の請求書がない仕入先を知らせる (取り込み漏れ)");
    ok(p2.problems.some((p) => p.name === "Web の請求書" && /1 件/.test(p.text)), "取得が必要な Web の請求書のお知らせを知らせる");
  }
  const sheets = MX.monthEndSheets(db, plan);
  eq(sheets.map((s) => s.name), ["今月末の支払", "振込一覧", "請求書ごとの内訳", "外したもの", "確かめること"], "Excel のシート");
  ok(XW.writeXlsx(sheets).length > 1000, "Excel を書き出せる");
}

section("3. 支払の準備 (prepareMonthEnd)");
{
  const db = scenario();
  const now = "2026-12-19T03:00:00.000Z";
  const r = MP.prepareMonthEnd(db, admin, "2026-12", "2026-12-19", now);
  eq([r.registered.length, r.carries.length, r.dueFixed.length], [2, 1, 1], "未登録の請求書 2 通を登録・繰越の残り 1 件・支払予定日 1 件");
  const s2bill = db.purchases.find((p) => p.documentId === "d_s2");
  ok(s2bill && s2bill.amount === 137482 && s2bill.dueDate === "2026-12-31" && s2bill.status === "approved", "受信箱の請求書を仕入請求書にして承認 (管理者)");
  ok(db.documents.find((d) => d.id === "d_s2")?.linkedId === s2bill?.id, "受信箱の請求書を登録済みに");
  const cf = db.purchases.find((p) => p.id === CO.carryPurchaseId("s1", "2026-11-30"));
  ok(cf && cf.amount === 700000 && cf.status === "approved" && cf.dueDate === "2026-12-31", "繰越の未払い分を「前月までの繰越」で登録・承認");
  ok(!db.purchases.some((p) => p.documentId === "d_s1" && !CO.isCarryPurchase(p)), "翌々月払いの当月分 (1/31) は今月の準備では登録しない");
  eq(db.purchases.find((p) => p.id === "p_late")?.scheduledPayDate, "2026-12-30", "支払期限が 1 か月遅い登録は支払予定日を月末の営業日に");
  eq(db.purchases.find((p) => p.id === "p_late")?.status, "approved", "受領の請求書も支払依頼 → 承認");
  ok(db.purchases.find((p) => p.documentId === "d_s4")?.status === "approved", "口座のない仕入先も登録 (手入力の振込でも支払完了にできる)");
  const pending = MP.allocPending(db.settings);
  ok(Object.keys(pending).length >= 1, "店舗・科目の決まらない請求書は「振り分け未確定」の印");
  ok(db.purchases.find((p) => p.id === "p_carryonly")?.status === "approved", "繰越だけの請求書の登録には触れない (取り下げは人が)");
  ok(db.auditLogs.some((a) => /今月末の支払/.test(a.summary)), "変更履歴");
  // 準備のあとの一覧: 総合振込のファイルを作れる
  const plan = ME.monthEndPlan(db, "2026-12", "2026-12-19");
  ok(plan.suppliers.find((x) => x.supplierId === "s2")?.ready && plan.suppliers.find((x) => x.supplierId === "s1")?.ready, "準備のあとは支払承認済み");
  eq(ME.prepareTargets(plan).bills.length + ME.prepareTargets(plan).carries.length, 0, "2 回押しても登録は増えない");
  const cands = TR.transferCandidates(db, "2026-12");
  const sel = cands.flatMap((c) => c.invoices.filter((i) => i.selectable).map((i) => i.id));
  ok(sel.includes(cf.id) && sel.includes(s2bill.id) && sel.includes("p_late"), "総合振込のタブで選べる");
  const rows = TR.buildTransferRows(db, "2026-12", sel.filter((id) => db.purchases.find((p) => p.id === id)?.supplierId !== "s4"));
  eq(rows.rows.find((x) => x.supplierId === "s1")?.amount, 699835, "総合振込のファイルの振込額は一覧の振込額と同じ");
  // 2 回目の準備は何もしない
  const r2 = MP.prepareMonthEnd(db, admin, "2026-12", "2026-12-19", now);
  eq([r2.registered.length, r2.carries.length, r2.dueFixed.length], [0, 0, 0], "もう一度押しても重ねて登録しない");
}

section("3b. 毎月定額で請求書のない支払 (栄工業団地の一般賦課金など)");
{
  const db = makeDb();
  db.suppliers.push({ id: "s5", name: "工業団地組合", kana: "コウギヨウダンチ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile: { bank: bank("1000005"), feeBearer: "ours", fee: 165, fixedLines: [{ label: "一般賦課金", amount: 35000, account: "諸会費", storeId: "hq" }, { label: "固定資産税", amount: 4676, account: "租税公課", storeId: "hq" }] } });
  // 10 月分は 12/1 に払った (支払日 11/30 = 今月ではない)・11 月分が今月末
  let plan = ME.monthEndPlan(db, "2026-12", "2026-12-19");
  const s5 = plan.suppliers.find((r) => r.supplierId === "s5");
  eq(s5?.items.map((i) => [i.kind, i.fixedMonth, i.amount, i.dueDate]), [["fixed", "2026-11", 39676, "2026-12-31"]], "支払日が今月になる月 (11 月分) の定額だけ");
  const r = MP.prepareMonthEnd(db, admin, "2026-12", "2026-12-19", "2026-12-19T03:00:00.000Z");
  eq(r.fixed.length, 1, "支払の準備で定額分を登録");
  const p = db.purchases.find((x) => x.supplierInvoiceNo === "定額-2026-11");
  ok(p && p.amount === 39676 && p.status === "approved" && p.dueDate === "2026-12-31" && p.splits?.length === 2, "請求書番号 定額-YYYY-MM・科目ごとの内訳・承認済み");
  plan = ME.monthEndPlan(db, "2026-12", "2026-12-19");
  eq(plan.suppliers.find((x) => x.supplierId === "s5")?.items.map((i) => i.kind), ["purchase"], "登録のあとは登録済みの仕入請求書として数える (二重にしない)");
}

section("3c. 総合振込だけを合計し、都度振込は別に出す");
{
  const db = makeDb();
  db.suppliers.push({ id: "s7", name: "個別払いの業者", kana: "ベツ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "transfer", payProfile: { feeBearer: "ours", fee: 165 } });
  db.documents = [doc("d_s7", "s7", { invoiceNumber: "T-12", invoiceDate: "2026-11-30", amount: 33000 })];
  db.suppliers.push({ id: "s5", name: "工業団地組合", kana: "コウギヨウダンチ", category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile: { bank: bank("1000005"), feeBearer: "ours", fee: 165, fixedLines: [{ label: "一般賦課金", amount: 35000, account: "諸会費", storeId: "hq" }, { label: "固定資産税", amount: 4676, account: "租税公課", storeId: "hq" }] } });
  db.documents.push(doc("d_s5a", "s5", { invoiceNumber: "K-1", invoiceDate: "2026-11-30", amount: 1390 }), doc("d_s5b", "s5", { invoiceNumber: "K-2", invoiceDate: "2026-11-30", amount: 9446 }));
  const plan = ME.monthEndPlan(db, "2026-12", "2026-12-19");
  ok(!plan.suppliers.some((r) => r.supplierId === "s7"), "都度振込は総合振込の一覧に入れない");
  eq(plan.spot.map((r) => [r.supplierId, r.payAmount, r.transfer]), [["s7", 33000, 33000]], "都度振込は別の一覧");
  const s5 = plan.suppliers.find((r) => r.supplierId === "s5");
  eq(s5?.payAmount, 1390 + 9446 + 39676, "届いた請求書と毎月定額を合算する");
  ok(s5?.notes.some((n) => /合算した金額が支払依頼額/.test(n)), "合算した支払依頼額だと知らせる");
  eq(plan.totals.payAmount, 1390 + 9446 + 39676, "合計は総合振込だけ");
  const sheets = MX.monthEndSheets(db, plan);
  ok(sheets.some((s) => s.name === "都度振込"), "Excel にも都度振込のシート");
}

section("3d. 仕入先が未登録の請求書・今月末に支払う・短い請求書番号 (お客様のご連絡 2026-12-24)");
{
  const db = makeDb();
  const now = "2026-12-19T03:00:00.000Z";
  const T = "2026-12-19";
  db.documents = [
    doc("d_new", undefined, { supplier: "架空催事場", invoiceDate: "2026-12-20", dueDate: "2027-01-31", amount: 66000, bankName: "架空銀行", bankBranch: "本店", bankAccountNumber: "1234567" }),
    doc("d_due", undefined, { supplier: "架空協賛", invoiceDate: "2026-12-16", dueDate: "2026-12-28", amount: 100000 }),
    doc("d_noamt", undefined, { supplier: "読めない会社", invoiceDate: "2026-12-16" }),
    doc("d_no1a", "s2", { invoiceNumber: "1", invoiceDate: "2026-11-30", amount: 33000 }),
    doc("d_no1b", "s2", { invoiceNumber: "1", invoiceDate: "2026-11-30", amount: 27500 }),
    doc("d_no1c", "s2", { invoiceNumber: "1", invoiceDate: "2026-11-30", amount: 27500 }),
  ];
  let plan = ME.monthEndPlan(db, "2026-12", T);
  eq(plan.unregistered.map((u) => [u.name, u.amount, u.dueDate]), [["架空協賛", 100000, "2026-12-28"]], "仕入先が未登録でも支払の一覧に出す");
  ok(plan.unregistered[0].notes.some((n) => /12-28.*より前/.test(n)), "月末の振込指定日より前の支払期限を知らせる");
  ok(plan.problems.some((p) => p.level === "block" && p.name === "読めない会社"), "金額の分からない請求書は要対応のまま");
  const bills = plan.suppliers.find((r) => r.supplierId === "s2").items.filter((i) => i.documentId?.startsWith("d_no1")).map((i) => i.amount);
  eq(bills, [33000, 27500], "番号「1」の別々の請求書 (金額が違う) は両方出す");
  eq(plan.excluded.filter((e) => e.reason === "duplicate").length, 1, "番号も金額も同じ請求書は二重として外す");
  const all0 = plan.all.payAmount;
  eq(all0, plan.totals.payAmount + 100000, "今月末に支払うものすべて = 総合振込 + 未登録");
  ok(MP.pickPayThisMonth(db, "u_admin", "d:d_due", "2026-12", true, T, now).error, "すでに一覧にある請求書は断る");
  ok(MP.pickPayThisMonth(db, "u_admin", "d:d_new", "2026-12", true, T, now).text, "来月以降の請求書を今月末に支払う");
  plan = ME.monthEndPlan(db, "2026-12", T);
  const u = plan.unregistered.find((x) => x.key === "d:d_new");
  eq([u?.dueDate, u?.pickedFrom, u?.bankText], ["2026-12-30", "2027-01-31", "架空銀行 本店 1234567"], "支払日は振込指定日・もともとの支払期限と振込先を出す");
  eq([plan.all.payAmount, plan.totals.payAmount], [all0 + 66000, all0 - 100000], "すべての合計に入り、総合振込の合計は変わらない");
  const sheet = MX.monthEndSheets(db, plan)[0];
  ok(JSON.stringify(sheet.rows).includes("架空催事場") && JSON.stringify(sheet.rows).includes(String(plan.all.payAmount)), "Excel の最初のシートにまとめて出す");
  // 仕入先を登録しても今月末のまま
  db.documents[0].extracted._inbox.supplierId = "s2";
  ok(ME.monthEndPlan(db, "2026-12", T).suppliers.find((r) => r.supplierId === "s2").items.some((i) => i.documentId === "d_new" && i.pickedFrom === "2027-01-31"), "あとで仕入先を登録しても今月末の支払のまま");
  MP.prepareMonthEnd(db, admin, "2026-12", T, now);
  const p = db.purchases.find((x) => x.documentId === "d_new");
  eq([p?.dueDate, p?.scheduledPayDate], ["2027-01-31", "2026-12-30"], "登録すると支払予定日になる (支払期限は変えない)");
  eq(db.purchases.filter((x) => x.supplierInvoiceNo === "1").map((x) => x.amount), [33000, 27500], "番号「1」の 2 通とも登録できる");
  ok(MP.pickPayThisMonth(db, "u_admin", `p:${p.id}`, "2026-12", false, T, now).text && !p.scheduledPayDate, "取り消すと来月以降に戻る");
  ok(ME.monthEndPlan(db, "2026-12", T).excluded.some((e) => e.pickKey === `p:${p.id}`), "登録済みの請求書も「今月末に支払う」にできる");
  const NO = await imp("lib/bills/bill-no.ts");
  eq([NO.sameBillNo("INV777", "INV777", [1], [2]), NO.sameBillNo("0001", "0001", [1], [2]), NO.sameBillNo("1", "1", [undefined], [2]), NO.sameBillNo("", "", [1], [1])], [true, false, true, false], "長い番号は番号だけで二重・短い連番は金額も見る");
}

section("4. 12/1 の総合振込で支払済みにする (markPaidByEarlierBatch)");
{
  const db = scenario();
  const r = MP.markPaidByEarlierBatch(db, "u_admin", "p_oct", "2026-12-19", "2026-12-19T03:00:00.000Z");
  eq([r.error, r.batchNo], [undefined, "B1201"], "支払完了");
  const p = db.purchases.find((x) => x.id === "p_oct");
  eq([p.status, p.paidAt, p.payReference], ["paid", "2026-12-01", "総合振込 B1201"], "支払日は振込の日");
  ok(TR.transferBatches(db.settings)[0].rows.find((x) => x.supplierId === "s2").purchaseIds.includes("p_oct"), "振込の行にも結び付ける");
  ok(!ME.monthEndPlan(db, "2026-12", "2026-12-19").excluded.some((e) => e.paidBy?.purchaseId === "p_oct"), "一覧から消える");
  ok(MP.markPaidByEarlierBatch(db, "u_admin", "p_nov", "2026-12-19", "2026-12-19T03:00:00.000Z").error, "支払期限が振込より後の請求書は支払済みにしない");
}

section("5. 画面の操作 (actions)");
{
  const db0 = scenario();
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  let r = await act(staff, () => A_ME.prepareMonthEndPayments(form({ month: "2026-12", confirm: "1" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店舗スタッフは準備できない");
  r = await act(admin, () => A_ME.prepareMonthEndPayments(form({ month: "2026-12" })));
  ok(r.err && /内容を確かめました/.test(r.err), "確認のチェックが必要");
  r = await act(admin, () => A_ME.prepareMonthEndPayments(form({ month: "2026-12", confirm: "1" })));
  ok(r.msg && /仕入請求書に登録/.test(r.msg) && r.path === "/payables", `準備できる (${r.msg ?? r.err})`);
  r = await act(admin, () => A_ME.markPaidByEarlierTransfer(form({ month: "2026-12", purchaseId: "p_oct" })));
  ok(r.msg && /支払済み/.test(r.msg), `12/1 の振込で支払済みにできる (${r.msg ?? r.err})`);
  // 振り分け未確定の印は、内訳を確かめて保存すると消える
  const db = store.getDb();
  const id = Object.keys(MP.allocPending(db.settings))[0];
  const p = db.purchases.find((x) => x.id === id);
  r = await act(admin, () => A_PUR.updatePurchaseAllocation(id, form({ account: p.account, splits: JSON.stringify(p.splits ?? [{ storeId: p.storeId, account: p.account, amount: p.amount }]) })));
  ok(!MP.allocPending(store.getDb().settings)[id], `内訳を変えずに保存しても「確定」として印を外す (${r.msg ?? r.err})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
