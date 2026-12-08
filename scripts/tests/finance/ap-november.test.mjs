/**
 * 買掛金の月の締め: 以前の買掛残高の手直し・月の仕入の一括登録・銀行の総合振込の明細・銀行の明細の照合の候補・月の買掛一覧 のテスト
 *   node scripts/tests/finance/ap-november.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (仕入先・金額・口座はすべて作りもの)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-ap-november-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "ap-november-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-ap-november",
  CRON_SECRET: "test-cron-ap-november",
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
const upload = (files, extra = {}) => {
  const fd = form(extra);
  for (const [name, text] of files) fd.append("files", new File([Buffer.from(text, "utf8")], name));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const TK = await imp("lib/payables/takeover.ts");
const PI = await imp("lib/payables/purchase-import.ts");
const PIA = await imp("lib/payables/purchase-import-apply.ts");
const TS = await imp("lib/payables/transfer-statement.ts");
const TSA = await imp("lib/payables/transfer-statement-apply.ts");
const TR = await imp("lib/payables/transfer.ts");
const APM = await imp("lib/payables/ap-monthly.ts");
const M = await imp("lib/bank/match.ts");
const BA = await imp("lib/bank/apply.ts");
const A_AP = await imp("lib/actions/ap-import.ts");
const A_TK = await imp("lib/actions/takeover.ts");
const TKB = await imp("lib/payables/takeover-batch.ts");
const { toDateKey } = await imp("lib/format.ts");

const at = "2031-01-01T00:00:00.000Z";
const TODAY = "2031-12-10";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const sup = (id, name, kana, payProfile = {}, o = {}) => ({ id, name, kana, category: "畳材料", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", payProfile, createdAt: at, updatedAt: at, ...o });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, office, mgr];
  // 架空の仕入先: 1 = 口座なし / 2 = 登録済みの口座が明細と違う / 3 = 登録済みの口座が明細と同じ / 5 = 同じ月の請求書を手で登録済み
  db.suppliers = [
    sup("s1", "みなと材料", "ミナトザイリヨウ", { code: "1" }),
    sup("s2", "やま畳床", "", { code: "2", fee: 330, feeBearer: "ours", bank: { bankCode: "0888", branchCode: "301", type: "1", number: "9999999", holder: "ﾔﾏﾀﾀﾐﾄﾞｺ" } }),
    sup("s3", "かわ内装", "", { code: "3", bank: { bankCode: "0999", branchCode: "202", type: "2", number: "2222222", holder: "ｶﾜﾅｲｿｳ" } }, { category: "リフォーム外注" }),
    sup("s5", "ひかり建材", "ヒカリケンザイ", { code: "5" }),
  ];
  return db;
}

/* ---------------- 従来の買掛一覧 (架空) ---------------- */
const months = ["6", "7", "8", "9", "10", "11"];
const head = ["コード", "仕入れ先", "店舗", "科目", "5月残", ...months.flatMap((m) => [`${m}月仕入`, `${m}月支払`, `${m}月残`])];
const lrow = (code, name, store, account, cells) => [code, name, store, account, "0", ...months.flatMap((m) => cells[m] ?? ["", "", "0"])];
const LEDGER = [
  ["", "1ヶ月サイト：色なし"],
  ["【税込】", "2ヶ月サイト：色あり"],
  head,
  lrow("1", "みなと材料", "合志", "畳材料", { 9: ["20,000", "", "20,000"], 10: ["30,000", "20,000", "30,000"], 11: ["", "30,000", "0"] }),
  lrow("2", "やま畳床", "玉名", "畳材料", { 9: ["7,000", "", "7,000"], 10: ["8,000", "", "15,000"], 11: ["", "7,000", "8,000"] }),
  // 表の残高が誤っている仕入先 (正しい残高は手直しで入れる)
  lrow("3", "かわ内装", "本部", "リフォーム外注", { 9: ["30,800", "", "30,800"], 10: ["", "", "30,800"], 11: ["", "28,000", "0"] }),
];
const ledgerFile = () => TK.readTakeover([{ name: "買掛一覧R13年度.xlsx / 13.10", rows: LEDGER }]);

/* ---------------- 銀行の総合振込の明細 (pdftotext -layout の形の架空の文字) ---------------- */
const STATEMENT_TEXT = (o = {}) => [
  "【 送信済 】                                                         最終更新日時： 2031/11/29 10:00:00",
  "                         ＜＜総合振込送信データ一覧＞＞                                 2031/12/03 09:00:00",
  "          1234567890 ｲﾁﾀﾛｳｼﾖｳｼﾞ                金融機関       0999 ﾃｽﾄ            預金種目      普通預金",
  "依頼人",
  "                  （株）見本                       支店           123 ﾎﾝﾃﾝ            口座番号      7654321",
  "振込指定日      12月01日                                           データ区分     2031.11月分",
  "       受取人カナ名       金融機関    コード１     コード２     ＥＤＩ情報     支払金額     振込金額    手数料   手数料",
  "No.",
  "       受取人漢字名       支店        預金種目     口座番号     振込指定区分   区分     金額",
  "   ﾐﾅﾄｻﾞｲﾘﾖｳ           0999 ﾃｽﾄ      0000000077 0000000000                  30,000円     29,835円   先方      165円",
  "  1                                                                                                    負担",
  "   みなと材料            201 ｷﾀ        普通預金            1111111                 電信振込",
  "   ｶﾜﾅｲｿｳ               0999 ﾃｽﾄ      0000000003 0000000000                  28,000円     28,000円   当方      165円",
  "  2                                                                                                    負担",
  "                         202 ﾐﾅﾐ       当座預金            2222222                 電信振込",
  "   ﾔﾏﾀﾀﾐﾄﾞｺ             0888 ﾍﾞﾂ                                             15,000円     15,000円   当方      330円",
  "  3                                                                                                    負担",
  "   やま畳床              301 ﾋｶﾞｼ      普通預金            3333333                 電信振込",
  "   ﾅｿﾞﾉｶｲｼﾔ             0999 ﾃｽﾄ      0000000001 0000000000                   5,000円      5,000円   当方      165円",
  "  4                                                                                                    負担",
  "                         203 ﾆｼ        普通預金            4444444                 電信振込",
  `合計                          支払金額    ${o.pay ?? "78,000"}円                     先方負担手数料      165円`,
  "件数     4件     振込金額合計＋手数料額     78,660円                     手数料      825円",
  "                              振込金額    77,835円                     当方負担手数料      660円",
].join("\n");

/* ================================================================ */

section("1. 以前の買掛残高の手直し (仕入先ごと・理由は必須)");
let takeoverPlan;
{
  const file = ledgerFile();
  eq([file.kind, file.lines.length], ["ledger", 3], "従来の買掛一覧を読む");
  const db = makeDb();
  const p0 = TK.planTakeover(db, file, "2031-10", TODAY);
  eq([p0.totals.workbook, p0.totals.opening, p0.blocked], [75800, 75800, undefined], "手直しなし = 表の残高のまま");
  const { overrides, errors } = TK.parseTakeoverOverrides("3, 28,000, 表の残高の誤り\n\nかわ内装, 1, \nみなと材料, abc, 理由\n1, 5,000, 理由, 合志, 畳材料, 余り");
  eq([overrides.length, errors.length], [1, 3], "1 行「コードか名前, 金額, 理由」を読む (理由・金額のない行・項目の多すぎる行は誤り)");
  eq(overrides[0], { supplier: "3", amount: 28000, reason: "表の残高の誤り" }, "金額の桁区切りのコンマ (28,000) は金額の一部として読む");
  eq(TK.splitFixLine("12, 1,234,567, 理由 500"), ["12", "1,234,567", "理由 500"], "コードの後ろの 3 桁の数字は金額にまとめない・3 桁ごとの続きだけまとめる");
  eq(PI.parseExcludes("3, 28,000, 請求書は 28,000 円").exclude[0], { supplier: "3", amount: 28000, reason: "請求書は 28,000 円" }, "外す行も金額のコンマを読み、理由のコンマは残す");
  const fixed = [{ supplier: "0003", amount: 28000, reason: "表の残高の誤り" }];
  const p1 = TK.planTakeover(db, file, "2031-10", TODAY, fixed);
  const o3 = p1.openings.filter((o) => o.code === "3");
  eq([o3.map((o) => o.amount), o3[0].fixed], [[28000], { table: 30800, reason: "表の残高の誤り" }], "先頭の 0 を外したコードで仕入先を決め、その行の残高を 28,000 円にする");
  eq([p1.totals.opening, p1.totals.diff, p1.checks.find((c) => c.code === "3").fixed], [73000, 0, { amount: 28000, reason: "表の残高の誤り" }], "手直しした仕入先は直した額と比べる (差 0)");
  ok(p1.problems.some((x) => /かわ内装: 2031-10 末の残高を、表の 30,800 円から 28,000 円に直して引き継ぎます \(理由: 表の残高の誤り\)/.test(x)), "確かめることに手直しと理由を出す");
  ok(TK.planTakeover(db, file, "2031-10", TODAY, [{ supplier: "かわ内装", amount: 28000, reason: "名前で指定" }]).openings.some((o) => o.code === "3" && o.amount === 28000), "名前でも指定できる");
  ok(/理由を入れてください/.test(TK.planTakeover(db, file, "2031-10", TODAY, [{ supplier: "3", amount: 28000, reason: " " }]).blocked ?? ""), "理由がなければ取り込まない");
  ok(/表にない仕入先/.test(TK.planTakeover(db, file, "2031-10", TODAY, [{ supplier: "99", amount: 1, reason: "x" }]).blocked ?? ""), "表にない仕入先は取り込まない");
  ok(/同じ仕入先の手直しが 2 つ/.test(TK.planTakeover(db, file, "2031-10", TODAY, [...fixed, ...fixed]).blocked ?? ""), "同じ仕入先を 2 回直さない");
  const manage = { ...file, kind: "manage" };
  ok(/買掛一覧/.test(TK.planTakeover(db, manage, "2031-10", TODAY, fixed).blocked ?? ""), "手直しは従来の買掛一覧から引き継ぐときだけ");
  const p0z = TK.planTakeover(db, file, "2031-10", TODAY, [{ supplier: "3", amount: 0, reason: "支払済み" }]);
  ok(!p0z.openings.some((o) => o.code === "3") && !p0z.blocked, "0 円に直すと、その仕入先の残高は引き継がない");
  const list = TK.applyOpenings(db, p1, "u_admin", at, () => `AP-${db.purchases.length + 1}`);
  eq([list.length, list.every((p) => p.status === "approved" && p.approvedBy === "u_admin"), list.find((p) => p.supplierId === "s3").description], [4, true, "以前の買掛残高の引き継ぎ (9月分・買掛一覧の表から・残高を手直し: 表の残高の誤り)"], "引き継いだ請求書は支払承認済み (誰が承認したかを残す)・摘要に手直しの理由");
  takeoverPlan = p1;
}

section("2. 月の仕入の一覧の読み取り (見出しの言葉で列を決める)");
const NOV_ROWS = [
  ["11月 仕入一覧"],
  [],
  ["取引先コード", "取引先名", "店舗", "科目", "金額", "請求日", "摘要"],
  ["0001", "みなと材料", "合志", "畳材料", "12,000", "2031/11/30", "畳表"],
  ["", "", "玉名", "畳材料", "3,000", "", ""],
  ["2", "やま畳床", "", "", "9,000", "2031/11/30", ""],
  ["3", "かわ内装", "本部", "リフォーム外注", "28,000", "2031/11/30", ""],
  ["5", "ひかり建材", "合志", "畳小物", "1,100", "2031/11/30", ""],
  ["", "", "", "", "0", "", ""],
  ["合計", "", "", "", "53,100", "", ""],
];
{
  const r = PI.readPurchaseTables([{ name: "11月.csv", rows: NOV_ROWS }, { name: "メモ", rows: [["関係のない表"]] }], { refDate: TODAY });
  eq([r.tables, r.rows.length, r.problems], [1, 5, []], "見出しの行を探し、合計の行・0 円の行は読まない");
  eq([r.rows[1].code, r.rows[1].name, r.rows[1].store, r.rows[1].invoiceDate], ["0001", "みなと材料", "玉名", "2031-11-30"], "仕入先・日付の空いた行は上の行の続き (同じ請求書の内訳)");
  const bad = PI.readPurchaseTables([{ name: "x.csv", rows: [["取引先名", "金額", "請求日"], ["みなと材料", "千円", "2031/11/30"], ["みなと材料", "1,000", "11月の末"]] }], { refDate: TODAY });
  ok(bad.problems.some((p) => /金額「千円」/.test(p)) && bad.problems.some((p) => /請求日「11月の末」/.test(p)), "読めない金額・日付は行ごとに知らせる");
  ok(/見つかりません/.test(PI.readPurchaseTables([{ name: "y.csv", rows: [["a", "b"], ["1", "2"]] }]).problems[0] ?? ""), "見出しのない表は断る");
  eq(PI.normalizePiRows([{ code: 1, amount: "1,100", invoiceDate: "2031-11-30" }, { name: "x", amount: "?" }]).problems, ["2 件目: 金額が読めません"], "data-fix の行 (JSON) もそろえる");
}

section("3. 月の仕入の一括登録の計画 (何も書かない)");
let novRows;
{
  const db = makeDb();
  TK.applyOpenings(db, takeoverPlan, "u_admin", at, () => `AP-OPEN-${db.purchases.length + 1}`);
  db.purchases.push({ id: "pur_manual", number: "AP-M1", supplierId: "s5", storeId: "koshi", invoiceDate: "2031-11-20", dueDate: "2031-12-31", amount: 5000, taxAmount: 454, account: "畳小物", description: "手で登録", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at });
  novRows = PI.readPurchaseTables([{ name: "11月.csv", rows: NOV_ROWS }], { refDate: TODAY }).rows;
  const before = JSON.stringify(db);
  const p = PI.planPurchaseImport(db, { rows: novRows, month: "2031-11" }, TODAY);
  eq(JSON.stringify(db), before, "計画は何も書かない");
  const by = (code) => p.invoices.find((i) => i.code === code);
  eq([by("1").amount, by("1").splits, by("1").dueDate, by("1").state, by("1").description], [15000, [{ storeId: "koshi", account: "畳材料", amount: 12000 }, { storeId: "tamana", account: "畳材料", amount: 3000 }], "2031-12-31", "new", "畳表"], "仕入先 × 請求日 × 区分で 1 枚・店舗 × 科目の内訳・支払予定日は仕入先の支払条件から");
  eq([by("2").splits, by("2").taxAmount], [[{ storeId: "tamana", account: "畳材料", amount: 9000 }], 818], "店舗・科目の空いた行は、その仕入先の前の請求書 (引き継いだ残高も) から・消費税は税込から");
  ok(by("3").warnings.some((w) => /引き継いだ以前の買掛残高 \(9月分 28,000 円\) と同じ金額/.test(w)), "引き継いだ残高と同じ金額の行を知らせる (同じ請求書の二重を防ぐ)");
  eq([by("5").state, by("5").warnings.some((w) => /AP-M1/.test(w))], ["skip", true], "同じ月の請求書を手で登録済みの仕入先は登録しない");
  eq([p.totals.invoices, p.totals.amount, p.totals.skip, p.blocked], [3, 52000, 1, undefined], "登録する請求書と合計");
  ok(by("1").id.startsWith(PI.PURCHASE_IMPORT_PREFIX) && PI.planPurchaseImport(db, { rows: novRows, month: "2031-11" }, TODAY).invoices[0].id === p.invoices[0].id, "請求書の ID は内容から決まる (何度読み込んでも同じ)");
  // 引き継いだ残高と同じ請求書を外す
  const ex = PI.parseExcludes("3, 28000, 10月末の残高と同じ請求書\nかわ内装,,理由なしの金額なし\n,1,x\nみなと材料");
  eq([ex.exclude.length, ex.errors.length], [2, 2], "外す行を読む (理由は必須・金額は空でもよい)");
  const p2 = PI.planPurchaseImport(db, { rows: novRows, month: "2031-11", exclude: [ex.exclude[0]] }, TODAY);
  eq([p2.invoices.some((i) => i.code === "3"), p2.excluded, p2.totals.amount], [false, [{ line: "11月.csv 7 行目", supplier: "かわ内装", amount: 28000, reason: "10月末の残高と同じ請求書" }], 24000], "外した行は請求書にしない (理由を残す)");
  ok(/当たる行がありません/.test(PI.planPurchaseImport(db, { rows: novRows, exclude: [{ supplier: "3", amount: 1, reason: "x" }] }, TODAY).problems[0] ?? ""), "外す行に当たる行がなければ知らせる (取り違えを防ぐ)");
  // 内訳の決まらない行
  db.purchases.push({ id: "pur_two", number: "AP-M2", supplierId: "s1", storeId: "koshi", invoiceDate: "2031-11-05", dueDate: "2031-12-31", amount: 2000, taxAmount: 0, account: "畳材料", splits: [{ storeId: "koshi", account: "畳材料", amount: 1000 }, { storeId: "chuo", account: "畳小物", amount: 1000 }], description: "", status: "rejected", source: "manual", registeredBy: "u_admin", createdAt: "2031-11-06T00:00:00.000Z", updatedAt: at });
  db.purchases.push({ ...db.purchases.at(-1), id: "pur_two2", number: "AP-M3", status: "approved", invoiceDate: "2031-11-10", createdAt: "2031-12-01T00:00:00.000Z" });
  const p3 = PI.planPurchaseImport(db, { rows: [{ line: 1, code: "1", amount: 5000, invoiceDate: "2031-11-30" }], month: "2031-11" }, TODAY);
  ok(p3.invoices[0].state === "error" && /2 つの店舗・科目に分けている/.test(p3.invoices[0].problems[0]) && /直すところ/.test(p3.blocked ?? ""), "前の請求書を 2 つ以上に分けている仕入先は内訳を入れてもらう");
  const p4 = PI.planPurchaseImport(db, { rows: [{ line: 1, code: "99", amount: 5000, invoiceDate: "2031-11-30" }, { line: 2, name: "みなと材料", code: "5", amount: 1, invoiceDate: "2031-11-30", store: "合志", account: "畳材料" }, { line: 3, name: "ひかり建材", amount: 1, invoiceDate: "2031-12-20", store: "合志", account: "畳材料" }, { line: 4, code: "1", amount: 1, invoiceDate: "2031-11-30", store: "どこか", account: "畳材料" }, { line: 5, code: "1", amount: 1, invoiceDate: "2031-11-30", store: "合志", account: "雑貨" }, { line: 6, code: "1", amount: 1, invoiceDate: "2031-11-30", store: "合志", account: "畳材料", book: "なにか" }] }, TODAY);
  ok(p4.rowProblems.some((x) => /取引先コード 99 の仕入先が登録されていません/.test(x.text)), "登録されていない取引先コード");
  ok(p4.invoices.some((i) => i.warnings.some((w) => /取引先コード 5 は「ひかり建材」です \(一覧の名前「みなと材料」と違います\)/.test(w))), "コードと名前が違えば知らせる (コードの仕入先にする)");
  ok(p4.invoices.some((i) => i.problems.some((x) => /今日より先/.test(x))), "今日より先の請求日は登録しない");
  ok(["店舗「どこか」", "科目「雑貨」", "区分「なにか」"].every((t) => p4.rowProblems.some((x) => x.text.includes(t))), "分からない店舗・科目・区分は行ごとに知らせる");
  const acc = PI.planPurchaseImport(db, { rows: [{ line: 1, code: "1", amount: 1100, invoiceDate: "2031-11-30", store: "合志", account: "未払金" }] }, TODAY).invoices[0];
  eq([acc.book, acc.bookExplicit, acc.splits[0].account], ["accrued", "accrued", "未払金"], "科目「未払金」の行は未払金で計上");
}

section("4. 月の仕入の一括登録の書き込み (支払承認済み・変更履歴) と取り消し");
{
  const db = makeDb();
  TK.applyOpenings(db, takeoverPlan, "u_admin", at, () => `AP-OPEN-${db.purchases.length + 1}`);
  const input = { rows: novRows, month: "2031-11", exclude: [{ supplier: "3", amount: 28000, reason: "10月末の残高と同じ請求書" }] };
  const r = PIA.applyPurchaseImport(db, input, "u_admin", TODAY, "11月.csv");
  eq([r.error, r.created.length, r.created.every((p) => p.status === "approved" && p.approvedBy === "u_admin" && p.registeredBy === "u_admin")], [undefined, 3, true], "支払承認済みで登録 (登録・承認した人)");
  eq(db.approvals.filter((a) => a.type === "purchase" && a.status === "approved" && a.decidedBy === "u_admin").length, 3, "承認の記録も残す");
  ok(db.auditLogs.filter((a) => a.entity === "purchase" && a.action === "create" && /月の仕入の一括登録/.test(a.summary)).length === 3 && db.auditLogs.some((a) => /外した行 1 件: かわ内装/.test(a.summary)), "変更履歴 (1 枚ずつと、外した行)");
  const p1 = db.purchases.find((p) => p.supplierId === "s1" && PI.isImportedPurchase(p));
  eq([p1.splits.length, p1.storeId, p1.account, p1.scheduledPayDate, p1.bookAs], [2, "koshi", "畳材料", "2031-12-31", undefined], "内訳・主な店舗と科目・支払予定日 (区分は仕入先のまま)");
  const again = PIA.applyPurchaseImport(db, input, "u_admin", TODAY, "11月.csv");
  ok(/新しく登録する請求書はありません/.test(again.error ?? "") && db.purchases.filter(PI.isImportedPurchase).length === 3, "もう一度登録しても増えない");
  // 1 枚を支払済みにしてから取り消す
  p1.status = "paid";
  p1.paidAt = "2031-12-31";
  const u1 = PIA.undoPurchaseImport(db, "u_admin", "2031-11", "読み込む一覧を間違えた");
  eq([u1.removed, u1.amount, u1.kept, db.purchases.filter(PI.isImportedPurchase).length, db.approvals.filter((a) => a.type === "purchase" && PI.isImportedPurchase({ id: a.targetId })).length], [2, 10100, 1, 1, 1], "取り消しは未払いの分だけ (承認の記録も)");
  ok(db.auditLogs.filter((a) => a.action === "delete" && /読み込む一覧を間違えた/.test(a.summary)).length === 2, "取り消しの理由を変更履歴に残す");
}

section("5. 銀行の総合振込の明細の読み取り");
let statement;
{
  statement = TS.parseTransferStatementText(STATEMENT_TEXT());
  eq([statement.date, statement.updatedAt, statement.rows.length, statement.problems], ["2031-12-01", "2031-11-29", 4, []], "振込指定日の年は最終更新日時から・4 件・合計と一致");
  eq(statement.rows.map((r) => [r.no, r.kana, r.kanji ?? "", r.bankCode, r.branchCode, r.type, r.number, r.code1 ?? "", r.pay, r.amount, r.feeBearer, r.fee]), [
    [1, "ミナトザイリヨウ", "みなと材料", "0999", "201", "1", "1111111", "0000000077", 30000, 29835, "theirs", 165],
    [2, "カワナイソウ", "", "0999", "202", "2", "2222222", "0000000003", 28000, 28000, "ours", 165],
    [3, "ヤマタタミドコ", "やま畳床", "0888", "301", "1", "3333333", "", 15000, 15000, "ours", 330],
    [4, "ナゾノカイシヤ", "", "0999", "203", "1", "4444444", "0000000001", 5000, 5000, "ours", 165],
  ], "1 件 3 行 (カナ名・金融機関・金額 / No. / 漢字名・支店・口座) を読む");
  eq(statement.totals, { count: 4, pay: 78000, amount: 77835, fee: 825, feeOurs: 660, feeTheirs: 165 }, "合計の欄");
  eq([statement.sender.code, statement.sender.bankCode, statement.sender.branchCode, statement.sender.number], ["1234567890", "0999", "123", "7654321"], "依頼人 (振込元) の口座");
  const bad = TS.parseTransferStatementText(STATEMENT_TEXT({ pay: "79,000" }));
  ok(bad.problems.some((p) => /支払金額の合計 78,000 円 が、明細の合計欄 79,000 円/.test(p)), "合計が合わなければ知らせる");
  ok(/確かめが合いません/.test(TS.planStatement(makeDb(), bad).blocked ?? ""), "合わない明細は記録しない");
  eq(TS.parseTransferStatementText("関係のない文書\n2031/11/29"), undefined, "総合振込の明細でない文字は読まない");
  const csv = TS.readTransferStatementTable([["No", "振込指定日", "受取人名", "金融機関コード", "支店コード", "預金種目", "口座番号", "コード1", "支払金額", "振込金額", "手数料", "手数料区分"], ["1", "2031/12/01", "ﾐﾅﾄｻﾞｲﾘﾖｳ", "999", "201", "普通", "1111111", "77", "30,000", "29,835", "165", "先方負担"], ["合計", "", "", "", "", "", "", "", "30,000", "29,835", "", ""]]);
  eq([csv.date, csv.rows.length, csv.rows[0].bankCode, csv.rows[0].feeBearer, csv.rows[0].pay, csv.problems], ["2031-12-01", 1, "0999", "theirs", 30000, []], "CSV・Excel の明細も見出しの言葉で読む");
}

section("6. 仕入先の照らし合わせ (名前で。コード 1 は裏付けだけ)");
{
  const s = [sup("a", "そら商店", "ソラシヨウテン", { code: "10" }), sup("b", "そら商事", "ソラシヨウテン", { code: "11" }), sup("c", "みなと材料", "", { code: "1" }), sup("d", "うみ建材", "ウミケンザイ", { code: "12", bank: { bankCode: "0999", branchCode: "210", type: "1", number: "5555555", holder: "ﾍﾞﾂﾉﾅﾏｴ" } })];
  const row = (o) => ({ no: 1, kana: "", bankCode: "0999", branchCode: "200", type: "1", number: "0000001", pay: 1, amount: 1, feeBearer: "ours", fee: 0, ...o });
  const m1 = TS.matchStatementSupplier(s, row({ kana: "ソラシヨウテン", code1: "0000000011" }));
  eq([m1.supplier?.id, m1.how, m1.codeAgrees], ["b", "kana", true], "同じカナ名の仕入先が 2 社 → コード 1 が取引先コードと同じほう");
  const m2 = TS.matchStatementSupplier(s, row({ kana: "ソラシヨウテン", code1: "0000000099" }));
  eq([m2.supplier, m2.candidates.map((x) => x.id)], [undefined, ["a", "b"]], "決まらなければ候補 (記録しない)");
  const m3 = TS.matchStatementSupplier(s, row({ kana: "ナゾノカイシヤ", code1: "0000000001" }));
  eq([m3.supplier, m3.candidates.length], [undefined, 0], "コード 1 が取引先コードと同じでも、名前が合わなければ仕入先にしない");
  const m4 = TS.matchStatementSupplier(s, row({ kana: "ベツノナマエ", branchCode: "210", number: "5555555" }));
  eq([m4.supplier?.id, m4.how], ["d", "account"], "登録済みの口座と同じ");
  const m5 = TS.matchStatementSupplier(s, row({ kana: "ミナトザイリヨウテン", kanji: "みなと材料店" }));
  eq([m5.supplier?.id, m5.how, m5.codeAgrees], ["c", "partial", false], "名前の一部が合うだけなら「名前の一部」");
  const p5 = TS.planStatement({ suppliers: s, purchases: [], settings: [] }, { date: "2031-12-01", rows: [row({ kana: "ミナトザイリヨウテン", kanji: "みなと材料店", code1: "1" })], totals: {}, problems: [] });
  eq([p5.rows[0].state, p5.rows[0].supplierId, p5.rows[0].candidates.map((c) => c.id), p5.rows[0].bankFill, p5.totals.supplierMissing], ["confirm", undefined, ["c"], "none", 1], "名前の一部だけなら、コード 1 が合っても人が選ぶまで仕入先にしない (口座も入れない)");
  const p5b = TS.planStatement({ suppliers: s, purchases: [], settings: [] }, { date: "2031-12-01", rows: [row({ kana: "ミナトザイリヨウテン", kanji: "みなと材料店" })], totals: {}, problems: [] }, { assign: { 1: "c" } });
  eq([p5b.rows[0].state, p5b.rows[0].how, p5b.rows[0].bankFill], ["invoice", "assigned", "fill"], "選べば仕入先にする");
  const s2 = [...s, sup("e", "みなと材料店舗", "", { code: "2" })];
  const m7 = TS.matchStatementSupplier(s2, row({ kana: "ミナト", kanji: "みなと材料店", code1: "2" }));
  eq([m7.supplier, m7.candidates.map((x) => x.id).sort()], [undefined, ["c", "e"]], "名前の一部が 2 社に合えば、コード 1 では選ばない");
  const m6 = TS.matchStatementSupplier(s, row({ kana: "ﾐﾅﾄ", kanji: "株式会社みなと材料" }));
  eq([m6.supplier?.id, m6.how], ["c", "kanji"], "漢字名は会社の種類を除いて比べる");
  eq([TS.supplierByRef(s, "c")?.id, TS.supplierByRef(s, "0012")?.id, TS.supplierByRef(s, "うみ建材")?.id, TS.supplierByRef(s, "そら")], ["c", "d", "d", undefined], "選んだ仕入先 (ID・取引先コード・名前)");
  eq([TS.pickInvoices([{ id: "x", amount: 7000 }, { id: "y", amount: 8000 }, { id: "z", amount: 9000 }], 15000), TS.pickInvoices([{ id: "x", amount: 7000 }, { id: "y", amount: 8000 }, { id: "z", amount: 9000 }], 16000), TS.pickInvoices([{ id: "x", amount: 7000 }], 6000)], [["x", "y"], ["x", "z"], undefined], "支払金額になる請求書 (古い順の先頭から → 組み合わせ)");
}

section("7. 明細から総合振込を記録する (請求書を振込指定日に支払完了・空の口座だけ入れる)");
let scenario;
{
  const db = makeDb();
  TK.applyOpenings(db, takeoverPlan, "u_admin", at, () => `AP-OPEN-${db.purchases.length + 1}`);
  PIA.applyPurchaseImport(db, { rows: novRows, month: "2031-11", exclude: [{ supplier: "3", amount: 28000, reason: "10月末の残高と同じ請求書" }] }, "u_admin", TODAY, "11月.csv");
  const before = JSON.stringify(db);
  const plan = TS.planStatement(db, statement);
  eq(JSON.stringify(db), before, "計画は何も書かない");
  eq(plan.rows.map((r) => [r.row.no, r.state, r.supplierId ?? "", r.how ?? "", Boolean(r.codeAgrees), r.bankFill, r.invoiced]), [
    [1, "matched", "s1", "kana", false, "fill", 30000],
    [2, "matched", "s3", "account", true, "same", 28000],
    [3, "matched", "s2", "kana", false, "conflict", 15000],
    [4, "supplier", "", "", false, "none", 0],
  ], "名前 (カナ名・登録済みの口座の名義)・口座で仕入先・支払金額で請求書 (コード 1 の一致は裏付けとして数える)");
  ok(plan.rows[2].notes.some((n) => /登録済みの口座と、明細の口座が違います/.test(n)), "登録済みの口座と違えば知らせる");
  eq([plan.totals.matched, plan.totals.byName, plan.totals.codeAgrees, plan.totals.supplierMissing, plan.no, plan.blocked], [3, 2, 1, 1, "FB-203112-1", undefined], "合計 (名前で決めた行・コード 1 も合った行・仕入先の決まらない行)");
  const r = TSA.applyStatement(db, statement, "u_office", { file: "12月1日.pdf", banks: true, batch: true });
  eq([r.error, r.paid, r.filled, r.conflicts, r.no, r.created], [undefined, 4, 2, 1, "FB-203112-1", true], "記録: 請求書 4 枚を支払完了・仕入先 2 社に入れた・違う口座 1 件");
  const paid = db.purchases.filter((p) => p.status === "paid");
  eq([paid.length, paid.every((p) => p.paidAt === "2031-12-01" && p.payMethod === "bulk_transfer" && p.payReference === "総合振込 FB-203112-1"), paid.reduce((a, p) => a + p.amount, 0)], [4, true, 73000], "支払完了の日は振込指定日 (12/1)");
  const s1 = db.suppliers.find((s) => s.id === "s1");
  const s2 = db.suppliers.find((s) => s.id === "s2");
  const s3 = db.suppliers.find((s) => s.id === "s3");
  eq([s1.payProfile.bank?.number, s1.payProfile.bank?.branchCode, s1.payProfile.fee, s1.payProfile.feeBearer], ["1111111", "201", 165, "theirs"], "口座のない仕入先に明細の口座・手数料・負担を入れる");
  eq([s2.payProfile.bank.number, s2.payProfile.fee], ["9999999", 330], "登録済みの口座・手数料は変えない");
  eq([s3.payProfile.bank.number, s3.payProfile.fee, s3.payProfile.feeBearer], ["2222222", 165, "ours"], "口座が同じなら空の手数料だけ入れる");
  ok(db.auditLogs.some((a) => a.entity === "supplier" && a.entityId === "s1" && a.changes?.some((c) => c.field === "振込先の口座")), "仕入先の変更は変更履歴 (変更前・変更後)");
  const b = TR.transferBatches(db.settings).find((x) => x.id === plan.batchId);
  eq([b.no, b.date, b.paid.date, b.count, b.total, b.rows.map((x) => x.supplierId), b.statement.pay, b.statement.feeOurs, b.statement.feeTheirs], ["FB-203112-1", "2031-12-01", "2031-12-01", 4, 77835, ["s1", "s3", "s2", ""], 78000, 660, 165], "支払完了の総合振込 (振込金額の合計 = 通帳から出た額・仕入先の決まらない行も合計に入る)");
  ok(TS.isStatementBatch(b) && !TR.isLiveBatch(b), "明細から記録した振込は支払完了 (ファイルの出力・支払完了の操作の対象外)");
  // もう一度読み込む: 決まらなかった行だけ選んで記録
  const p2 = TS.planStatement(db, statement, { assign: { 4: "5" } });
  eq(p2.rows.map((x) => x.state), ["recorded", "recorded", "recorded", "invoice"], "記録済みの行はそのまま・選んだ仕入先に支払待ちの請求書がなければ「請求書が決まらない」");
  db.purchases.push({ id: "pur_late", number: "AP-L1", supplierId: "s5", storeId: "koshi", invoiceDate: "2031-10-31", dueDate: "2031-11-30", amount: 5000, taxAmount: 454, account: "畳小物", description: "あとで登録した請求書", status: "approved", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at });
  const r2 = TSA.applyStatement(db, statement, "u_office", { file: "12月1日.pdf", assign: { 4: "5" }, banks: true, batch: true });
  eq([r2.error, r2.paid, r2.created, db.purchases.find((p) => p.id === "pur_late").paidAt], [undefined, 1, false, "2031-12-01"], "選んだ仕入先の請求書を追加で支払完了 (記録は同じ総合振込)");
  ok(db.suppliers.find((s) => s.id === "s5").payProfile.bank?.number === "4444444", "選んだ仕入先にも口座を入れる");
  eq(TR.transferBatches(db.settings).filter((x) => TS.isStatementBatch(x)).length, 1, "同じ明細は 1 つの記録");
  // 同じ日の別の明細・ファイルから作った同じ振込は二重に記録しない
  const other = TS.parseTransferStatementText(STATEMENT_TEXT().replace("5,000円      5,000円", "6,000円      6,000円").replace("78,000円", "79,000円").replace("77,835円", "78,835円").replace("78,660円", "79,660円"));
  ok(/別の明細/.test(TS.planStatement(db, other).blocked ?? ""), "同じ振込指定日の別の明細は記録しない (先に取り消す)");
  scenario = db;
}

section("8. 銀行の明細の照合の候補 (振込金額の合計・手数料の合計)");
{
  const db = scenario;
  const batchId = TR.transferBatches(db.settings).find((x) => TS.isStatementBatch(x)).id;
  const line = (id, amount, description) => ({ id, accountId: "acc1", date: "2031-12-01", dir: "out", amount, description, seq: 1, fp: id, importId: "imp1" });
  db.settings.push({ id: "bank_lines:acc1:2031-12", value: { lines: [line("bl1", 77835, "ｿｳｷﾝ ｿｳｺﾞｳﾌﾘｺﾐ"), line("bl2", 825, "ﾃｽｳﾘﾖｳ")] }, updatedAt: at });
  const ctx = M.matchContext(db);
  const c1 = M.lineCandidates(ctx, db.settings.at(-1).value.lines[0], 20);
  eq([c1[0].key, c1[0].action], [`link:bt:${batchId}`, "link"], "送金の行 = 支払完了の総合振込に結び付け");
  const c2 = M.lineCandidates(ctx, db.settings.at(-1).value.lines[1], 20);
  eq([c2[0].key, c2[0].category], [`btfee:${batchId}`, "fee"], "手数料の行 = 総合振込の振込手数料として分類");
  ok(/当方負担 ¥660・先方負担 ¥165/.test(c2[0].note ?? "") && c2[0].reasons.some((x) => /手数料の合計 ¥825/.test(x)), "当方負担と先方負担 (請求額から差し引いた分) の内訳をメモに残す");
  ok(!M.lineCandidates(ctx, line("bl3", 999, "ﾃｽｳﾘﾖｳ"), 20).some((c) => c.key.startsWith("btfee:")), "金額が手数料の合計と違えば出さない");
  const r1 = BA.applyBankAction(db, "u_office", "bl1", { action: "link", links: [{ type: "transfer_batch", id: batchId }] }, TODAY);
  const r2 = BA.applyBankAction(db, "u_office", "bl2", { action: "classify", category: "fee", note: c2[0].note }, TODAY);
  eq([r1.error, r2.error, r2.line.match.note], [undefined, undefined, c2[0].note], "照合できる (手数料の行のメモ)");
  const u = TSA.undoStatementBatch(db, "u_office", batchId, "やり直し");
  ok(/銀行の入出金明細に結び付けています/.test(u.error ?? "") && db.purchases.filter((p) => p.status === "paid").length === 5, "銀行の明細と照合した記録は取り消せない");
}

section("9. 月の買掛一覧は実際に払った日で数える (12/1 の振込は 12 月の支払)");
{
  const db = scenario;
  const nov = APM.apMonthly(db, "2031-11", { scope: "bulk" });
  const dec = APM.apMonthly(db, "2031-12", { scope: "bulk" });
  eq([nov.totals.opening, nov.totals.purchases, nov.totals.payments, nov.totals.closing], [78000, 25100, 0, 103100], "11 月: 10 月末の残 (あとで登録した 10 月の請求書を含む) + 11 月の仕入 (外した行を除く)・12/1 の支払は数えない");
  eq([dec.totals.opening, dec.totals.payments, dec.totals.closing], [103100, 78000, 25100], "12 月: 12/1 の振込を支払に数える");
  eq(nov.suppliers.find((s) => s.supplierId === "s3").closing, 28000, "手直しした仕入先の 11 月末の残 (11 月の同じ請求書は二重にしない)");
  // 取り消すと請求書は支払待ちに戻る
  const db2 = structuredClone(db);
  db2.settings = db2.settings.filter((s) => !s.id.startsWith("bank_lines:"));
  const batchId = TR.transferBatches(db2.settings).find((x) => TS.isStatementBatch(x)).id;
  const u = TSA.undoStatementBatch(db2, "u_office", batchId, "読み込む明細を間違えた");
  eq([u.error, u.count, db2.purchases.filter((p) => p.status === "paid").length, TR.transferBatches(db2.settings).length], [undefined, 5, 0, 0], "銀行の明細と照合する前なら取り消せる (請求書は支払待ちに戻す)");
  eq(APM.apMonthly(db2, "2031-12", { scope: "bulk" }).totals.payments, 0, "取り消すと支払に数えない");
}

section("9b. 総合振込の仕入先へ個別に振り込んだ分・インターネットバンキングの「資金移動」・明細と一緒の相殺 (2026-12-09)");
{
  const db = structuredClone(scenario);
  // 架空の仕入先: 銀行の摘要は「IB」+ 名前の先頭だけ (区切りなし)
  db.suppliers.push(sup("s9", "なぎさ機器工業", "ナギサキキコウギヨウ", { code: "9", feeBearer: "ours", bank: { bankCode: "0999", branchCode: "209", type: "1", number: "9090909", holder: "ﾅｷﾞｻｷｷｺｳｷﾞﾖｳｶﾌﾞｼｷｶﾞｲｼﾔ" } }));
  db.purchases.push({ id: "pi_s9", number: "AP-9", supplierId: "s9", storeId: "hq", invoiceDate: "2031-10-31", dueDate: "2031-11-30", scheduledPayDate: "2031-11-30", amount: 31944, taxAmount: 0, description: "10 月分", status: "approved", source: "manual", registeredBy: "u_office", createdAt: at, updatedAt: at });
  db.settings.push({ id: "bulk_transfer_sender", value: { clientCode: "1234567890", clientName: "ｶ)ﾐﾅﾄﾀﾀﾐ", bankCode: "0999", branchCode: "123", type: "1" }, updatedAt: at });
  const line = (id, amount, payer, description = "ＩＢ資金移動") => ({ id, accountId: "acc1", date: "2031-12-01", dir: "out", amount, payer, description, seq: 1, fp: id, importId: "imp1" });
  eq(M.payeeOf(line("x", 1, "IBﾅｷﾞｻｷｷｺｳｷﾞ")), "ナギサキキコウギ", "名前の前に区切りなしで付いた IB を外す");
  eq(M.payeeOf(line("x", 1, "IBｶ) ﾗｸ-ﾝ")), "カ) ラク-ン", "法人の略号の前の IB も外す");
  eq(M.payeeOf(line("x", 1, "IBMｼﾞﾔﾊﾟﾝ")), "IBMジヤパン", "英字が続く名前は削らない");
  const ctx = M.matchContext(db);
  const c = M.lineCandidates(ctx, line("bl9", 31944, "IBﾅｷﾞｻｷｷｺｳｷﾞ"), 5);
  eq([c[0].action, c[0].purchaseIds, c[0].method, c[0].score >= M.BULK_MIN_SCORE], ["pay_purchase", ["pi_s9"], "transfer", true], "銀行で名前が切れた個別の振込も、総合振込の仕入先の請求書を都度振込で支払完了の候補 (確か)");
  ok(!c.some((x) => x.category === "internal"), "ほかの会社への「資金移動」は口座間の振替の候補にしない");
  const own = M.lineCandidates(ctx, line("bl10", 1000000, "IBｶ)ﾐﾅﾄﾀﾀﾐ"), 5);
  eq([own[0].category, own[0].score], ["internal", 80], "相手が自社 (振込元の依頼人名) の資金移動は口座間の振替");
  const blank = M.lineCandidates(ctx, line("bl11", 5000, ""), 5).find((x) => x.category === "internal");
  eq(blank?.score, 45, "相手の名前がない資金移動は参考の候補 (確かめる)");
  eq(M.lineCandidates(ctx, line("bl12", 5000, "", "定期預金"), 5).find((x) => x.category === "internal")?.score, 60, "定期預金・積立は今までどおり");
  // 明細と一緒に相殺を登録 (前の月に誤って払った額を今回の振込から差し引いた)
  const r1 = TS.statementAdjusts(db, "2031-12", [{ supplier: "9", amount: 10000, memo: "前月の誤払いと相殺" }], "u_office", at);
  eq([r1.errors, r1.adds.map((a) => [a.supplierId, a.kind, a.amount, a.method])], [[], [["s9", "offset", 10000, "bulk_transfer"]]], "仕入先 (取引先コード) の相殺を振込指定日の月に足す");
  const settings2 = TS.withAdjusts(db.settings, "2031-12", r1.adds);
  eq(TS.statementAdjusts({ ...db, settings: settings2 }, "2031-12", [{ supplier: "9", amount: 10000, memo: "前月の誤払いと相殺" }], "u_office", at).adds.length, 0, "同じ相殺は 2 回足さない");
  eq(TS.statementAdjusts(db, "2031-12", [{ supplier: "9", amount: 10000, memo: "" }, { supplier: "99", amount: 1, memo: "x" }], "u_office", at).errors.length, 2, "理由のない相殺・見つからない仕入先は断る");
  const stmt = { date: "2031-12-01", rows: [{ no: 1, kana: "ｿﾉﾀ ﾀﾛｳ", bankCode: "0999", branchCode: "210", type: "1", number: "1212121", pay: 21944, amount: 21944, feeBearer: "ours", fee: 165 }], totals: {}, problems: [] };
  const p = TS.planStatement({ ...db, settings: settings2 }, stmt, { assign: { 1: "9" } });
  eq([p.rows[0].state, p.rows[0].offset, p.rows[0].invoiced], ["matched", 10000, 31944], "相殺のあとの振込額 (別の名義) でも、選んだ仕入先の請求書を請求額で消し込む");
}

section("10. 画面の操作 (権限・確かめる印・取り消し)");
{
  const today = toDateKey(new Date());
  const cur = today.slice(0, 7);
  const prev = TK.prevMonthOf(cur, 1);
  const prev2 = TK.prevMonthOf(cur, 2);
  const end = (m) => APM.monthEnd(m);
  await store.mutate((x) => {
    const d = makeDb();
    for (const k of Object.keys(d)) x[k] = d[k];
    x.purchases.push({ id: "ap_open_1_x", number: "AP-O1", supplierId: "s1", storeId: "koshi", invoiceDate: end(prev2), dueDate: `${cur}-01`, amount: 30000, taxAmount: 0, account: "畳材料", description: "以前の買掛残高", status: "approved", approvedBy: "u_admin", source: "manual", registeredBy: "u_admin", createdAt: at, updatedAt: at });
  });
  const csv = ["取引先コード,店舗,科目,金額,請求日", `1,合志,畳材料,"12,000",${end(prev).replace(/-/g, "/")}`, `2,玉名,畳材料,"9,000",${end(prev).replace(/-/g, "/")}`].join("\n");
  let r = await act(office, () => A_AP.readPurchaseList(upload([["仕入.csv", csv]])));
  ok(/管理者/.test(r.err ?? ""), "月の仕入の一括登録は管理者だけ");
  r = await act(admin, () => A_AP.readPurchaseList(upload([["仕入.pdf", csv]])));
  ok(/CSV・Excel/.test(r.err ?? ""), "CSV・Excel でないファイルは断る");
  r = await act(admin, () => A_AP.readPurchaseList(upload([["仕入.csv", csv]], { exclude: "1, 12000" })));
  ok(/外す行: 1 行目: 理由を入れてください/.test(r.err ?? ""), "外す行の理由がなければ断る");
  r = await act(admin, () => A_AP.readPurchaseList(upload([["仕入.csv", csv]], { month: prev })));
  const pi = r.sp?.get("pi");
  ok(pi && /2 行/.test(r.msg ?? "") && store.getDb().purchases.length === 1, `読み込んだだけでは登録しない (${r.msg ?? r.err})`);
  r = await act(admin, () => A_AP.applyPurchaseList(form({ pi })));
  ok(/確かめました/.test(r.err ?? "") && store.getDb().purchases.length === 1, "確かめた印がなければ登録しない");
  r = await act(admin, () => A_AP.updatePurchaseList(form({ pi, month: prev, exclude: "2, 9000, 別の方法で払った" })));
  const pi2 = r.sp?.get("pi");
  ok(/直しました/.test(r.msg ?? "") && pi2 && pi2 !== pi, "外す行を直せる (直した内容は新しい一時保存)");
  r = await act(admin, () => A_AP.applyPurchaseList(form({ pi, confirm: "on" })));
  ok(/見つかりません/.test(r.err ?? "") && store.getDb().purchases.length === 1, "直す前の一時保存では登録しない");
  r = await act(admin, () => A_AP.applyPurchaseList(form({ pi: pi2, confirm: "on" })));
  ok(/仕入請求書 1 枚 \(¥12,000\) を支払承認済みで登録しました \(外した行 1 件\)/.test(r.msg ?? ""), `登録 (${r.msg ?? r.err})`);
  eq(store.getDb().purchases.filter((p) => PI.isImportedPurchase(p) && p.status === "approved").length, 1, "支払承認済みの請求書");
  r = await act(admin, () => A_AP.undoPurchaseList(form({ month: prev, confirm: "on" })));
  ok(/理由/.test(r.err ?? ""), "取り消しは理由が必須");
  r = await act(admin, () => A_AP.undoPurchaseList(form({ month: prev, confirm: "on", reason: "間違えた" })));
  ok(/1 枚 \(¥12,000\) を取り消しました/.test(r.msg ?? "") && store.getDb().purchases.length === 1, "取り消し");
  // 総合振込の明細 (CSV)
  const stCsv = ["振込指定日,受取人名,金融機関コード,支店コード,預金種目,口座番号,支払金額,振込金額,手数料,手数料区分", `${cur}/01,ﾐﾅﾄｻﾞｲﾘﾖｳ,0999,201,普通,1111111,"30,000","29,835",165,先方負担`].join("\n").replace(`${cur}/01`, `${cur.replace("-", "/")}/01`);
  r = await act(mgr, () => A_AP.readTransferStatement(upload([["明細.csv", stCsv]])));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "明細の記録は本部スタッフ・管理者");
  r = await act(office, () => A_AP.readTransferStatement(upload([["明細.csv", "a,b\n1,2"]])));
  ok(/列/.test(r.err ?? ""), "明細の列がなければ断る");
  r = await act(office, () => A_AP.readTransferStatement(upload([["明細.csv", stCsv]])));
  const sid = r.sp?.get("st");
  ok(sid && /1 件/.test(r.msg ?? ""), `明細を読み込む (${r.msg ?? r.err})`);
  r = await act(office, () => A_AP.applyTransferStatement(form({ st: sid, what: "banks", confirm: "on" })));
  ok(/仕入先 1 社に口座・手数料を入れました/.test(r.msg ?? "") && store.getDb().purchases[0].status === "approved", "口座だけを入れる (支払完了にはしない)");
  r = await act(office, () => A_AP.applyTransferStatement(form({ st: sid, what: "all", confirm: "on" })));
  ok(/請求書 1 枚を支払完了/.test(r.msg ?? "") && store.getDb().purchases[0].paidAt === `${cur}-01`, `総合振込として記録 (${r.msg ?? r.err})`);
  const bid = TR.transferBatches(store.getDb().settings)[0].id;
  r = await act(office, () => A_AP.undoTransferStatement(form({ id: bid, reason: "やり直し" })));
  ok(/取り消します/.test(r.err ?? ""), "取り消しは印が必要");
  r = await act(office, () => A_AP.undoTransferStatement(form({ id: bid, reason: "やり直し", confirm: "on" })));
  ok(/請求書 1 枚を支払待ちに戻しました/.test(r.msg ?? "") && store.getDb().purchases[0].status === "approved", "取り消すと支払待ちに戻る");
  // 引き継ぎの手直しの保存 (管理者)
  const XW = await imp("lib/xlsx-write.ts");
  const fdx = new FormData();
  fdx.append("files", new File([XW.writeXlsx([{ name: "13.10", rows: LEDGER }])], "買掛一覧R13年度.xlsx"));
  r = await act(admin, () => A_TK.readTakeoverFiles(fdx));
  const batch = r.sp?.get("batch");
  r = await act(office, () => A_TK.saveTakeoverFixes(form({ batch, month: "2031-10", fixes: "3, 28000, 表の残高の誤り" })));
  ok(/管理者/.test(r.err ?? ""), "残高の手直しは管理者だけ");
  r = await act(admin, () => A_TK.saveTakeoverFixes(form({ batch, month: "2031-10", fixes: "3, 28000" })));
  ok(/理由を入れてください/.test(r.err ?? ""), "理由のない手直しは断る");
  r = await act(admin, () => A_TK.saveTakeoverFixes(form({ batch, month: "2031-10", fixes: "3, 28000, 表の残高の誤り" })));
  const batch2 = r.sp?.get("batch");
  eq([/手直し 1 件/.test(r.msg ?? ""), batch2 !== batch, (await TKB.readTakeoverBatch(batch2)).overrides, await TKB.readTakeoverBatch(batch)], [true, true, [{ supplier: "3", amount: 28000, reason: "表の残高の誤り" }], null], "手直しを読み込んだ表に残す (まだ登録しない・前の一時保存は消す)");
}

section("11. 開発担当の data-fix (確認だけ → apply=1)");
{
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = async (task, qs, body) => (await route.POST(new Request(`http://test.local/api/cron/data-fix?task=${task}${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-ap-november", "content-type": "application/json" }, body: JSON.stringify(body) }))).json();
  const today = toDateKey(new Date());
  const prev = TK.prevMonthOf(today.slice(0, 7), 1);
  const rows = [{ code: "1", store: "合志", account: "畳材料", amount: 4400, invoiceDate: APM.monthEnd(prev) }];
  let j = await call("purchase-import", "", { rows, month: prev });
  eq([j.ok, j.applied, j.totals.invoices, j.invoices[0].state], [true, false, 1, "new"], "既定は確認だけ");
  j = await call("purchase-import", "&apply=1", { rows, month: prev });
  eq([j.applied, j.result.created, j.result.amount], [true, 1, 4400], "apply=1 で登録");
  j = await call("purchase-import", "&apply=1", { rows, month: prev });
  eq([j.applied, j.ok], [false, false], "何度実行しても増えない");
  j = await call("purchase-import", "&apply=1", { undo: { month: prev, reason: "やり直し" } });
  eq([j.applied, j.removed], [true, 1], "取り消し");
  j = await call("payables-takeover", "", { file: TK.readTakeover([{ name: "買掛一覧R13年度.xlsx / 13.10", rows: LEDGER }]), month: "2031-10", overrides: [{ supplier: "3", amount: 28000, reason: "表の残高の誤り" }] });
  eq([j.applied, j.openings.find((o) => o.code === "3").amount, j.openings.find((o) => o.code === "3").fixed.table, j.checks.find((c) => c.code === "3").fixed.reason], [false, 28000, 30800, "表の残高の誤り"], "引き継ぎの確認に手直しと理由");
  j = await call("payables-takeover", "", { file: TK.readTakeover([{ name: "買掛一覧R13年度.xlsx / 13.10", rows: LEDGER }]), month: "2031-10", overrides: "3, 28000" });
  ok(/理由を入れてください/.test(j.error ?? ""), "文字の手直しも理由が必須");
  j = await call("transfer-statement", "", { file: { name: "明細.pdf", base64: Buffer.from("%PDF-1.4 壊れた").toString("base64") } });
  ok(/PDF/.test(j.error ?? ""), "読めない PDF は分かる言葉で断る");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${fails.length ? `失敗 ${fails.length} 件 / 通過 ${pass} 件` : `すべて通りました (${pass})`}`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
