/**
 * 仕入の一部支払・前払金 (過払い)・充当 のテスト
 *   node scripts/tests/finance/ap-partial-prepaid.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (仕入先・金額・口座はすべて架空)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-ap-partial-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "ap-partial-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-ap-partial",
  CRON_SECRET: "test-cron-ap-partial",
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
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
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
const D = await imp("lib/mgmt/decimal.ts");
const PT = await imp("lib/payables/partial.ts");
const PP = await imp("lib/payables/prepaid.ts");
const APM = await imp("lib/payables/ap-monthly.ts");
const L = await imp("lib/bank/lines.ts");
const M = await imp("lib/bank/match.ts");
const ACC = await imp("lib/accounting.ts");
const SH = await imp("lib/accountant/sheets.ts");
const BUNDLE = await imp("lib/accountant/bundle.ts");
const A = await imp("lib/actions/bank.ts");
const AP = await imp("lib/actions/ap-adjust.ts");
const A_PUR = await imp("lib/actions/purchases.ts");
const A_CASH = await imp("lib/actions/cashbook.ts");

const at = "2026-09-01T00:00:00.000Z";
const u = (id, role, storeId, name = id) => ({ id, name, kana: "", role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi");
const st = (id, name, kind = "store") => ({ id, code: id, name, shortName: name, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });

/* ---------------- 架空のデータ ---------------- */
const pur = (id, supplierId, amount, o = {}) => ({ id, number: `PUR-${id}`, supplierId, storeId: "koshi", invoiceDate: "2026-09-30", dueDate: "2026-10-31", scheduledPayDate: "2026-10-31", amount, taxAmount: 0, account: "畳材料", description: "", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at, ...o });
const bankLine = (id, date, amount, description) => ({ id, accountId: "acc1", date, dir: "out", amount, description, seq: Number(id.replace(/\D/g, "")), fp: `fp_${id}`, importId: "imp1" });

function baseDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店"), st("tamana", "玉名店"), st("hq", "本部", "hq")];
  db.users = [admin, office, mgr, staff];
  const sup = (id, name, kana, payMethod) => ({ id, name, kana, category: "畳表", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod, payProfile: {}, createdAt: at, updatedAt: at });
  db.suppliers = [sup("s1", "みどり材料", "ミドリザイリヨウ", "transfer"), sup("s2", "そら建材", "ソラケンザイ", "bulk_transfer"), sup("s3", "うみ表具", "ウミヒヨウグ", "transfer")];
  db.purchases = [
    pur("a1", "s1", 110000, { taxAmount: 10000, splits: [{ storeId: "koshi", account: "畳材料", amount: 66000 }, { storeId: "tamana", account: "畳材料", amount: 44000 }] }),
    pur("a2", "s1", 33000, { taxAmount: 3000, invoiceDate: "2026-09-20", scheduledPayDate: "2026-10-25" }),
    pur("b1", "s2", 50000),
    pur("b2", "s2", 22000, { status: "received", invoiceDate: "2026-10-20", scheduledPayDate: "2026-11-30" }),
  ];
  db.settings.push({ id: "bank_accounts", value: { list: [{ id: "acc1", bank: "みどり銀行", type: "ordinary", last4: "1234", active: true, createdBy: "u_admin", createdAt: at }] }, updatedBy: "u_admin", updatedAt: at });
  db.settings.push({ id: "bank_lines:acc1:2026-10", value: { lines: [bankLine("l1", "2026-10-31", 50000, "振込 ﾐﾄﾞﾘｻﾞｲﾘﾖｳ"), bankLine("l2", "2026-10-30", 60000, "振込 ｿﾗｹﾝｻﾞｲ"), bankLine("l3", "2026-10-05", 30000, "振込 ｳﾐﾋﾖｳｸﾞ"), bankLine("l5", "2026-10-29", 20000, "振込 ﾐﾄﾞﾘｻﾞｲﾘﾖｳ")] }, updatedBy: "u_admin", updatedAt: at });
  db.settings.push({ id: "bank_lines:acc1:2026-11", value: { lines: [bankLine("l4", "2026-11-02", 30000, "振込 ｳﾐﾋﾖｳｸﾞ")] }, updatedBy: "u_admin", updatedAt: at });
  const cash = (id, date, direction, amount, account, source = "manual") => ({ id, number: `CASH-${id}`, storeId: "koshi", date, direction, amount, account, description: "", source, recordedBy: "u_admin", createdAt: at, updatedAt: at });
  db.cashEntries = [cash("k0", "2026-09-01", "in", 100000, "前期繰越", "opening")];
  return db;
}
async function reset(db = baseDb()) {
  await store.mutate((x) => {
    for (const k of Object.keys(db)) x[k] = db[k];
  });
}
const db = () => store.getDb();
const purchase = (id) => db().purchases.find((p) => p.id === id);
const line = (id) => L.findBankLine(db().settings, id);
const cands = (l) => M.lineCandidates(M.matchContext(db()), l, 20);
const prepaids = () => PP.prepaidAll(db().settings);
const audits = (entityId) => db().auditLogs.filter((x) => x.entityId === entityId).map((x) => x.summary);
const addPurchase = (p) => store.mutate((x) => void x.purchases.push(p));
const setScope = (methods) =>
  store.mutate((x) => {
    x.settings = x.settings.filter((s) => s.id !== "accounting_scope");
    if (methods) x.settings.push({ id: "accounting_scope", value: { paymentMethods: methods, nonBulkPurchases: "include" }, updatedBy: "u_admin", updatedAt: at });
  });

/* ================================================================ */
section("1. 一部支払: 請求書を分ける計算 (按分・番号・管理会計)");
{
  await reset();
  let r = await act(mgr, () => AP.payPurchasePart("a1", form({ partAmount: 70000, reason: "請求の一部を確認中", payNow: 1, paidAt: "2026-10-31", payMethod: "transfer" })));
  ok(/本部・管理者/.test(r.err ?? ""), "店長は一部支払を記録できない");
  r = await act(office, () => AP.payPurchasePart("a1", form({ partAmount: 110000, reason: "x", payNow: 1 })));
  ok(/請求額.*以上/.test(r.err ?? ""), `請求額以上は一部支払にできない (${r.err})`);
  r = await act(office, () => AP.payPurchasePart("a1", form({ partAmount: 70000, reason: "", payNow: 1 })));
  ok(/理由/.test(r.err ?? ""), "理由が必要");
  ok(purchase("a1").amount === 110000 && db().purchases.length === 4, "断ったときは何も変えない");

  const apBefore = ["2026-09", "2026-10"].map((m) => APM.apMonthly(db(), m, { scope: "all" }).totals);
  r = await act(office, () => AP.payPurchasePart("a1", form({ partAmount: 70000, reason: "請求の一部を確認中", payNow: 0 })));
  ok(!r.err && /PUR-a1-2/.test(r.msg ?? ""), `分けるだけ (どちらも支払待ち): ${r.msg ?? r.err}`);
  const a1 = purchase("a1");
  const rest = purchase("a1_r2");
  eq([a1.amount, a1.status, rest?.amount, rest?.status, rest?.number], [70000, "approved", 40000, "approved", "PUR-a1-2"], "元の請求書 = 支払う分・残り = 番号 -2 の承認済みの請求書");
  eq([a1.taxAmount, rest.taxAmount], D.apportion(10000, [70000, 40000]), "消費税は金額の割合で按分");
  eq([a1.taxAmount + rest.taxAmount, a1.taxAmount], [10000, 6364], "消費税の合計は元と同じ (端数は大きい方)");
  eq([a1.splits.map((s) => [s.storeId, s.amount]), rest.splits.map((s) => [s.storeId, s.amount])], [[["koshi", 42000], ["tamana", 28000]], [["koshi", 24000], ["tamana", 16000]]], "店舗・科目の内訳も按分 (合計は各請求書の金額)");
  eq([rest.supplierId, rest.storeId, rest.invoiceDate, rest.scheduledPayDate, rest.account], ["s1", "koshi", "2026-09-30", "2026-10-31", "畳材料"], "仕入先・店舗・請求日・支払予定日・科目は同じ");
  const v = PT.partialView(db(), "a1_r2");
  eq([v.from?.purchaseId, v.parts.map((p) => p.id), v.from?.source, v.from?.before.amount], ["a1", ["a1", "a1_r2"], "form", 110000], "残りの請求書からも元の請求書とのつながりが分かる");
  ok(audits("a1").some((s) => /一部支払のため請求書を分けた.*PUR-a1-2/.test(s)) && audits("a1_r2").some((s) => /PUR-a1 の一部支払の残り/.test(s)), "変更履歴に両方の請求書");
  const mp = PT.mgmtPurchases(db());
  eq([mp.length, mp.find((p) => p.id === "a1")?.amount, mp.find((p) => p.id === "a1")?.taxAmount, mp.some((p) => p.id === "a1_r2")], [4, 110000, 10000, false], "管理会計は分ける前の 1 枚として数える (残りは数えない)");
  eq(["2026-09", "2026-10"].map((m) => APM.apMonthly(db(), m, { scope: "all" }).totals), apBefore, "買掛一覧の合計は分けても変わらない");

  r = await act(office, () => AP.undoPurchasePart("a1", form({ reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取り消しは理由が必要");
  r = await act(office, () => AP.undoPurchasePart("a1", form({ reason: "額を間違えた" })));
  ok(/1 枚に戻しました/.test(r.msg ?? ""), `残りが支払待ちなら 1 枚に戻る (${r.msg ?? r.err})`);
  eq([purchase("a1").amount, purchase("a1").taxAmount, purchase("a1").splits.map((s) => s.amount), purchase("a1_r2"), PT.partialIndex(db().settings).active.length], [110000, 10000, [66000, 44000], undefined, 0], "金額・消費税・内訳が元どおり・残りの請求書は消える");
  ok(PT.partialsOf(db().settings)[0]?.merged?.reason === "一部支払の取り消し: 額を間違えた", "つながりの記録は「元に戻した」として残る");

  // 払って残りも払ったあとの取り消しは分けたまま
  r = await act(office, () => AP.payPurchasePart("a1", form({ partAmount: 70000, reason: "分割で払う約束", payNow: 1, paidAt: "2026-10-31", payMethod: "transfer" })));
  ok(/¥70,000 を支払完了.*PUR-a1-2/.test(r.msg ?? ""), `一部支払を記録 (${r.msg ?? r.err})`);
  eq([purchase("a1").status, purchase("a1").paidAt, purchase("a1").payMethod], ["paid", "2026-10-31", "transfer"], "支払う分は支払完了");
  r = await act(office, () => A_PUR.markPurchasePaid("a1_r2", form({ paidAt: "2026-11-30", payMethod: "transfer" })));
  ok(!r.err, "残りは今までどおり支払完了にできる");
  r = await act(office, () => AP.undoPurchasePart("a1", form({ reason: "支払日の誤り" })));
  ok(/分けたまま/.test(r.msg ?? ""), `残りを払ったあとは分けたまま (${r.msg ?? r.err})`);
  eq([purchase("a1").status, purchase("a1").amount, purchase("a1_r2").status], ["approved", 70000, "paid"], "支払った分だけ支払待ちに戻る");
  // 同じ請求書をもう一度分ける (番号は -3)
  r = await act(office, () => AP.payPurchasePart("a1", form({ partAmount: 30000, reason: "もう一度分けて払う", payNow: 0 })));
  eq([purchase("a1_r3")?.number, purchase("a1_r3")?.amount, PT.partialIndex(db().settings).chainOf("a1")], ["PUR-a1-3", 40000, ["a1", "a1_r2", "a1_r3"]], "2 回目の残りは -3・つながりは 3 枚");
  eq(PT.mgmtPurchases(db()).find((p) => p.id === "a1")?.amount, 110000, "管理会計は 3 枚の合計 = 元の金額");
  r = await act(office, () => AP.undoPurchasePart("a1", form({ reason: "戻す" })));
  eq([purchase("a1").amount, purchase("a1_r3"), purchase("a1_r2").status, PT.partialIndex(db().settings).chainOf("a1")], [70000, undefined, "paid", ["a1", "a1_r2"]], "取り消しは新しい分けから (前の分けはそのまま)");
}

section("2. 銀行の明細: 一部支払として記録・取り消し");
{
  await reset();
  const l1 = line("l1");
  const c = cands(l1).find((x) => x.mode === "partial");
  eq([c?.key, c?.purchaseIds, c?.method], ["pur:a2+a1:part", ["a2", "a1"], "transfer"], "名前は合うが請求額より少ない → 支払予定日の古い順に払い、最後の請求書を一部支払にする候補");
  ok(/一部支払/.test(c?.warn ?? "") && /¥17,000 を支払い/.test(c?.title ?? ""), `注意と内容 (${c?.title})`);
  ok(!M.bulkCandidates(M.matchContext(db()), [l1], "2099-12-31").length, "一部支払の候補はまとめての照合に入れない");
  ok(!cands(l1).some((x) => x.action === "prepay" && x.supplierId === "s1"), "請求書の候補のある仕入先には前払金の候補を出さない");

  let r = await act(office, () => A.recordBankMatch(form({ line: l1.id, action: "pay_purchase", purchase: ["a1", "a2"] })));
  ok(/一部支払/.test(r.err ?? ""), "金額が合わないときは一部支払・前払金を選ぶよう案内");
  r = await act(office, () => A.recordBankMatch(form({ line: "l5", action: "pay_purchase", purchase: ["a1", "a2"], mode: "partial" })));
  ok(/2 枚以上/.test(r.err ?? ""), "払いきれない請求書が 2 枚以上なら断る");
  r = await act(mgr, () => A.recordBankMatch(form({ line: l1.id, cand: c.key })));
  ok(Boolean(r.err) && purchase("a1").status === "approved", "店長は照合できない");
  r = await act(office, () => A.recordBankMatch(form({ line: l1.id, cand: c.key })));
  ok(!r.err, `一部支払として照合 (${r.msg ?? r.err})`);
  eq([purchase("a2").status, purchase("a2").amount, purchase("a1").status, purchase("a1").amount, purchase("a1").paidAt, purchase("a1_r2")?.amount, purchase("a1_r2")?.status], ["paid", 33000, "paid", 17000, "2026-10-31", 93000, "approved"], "PUR-a2 は全額・PUR-a1 は ¥17,000 を支払完了、残り ¥93,000 は支払待ち");
  const m = line("l1").match;
  eq(m.refs.map((x) => [x.type, x.id]), [["purchase", "a2"], ["purchase", "a1"], ["purchase_rest", "a1_r2"]], "照合の記録に残りの請求書も残す");
  const link = PT.partialIndex(db().settings).splitOf.get("a1");
  eq([link?.source, link?.sourceRef, link?.paid], ["bank", "l1", 17000], "一部支払の記録 (銀行の明細の照合・行)");
  r = await act(office, () => AP.undoPurchasePart("a1", form({ reason: "x" })));
  ok(/銀行の明細/.test(r.err ?? ""), "照合で払った一部支払は仕入請求書の画面から取り消せない");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l1.id, reason: "金額の確認" })));
  ok(/一部支払を元に戻した/.test(r.msg ?? ""), `照合の取り消し (${r.msg ?? r.err})`);
  eq([purchase("a2").status, purchase("a1").status, purchase("a1").amount, purchase("a1").taxAmount, purchase("a1_r2"), line("l1").match], ["approved", "approved", 110000, 10000, undefined, undefined], "取り消すと支払待ちに戻り、請求書は 1 枚に戻る");

  // 手で選ぶ: 1 枚を一部支払。残りを払ったあとの照合の取り消しは分けたまま
  r = await act(office, () => A.recordBankMatch(form({ line: l1.id, action: "pay_purchase", purchase: ["a1"], mode: "partial", note: "分割の 1 回目" })));
  eq([purchase("a1").amount, purchase("a1_r2")?.amount, line("l1").match?.note?.includes("分割の 1 回目")], [50000, 60000, true], "手で選んだ一部支払");
  r = await act(office, () => A_PUR.markPurchasePaid("a1_r2", form({ paidAt: "2026-11-30", payMethod: "transfer" })));
  r = await act(office, () => A.undoBankMatchAction(form({ line: l1.id, reason: "確認" })));
  ok(/分けたまま/.test(r.msg ?? ""), `残りを払ったあとは分けたまま (${r.msg ?? r.err})`);
  eq([purchase("a1").status, purchase("a1").amount, purchase("a1_r2").status], ["approved", 50000, "paid"], "照合した分だけ支払待ちに戻る");
}

section("3. 銀行の明細: 多い分を前払金・請求書のない前払金");
{
  await reset();
  const l2 = line("l2");
  const c2 = cands(l2).find((x) => x.mode === "over");
  eq([c2?.key, c2?.purchaseIds, c2?.method], ["pur:b1:over", ["b1"], "transfer"], "請求額より多い → 全部払って多い分を前払金にする候補");
  ok(/前払金/.test(c2?.warn ?? "") && !M.bulkCandidates(M.matchContext(db()), [l2], "2099-12-31").length, "注意つき・まとめての照合に入れない");
  let r = await act(office, () => A.recordBankMatch(form({ line: l2.id, cand: c2.key })));
  ok(/多い ¥10,000 は前払金 PP-2026-0001/.test(r.msg ?? ""), `照合 (${r.msg ?? r.err})`);
  const pp = prepaids()[0];
  eq([pp?.number, pp?.kind, pp?.amount, pp?.method, pp?.source, pp?.lineId, pp?.purchaseIds, pp?.date, pp?.storeId], ["PP-2026-0001", "over", 10000, "transfer", "bank", "l2", ["b1"], "2026-10-30", "koshi"], "前払金 (過払い) の記録");
  eq([purchase("b1").status, line("l2").match.refs.map((x) => x.type)], ["paid", ["purchase", "prepaid"]], "請求書は支払完了・照合の記録に前払金");
  r = await act(office, () => AP.voidSupplierPrepaid(pp.id, form({ reason: "x" })));
  ok(/銀行の明細/.test(r.err ?? ""), "照合で記録した前払金は仕入先の画面から取り消せない");
  r = await act(office, () => A.recordBankMatch(form({ line: "l1", action: "pay_purchase", purchase: ["a1", "b1"], mode: "over" })));
  ok(Boolean(r.err), "多い分の前払金は 1 つの仕入先の請求書だけ");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l2.id, reason: "確認" })));
  eq([purchase("b1").status, Boolean(prepaids()[0].voided), PP.prepaidList(db().settings).length], ["approved", true, 0], "取り消すと支払待ちに戻り、前払金の記録も取り消す");

  // 請求書のない仕入先への出金
  const l3 = line("l3");
  const c3 = cands(l3).find((x) => x.action === "prepay");
  eq([c3?.key, c3?.supplierId, c3?.matchKind, c3?.storeId], ["pre:s3", "s3", "prepaid", "hq"], "支払待ちの請求書のない仕入先 → 前払金の候補");
  r = await act(office, () => A.recordBankMatch(form({ line: l3.id, cand: c3.key })));
  const p3 = PP.prepaidList(db().settings)[0];
  eq([p3?.number, p3?.kind, p3?.amount, p3?.supplierId, p3?.lineId, line("l3").match?.kind], ["PP-2026-0002", "prepaid", 30000, "s3", "l3", "prepaid"], "前払金として記録 (番号は取り消した分も数える)");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l3.id, reason: "別の支払だった" })));
  eq([PP.prepaidList(db().settings).length, line("l3").match], [0, undefined], "照合の取り消しで前払金の記録も取り消す");
  // 手で選ぶ前払金
  r = await act(office, () => A.recordBankMatch(form({ line: l3.id, action: "prepay", supplier: "s1", store: "tamana", method: "transfer", note: "注文時の手付" })));
  const p4 = PP.prepaidList(db().settings)[0];
  eq([p4?.supplierId, p4?.storeId, p4?.memo], ["s1", "tamana", "注文時の手付"], "手で選んだ仕入先・店舗");
}

section("4. 仕入先の画面の前払金 (現金は現金出納帳)");
{
  await reset();
  let r = await act(mgr, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 20000, method: "cash", memo: "手付" })));
  ok(/本部・管理者/.test(r.err ?? ""), "店長は前払金を記録できない");
  r = await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 20000, method: "cash", memo: "" })));
  ok(/内容/.test(r.err ?? ""), "何のための支払かが必要");
  r = await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 0, method: "cash", memo: "手付" })));
  ok(/額/.test(r.err ?? ""), "金額が必要");
  r = await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 20000, method: "cash", memo: "襖紙の手付" })));
  ok(/PP-2026-0001.*現金出納帳/.test(r.msg ?? ""), `記録 (${r.msg ?? r.err})`);
  const pp = prepaids()[0];
  const ce = db().cashEntries.find((c) => c.sourceId === pp.id);
  eq([ce?.direction, ce?.amount, ce?.account, ce?.source, ce?.storeId, ce?.date, pp.cashEntryId === ce?.id], ["out", 20000, "前払金", "purchase", "koshi", "2026-10-05", true], "現金は現金出納帳に出金 (科目 前払金)");
  r = await act(office, () => AP.voidSupplierPrepaid(pp.id, form({ reason: "誤り" })));
  ok(/現金出納帳/.test(r.err ?? ""), "現金で払った前払金は現金出納帳の行を消して取り消す");
  r = await act(office, () => A_CASH.deleteCashEntry(ce.id, form({})));
  ok(/前払金 PP-2026-0001/.test(db().auditLogs.at(-1)?.summary ?? "") && prepaids()[0].voided, "現金出納帳の行を消すと前払金の記録も取り消す");
  r = await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-06", amount: 30000, method: "transfer", memo: "材料の前払い" })));
  const p2 = prepaids()[1];
  eq([p2.number, p2.method, p2.cashEntryId, db().cashEntries.length], ["PP-2026-0002", "transfer", undefined, 1], "振込の前払金は記録だけ");
  r = await act(office, () => AP.voidSupplierPrepaid(p2.id, form({ reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取り消しは理由が必要");
  r = await act(office, () => AP.voidSupplierPrepaid(p2.id, form({ reason: "二重に記録した" })));
  ok(!r.err && prepaids()[1].voided?.reason === "二重に記録した", "取り消し (記録は残る)");
  ok(audits("s3").some((s) => /前払金を記録/.test(s)) && audits("s3").some((s) => /前払金の記録を取り消し/.test(s)), "変更履歴 (仕入先)");
}

let ppA, ppB;
section("5. 充当 (全額・一部・取り消し)");
{
  await reset();
  await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 30000, method: "transfer", memo: "表具材料の手付" })));
  ppA = prepaids()[0];
  await addPurchase(pur("c1", "s3", 50000, { taxAmount: 5000, account: "表具材料", invoiceDate: "2026-10-31", scheduledPayDate: "2026-11-30" }));
  let r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "a2", date: "2026-11-02" })));
  ok(/ほかの仕入先/.test(r.err ?? ""), "ほかの仕入先の請求書には充当できない");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "c1", date: "2026-10-01" })));
  ok(/前払金を払った日/.test(r.err ?? ""), "払った日より前には充当できない");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "c1", date: "2026-10-20" })));
  ok(/請求日/.test(r.err ?? ""), "請求日より前には充当できない");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "c1", date: "2026-11-02", amount: 40000 })));
  ok(/前払金の残り/.test(r.err ?? ""), "前払金の残りより多くは充当できない");
  r = await act(staff, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "c1", date: "2026-11-02" })));
  ok(/本部・管理者/.test(r.err ?? ""), "店舗スタッフは充当できない");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppA.id, purchase: "c1", date: "2026-11-02" })));
  ok(/¥30,000 を充当.*残り ¥20,000 は PUR-c1-2/.test(r.msg ?? ""), `一部を充当 (${r.msg ?? r.err})`);
  const c1 = purchase("c1");
  eq([c1.status, c1.amount, c1.taxAmount, c1.paidAt, c1.payMethod, c1.payReference], ["paid", 30000, 3000, "2026-11-02", "transfer", "前払金 PP-2026-0001 を充当"], "充当した分は支払完了 (支払日 = 充当日・支払方法 = 前払金を払った方法)");
  eq([purchase("c1_r2")?.amount, purchase("c1_r2")?.taxAmount, purchase("c1_r2")?.status, PT.partialIndex(db().settings).splitOf.get("c1")?.source], [20000, 2000, "approved", "prepaid"], "残りは支払待ちの請求書 (一部支払の記録 = 前払金の充当)");
  eq([PP.prepaidOpen(PP.prepaidList(db().settings)[0]), PP.openPrepaids(db().settings, "s3").length], [0, 0], "前払金の残りは 0");
  r = await act(office, () => AP.undoPurchasePart("c1", form({ reason: "x" })));
  ok(/充当/.test(r.err ?? ""), "充当で払った請求書は一部支払の取り消しからは戻せない");
  r = await act(office, () => AP.voidSupplierPrepaid(ppA.id, form({ reason: "x" })));
  ok(/充当しています/.test(r.err ?? ""), "充当した前払金は取り消せない");
  ok(!cands(line("l4")).some((x) => x.links?.some((k) => k.id === "c1")), "充当で払った請求書は通帳の出金に結び付けない (お金は前払金の日に出ている)");

  await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-11-03", amount: 25000, method: "transfer", memo: "次の注文の前払い" })));
  ppB = PP.prepaidList(db().settings).find((x) => x.number === "PP-2026-0002");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppB.id, purchase: "c1_r2", date: "2026-11-05", amount: 25000 })));
  ok(/請求額/.test(r.err ?? ""), "請求額より多くは充当できない");
  r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppB.id, purchase: "c1_r2", date: "2026-11-05" })));
  eq([purchase("c1_r2").status, purchase("c1_r3"), PP.openPrepaids(db().settings, "s3").map((x) => [x.number, PP.prepaidOpen(x)])], ["paid", undefined, [["PP-2026-0002", 5000]]], "全額を充当 (分けない)・前払金の残り ¥5,000");

  // 月の前払金 (買掛一覧の別の欄)
  const oct = PP.prepaidMonthly(db(), "2026-10");
  const nov = PP.prepaidMonthly(db(), "2026-11");
  eq([oct.totals, nov.totals], [{ opening: 0, added: 30000, applied: 0, closing: 30000 }, { opening: 30000, added: 25000, applied: 50000, closing: 5000 }], "月ごとの前払金: 前月残・当月の前払・充当・月末残");
  eq([nov.suppliers.map((g) => g.name), nov.suppliers[0].items.map((x) => [x.number, x.opening, x.added, x.applied, x.closing])], [["うみ表具"], [["PP-2026-0001", 30000, 0, 30000, 0], ["PP-2026-0002", 0, 25000, 20000, 5000]]], "仕入先ごと・前払金ごと");
  eq([PP.prepaidMonthly(db(), "2026-12").totals.opening, PP.prepaidMonthly(db(), "2026-11", { storeId: "tamana" }).suppliers.length], [5000, 0], "翌月の前月残 = 当月残・店舗で絞れる");
  const ctx = (month) => ({ month, inScope: () => true, canViewPurchase: () => true });
  const sh = SH.apPrepaidSheet(db(), ctx("2026-11"));
  ok(sh?.name === "前払金" && JSON.stringify(sh.rows).includes("PP-2026-0002"), "税理士に渡す買掛一覧に「前払金」のシート");
  eq(SH.apPrepaidSheet(db(), ctx("2026-08")), undefined, "動きのない月はシートなし");
  const names = (month) => BUNDLE.monthDocSheets(db(), ctx(month), "ap_monthly").map((x) => x.name);
  ok(names("2026-11").includes("前払金") && !names("2026-08").includes("前払金") && names("2026-11").at(-1) === names("2026-08").at(-1), `一括出力の買掛一覧 (${names("2026-11").join("・")})`);

  // 充当の取り消し
  const useB = PP.prepaidList(db().settings).find((x) => x.id === ppB.id).applied[0];
  r = await act(office, () => AP.unapplySupplierPrepaid(form({ prepaid: ppB.id, use: useB.id, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取り消しは理由が必要");
  r = await act(office, () => AP.unapplySupplierPrepaid(form({ prepaid: ppB.id, use: useB.id, reason: "充当先の誤り" })));
  eq([purchase("c1_r2").status, purchase("c1_r2").paidAt, PP.prepaidOpen(PP.prepaidList(db().settings).find((x) => x.id === ppB.id))], ["approved", undefined, 25000], "全額の充当を取り消す");
  const useA = PP.prepaidList(db().settings).find((x) => x.id === ppA.id).applied[0];
  r = await act(office, () => AP.unapplySupplierPrepaid(form({ prepaid: ppA.id, use: useA.id, reason: "確認" })));
  ok(/1 枚に戻しました/.test(r.msg ?? ""), `一部の充当を取り消すと請求書も 1 枚に戻る (${r.msg ?? r.err})`);
  eq([purchase("c1").status, purchase("c1").amount, purchase("c1").taxAmount, purchase("c1_r2"), PP.prepaidOpen(PP.prepaidList(db().settings).find((x) => x.id === ppA.id))], ["approved", 50000, 5000, undefined, 30000], "金額・消費税が元どおり・前払金の残りも戻る");
}

section("6. 会計データの仕訳 (支払方法の設定の内・外)");
{
  await reset();
  // 現金の前払金 (既定の対象) ・振込の前払金 (既定の対象外) ・多い分の前払金 (振込)
  await act(office, () => AP.recordSupplierPrepaid("s1", form({ storeId: "koshi", date: "2026-10-07", amount: 10000, method: "cash", memo: "現金の手付" })));
  const ppC = prepaids()[0];
  await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 30000, method: "transfer", memo: "表具材料の手付" })));
  const ppT = prepaids()[1];
  await act(office, () => A.recordBankMatch(form({ line: "l2", action: "pay_purchase", purchase: ["b1"], mode: "over" })));
  const ppO = prepaids()[2];
  await addPurchase(pur("c1", "s3", 50000, { taxAmount: 5000, account: "表具材料", invoiceDate: "2026-10-31", scheduledPayDate: "2026-11-30" }));
  await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppT.id, purchase: "c1", date: "2026-11-02" })));
  await store.mutate((x) => void Object.assign(x.purchases.find((p) => p.id === "b2"), { status: "approved" }));
  let r = await act(office, () => AP.applySupplierPrepaid(form({ prepaid: ppO.id, purchase: "b2", date: "2026-11-05" })));
  ok(!r.err, `多い分の前払金を次の請求書に充当 (${r.msg ?? r.err})`);
  const J = (kinds = ["payment"]) => ACC.buildJournal(db(), { from: "2026-10-01", to: "2026-11-30", kinds });
  const brief = (rows, ref) => rows.filter((x) => x.ref === ref).map((x) => [x.date, x.debit.account, x.credit.account, x.debit.amount]);

  await setScope(undefined);
  let rows = J();
  eq(brief(rows, ppC.number), [["2026-10-07", "前払金", "現金", 10000]], "現金の前払金 (既定の対象): 前払金 / 現金");
  eq([brief(rows, ppT.number), brief(rows, ppO.number), brief(rows, "PUR-b1")], [[], [], []], "振込の前払金・振込の支払は既定では出さない (通帳から仕訳)");
  eq(brief(rows, "PUR-c1"), [["2026-11-02", "表具材料", "前払金", 30000]], "充当 (支払時に計上の仕入先): 科目 / 前払金 (支払方法にかかわらず出す)");
  eq(brief(rows, "PUR-b2"), [["2026-11-05", "買掛金", "前払金", 10000]], "充当 (買掛金の仕入先): 買掛金 / 前払金");
  ok(rows.find((x) => x.ref === "PUR-c1")?.memo.includes("前払金 PP-2026-0002 を充当"), "摘要に充当した前払金の番号");
  eq([rows.filter((x) => ["PUR-c1", "PUR-b2"].includes(x.ref)).map((x) => x.slip), rows.filter((x) => x.ref === "PUR-b1").map((x) => x.slip ?? "")], [["prepaid", "prepaid"], []], "充当は振替伝票 (通帳・現金出納帳に出ない)");
  eq(J(["purchase"]).filter((x) => ["PUR-b2", "PUR-b2-2"].includes(x.ref)).reduce((a, x) => a + x.debit.amount, 0), 22000, "分けた請求書の仕入の計上は合計 = 元の請求額");
  eq(J(["cash"]).filter((x) => x.memo.includes(ppC.number)).length, 0, "現金出納帳の前払金の行は二重に仕訳しない");

  await setScope(["bulk_transfer", "cash", "transfer"]);
  rows = J();
  eq([brief(rows, ppT.number), brief(rows, ppO.number), brief(rows, "PUR-b1")], [[["2026-10-05", "前払金", "普通預金", 30000]], [["2026-10-30", "前払金", "普通預金", 10000]], [["2026-10-30", "買掛金", "普通預金", 50000]]], "振込を対象にすると: 前払金 / 普通預金 (多い分の前払金も)");
  eq([brief(rows, "PUR-c1").length, brief(rows, "PUR-b2").length], [1, 1], "充当の行は二重にならない");
  const bal = rows.reduce((a, x) => a + (x.debit.account === "前払金" ? x.debit.amount : 0) - (x.credit.account === "前払金" ? x.credit.amount : 0), 0);
  eq(bal, PP.openPrepaids(db().settings).reduce((a, x) => a + PP.prepaidOpen(x), 0), "前払金の科目の残高 = 充当していない前払金の残り");
  await store.mutate((x) => void x.settings.push({ id: "accounting", value: { prepaid: "前渡金" }, updatedBy: "u_admin", updatedAt: at }));
  ok(J().some((x) => x.ref === ppT.number && x.debit.account === "前渡金") && J().some((x) => x.ref === "PUR-c1" && x.credit.account === "前渡金"), "科目の名前は会計の設定 (前払金)");
  eq(ACC.DEFAULT_ACCOUNTING.prepaid, "前払金", "既定の科目は 前払金");
  // 前払金の取り消しで仕訳も消える
  await store.mutate((x) => void (x.settings = x.settings.filter((s) => s.id !== "accounting")));
  await act(office, () => AP.recordSupplierPrepaid("s2", form({ storeId: "koshi", date: "2026-11-10", amount: 7000, method: "transfer", memo: "取り消す前払金" })));
  const ppX = prepaids().at(-1);
  ok(brief(J(), ppX.number).length === 1, "記録した前払金の仕訳");
  await act(office, () => AP.voidSupplierPrepaid(ppX.id, form({ reason: "誤り" })));
  eq(brief(J(), ppX.number), [], "取り消した前払金は仕訳に出さない");
}

section("7. 権限・画面の部品");
{
  await reset();
  await act(office, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 30000, method: "transfer", memo: "手付" })));
  const pp = prepaids()[0];
  for (const [who, name] of [[mgr, "店長"], [staff, "店舗スタッフ"]]) {
    const rs = [
      await act(who, () => AP.payPurchasePart("a1", form({ partAmount: 1000, reason: "x", payNow: 0 }))),
      await act(who, () => AP.undoPurchasePart("a1", form({ reason: "x" }))),
      await act(who, () => AP.recordSupplierPrepaid("s3", form({ storeId: "koshi", date: "2026-10-05", amount: 1000, method: "transfer", memo: "x" }))),
      await act(who, () => AP.voidSupplierPrepaid(pp.id, form({ reason: "x" }))),
      await act(who, () => AP.applySupplierPrepaid(form({ prepaid: pp.id, purchase: "a1", date: "2026-11-01" }))),
      await act(who, () => AP.unapplySupplierPrepaid(form({ prepaid: pp.id, use: "x", reason: "x" }))),
    ];
    ok(rs.every((r) => /本部・管理者/.test(r.err ?? "")), `${name}はどの操作もできない`);
  }
  eq([purchase("a1").amount, prepaids().length, prepaids()[0].voided], [110000, 1, undefined], "断ったときは何も変えない");
  const r = await act(admin, () => AP.payPurchasePart("a1", form({ partAmount: 10000, reason: "管理者", payNow: 0 })));
  ok(!r.err, "管理者はできる");
  const tbl = fs.readFileSync(path.join(root, "src/lib/auth/permission-table.ts"), "utf8");
  ok(/一部支払.*前払金.*充当/.test(tbl), "設定画面の権限一覧に載せた");
  // フォームは先頭に <NoEnterSubmit /> (支払・前払金・充当のフォーム)
  const cards = fs.readFileSync(path.join(root, "src/components/finance/ApAdjustCards.tsx"), "utf8");
  const forms = cards.split("<form ").slice(1).map((b) => b.slice(0, b.indexOf("</form>")));
  ok(forms.length >= 6, `フォームの数 (${forms.length})`);
  for (const b of forms) ok(b.slice(b.indexOf(">") + 1).trimStart().startsWith("<NoEnterSubmit />"), `${b.slice(0, 50)}… の先頭に <NoEnterSubmit />`);
  // 画面・知らせの文に開発の言葉を出さない (コメントは除く)
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  for (const f of ["src/components/finance/ApAdjustCards.tsx", "src/lib/actions/ap-adjust.ts", "src/lib/payables/ap-ops.ts", "src/lib/payables/partial.ts", "src/lib/payables/prepaid.ts"]) {
    const bad = strip(fs.readFileSync(path.join(root, f), "utf8")).match(/テスト|試験|サンプル|デモ|npm|お客様のご要望/g);
    ok(!bad, `${path.basename(f)}: 画面の言葉 (${bad?.join("・") ?? "問題なし"})`);
  }
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
