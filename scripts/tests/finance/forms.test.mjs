/**
 * 税理士事務所に渡す資料の様式 (現金出納帳・材料移動・支払予定表。お客様の今の様式と同じ並び) のテスト
 *   node scripts/tests/finance/forms.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-forms-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "forms-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-forms",
  CRON_SECRET: "test-cron-forms",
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
const CB = await imp("lib/accountant/cash-sheet.ts");
const MARKS = await imp("lib/cash-marks.ts");
const BANK = await imp("lib/cash-bank.ts");
const ACC = await imp("lib/accounting.ts");
const EP = await imp("lib/accounting-epson.ts");
const XW = await imp("lib/xlsx-write.ts");
const XR = await imp("lib/xlsx.ts");
const XLSX = createRequire(import.meta.url)("xlsx");
const A_CASH = await imp("lib/actions/cashbook.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi");
const other = u("u_other", "store_staff", "nishi");
const ALL = () => true;
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, mgr, staff, other];
  return db;
}
const CTX = (month, extra = {}) => ({ month, inScope: ALL, canViewPurchase: () => true, ...extra });
const cv = (c) => (c && typeof c === "object" ? c.v : c) ?? "";
const vals = (sheet) => sheet.rows.map((r) => r.map(cv));
/** 書き出した .xlsx を読み戻す (数式・結合を含む) */
const back = (sheets, font) => XLSX.read(XW.writeXlsx(sheets, font ? { font } : {}), { cellFormula: true, cellStyles: true });

let seq = 0;
const cash = (o) => ({ id: `c${++seq}`, number: `CASH-${seq}`, storeId: "koshi", direction: "out", description: "", source: "manual", recordedBy: "u_staff", createdAt: new Date(Date.UTC(2031, 8, 1, 0, 0, seq)).toISOString(), updatedAt: at, ...o });

section("1. 現金出納帳 (お客様の「本部・店舗出納帳」の様式)");
{
  const db = makeDb();
  db.suppliers = [{ id: "s1", name: "みなと材料", payProfile: { nonInvoice: true }, createdAt: at, updatedAt: at }, { id: "s2", name: "やま工務", payMethod: "cash", createdAt: at, updatedAt: at }];
  db.expenses = [{ id: "e1", number: "EXP-1", storeId: "koshi", submittedBy: "u_staff", date: "2031-09-05", vendor: "さくら商店", amount: 1080, taxAmount: 80, account: "接待交際費", paymentMethod: "cash", description: "お茶菓子", status: "paid", source: "manual", createdAt: at, updatedAt: at }];
  db.purchases = [
    { id: "p1", number: "PUR-1", storeId: "koshi", supplierId: "s1", invoiceDate: "2031-09-01", amount: 22000, taxAmount: 2000, account: "材料費", description: "角材", status: "paid", payMethod: "cash", paidAt: "2031-09-06", createdAt: at, updatedAt: at },
    { id: "p2", number: "PUR-2", storeId: "koshi", supplierId: "s2", invoiceDate: "2031-09-01", amount: 3000, taxAmount: 272, account: "外注費", description: "手伝い", status: "paid", payMethod: "cash", paidAt: "2031-09-06", bookAs: "payable", splits: [{ storeId: "koshi", account: "外注費", amount: 1000 }, { storeId: "hq", account: "外注費", amount: 2000 }], createdAt: at, updatedAt: at },
  ];
  const inv = (id, customerId) => ({ id, number: `INV-${id}`, storeId: "koshi", customerId, status: "paid", total: 0, subtotal: 0, taxAmount: 0, issueDate: "2031-09-01", dueDate: "2031-09-30", items: [], createdAt: at, updatedAt: at });
  db.invoices = [inv("i1", "cu1"), inv("i2", "cu2"), inv("i3", "cu3")];
  const pay = (id, invoiceId, o) => ({ id, invoiceId, date: "2031-09-02", recordedBy: "u_staff", createdAt: at, ...o });
  db.payments = [
    pay("pay1", "i1", { method: "cash", amount: 98400 }),
    pay("pay2", "i1", { method: "voucher", amount: 60000, voucher: { kind: "own", bookAmount: 50000, soldCash: true, premiumWait: true } }),
    pay("pay3", "i2", { method: "voucher", amount: 48000, voucher: { kind: "own", bookAmount: 40000, soldCash: true, premiumWait: true } }),
    pay("pay4", "i3", { method: "cash", amount: 24200, date: "2031-09-01" }),
  ];
  db.cashEntries = [
    cash({ date: "2031-08-31", direction: "in", amount: 500000, account: "その他の入金", description: "8 月までの残り" }),
    cash({ date: "2031-09-01", direction: "in", amount: 24200, account: "売掛金回収 (現金入金)", counterparty: "山本 一郎", description: "INV-i3 の入金", source: "payment", sourceId: "pay4" }),
    cash({ date: "2031-09-02", direction: "in", amount: 98400, account: "売掛金回収 (現金入金)", counterparty: "青木 花子", description: "INV-i1 の入金", source: "payment", sourceId: "pay1" }),
    cash({ date: "2031-09-02", direction: "in", amount: 50000, account: "商品券", counterparty: "青木 花子", description: "INV-i1 商品券の販売", source: "payment", sourceId: "pay2" }),
    cash({ date: "2031-09-02", direction: "in", amount: 40000, account: "商品券", counterparty: "森 次郎", description: "INV-i2 商品券の販売", source: "payment", sourceId: "pay3" }),
    cash({ date: "2031-09-03", amount: 3700, account: "小口現金返却", description: "玉名店釣り銭" }),
    cash({ date: "2031-09-03", amount: 4500, account: "消耗品費", description: "シート・ケース", counterparty: "ホームセンター", burdenStoreId: "koshi" }),
    cash({ date: "2031-09-03", amount: 2160, account: "接待交際費", description: "お茶菓子（スーパー）", counterparty: "スーパー", burdenStoreId: "hq", reducedTax: true, nonInvoice: true }),
    cash({ date: "2031-09-05", amount: 1080, account: "接待交際費", counterparty: "u_staff", description: "EXP-1 の精算", source: "expense", sourceId: "e1" }),
    cash({ date: "2031-09-06", amount: 22000, account: "仕入 (現金払い)", counterparty: "みなと材料", description: "PUR-1 の支払", source: "purchase", sourceId: "p1" }),
    cash({ date: "2031-09-06", amount: 3000, account: "仕入 (現金払い)", counterparty: "やま工務", description: "PUR-2 の支払", source: "purchase", sourceId: "p2" }),
    cash({ date: "2031-09-07", amount: 220000, account: "銀行預入", counterparty: "肥後/フ", description: "9/7", burdenStoreId: "hq", nonInvoice: true }),
    cash({ date: "2031-09-07", amount: 10000, account: "銀行預入", counterparty: "11/30　30万　12/1　20万", description: "肥/フ" }),
    cash({ date: "2031-09-08", direction: "in", amount: 5000, account: "銀行引出", description: "売上金を銀行から引き出し" }),
    cash({ date: "2031-09-09", amount: 3900, account: "その他の出金", description: "仮払" }),
    cash({ date: "2031-09-10", amount: 24200, account: "入金の取消し", counterparty: "山本 一郎", description: "INV-i3 の入金を取消し", source: "payment_void", sourceId: "pay4" }),
    cash({ storeId: "tamana", date: "2031-09-01", direction: "in", amount: 600000, account: "前期繰越", source: "opening", description: "繰越" }),
    cash({ storeId: "tamana", date: "2031-09-03", direction: "in", amount: 3700, account: "小口現金補充", description: "釣銭準備金", counterparty: "工場より" }),
  ];
  const sheets = CB.cashbookSheets(db, CTX("2031-09"));
  eq(sheets.map((s) => s.name), ["2031.9合志", "2031.9中央", "2031.9玉名", "2031.9西"], "店番の順に 1 店舗 1 シート (シート名もお客様と同じ・記帳のない本部は出さない)");
  const v = vals(sheets[0]);
  eq(v[0].slice(0, 2), ["No.", 1], "1 行目 No. 1");
  eq([v[1][3], v[1][4], v[1][6], v[1][7], v[1][9]], [2031, "年", 9, "月", "現金出納帳"], "2 行目 2031 年 9 月 現金出納帳");
  eq(v[3].slice(0, 12), ["月", "日", "勘定科目", "摘　要", "", "", "店番", "税率", "インボイス", "入金", "出金", "差引残高"], "見出しの並び");
  eq(v[5].slice(0, 12), [9, 1, "", "前月繰越", "", "", "", "", "", "", "", 500000], "最初の行 = 月・1 日・前月繰越・残高");
  const rows = v.slice(6).map((r) => r.slice(1, 12).filter((_, i) => i !== 3 && i !== 4));
  eq(rows, [
    ["", "売掛金", "山本 一郎", "", "", "", 24200, "", 524200],
    [2, "売掛金", "青木 花子", "", "", "", 98400, "", 622600],
    ["", "商品券", "青木 花子", "", "", "", 50000, "", 672600],
    ["", "売掛金", "森 次郎", "", "", "", 0, "", 672600],
    ["", "商品券", "森 次郎", "", "", "", 40000, "", 712600],
    [3, "小口現金", "玉名店釣り銭", "", "", "", "", 3700, 708900],
    ["", "消耗品費", "シート・ケース（ホームセンター）", "1", "", "", "", 4500, 704400],
    ["", "接待交際費", "お茶菓子（スーパー）", "5", "8%", "非", "", 2160, 702240],
    [5, "接待交際費", "お茶菓子（さくら商店）", "1", "8%", "", "", 1080, 701160],
    [6, "材料費", "角材（みなと材料）", "1", "", "非", "", 22000, 679160],
    ["", "買掛金", "手伝い（やま工務）", "1・5", "", "", "", 3000, 676160],
    [7, "肥後/フ", "預入（9/7）", "", "", "", "", 220000, 456160],
    ["", "肥/フ", "預入（11/30　30万　12/1　20万）", "", "", "", "", 10000, 446160],
    [8, "普通預金", "売上金を銀行から引き出し", "", "", "", 5000, "", 451160],
    [9, "仮払金", "仮払", "", "", "", "", 3900, 447260],
    [10, "売掛金", "入金の取消し（山本 一郎）", "", "", "", "", 24200, 423060],
  ], "行: 勘定科目・摘要 (相手)・店番・税率・インボイス・入金・出金・残高。日は変わったときだけ");
  const last = rows.at(-1).at(-1);
  eq(last, 500000 + db.cashEntries.filter((c) => c.storeId === "koshi" && c.date >= "2031-09-01").reduce((a, c) => a + (c.direction === "in" ? c.amount : -c.amount), 0), "最後の残高 = 帳簿の残高");
  eq(v.filter((r) => r[12] === "プレミアム商品券").map((r) => [r[3], r[14]]), [["青木 花子", 60000], ["森 次郎", 48000]], "商品券の額面は 売掛金 の行の右に書く (現金のない支払いは 売掛金 0 円の行)");
  eq(v.slice(0, 6).map((r) => [r[12], r[13]]), [["店番", ""], [1, "合志店"], [2, "中央店"], [3, "玉名店"], [4, "西店"], [5, "本部"]], "右上に店番の表");
  if (process.env.FORMS_OUT) fs.writeFileSync(path.join(process.env.FORMS_OUT, "cash.xlsx"), XW.writeXlsx(sheets, { font: "ＭＳ Ｐゴシック" }));
  const wb = back(sheets, "ＭＳ Ｐゴシック");
  const ws = wb.Sheets["2031.9合志"];
  eq([ws.L7.f, ws.L7.v, ws.L6.v], ['IF(AND(J7="",K7=""),"",L6+J7-K7)', 524200, 500000], "差引残高はお客様と同じ数式 (計算済みの値つき)");
  ok(ws["!merges"].some((m) => XLSX.utils.encode_range(m) === "D4:F5") && ws["!merges"].some((m) => XLSX.utils.encode_range(m) === "D7:F7"), "摘要は D〜F を結合");
  ok(XR.readXlsx(XW.writeXlsx(sheets)).length === 4, "システムの読み取りでも読める");
  eq(vals(sheets[2]).slice(5, 8).map((r) => [r[1], r[2], r[3], r[9], r[11]]), [[1, "", "前月繰越", "", 600000], [3, "小口現金", "釣銭準備金（工場より）", 3700, 603700]], "繰越の月は 前月繰越 の行に繰越の額 (別の行にしない)");
  eq(CB.cashbookSheets(db, CTX("2031-09", { storeId: "hq" })).map((s) => s.name), ["2031.9本部"], "本部を選んだときは本部のシート");
  eq(CB.cashbookSheets(db, CTX("2031-09", { inScope: (id) => id === "koshi" })).map((s) => s.name), ["2031.9合志"], "見られる店舗だけ");

  // 会計データの仕訳: 店番の部門・8%・小口現金
  const jr = ACC.buildJournal(db, { from: "2031-09-01", to: "2031-09-30", kinds: ["cash"] });
  const j = (ref) => jr.find((r) => r.ref === db.cashEntries.find((c) => c.description === ref).number);
  eq([j("お茶菓子（スーパー）").debit.dept, j("お茶菓子（スーパー）").debit.taxAmount, j("お茶菓子（スーパー）").credit.dept], ["本部・ショールーム", 160, "合志店"], "仕訳: 借方の部門は店番の店舗・消費税は 8%、貸方の現金は出納帳の店舗");
  eq(EP.epsonTax(j("お茶菓子（スーパー）").debit, ACC.accountingSettings(db)), { code: "32", rate: "K8" }, "エプソン形式でも軽減税率 8%");
  eq([j("シート・ケース").debit.taxAmount, EP.epsonTax(j("シート・ケース").debit, ACC.accountingSettings(db)).rate], [undefined, "10"], "8% を選んでいない行は今までどおり");
  eq([j("玉名店釣り銭").debit.account, j("釣銭準備金").credit.account, j("売上金を銀行から引き出し").credit.account], ["小口現金", "小口現金", "普通預金"], "小口現金の受け渡しは 小口現金、銀行の預け入れ・引き出しは 普通預金");
  eq(ACC.buildJournal(db, { from: "2031-09-01", to: "2031-09-30", kinds: ["cash"], storeId: "hq" }).length, 0, "店舗で絞ると出納帳の店舗の行だけ (店番では分けない)");
  // 店番の初期値
  eq(MARKS.burdenDefaults(db.cashEntries, "koshi", ["消耗品費", "接待交際費", "給与", "通信費"]), { 消耗品費: "koshi", 接待交際費: "hq", 給与: "", 通信費: "koshi" }, "店番の初期値 = 前に選んだ店番 → 給与などは空 → この店舗");
  eq(["9/7", "売上金を銀行へ預け入れ", "肥後銀行", "商工中金", "肥/中央", "熊本第一信用金庫"].map((x) => Boolean(BANK.bankOfEntry({ description: x }).bank)), [false, false, true, true, true, true], "口座の名前と、日付・文を見分ける");
  eq(MARKS.storeNumbers({ stores: [...db.stores, st("kita", "北店", "北")] }).get("kita"), 6, "あとから足した店舗の店番は 6 から");
}

section("2. 現金出納帳の記帳 (店番・税率・インボイス)");
{
  const db = makeDb();
  db.suppliers = [{ id: "s1", name: "みなと材料", payProfile: { nonInvoice: true }, createdAt: at, updatedAt: at }];
  db.purchases = [{ id: "p1", number: "PUR-1", storeId: "koshi", supplierId: "s1", invoiceDate: "2031-09-01", amount: 22000, taxAmount: 2000, account: "材料費", description: "角材", status: "paid", payMethod: "cash", paidAt: "2031-09-06", createdAt: at, updatedAt: at }];
  db.cashEntries = [cash({ date: "2031-09-06", amount: 22000, account: "仕入 (現金払い)", counterparty: "みなと材料", source: "purchase", sourceId: "p1" })];
  await store.syncDb();
  await store.mutate((x) => {
    for (const k of Object.keys(db)) x[k] = db[k];
  });
  const D = () => store.getDb();
  const base = { storeId: "koshi", direction: "out", date: "2031-09-10", amount: 1080, accountOut: "接待交際費", description: "お茶菓子" };
  let r = await act(staff, () => A_CASH.createCashEntry(form({ ...base, marksSent: "1", burdenStoreId: "hq", reducedTax: "1", nonInvoice: "1" })));
  let e = D().cashEntries.at(-1);
  eq([r.err, e.burdenStoreId, e.reducedTax, e.nonInvoice], [null, "hq", true, true], "店番・8%・非インボイスを付けて記帳");
  r = await act(staff, () => A_CASH.createCashEntry(form({ ...base, marksSent: "1", burdenStoreId: "nowhere" })));
  e = D().cashEntries.at(-1);
  eq([r.err, e.burdenStoreId, e.reducedTax, e.nonInvoice], [null, undefined, undefined, undefined], "存在しない店舗は店番なし");
  r = await act(staff, () => A_CASH.createCashEntry(form({ ...base, accountOut: "銀行預入", marksSent: "1", burdenStoreId: "hq", reducedTax: "1" })));
  eq(D().cashEntries.at(-1).burdenStoreId, undefined, "銀行への預け入れには店番を付けない");
  r = await act(staff, () => A_CASH.createCashEntry(form({ ...base })));
  eq([r.err, D().cashEntries.at(-1).burdenStoreId], [null, undefined], "欄のない画面からの記帳 (開いたままの以前の画面) もできる");
  const id = D().cashEntries.find((c) => c.burdenStoreId === "hq").id;
  r = await act(staff, () => A_CASH.updateCashEntry(id, form({ ...base, marksSent: "1", burdenStoreId: "koshi", nonInvoice: "1" })));
  e = D().cashEntries.find((c) => c.id === id);
  eq([r.err, e.burdenStoreId, e.reducedTax, e.nonInvoice], [null, "koshi", undefined, true], "修正で直せる");
  ok(D().auditLogs.at(-1).changes.some((c) => c.field === "burdenStoreId") || D().auditLogs[0].changes?.some((c) => c.field === "burdenStoreId"), "変更履歴に変更前・変更後が残る");
  r = await act(staff, () => A_CASH.updateCashEntry(id, form({ ...base })));
  eq([r.err, /変更はありません/.test(r.err ?? ""), D().cashEntries.find((c) => c.id === id).burdenStoreId], [r.err, true, "koshi"], "欄のない画面からの修正では店番を変えない");
  // 自動で記帳した行
  const auto = D().cashEntries.find((c) => c.source === "purchase").id;
  const of = () => MARKS.cashMarksOf(D())(D().cashEntries.find((c) => c.id === auto));
  eq(of(), { burden: ["koshi"], reduced: false, nonInvoice: true }, "仕入から記帳した行は仕入先・請求書から");
  r = await act(staff, () => A_CASH.updateCashMarks(auto, form({ marksSent: "1", burdenStoreId: "hq" })));
  ok(/権限/.test(r.err ?? ""), "自動の行は店舗スタッフは直せない");
  r = await act(mgr, () => A_CASH.updateCashMarks(auto, form({ marksSent: "1", burdenStoreId: "hq", reducedTax: "1" })));
  eq([r.err, of()], [null, { burden: ["hq"], reduced: true, nonInvoice: false }], "その店舗の店長は店番・税率・インボイスだけ直せる");
  r = await act(admin, () => A_CASH.updateCashMarks(auto, form({ marksSent: "1", burdenStoreId: "koshi", nonInvoice: "1" })));
  e = D().cashEntries.find((c) => c.id === auto);
  eq([r.err, of(), e.burdenStoreId, e.nonInvoice, e.amount], [null, { burden: ["koshi"], reduced: false, nonInvoice: true }, undefined, undefined, 22000], "元の記録と同じ値に戻すと、行には値を残さない (元の記録に付いていく)");
  r = await act(other, () => A_CASH.updateCashMarks(auto, form({ marksSent: "1", burdenStoreId: "hq" })));
  ok(/権限/.test(r.err ?? ""), "ほかの店舗の社員は直せない");
}

section("3. 材料移動 (お客様の「材料移動」の様式)");
{
  const MS = await imp("lib/accountant/material-sheet.ts");
  const A_MS = await imp("lib/actions/material-sheet.ts");
  const BUNDLE = await imp("lib/accountant/bundle.ts");
  const tr = (id, o) => ({ id, number: `MT-${id}`, name: "襖紙", itemCategory: "fusuma", status: "active", createdBy: "u_admin", createdAt: at, ...o });
  const db = makeDb();
  db.customers = [{ id: "cu1", name: "青木 花子", code: "C-1", storeId: "koshi", createdAt: at, updatedAt: at }];
  db.orders = [
    { id: "o1", number: "O-1", customerId: "cu1", storeId: "chuo", title: "畳表替え", status: "invoiced", total: 110000, salesDate: "2031-10-20", source: "quote", progressNotes: [], workerIds: [], createdAt: at, updatedAt: at },
    { id: "o2", number: "O-2", customerId: "cu1", storeId: "chuo", title: "襖張替え", status: "invoiced", total: 55000, salesDate: "2031-11-02", source: "quote", progressNotes: [], workerIds: [], createdAt: at, updatedAt: at },
  ];
  db.materialTransfers = [
    tr("t1", { date: "2031-10-21", fromStoreId: "koshi", toStoreId: "tamana", name: "障子紙 7尺", qty: 6, unitCost: 2000, amount: 12000 }),
    tr("t2", { date: "2031-10-07", fromStoreId: "tamana", toStoreId: "nishi", qty: 6, unitCost: 300.5, amount: 1803 }),
    tr("t3", { date: "2031-10-08", fromStoreId: "nishi", toStoreId: "koshi", qty: 2, unitCost: 305.3, amount: 611 }),
    tr("t4", { date: "2031-10-09", fromStoreId: "hq", toStoreId: "chuo", name: "ミニ畳", itemCategory: "other", qty: 3, unitCost: 500, amount: 1500, note: "体験" }),
    // 同じ月に取り消した組は書かない
    tr("t5", { date: "2031-10-10", fromStoreId: "koshi", toStoreId: "chuo", qty: 1, unitCost: 100, amount: 100, status: "reversed", reversedBy: "t6" }),
    tr("t6", { date: "2031-10-11", fromStoreId: "koshi", toStoreId: "chuo", qty: 1, unitCost: 100, amount: 100, reversalOf: "t5" }),
    // 前の月の分の取消しは、取り消した月にマイナスで書く
    tr("t7", { date: "2031-09-11", fromStoreId: "koshi", toStoreId: "chuo", qty: 4, unitCost: 200, amount: 800, status: "reversed", reversedBy: "t8" }),
    tr("t8", { date: "2031-10-12", fromStoreId: "koshi", toStoreId: "chuo", qty: 4, unitCost: 200, amount: 800, reversalOf: "t7" }),
    tr("t9", { date: "2031-11-01", fromStoreId: "koshi", toStoreId: "chuo", qty: 9, unitCost: 9, amount: 81 }),
    tr("t10", { date: "2031-10-13", fromStoreId: "koshi", toStoreId: "nishi", name: "手数料つきの材料", itemCategory: "other", qty: 3, unitCost: 33.33, amount: 100 }),
  ];
  const adj = (id, o) => ({ id, number: `AD-${id}`, kind: "internal_order", provisional: false, status: "active", createdBy: "u_admin", createdAt: at, ...o });
  db.salesAdjustments = [
    adj("a1", { orderId: "o1", fromStoreId: "koshi", toStoreId: "chuo", base: "tax_included", amount: 22000 }),
    adj("a2", { orderId: "o2", fromStoreId: "koshi", toStoreId: "chuo", base: "tax_included", amount: 5500 }),
    adj("a3", { kind: "hq_special", date: "2031-10-01", fromStoreId: "tamana", toStoreId: "hq", base: "tax_excluded", amount: 90000, treatment: "sales_transfer", reason: "手間" }),
    adj("a4", { kind: "hq_special", date: "2031-10-01", fromStoreId: "nishi", toStoreId: "hq", amount: 30000, treatment: "cost_only" }),
  ];
  db.mgmtEntries = [];
  db.settings = [];
  const blocks = MS.materialBlocks(db, "2031-10", ALL);
  eq(blocks.map((b) => b.title), ["中央店", "玉名店", "西店", "合志店", "本部店"], "店舗の並びは様式どおり (中央・玉名・西・合志・本部店)");
  const B = Object.fromEntries(blocks.map((b) => [b.store.id, b]));
  eq(B.tamana.fusuma.map((x) => [x.name, x.qty, x.unitPrice, x.amount, x.note]), [["障子紙 7尺", 6, 2000, 12000, "合志店より"]], "受け取った店舗の欄に「合志店より」");
  eq(B.nishi.fusuma.map((x) => [x.qty, x.amount, x.note]), [[6, 1803, "玉名店より"], [-2, -611, "合志店へ"]], "工場への移動は渡した店舗の欄にマイナスで");
  eq(B.koshi.fusuma, [], "工場の欄には書かない");
  eq(B.chuo.other.map((x) => [x.name, x.amount, x.note]), [["ミニ畳", 1500, "本部より 体験"]], "襖でない材料は「その他」");
  eq(B.chuo.fusuma.map((x) => [x.date, x.qty, x.amount, x.note]), [["2031-10-12", -4, -800, "合志店より 取消し"]], "同じ月の取消しの組は書かず、前の月の取消しはマイナスで書く");
  eq(B.koshi.internal.map((x) => [x.date, x.name, x.amount, x.note]), [["2031-10-20", "青木 花子 畳表替え", 20000, "中央店より"]], "内部受注は仕事をあげた側の欄に税別で (売上計上日の月だけ)");
  eq([B.tamana.internal.map((x) => [x.name, x.amount, x.note]), B.nishi.internal.length], [[["手間", 90000, "本部より"]], 0], "本部の特殊配分は受け取る店舗の欄・原価のみ計上は書かない");
  // 店舗の範囲
  eq(MS.materialBlocks(db, "2031-10", (id) => id === "tamana").map((b) => b.title), ["玉名店"], "見られる店舗だけ");
  // 品目と単価の一覧
  const p = MS.parseMaterialItems("\t品目\t数量\t単価\t備考\nその他\t販促費・線香\t\t750\n襖材料\t襖紙 A\t\t1,300.5\t税別\n自社商品,30/枚\nその他・襖材料\tベニア\t\t1100\t襖に使う場合\n\n");
  eq([p.items, p.bad], [[{ section: "その他", name: "販促費・線香", price: "750", note: "" }, { section: "襖材料", name: "襖紙 A", price: "1300.5", note: "税別" }, { section: "その他", name: "自社商品", price: "30/枚", note: "" }, { section: "その他・襖材料", name: "ベニア", price: "1100", note: "襖に使う場合" }], []], "一覧は表からの貼り付け (数量の空の列つき)・カンマ区切りを読む");
  eq(MS.parseMaterialItems(MS.materialItemsText(p.items)).items, p.items, "画面に出した一覧をそのまま保存しても変わらない");
  // 入力
  await store.mutate((x) => {
    for (const k of Object.keys(db)) x[k] = db[k];
  });
  const D = () => store.getDb();
  let r = await act(staff, () => A_MS.addMaterialOther(form({ month: "2031-10", storeId: "koshi", name: "ゴミ袋", qty: 1, unitPrice: 100, amount: "", date: "", note: "" })));
  ok(/店長/.test(r.err ?? ""), "店舗スタッフは入力できない");
  r = await act(mgr, () => A_MS.addMaterialOther(form({ month: "2031-10", storeId: "chuo", name: "ゴミ袋", qty: 1, unitPrice: 100, amount: "", date: "", note: "" })));
  ok(/店長/.test(r.err ?? ""), "店長はほかの店舗に入力できない");
  const many = (o) => form({ month: "2031-10", storeId: "koshi", date: ["2031-10-14", "", ""], name: ["販促費・線香", "ハガキ", ""], qty: ["５", "59", ""], unitPrice: ["750", "100.2", ""], amount: ["3,835", "", ""], note: ["", "アンケート", ""], ...o });
  r = await act(mgr, () => A_MS.addMaterialOther(many({ date: ["2031-11-14", "", ""] })));
  ok(/10月/.test(r.err ?? ""), "ほかの月の日付は断る");
  r = await act(mgr, () => A_MS.addMaterialOther(many({ qty: ["五", "59", ""] })));
  ok(/数字/.test(r.err ?? ""), "数字でない数量は断る");
  eq(MS.materialOtherRows(D().settings, "2031-10").length, 0, "断ったときは 1 行も保存しない");
  r = await act(mgr, () => A_MS.addMaterialOther(many({})));
  eq([r.err, MS.materialOtherRows(D().settings, "2031-10").map((x) => [x.date, x.name, x.qty, x.unitPrice, x.amount, x.note])], [null, [["2031-10-14", "販促費・線香", 5, 750, 3750, undefined], ["2031-10-01", "ハガキ", 59, 100.2, 5911.8, "アンケート"]]], "店長が自店舗に入力 (全角・空の行・日付なしは 1 日)");
  r = await act(admin, () => A_MS.addMaterialOther(form({ month: "2031-10", storeId: "hq", date: "2031-10-30", name: "自社商品", qty: "", unitPrice: "", amount: "7800", note: "" })));
  eq([r.err, MS.materialOtherRows(D().settings, "2031-10").at(-1).amount], [null, 7800], "金額だけの行も入力できる");
  r = await act(mgr, () => A_MS.saveMaterialTatami(form({ month: "2031-10", storeId: "koshi", tatami: "2,000,500" })));
  eq([r.err, MS.materialBlocks(D(), "2031-10", ALL).find((b) => b.store.id === "koshi").tatami], [null, { auto: 0, manual: 2000500, value: 2000500 }], "畳原価を手で入れる");
  r = await act(mgr, () => A_MS.saveMaterialItems(form({ month: "2031-10", items: "その他,線香,750" })));
  ok(/本部/.test(r.err ?? ""), "一覧を変えられるのは本部・管理者");
  r = await act(admin, () => A_MS.saveMaterialItems(form({ month: "2031-10", items: MS.materialItemsText(p.items) })));
  eq([r.err, MS.materialItems(D().settings).length], [null, 4], "一覧を保存");
  ok(D().auditLogs.filter((a) => a.entity === "accounting" && /材料移動/.test(a.summary)).length >= 4, "変更履歴に残る");
  // シート
  const sheet = MS.materialMoveSheet(D(), CTX("2031-10"));
  const v = vals(sheet);
  eq([sheet.name, v[0].slice(0, 3)], ["2031.10", [10, " 月", "※支店から合志店への材料移動はマイナスで計上"]], "シート名と 1 行目");
  const at0 = (title) => v.findIndex((x) => x[0] === title);
  eq(["中央店", "玉名店", "西店", "合志店", "本部店"].map((t) => at0(t) + 1), [2, 27, 52, 77, 104], "店舗の欄は 25 行ずつ (2・27・52・77 行目、本部は 2 行あけて)");
  eq([v[2][0], v[2][5], v[2][7], v[2][12], v[2][14], v[2][19]], ["襖材料", "税別", "その他", "税別", "内部受注【税別】※仕事をあげた側に記入", "※税別に直すこと"], "欄の見出し");
  eq(v[3], ["日付", "品目", "数量", "単価", "合計", "備考", "", "日付", "品目", "数量", "単価", "合計", "備考", "", "日付", "品目", "数量", "単価", "合計", "備考", "", "品目", "数量", "単価", "備考"], "列の見出し (右に品目と単価の一覧)");
  const wb = back([sheet], "ＭＳ Ｐゴシック");
  const ws = wb.Sheets["2031.10"];
  eq([ws.E5.f, ws.E30.v, ws.E30.f, ws.E50.f, ws.E50.v, ws.C51.v, ws.D51.v], ["PRODUCT(C5:D5)", 12000, "PRODUCT(C30:D30)", "SUM(E30:E49)", 12000, "畳原価", "合計"], "合計は数式 (数量 × 単価・合計 20 行分)");
  eq([ws.J55.v, ws.L55.v, ws.L55.f], [3, 100, undefined], "円未満を丸めた額は、その額を書く");
  eq([ws.A30.v, ws.A30.t], ["10/21", "s"], "日付は「10/21」");
  eq([ws.L80.v, ws.I80.v, ws.L81.v, ws.L100.v, ws.E101.v, ws.S100.v], [5911.8, "ハガキ", 3750, 9661.8, 2000500, 20000], "合志店: その他は日付の順・小数はそのまま、畳原価、内部受注の合計");
  eq([ws.U5.v, ws.V5.v, ws.X5.v, ws.X7.v], ["その他", "販促費・線香", 750, "30/枚"], "右側の一覧");
  if (process.env.FORMS_OUT) fs.writeFileSync(path.join(process.env.FORMS_OUT, "material.xlsx"), XW.writeXlsx([sheet], { font: "ＭＳ Ｐゴシック" }));
  // 20 行を超えると行が増え、合計の範囲も広がる
  await store.mutate((x) => {
    x.settings.find((s) => s.id === "material_sheet:2031-10").value.rows.push(...Array.from({ length: 25 }, (_, i) => ({ id: `m${i}`, storeId: "chuo", date: "2031-10-02", name: `品 ${i}`, qty: 1, unitPrice: 10, amount: 10, by: "u_admin", at })));
  });
  const long = back([MS.materialMoveSheet(D(), CTX("2031-10"))]).Sheets["2031.10"];
  eq([long.L31.f, long.L31.v, long.A33.v], ["SUM(L5:L30)", 1750, "玉名店"], "20 行を超える店舗は行が増える");
  eq(BUNDLE.monthDocSheets(D(), BUNDLE.sheetCtx(mgr, "2031-10"), "transfers").map((s) => vals(s).filter((x) => /店$/.test(x[0])).map((x) => x[0])), [["合志店"]], "店長の出力は自店舗だけ");
  const rid = MS.materialOtherRows(D().settings, "2031-10")[0].id;
  r = await act(other, () => A_MS.removeMaterialOther(form({ month: "2031-10", id: rid })));
  ok(/店長/.test(r.err ?? ""), "ほかの社員は消せない");
  r = await act(mgr, () => A_MS.removeMaterialOther(form({ month: "2031-10", id: rid })));
  eq([r.err, MS.materialOtherRows(D().settings, "2031-10").some((x) => x.id === rid)], [null, false], "行を消せる");
  r = await act(mgr, () => A_MS.saveMaterialTatami(form({ month: "2031-10", storeId: "koshi", tatami: "" })));
  eq([r.err, MS.materialTatamiManual(D().settings, "2031-10")], [null, {}], "空欄で自動に戻す");
}

section("4. 支払予定表 (お客様の「支払予定表」の様式)");
{
  const PS = await imp("lib/accountant/pay-plan-sheet.ts");
  const SCH = await imp("lib/payables/schedule.ts");
  const AP = await imp("lib/payables/ap-monthly.ts");
  const A_SUP = await imp("lib/actions/suppliers.ts");
  const BUNDLE = await imp("lib/accountant/bundle.ts");
  const sup = (id, name, o = {}, profile = undefined) => ({ id, name, category: "", paymentTerms: "", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", active: true, createdAt: at, updatedAt: at, ...(profile ? { payProfile: profile } : {}), ...o });
  const pur = (id, supplierId, invoiceDate, amount, o = {}) => ({ id, number: `PUR-${id}`, storeId: "koshi", supplierId, invoiceDate, dueDate: "2031-10-31", amount, taxAmount: Math.floor(amount / 11), account: "材料費", description: id, status: "approved", items: [], createdAt: at, updatedAt: at, ...o });
  const db = makeDb();
  db.suppliers = [
    sup("s1", "あおい畳店", { payMonthOffset: 2 }, { planGroup: "tatami", feeBearer: "theirs", fee: 165, planOrder: 2 }),
    sup("s2", "いろは製畳", {}, { planGroup: "tatami", feeBearer: "theirs", fee: 165, planOrder: 1 }),
    sup("s3", "うめ襖紙", { payMonthOffset: 2, category: "襖紙" }, { feeBearer: "ours", fee: 165 }),
    sup("s4", "えのき内装", { category: "内装工事" }, { feeBearer: "theirs", fee: 165 }),
    sup("s5", "おおぞら新聞", { category: "広告" }, { feeBearer: "ours", fee: 495, nonInvoice: true }),
    sup("s6", "かえで運送", {}, { bookAs: "accrued", feeBearer: "ours", fee: 165 }),
    sup("s7", "きく金物", {}),
    sup("s8", "くすのき商店", { payMethod: "cash" }),
    sup("s9", "けやき団地", { payMonthOffset: 0 }, { planGroup: "danchi", feeBearer: "ours", fee: 165 }),
    sup("s10", "こすもすリース", { payMethod: "debit" }),
    sup("s11", "さくら製畳", {}, { planGroup: "tatami", feeBearer: "ours", fee: 165, planOrder: 3 }),
    sup("s12", "しらかば (取引終了)", { active: false }, { planGroup: "tatami" }),
  ];
  db.purchases = [
    pur("a1", "s1", "2031-08-31", 520400), // 前月残
    pur("a2", "s1", "2031-09-30", 110600, { dueDate: "2031-11-30" }), // 9 月仕入 (11 月に払う)
    pur("b1", "s2", "2031-09-30", 2400500),
    pur("c1", "s3", "2031-08-31", 180700),
    pur("c2", "s3", "2031-09-30", 190500, { dueDate: "2031-11-30" }),
    pur("d1", "s4", "2031-09-30", 5400),
    pur("e1", "s5", "2031-09-30", 3000),
    pur("f1", "s6", "2031-09-30", 80500),
    pur("g1", "s7", "2031-09-30", 90800),
    pur("h1", "s8", "2031-09-30", 4000),
    pur("i1", "s9", "2031-10-05", 42000, { items: [{ id: "x1", name: "会費", qty: 1, unit: "式", unitPrice: 30000, amount: 30000 }, { id: "x2", name: "共用部の清掃", qty: 1, unit: "式", unitPrice: 12000, amount: 12000 }] }),
    pur("j1", "s10", "2031-09-30", 33000),
    pur("k1", "s2", "2031-09-10", 9999, { status: "paid", paidAt: "2031-09-20" }), // 9 月中に支払済み
    pur("l1", "s2", "2031-09-11", 7777, { status: "rejected" }),
  ];
  const form0 = PS.payPlanForm(db, CTX("2031-10"));
  const names = (k) => form0.sections[k].map((x) => x.name);
  eq([names("tatami"), names("fusuma"), names("reform"), names("ad"), names("accrued"), names("other"), names("cash")], [["いろは製畳", "あおい畳店", "さくら製畳"], ["うめ襖紙"], ["えのき内装"], ["おおぞら新聞"], ["かえで運送"], ["きく金物"], ["くすのき商店"]], "欄 = 支払予定表の欄・取扱品目・計上の区分・支払方法から。並びの番号順。取引のない月もいつもの仕入先は名前を出す・取引終了と口座振替は出さない");
  eq(form0.danchi, { label: "けやき団地(当月払)", items: [{ name: "会費", amount: 30000 }, { name: "共用部の清掃", amount: 12000 }], fee: 165, transfer: 42000, ours: true }, "団地は品目ごと");
  const of = (k, n) => form0.sections[k].find((x) => x.name === n);
  eq([of("tatami", "あおい畳店").prev, of("tatami", "あおい畳店").billed, of("tatami", "あおい畳店").fee, of("tatami", "あおい畳店").transfer], [520400, 110600, 165, 520235], "支払サイト 2 か月: 前月残を払う (先方負担の手数料を引く)");
  eq([of("tatami", "いろは製畳").prev, of("tatami", "いろは製畳").billed, of("tatami", "いろは製畳").transfer], [0, 2400500, 2400335], "支払サイト 1 か月: 9 月仕入を払う (9 月中の支払済み・却下は数えない)");
  eq([of("fusuma", "うめ襖紙").transfer, of("fusuma", "うめ襖紙").ours], [180700, true], "当方負担は請求額のまま振り込み、☆を付ける");
  // 前月残 + 今月請求 = 買掛一覧の 9 月末の残
  const ap = AP.apMonthly(db, "2031-09", { scope: "bulk", canView: () => true });
  const form9 = Object.fromEntries(Object.values(form0.sections).flat().map((x) => [x.name, x.prev + x.billed]));
  ok(ap.suppliers.length >= 6 && ap.suppliers.every((s) => s.closing === form9[s.name]), "前月残 + 9月仕入 = 買掛一覧の 9 月末の残");
  // シート
  const sheet = PS.payPlanSheet(db, CTX("2031-10"));
  const wb = back([sheet], "ＭＳ Ｐゴシック");
  const ws = wb.Sheets["2031.10"];
  eq([sheet.name, ws.C1.v, ws.G1.v, ws.M1.v, ws.B3.v, ws.C3.v, ws.D3.v, ws.T3.v], ["2031.10", "令和 13年10月　　支払予定表", "非インボイス", "団地の仕入れは入金があるまで払わない", "前月残", "9月仕入", "今月支払", "9月仕入"], "題名・凡例・見出し");
  eq([ws.A4.v, ws.C4.v, ws.D4.v, ws.D5.v, ws.D5.f, ws.A6.v, ws.B6.v, ws.D7.f, ws.D7.v], ["いろは製畳", 2400500, 165, 2400335, "C4-D4", "あおい畳店", 520400, "B6-D6", 520235], "1 社 2 行 (上 = 手数料・下 = 振込額の数式)");
  eq([ws.A30.v, ws.C30.v, ws.D30.v, ws.D31.v, ws.A50.v, ws.F28.v, ws.F50.v, ws.L20.v, ws.L50.v, ws.Q20.v, ws.R44.v], ["畳　計", 2511100, 330, 2920570, "リフォーム計", "襖　計", "広告宣伝　計", "未払計", "その他　計", "現金払　計", "計"], "計の行は様式と同じ位置");
  eq([ws.F4.v, ws.I5.f, ws.K4.v, ws.F30.v, ws.I31.v, ws.K30.v, ws.L4.v, ws.L22.v, ws.O22.v, ws.O23.v], ["うめ襖紙", "G4", "☆", "おおぞら新聞", 3000, "☆", "かえで運送", "きく金物", 0, 90800], "襖・広告宣伝・未払・その他の欄");
  eq([ws.Q4.v, ws.T4.v, ws.U4.v, ws.U4.f, ws.U20.v], ["くすのき商店", 4000, 4000, "T4", 4000], "現金払の欄 (手数料なし)");
  eq([ws.Q30.v, ws.R30.v, ws.T30.v, ws.R32.v, ws.T44.v, ws.U44.v, ws.U45.v, ws.U45.f, ws.V44.v], ["けやき団地(当月払)", "会費", 30000, "共用部の清掃", 42000, 165, 42000, "T44", "☆"], "団地の欄");
  const label = (r) => ws[`A${r}`]?.v;
  eq([label(53), label(54), label(55), label(56), label(58), label(60), label(62)], ["振込額", "手数料", "9月支払合計", "現金払い", "10月振込合計", "買掛一覧支払合計", "9月買掛合計"], "下の合計の並び");
  const plan = SCH.payPlan(db, "2031-10", { canView: () => true });
  const xfer = plan.groups.filter((g) => g.method === "bulk_transfer").reduce((a, g) => a + g.transfer, 0);
  const fees = plan.groups.reduce((a, g) => a + g.fee, 0);
  eq([ws.B53.v, ws.B54.v, ws.B55.v, ws.B56.v, ws.B58.v], [xfer, fees, xfer + fees, 4000, xfer + fees + 4000], "振込額・手数料・合計は支払の管理の支払予定と同じ");
  eq([ws.C57.v, ws.D57.v, ws.B60.v], [165 + 495 + 165 + 165, "弊社払振手△", 520400 + 2400500 + 180700 + 5400 + 3000 + 80500 + 90800 + 42000 + 4000], "買掛一覧支払合計 = 振込合計 − 弊社負担の手数料 = 消し込む請求の額");
  eq(ws.B62.v, 110600 + 2400500 + 190500 + 5400 + 3000 + 80500 + 90800 + 4000 + 42000, "9月買掛合計");
  // 数式を計算し直しても、書いた値と同じ
  const calc = (f, seen = 0) => {
    if (seen > 40) throw new Error("循環");
    const val = (r) => {
      const x = ws[r];
      return !x ? 0 : x.f ? calc(x.f, seen + 1) : typeof x.v === "number" ? x.v : 0;
    };
    const m = /^SUM\(([A-Z]+)(\d+):\1(\d+)\)$/.exec(f);
    if (m) return Array.from({ length: Number(m[3]) - Number(m[2]) + 1 }, (_, i) => val(`${m[1]}${Number(m[2]) + i}`)).reduce((a, x) => a + x, 0);
    return f.split(/(?=[+-])/).reduce((a, t) => a + (t.startsWith("-") ? -1 : 1) * val(t.replace(/^[+-]/, "")), 0);
  };
  const bad = Object.keys(ws).filter((k) => ws[k]?.f && calc(ws[k].f) !== ws[k].v);
  eq(bad, [], "すべての数式を計算し直しても、書いた値と同じ");
  eq([ws.X4.v, ws.W5.v, ws.X5.v, ws.Y5.v, ws.Z5.v, ws.AA5.v, ws.X6.v, ws.AA6.v], ["振込手数料一覧", "畳", "いろは製畳", 165, "先方", 1, "あおい畳店", 2], "右に振込手数料一覧");
  ok((ws["!merges"] ?? []).some((x) => XLSX.utils.encode_range(x) === "Q30:Q45"), "団地の見出しは縦に結合");
  eq(wb.Workbook.Names?.map((n) => [n.Name, n.Ref]), [["_xlnm.Print_Area", "'2031.10'!$A$1:$V$51"]], "印刷の範囲は様式と同じ (A1〜V51)");
  // 相殺・手数料の手直し
  db.settings = [{ id: "pay_adjust:2031-10", value: { adjusts: [{ id: "ad1", supplierId: "s7", method: "bulk_transfer", kind: "offset", amount: 800, memo: "材料代と相殺", by: "u_admin", at }], fees: { s2: 0 } }, updatedAt: at }];
  const ws2 = back([PS.payPlanSheet(db, CTX("2031-10"))]).Sheets["2031.10"];
  eq([ws2.O23.v, ws2.O23.f, ws2.D4.v, ws2.D5.v, ws2.F53.v, ws2.G53.v, ws2.I53.v, ws2.C59.v, ws2.B60.v], [90000, undefined, 0, 2400500, "相殺", "きく金物", 800, 800, ws.B60.v], "相殺のある行は振込額を書き、買掛一覧支払合計は消し込む額のまま");
  db.settings = [];
  // 欄に入りきらないとき
  db.suppliers.push(...Array.from({ length: 20 }, (_, i) => sup(`t${i}`, `畳仕入 ${i}`, {}, { planGroup: "tatami", fee: 100, feeBearer: "ours", planOrder: 100 + i })));
  db.purchases.push(...Array.from({ length: 20 }, (_, i) => pur(`t${i}`, `t${i}`, "2031-09-30", 1000 + i)));
  const big = back([PS.payPlanSheet(db, CTX("2031-10"))]);
  const wsb = big.Sheets["2031.10"];
  eq([wsb.A50.v, wsb.C50.v, wsb.A70.v, wsb.F70.v, wsb.L70.v, wsb.A73.v, big.Workbook.Names[0].Ref], ["畳　計", 2511100 + 20190, "リフォーム計", "広告宣伝　計", "その他　計", "振込額", "'2031.10'!$A$1:$V$71"], "仕入先が多い月は行が増え、計の行はそろう");
  // 資料の出力: 1 枚目 = 様式・2 枚目 = 支払方法別
  eq(BUNDLE.monthDocSheets(db, BUNDLE.sheetCtx(admin, "2031-10"), "pay_plan").map((s) => s.name), ["2031.10", "2031.10支払方法別"], "支払予定表は 2 枚 (様式・支払方法別)");
  eq(BUNDLE.monthDocBook("pay_plan").font, "ＭＳ Ｐゴシック", "様式と同じフォント");
  if (process.env.FORMS_OUT) fs.writeFileSync(path.join(process.env.FORMS_OUT, "plan.xlsx"), XW.writeXlsx(BUNDLE.monthDocSheets({ ...db, suppliers: db.suppliers.slice(0, 12), purchases: db.purchases.slice(0, 14) }, BUNDLE.sheetCtx(admin, "2031-10"), "pay_plan"), { font: "ＭＳ Ｐゴシック" }));
  // データのない月・店舗
  ok(back([PS.payPlanSheet(makeDb(), CTX("2031-10"))]).Sheets["2031.10"].A30.v === "畳　計", "仕入先のない月も様式のまま");
  // 今月は払わないが残のある仕入先
  {
    const d = makeDb();
    d.suppliers = [sup("w1", "わかば畳", { payMonthOffset: 2 }, { planGroup: "tatami", feeBearer: "theirs", fee: 165 }), sup("w2", "をりもの商店", { payMethod: "transfer", payMonthOffset: 2, category: "襖紙" })];
    d.purchases = [pur("w1a", "w1", "2031-09-30", 40000, { dueDate: "2031-11-30" }), pur("w2a", "w2", "2031-08-31", 2000, { dueDate: "2031-12-31" })];
    const w = PS.payPlanForm(d, CTX("2031-10"));
    eq([w.sections.tatami.map((x) => [x.name, x.prev, x.billed, x.fee, x.transfer]), w.sections.fusuma.map((x) => [x.name, x.prev, x.billed, x.transfer])], [[["わかば畳", 0, 40000, 0, 0]], [["をりもの商店", 2000, 0, 0]]], "今月は払わない仕入先も、残と仕入を出す (支払は 0・手数料なし)");
    const z = back([PS.payPlanSheet(d, CTX("2031-10"))]).Sheets["2031.10"];
    eq([z.C4.v, z.D4?.v ?? "", z.C30.v, z.B53.v, z.B62.v], [40000, "", 40000, 0, 40000], "支払のない行は空欄・9月買掛合計には入れる");
  }
  // 現金で払った分は現金払・振り込む分を現金払にしない
  eq([PS.planSectionOf(sup("z", "z", {}, { planGroup: "tatami" }), { method: "cash", books: [], purchases: [] }), PS.planSectionOf(sup("z", "z", {}, { planGroup: "cash" }), { method: "bulk_transfer", books: [], purchases: [] })], ["cash", "other"], "現金の支払は現金払の欄・振込は現金払の欄に入れない");
  // 仕入先の画面での登録
  await store.mutate((x) => {
    x.suppliers = [sup("s7", "きく金物", {})];
    x.purchases = [];
  });
  const f = { name: "きく金物", kind: "supplier", closingDay: 31, payMonthOffset: 1, payDay: 31, payMethod: "bulk_transfer", planGroup: "fusuma", planOrder: 5, paymentTerms: "月末締め 翌月末払い" };
  let r = await act(admin, () => A_SUP.updateSupplier("s7", form(f)));
  eq([r.err, store.getDb().suppliers[0].payProfile], [null, { planGroup: "fusuma", planOrder: 5 }], "仕入先の画面で支払予定表の欄と並びを登録");
  ok(store.getDb().auditLogs.some((a) => a.changes?.some((x) => x.field === "payProfile.planGroup" && x.after === "fusuma")), "変更履歴に残る");
  r = await act(admin, () => A_SUP.updateSupplier("s7", form({ ...f, planGroup: "nothing", planOrder: "" })));
  eq([r.err, store.getDb().suppliers[0].payProfile], [null, undefined], "知らない欄は登録しない・空欄で自動に戻す");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n✗ ${fails.length} 件失敗 (成功 ${pass})\n  - ${fails.join("\n  - ")}` : `\n✓ すべて成功 (${pass})`);
process.exit(fails.length ? 1 : 0);
