/**
 * 振込のときに差し引かれた額の消込 (回収値引 = 振込手数料・会費 = 安全協力会費など。お客様のご指示 2026-12-07。src/lib/payment-deduction.ts) と
 * タイムズペイの振込明細 (取引ごとの 手数料・支払金額・お振込日) の入金 (振込) の記録・銀行の明細からの明細どおりの消込のテスト
 *   node scripts/tests/finance/deductions.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-deductions-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "deductions-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-deductions",
  CRON_SECRET: "test-cron-deductions",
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
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const D = await imp("lib/payment-deduction.ts");
const PAY = await imp("lib/payments.ts");
const ACC = await imp("lib/accounting.ts");
const TS = await imp("lib/transfer-slips.ts");
const ARM = await imp("lib/ar-monthly.ts");
const ARL = await imp("lib/ar-ledger.ts");
const RC = await imp("lib/receipts.ts");
const DEP = await imp("lib/accountant/deposits.ts");
const M = await imp("lib/bank/match.ts");
const BA = await imp("lib/bank/apply.ts");
const BL = await imp("lib/bank/lines.ts");
const CP = await imp("lib/cashless/parse.ts");
const CM = await imp("lib/cashless/model.ts");
const CX = await imp("lib/cashless/match.ts");
const OPS = await imp("lib/cashless/ops.ts");
const SET = await imp("lib/settlements.ts");
const SR = await imp("lib/statements/read.ts");
const A_INV = await imp("lib/actions/invoices.ts");
const A_BILL = await imp("lib/actions/billing.ts");

const at = "2026-09-01T00:00:00.000Z";
const now = "2026-11-20T01:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: "", role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const st = (id, name, kind = "store") => ({ id, code: id, name, shortName: name, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const cu = (id, name, kana, o = {}) => ({ id, code: id, name, kana, type: "corporate", storeId: "koshi", phone: "", email: "", postalCode: "", address: "", tags: [], notes: "", contacts: [], createdAt: at, updatedAt: at, ...o });
const inv = (id, customerId, total, issueDate, o = {}) => ({ id, number: `INV-${id}`, storeId: "koshi", customerId, status: "issued", title: "畳表替え", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: 0, issueDate, dueDate: "2099-12-31", items: [], createdAt: at, updatedAt: at, ...o });

function baseDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店"), st("hq", "本部", "hq")];
  db.users = [admin, mgr];
  db.customers = [cu("c1", "あおば建設", "アオバケンセツ", { billingTerms: { batch: false, duesRate: 0.5 } }), cu("c2", "そよ風工務店", "ソヨカゼコウムテン")];
  db.invoices = [inv("i1", "c1", 110000, "2026-10-05"), inv("i2", "c1", 55000, "2026-10-06"), inv("i3", "c2", 33000, "2026-10-07"), inv("i4", "c2", 22500, "2026-10-08")];
  return db;
}
async function reset(db = baseDb()) {
  await store.mutate((x) => {
    for (const k of Object.keys(db)) x[k] = db[k];
  });
}
const db = () => store.getDb();

section("1. 計算の部品 (率・会費の候補・請求書への割り当て)");
{
  eq([D.duesRateOf("0.5%"), D.duesRateOf("０．５"), D.duesRateOf(3), D.duesRateOf("0"), D.duesRateOf(11), D.duesRateOf("abc"), D.duesRateOf(1.234)], [0.5, 0.5, 3, undefined, undefined, undefined, 1.23], "会費の率: 0 より大きく 10 以下・小数 2 桁");
  eq(D.duesCandidates(110000, 0.5), [550], "請求額 × 率 (割り切れるときは 1 つ)");
  eq(D.duesCandidates(33333, 0.5), [166, 167], "端数は 切り捨て・四捨五入・切り上げ (同じ額は 1 つ)");
  eq(D.assignDeductions([{ invoiceId: "a", remaining: 1000, alloc: 600 }, { invoiceId: "b", remaining: 500, alloc: 300 }], { collect_discount: 440, dues: 100 }), [{ invoiceId: "a", kind: "collect_discount", amount: 400 }, { invoiceId: "b", kind: "collect_discount", amount: 40 }, { invoiceId: "b", kind: "dues", amount: 100 }], "請求書の空き (残り − 振込) に 回収値引 → 会費 の順");
  eq(D.assignDeductions([{ invoiceId: "a", remaining: 1000, alloc: 900 }], { collect_discount: 440 }), undefined, "入りきらなければ undefined");
  ok(D.isDeduction({ method: "other", deduction: "dues" }) && !D.isDeduction({ method: "transfer", deduction: "dues" }) && !D.isDeduction({ method: "other" }), "差し引かれた額 = method other + 印");
  eq(D.paymentKindLabel({ method: "other", deduction: "collect_discount" }, { other: "その他" }), "回収値引", "表示は 回収値引・会費");
}

section("2. 入金の記録 (applyPayment) の確かめ");
{
  await reset();
  const d = db();
  const i1 = d.invoices.find((i) => i.id === "i1");
  ok(/差し引かれた額/.test(PAY.applyPayment(d, "u_admin", i1, { date: "2026-10-20", amount: 440, method: "transfer", deduction: "collect_discount" }) ?? ""), "差し引かれた額は支払方法「その他」だけ");
  ok(PAY.applyPayment(d, "u_admin", i1, { date: "2026-10-20", amount: 440, method: "other", deduction: "bogus" }), "知らない印は断る");
  eq(d.payments.length, 0, "断ったときは記録しない");
}

section("3. 請求書の画面の「入金を登録」(振込 + 回収値引 + 会費)");
{
  await reset();
  let r = await act(mgr, () => A_INV.recordPayment("i1", form({ amount: 109010, method: "transfer", date: "2026-10-20", dedFee: 440, dedDues: 550 })));
  ok(/入金を登録しました/.test(r.msg ?? "") && /回収値引 ¥440・会費 ¥550/.test(r.msg ?? ""), `登録 (${r.msg ?? r.err})`);
  const ps = db().payments.filter((p) => p.invoiceId === "i1").map((p) => [p.method, p.amount, p.deduction ?? null, p.date]);
  eq(ps, [["transfer", 109010, null, "2026-10-20"], ["other", 440, "collect_discount", "2026-10-20"], ["other", 550, "dues", "2026-10-20"]], "入金の記録は 振込・回収値引・会費 の 3 件");
  const i1 = db().invoices.find((i) => i.id === "i1");
  eq([i1.paidAmount, i1.status], [110000, "paid"], "請求書は入金済み (残り 0 円)");
  ok(!db().cashEntries.length, "現金出納帳には記帳しない");
  r = await act(mgr, () => A_INV.recordPayment("i2", form({ amount: 54000, method: "cash", date: "2026-10-20", dedFee: 440 })));
  ok(/振込の入金と一緒/.test(r.err ?? ""), `現金の入金と一緒には登録しない (${r.err})`);
  r = await act(mgr, () => A_INV.recordPayment("i2", form({ amount: 54800, method: "transfer", date: "2026-10-20", dedFee: 440 })));
  ok(/残高/.test(r.err ?? ""), `合計が残高を超えれば断る (${r.err})`);
  eq(db().payments.filter((p) => p.invoiceId === "i2").length, 0, "断ったときは何も記録しない (途中の記録も残さない)");
  r = await act(mgr, () => A_INV.recordPayment("i3", form({ amount: 0, method: "transfer", date: "2026-10-21", dedFee: 440 })));
  ok(/差し引かれた額を登録しました/.test(r.msg ?? ""), `差し引かれた額だけの登録 (入金額 0) (${r.msg ?? r.err})`);
  eq(db().payments.filter((p) => p.invoiceId === "i3").map((p) => [p.method, p.amount, p.deduction]), [["other", 440, "collect_discount"]], "回収値引だけの記録");
  r = await act(mgr, () => A_INV.recordPayment("i4", form({ amount: 0, method: "transfer", date: "2026-10-21" })));
  ok(/入金額/.test(r.err ?? ""), "入金額も差し引かれた額もなければ断る");
}

section("4. 会計データ (振替伝票)・月次の表・入金の種類・入金の内訳・領収書");
{
  const s = ACC.accountingSettings(db());
  eq([s.collectDiscount, s.dues], ["売上値引高", "諸会費"], "科目の既定 (設定 → 会計で変えられる)");
  const rows = ACC.buildJournal(db(), { from: "2026-10-01", to: "2026-10-31" });
  const ded = rows.filter((r) => r.slip === "deduction");
  eq(ded.map((r) => [r.date, r.debit.account, r.credit.account, r.debit.amount]).sort(), [["2026-10-20", "売上値引高", s.receivable, 440], ["2026-10-20", "諸会費", s.receivable, 550], ["2026-10-21", "売上値引高", s.receivable, 440]].sort(), "借方 売上値引高 / 諸会費・貸方 売掛金");
  const fee = ded.find((r) => r.debit.account === "売上値引高");
  eq([fee.debit.taxAmount, ded.find((r) => r.debit.account === "諸会費").debit.taxAmount ?? 0], [40, 0], "回収値引は課税売上 10% の値引き (税 40 円)・会費は対象外");
  ok(!rows.some((r) => r.kind === "receipt" && r.debit.account === s.bank && r.debit.amount === 440), "差し引かれた額は普通預金の入金にしない");
  const slips = TS.transferSlips(db(), TS.slipMonth("2026-10"));
  eq(slips.filter((x) => x.kind === "deduction").length, 3, "振替伝票に 3 枚 (回収値引・会費)");
  const m = ARM.arMonthly(db(), "2026-10");
  eq([m.adjust.deduction, m.receipts.transfer, m.diff], [1430, 109010, 0], "月次の表: 調整 (回収値引・会費) 1,430・振込 109,010・差 0");
  const k = ARL.receiptKinds(db(), "2026-10", () => true);
  eq([k.total, k.deducted, k.deductions.map((x) => [x.kind, x.total])], [109010, 1430, [["collect_discount", 880], ["dues", 550]]], "入金の種類: お金の入金とは別に 回収値引・会費");
  const dep = DEP.depositReport(db(), "2026-10", () => true);
  ok(!dep.list.some((x) => x.deposit === 440 || x.deposit === 550), "入金の内訳 (通帳の入金) に入れない");
  const i1 = db().invoices.find((i) => i.id === "i1");
  const draft = RC.receiptDraft(db(), i1);
  eq([draft.amount, draft.parts], [109010, [{ method: "transfer", amount: 109010 }]], "領収書の初期値は受け取った額 (差し引かれた額を除く)");
  ok(/差し引かれ|超え/.test(RC.receiptError({ amount: 110000, parts: [{ method: "transfer", amount: 110000 }] }, i1, db()) ?? ""), "差し引かれた額まで含めた領収書は断る");
  ok(!RC.receiptError({ amount: 109010, parts: [{ method: "transfer", amount: 109010 }] }, i1, db()), "受け取った額の領収書は発行できる");
  ok(!RC.receiptChecks(db(), i1).some((c) => /入金の記録と合いません|違い/.test(c.message ?? c.text ?? "")), "入金の記録との突き合わせで差し引かれた額を違いにしない");
}

section("5. 銀行の明細の候補 (振込手数料 → 回収値引・会費の率 → 会費 + 回収値引)");
{
  const d = baseDb();
  const line = (id, date, amount, payer) => ({ id, accountId: "bka_t", date, dir: "in", amount, description: `振込 ${payer}`, payer, seq: 1, fp: id, importId: "bi1" });
  d.settings.push({ id: "bank_lines:bka_t:2026-10", value: { lines: [line("bl_fee", "2026-10-25", 32560, "ｿﾖｶｾﾞｺｳﾑﾃﾝ"), line("bl_dues", "2026-10-26", 109010, "ｱｵﾊﾞｹﾝｾﾂ"), line("bl_two", "2026-10-27", 108350, "ｱｵﾊﾞｹﾝｾﾂ")] }, updatedBy: "u_admin", updatedAt: at });
  const ctx = M.matchContext(d);
  const get = (id) => BL.bankLines(d.settings).find((l) => l.id === id);
  const cFee = M.lineCandidates(ctx, get("bl_fee"), 20).find((c) => c.deductions);
  eq([cFee?.allocs, cFee?.deductions, cFee?.warn ?? null], [[{ invoiceId: "i3", amount: 32560 }], [{ invoiceId: "i3", kind: "collect_discount", amount: 440 }], null], "請求 33,000 − 440 = 32,560 → 回収値引 440 (注意ではなく消込)");
  const cDues = M.lineCandidates(ctx, get("bl_dues"), 20).find((c) => c.deductions?.some((x) => x.kind === "dues"));
  eq(cDues?.deductions, [{ invoiceId: "i1", kind: "collect_discount", amount: 440 }, { invoiceId: "i1", kind: "dues", amount: 550 }], "率 0.5% のお客様: 110,000 − 会費 550 − 振込手数料 440 = 109,010");
  ok(cDues?.reasons.some((x) => /会費 ¥550 \(請求額の 0.5%\)/.test(x)), "理由に 会費の額と率");
  // 2 枚の請求書 (110,000 + 55,000 = 165,000) の会費 825 と振込手数料 → 合わなければ候補にしない / 1 枚の請求書 55,000 の会費 275
  const c55 = M.lineCandidates(ctx, { ...get("bl_two"), id: "x", amount: 55000 - 275 - 440 }, 20).find((c) => c.deductions?.some((x) => x.kind === "dues"));
  eq(c55?.allocs, [{ invoiceId: "i2", amount: 54285 }], "請求書 1 枚の会費 (55,000 × 0.5% = 275) + 回収値引 440");
  ok(!M.lineCandidates(ctx, { ...get("bl_two"), id: "y", amount: 32000 }, 20).some((c) => c.deductions?.some((x) => x.kind === "dues")), "率のないお客様には会費の候補を出さない");
  const bulk = M.bulkCandidates(ctx, BL.bankLines(d.settings), "2026-12-31");
  ok(!bulk.some((b) => b.cand.deductions?.length), "差し引かれた額のある候補はまとめての照合に入れない (1 件ずつ確かめる)");

  const r = BA.applyBankAction(d, "u_admin", "bl_dues", { action: cDues.action, allocs: cDues.allocs, deductions: cDues.deductions }, "2026-12-01");
  ok(!r.error && /会費 ¥550/.test(r.summary ?? ""), `照合で入金 + 差し引かれた額を記録 (${r.error ?? r.summary})`);
  eq(d.payments.filter((p) => p.invoiceId === "i1").map((p) => [p.method, p.amount, p.deduction ?? null]), [["transfer", 109010, null], ["other", 440, "collect_discount"], ["other", 550, "dues"]], "入金の記録 3 件");
  eq(d.invoices.find((i) => i.id === "i1").status, "paid", "請求書は入金済み");
  const refs = get("bl_dues").match.refs.map((x) => x.type);
  eq(refs, ["payment", "payment", "payment"], "明細の行に 3 件の記録を結び付け");
  const bad = BA.applyBankAction(baseDbWithLine(), "u_admin", "bl_dues", { action: "payment", allocs: [{ invoiceId: "i1", amount: 109010 }], deductions: [{ invoiceId: "i1", kind: "dues", amount: 2000 }] }, "2026-12-01");
  ok(bad.error, `請求の残りを超える差し引きは断る (${bad.error})`);
  const u2 = BA.undoBankMatch(d, "u_admin", "bl_dues", "金額の確認のため", "2026-12-01");
  ok(!u2.error, `照合の取り消し (${u2.error ?? u2.summary})`);
  eq([d.payments.filter((p) => p.invoiceId === "i1").length, d.invoices.find((i) => i.id === "i1").paidAmount], [0, 0], "取り消すと 入金・回収値引・会費 の記録もすべて取り消す");
  function baseDbWithLine() {
    const x = baseDb();
    x.settings.push({ id: "bank_lines:bka_t:2026-10", value: { lines: [line("bl_dues", "2026-10-26", 109010, "ｱｵﾊﾞｹﾝｾﾂ")] }, updatedBy: "u_admin", updatedAt: at });
    return x;
  }
}

section("6. 請求の条件の「差し引かれる会費の率」");
{
  await reset();
  let r = await act(mgr, () => A_BILL.updateBillingTerms("c2", form({ duesRate: "0.5" })));
  ok(!r.err, `保存 (${r.msg ?? r.err})`);
  eq(db().customers.find((c) => c.id === "c2").billingTerms?.duesRate, 0.5, "率 0.5%");
  ok(db().auditLogs.some((a) => a.entity === "customer" && a.changes?.some((c) => c.field === "billingTerms.duesRate" && c.after === 0.5)), "変更履歴");
  r = await act(mgr, () => A_BILL.updateBillingTerms("c2", form({ duesRate: "20" })));
  ok(/10 以下/.test(r.err ?? ""), "10% を超える率は断る");
  // 開発担当の data-fix (dues-rate): 率だけを変え、ほかの請求の条件はそのまま
  await reset();
  const FIX = await imp("lib/data-fix/client-1207.ts");
  const call = async (q, body) => (await FIX.duesRateFix(new URL(`http://x/api/cron/data-fix?task=dues-rate${q}`), new Request("http://x", { method: "POST", body: JSON.stringify(body) }))).json();
  const body = { customers: [{ customer: "c2", rate: 0.5, reason: "お客様のご回答" }] };
  const dry = await call("", body);
  eq([dry.ok, dry.applied, dry.customers[0].after, db().customers.find((c) => c.id === "c2").billingTerms?.duesRate], [true, false, 0.5, undefined], "確認だけでは書かない");
  eq((await call("", { customers: [{ customer: "c2", rate: 30, reason: "x" }] })).problems.length, 1, "範囲外の率は断る");
  eq((await call("", { customers: [{ customer: "c2", rate: 0.5 }] })).problems.length, 1, "理由がなければ断る");
  const done = await call("&apply=1", body);
  const c2 = db().customers.find((c) => c.id === "c2");
  eq([done.applied, c2.billingTerms?.duesRate, c2.billingTerms?.batch], [true, 0.5, false], "率 0.5% を登録 (まとめ請求にはしない)");
  eq((await call("&apply=1", body)).done.length, 0, "もう一度実行しても同じ");
}

section("7. タイムズペイの振込明細 (取引ごとの手数料・支払金額・お振込日) → 入金 (振込) の記録 → 銀行の明細から明細どおりに消込");
{
  const head = '"取引日時","店舗ID","店舗名","注文番号／取引ID","処理内容","売上（返金）金額","手数料","税率","支払金額","お振込日","集計期間","決済方法","ブランド（カード／電子マネー／QRコード）","カード番号","支払方法"';
  const row = (dt, id, amount, fee, net, payout, period) => `"${dt}","000123","テスト店A","${id}","売上","${amount}","${fee}","","${net}","${payout}","${period}","クレジットカード決済","VISA","400000******0001","一括"`;
  const csv = [head, row("2026/10/03 10:00:00", "9000001", 11000, 319, 10681, "2026/10/16", "2026/10/01〜2026/10/15"), row("2026/10/10 15:30:00", "9000002", 22000, 638, 21362, "2026/10/16", "2026/10/01〜2026/10/15"), row("2026/10/20 11:00:00", "9000003", 5500, 160, 5340, "2026/10/31", "2026/10/16〜2026/10/31")].join("\r\n");
  const p = CP.parseStatementTables(SR.readStatementFile("タイムズ10.csv", Buffer.from(csv)), { name: "タイムズ10.csv", refDate: "2026-11-20" });
  eq([p.kind, p.provider, p.txns.length, p.problems], ["card_txn", "card", 3, []], "カードの利用明細として読む");
  eq(p.txns.map((t) => [t.key, t.payoutDate]), [["card:123:9000001:sale", "2026-10-16"], ["card:123:9000002:sale", "2026-10-16"], ["card:123:9000003:sale", "2026-10-31"]], "取引の印は店舗 ID の先頭の 0 を外す・お振込日");
  eq(p.payouts.map((x) => [x.key, x.date, x.gross, x.fee, x.deposit, x.count, x.periodFrom, x.periodTo, x.needsCheck ?? null]), [["card:payout:2026-10-16", "2026-10-16", 33000, 957, 32043, 2, "2026-10-01", "2026-10-15", null], ["card:payout:2026-10-31", "2026-10-31", 5500, 160, 5340, 1, "2026-10-16", "2026-10-31", null]], "お振込日ごとの入金 (振込) の記録");
  const broken = csv.replace('"10681"', '"10600"');
  const pb = CP.parseStatementTables(SR.readStatementFile("t.csv", Buffer.from(broken)), { name: "t.csv", refDate: "2026-11-20" });
  ok(/合いません/.test(pb.payouts[0].needsCheck ?? ""), "売上 − 手数料 が支払金額と合わなければ要確認");
  // Excel で開いた明細 (店舗 ID が 123) も同じ取引
  const p2 = CP.parseStatementTables(SR.readStatementFile("x.csv", Buffer.from(csv.replaceAll('"000123"', '"123"'))), { name: "x.csv", refDate: "2026-11-20" });
  eq(p2.txns.map((t) => t.key), p.txns.map((t) => t.key), "店舗 ID の 0 が消えた明細も同じ取引の印");

  const d = baseDb();
  const set = CM.cashlessSettings(d);
  set.stores[CM.storeKeyOf("card", "テスト店A")] = "koshi";
  CM.saveCashlessSettings(d, set, "u_admin", now);
  CM.upsertTxns(d, p.txns, "u_admin", now);
  CM.upsertPayouts(d, p.payouts, "u_admin", now);
  eq(CM.upsertTxns(d, p2.txns, "u_admin", now).added.length, 0, "取り込み直しても取引は増えない");
  d.settings.push({ id: "bank_lines:bka_t:2026-10", value: { lines: [{ id: "bl_card", accountId: "bka_t", date: "2026-10-16", dir: "in", amount: 32043, description: "ﾌﾘｺﾐ ﾊﾟ-ｸ24(ｶ", payer: "ﾊﾟ-ｸ24(ｶ", seq: 1, fp: "fc", importId: "bi1" }] }, updatedBy: "u_admin", updatedAt: at });
  const line = BL.bankLines(d.settings).find((l) => l.id === "bl_card");
  const c = M.lineCandidates(M.matchContext(d), line, 20)[0];
  const payout = CM.cashlessPayouts(d).find((x) => x.date === "2026-10-16");
  eq([c.key, c.action, c.payoutId, c.legacyTxnIds?.length, c.warn ?? null], [`pout:${payout.id}`, "settle", payout.id, 2, null], "一番の候補は明細どおりの消込 (以前の売上 2 件)");
  ok(c.score >= 85, `点数 ${c.score} (確か)`);
  ok(!M.lineCandidates(M.matchContext(d), line, 20).some((x) => x.key.startsWith("stl:") && x.legacyTxnIds?.length === 2), "同じ取引の組み合わせの推測の候補 (stl:) は重ねて出さない");
  ok(M.bulkCandidates(M.matchContext(d), [line], "2026-12-01").some((b) => b.cand.key === c.key), "まとめての照合にも入る");
  const r = BA.applyBankAction(d, "u_admin", "bl_card", { action: c.action, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, payoutId: c.payoutId }, "2026-12-01");
  ok(!r.error, `消込 (${r.error ?? r.summary})`);
  const b = SET.settlementsOf(d.settings)[0];
  eq([b?.date, b?.deposit, b?.fee, b?.legacy?.gross, b?.legacy?.txnIds.length], ["2026-10-16", 32043, 957, 33000, 2], "消込の記録: 入金 32,043・手数料 957・以前の売上 33,000");
  ok(CX.payoutSettled(d, CM.cashlessPayouts(d).find((x) => x.id === payout.id)), "入金 (振込) の記録は消込済み");
  ok(!CX.openLegacyLines(d).some((x) => x.txn.payoutDate === "2026-10-16"), "その振込の以前の売上は残りから外れる");
  eq(BL.bankLines(d.settings).find((l) => l.id === "bl_card").match.refs.map((x) => x.type), ["settlement"], "明細の行は消込の記録に結び付け");
  const u = BA.undoBankMatch(d, "u_admin", "bl_card", "確認のため", "2026-12-01");
  ok(!u.error, `取り消し (${u.error ?? u.summary})`);
  ok(!CX.payoutSettled(d, CM.cashlessPayouts(d).find((x) => x.id === payout.id)) && CX.openLegacyLines(d).filter((x) => x.txn.payoutDate === "2026-10-16").length === 2, "取り消すと入金待ち (以前の売上) に戻る");
  const again = M.lineCandidates(M.matchContext(d), BL.bankLines(d.settings).find((l) => l.id === "bl_card"), 20)[0];
  eq(again.key, `pout:${payout.id}`, "取り消したあとは、また候補に出る");
  // 振込に入る取引のうち、まだ決まっていない取引 (同じ額の請求書の候補がある 12/1 より前の決済) があれば、明細どおりの消込は出さない
  d.invoices.push(inv("i9", "c2", 22000, "2026-10-08"));
  ok(!M.lineCandidates(M.matchContext(d), BL.bankLines(d.settings).find((l) => l.id === "bl_card"), 20).some((x) => x.key.startsWith("pout:")), "決まっていない取引があれば明細どおりの消込は出さない (照合の画面で先に決める)");

  // 「どの候補でもない (以前の売上にする)」
  const cand = CX.cashlessMatch(d).views.find((v) => v.state === "candidate");
  eq([cand?.txn.amount, cand?.invoiceCands.map((c) => c.number)], [22000, ["INV-i9"]], "同じ額の請求書の候補がある 12/1 より前の決済");
  ok(/理由/.test(OPS.markTxnLegacy(d, "u_admin", cand.txn.id, " ", now) ?? ""), "理由がなければ断る");
  ok(!OPS.markTxnLegacy(d, "u_admin", cand.txn.id, "請求書は現金で入金済み", now), "以前の売上にする");
  eq(CX.cashlessMatch(d).views.find((v) => v.txn.id === cand.txn.id)?.state, "legacy", "照合では以前の売上 (請求書の候補を出さない)");
  const c2 = M.lineCandidates(M.matchContext(d), BL.bankLines(d.settings).find((l) => l.id === "bl_card"), 20)[0];
  eq([c2?.key, c2?.legacyTxnIds?.length], [`pout:${payout.id}`, 2], "明細どおりの消込がまた出る");
  const r2 = BA.applyBankAction(d, "u_admin", "bl_card", { action: c2.action, paymentIds: c2.paymentIds, legacyTxnIds: c2.legacyTxnIds, payoutId: c2.payoutId }, "2026-12-01");
  ok(!r2.error, `消込 (${r2.error ?? r2.summary})`);
  ok(/消込を取り消して/.test(OPS.unmarkTxnLegacy(d, "u_admin", cand.txn.id, now) ?? ""), "消し込んだあとは元に戻せない (先に消込を取り消す)");
  // 消し込んだ以前の売上は、あとから同じ額の請求書ができても候補にしない (二重の入金を防ぐ)
  d.invoices.push(inv("i10", "c2", 11000, "2026-10-20"));
  const v1 = CX.cashlessMatch(d).views.find((v) => v.txn.txnNo === "9000001");
  eq([v1?.state, v1?.invoiceCands.length, Boolean(v1?.legacySettle)], ["legacy", 0, true], "消し込んだ以前の売上は、同じ額の請求書があっても以前の売上のまま");
  const u3 = BA.undoBankMatch(d, "u_admin", "bl_card", "確認のため", "2026-12-01");
  ok(!u3.error && !OPS.unmarkTxnLegacy(d, "u_admin", cand.txn.id, now), "消込を取り消せば元に戻せる");
  eq(CX.cashlessMatch(d).views.find((v) => v.txn.id === cand.txn.id)?.state, "candidate", "元に戻すと候補ありに戻る");
  OPS.findTxn(d, cand.txn.id).date = "2026-12-02";
  ok(/12 月 1 日より前/.test(OPS.markTxnLegacy(d, "u_admin", cand.txn.id, "理由", now) ?? ""), "12/1 からの決済は以前の売上にできない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
