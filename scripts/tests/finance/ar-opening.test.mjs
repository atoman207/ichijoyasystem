/**
 * 以前の売掛残高の引き継ぎ (コンパスの売掛一覧。お客様のご依頼 2026-12-05) のテスト
 *   node scripts/tests/finance/ar-opening.test.mjs   (npm run test:finance)
 * 新システムで管理している売上の分を差し引く・カード・PayPay の入金待ちを未収入金に分ける・取り込み直し・消込で自動で減る
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-ar-opening-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "ar-opening-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-ar-opening",
  CRON_SECRET: "test-cron-ar-opening",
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
      return { msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, v instanceof Blob ? v : String(v));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const ARO = await imp("lib/ar-opening.ts");
const PLAN = await imp("lib/ar-opening-plan.ts");
const IMP = await imp("lib/ar-opening-import.ts");
const MATCHC = await imp("lib/ar-opening-match.ts");
const MODEL = await imp("lib/cashless/model.ts");
const MATCH = await imp("lib/cashless/match.ts");
const DEP = await imp("lib/accountant/deposits.ts");
const A = await imp("lib/actions/accountant.ts");

const at = "2026-11-01T00:00:00.000Z";
const admin = { id: "u_admin", name: "管理者", kana: "", role: "admin", storeId: "hq", active: true, email: "admin@example.test", createdAt: at, updatedAt: at };
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const cust = (id, name, o = {}) => ({ id, code: id, name, kana: "", type: "individual", storeId: "koshi", phone: "", email: "", postalCode: "", address: "", tags: [], notes: "", contacts: [], createdAt: at, updatedAt: at, ...o });
const order = (id, customerId, total, salesDate, o = {}) => ({ id, number: `O-${id}`, customerId, storeId: "koshi", title: "畳表替え", category: "tatami", status: "completed", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), items: [], history: [], progressNotes: [], source: "manual", workerIds: [], salesDate, completedAt: salesDate, createdBy: "u_admin", createdAt: at, updatedAt: at, ...o });
const inv = (id, customerId, orderId, total, issueDate, o = {}) => ({ id, number: `INV-${id}`, storeId: "koshi", customerId, orderId, status: "issued", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: 0, issueDate, dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at, ...o });
const KEY_CARD = MODEL.storeKeyOf("card", "架空の端末 合志");
const KEY_PP = MODEL.storeKeyOf("paypay", "架空の店舗 西");
const txn = (id, provider, date, amount, storeKey) => ({ id, provider, method: provider, keys: [id], date, time: "10:00", amount, kind: "sale", storeKey, sources: [], evidenceIds: [] });

await store.mutate((x) => {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [
    { id: MODEL.CASHLESS_SETTINGS_ID, value: { stores: { [KEY_CARD]: "koshi", [KEY_PP]: "nishi" } }, updatedBy: "u_admin", updatedAt: at },
    { id: "cashless_txns:2026-11", value: { list: [txn("tx102", "card", "2026-11-25", 27500, KEY_CARD), txn("tx108", "paypay", "2026-11-18", 44000, KEY_PP), txn("tx110", "card", "2026-11-22", 12000, KEY_CARD)] }, updatedBy: "u_admin", updatedAt: at },
  ];
  db.stores = [st("koshi", "合志店", "合志"), st("nishi", "西店", "西"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin];
  db.customers = [
    cust("c_s101", "架空 一郎"),
    cust("c_s102", "架空 二郎"),
    cust("cust_x", "架空 三郎の統合先"),
    cust("cust_y", "架空 四郎", { tags: ["旧コード:T-104"] }),
    cust("cust_z", "架空　龍太"),
    cust("c_s106", "架空 六子"),
    cust("c_s108", "架空 八郎", { storeId: "nishi" }),
    cust("c_s109", "架空 九郎"),
    cust("c_s110", "架空 十郎"),
  ];
  db.auditLogs = [{ id: "al1", at, userId: "u_admin", action: "delete", entity: "customer", entityId: "c_s103", entityLabel: "架空 三郎", summary: "統合", changes: [{ field: "mergeInto", before: "", after: "cust_x" }] }];
  db.orders = [
    order("o101", "c_s101", 31900, "2026-11-10"),
    order("o102", "c_s102", 22000, "2026-11-20", { status: "paid" }),
    order("oi102", "c_s102", 27500, "2026-11-25", { status: "paid", source: "import" }),
    order("o106", "c_s106", 8800, "2026-11-15"),
    order("o109", "c_s109", 30000, "2026-11-12"),
    order("oi110", "c_s110", 12000, "2026-11-22", { status: "paid", source: "import" }),
  ];
  db.invoices = [inv("i101", "c_s101", "o101", 31900, "2026-11-10"), inv("i102", "c_s102", "o102", 22000, "2026-11-20", { status: "paid", paidAmount: 22000 })];
  db.payments = [{ id: "p102", invoiceId: "i102", method: "card", amount: 22000, date: "2026-11-20", recordedBy: "u_admin", createdAt: at }];
  for (const k of Object.keys(x)) delete x[k];
  Object.assign(x, db);
});
const db = () => store.getDb();

const HEAD = "得意先区分,ID,得意先コード,得意先名（漢字）,得意先名（カナ）,前残,当月入金,当月売上,当残,対象年月,,";
const rowsCsv = [
  ["個人", "", "101", "架空　一郎", "ｶｸｳ ｲﾁﾛｳ", 0, 0, 31900, 31900],
  ["個人", "", "102", "架空　二郎", "ｶｸｳ ｼﾞﾛｳ", 0, 0, 49500, 49500],
  ["個人", "", "103", "架空　三郎", "ｶｸｳ ｻﾌﾞﾛｳ", 10000, 0, 0, 10000],
  ["個人", "", "104", "架空　四郎", "ｶｸｳ ｼﾛｳ", 5000, 0, 0, 5000, "焦げ付き"],
  ["個人", "", "105", "架空　竜太", "ｶｸｳ ﾘｭｳﾀ", 0, 0, 7000, 7000],
  ["個人", "", "106", "架空　六子", "ｶｸｳ ﾑﾂｺ", 0, 8800, 8800, 0],
  ["建設", "", "107", "存在しない建設", "ｿﾝｻﾞｲｼﾅｲ", 1, 0, 0, 1],
  ["個人", "", "108", "架空　八郎", "ｶｸｳ ﾊﾁﾛｳ", 0, 0, 44000, 44000],
  ["個人", "", "109", "架空　九郎", "ｶｸｳ ｸﾛｳ", 0, 10000, 30000, 20000],
];
const total = rowsCsv.reduce((a, r) => a + r[8], 0);
const makeCsv = (rows, fileTotal = total, ym = "2026 年 11 月") => [HEAD, ...rows.map((r) => [...r.slice(0, 9), ym, r[9] ?? "", ""].join(",")), `,,,,,,,,${fileTotal},,,`].join("\r\n") + "\r\n";
const bytes = (s) => new Uint8Array(Buffer.from(s, "utf8"));

section("1. 読み取りとお客様の照合");
{
  const parsed = IMP.readCompassCsv(bytes(makeCsv(rowsCsv)));
  eq([parsed.month, parsed.rows.length, parsed.total, parsed.fileTotal, parsed.settled.map((r) => r.code)], ["2026-11", 8, total, total, ["106"]], "当残のある行・当残 0 で動きのあった行 (照合の確かめ用)・合計の行");
  eq([parsed.rows[0].prev, parsed.rows[0].receipts, parsed.rows[0].sales, parsed.rows.find((r) => r.code === "104").note], [0, 0, 31900, "焦げ付き"], "前残・当月入金・当月売上・右の欄のメモ");
  const resolve = MATCHC.compassCustomerResolver(db());
  const by = (code, name) => {
    const m = resolve({ code, name });
    return m === MATCHC.UNMATCHED ? "none" : `${m.customer.id}/${m.by}`;
  };
  eq([by("101", "x"), by("103", "架空　三郎"), by("104", "x"), by("105", "架空　竜太"), by("107", "存在しない建設"), by("", "架空")], ["c_s101/code", "cust_x/merged", "cust_y/oldCode", "cust_z/name", "none", "none"], "得意先コード → 統合先 → 旧コードのタグ → 名前 (字体のゆれ 龍・竜) → 見つからない・短い名前は決めない");
}

section("2. 引き継ぐ額の計算 (二重にしない・入金待ちは未収入金)");
let plan;
{
  plan = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11");
  const row = (code) => plan.rows.find((r) => r.compass.code === code);
  eq([row("101").systemShare, row("101").opening, row("101").systemOpen], [31900, 0, 31900], "新システムの売上 (未入金) だけのお客様は全額を新システムで管理 = 引き継がない");
  eq([row("102").systemShare, row("102").systemWaiting, row("102").opening, row("102").receivable, row("102").waiting.map((w) => [w.kind, w.amount, w.by, w.txns.map((t) => t.id)])], [22000, 22000, 27500, 0, [["card", 27500, "order", ["tx102"]]]], "カードで払った新システムの売上 (未収入金) を差し引き、コンパスだけの売上のカードの決済は未収入金の行に");
  ok(row("102").checks.some((c) => /両方/.test(c)), "新システムの売上とコンパスだけの売上の両方があるお客様は確かめることに");
  eq([row("103").customerId, row("103").opening, row("104").customerId, row("105").customerId], ["cust_x", 10000, "cust_y", "cust_z"], "統合先・旧コード・名前のお客様にもつなぐ");
  eq([row("107").customerId, row("107").checks.length > 0, row("107").opening], [undefined, true, 1], "見つからない得意先はコンパスの名前のまま引き継ぎ、確かめることに");
  eq([row("108").waiting.map((w) => [w.kind, w.amount, w.by, w.storeId]), row("108").receivable], [[["paypay", 44000, "amount", "nishi"]], 0], "受注の決まらない決済は、残高が同じ額の行が 1 つだけなら推定で未収入金に");
  ok(row("108").checks.some((c) => /推定/.test(c)), "推定したことを確かめることに");
  eq([row("109").systemShare, row("109").opening], [20000, 0], "新システムの残高のほうが多いときは当残まで差し引き (マイナスにしない)");
  ok(row("109").checks.some((c) => /記録漏れ/.test(c)), "入金の記録の違いを確かめることに");
  eq(plan.unassigned.map((t) => [t.id, /残高がありません/.test(t.reason)]), [["tx110", true]], "コンパスの残高のないお客様の決済は分けない (入金済みとみなす)");
  eq(plan.systemOnly.map((s) => [s.customerId, s.open, s.compass?.code, s.compass?.receipts]), [["c_s106", 8800, "106", 8800]], "新システムでは未入金・コンパスでは入金済みのお客様 (コンパスの当月入金を添える)");
  eq([plan.totals.compass, plan.totals.systemShare, plan.totals.opening, plan.totals.receivable + plan.totals.waiting, plan.totals.card, plan.totals.paypay], [total, 31900 + 22000 + 20000, total - 73900, total - 73900, 27500, 44000], "合計: 当残 = 新システムで管理する分 + 引き継ぐ額 (売掛金 + 未収入金)");
  eq(plan.problems, [], "止める理由なし");
  const csv = PLAN.planCsvRows(plan, (id) => id ?? "");
  ok(csv[0].includes("引き継ぐ額") && csv.some((r) => r[0] === "新システムでは月末に未入金で、コンパスでは残高のないお客様 (新システムに入金の記録がない)"), "報告の一覧 (CSV) に計算・決済・違いの表");
}

section("3. 止める理由");
{
  const p1 = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv, total + 1))), "2026-11");
  ok(p1.problems.some((x) => /合計の行/.test(x)), "合計の行と行の合計が合わない CSV は取り込まない");
  const p2 = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-10");
  ok(p2.problems.some((x) => /対象年月/.test(x)), "CSV の月と選んだ月が違えば取り込まない");
  const r = await IMP.importCompassAr(bytes(makeCsv(rowsCsv, total + 1)), { userId: "u_admin", apply: true });
  ok(!r.applied && !ARO.arOpeningOf(db().settings), "止める理由があれば書かない");
}

section("4. 取込 (確認 → 書く)・取り込み直し");
let firstIds;
{
  let r = await IMP.importCompassAr(bytes(makeCsv(rowsCsv)), { userId: "u_admin", apply: false });
  ok(!r.applied && !ARO.arOpeningOf(db().settings), "確認だけでは書かない");
  r = await IMP.importCompassAr(bytes(makeCsv(rowsCsv)), { userId: "u_admin", apply: true });
  const o = ARO.arOpeningOf(db().settings);
  ok(r.applied && o?.month === "2026-11", "取り込む");
  const main = (code) => o.rows.find((x) => x.code === code && !x.txns?.length);
  const wait = (code) => o.rows.find((x) => x.code === code && x.txns?.length);
  eq([main("102").amount, main("102").compass, main("102").systemShare, wait("102").amount, wait("102").waiting, wait("102").txns], [0, { prev: 0, receipts: 0, sales: 49500, balance: 49500 }, 22000, 27500, "card", [{ id: "tx102", date: "2026-11-25", amount: 27500 }]], "売掛金の行 (コンパスの数字つき) と未収入金の行");
  eq([main("104").note, wait("108").storeId, wait("108").note], ["焦げ付き", "nishi", "金額から推定した入金待ち"], "メモ・決済の店舗・推定の印");
  eq(o.rows.reduce((a, x) => a + x.amount, 0), total - 73900, "引き継いだ額の合計");
  ok(db().auditLogs.some((l) => l.entityId === ARO.AR_OPENING_ID && l.action === "import" && l.changes?.some((c) => c.field === "openingTotal")), "変更履歴 (前後の合計つき)");
  // 回収を記録してから取り込み直す
  const res = await act(admin, () => A.recordArOpening(form({ id: main("104").id, date: "2026-12-03", amount: 2000, method: "transfer", returnTo: "/finance/month?view=opening" })));
  ok(!res.err, `回収を記録 (${res.msg ?? res.err})`);
  firstIds = o.rows.map((x) => x.id).sort();
  r = await IMP.importCompassAr(bytes(makeCsv(rowsCsv)), { userId: "u_admin", apply: true });
  const o2 = ARO.arOpeningOf(db().settings);
  eq([o2.rows.map((x) => x.id).sort(), ARO.openingBalance(o2.rows.find((x) => x.code === "104"))], [firstIds, 3000], "取り込み直しても行の ID と回収の記録は残る (何度でも同じ)");
}

section("5. 決済会社からの入金の消込で未収入金の行が自動で減る");
{
  await store.mutate((x) => {
    x.settings.push({ id: "payment_settlements", value: { list: [{ id: "sb1", date: "2026-12-10", kinds: ["card"], gross: 0, deposit: 27000, fee: 500, paymentIds: [], storeIds: ["koshi"], legacy: { gross: 27500, count: 1, parts: [{ storeId: "koshi", kind: "card", amount: 27500, count: 1 }], txnIds: ["tx102"] }, by: "u_admin", at }] }, updatedBy: "u_admin", updatedAt: at });
  });
  const o = ARO.arOpeningOf(db().settings);
  const w = o.rows.find((x) => x.code === "102" && x.txns?.length);
  eq([ARO.openingBalance(w), w.receipts.map((x) => [x.date, x.amount, x.settleId])], [0, [["2026-12-10", 27500, "sb1"]]], "消込の日に回収 (保存はしない)");
  eq([ARO.openingWaiting(o, "2026-12", () => true).some((x) => x.row.id === w.id), ARO.openingWaiting(o, "2026-11", () => true).length], [false, 0], "12 月末の未収入金の明細から消える");
  const raw = db().settings.find((s) => s.id === ARO.AR_OPENING_ID).value.rows.find((x) => x.id === w.id);
  eq(raw.receipts, [], "保存した行には自動の回収を入れない");
  const dep = DEP.depositReport(db(), "2026-12", () => true);
  ok(!dep.list.some((d) => d.kind === "opening" && d.details.some((x) => x.amount === 27500)), "入金の内訳では以前の残高の回収として数えない (消込の振込で数える)");
  const res = await act(admin, () => A.recordArOpening(form({ id: w.id, remove: `settle:sb1:tx102`, returnTo: "/finance/month?view=opening" })));
  ok(/消込/.test(res.err ?? ""), "自動の回収は画面から取り消せない");
  await store.mutate((x) => {
    x.settings = x.settings.filter((s) => s.id !== "payment_settlements");
  });
  eq(ARO.openingBalance(ARO.arOpeningOf(db().settings).rows.find((x) => x.id === w.id)), 27500, "消込を取り消すと戻る");
}

section("5b. 月末までに銀行に入った決済 (コンパスが入金を処理していない)");
{
  await store.mutate((x) => {
    x.settings.push({ id: "payment_settlements", value: { list: [{ id: "sb0", date: "2026-11-28", kinds: ["paypay"], gross: 0, deposit: 43000, fee: 1000, paymentIds: [], storeIds: ["nishi"], legacy: { gross: 44000, count: 1, parts: [{ storeId: "nishi", kind: "paypay", amount: 44000, count: 1 }], txnIds: ["tx108"] }, by: "u_admin", at }] }, updatedBy: "u_admin", updatedAt: at });
  });
  const p = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11", ARO.arOpeningOf(db().settings));
  eq(p.rows.find((r) => r.compass.code === "108").waiting.map((w) => w.amount), [44000], "コンパスの残高に入っていれば未収入金の行に分ける");
  await IMP.importCompassAr(bytes(makeCsv(rowsCsv)), { userId: "u_admin", apply: true });
  const o = ARO.arOpeningOf(db().settings);
  const w = o.rows.find((x) => x.code === "108" && x.txns?.length);
  eq([w.amount, ARO.openingBalance(w), ARO.openingInMonth(o, "2026-12", () => true).some((x) => x.row.id === w.id)], [44000, 0, false], "11 月の消込の回収で 0 になり、12 月の前残に入らない");
  eq(PLAN.openingChecks(db(), o).unassigned.map((t) => t.id), ["tx110"], "月末までに入った決済は確かめることに出さない");
  await store.mutate((x) => {
    x.settings = x.settings.filter((s) => s.id !== "payment_settlements");
  });
}

section("5c. 前の月の決済で月内に銀行に入ったもの (入金の明細の入金日)");
{
  // 10 月の決済 (11/4 に入金。入金の明細で入金日が分かる) は、同じお客様の 11 月の入金待ちの決済より後に分け、分けられなければ入金済み
  await store.mutate((x) => {
    x.orders.push(order("oi102b", "c_s102", 5500, "2026-10-15", { status: "paid", source: "import" }));
    x.settings.push({ id: "cashless_txns:2026-10", value: { list: [{ ...txn("txo1", "card", "2026-10-15", 5500, KEY_CARD), payoutDate: "2026-11-04" }, { ...txn("txo2", "card", "2026-10-20", 3300, KEY_CARD), payoutDate: "2026-11-04" }] }, updatedBy: "u_admin", updatedAt: at });
  });
  const p = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11");
  const r = p.rows.find((x) => x.compass.code === "102");
  eq([r.waiting.map((w) => [w.kind, w.amount, w.txns.map((t) => t.id)]), r.checks.some((c) => /のうち/.test(c))], [[["card", 27500, ["tx102"]]], false], "残高は月末に入金待ちの決済 (11/25) から分ける (前の月の入金済みの決済に取られない)");
  eq(p.unassigned.map((t) => t.id), ["tx110"], "月末までに入金された決済で分けられないものは入金済み (確かめることに出さない)");
  eq(PLAN.openingChecks(db(), ARO.arOpeningOf(db().settings)).unassigned.map((t) => t.id), ["tx110"], "取込のあとの確かめにも出さない");
  await store.mutate((x) => {
    x.orders = x.orders.filter((o) => o.id !== "oi102b");
    x.settings = x.settings.filter((s) => s.id !== "cashless_txns:2026-10");
  });
}

section("6. 取込のあとの確かめ");
{
  let ck = PLAN.openingChecks(db(), ARO.arOpeningOf(db().settings));
  eq([ck.changed.length, ck.unassigned.map((t) => t.id), ck.totals.compass, ck.totals.systemShare], [0, ["tx110"], total, 73900], "取り込んだときのまま");
  await store.mutate((x) => {
    x.payments.push({ id: "p101", invoiceId: "i101", method: "transfer", amount: 31900, date: "2026-11-29", recordedBy: "u_admin", createdAt: at });
  });
  ck = PLAN.openingChecks(db(), ARO.arOpeningOf(db().settings));
  eq(ck.changed.length, 0, "新システムで 11 月の入金を記録しても、コンパスの当月入金にない入金はコンパスで未処理とみなすので、差し引く額は変わらない (二重に引き継がない)");
  let p = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11", ARO.arOpeningOf(db().settings));
  const r101 = p.rows.find((r) => r.compass.code === "101");
  eq([r101.systemOpen, r101.systemUnprocessed, r101.opening], [0, 31900, 0], "入金を記録した売上: 売掛金 0・コンパスで未処理の入金 31,900 円を差し引く");
  ok(r101.checks.some((c) => /コンパスで入金の処理がされずに/.test(c)), "コンパスで未処理とみなしたことを確かめることに");
  // コンパスの当月入金で説明できる入金は差し引かない (当月入金 10,000 円 = 新システムの入金 10,000 円)
  await store.mutate((x) => {
    x.invoices.push(inv("i109", "c_s109", "o109", 30000, "2026-11-12"));
    x.payments.push({ id: "p109", invoiceId: "i109", method: "transfer", amount: 10000, date: "2026-11-15", recordedBy: "u_admin", createdAt: at });
  });
  p = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11", ARO.arOpeningOf(db().settings));
  const r109 = p.rows.find((r) => r.compass.code === "109");
  eq([r109.systemOpen, r109.systemUnprocessed, r109.systemShare, r109.opening, r109.checks.some((c) => /記録漏れ/.test(c))], [20000, 0, 20000, 0, false], "コンパスも同じ入金を処理していれば、新システムの売掛金だけを差し引く (記録の違いもなくなる)");
  // 取込のあとに新システムの売上が増えると知らせる
  await store.mutate((x) => {
    x.orders.push(order("o105", "cust_z", 3000, "2026-11-30"));
  });
  ck = PLAN.openingChecks(db(), ARO.arOpeningOf(db().settings));
  eq(ck.changed.map((c) => [c.row.code, c.saved, c.now]), [["105", 0, 3000]], "取込のあとに 11 月の売上を登録すると、差し引いた額が変わったことを知らせる");
  const r = await IMP.importCompassAr(bytes(makeCsv(rowsCsv)), { userId: "u_admin", apply: true });
  const o = ARO.arOpeningOf(db().settings);
  eq([r.applied, o.rows.find((x) => x.code === "105" && !x.txns?.length).amount, o.rows.find((x) => x.code === "101" && !x.txns?.length).amount, PLAN.openingChecks(db(), o).changed.length], [true, 4000, 0, 0], "取り込み直すと計算し直す (コンパスだけの売上の残りを引き継ぐ)");
}

section("6b. 月内に銀行に入ったカードの入金 (新システムで消込済み)");
{
  const before = ARO.arOpeningOf(db().settings);
  await store.mutate((x) => {
    x.payments.find((y) => y.id === "p102").settledOn = "2026-11-28";
  });
  const p = PLAN.planArOpening(db(), IMP.readCompassCsv(bytes(makeCsv(rowsCsv))), "2026-11", before);
  const r102 = p.rows.find((r) => r.compass.code === "102");
  eq([r102.systemWaiting, r102.systemUnprocessed, r102.systemShare, r102.opening], [0, 22000, 22000, 27500], "コンパスの当月入金になければ、消込済みのカードの入金も差し引く (二重にしない)");
  eq(PLAN.openingChecks(db(), before).changed.length, 0, "取込のあとに消込をしても差し引く額は変わらない");
  const csv = PLAN.planCsvRows(p, (id) => id ?? "");
  ok(csv[0].includes("新システムだけで記録した月内の入金"), "報告の一覧に列");
  await store.mutate((x) => {
    delete x.payments.find((y) => y.id === "p102").settledOn;
  });
}

section("7. 画面の取込 (Server Action)");
{
  const file = new File([makeCsv(rowsCsv)], "売掛一覧.csv", { type: "text/csv" });
  const r = await act(admin, () => A.importArOpening(form({ file, returnTo: "/finance/month?view=opening" })));
  ok(/売掛金/.test(r.msg ?? "") && /未収入金/.test(r.msg ?? ""), `取り込んだ結果を知らせる (${r.msg ?? r.err})`);
  const bad = new File([makeCsv(rowsCsv, total + 5)], "売掛一覧.csv", { type: "text/csv" });
  const r2 = await act(admin, () => A.importArOpening(form({ file: bad, returnTo: "/finance/month?view=opening" })));
  ok(/合計の行/.test(r2.err ?? ""), "合計の合わない CSV は断る");
  void MATCH;
}

section("8. 手で登録する振替伝票 (以前のシステムで入金処理した商品券の使用)");
{
  const TS = await imp("lib/transfer-slips.ts");
  const MS = await imp("lib/actions/manual-slips.ts");
  const MSL = await imp("lib/manual-slips.ts");
  const q = { from: "2026-11-01", to: "2026-11-30" };
  const before = TS.accountMoves(db(), q);
  let r = await act(admin, () => MS.addManualSlip(form({ date: "2026-11-20", storeId: "koshi", customer: "架空 一郎", voucher: "own", face: 11000, sold: 10000, returnTo: "/accounting?tab=slips&month=2026-11" })));
  ok(!r.err, `登録 (${r.msg ?? r.err})`);
  r = await act(admin, () => MS.addManualSlip(form({ date: "2026-11-21", storeId: "nishi", customer: "架空 八郎", voucher: "external", face: 5000, returnTo: "/accounting?tab=slips" })));
  ok(!r.err, "自治体などの商品券も登録");
  r = await act(admin, () => MS.addManualSlip(form({ date: "2026-11-21", storeId: "nishi", customer: "架空 八郎", voucher: "own", face: 5000, sold: 6000, returnTo: "/accounting?tab=slips" })));
  ok(/販売した額/.test(r.err ?? ""), "販売した額が額面より多いと断る");
  r = await act(admin, () => MS.addManualSlip(form({ date: "2099-01-01", storeId: "nishi", customer: "架空 八郎", voucher: "own", face: 5000, returnTo: "/accounting?tab=slips" })));
  ok(/日付/.test(r.err ?? ""), "先の日付は断る");
  const slips = TS.transferSlips(db(), q).filter((x) => x.key.startsWith("ms:"));
  const s = (await imp("lib/accounting.ts")).accountingSettings(db());
  eq(slips.map((x) => [x.kind, x.debit, x.credit, x.amount]), [["voucher", s.voucherOwn, s.receivable, 10000], ["voucher", s.voucherPremium, s.receivable, 1000], ["voucher", s.voucherReceivable, s.receivable, 5000]], "振替伝票: 商品券 / 売掛金 (自社のプレミアム分は自社の負担の科目に分ける・自治体などは換金の科目)");
  eq(TS.accountMoves(db(), q), before, "残高の確認には入れない (販売・換金の記録がこのシステムにないため)");
  const list = MSL.manualSlipsOf(db().settings, "2026-11");
  r = await act({ ...admin, role: "store_staff", storeId: "koshi" }, () => MS.deleteManualSlip(form({ id: list[0].id, month: "2026-11", returnTo: "/accounting?tab=slips" })));
  ok(/本部/.test(r.err ?? ""), "店舗スタッフは削除できない");
  r = await act(admin, () => MS.deleteManualSlip(form({ id: list[0].id, month: "2026-11", returnTo: "/accounting?tab=slips" })));
  eq([MSL.manualSlipsOf(db().settings, "2026-11").length, db().auditLogs.filter((l) => l.entityLabel === "振替伝票 (手で登録)").map((l) => l.action)], [1, ["create", "create", "delete"]], "削除と変更履歴");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
