/**
 * 経理の第 2 段階: 銀行の入出金明細の取込と照合 のテスト
 *   node scripts/tests/finance/bank.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (銀行・口座・お客様・仕入先はすべて架空)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bank-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bank-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bank",
  CRON_SECRET: "test-cron-bank",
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
const iconv = createRequire(import.meta.url)("iconv-lite");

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
const upload = (fields, files) => {
  const fd = form(fields);
  for (const [name, buf] of files) fd.append("files", new File([buf], name));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const P = await imp("lib/bank/parse.ts");
const L = await imp("lib/bank/lines.ts");
const M = await imp("lib/bank/match.ts");
const EV = await imp("lib/evidence/evidence.ts");
const EVS = await imp("lib/evidence/store.ts");
const XW = await imp("lib/xlsx-write.ts");
const A = await imp("lib/actions/bank.ts");
const A_PUR = await imp("lib/actions/purchases.ts");

const at = "2026-09-01T00:00:00.000Z";
const u = (id, role, storeId, name = id, kana = "") => ({ id, name, kana, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi", "山田 太郎", "ヤマダ タロウ");
const st = (id, name, kind = "store") => ({ id, code: id, name, shortName: name, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });

/* ---------------- 架空のデータ ---------------- */
function baseDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店"), st("tamana", "玉名店"), st("hq", "本部", "hq")];
  db.users = [admin, office, mgr, staff];
  const cu = (id, name, kana, o = {}) => ({ id, code: id, name, kana, type: "individual", storeId: "koshi", phone: "", email: "", postalCode: "", address: "", tags: [], notes: "", contacts: [], createdAt: at, updatedAt: at, ...o });
  db.customers = [cu("cu1", "青木 花子", "アオキ ハナコ"), cu("cu2", "森 次郎", "モリ ジロウ"), cu("cu3", "みなと工務店", "ミナトコウムテン", { type: "corporate" }), cu("cu4", "川口 三郎", "カワグチ サブロウ")];
  const inv = (id, customerId, total, issueDate, o = {}) => ({ id, number: `INV-${id}`, storeId: "koshi", customerId, status: "issued", title: "畳表替え", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: 0, issueDate, dueDate: "2099-12-31", items: [], createdAt: at, updatedAt: at, ...o });
  db.invoices = [inv("i1", "cu1", 55000, "2026-09-20"), inv("i2", "cu1", 33000, "2026-09-25"), inv("i3", "cu2", 110000, "2026-09-26"), inv("i4", "cu3", 22000, "2026-09-10"), inv("i5", "cu3", 44000, "2026-09-15"), inv("i6", "cu4", 66000, "2026-09-28"), inv("i7", "cu4", 20000, "2026-09-28", { paidAmount: 20000, status: "partially_paid", total: 40000 })];
  const pay = (id, invoiceId, o) => ({ id, invoiceId, recordedBy: "u_admin", createdAt: at, ...o });
  db.payments = [
    pay("pc1", "i6", { method: "card", amount: 20000, date: "2026-10-02" }),
    pay("pc2", "i6", { method: "card", amount: 30000, date: "2026-10-03" }),
    pay("pp1", "i6", { method: "paypay", amount: 10000, date: "2026-10-04" }),
    pay("pt1", "i7", { method: "transfer", amount: 20000, date: "2026-10-12" }),
    pay("ps1", "i7", { method: "card", amount: 9900, date: "2026-09-01", settledOn: "2026-10-14", settleId: "set_old" }),
  ];
  db.settings.push({ id: "payment_settlements", value: { list: [{ id: "set_old", date: "2026-10-14", kinds: ["card"], gross: 9900, deposit: 9580, fee: 320, paymentIds: ["ps1"], storeIds: ["koshi"], by: "u_admin", at }] }, updatedBy: "u_admin", updatedAt: at });
  const sup = (id, name, kana, payMethod, payProfile = {}) => ({ id, name, kana, category: "畳表", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod, payProfile, createdAt: at, updatedAt: at });
  db.suppliers = [sup("s1", "みどり材料", "ミドリザイリヨウ", "transfer", { fee: 440, feeBearer: "ours" }), sup("s2", "そら建材", "ソラケンザイ", "bulk_transfer", { fee: 440, feeBearer: "ours" }), sup("s3", "うみ表具", "ウミヒヨウグ", "transfer", { fee: 330, feeBearer: "theirs" })];
  const pur = (id, supplierId, amount, o = {}) => ({ id, number: `PUR-${id}`, supplierId, storeId: "koshi", invoiceDate: "2026-09-30", dueDate: "2026-10-31", scheduledPayDate: "2026-10-31", amount, taxAmount: 0, account: "畳材料", description: "", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at, ...o });
  db.purchases = [pur("a1", "s1", 33000), pur("b1", "s2", 30000), pur("b2", "s2", 20000), pur("c1", "s3", 16500)];
  db.settings.push({ id: "bulk_transfer:bt1", value: { id: "bt1", no: "FB-202610-1", month: "2026-10", date: "2026-10-30", rows: [{ supplierId: "s2", name: "そら建材", purchaseIds: ["b1", "b2"], invoiced: 50000, offset: 0, add: 0, adjustIds: [], fee: 440, feeBearer: "ours", amount: 50000, bank: {}, books: ["payable"] }], count: 1, total: 50000, by: "u_admin", at, outputs: [] }, updatedBy: "u_admin", updatedAt: at });
  db.settings.push({ id: "recurring_payments", value: { items: [{ id: "r1", name: "電気料金", storeId: "koshi", account: "水道光熱費", amount: 5500, method: "debit", day: 27, every: 1, from: "2026-01", active: true }], done: {} }, updatedBy: "u_admin", updatedAt: at });
  db.expenses = [{ id: "e1", number: "EXP-1", storeId: "koshi", submittedBy: "u_staff", date: "2026-10-05", vendor: "ホームセンター", amount: 4400, taxAmount: 400, account: "消耗品費", paymentMethod: "transfer", description: "", status: "approved", source: "manual", createdAt: at, updatedAt: at }];
  const cash = (id, date, direction, amount, account) => ({ id, number: `CASH-${id}`, storeId: "koshi", date, direction, amount, account, description: "", source: "manual", recordedBy: "u_admin", createdAt: at, updatedAt: at });
  db.cashEntries = [cash("k0", "2026-09-01", "in", 100000, "前期繰越"), cash("k1", "2026-10-10", "out", 30000, "銀行預入"), cash("k2", "2026-10-20", "in", 20000, "銀行引出")];
  db.cashEntries[0].source = "opening";
  return db;
}
async function reset(db = baseDb()) {
  await store.mutate((x) => {
    for (const k of Object.keys(db)) x[k] = db[k];
  });
}
const db = () => store.getDb();
const lineBy = (pred) => L.bankLines(db().settings).find(pred);
const cands = (l) => M.lineCandidates(M.matchContext(db()), l, 20);

/* ---------------- ファイルの見本 (架空) ---------------- */
const CSV_TWO = [
  "入出金明細照会",
  "口座,普通 ****1234",
  "",
  "日付,摘要,お引出し,お預入れ,残高",
  '2026/10/05,振込 ｱｵｷ ﾊﾅｺ,,"55,000","1,055,000"',
  '2026/10/06,振込 ﾓﾘ ｼﾞﾛｳ,,"109,780","1,164,780"',
  '2026/10/11,ATM ｹﾞﾝｷﾝ,,"30,000","1,194,780"',
  '2026/10/16,振込 ｶ)ﾐﾅﾄｺｳﾑﾃﾝ,,"66,000","1,260,780"',
  '2026/10/16,ｶ-ﾄﾞ ﾀｲﾑｽﾞﾍﾟｲ,,"48,380","1,309,160"',
  '2026/10/16,ｶ-ﾄﾞ ﾆｺｽ,,"9,580","1,318,740"',
  '2026/10/27,ﾃﾞﾝｷﾘﾖｳｷﾝ,"5,500",,"1,313,240"',
  '2026/10/30,ｿｳｺﾞｳﾌﾘｺﾐ,"50,440",,"1,262,800"',
  '2026/10/31,振込 ﾐﾄﾞﾘｻﾞｲﾘﾖｳ,"33,440",,"1,229,360"',
  '2026/10/31,振込 ﾔﾏﾀﾞ ﾀﾛｳ,"4,400",,"1,224,960"',
  '2026/10/31,振込 ｳﾐﾋﾖｳｸﾞ,"16,170",,"1,208,790"',
  '2026/10/31,ﾘｿｸ,,12,"1,208,802"',
  "合計,,\"109,510\",\"318,752\",",
].join("\r\n");

const sjis = (s) => Buffer.from([...s].map((ch) => {
  const c = ch.charCodeAt(0);
  if (c < 0x80) return c;
  if (c >= 0xff61 && c <= 0xff9f) return c - 0xff61 + 0xa1;
  throw new Error(`使えない文字 ${ch}`);
}));
const fld = (v, w, num = false) => {
  const b = sjis(String(v));
  if (b.length > w) throw new Error(`長すぎる ${v}`);
  const pad = Buffer.from((num ? "0" : " ").repeat(w - b.length));
  return num ? Buffer.concat([pad, b]) : Buffer.concat([b, pad]);
};
const rec = (parts) => {
  const b = Buffer.concat(parts.map(([v, w, n]) => fld(v, w, n)));
  if (b.length !== 200) throw new Error(`200 バイトでない ${b.length}`);
  return b;
};
function zengin({ last4 = "1234", code = "03", lines, opening = 1000000, trailer = true, newline = "\r\n", trailerFix = {} }) {
  const head = rec([["1", 1], [code, 2], ["0", 1], ["081101", 6], ["081001", 6], ["081031", 6], ["0999", 4], ["ﾐﾄﾞﾘｷﾞﾝｺｳ", 15], ["123", 3], ["ﾎﾝﾃﾝ", 15], ["", 3], ["1", 1], [`000000${last4}`, 10], ["ｶ)ﾐﾄﾞﾘｼﾖｳｼﾞ", 40], ["1", 1], ["0", 1], [opening, 14, true], ["", 71]]);
  let bal = opening;
  let inC = 0, inT = 0, outC = 0, outT = 0;
  const data = lines.map((l, i) => {
    if (l.dir === "1") {
      inC += 1;
      inT += l.amount;
      bal += l.amount;
    } else {
      outC += 1;
      outT += l.amount;
      bal -= l.amount;
    }
    return rec([["2", 1], [String(i + 1).padStart(8, "0"), 8], [l.date, 6], [l.date, 6], [l.dir, 1], [l.kind ?? "11", 2], [l.amount, 12, true], [0, 12, true], ["000000", 6], ["000000", 6], [" ", 1], ["", 7], ["", 3], ["", 10], [l.payer ?? "", 48], ["", 15], ["", 15], [l.summary ?? "", 20], ["", 20], ["", 1]]);
  });
  const t = { inC, inT, outC, outT, bal, ...trailerFix };
  const tail = rec([["8", 1], [t.inC, 6, true], [t.inT, 13, true], [t.outC, 6, true], [t.outT, 13, true], ["1", 1], [t.bal, 14, true], [lines.length + 2, 7, true], ["", 139]]);
  const end = rec([["9", 1], ["", 199]]);
  const recs = [head, ...data, ...(trailer ? [tail] : []), end];
  return newline ? Buffer.concat(recs.flatMap((r) => [r, Buffer.from(newline)])) : Buffer.concat(recs);
}

/* ================================================================ */
section("1. 表の形の明細 (CSV・Excel) の読み取り");
{
  const parts = P.parseBankFile("meisai.csv", Buffer.from(CSV_TWO), { refDate: "2026-12-01" });
  eq(parts.length, 1, "1 つの表");
  const p = parts[0];
  eq([p.format, p.errors, p.lines.length, p.from, p.to], ["table", [], 12, "2026-10-05", "2026-10-31"], "見出しの前の行・合計の行は読まない");
  eq(p.lines.slice(0, 2).map((l) => [l.date, l.dir, l.amount, l.description, l.balance]), [["2026-10-05", "in", 55000, "振込 ｱｵｷ ﾊﾅｺ", 1055000], ["2026-10-06", "in", 109780, "振込 ﾓﾘ ｼﾞﾛｳ", 1164780]], "日付・入出金・金額・摘要・残高");
  eq(p.lines.filter((l) => l.dir === "out").map((l) => l.amount), [5500, 50440, 33440, 4400, 16170], "お引出しの列は出金");
  ok(p.warnings.some((w) => /1 行/.test(w)), `日付のない合計の行は知らせる (${p.warnings.join(" / ")})`);

  // 入出金区分 + 金額の 1 列・新しい順・Shift_JIS
  const kubun = ["取引日,入出金区分,取引金額,お取引内容,振込依頼人名,差引残高", "2026/10/03,出金,\"1,100\",ﾃｽｳﾘﾖｳ,,998900", "2026/10/02,入金,\"2,000\",振込,ｶﾜｸﾞﾁ ｻﾌﾞﾛｳ,1000000", "2026/10/01,出金,500,ｶ-ﾄﾞ,,998000"].join("\n");
  const k = P.parseBankFile("kubun.csv", iconv.encode(kubun, "Shift_JIS"), { refDate: "2026-12-01" })[0];
  eq(k.lines.map((l) => [l.date, l.dir, l.amount, l.payer ?? "", l.balance]), [["2026-10-01", "out", 500, "", 998000], ["2026-10-02", "in", 2000, "ｶﾜｸﾞﾁ ｻﾌﾞﾛｳ", 1000000], ["2026-10-03", "out", 1100, "", 998900]], "入出金区分 + 金額・振込依頼人名の列・新しい順は古い順に直す・Shift_JIS");

  // 符号つきの金額 1 列・年のない日付・和暦
  const signed = ["お取引日,お取引内容,金額", "R8.10.01,振込 ｱｵｷ,\"3,300\"", "令和8年10月2日,ﾃｽｳﾘﾖｳ,-330", "10/03,ｼﾞﾄﾞｳﾌﾘｶｴ,△550"].join("\n");
  eq(P.parseBankFile("signed.csv", Buffer.from(signed), { refDate: "2026-12-01" })[0].lines.map((l) => [l.date, l.dir, l.amount]), [["2026-10-01", "in", 3300], ["2026-10-02", "out", 330], ["2026-10-03", "out", 550]], "符号つきの金額 (-・△)・和暦・年のない日付");

  // Excel (.xlsx)
  const xlsx = XW.writeXlsx([{ name: "表紙", rows: [["入出金明細"]] }, { name: "明細", rows: [["お取引日", "お取引内容", "お預入金額", "お引出金額", "残高"], ["2026-10-05", "振込 ｱｵｷ ﾊﾅｺ", 55000, "", 1055000], ["2026-10-07", "ﾃｽｳﾘﾖｳ", "", 220, 1054780]] }]);
  const x = P.parseBankFile("meisai.xlsx", xlsx, { refDate: "2026-12-01" });
  eq([x.length, x[0].part, x[0].lines.map((l) => [l.dir, l.amount, l.balance])], [1, "明細", [["in", 55000, 1055000], ["out", 220, 1054780]]], "Excel は明細の見出しのあるシートだけ");

  const bad = P.parseBankFile("other.csv", Buffer.from("名前,電話\nあ,1"), { refDate: "2026-12-01" });
  ok(bad[0].errors.length && /見出し/.test(bad[0].errors[0]), "明細の見出しがないファイルは分かる言葉で断る");
  const both = P.parseBankFile("both.csv", Buffer.from("日付,摘要,お引出し,お預入れ\n2026/10/01,x,100,200"), { refDate: "2026-12-01" })[0];
  ok(/両方/.test(both.errors[0] ?? ""), "入金と出金の両方に金額のある行は誤り");
}

section("2. 全銀協の形式 (入出金取引明細)");
{
  const lines = [{ date: "081005", dir: "1", amount: 55000, payer: "ｱｵｷ ﾊﾅｺ" }, { date: "081031", dir: "2", amount: 33440, payer: "ﾐﾄﾞﾘｻﾞｲﾘﾖｳ", summary: "ﾌﾘｺﾐ" }, { date: "081031", dir: "1", amount: 12, kind: "14", summary: "ﾘｿｸ" }];
  const file = zengin({ lines });
  ok(P.looksZengin(new Uint8Array(file)), "全銀協の形式と見分ける");
  const z = P.parseBankFile("meisai.txt", file, { refDate: "2026-12-01" });
  eq([z.length, z[0].format, z[0].errors, z[0].from, z[0].to, z[0].opening], [1, "zengin", [], "2026-10-01", "2026-10-31", 1000000], "ヘッダー: 期間 (令和の年)・取引前残高");
  eq(z[0].account, { bankCode: "0999", bankName: "ﾐﾄﾞﾘｷﾞﾝｺｳ", branchCode: "123", branchName: "ﾎﾝﾃﾝ", type: "ordinary", last4: "1234", holder: "ｶ)ﾐﾄﾞﾘｼﾖｳｼﾞ" }, "口座 (番号は下 4 桁だけ)");
  eq(z[0].lines.map((l) => [l.date, l.dir, l.amount, l.payer ?? "", l.kindLabel, l.balance]), [["2026-10-05", "in", 55000, "ｱｵｷ ﾊﾅｺ", "振込", 1055000], ["2026-10-31", "out", 33440, "ﾐﾄﾞﾘｻﾞｲﾘﾖｳ", "振込", 1021560], ["2026-10-31", "in", 12, "", "振替", 1021572]], "明細: 入払区分・取引区分・振込依頼人名・取引前残高からの残高");
  eq(P.parseBankFile("x.dat", zengin({ lines, newline: "" }), { refDate: "2026-12-01" })[0].lines.length, 3, "改行のない 200 バイトの続きも読む");
  ok(/振込入金通知/.test(P.parseBankFile("x.dat", zengin({ lines, code: "01" }), { refDate: "2026-12-01" })[0].errors.join("")), "振込入金通知 (種別 01) は断る");
  ok(/トレーラーの入金の合計/.test(P.parseBankFile("x.dat", zengin({ lines, trailerFix: { inT: 1 } }), { refDate: "2026-12-01" })[0].errors.join("")), "トレーラーの合計が合わなければ誤り");
  ok(/トレーラー/.test(P.parseBankFile("x.dat", zengin({ lines, trailer: false }), { refDate: "2026-12-01" })[0].errors.join("")), "トレーラーがなければ誤り (途中で切れたファイル)");
  eq(P.zenginDate("261005", 2026), "2026-10-05", "西暦の下 2 桁の日付も読む");
  eq(P.accountMismatch(z[0].account, { last4: "9999" }), "口座番号の下 4 桁が違います (ファイル ****1234)", "登録した口座と違う");
}

section("3. 口座の登録と明細の取込 (二重の取込・残高のつながり・証憑)");
let acc;
{
  await reset();
  let r = await act(mgr, () => A.saveBankAccount(form({ bank: "みどり銀行", last4: "1234" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は口座を登録できない");
  r = await act(office, () => A.saveBankAccount(form({ bank: "みどり銀行", last4: "12345678" })));
  ok(/下 4 桁/.test(r.err ?? ""), "口座番号は下 4 桁だけ");
  r = await act(office, () => A.saveBankAccount(form({ bank: "みどり銀行", branch: "本店", type: "ordinary", last4: "1234", bankCode: "0999", branchCode: "123", nickname: "メイン" })));
  ok(!r.err && /保存しました/.test(r.msg ?? ""), `口座を登録 (${r.msg ?? r.err})`);
  acc = L.bankAccounts(db().settings)[0];
  eq([acc.bank, acc.last4, acc.active], ["みどり銀行", "1234", true], "口座の記録 (下 4 桁)");
  ok(!JSON.stringify(db().settings).includes("00000001234"), "口座番号の全部は保存しない");

  r = await act(office, () => A.importBankFiles(upload({ accountId: acc.id }, [["meisai.csv", Buffer.from(CSV_TWO)]])));
  ok(/新しい明細 12 行/.test(r.msg ?? ""), `取込 (${r.msg ?? r.err})`);
  eq(r.sp?.get("tab"), "unmatched", "取り込んだら合わない明細へ");
  eq([L.bankLines(db().settings).length, db().settings.some((s) => s.id === `bank_lines:${acc.id}:2026-10`)], [12, true], "口座・月ごとの行に保存");
  const ev = EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement");
  eq([ev.length, ev[0]?.files.length, ev[0]?.refs[0]?.type], [1, 1, "bank_import"], "元のファイルを証憑 (入出金明細) として保存");
  const f = await EVS.readEvidenceFile(ev[0], 0);
  ok(f && f.bytes.toString() === CSV_TWO, "証憑のファイルの中身は元のまま");

  r = await act(office, () => A.importBankFiles(upload({ accountId: acc.id }, [["meisai.csv", Buffer.from(CSV_TWO)]])));
  ok(/新しい明細 0 行.*取込済みの 12 行/.test(r.msg ?? ""), `同じファイルをもう一度: 増えない (${r.msg})`);
  eq([L.bankLines(db().settings).length, EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length], [12, 1], "明細も証憑も二重にならない");

  // 期間の重なるファイル (前の 1 行 + 新しい 1 行)・残高のつながりが切れている
  const more = ["日付,摘要,お引出し,お預入れ,残高", '2026/10/31,ﾘｿｸ,,12,"1,208,802"', '2026/11/02,振込 ｶﾜｸﾞﾁ ｻﾌﾞﾛｳ,,"9,999","1,300,000"'].join("\n");
  r = await act(office, () => A.importBankFiles(upload({ accountId: acc.id }, [["more.csv", Buffer.from(more)]])));
  ok(/新しい明細 1 行.*取込済みの 1 行/.test(r.msg ?? "") && /注意 1 件/.test(r.msg ?? ""), `重なる期間は新しい行だけ・残高の切れ目は注意 (${r.msg})`);
  ok(L.bankImports(db().settings)[0].warnings.some((w) => /2026-11-02 の残高/.test(w)), "取込の記録に残高の切れ目");
  const s11 = L.bankMonthSummary(db().settings, acc.id, "2026-11");
  eq([s11.count, s11.breaks.length], [1, 1], "月の確認でも残高の切れ目を出す");
  // 違う口座の全銀協のファイル
  r = await act(office, () => A.importBankFiles(upload({ accountId: acc.id }, [["other.txt", zengin({ last4: "5678", lines: [{ date: "081101", dir: "1", amount: 1000 }] })]])));
  ok(/違う口座/.test(r.err ?? ""), `選んだ口座と違う口座のファイルは断る (${r.err})`);
  r = await act(office, () => A.importBankFiles(upload({ accountId: acc.id }, [["memo.pdf", Buffer.from("%PDF")]])));
  ok(/CSV/.test(r.err ?? ""), "明細でないファイルは断る");
  // 取込の取り消し (照合していない行だけの取込)
  const lastImport = L.bankImports(db().settings)[0];
  r = await act(office, () => A.undoBankImport(form({ id: lastImport.id, reason: "期間を間違えた" })));
  ok(/取り消しました \(1 行\)/.test(r.msg ?? ""), `取込の取り消し (${r.msg ?? r.err})`);
  eq(L.bankLines(db().settings).length, 12, "その取込の行だけを消す");
}

section("4. お客様の入金の照合 (候補・入金の登録・取り消し)");
{
  const l1 = lineBy((l) => l.amount === 55000);
  const c1 = cands(l1);
  eq([c1[0].action, c1[0].allocs], ["payment", [{ invoiceId: "i1", amount: 55000 }]], "振込依頼人名 (半角カナ) × お客様のフリガナ・請求の残りと同じ額 → 一番の候補");
  ok(c1[0].reasons.some((x) => /名前が同じ/.test(x)) && c1[0].reasons.some((x) => /請求の残り/.test(x)), `理由 (${c1[0].reasons.join(" / ")})`);
  ok(M.confidenceOf(c1[0].score).label === "確か", `点数 ${c1[0].score} = 確か`);
  let r = await act(mgr, () => A.recordBankMatch(form({ line: l1.id, cand: c1[0].key })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は照合できない");
  r = await act(office, () => A.recordBankMatch(form({ line: l1.id, cand: c1[0].key, returnTo: "/finance/bank?tab=in" })));
  ok(/照合しました: 入金を登録/.test(r.msg ?? ""), `入金を登録 (${r.msg ?? r.err})`);
  const p1 = db().payments.find((p) => p.invoiceId === "i1");
  eq([p1?.method, p1?.date, p1?.amount, p1?.memo], ["transfer", "2026-10-05", 55000, "通帳 2026-10-05 アオキ ハナコ"], "振込・入金日 = 通帳の日付・メモに通帳の日付と振込依頼人名");
  eq([db().invoices.find((i) => i.id === "i1").status, lineBy((l) => l.id === l1.id).match.kind, lineBy((l) => l.id === l1.id).match.refs[0].id], ["paid", "payment", p1.id], "請求書は入金済み・明細に入金の記録を結び付け");
  ok(db().auditLogs.some((a) => a.entity === "accounting" && /銀行の明細を照合/.test(a.summary)) && db().auditLogs.some((a) => a.entity === "payment" && /通帳/.test(a.summary)), "変更履歴 (照合と入金の登録)");
  eq(L.bankPayers(db().settings).customers["アオキハナコ"], "cu1", "振込依頼人名を覚える");
  r = await act(office, () => A.recordBankMatch(form({ line: l1.id, cand: c1[0].key })));
  ok(/もう照合/.test(r.err ?? "") || /候補の内容が変わりました/.test(r.err ?? ""), "同じ明細を 2 回照合しない");

  // 振込手数料を差し引いた入金
  const l2 = lineBy((l) => l.amount === 109780);
  const c2 = cands(l2)[0];
  ok(c2.action === "payment" && !c2.warn && c2.reasons.some((x) => /回収値引 ¥220/.test(x)), `差額 ¥220 は振込手数料 = 回収値引として消し込む (${c2.reasons.join(" / ")})`);
  eq(c2.deductions, [{ invoiceId: "i3", kind: "collect_discount", amount: 220 }], "候補に回収値引 ¥220");
  r = await act(office, () => A.recordBankMatch(form({ line: l2.id, cand: c2.key })));
  ok(/回収値引 ¥220/.test(r.msg ?? ""), `結果の知らせに回収値引 (${r.msg ?? r.err})`);
  const i3 = db().invoices.find((i) => i.id === "i3");
  eq([i3.paidAmount, i3.status], [110000, "paid"], "入金は通帳の額 + 回収値引で請求書は入金済み");
  const p3 = db().payments.filter((p) => p.invoiceId === "i3").map((p) => [p.method, p.amount, p.deduction ?? null]);
  eq(p3, [["transfer", 109780, null], ["other", 220, "collect_discount"]], "入金の記録は振込 109,780 と回収値引 220 の 2 件");

  // 法人の 2 枚の請求書の合計 (略号 ｶ) を外して比べる)
  const l3 = lineBy((l) => l.amount === 66000 && /ﾐﾅﾄ/.test(l.description));
  const c3 = cands(l3)[0];
  eq([c3.action, c3.allocs], ["payment", [{ invoiceId: "i4", amount: 22000 }, { invoiceId: "i5", amount: 44000 }]], "複数の請求書の合計と同じ額 → 古い順に割り当て");
  // 手で選ぶ: 合計が合わなければ断る
  r = await act(office, () => A.recordBankMatch(form({ line: l3.id, action: "payment", inv: ["i4"], "amt:i4": 22000 })));
  ok(/通帳の入金額/.test(r.err ?? "") && !db().payments.some((p) => p.invoiceId === "i4"), "割り当ての合計が通帳の額と違えば断る (何も書かない)");
  r = await act(office, () => A.recordBankMatch(form({ line: l3.id, action: "payment", inv: ["i4"], "amt:i4": 22000, rest: 44000 })));
  ok(/理由/.test(r.err ?? ""), "請求書のない額には理由が要る");
  r = await act(office, () => A.recordBankMatch(form({ line: l3.id, action: "payment", inv: ["i4", "i5"], "amt:i4": 22000, "amt:i5": 44000 })));
  eq([r.err, db().invoices.filter((i) => ["i4", "i5"].includes(i.id)).map((i) => i.status)], [null, ["paid", "paid"]], "手で選んだ 2 枚の請求書に入金を登録");

  // 照合の取り消し = 入金の取り消し
  r = await act(office, () => A.undoBankMatchAction(form({ line: l3.id, reason: "別のお客様の入金だった" })));
  ok(/入金 2 件を取り消した/.test(r.msg ?? ""), `取り消し (${r.msg ?? r.err})`);
  eq([db().invoices.filter((i) => ["i4", "i5"].includes(i.id)).map((i) => [i.status, i.paidAmount]), Boolean(lineBy((l) => l.id === l3.id).match)], [[["issued", 0], ["issued", 0]], false], "請求書は入金前に戻り、明細は合わない明細に戻る");
  ok(db().auditLogs.some((a) => a.action === "delete" && a.entity === "payment" && /別のお客様/.test(a.summary)), "入金の取り消しも変更履歴に (理由つき)");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l3.id, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取り消しには理由が要る");
}

section("5. カード・PayPay の入金 (入金待ちのまとめての消込・消込済みへの結び付け)");
{
  const l = lineBy((x) => x.amount === 48380);
  const c = cands(l).find((x) => x.action === "settle");
  eq(c?.paymentIds, ["pc1", "pc2"], "摘要がカード → カードの入金待ちのうち、手数料が率に合う組");
  ok(c.reasons.some((x) => /手数料 ¥1,620 \(3\.24%\)/.test(x)), `手数料と率 (${c.reasons.join(" / ")})`);
  const as = (payer) => cands({ ...l, payer, description: "振込" }).filter((x) => x.action === "settle");
  eq(as("ＡＴＭ").length, 0, "ATM (現金の預け入れ) には決済会社の入金の候補を出さない");
  const person = as("ﾔﾏﾀﾞ ﾀﾛｳ");
  ok(person.length && person.every((x) => x.score <= 50 && x.reasons.some((y) => /決済会社・発行元の言葉がない/.test(y))), `振込人が決済会社でなければ低い候補 (${person.map((x) => x.score).join(",")})`);
  const times = as("ﾊﾟ-ｸ24(ｶ)ﾀｲﾑｽ");
  ok(times[0]?.paymentIds?.join() === "pc1,pc2" && times[0].reasons.some((y) => /決済の種類と合う/.test(y)) && times[0].score >= 85, `振込人の名前が途中で切れたタイムズペイ (パーク24) もカード (${times[0]?.score})`);
  let r = await act(office, () => A.recordBankMatch(form({ line: l.id, cand: c.key })));
  ok(/入金待ち 2 件をまとめて消込/.test(r.msg ?? ""), `消込 (${r.msg ?? r.err})`);
  const b = L.bankLines(db().settings).find((x) => x.id === l.id).match.refs[0];
  const batch = (db().settings.find((s) => s.id === "payment_settlements").value.list).find((x) => x.id === b.id);
  eq([batch.date, batch.gross, batch.deposit, batch.fee, batch.paymentIds], ["2026-10-16", 50000, 48380, 1620, ["pc1", "pc2"]], "1 回の振込の記録 (通帳の日付・対象額・入金額・手数料)");
  eq(db().payments.filter((p) => ["pc1", "pc2"].includes(p.id)).map((p) => p.settledOn), ["2026-10-16", "2026-10-16"], "入金待ち → 入金を確認");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l.id, reason: "組み合わせの誤り" })));
  ok(/入金待ちに戻した/.test(r.msg ?? "") && db().payments.filter((p) => ["pc1", "pc2"].includes(p.id)).every((p) => !p.settledOn), "取り消すと入金待ちに戻る");
  // 手で選ぶ: 手数料が大きすぎれば断る
  r = await act(office, () => A.recordBankMatch(form({ line: l.id, action: "settle", pay: ["pc1", "pc2", "pp1"] })));
  ok(/8%/.test(r.err ?? ""), `手数料が対象額の 8% を超えれば理由が要る (${r.err})`);

  // もう消込してある入金 (/finance で記録) に結び付けるだけ
  const l2 = lineBy((x) => x.amount === 9580);
  const c2 = cands(l2)[0];
  eq([c2.action, c2.links], ["link", [{ type: "settlement", id: "set_old" }]], "消込済みの入金 (通帳の入金額が同じ・日付が近い) → 結び付け");
  r = await act(office, () => A.recordBankMatch(form({ line: l2.id, cand: c2.key })));
  eq(L.bankLines(db().settings).find((x) => x.id === l2.id).match.created, false, "記録は作らない");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l2.id, reason: "確認のため" })));
  ok(/結び付けを外した/.test(r.msg ?? "") && db().payments.find((p) => p.id === "ps1").settledOn === "2026-10-14", "取り消しても消込はそのまま (結び付けを外すだけ)");
}

section("6. 出金の照合 (仕入の支払・総合振込・定期の支払・経費・現金・手数料)");
{
  // 仕入: 当方負担の手数料込みの引落
  const l = lineBy((x) => x.amount === 33440);
  const c = cands(l).find((x) => x.action === "pay_purchase");
  eq([c?.purchaseIds, c?.method], [["a1"], "transfer"], "仕入先のフリガナ × 請求額 + 当方負担の手数料 → 支払完了の候補");
  ok(/差額 ¥440 は当方負担の振込手数料/.test(c.warn ?? ""), "差額は振込手数料と知らせる");
  let r = await act(office, () => A.recordBankMatch(form({ line: l.id, cand: c.key })));
  const a1 = db().purchases.find((p) => p.id === "a1");
  eq([a1.status, a1.paidAt, a1.payMethod, a1.payReference], ["paid", "2026-10-31", "transfer", "通帳 2026-10-31 ミドリザイリヨウ"], "支払完了 (支払日 = 通帳の日付)");
  eq(L.bankPayers(db().settings).suppliers["ミドリザイリヨウ"], "s1", "支払先の名前を覚える");
  r = await act(office, () => A.undoBankMatchAction(form({ line: l.id, reason: "確認" })));
  eq([db().purchases.find((p) => p.id === "a1").status, db().purchases.find((p) => p.id === "a1").paidAt], ["approved", undefined], "取り消すと支払待ちに戻る");
  // 画面で支払完了にした請求書 → 結び付けの候補
  r = await act(office, () => A_PUR.markPurchasePaid("a1", form({ paidAt: "2026-10-31", payMethod: "transfer" })));
  ok(!r.err, `仕入請求書の画面の支払完了は今までどおり (${r.msg ?? r.err})`);
  const c1b = cands(l)[0];
  eq([c1b.action, c1b.links], ["link", [{ type: "purchase", id: "a1" }]], "支払完了の仕入 (差額は手数料) に結び付けの候補");
  // 先方負担の手数料を差し引いた振込
  const l3 = lineBy((x) => x.amount === 16170);
  const c3 = cands(l3).find((x) => x.action === "pay_purchase");
  eq(c3?.purchaseIds, ["c1"], "請求額 − 先方負担の手数料");
  // 総合振込 (1 回分の合計 + 当方負担の手数料)
  const lb = lineBy((x) => x.amount === 50440);
  const cb = cands(lb)[0];
  eq([cb.action, cb.batchId], ["pay_transfer", "bt1"], "総合振込の合計 + 手数料 → 総合振込を支払完了");
  ok(!cands(lb).some((x) => x.action === "pay_purchase"), "総合振込に入っている請求書は 1 枚ずつの候補にしない");
  r = await act(office, () => A.recordBankMatch(form({ line: lb.id, cand: cb.key })));
  eq([db().purchases.filter((p) => ["b1", "b2"].includes(p.id)).map((p) => [p.status, p.payMethod, p.paidAt]), db().settings.find((s) => s.id === "bulk_transfer:bt1").value.paid?.date], [[["paid", "bulk_transfer", "2026-10-30"], ["paid", "bulk_transfer", "2026-10-30"]], "2026-10-30"], "総合振込の請求書をまとめて支払完了");
  r = await act(office, () => A.undoBankMatchAction(form({ line: lb.id, reason: "確認" })));
  ok(db().purchases.filter((p) => ["b1", "b2"].includes(p.id)).every((p) => p.status === "approved") && !db().settings.find((s) => s.id === "bulk_transfer:bt1").value.paid, "取り消すと総合振込は支払待ちに戻る");
  // 定期の支払
  const lr = lineBy((x) => x.amount === 5500);
  const cr = cands(lr).find((x) => x.action === "pay_recurring");
  eq(cr?.recurringKey, "r1:2026-10", "定期の支払 (いつもの金額・予定日)");
  r = await act(office, () => A.recordBankMatch(form({ line: lr.id, cand: cr.key })));
  eq(db().settings.find((s) => s.id === "recurring_payments").value.done["r1:2026-10"]?.date, "2026-10-27", "支払済みの記録 (通帳の日付・金額)");
  // 経費 (振込で精算)
  const le = lineBy((x) => x.amount === 4400);
  const ce = cands(le).find((x) => x.action === "pay_expense");
  eq(ce?.expenseIds, ["e1"], "社員の名前 (フリガナ) × 経費の額");
  r = await act(office, () => A.recordBankMatch(form({ line: le.id, cand: ce.key })));
  eq([db().expenses[0].status, db().expenses[0].paidAt], ["paid", "2026-10-31"], "経費を精算済みに (精算日 = 通帳の日付)");
  r = await act(office, () => A.undoBankMatchAction(form({ line: le.id, reason: "確認" })));
  eq(db().expenses[0].status, "approved", "取り消すと精算待ちに戻る");
  // 現金の預け入れ (現金出納帳の銀行預入)
  const lc = lineBy((x) => x.amount === 30000);
  const cc = cands(lc)[0];
  eq([cc.action, cc.links], ["link", [{ type: "cash", id: "k1" }]], "現金出納帳の銀行預入 → 結び付け");
  r = await act(office, () => A.recordBankMatch(form({ line: lc.id, cand: cc.key })));
  ok(!r.err && db().cashEntries.length === 3, "結び付けるだけ (現金出納帳は変えない)");
  // 利息の分類
  const li = lineBy((x) => x.amount === 12);
  eq(cands(li)[0]?.category, "interest", "摘要「利息」→ 受取利息の候補");
  r = await act(office, () => A.recordBankMatch(form({ line: li.id, action: "classify", category: "other" })));
  ok(/その他/.test(r.err ?? ""), "「その他」は内容が要る");
  r = await act(office, () => A.recordBankMatch(form({ line: li.id, action: "classify", category: "interest" })));
  eq(L.bankLines(db().settings).find((x) => x.id === li.id).match?.category, "interest", "分類して照合済み");
  // 通帳の摘要の言葉から分類の候補 (資金移動・借入の返済・公共料金・保険)
  const fake = (dir, amount, description) => ({ id: `fk_${description}`, accountId: acc.id, date: "2026-10-20", dir, amount, description, seq: 1, fp: `fk_${description}`, importId: "x" });
  const cls = (dir, amount, d) => cands(fake(dir, amount, d)).filter((c) => c.action === "classify").map((c) => c.category);
  eq(cls("out", 500000, "IBｼｷﾝｲﾄﾞｳ"), ["internal"], "資金移動 (半角カナ) → 口座間の振替");
  eq(cls("in", 500000, "IB資金移動"), ["internal"], "入金の資金移動 → 口座間の振替");
  eq(cls("out", 83000, "ﾍﾝｻｲ ﾆﾂﾎﾟﾝｺｳｺ"), ["loan"], "返済・公庫 → 借入・返済");
  eq(cls("out", 12000, "ｷﾕｳｼﾕｳﾃﾞﾝﾘﾖｸ"), ["other"], "電力 → その他 (公共料金)");
  eq(cls("out", 30000, "ｼﾔｶｲﾎｹﾝﾘﾖｳ"), ["tax"], "社会保険料は税金・社会保険だけ (保険の「その他」は出さない)");
}

section("7. 合わない明細と月の確認");
{
  const sum = L.bankMonthSummary(db().settings, acc.id, "2026-10");
  const open = L.bankLines(db().settings, { accountId: acc.id, month: "2026-10" }).filter((l) => !l.match);
  eq([sum.count, sum.matched + sum.unmatched, sum.unmatched, open.length], [12, 12, open.length, sum.unmatched], "照合済み + 合わない明細 = 明細の数");
  eq([sum.opening, sum.closing, sum.totalIn - sum.totalOut], [1000000, 1208802, 208802], "月初・月末の残高 (残高の欄から) と入出金の差");
  eq(sum.breaks, [], "残高はつながっている");
  ok(open.some((l) => l.amount === 66000) && open.some((l) => l.amount === 48380), "取り消した明細は合わない明細に戻る");
  // 入金の記録はあるのに通帳と結び付いていないもの (画面の照合を通さずに登録した振込の入金 pt1)
  const linked = L.linkedRefs(db().settings);
  ok(!linked.has("payment:pt1") && linked.has(`cash:k1`) && linked.has(`settlement:set_old`) === false, "結び付けの索引 (振込の入金 pt1 はまだ・現金の預け入れは済み)");
  // 照合済みの明細のある取込は取り消せない
  const imp1 = L.bankImports(db().settings).find((x) => x.fileName === "meisai.csv" && x.added === 12);
  const r = await act(office, () => A.undoBankImport(form({ id: imp1.id, reason: "誤り" })));
  ok(/照合済み/.test(r.err ?? ""), "照合済みの明細のある取込は取り消せない");
}

section("7b. 候補どおりにまとめて照合");
{
  const ctx = M.matchContext(db());
  const open = L.bankLines(db().settings).filter((l) => !l.match && l.date.startsWith("2026-10"));
  const ins = open.filter((l) => l.dir === "in");
  const outs = open.filter((l) => l.dir === "out");
  const pin = M.bulkCandidates(ctx, ins, "2026-12-31");
  eq(pin.map((b) => [b.line.amount, b.cand.action]), [[48380, "settle"], [9580, "link"]], "入金: 一番の候補が確かな明細だけ (カードの入金待ちの消込・消込済みへの結び付け)");
  ok(pin.every((b) => b.cand.score >= M.BULK_MIN_SCORE && !b.cand.warn && !b.cand.rest && (b.second === undefined || b.second <= b.cand.score - M.BULK_GAP)), "確か (85 点以上)・注意なし・2 番目の候補と離れている");
  ok(!pin.some((b) => b.line.amount === 66000), "2 番目の候補と点数が近い明細 (96 点と 92 点) はまとめない");
  const l48 = ins.find((l) => l.amount === 48380);
  eq([M.bulkCandidates(ctx, [l48, { ...l48, id: "copy" }], "2026-12-31").length, M.bulkCandidates(ctx, [l48], "2026-12-31").length], [0, 1], "2 つの明細の候補が同じ記録を使うときは、どちらもまとめない");
  eq(M.bulkCandidates(ctx, ins, "2026-10-10").length, 0, "今日より先の日付の明細はまとめない");
  const pout = M.bulkCandidates(ctx, outs, "2026-12-31");
  eq(pout.map((b) => [b.line.amount, b.cand.action]), [[50440, "pay_transfer"], [33440, "link"], [4400, "pay_expense"]], "出金: 総合振込・支払済みの仕入・経費の振込");

  const picks = (list) => list.map((b) => `${b.line.id}|${b.cand.key}`);
  let r = await act(mgr, () => A.recordBankBulk(form({ pick: picks(pin) })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長はまとめて照合できない");
  r = await act(office, () => A.recordBankBulk(form({ pick: [] })));
  ok(/印を付けて/.test(r.err ?? ""), "印がなければ断る");
  const tampered = [picks(pin)[0], `${pin[1].line.id}|link:stl:other`];
  r = await act(office, () => A.recordBankBulk(form({ pick: tampered, returnTo: "/finance/bank?tab=in" })));
  ok(/候補の内容が変わった/.test(r.err ?? "") && !lineBy((l) => l.id === pin[0].line.id).match, "候補が変わった明細があれば、何も記録しない");
  r = await act(office, () => A.recordBankBulk(form({ pick: picks(pin), returnTo: "/finance/bank?tab=in" })));
  ok(/2 行 \(¥57,960\) を候補どおりに照合/.test(r.msg ?? ""), `入金をまとめて照合 (${r.msg ?? r.err})`);
  eq([lineBy((l) => l.id === pin[0].line.id).match?.kind, lineBy((l) => l.id === pin[1].line.id).match?.kind, ["pc1", "pc2"].map((id) => db().payments.find((p) => p.id === id).settledOn)], ["settlement", "settlement", ["2026-10-16", "2026-10-16"]], "消込・結び付けを記録 (1 行ずつ照合したときと同じ)");
  ok(db().auditLogs.some((a) => a.entityId === "bank_bulk" && /2 行/.test(a.summary)) && pin.every((b) => db().auditLogs.some((a) => a.entityId === b.line.id && /銀行の明細を照合/.test(a.summary))), "変更履歴 (まとめての照合と、明細ごとの照合)");
  r = await act(office, () => A.recordBankBulk(form({ pick: picks(pin) })));
  ok(/候補の内容が変わった/.test(r.err ?? ""), "照合した明細はもうまとめて照合しない");
  r = await act(office, () => A.recordBankBulk(form({ pick: picks(pout), returnTo: "/finance/bank?tab=out" })));
  ok(/3 行/.test(r.msg ?? ""), `出金をまとめて照合 (${r.msg ?? r.err})`);
  eq([db().expenses.find((e) => e.id === "e1").status, pout.every((b) => lineBy((l) => l.id === b.line.id).match)], ["paid", true], "経費の精算・総合振込の支払完了を記録");
}

section("8. 画面 (Enter キーでは記録しない・画面の言葉)");
{
  const dir = path.join(root, "src/app/(app)/finance/bank");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".tsx")).map((f) => path.join(dir, f));
  // 入金の登録・消込・支払完了・取り消しのフォームは先頭に <NoEnterSubmit /> (ManualForms は {hidden} の中)
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const forms = src.split("<form ").slice(1).map((b) => b.slice(0, b.indexOf("</form>")));
    for (const b of forms.filter((x) => /action=\{(recordBankMatch|recordBankBulk|undoBankMatchAction|undoBankImport)/.test(x))) {
      const first = b.slice(b.indexOf(">") + 1).trimStart();
      ok(first.startsWith("<NoEnterSubmit />") || first.startsWith("{hidden}"), `${path.basename(file)}: ${b.slice(0, 40)}… の先頭に <NoEnterSubmit />`);
    }
  }
  const hidden = fs.readFileSync(path.join(dir, "tab-lines.tsx"), "utf8");
  ok(/const hidden = \(\s*<>\s*<NoEnterSubmit \/>/.test(hidden), "手で選ぶ欄の共通の部品の先頭に <NoEnterSubmit />");
  // 画面・知らせの文に開発の言葉を出さない (コメントは除く)
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  for (const file of [...files, path.join(root, "src/lib/actions/bank.ts"), path.join(root, "src/lib/bank/apply.ts"), path.join(root, "src/lib/bank/match.ts")]) {
    const bad = strip(fs.readFileSync(file, "utf8")).match(/テスト|試験|サンプル|デモ|npm|お客様のご要望/g);
    ok(!bad, `${path.basename(file)}: 画面の言葉 (${bad?.join("・") ?? "問題なし"})`);
  }
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
