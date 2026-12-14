/**
 * 前回の繰越を含む仕入先の請求書・宛名の店舗・請求日の訂正・早めの個別の振込 (お客様のご要望 2026-12-13「■1」「■2」「■7」) のテスト
 *   node scripts/tests/finance/carryover.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-carryover-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "carryover-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-carryover",
  CRON_SECRET: "test-cron-carryover",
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
const BC = await imp("lib/payables/bill-carry.ts");
const CO = await imp("lib/payables/carryover.ts");
const EP = await imp("lib/payables/early-pay.ts");
const LEARN = await imp("lib/bills/learn.ts");
const INBOX = await imp("lib/bills/inbox.ts");
const PF = await imp("lib/data-fix/purchase-fields.ts");
const OPEN = await imp("lib/payables/opening.ts");
const A_PUR = await imp("lib/actions/purchases.ts");
const { toDateKey } = await imp("lib/format.ts");

const at = "2026-11-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const stores = [
  { id: "koshi", code: "KS", name: "合志店", shortName: "合志", kind: "store", color: "#14a39a", address: "", phone: "" },
  { id: "tamana", code: "TM", name: "玉名店", shortName: "玉名", kind: "store", color: "#3340b8", address: "", phone: "" },
  { id: "nishi", code: "NS", name: "西店", shortName: "西", kind: "store", color: "#aa3300", address: "", phone: "" },
  { id: "hq", code: "HQ", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#555555", address: "", phone: "" },
];
const pur = (id, extra) => ({ id, number: id.toUpperCase(), supplierId: "s1", storeId: "koshi", invoiceDate: "2026-10-31", dueDate: "2026-11-30", amount: 1000, taxAmount: 0, account: "仕入高", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at, ...extra });
const line = (id, date, amount, description, extra = {}) => ({ id, accountId: "acc1", date, dir: "out", amount, description, seq: 1, fp: id, importId: "imp1", ...extra });
const batch = (id, date, rows) => ({ id: `bulk_transfer:${id}`, value: { id, no: id.toUpperCase(), month: date.slice(0, 7), date, rows, count: rows.length, total: rows.reduce((a, r) => a + r.amount, 0), by: "u_admin", at: `${date}T00:00:00.000Z`, outputs: [], paid: { date, by: "u_admin", at }, statement: { file: "x.pdf", pay: 0, feeOurs: 0, feeTheirs: 0, recordedBy: "u_admin", recordedAt: at } }, updatedAt: at });
const row = (supplierId, pay, purchaseIds = []) => ({ supplierId, name: supplierId, purchaseIds, invoiced: pay, offset: 0, add: 0, adjustIds: [], fee: 0, feeBearer: "theirs", amount: pay, bank: {}, books: [], pay });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = stores;
  db.users = [admin];
  db.suppliers = [
    { id: "s1", name: "株式会社 深山商店", kana: "ミヤマシヨウテン", category: "", paymentTerms: "月末締め 翌々月末払い", closingDay: 31, payMonthOffset: 2, payDay: 31, payMethod: "bulk_transfer" },
    { id: "s2", name: "浦野商店", kana: "ウラノシヨウテン", category: "", paymentTerms: "月末締め 翌月末払い", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer" },
    { id: "s3", name: "インテリア拓光", kana: "インテリアタクコウ", category: "", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer" },
  ];
  return db;
}

section("1. 請求書の繰越の内訳 (bill-carry.ts)");
{
  const c = BC.billCarry({ amount: 3000000, carryover: 2000000, currentAmount: 1000000 });
  eq([c.total, c.carryover, c.current, c.warnings.length], [3000000, 2000000, 1000000, 0], "今回御請求額 = 繰越 + 当月分");
  const c2 = BC.billCarry({ amount: 3300, carryover: 1100, subtotal: 2000, taxAmount: 200 });
  eq([c2.current, c2.currentTax], [2200, 200], "当月分が書かれていなければ 小計 + 消費税");
  ok(BC.billCarry({ amount: 9999, carryover: 1000, currentAmount: 2000 }).warnings.length > 0, "合計が合わなければ注意");
  ok(BC.billCarry({ amount: 1000, carryover: 500, currentAmount: 500, previousBilled: 900, receivedAmount: 300 }).warnings.some((w) => /繰越/.test(w)), "前回請求額 − ご入金額 ≠ 繰越なら注意");
  eq(BC.billCarry({ amount: 1000 }), undefined, "繰越がなければ undefined");
  eq(["前回御請求額", "繰越金額", "御入金額", "畳表 きずな"].map(BC.isCarryLine), [true, true, true, false], "繰越・入金の行を明細から外す");
}

section("2. 繰越の照合 (carryover.ts)");
{
  eq([CO.prevCloseOf("2026-11-30", 31), CO.prevCloseOf("2026-01-20", 20), CO.prevCloseOf("2026-03-31", 31)], ["2026-10-31", "2025-12-20", "2026-02-28"], "前回の締め日");
  const db = makeDb();
  // 翌々月払い: 9 月分はシステムで未払い、10 月分は 12/1 の総合振込で払った (システムに請求書なし)
  db.purchases = [pur("p9", { invoiceDate: "2026-09-30", dueDate: "2026-11-30", amount: 400000 })];
  db.settings.push(batch("b1", "2026-12-01", [row("s1", 300000)]));
  let ch = CO.carryoverCheck(db, { supplierId: "s1", closeDate: "2026-11-30", carryover: 1000000, today: "2026-12-13" });
  eq([ch.openTotal, ch.paidAfterTotal, ch.unregistered, ch.status, ch.dueDate], [400000, 300000, 300000, "open", "2026-12-31"], "繰越 − システムの未払い − 締め日のあとの支払 = 残り (支払日は前回の締めの支払サイト)");
  eq([CO.closeOnOrBefore("2026-12-01", 31), CO.closeOnOrBefore("2026-11-30", 31), CO.closeOnOrBefore("2026-12-05", 20), CO.closeOnOrBefore("2026-12-20", 20)], ["2026-11-30", "2026-11-30", "2026-11-20", "2026-12-20"], "請求日以前でいちばん近い締め日");
  const issued = CO.carryoverCheck(db, { supplierId: "s1", closeDate: "2026-12-01", carryover: 1000000, today: "2026-12-13" });
  eq([issued.closeDate, issued.paidAfterTotal, issued.unregistered], ["2026-11-30", 300000, 300000], "発行日が締め日の翌日 (12/1) の請求書も、12/1 の支払を締め日のあとの支払として数える");
  // 支払に結び付いた仕入請求書の分は数えない
  db.settings = [batch("b1", "2026-12-01", [row("s1", 700000, ["p9"])])];
  db.purchases[0] = { ...db.purchases[0], status: "paid", paidAt: "2026-12-01" };
  ch = CO.carryoverCheck(db, { supplierId: "s1", closeDate: "2026-11-30", carryover: 1000000, today: "2026-12-13" });
  eq([ch.openTotal, ch.paidAfterTotal, ch.unregistered], [400000, 300000, 300000], "締め日のあとに払った請求書は未払いに数え、振込は請求書に結び付いていない分だけ");
  // 全部払い済み (翌月払いの仕入先が 11/30 の支払を 12/1 に)
  const db2 = makeDb();
  db2.settings.push(batch("b2", "2026-12-01", [row("s2", 2724645)]));
  ch = CO.carryoverCheck(db2, { supplierId: "s2", closeDate: "2026-11-30", carryover: 2724645, today: "2026-12-13" });
  eq([ch.unregistered, ch.status], [0, "paid"], "締め日のあとの支払で全部払っていれば支払予定に入れない (二重払いを防ぐ)");
  ch = CO.carryoverCheck(db2, { supplierId: "s2", closeDate: "2026-11-30", carryover: 2000000, today: "2026-12-13" });
  eq(ch.status, "over", "支払のほうが多ければ知らせる");
  // 個別の振込 (未照合の銀行の明細) と内訳の分からない総合振込
  const db3 = makeDb();
  db3.settings.push({ id: "bank_lines:acc1:2026-12", value: { lines: [line("l1", "2026-12-01", 31944, "IBｳﾗﾉｼﾖｳﾃﾝ"), line("l2", "2026-12-01", 9859249, "送金 ﾌﾘｺﾐﾌﾞﾝ"), line("l3", "2026-12-01", 440, "ﾃｽｳﾘﾖｳ")] }, updatedAt: at });
  ch = CO.carryoverCheck(db3, { supplierId: "s2", closeDate: "2026-11-30", carryover: 50000, today: "2026-12-13" });
  eq([ch.paidAfterTotal, ch.unregistered, ch.status, ch.unknownBulk.length], [31944, 18056, "unknown", 1], "IB の個別の振込を名前で見つけ、内訳の分からない総合振込があれば確かめる");
  ok(ch.notes.some((n) => /照合/.test(n)) && ch.notes.some((n) => /総合振込送信データ一覧/.test(n)), "照合・明細の取込を案内");
  ok(ch.notes.some((n) => /12\-01|2026-12-01/.test(n)) || ch.bankUntil === "2026-12-01", "取り込んだ明細の最後の日");
  ok(ch.notes.some((n) => /までしか取り込まれていません/.test(n)), "明細が古ければ知らせる");
  // ほかの仕入先の行は数えない
  ch = CO.carryoverCheck(db3, { supplierId: "s1", closeDate: "2026-11-30", carryover: 50000, today: "2026-12-13" });
  eq(ch.paidAfterTotal, 0, "名前の違う出金は数えない");
}

section("3. 宛名の店舗 (learn.ts)・仕入先の名前 (inbox.ts)");
{
  eq(["株式会社一畳屋 合志店 御中", "(株)一畳屋(玉名店)様", "一畳屋 西店 様", "株式会社 一畳屋 御中", "熊本県合志市栄3415-11 株式会社一畳屋 御中", ""].map((a) => LEARN.storeOfAddressee(stores, a) ?? null), ["koshi", "tamana", "nishi", null, null, null], "宛名の店舗名 (住所の「合志」では決めない)");
  ok(INBOX.nameScore("総合インテリアの拓光", "インテリア拓光") >= 0.6, "「の」の有無が違う会社名も同じ仕入先とみなす");
}

section("4. 仕入請求書の登録で繰越の未払いを支払予定に入れる (createPurchase)");
{
  const db0 = makeDb();
  db0.purchases = [pur("p9", { invoiceDate: "2026-09-30", dueDate: "2026-11-30", amount: 400000 })];
  db0.settings.push(batch("b1", "2026-12-01", [row("s1", 300000)]));
  await store.mutate((x) => {
    for (const k of Object.keys(db0)) x[k] = db0[k];
  });
  const base = { supplierId: "s1", storeId: "koshi", invoiceDate: "2026-11-30", dueDate: "2027-01-31", amount: 250000, taxAmount: 22727, account: "仕入高", intent: "save", supplierInvoiceNo: "INV-11", carryover: 1000000 };
  let r = await act(admin, () => A_PUR.createPurchase(form({ ...base, carryReg: "1" })));
  const db = store.getDb();
  const cf = db.purchases.find((p) => p.id === CO.carryPurchaseId("s1", "2026-11-30"));
  const main = db.purchases.find((p) => p.supplierInvoiceNo === "INV-11");
  ok(main && main.amount === 250000, `当月分で登録 (${r.msg ?? r.err})`);
  ok(cf && cf.amount === 300000 && cf.dueDate === "2026-12-31" && OPEN.isOpeningPurchase(cf) && cf.status === "received", "繰越のうち未払いの分を「前月までの繰越」として支払予定に (仕入の計上には数えない)");
  ok(/前月までの繰越/.test(r.msg ?? ""), "登録の知らせに書く");
  ok(cf?.invoiceDate === "2026-11-30", "繰越の請求日は締め日");
  ok(db.auditLogs.some((a) => a.entityId === cf?.id && /前月までの繰越/.test(a.summary)), "変更履歴");
  // 同じ請求書をもう一度 (番号違い) 登録しても繰越は 2 つにならない
  r = await act(admin, () => A_PUR.createPurchase(form({ ...base, supplierInvoiceNo: "INV-11b", confirmSame: "1", carryReg: "1" })));
  eq(store.getDb().purchases.filter((p) => CO.isCarryPurchase(p)).length, 1, "繰越は仕入先 × 締めごとに 1 つ");
  // チェックしなければ登録しない
  const before = store.getDb().purchases.length;
  r = await act(admin, () => A_PUR.createPurchase(form({ ...base, supplierId: "s2", supplierInvoiceNo: "INV-X", carryover: 5000 })));
  eq(store.getDb().purchases.length, before + 1, "チェックしなければ当月分だけ");
  ok(!store.getDb().purchases.some((p) => p.id === CO.carryPurchaseId("s2", "2026-11-30")), "繰越を入れない");
}

section("5. 請求日・店舗の訂正 (data-fix purchase-fields)");
{
  const db = makeDb();
  db.purchases = [pur("ap1", { status: "received", storeId: "hq", invoiceDate: "2026-12-12", dueDate: "2027-01-12", supplierId: "s2" }), pur("ap2", { status: "paid" })];
  db.documents = [{ id: "d1", linkedId: "ap1", storeId: "hq" }];
  let plans = PF.planPurchaseFields(db, [{ purchase: "AP1", invoiceDate: "2026-11-26", storeId: "koshi", reason: "請求書の日付と宛名の店舗" }]);
  eq([plans[0].problems, plans[0].changes.dueDate?.after, plans[0].changes.invoiceDate?.after, plans[0].changes.storeId?.after], [[], "2026-12-31", "2026-11-26", "koshi"], "番号で探し、支払期限は支払サイトで計算し直す");
  plans = PF.planPurchaseFields(db, [{ purchase: "AP2", invoiceDate: "2026-11-26", reason: "x" }, { purchase: "AP1", storeId: "zzz", reason: "" }]);
  ok(plans[0].problems.length && plans[1].problems.length >= 2, "支払済み・知らない店舗・理由なしは断る");
  const out = PF.applyPurchaseFields(db, { id: "system" }, [{ purchase: "AP1", invoiceDate: "2026-11-26", storeId: "koshi", reason: "請求書の日付と宛名の店舗" }], at);
  ok(db.purchases[0].invoiceDate === "2026-11-26" && db.purchases[0].storeId === "koshi" && db.documents[0].storeId === "koshi" && /2026-12-12 → 2026-11-26/.test(out[0]), "訂正して取込書類の店舗もそろえる");
  ok(db.auditLogs.at(-1)?.changes?.length === 3, "変更履歴に前後");
  eq(PF.applyPurchaseFields(db, { id: "system" }, [{ purchase: "AP1", invoiceDate: "2026-11-26", storeId: "koshi", reason: "x" }], at), ["AP1: 変更なし"], "2 回目は何もしない");
}

section("6. 早めに個別に振り込んだ請求書 (early-pay.ts)");
{
  const db = makeDb();
  db.settings.push({ id: "bank_lines:acc1:2026-12", value: { lines: [line("l1", "2026-12-05", 50000, "IBｳﾗﾉｼﾖｳﾃﾝ"), line("l2", "2026-12-05", 9000, "IBﾍﾞﾂｶｲｼﾔ"), line("l3", "2026-12-06", 50000, "IBｳﾗﾉｼﾖｳﾃﾝ", { match: { refs: [] } })] }, updatedAt: at });
  const w = EP.earlyPayWarnings(db, [{ supplierId: "s2", name: "浦野商店", invoices: [{ invoiceDate: "2026-11-30" }] }], "2026-12-13");
  eq([w.bankUntil, w.stale, w.suppliers.length, w.suppliers[0]?.lines.length], ["2026-12-06", true, 1, 1], "未照合の個別の振込を知らせる (照合済み・ほかの名前は除く)・明細が古い");
  eq(EP.earlyPayWarnings(db, [{ supplierId: "s2", name: "浦野商店", invoices: [{ invoiceDate: "2026-12-10" }] }], "2026-12-07").suppliers.length, 0, "請求日より前の出金は数えない");
}
section("7. 店舗ごとに分かれた請求書・繰越だけの請求書 (お客様のご連絡 2026-12-14「■1」)");
{
  const W = await imp("lib/payables/carry-only.ts");
  const bill = (id, storeName, total, carry, no, extra = {}) => ({
    id, kind: "supplier_invoice", fileName: `${id}.pdf`, uploadedBy: "u_admin", uploadedAt: at, storeId: "hq", status: "extracted",
    extracted: { supplier: "浦野商店", invoiceNumber: no, invoiceDate: "2026-11-30", amount: total, carryover: carry, currentAmount: total - carry, previousBilled: carry, addressee: `株式会社一畳屋${storeName} 御中`, items: [], ...(extra.ex ?? {}) },
    ...extra.doc,
  });
  const ai = { invoiceNumber: "Z-4", invoiceDate: "2026-11-30", amount: 61000, carryover: 61000, currentAmount: 0, previousBilled: 61000, addressee: "株式会社一畳屋玉名店 御中" };
  const mk = () => {
    const db = makeDb();
    db.documents = [
      bill("d_k", "合志店", 91000, 21000, "Z-1"),
      bill("d_n", "西店", 15000, 11000, "Z-2"),
      bill("d_n2", "西店", 15000, 11000, "Z-2"), // 同じ請求書を 2 回取り込んだ
      // 書類取込の画面で修正を保存し、繰越の項目が落ちた請求書 (_ai から戻す)
      { ...bill("d_t", "玉名店", 61000, 61000, "Z-4"), status: "confirmed", linkedType: "purchase", linkedId: "apx", extracted: { supplier: "浦野商店", invoiceNumber: "Z-4", invoiceDate: "2026-11-30", amount: 61000, items: [], _ai: ai, _edited: { at, by: "u_admin" } } },
    ];
    db.purchases = [pur("apx", { supplierId: "s2", storeId: "hq", invoiceDate: "2026-11-30", dueDate: "2026-12-31", amount: 61000, documentId: "d_t" })];
    db.settings.push(batch("b7", "2026-12-01", [row("s2", 93000)]));
    return db;
  };
  const db = mk();
  const c1 = CO.carryoverCheck(db, { supplierId: "s2", closeDate: "2026-11-30", carryover: 21000, today: "2026-12-15", documentId: "d_k" });
  eq([c1.own, c1.siblings.length, c1.carryover, c1.paidAfterTotal, c1.unregistered, c1.status], [21000, 2, 93000, 93000, 0, "paid"], "同じ仕入先・同じ締めの請求書の繰越を合計して、1 回の総合振込と照合 (二重に取り込んだ請求書は 1 回)");
  eq(CO.carryIncluded(db, db.purchases[0])?.current, 0, "繰越だけの請求書を登録した仕入請求書を見つける (修正で落ちた項目は AI の読み取りから)");
  const plan = W.planWithdraw(db, "APX", "2026-12-15");
  eq([plan.problem, plan.addresseeStore, plan.check?.unregistered], [undefined, "tamana", 0], "取り下げてよい (総合振込で支払済み)・宛名の店舗");
  const r = W.withdrawCarryPurchase(db, "system", "APX", "2026-12-15", at);
  ok(db.purchases[0].status === "rejected" && db.purchases[0].storeId === "tamana" && /93,000/.test(r.reason), "取り下げ = 支払却下・店舗を宛名に・理由に支払");
  eq(W.planWithdraw(db, "APX", "2026-12-15").problem, "取り下げ済みです", "2 回目は何もしない");
  const c2 = CO.carryoverCheck(db, { supplierId: "s2", closeDate: "2026-11-30", carryover: 21000, today: "2026-12-15", documentId: "d_k" });
  eq([c2.carryover, c2.unregistered], [93000, 0], "取り下げたあとも、ほかの店舗の請求書の照合に数える");
  // 支払で説明できない繰越は取り下げない
  const db2 = mk();
  db2.settings = [];
  ok(/説明できません/.test(W.planWithdraw(db2, "APX", "2026-12-15").problem ?? ""), "支払の記録がなければ取り下げない");
  const db3 = mk();
  db3.documents = db3.documents.slice(0, 1);
  const c3 = CO.carryoverCheck(db3, { supplierId: "s2", closeDate: "2026-11-30", carryover: 21000, today: "2026-12-15", documentId: "d_k" });
  ok(c3.status === "over" && c3.notes.some((n) => /取り込んでいない店舗の請求書/.test(n)), "ほかの店舗の請求書がまだなら、そのことを知らせる");

  // 画面の処理
  const dbx = mk();
  dbx.purchases = [];
  dbx.documents[3] = { ...dbx.documents[3], status: "extracted", linkedType: undefined, linkedId: undefined };
  await store.mutate((x) => {
    for (const k of Object.keys(dbx)) x[k] = dbx[k];
  });
  const base = { supplierId: "s2", storeId: "tamana", invoiceDate: "2026-11-30", dueDate: "2026-12-31", account: "仕入高", intent: "submit", documentId: "d_t", taxAmount: 0 };
  let res = await act(admin, () => A_PUR.createPurchase(form({ ...base, amount: 61000, supplierInvoiceNo: "Z-4" })));
  ok(/繰越/.test(res.err ?? "") && !store.getDb().purchases.length, `繰越だけの請求書は仕入請求書に登録しない (${res.err})`);
  res = await act(admin, () => A_PUR.createPurchase(form({ ...base, documentId: "d_k", amount: 91000, supplierInvoiceNo: "Z-1" })));
  ok(/当月分 ¥70,000/.test(res.err ?? ""), "繰越を含む額のままの登録も断る");
  res = await act(admin, () => A_PUR.settleCarryOnlyBill(form(base)));
  const d = store.getDb().documents.find((x) => x.id === "d_t");
  ok(d.status === "discarded" && !store.getDb().purchases.length && /93,000/.test(res.msg ?? ""), `「繰越だけの請求書として処理する」= 仕入請求書を作らずに処理済み (${res.msg})`);
  res = await act(admin, () => A_PUR.createPurchase(form({ ...base, documentId: "d_k", amount: 70000, supplierInvoiceNo: "Z-1", storeId: "koshi" })));
  ok(store.getDb().purchases.some((p) => p.amount === 70000 && p.status === "approved"), `当月分は登録できる (${res.msg ?? res.err})`);
  // 未払いの残りがあれば、その額だけを「前月までの繰越」に
  const dby = mk();
  dby.purchases = [];
  dby.documents[3] = { ...dby.documents[3], status: "extracted", linkedType: undefined, linkedId: undefined };
  dby.settings = [batch("b8", "2026-12-01", [row("s2", 80000)])];
  await store.mutate((x) => {
    for (const k of Object.keys(dby)) x[k] = dby[k];
  });
  res = await act(admin, () => A_PUR.settleCarryOnlyBill(form(base)));
  ok(/13,000/.test(res.err ?? ""), "残りがあるときは支払予定に入れる確かめが要る");
  res = await act(admin, () => A_PUR.settleCarryOnlyBill(form({ ...base, carryReg: "1" })));
  const cf = store.getDb().purchases[0];
  ok(cf?.amount === 13000 && CO.isCarryPurchase(cf) && cf.storeId === "tamana" && store.getDb().documents.find((x) => x.id === "d_t").linkedId === cf.id, `未払いの残りだけを登録 (${res.msg ?? res.err})`);
}
fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n✗ ${fails.length} 件失敗 (成功 ${pass})\n  - ${fails.join("\n  - ")}` : `\n✓ すべて成功 (${pass})`);
process.exit(fails.length ? 1 : 0);
