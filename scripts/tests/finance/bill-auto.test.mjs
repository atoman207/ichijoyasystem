/**
 * 請求書の受信箱の自動登録・明細ごとの店舗と科目・広告宣伝費の本部按分 (お客様のご要望 2026-12-17「■1」〜「■3」) のテスト
 *   node scripts/tests/finance/bill-auto.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bill-auto-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bill-auto-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bill-auto",
  CRON_SECRET: "test-cron-bill-auto",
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
const AL = await imp("lib/bills/allocate.ts");
const AW = await imp("lib/bills/account-words.ts");
const AUTO = await imp("lib/bills/auto.ts");
const ROWS = await imp("lib/bills/bill-rows.ts");
const LED = await imp("lib/mgmt/ledger.ts");
const EC = await imp("lib/mgmt/expense-class.ts");
const A_AUTO = await imp("lib/actions/bill-auto.ts");
const A_APR = await imp("lib/actions/approvals.ts");
const LL = await imp("lib/bills/learn-lines.ts");
const LEARN = await imp("lib/bills/learn.ts");
const SH = await imp("lib/accountant/sheets.ts");
const APS = await imp("lib/accountant/ap-sheet.ts");
const { PURCHASE_ACCOUNTS } = await imp("lib/constants.ts");

const at = "2026-11-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const hqStaff = u("u_hq", "hq_staff", "hq");
const stores = [
  { id: "koshi", code: "KS", name: "合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
  { id: "chuo", code: "CH", name: "中央店", shortName: "中央", kind: "store", color: "#2244aa", address: "", phone: "" },
  { id: "tamana", code: "TM", name: "玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
  { id: "nishi", code: "NS", name: "西店", shortName: "西", kind: "store", color: "#aa3300", address: "", phone: "" },
  { id: "hq", code: "HQ", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#555555", address: "", phone: "" },
];
const sup = (id, name, extra = {}) => ({ id, name, kana: name, category: "", paymentTerms: "月末締め 翌月末払い", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", active: true, createdAt: at, updatedAt: at, ...extra });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = stores;
  db.users = [admin, hqStaff];
  db.suppliers = [
    sup("s_mat", "架空建材", { registrationNumber: "T1234567890123", payProfile: { code: "11", billRows: [{ storeId: "hq", account: "襖材料" }, { storeId: "koshi", account: "消耗品費" }, { storeId: "nishi", account: "消耗品費" }] } }),
    sup("s_one", "架空警備", { registrationNumber: "T2222222222222", payProfile: { billRows: [{ storeId: "hq", account: "雑費" }] } }),
    sup("s_post", "架空ポスティング", { registrationNumber: "T3333333333333", payProfile: { billRows: [{ storeId: "hq", account: "広告宣伝費", alloc: true }, { storeId: "koshi", account: "広告宣伝費" }, { storeId: "nishi", account: "広告宣伝費" }] } }),
    sup("s_free", "架空カーテン", {}),
  ];
  return db;
}
const doc = (id, supplierId, extracted, extra = {}) => ({
  id,
  kind: "supplier_invoice",
  fileName: `${id}.pdf`,
  uploadedBy: "system",
  storeId: "hq",
  uploadedAt: at,
  status: "extracted",
  confidence: 0.97,
  extracted: { _inbox: { via: "upload", sourceKey: `up_${id}`, receivedAt: "2026-12-05T00:00:00.000Z", origName: `${id}.pdf`, origSha: id, part: 1, parts: 1, split: "single", supplierId, supplierBy: supplierId ? "registration" : undefined }, _warnings: [], ...extracted },
  ...extra,
});

section("1. 明細ごとの店舗・科目 (allocate.ts)");
{
  const db = makeDb();
  // 明細の店舗名・品名・送料 (前の明細と同じ)
  let a = AL.allocateBill(db, { supplierId: "s_mat", amount: 11000, items: [{ name: "襖紙 のぞみ", amount: 6000 }, { name: "ガムテープ", amount: 2000, storeName: "合志店" }, { name: "軍手", amount: 1000, storeName: "西店" }, { name: "送料", amount: 1000 }] });
  ok(a.complete, `すべての明細が決まる (${a.reason})`);
  eq(a.lines.map((l) => `${l.storeId}|${l.account}`), ["hq|襖材料", "koshi|消耗品費", "nishi|消耗品費", "nishi|消耗品費"], "品名 → 科目 → 仕入先の行で店舗、店舗名、送料は前の明細と同じ");
  eq(a.splits.reduce((x, s) => x + s.amount, 0), 11000, "内訳の合計 = 請求金額");
  eq(a.splits.find((s) => s.storeId === "hq").amount, 6600, "請求金額を明細の金額の割合で分ける");
  // 決まらない明細
  a = AL.allocateBill(db, { supplierId: "s_mat", amount: 5000, items: [{ name: "襖紙", amount: 3000 }, { name: "謎の部材", amount: 2000 }] });
  ok(!a.complete && a.undecided.length === 1 && a.undecided[0] === 1, "仕入先の行で決まらない明細だけが要確認");
  // 人が選んだ店舗・科目
  a = AL.allocateBill(db, { supplierId: "s_mat", amount: 5000, items: [{ name: "襖紙", amount: 3000 }, { name: "謎の部材", amount: 2000 }], overrides: { 1: { storeId: "koshi", account: "消耗品費" } } });
  ok(a.complete && a.lines[1].storeWhy === "選択", "選んだ明細の店舗・科目で決まる");
  // 行が 1 つの仕入先は全額
  a = AL.allocateBill(db, { supplierId: "s_one", amount: 9446, items: [{ name: "警備料金", amount: 9176 }, { name: "共同事業手数料", amount: 270 }] });
  ok(a.complete && a.splits.length === 1 && a.splits[0].storeId === "hq" && a.splits[0].amount === 9446, "振り分けの行が 1 つなら全額をその行に");
  // 行のない仕入先: 宛名の店舗 + 品名
  a = AL.allocateBill(db, { supplierId: "s_free", amount: 3300, addressee: "株式会社一畳屋 玉名店 御中", items: [{ name: "カーテン 生地", amount: 3000 }] });
  ok(a.complete && a.splits[0].storeId === "tamana" && a.splits[0].account === "カーテン材料", "行のない仕入先は宛名の店舗と品名の科目");
  // 覚えた品名
  AW.rememberLines(db, "s_free", [{ name: "特注ロール", storeId: "chuo", account: "カーテン材料" }], "u_admin", at);
  a = AL.allocateBill(db, { supplierId: "s_free", amount: 1000, items: [{ name: "特注 ロール", amount: 1000 }] });
  ok(a.complete && a.splits[0].storeId === "chuo" && a.lines[0].storeWhy === "前に選んだ店舗", "前に選んだ品名の店舗・科目を次から使う");
  // 値引きだけの店舗
  a = AL.allocateBill(db, { supplierId: "s_mat", amount: 1000, items: [{ name: "襖紙", amount: 3000 }, { name: "値引き", amount: -2000, storeName: "合志店" }] });
  ok(a.lines[1].storeId === "koshi", "値引きの行も店舗名で決まる");
}

section("2. 広告宣伝費は本部按分・明細に「店舗独自」と書かれた分だけ店舗 (お客様のご指示 2026-12-18「■3」)");
{
  const db = makeDb();
  // 年間チラシ計画に店舗別の配布があっても、請求書の明細に書かれていなければ本部按分 (部数で分ける推定はしない)
  db.settings.push({ id: "promo_vendors", value: { vendors: [{ id: "pv1", name: "架空ポスティング", medium: "posting" }] }, updatedAt: at });
  db.settings.push({ id: "promo_plan:2026", value: { lines: [{ id: "l2", storeId: "nishi", date: "2026-11-20", medium: "posting", vendorId: "pv1", content: "イベント", alloc: "store", copies: 10000, areas: [], createdBy: "x", createdAt: at }] }, updatedAt: at });
  let a = AL.allocateBill(db, { supplierId: "s_post", amount: 44000, invoiceDate: "2026-11-30", items: [{ name: "ポスティング 11月分", amount: 44000 }] });
  ok(a.complete && a.splits.length === 1 && a.splits[0].storeId === "hq" && a.splits[0].account === "広告宣伝費", `店舗の書かれていない広告宣伝費は本部按分 (${a.reason})`);
  ok(a.lines[0].storeWhy === "広告宣伝費は本部按分", "根拠は「広告宣伝費は本部按分」");
  // 店舗名だけ (配布エリア) は本部按分のまま
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 5000, invoiceDate: "2026-11-30", items: [{ name: "ポスティング 合志エリア", amount: 5000, storeName: "合志店" }] });
  ok(a.complete && a.splits[0].storeId === "hq", "明細に店舗名が書かれているだけなら本部按分のまま");
  // 「店舗独自」と書かれた明細だけ、その店舗
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 30000, invoiceDate: "2026-11-30", items: [{ name: "B4 チラシ配布", amount: 20000 }, { name: "B4 チラシ配布 追加", amount: 10000, storeName: "西店 独自分" }] });
  ok(a.complete && a.splits.length === 2, `本部按分と店舗独自に分ける (${a.reason})`);
  eq(a.splits.map((x) => [x.storeId, x.account, x.amount]), [["hq", "広告宣伝費", 20000], ["nishi", "広告宣伝費", 10000]], "本部按分 20,000 / 西店 独自 10,000");
  // 見出しの行 (金額なし) の下の明細は見出しの区分。送料は前の明細に合わせる
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 18000, invoiceDate: "2026-11-30", items: [{ name: "【本部按分】" }, { name: "折込 30,000 部", amount: 9000 }, { name: "【玉名店 独自分】" }, { name: "折込 20,000 部", amount: 6000 }, { name: "送料", amount: 3000 }] });
  ok(a.complete, `見出しの行は要確認にしない (${a.reason})`);
  eq(a.lines.filter((l) => l.amount).map((l) => l.storeId), ["hq", "tamana", "tamana"], "見出しの区分が次の見出しまでの明細に当たり、送料は前の明細 (玉名 独自) と同じ");
  // 「独自」と書かれていても店舗が分からなければ人が選ぶ
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 7000, invoiceDate: "2026-11-30", items: [{ name: "店舗独自分 チラシ", amount: 7000 }] });
  ok(!a.complete && a.undecided.length === 1 && /どの店舗か/.test(a.lines[0].storeWhy ?? ""), "店舗の分からない「独自」は要確認");
  // 人が選んだ店舗はそのまま。品名に店舗名のある明細は次から覚えた店舗
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 7000, invoiceDate: "2026-11-30", items: [{ name: "店舗独自分 チラシ", amount: 7000 }], overrides: { 0: { storeId: "koshi" } } });
  ok(a.complete && a.splits[0].storeId === "koshi", "選んだ店舗で決まる");
  AW.rememberLines(db, "s_post", [{ name: "合志店追加 B4", storeId: "koshi", account: "広告宣伝費" }, { name: "B4 チラシ", storeId: "nishi", account: "広告宣伝費" }], "u_admin", at);
  a = AL.allocateBill(db, { supplierId: "s_post", amount: 9000, invoiceDate: "2026-11-30", items: [{ name: "合志店追加 B4", amount: 4000 }, { name: "B4 チラシ", amount: 5000 }] });
  eq(a.lines.map((l) => l.storeId), ["koshi", "hq"], "品名に店舗名のある明細だけ覚えた店舗 (品名に店舗名のない明細は本部按分のまま)");
  // 印刷会社 (振り分けの行が事務用品費だけ) のチラシも広告宣伝費
  db.suppliers.push(sup("s_print", "架空印刷", { payProfile: { billRows: [{ storeId: "hq", account: "事務用品費", alloc: true }] } }));
  a = AL.allocateBill(db, { supplierId: "s_print", amount: 12000, invoiceDate: "2026-11-30", items: [{ name: "チラシ デザイン・印刷", amount: 10000 }, { name: "名刺", amount: 2000 }] });
  eq(a.lines.map((l) => `${l.storeId}|${l.account}`), ["hq|広告宣伝費", "hq|事務用品費"], "振り分けの行になくてもチラシは広告宣伝費 (本部按分)");
  eq(AL.splitStoreLabel(db, "hq", "広告宣伝費"), "本部按分", "本部の広告宣伝費は「本部按分」と出す");
  // 販売促進費 (販促品) は広告宣伝費の決まりにしない (仕入先の行の店舗のまま)
  db.suppliers.push(sup("s_promo", "架空販促", { payProfile: { billRows: [{ storeId: "koshi", account: "販売促進費" }] } }));
  a = AL.allocateBill(db, { supplierId: "s_promo", amount: 3000, invoiceDate: "2026-11-30", items: [{ name: "販促タオル", amount: 3000 }] });
  ok(a.complete && a.splits[0].storeId === "koshi" && a.splits[0].account === "販売促進費", "販売促進費は本部按分にしない");
}

section("3. 自動で登録できるか (checkBillAuto)");
{
  const db = makeDb();
  const good = doc("d_ok", "s_mat", { supplier: "架空建材", invoiceNumber: "A-1", invoiceDate: "2026-11-30", amount: 11000, taxAmount: 1000, registrationNumber: "T1234567890123", items: [{ name: "襖紙", amount: 6000 }, { name: "ガムテープ", amount: 4000, storeName: "合志" }] });
  db.documents.push(good);
  let c = AUTO.checkBillAuto(db, good, "2026-12-05");
  ok(c.ok, `問題のない請求書は登録できる (${c.reasons.join(" / ")})`);
  eq(c.draft.splits.map((s) => [s.storeId, s.account, s.amount]), [["hq", "襖材料", 6600], ["koshi", "消耗品費", 4400]], "内訳つきで登録する");
  eq(c.draft.dueDate, "2026-12-31", "支払期限は仕入先の支払条件");
  // 合計が合わない
  const bad = doc("d_bad", "s_mat", { supplier: "架空建材", invoiceDate: "2026-11-30", amount: 20000, taxAmount: 1000, items: [{ name: "襖紙", amount: 6000 }] });
  c = AUTO.checkBillAuto(db, bad, "2026-12-05");
  ok(!c.ok && c.reasons.some((r) => /合いません/.test(r)), "明細の合計と請求金額が合わなければ要確認");
  // 金額の読み取りの注意は止め、振込先だけの注意は止めない
  const w1 = doc("d_w1", "s_one", { supplier: "架空警備", invoiceDate: "2026-11-30", amount: 9446, taxAmount: 834, items: [{ name: "警備料金", amount: 9446 }], _warnings: ["振込先の具体的な口座情報および支払期限の記載なし。", "請求元の住所・登録番号・振込先欄は印字が薄いため要確認。"] });
  ok(AUTO.checkBillAuto(db, w1, "2026-12-05").ok, "振込先・住所・登録番号だけの注意では止めない");
  const w2 = doc("d_w2", "s_one", { supplier: "架空警備", invoiceDate: "2026-11-30", amount: 9446, taxAmount: 834, items: [{ name: "警備料金", amount: 9446 }], _warnings: ["金額の一部がかすれており要確認。"] });
  ok(!AUTO.checkBillAuto(db, w2, "2026-12-05").ok, "金額の読み取りの注意は要確認");
  // 会社名だけで照合した仕入先
  const byName = doc("d_name", "s_one", { supplier: "架空警備", invoiceDate: "2026-11-30", amount: 9446, items: [{ name: "警備料金", amount: 9446 }] });
  byName.extracted._inbox.supplierBy = "name";
  ok(!AUTO.checkBillAuto(db, byName, "2026-12-05").ok, "会社名だけの照合は要確認 (登録番号が同じなら登録できる)");
  byName.extracted.registrationNumber = "T2222222222222";
  ok(AUTO.checkBillAuto(db, byName, "2026-12-05").ok, "登録番号が仕入先と同じなら会社名の照合でも登録できる");
  // 仕入先なし・なりすまし・読み取りに自信のない明細
  ok(!AUTO.checkBillAuto(db, doc("d_none", undefined, { supplier: "見知らぬ商会", invoiceDate: "2026-11-30", amount: 100, items: [] }), "2026-12-05").ok, "仕入先が決まらなければ要確認");
  const sp = doc("d_sp", "s_one", { invoiceDate: "2026-11-30", amount: 9446, items: [{ name: "警備料金", amount: 9446 }] });
  sp.extracted._inbox.spoofed = "dmarc=fail";
  ok(!AUTO.checkBillAuto(db, sp, "2026-12-05").ok, "なりすましの可能性のあるメールは要確認");
  ok(!AUTO.checkBillAuto(db, doc("d_unc", "s_one", { invoiceDate: "2026-11-30", amount: 9446, items: [{ name: "警備料金", amount: 9446, uncertain: true }] }), "2026-12-05").ok, "読み取りに自信のない明細があれば要確認");
  // 二重の可能性
  db.purchases.push({ id: "p_old", number: "AP-1", supplierId: "s_mat", storeId: "hq", invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 11000, taxAmount: 1000, account: "襖材料", supplierInvoiceNo: "A-1", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at });
  c = AUTO.checkBillAuto(db, good, "2026-12-05");
  ok(!c.ok && c.reasons.some((r) => /二重|登録済み/.test(r)), "同じ請求書番号の仕入請求書があれば要確認");
  // 繰越: 支払の記録で説明できなければ要確認
  const carry = doc("d_carry", "s_one", { invoiceDate: "2026-11-30", amount: 19446, carryover: 10000, currentAmount: 9446, items: [{ name: "前回御請求額", amount: 10000 }, { name: "警備料金", amount: 9446 }] });
  c = AUTO.checkBillAuto(db, carry, "2026-12-05");
  ok(!c.ok && c.reasons.some((r) => /繰越/.test(r)), "支払の記録と合わない繰越は要確認");
  // チラシ計画の推定は要確認
  ok(AUTO.blockingWarnings(["振込先口座の詳細および支払期限の記載なし。"]).length === 0 && AUTO.blockingWarnings(["11月24日の品名は要確認です。"]).length === 1, "注意の振り分け");
}

section("4. 登録と支払依頼・承認も自動 (registerCheckedBill)");
{
  const db0 = makeDb();
  eq(AUTO.billAutoSettings(db0).approve, "auto", "支払の承認の既定は自動 (お客様のご指示 2026-12-18「■1」B)");
  db0.settings.push({ id: "bill_auto", value: { enabled: true, approve: "bulk" }, updatedBy: "u_admin", updatedAt: at });
  const d1 = doc("d1", "s_mat", { supplier: "架空建材", invoiceNumber: "B-1", invoiceDate: "2026-11-30", amount: 11000, taxAmount: 1000, items: [{ name: "襖紙", amount: 6000 }, { name: "ガムテープ", amount: 4000, storeName: "合志" }] });
  const d2 = doc("d2", "s_one", { supplier: "架空警備", invoiceNumber: "C-1", invoiceDate: "2026-11-30", amount: 9446, taxAmount: 834, items: [{ name: "警備料金", amount: 9446 }] });
  const d3 = doc("d3", "s_mat", { supplier: "架空建材", invoiceDate: "2026-11-30", amount: 5000, items: [{ name: "謎の部材", amount: 5000 }] });
  db0.documents.push(d1, d2, d3);
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  let r = await act(hqStaff, () => A_AUTO.registerReadyBillsNow(form({ returnTo: "/payables/inbox" })));
  let db = store.getDb();
  const p1 = db.purchases.find((p) => p.documentId === "d1");
  const p2 = db.purchases.find((p) => p.documentId === "d2");
  ok(p1 && p2 && !db.purchases.some((p) => p.documentId === "d3"), `条件を満たす 2 件だけを登録 (${r.msg ?? r.err})`);
  ok(p1?.status === "pending_approval" && p1.splits?.length === 2 && p1.registeredBy === "u_hq", "内訳つきで登録し、管理者へ支払依頼");
  ok(db.documents.find((d) => d.id === "d1").linkedId === p1?.id && db.documents.find((d) => d.id === "d3").status === "extracted", "登録した請求書は登録済み、要確認は残る");
  ok(/要確認/.test(r.msg ?? ""), "要確認の件数を知らせる");
  // 明細の店舗・科目を選んで保存 → 登録
  r = await act(hqStaff, () => A_AUTO.saveBillLines(form({ id: "d3", returnTo: "/payables/inbox", "ls.0": "nishi", "la.0": "消耗品費", register: "1" })));
  db = store.getDb();
  const p3 = db.purchases.find((p) => p.documentId === "d3");
  ok(p3 && p3.storeId === "nishi" && p3.account === "消耗品費", `決まらない明細の店舗・科目を選ぶと登録できる (${r.msg ?? r.err})`);
  ok(AW.readLineMemory(db)[AW.lineMemoryKey("s_mat", "謎の部材")]?.storeId === "nishi", "選んだ品名の店舗・科目を覚える");
  // まとめて承認 (管理者)
  const ids = db.approvals.filter((a) => a.type === "purchase" && a.status === "pending").map((a) => a.id);
  r = await act(admin, () => A_APR.bulkApprovePurchases(form({ approvalId: ids, returnTo: "/approvals?tab=mine" })));
  db = store.getDb();
  ok(ids.length === 3 && db.purchases.filter((p) => ["d1", "d2", "d3"].includes(p.documentId)).every((p) => p.status === "approved"), `管理者がまとめて承認 (${r.msg ?? r.err})`);
  // 店長・本部スタッフはまとめて承認できない
  r = await act(hqStaff, () => A_APR.bulkApprovePurchases(form({ approvalId: ids, returnTo: "/approvals" })));
  ok(Boolean(r.err), "管理者でなければまとめて承認できない");
  // 承認も自動の設定
  r = await act(hqStaff, () => A_AUTO.saveBillAutoSetting(form({ enabled: "1", approve: "auto", returnTo: "/payables/inbox" })));
  ok(Boolean(r.err), "自動登録の設定は管理者だけ");
  r = await act(admin, () => A_AUTO.saveBillAutoSetting(form({ enabled: "1", approve: "auto", returnTo: "/payables/inbox" })));
  eq(AUTO.billAutoSettings(store.getDb()).approve, "auto", "管理者が承認も自動に設定");
  await store.mutate((x) => {
    x.documents.push(doc("d4", "s_one", { supplier: "架空警備", invoiceNumber: "C-2", invoiceDate: "2026-12-10", amount: 1390, taxAmount: 126, items: [{ name: "モップ代", amount: 1390 }] }));
  });
  await store.mutate((x) => {
    const d = x.documents.find((y) => y.id === "d4");
    const c = AUTO.checkBillAuto(x, d, "2026-12-12");
    AUTO.registerCheckedBill(x, d, c, AUTO.SYSTEM_ACTOR, "2026-12-12T00:00:00.000Z", { approve: "auto", via: "auto" });
  });
  db = store.getDb();
  const p4 = db.purchases.find((p) => p.documentId === "d4");
  ok(p4?.status === "approved" && p4.registeredBy === "system" && db.approvals.some((a) => a.targetId === p4.id && a.status === "approved" && a.decidedBy === "system"), "条件を満たす請求書は承認も自動 (承認の記録は残る)");
}

section("5. 買掛一覧からの振り分けの行 (bill-rows.ts)");
{
  const db = makeDb();
  const plan = ROWS.planBillRows(db, [
    { code: "11", name: "架空建材", storeRaw: "本部", account: "襖材料" },
    { code: "11", name: "架空建材", storeRaw: "合志", account: "消耗品" },
    { code: "", name: "架空ポスティング", storeRaw: "本部按分", account: "広告宣伝費" },
    { code: "", name: "架空ポスティング", storeRaw: "西", account: "広告宣伝費" },
    { code: "", name: "架空ポスティング", storeRaw: "本部按分", account: "未払金" },
    { code: "99", name: "どこにもない商店", storeRaw: "本部", account: "畳材料" },
  ], PURCHASE_ACCOUNTS);
  const mat = plan.suppliers.find((x) => x.supplierId === "s_mat");
  eq(mat.rows.map((r) => `${r.storeId}|${r.account}`), ["hq|襖材料", "koshi|消耗品費"], "取引先コードで仕入先、「消耗品」は「消耗品費」");
  const post = plan.suppliers.find((x) => x.supplierId === "s_post");
  eq(post.rows.map((r) => `${r.storeId}|${r.account}|${r.alloc ? 1 : 0}`), ["hq|広告宣伝費|1", "nishi|広告宣伝費|0"], "「本部按分」は本部 + 按分の印 (未払金の行は除く)");
  eq(plan.unmatched, ["99 どこにもない商店"], "見つからない仕入先を知らせる");
  const txt = ROWS.parseBillRowsText(db, "架空建材, 本部, 襖材料\n架空ポスティング, 本部按分, 広告宣伝費\n架空建材, 火星, 襖材料", PURCHASE_ACCOUNTS);
  ok(txt.errors.length === 1 && txt.rows.get("s_post")[0].alloc === true, "画面の文 (仕入先, 店舗, 科目) を読む・分からない店舗は誤り");
  ok(/本部按分, 広告宣伝費/.test(ROWS.billRowsText(db)), "登録済みの行を文にする");
}

section("6. 経営管理: 内訳の店舗と広告宣伝費の扱い (ledger.ts・expense-class.ts)");
{
  eq([LED.purchaseMetricOf("広告宣伝費", "koshi"), LED.purchaseMetricOf("広告宣伝費", "hq"), LED.purchaseMetricOf("消耗品費", "koshi"), LED.purchaseMetricOf("襖材料", "nishi"), LED.purchaseMetricOf("リフォーム外注", "chuo")], ["own_expense", "common_pool", "common_pool", "material", "outsource"], "店舗を指定した広告宣伝費は店舗独自、本部按分は案分、消耗品は案分");
  eq([EC.defaultExpenseClass({ account: "広告宣伝費", storeId: "nishi" }).allocClass, EC.defaultExpenseClass({ account: "広告宣伝費", storeId: "hq" }).allocClass], ["store", "common"], "経費も同じ (店舗の広告 = 店舗独自経費)");
  const db = makeDb();
  db.purchases = [{ id: "p_ad", number: "AP-9", supplierId: "s_post", storeId: "hq", invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 44000, taxAmount: 4000, account: "広告宣伝費", splits: [{ storeId: "hq", account: "広告宣伝費", amount: 33000 }, { storeId: "nishi", account: "広告宣伝費", amount: 11000 }], status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at }];
  const rows = LED.baseLedger(db, "2026-11-01", "2026-11-30").filter((r) => r.source?.id === "p_ad");
  const by = Object.fromEntries(rows.map((r) => [`${r.storeId}|${r.metric}`, r.amount]));
  ok(by["hq|common_pool"] > 0 && by["nishi|own_expense"] > 0, `内訳ごとに元帳へ (本部按分 = 案分経費 / 西店 = 店舗独自経費) ${JSON.stringify(by)}`);
  eq((by["hq|common_pool"] ?? 0) + (by["nishi|own_expense"] ?? 0), 40000, "税抜の合計は請求書の税抜の金額");
}

section("7. 主な科目・材料マスタ・現場の案件・チラシの業者 (allocate.ts)");
{
  const db = makeDb();
  // 買掛一覧の割合: 本部の襖材料 90% (主な科目) と消耗品費 10%
  db.suppliers.push(sup("s_share", "架空襖材", { payProfile: { billRows: [{ storeId: "hq", account: "襖材料", share: 0.9 }, { storeId: "hq", account: "消耗品費", share: 0.1 }] } }));
  let a = AL.allocateBill(db, { supplierId: "s_share", amount: 5000, items: [{ name: "銘柄の書かれた品 A-12", amount: 4000 }, { name: "送料", amount: 1000 }] });
  ok(a.complete && a.lines[0].account === "襖材料" && /主な科目/.test(a.lines[0].accountWhy) && a.lines[1].account === "襖材料", `買掛一覧の 75% 以上の科目を主な科目に・送料は前の明細に合わせる ${JSON.stringify(a.lines.map((l) => [l.storeId, l.account, l.accountWhy]))}`);
  db.suppliers.push(sup("s_half", "架空半々", { payProfile: { billRows: [{ storeId: "hq", account: "襖材料", share: 0.6 }, { storeId: "hq", account: "消耗品費", share: 0.4 }] } }));
  a = AL.allocateBill(db, { supplierId: "s_half", amount: 4000, items: [{ name: "銘柄の書かれた品 A-12", amount: 4000 }] });
  ok(!a.complete && !a.lines[0].account, "主な科目が 75% に届かなければ決めない (要確認)");

  // 材料マスタの名前 (畳縁の銘柄) → 畳材料
  db.materials = [{ id: "mt1", kind: "heri", name: "架空ベリ（金）", active: true, createdAt: at, updatedAt: at }];
  db.suppliers.push(sup("s_tatami", "架空畳資材", { payProfile: { billRows: [{ storeId: "hq", account: "畳材料" }, { storeId: "hq", account: "消耗品費" }] } }));
  a = AL.allocateBill(db, { supplierId: "s_tatami", amount: 3000, items: [{ name: "架空ベリ 20m", amount: 3000 }] });
  ok(a.complete && a.lines[0].account === "畳材料" && /材料マスタ/.test(a.lines[0].accountWhy), `材料マスタの名前の品は畳材料 ${a.lines[0].accountWhy}`);

  // 現場名 → 案件の店舗
  db.customers = [{ id: "c1", name: "架空 一郎", type: "individual", storeId: "tamana", createdAt: at, updatedAt: at }];
  db.orders = [{ id: "o1", number: "O-1", customerId: "c1", storeId: "tamana", status: "in_progress", contractDate: "2026-11-10", createdAt: "2026-11-10T00:00:00.000Z", updatedAt: at }];
  db.suppliers.push(sup("s_site", "架空工務", { payProfile: { billRows: [{ storeId: "tamana", account: "リフォーム外注" }, { storeId: "koshi", account: "リフォーム外注" }] } }));
  a = AL.allocateBill(db, { supplierId: "s_site", amount: 50000, invoiceDate: "2026-11-30", items: [{ name: "内装工事", amount: 50000, siteName: "架空様邸" }] });
  ok(a.complete && a.lines[0].storeId === "tamana" && /現場/.test(a.lines[0].storeWhy), `現場名のお客様の案件の店舗 ${a.lines[0].storeWhy}`);
  eq(AL.storeOfSite(db, "架空様邸", "2027-12-30"), undefined, "180 日より前の案件は使わない");
  db.orders.push({ id: "o2", number: "O-2", customerId: "c1", storeId: "koshi", status: "in_progress", contractDate: "2026-11-12", createdAt: at, updatedAt: at });
  eq(AL.storeOfSite(db, "架空邸", "2026-11-30"), undefined, "同じ名字の案件が 2 つの店舗にあれば決めない");

  // チラシの業者 (年間チラシ計画の業者と同じ名前) は広告宣伝費
  db.settings.push({ id: "promo_vendors", value: { vendors: [{ id: "v1", name: "架空チラシ社", medium: "posting" }] }, updatedBy: "u_admin", updatedAt: at });
  db.suppliers.push(sup("s_flyer", "架空チラシ社", { payProfile: { billRows: [{ storeId: "chuo", account: "広告宣伝費" }, { storeId: "chuo", account: "消耗品費" }] } }));
  a = AL.allocateBill(db, { supplierId: "s_flyer", amount: 8000, invoiceDate: "2026-11-30", items: [{ name: "11月分 配布", amount: 8000 }] });
  ok(a.lines[0].account === "広告宣伝費" && a.lines[0].storeId === "hq", `チラシの業者の請求書は広告宣伝費・本部按分 ${JSON.stringify(a.lines[0])}`);

  // 買掛一覧の割合を計算する (月の仕入の合計)
  const plan = ROWS.planBillRows(db, [
    { code: "", name: "架空建材", storeRaw: "本部", account: "襖材料", months: { "2026-10": { bill: 900 }, "2026-11": { bill: 900 } } },
    { code: "", name: "架空建材", storeRaw: "合志", account: "消耗品", months: { "2026-11": { bill: 200 } } },
  ], PURCHASE_ACCOUNTS);
  eq(plan.suppliers.find((x) => x.supplierId === "s_mat").rows.map((r) => r.share), [0.9, 0.1], "買掛一覧の仕入の割合を行に残す");
}

section("8. 人が直した内容を覚える・発注番号だけで振り分け・税理士への資料 (お客様のご指示 2026-12-18)");
{
  const db = makeDb();
  // 内訳を 1 つに直した → すべての明細をその店舗・科目で覚える
  let alloc = AL.allocateBill(db, { supplierId: "s_free", amount: 3000, items: [{ name: "部材A", amount: 1000 }, { name: "部材B", amount: 2000 }, { name: "送料", amount: 0 }] });
  ok(!alloc.complete, "はじめは決まらない");
  let n = LL.learnFromSplits(db, alloc, "s_free", [{ storeId: "koshi", account: "消耗品費", amount: 3000 }], "u_admin", at);
  eq(n, 2, "直した内訳 (1 つ) の店舗・科目を明細ごとに覚える (送料・金額のない行は覚えない)");
  alloc = AL.allocateBill(db, { supplierId: "s_free", amount: 3000, items: [{ name: "部材A", amount: 1000 }, { name: "部材B", amount: 2000 }] });
  ok(alloc.complete && alloc.splits[0].storeId === "koshi" && alloc.lines.every((l) => l.storeWhy === "前に選んだ店舗"), "次の請求書から自動で同じ振り分け");
  // 内訳が 2 つ: 自動のまま残った明細は覚えず、直された明細だけ残りの内訳で覚える
  alloc = AL.allocateBill(db, { supplierId: "s_mat", amount: 5000, items: [{ name: "襖紙", amount: 3000 }, { name: "謎の部材2", amount: 2000 }] });
  n = LL.learnFromSplits(db, alloc, "s_mat", [{ storeId: "hq", account: "襖材料", amount: 3000 }, { storeId: "nishi", account: "消耗品費", amount: 2000 }], "u_admin", at);
  eq(n, 1, "自動の振り分けが内訳に残る明細は覚えない");
  eq(AW.readLineMemory(db)[AW.lineMemoryKey("s_mat", "謎の部材2")]?.storeId, "nishi", "直された明細は残りの内訳 (西店 消耗品費) で覚える");
  // 内訳から明細が決められなければ覚えない
  alloc = AL.allocateBill(db, { supplierId: "s_mat", amount: 5000, items: [{ name: "謎X", amount: 3000 }, { name: "謎Y", amount: 2000 }] });
  n = LL.learnFromSplits(db, alloc, "s_mat", [{ storeId: "koshi", account: "消耗品費", amount: 3000 }, { storeId: "nishi", account: "消耗品費", amount: 2000 }], "u_admin", at);
  eq(n, 0, "どの明細がどの内訳か分からなければ覚えない");

  // 何行かある発注書: 品名の一部・数量 × 単価で発注書の行を決める (発注番号だけで区分が決まる)
  db.purchaseOrders = [{ id: "po1", number: "PO-2026-0101", supplierId: "s_mat", storeId: "tamana", status: "sent", orderIds: [], lines: [{ id: "a", name: "襖紙 のぞみ 177", qty: 4, unitPrice: 2500, itemCategory: "fusuma" }, { id: "b", name: "ロールスクリーン", qty: 1, unitPrice: 30000, itemCategory: "curtain" }] }];
  let hit = LEARN.itemFromPo(db, "s_mat", { name: "のぞみ177", poNumber: "PO-2026-0101" });
  ok(hit.storeId === "tamana" && hit.account === "襖材料", `品名の一部が同じ行の区分 (${JSON.stringify(hit)})`);
  hit = LEARN.itemFromPo(db, "s_mat", { name: "特注品", poNumber: "PO-2026-0101", qty: 1, unitPrice: 30000 });
  ok(hit.account === "カーテン材料", "品名が違っても数量と単価が同じ行の区分");
  hit = LEARN.itemFromPo(db, "s_mat", { name: "特注品", poNumber: "PO-2026-0101" });
  ok(hit.storeId === "tamana" && !hit.account, "行が決まらなくても発注した店舗は決まる");

  // 税理士への資料: 広告宣伝費の内訳・買掛一覧の 本部按分 / 店舗独自
  db.purchases = [{ id: "p_ad2", number: "AP-20", supplierId: "s_post", storeId: "hq", invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 30000, taxAmount: 0, account: "広告宣伝費", splits: [{ storeId: "hq", account: "広告宣伝費", amount: 20000 }, { storeId: "nishi", account: "広告宣伝費", amount: 10000 }], status: "approved", source: "ocr", registeredBy: "u_admin", createdAt: at, updatedAt: at }];
  db.expenses = [{ id: "e1", number: "EX-1", storeId: "koshi", submittedBy: "u_admin", date: "2026-11-15", vendor: "架空広告", amount: 5000, taxAmount: 454, account: "広告宣伝費", paymentMethod: "card", description: "ネット広告", status: "approved", source: "manual", createdAt: at, updatedAt: at }];
  const c = { month: "2026-11", inScope: () => true, canViewPurchase: () => true };
  const sheet = SH.adSplitSheet(db, c);
  const cells = sheet.rows.map((r) => r.map((x) => (x && typeof x === "object" ? x.v : x)));
  const line = cells.find((r) => r[0] === "架空ポスティング");
  ok(line && line[1] === 20000 && line.includes(10000) && line[line.length - 1] === 30000, `仕入先ごとに本部按分 20,000 と 西 独自 10,000 (${JSON.stringify(line)})`);
  ok(cells.some((r) => r[0] === "架空広告" && r.includes(5000)), "経費の広告宣伝費 (合志 独自) も入る");
  const ap = APS.apFormSheets(db, c);
  const labels = ap[0].rows.map((r) => (r[0] && typeof r[0] === "object" ? r[0].v : r[0]));
  ok(labels.some((v) => /広告宣伝費 \(本部按分\)/.test(String(v))) && labels.some((v) => /広告宣伝費 \(西 独自\)/.test(String(v))), `買掛一覧の集計は 本部按分 と 店舗独自 を分ける (${labels.filter((v) => /広告/.test(String(v))).join(" / ")})`);
  const detailStores = ap[1].rows.map((r) => (r[2] && typeof r[2] === "object" ? r[2].v : r[2]));
  ok(detailStores.includes("本部按分") && detailStores.includes("西"), "買掛一覧の明細の店舗の欄も 本部按分 / 西");
}

section("仕入先のいつもの勘定科目 (はじめての請求書の初期値)");
{
  const db = makeDb();
  db.suppliers.push(sup("s_tel", "架空通信", { category: "通信費", payMethod: "debit" }), sup("s_plain", "架空商店", { category: "仕入高" }), sup("s_text", "架空工務", { category: "畳表 / クロス工事" }));
  eq(LEARN.supplierUsualAccount(db.suppliers.find((s) => s.id === "s_tel")), "通信費", "いつもの勘定科目を返す");
  eq([LEARN.supplierUsualAccount(db.suppliers.find((s) => s.id === "s_plain")), LEARN.supplierUsualAccount(db.suppliers.find((s) => s.id === "s_text"))], [undefined, undefined], "仕入高・取扱品目の文章は使わない");
  let a = AL.allocateBill(db, { supplierId: "s_tel", amount: 13388, addressee: "株式会社一畳屋 本部 御中", items: [{ name: "フリーダイヤル通話料", amount: 11168 }] });
  ok(a.complete && a.lines[0].account === "通信費" && a.lines[0].accountWhy === "仕入先のいつもの勘定科目", `はじめての請求書は いつもの勘定科目 (${a.lines[0].account} / ${a.lines[0].accountWhy})`);
  db.purchases = [{ id: "p_tel", number: "AP-30", supplierId: "s_tel", storeId: "hq", invoiceDate: "2026-11-18", dueDate: "2026-11-30", amount: 17761, taxAmount: 1614, account: "雑費", status: "paid", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at }];
  a = AL.allocateBill(db, { supplierId: "s_tel", amount: 13388, addressee: "株式会社一畳屋 本部 御中", items: [{ name: "フリーダイヤル通話料", amount: 11168 }] });
  eq(a.lines[0].account, "雑費", "前の請求書があれば前回の科目が先");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
