/**
 * 経理の第 2 段階: PayPay・カード (タイムズペイ) の明細の取込・照合・まとめての記録・入金 (振込) の消込・PayPay のメール・カードの加盟店控え のテスト
 *   node scripts/tests/finance/cashless.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (店舗名・取引番号・金額はすべて作った値)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-cashless-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "cashless-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-cashless",
  CRON_SECRET: "test-cron-cashless",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|INBOUND_MAIL_)/.test(k)) delete process.env[k];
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
const csv = (rows) => rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, "\"\"")}"`).join(",")).join("\r\n") + "\r\n";

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const READ = await imp("lib/statements/read.ts");
const PARSE = await imp("lib/cashless/parse.ts");
const MODEL = await imp("lib/cashless/model.ts");
const MATCH = await imp("lib/cashless/match.ts");
const IMPORT = await imp("lib/cashless/import.ts");
const MP = await imp("lib/cashless/mail-parse.ts");
const MAIL = await imp("lib/cashless/mail.ts");
const CS = await imp("lib/ai/card-slip.ts");
const EV = await imp("lib/evidence/evidence.ts");
const SETL = await imp("lib/settlements.ts");
const PERM = await imp("lib/auth/permissions.ts");
const A = await imp("lib/actions/cashless.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "chuo");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const SHOP = { koshi: "みどり畳 合志店", tamana: "みどり畳 玉名店", chuo: "みどり畳 中央店" };

function seed(x) {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, mgr, staff];
  db.customers = ["青木 花子", "森 次郎", "川口 三郎", "海野 四郎", "山辺 五郎", "谷口 六郎", "野原 七子"].map((name, i) => ({ id: `cu${i + 1}`, code: `C-${i + 1}`, name, kana: "", type: "individual", storeId: "koshi", phone: "", email: "", postalCode: "", address: "", tags: [], notes: "", contacts: [], createdAt: at, updatedAt: at }));
  const order = (n, customerId, storeId, total, o = {}) => ({ id: `o${n}`, number: `O-2031-000${n}`, customerId, storeId, title: `畳表替え ${n}`, status: "invoiced", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), items: [], history: [], progressNotes: [], source: "manual", workerIds: [], createdAt: at, updatedAt: at, ...o });
  db.orders = [order(1, "cu1", "koshi", 3300), order(2, "cu2", "koshi", 8800, { plannedPayment: "epay" }), order(3, "cu3", "koshi", 3300), order(4, "cu4", "tamana", 3300), order(5, "cu5", "chuo", 16500), order(6, "cu6", "chuo", 16500), order(7, "cu7", "koshi", 1234)];
  const inv = (n, customerId, storeId, total, issueDate, o = {}) => ({ id: `i${n}`, number: `INV-2031-000${n}`, storeId, customerId, orderId: `o${n}`, status: "issued", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: 0, issueDate, dueDate: "2031-11-30", items: [], createdAt: at, updatedAt: at, ...o });
  db.invoices = [
    inv(1, "cu1", "koshi", 3300, "2031-10-01", { status: "paid", paidAmount: 3300 }),
    inv(2, "cu2", "koshi", 8800, "2031-10-04"),
    inv(3, "cu3", "koshi", 3300, "2031-10-02"),
    inv(4, "cu4", "tamana", 3300, "2031-10-05"),
    inv(5, "cu5", "chuo", 16500, "2031-10-09"),
    inv(6, "cu6", "chuo", 16500, "2031-10-09", { status: "paid", paidAmount: 16500 }),
    inv(7, "cu7", "koshi", 1234, "2031-10-08", { status: "paid", paidAmount: 1234 }),
  ];
  const pay = (id, invoiceId, o) => ({ id, invoiceId, recordedBy: "u_admin", createdAt: at, ...o });
  db.payments = [pay("p1", "i1", { method: "paypay", amount: 3300, date: "2031-10-03" }), pay("p6", "i6", { method: "card", amount: 16500, date: "2031-10-10" }), pay("p7", "i7", { method: "paypay", amount: 1234, date: "2031-10-09" })];
  db.schedule = [{ id: "ev2", kind: "delivery", date: "2031-10-04", orderId: "o2", customerId: "cu2", storeId: "koshi", title: "納品", assigneeIds: [], createdAt: at, updatedAt: at }];
  for (const k of Object.keys(x)) delete x[k];
  Object.assign(x, db);
}
await store.mutate((x) => seed(x));
const db = () => store.getDb();
const txns = () => MODEL.cashlessTxns(db());
const txnBy = (f) => txns().find(f);
const keyOf = (provider, name) => MODEL.storeKeyOf(provider, name);

/* ---------------- 明細のファイル (架空) ---------------- */
const PAYPAY_HEAD = ["取引日時", "取引金額", "取引ステータス", "取引番号", "店舗ID", "店舗名", "端末ID", "レシート番号", "支払い方法"];
const PAYPAY_ROWS = [
  ["2031/10/03 10:15:00", "3,300", "取引完了", "5.11899E+18", "S001", SHOP.koshi, "T1", "R1", "PayPay残高"],
  ["2031/10/03 10:15:00", "3,300", "取引完了", "5.11899E+18", "S001", SHOP.koshi, "T1", "R1", "PayPay残高"],
  ["2031/10/04 14:00:00", "8,800", "取引完了", "PX00000001", "S001", SHOP.koshi, "T1", "R2", "PayPay残高"],
  ["2031/10/05 09:00:00", "2,200", "返金済み", "PX00000002", "S001", SHOP.koshi, "T1", "R3", "PayPay残高"],
  ["2031/10/06 09:00:00", "4,400", "取引完了", "PX00000003", "S002", SHOP.tamana, "T2", "R4", "PayPayカード"],
  ["2031/10/07 11:30:00", "-1,100", "返金完了", "PX00000003", "S002", SHOP.tamana, "T2", "R5", "PayPayカード"],
  ["2031/10/08 09:00:00", "5,500", "決済失敗", "PX00000004", "S001", SHOP.koshi, "T1", "R6", "PayPay残高"],
];
const paypayFile = iconv.encode(csv([["取引明細", "", ""], ["出力日", "2031/10/20"], PAYPAY_HEAD, ...PAYPAY_ROWS]), "Shift_JIS");

const CARD_HEAD = ["取引日時", "処理内容", "売上/返金金額", "店舗ID", "店舗名", "注文番号/取引ID", "決済方法", "ブランド", "カード番号", "支払方法", "承認番号", "端末番号"];
const CARD_ROWS = [
  ["2031/10/10 11:00", "売上", "16500", "M01", SHOP.chuo, "C0001", "クレジットカード", "VISA", "************1234", "一括", "123456", "TM1"],
  ["2031/10/11 12:00", "売上", "7700", "M01", SHOP.chuo, "C0002", "QRコード決済", "PayPay", "", "一括", "", "TM1"],
  ["2031/10/12 12:00", "売上", "9900", "M01", SHOP.chuo, "C0003", "クレジットカード", "JCB", "************5678", "一括", "654321", "TM1"],
  ["2031/10/12 15:00", "取消", "9900", "M01", SHOP.chuo, "C0003", "クレジットカード", "JCB", "************5678", "一括", "654321", "TM1"],
];
const cardFile = Buffer.from(csv([CARD_HEAD, ...CARD_ROWS]), "utf8");

section("1. 明細の読み取り (見出しの言葉で列を見分ける)");
{
  const tables = READ.readStatementFile("PayPay_取引明細.csv", paypayFile);
  eq(tables[0].encoding, "Shift_JIS", "Shift_JIS の CSV を読む");
  const p = PARSE.parseStatementTables(tables, { name: "PayPay_取引明細.csv", refDate: "2031-10-20" });
  eq([p.kind, p.provider, p.rows, p.txns.length, p.period], ["paypay_txn", "paypay", 7, 7, { from: "2031-10-03", to: "2031-10-07" }], "PayPay の取引明細 (見出しの前の行・決済失敗の行は取引にしない)");
  eq(p.txns.map((t) => [t.kind, t.amount]), [["sale", 3300], ["sale", 3300], ["sale", 8800], ["sale", 2200], ["cancel", -2200], ["sale", 4400], ["refund", -1100]], "返金済みの行は 売上 + 取消 の 2 件、返金は負の金額");
  ok(!p.txns[0].txnNo && p.txns[0].key !== p.txns[1].key && p.txns[1].key.endsWith(":2"), "Excel で崩れた取引番号は使わず、同じ内容の 2 行目に番号を付ける");
  const again = PARSE.parseStatementTables(READ.readStatementFile("PayPay_取引明細.csv", paypayFile), { name: "PayPay_取引明細.csv", refDate: "2031-10-20" });
  eq(again.txns.map((t) => t.key), p.txns.map((t) => t.key), "同じファイルは同じ印 (取り込み直しても増えない)");
  eq(p.txns[2].storeKey, keyOf("paypay", SHOP.koshi), "店舗の対応のキー = 決済会社 + 店舗名");

  const c = PARSE.parseStatementTables(READ.readStatementFile("timespay.csv", cardFile), { name: "timespay.csv" });
  eq([c.kind, c.provider, c.txns.length], ["card_txn", "card", 4], "カード (タイムズペイ) の利用明細");
  eq(c.txns.map((t) => [t.method, t.kind, t.amount, t.cardLast4 ?? "", t.approvalNo ?? ""]), [["card", "sale", 16500, "1234", "123456"], ["paypay", "sale", 7700, "", ""], ["card", "sale", 9900, "5678", "654321"], ["card", "cancel", -9900, "5678", "654321"]], "QR コード決済は電子決済・取消は負の金額・カードの下 4 桁と承認番号");

  const po = PARSE.parseStatementTables(READ.readStatementFile("paypay_入金.csv", Buffer.from(csv([["入金日", "振込金額", "売上金額", "手数料", "対象期間"], ["2031/10/15", "18,330", "18,700", "370", "2031/10/01～2031/10/14"], ["合計", "18,330", "18,700", "370", ""]]))), { name: "paypay_入金.csv" });
  eq([po.kind, po.provider, po.payouts.map((x) => [x.date, x.deposit, x.gross, x.fee, x.periodFrom, x.periodTo])], ["payout", "paypay", [["2031-10-15", 18330, 18700, 370, "2031-10-01", "2031-10-14"]]], "入金 (振込) の明細 (合計の行は読まない)");
  const noProv = PARSE.parseStatementTables(READ.readStatementFile("入金.csv", Buffer.from(csv([["振込日", "振込金額"], ["2031/10/15", "1000"]]))), { name: "入金.csv" });
  ok(noProv.payouts.length === 0 && noProv.problems.some((x) => /決済会社/.test(x)), "決済会社の分からない入金の明細は登録せず、選ぶように知らせる");
  const bad = PARSE.parseStatementTables(READ.readStatementFile("x.csv", Buffer.from(csv([["日付", "内容"], ["2031/10/01", "あいう"]]))), { name: "x.csv" });
  ok(!bad.kind && bad.problems.length === 1, "見出しの合わないファイルは読めないと知らせる");
  eq([PARSE.txnKindOf("取引完了", 100).kind, PARSE.txnKindOf("返金", 100).kind, PARSE.txnKindOf("売上取消", 100).kind, Boolean(PARSE.txnKindOf("オーソリ", 100).skip), Boolean(PARSE.txnKindOf("謎の状態", 100).unknown)], ["sale", "refund", "cancel", true, true], "取引の状態の読み方");
  eq([PARSE.mangledNumber("5.11899E+18"), PARSE.mangledNumber("51189900001")], [true, false], "崩れた番号の見分け");
  const stores = db().stores;
  eq([MODEL.suggestStore(stores, SHOP.koshi, ["みどり畳"]), MODEL.suggestStore(stores, "みどり畳", ["みどり畳"]), MODEL.suggestStore(stores, "本店2")], ["koshi", undefined, undefined], "店舗の候補は名前に店舗の名前が 1 つだけあるとき");
}

section("2. 取込 (証憑に保存・取り込み直しても増えない)");
{
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細.csv", bytes: paypayFile }], { today: "2031-10-20" });
  const f = r.import.files[0];
  eq([f.kind, f.added, f.same, f.problems.length], ["paypay_txn", 7, 0, 0], `取引を登録 (${r.summary})`);
  const ev = EV.evidenceDocs(db()).filter((d) => d.kind === "settlement_statement");
  eq([ev.length, ev[0].files.length, ev[0].id === f.evidenceId], [1, 1, true], "明細のファイルを証憑 (決済会社の明細) に保存");
  ok(fs.existsSync(path.join(work, "uploads")), "ファイルの本体はディスク");
  eq(txns().length, 7, "取引 7 件");
  const r2 = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細.csv", bytes: paypayFile }], { today: "2031-10-20" });
  eq([r2.import.files[0].added, r2.import.files[0].same, txns().length, EV.evidenceDocs(db()).filter((d) => d.kind === "settlement_statement").length, r2.import.files[0].evidenceId], [0, 7, 7, 1, f.evidenceId], "同じファイルをもう一度取り込んでも取引・証憑は増えない");
  const cancelled = txnBy((t) => t.txnNo === "PX00000002" && t.kind === "cancel");
  const sale2 = txnBy((t) => t.txnNo === "PX00000002" && t.kind === "sale");
  eq([cancelled.refOf === sale2.id, MODEL.effectiveAmounts(txns()).get(sale2.id)], [true, 0], "取消は元の売上から差し引く (0 円)");
  const d = txnBy((t) => t.txnNo === "PX00000003" && t.kind === "sale");
  eq(MODEL.effectiveAmounts(txns()).get(d.id), 3300, "一部の返金は差し引いた額");
}

section("3. 照合 (店舗の対応・自動のひも付け・候補・まとめて記録)");
{
  let m = MATCH.cashlessMatch(db());
  const twin = m.views.filter((v) => v.txn.amount === 3300 && v.txn.kind === "sale" && v.txn.date === "2031-10-03");
  eq([twin.length, twin.every((v) => v.state === "candidate" && v.paymentCands.length === 1 && !v.payment)], [2, true], "同じ金額の決済が 2 件・入金の記録が 1 件: 自動ではひも付けない");
  ok(twin.every((v) => v.issues.some((x) => /店舗の対応/.test(x))), "店舗の対応が決まっていないと知らせる");
  ok(m.views.find((v) => v.txn.txnNo === "PX00000002" && v.txn.kind === "sale").state === "cancelled", "全額を取り消した決済は照合しない");
  eq(m.unmatchedPayments.map((x) => x.payment.id), ["p1"], "明細の期間の中の入金の記録だけを確かめる (期間の外の p7 は出さない)");
  ok(/候補の取引が 2 件/.test(m.unmatchedPayments[0].reason), "候補が 2 件の入金は選ぶように知らせる");

  let r = await act(mgr, () => A.saveCashlessSetup(form({ [`store:${keyOf("paypay", SHOP.koshi)}`]: "koshi" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店舗の対応は本部スタッフ・管理者");
  r = await act(admin, () => A.saveCashlessSetup(form({ [`store:${keyOf("paypay", SHOP.koshi)}`]: "koshi", [`store:${keyOf("paypay", SHOP.tamana)}`]: "", paypayRate: "1.98", cardRate: "abc" })));
  ok(/手数料率/.test(r.err ?? ""), "手数料率の誤りは断る");
  r = await act(admin, () => A.saveCashlessSetup(form({ [`store:${keyOf("paypay", SHOP.koshi)}`]: "koshi", [`store:${keyOf("paypay", SHOP.tamana)}`]: "", paypayRate: "1.98" })));
  eq([r.msg, MODEL.cashlessSettings(db()).stores], ["保存しました。", { [keyOf("paypay", SHOP.koshi)]: "koshi" }], "店舗の対応を保存");

  m = MATCH.cashlessMatch(db());
  const b = m.views.find((v) => v.txn.txnNo === "PX00000001");
  eq([b.state, b.best?.invoiceId, b.best?.score, b.invoiceCands.length], ["candidate", "i2", 65, 1], "支払予定方法・その日の納品の予定・発行日から候補の請求書");
  ok(b.best.reasons.some((x) => /納品/.test(x)) && b.best.reasons.some((x) => /支払予定方法/.test(x)), "候補の理由");
  const dd = m.views.find((v) => v.txn.txnNo === "PX00000003" && v.txn.kind === "sale");
  ok(!dd.best && dd.issues.some((x) => /店舗の対応/.test(x)), "店舗の決まっていない決済は、まとめての記録の候補にしない");

  r = await act(admin, () => A.recordCashlessBulk(form({ pick: [b.txn.id], [`inv_${b.txn.id}`]: "i3" })));
  ok(/候補が変わりました/.test(r.msg ?? "") && !db().payments.some((p) => p.invoiceId === "i3"), "画面の候補と違う請求書は記録しない");
  r = await act(admin, () => A.recordCashlessBulk(form({ pick: [b.txn.id], [`inv_${b.txn.id}`]: "i2" })));
  ok(/1 件 ¥8,800/.test(r.msg ?? ""), `候補どおりにまとめて記録 (${r.msg ?? r.err})`);
  const p2 = db().payments.find((p) => p.invoiceId === "i2");
  eq([p2.method, p2.amount, p2.date, db().invoices.find((i) => i.id === "i2").status, txnBy((t) => t.id === b.txn.id).paymentId === p2.id, txnBy((t) => t.id === b.txn.id).linkedBy], ["paypay", 8800, "2031-10-04", "paid", true, "record"], "決済の日・電子決済で入金を記録し、取引とひも付ける");
  ok(/取引番号 PX00000001/.test(p2.memo ?? ""), "入金のメモに取引番号");
  const evd = EV.evidenceDocs(db()).find((d) => d.kind === "settlement_statement");
  ok(evd.refs.some((x) => x.type === "payment" && x.id === p2.id) && evd.refs.some((x) => x.type === "invoice" && x.id === "i2"), "明細の証憑から入金・請求書をたどれる");
  r = await act(admin, () => A.recordCashlessTxn(form({ txn: b.txn.id, invoice: "i3" })));
  ok(/すでに入金の記録/.test(r.err ?? ""), "ひも付けた取引から二重に記録しない");

  // 同じ金額の 2 件: 1 件目を手でひも付け → 2 件目は請求書の候補
  r = await act(mgr, () => A.linkCashlessTxn(form({ txn: twin[0].txn.id, payment: "p6" })));
  ok(/権限/.test(r.err ?? ""), "店長はほかの店舗の入金とひも付けられない");
  r = await act(mgr, () => A.linkCashlessTxn(form({ txn: twin[0].txn.id, payment: "p1" })));
  eq([r.msg, txnBy((t) => t.id === twin[0].txn.id).linkedBy], ["決済の取引と入金の記録をひも付けました。", "manual"], "店長は自店舗の入金とひも付ける");
  r = await act(admin, () => A.linkCashlessTxn(form({ txn: twin[1].txn.id, payment: "p1" })));
  ok(/ほかの取引/.test(r.err ?? ""), "1 件の入金に 2 件の取引はひも付けない");
  m = MATCH.cashlessMatch(db());
  const t2 = m.views.find((v) => v.txn.id === twin[1].txn.id);
  eq([t2.paymentCands.length, t2.best?.invoiceId], [0, "i3"], "残りの 1 件は未入金の請求書の候補");
  r = await act(mgr, () => A.recordCashlessTxn(form({ txn: t2.txn.id, invoice: "i3" })));
  ok(/入金として記録/.test(r.msg ?? ""), `1 件ずつ記録 (${r.msg ?? r.err})`);

  // 玉名店: 店舗を決めると候補
  r = await act(admin, () => A.saveCashlessSetup(form({ [`store:${keyOf("paypay", SHOP.koshi)}`]: "koshi", [`store:${keyOf("paypay", SHOP.tamana)}`]: "tamana", paypayRate: "1.98" })));
  m = MATCH.cashlessMatch(db());
  const d2 = m.views.find((v) => v.txn.id === dd.txn.id);
  eq([d2.effective, d2.best?.invoiceId], [3300, "i4"], "返金を差し引いた額で、その店舗の請求書を候補にする");
  r = await act(mgr, () => A.recordCashlessTxn(form({ txn: d2.txn.id, invoice: "i4" })));
  ok(/権限/.test(r.err ?? ""), "店長はほかの店舗の請求書に記録できない");
  r = await act(admin, () => A.recordCashlessTxn(form({ txn: d2.txn.id, invoice: "i3" })));
  ok(/店舗が違います/.test(r.err ?? ""), "決済の店舗と違う店舗の請求書には記録しない");
  r = await act(admin, () => A.recordCashlessTxn(form({ txn: d2.txn.id, invoice: "i4" })));
  eq(db().payments.find((p) => p.invoiceId === "i4")?.amount, 3300, "返金を差し引いた額で入金を記録");

  // 対応不要
  const cancelledSale = txnBy((t) => t.txnNo === "PX00000002" && t.kind === "sale");
  r = await act(admin, () => A.ignoreCashlessTxn(form({ txn: cancelledSale.id, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "対応不要は理由が必要");
  r = await act(admin, () => A.ignoreCashlessTxn(form({ txn: cancelledSale.id, reason: "取り消した決済" })));
  ok(MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === cancelledSale.id).state === "ignored", "対応不要にした取引");
  r = await act(admin, () => A.restoreCashlessTxn(form({ txn: cancelledSale.id })));
  ok(!txnBy((t) => t.id === cancelledSale.id).ignored, "照合の対象に戻す");
  // 明細の期間の中で、決済の見つからない入金の記録
  const p7 = { id: "p8", invoiceId: "i7", recordedBy: "u_admin", createdAt: at, method: "paypay", amount: 999, date: "2031-10-05" };
  await store.mutate((x) => void x.payments.push(p7));
  const um = MATCH.cashlessMatch(db()).unmatchedPayments;
  ok(um.some((x) => x.payment.id === "p8" && /見つかりません/.test(x.reason)), "取り込んだ明細の期間の中で決済のない入金の記録を知らせる");
  await store.mutate((x) => void (x.payments = x.payments.filter((p) => p.id !== "p8")));
}

section("4. 入金 (振込) と手数料の消込");
{
  const poFile = Buffer.from(csv([["入金日", "振込金額", "売上金額", "手数料", "対象期間"], ["2031/10/15", "18,330", "18,700", "370", "2031/10/01～2031/10/14"]]));
  const r0 = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_入金明細.csv", bytes: poFile }], { today: "2031-10-20" });
  eq([r0.import.files[0].kind, r0.import.files[0].payouts], ["payout", 1], "入金の明細を取り込む");
  const payout = MODEL.cashlessPayouts(db())[0];
  const lines = MATCH.payoutLines(db(), payout);
  eq([lines.length, lines.filter((l) => l.picked).length, lines.reduce((a, l) => a + l.amount, 0)], [4, 4, 18700], "期間の中の、入金の記録とひも付いた入金待ちの取引");
  const sum = MATCH.payoutSummary(MODEL.cashlessSettings(db()), payout, 18700);
  eq([sum.actualFee, sum.expectedFee, sum.diff, sum.grossDiff], [370, 370, 0, 0], "実際の差額と手数料率から計算した手数料が同じ");
  let r = await act(mgr, () => A.settleCashlessPayout(form({ payout: payout.id, txn: lines.map((l) => l.txn.id) })));
  ok(/ほかの店舗/.test(r.err ?? ""), "店長はほかの店舗の入金を含む振込を消し込めない");
  r = await act(admin, () => A.settleCashlessPayout(form({ payout: payout.id, txn: lines.map((l) => l.txn.id) })));
  ok(/4 件 ¥18,700 を消し込みました \(手数料など ¥370\)/.test(r.msg ?? ""), `まとめて消込 (${r.msg ?? r.err})`);
  const batch = SETL.settlementsOf(db().settings)[0];
  eq([batch.gross, batch.deposit, batch.fee, batch.paymentIds.length, batch.date], [18700, 18330, 370, 4, "2031-10-15"], "1 回の振込の記録 (対象額・通帳の入金額・手数料)");
  const linked = txns().filter((t) => t.payoutId === payout.id);
  eq([linked.length, db().payments.filter((p) => p.settledOn === "2031-10-15").length, MODEL.cashlessPayouts(db())[0].settleId === batch.id], [4, 4, true], "入金の記録は消込済み・取引に振込の印");
  ok(EV.evidenceDocs(db()).some((d) => d.refs.some((x) => x.type === "settlement" && x.id === batch.id)), "入金の明細の証憑から消込をたどれる");
  r = await act(admin, () => A.settleCashlessPayout(form({ payout: payout.id, txn: lines.map((l) => l.txn.id) })));
  ok(/もう消し込んで/.test(r.err ?? ""), "二重に消し込まない");
  r = await act(admin, () => A.deleteCashlessPayout(form({ payout: payout.id })));
  ok(/消込を取り消して/.test(r.err ?? ""), "消し込んだ入金は削除できない");

  // 予定表・請求書の「決済を確認しました」
  const ix = MATCH.caseCashlessIndex(db());
  eq([ix("o2")?.state, ix("o2")?.label, ix("o5")], ["confirmed", "決済を確認しました", undefined], "案件の決済を確認した印");
  ok(MATCH.confirmedPayments(db()).has(db().payments.find((p) => p.invoiceId === "i2").id), "ひも付けた入金は確認済み");

  r = await act(mgr, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "誤り" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "消込の取消しは本部スタッフ・管理者");
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取消しは理由が必要");
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "選んだ取引の誤り" })));
  eq([/4 件を入金待ち/.test(r.msg ?? ""), SETL.settlementsOf(db().settings).length, db().payments.filter((p) => p.settledOn).length, txns().filter((t) => t.payoutId).length], [true, 0, 0, 0], "消込を取り消すと入金待ちに戻る");
  eq(MATCH.caseCashlessIndex(db())("o2")?.state, "confirmed", "明細でひも付けた決済は、消込を取り消しても確認済み");
  // 手で登録する入金
  r = await act(mgr, () => A.addCashlessPayout(form({ provider: "paypay", date: "2031-10-31", deposit: "1000" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "入金の手入力は本部スタッフ・管理者");
  r = await act(admin, () => A.addCashlessPayout(form({ provider: "paypay", date: "2031-10-31", deposit: "1000" })));
  const manual = MODEL.cashlessPayouts(db()).find((p) => p.source === "manual");
  ok(manual && r.path === "/finance/cashless", "入金を手で登録");
  r = await act(admin, () => A.deleteCashlessPayout(form({ payout: manual.id })));
  ok(!MODEL.cashlessPayouts(db()).some((p) => p.id === manual.id) && db().auditLogs.some((a) => a.entity === "cashless" && a.action === "delete"), "消し込む前の入金は削除できる (変更履歴に残る)");
}

section("5. PayPay のお知らせのメール");
{
  const like = (o) => ({ fileNames: [], bulk: true, ...o });
  ok(MAIL.isPayPayMail(like({ fromAddress: "no-reply@mail.paypay.ne.jp", subject: "【PayPay】決済完了のお知らせ" })), "PayPay のドメインの決済のお知らせ");
  ok(!MAIL.isPayPayMail(like({ fromAddress: "news@paypay.ne.jp", subject: "【PayPay】春の還元キャンペーンのご案内" })), "キャンペーンは取り込まない");
  ok(!MAIL.isPayPayMail(like({ fromAddress: "info@example.test", subject: "お見積りの件" })), "ほかのメールは取り込まない");
  ok(MAIL.isPayPayMail(like({ fromAddress: "info@paypay.example.test", subject: "PayPay 決済完了" })), "差出人が PayPay でなくても件名に PayPay と決済の言葉があれば取り込む (転送されたメール)");
  ok(!MAIL.isPayPayMail(like({ fromAddress: "x@paypay-corp.co.jp.example.test", subject: "ご案内" })), "似たドメインは PayPay にしない");

  const saleText = ["いつもご利用ありがとうございます。", "■決済日時：2031年10月16日 12:30", "■決済金額：¥5,500", "■取引番号：PX00000009", `■店舗名：${SHOP.koshi}`, "■支払い方法：PayPay残高"].join("\n");
  const rd = MP.readPayPayMail({ subject: "【PayPay】決済完了のお知らせ", text: saleText, receivedAt: "2031-10-16" });
  eq([rd.kind, rd.date, rd.time, rd.amount, rd.txnNo, rd.storeName, rd.missing], ["sale", "2031-10-16", "12:30", 5500, "PX00000009", SHOP.koshi, []], "決済のメールを読む");
  const rf = MP.readPayPayMail({ subject: "【PayPay】返金のお知らせ", text: "返金日時: 10/17 09:05\n返金金額: 1,100円\n取引番号: PX00000010", receivedAt: "2031-10-17" });
  eq([rf.kind, rf.date, rf.amount, rf.missing], ["refund", "2031-10-17", 1100, ["店舗"]], "返金のメール (年のない日付は受信日から)");
  const pm = MP.readPayPayMail({ subject: "【PayPay】入金のお知らせ", text: "入金日：2031/10/31\n入金金額：10,000円\n決済金額：10,200円\n決済システム利用料：200円\n対象期間：2031/10/15 〜 2031/10/28", receivedAt: "2031-10-31" });
  eq([pm.kind, pm.payoutDate, pm.deposit, pm.gross, pm.fee, pm.periodFrom, pm.periodTo], ["payout", "2031-10-31", 10000, 10200, 200, "2031-10-15", "2031-10-28"], "入金のメールを読む (期間の「〜」で日付を壊さない)");

  const job = (sourceKey, subject, text, receivedAt) => ({ kind: "paypay", sourceKey, receivedAt, fromAddress: "no-reply@mail.paypay.ne.jp", fromName: "PayPay", subject, text, links: [], files: [] });
  const before = txns().length;
  await MAIL.intakePayPayMail(job("mail_1_101", "【PayPay】決済完了のお知らせ", saleText, "2031-10-16T03:31:00.000Z"));
  const mt = txnBy((t) => t.txnNo === "PX00000009");
  eq([txns().length - before, mt.sources, mt.mailKeys, mt.storeKey, mt.needsCheck], [1, ["mail"], ["mail_1_101"], keyOf("paypay", SHOP.koshi), undefined], "メールから取引を登録");
  const mev = EV.evidenceDocs(db()).filter((d) => d.kind === "paypay_mail");
  eq([mev.length, mev[0].sourceRef, mev[0].amount, mev[0].files.length], [1, "mail:mail_1_101", 5500, 1], "メールを証憑 (PayPay のメール) に保存");
  await MAIL.intakePayPayMail(job("mail_1_101", "【PayPay】決済完了のお知らせ", saleText, "2031-10-16T03:31:00.000Z"));
  eq([txns().length - before, EV.evidenceDocs(db()).filter((d) => d.kind === "paypay_mail").length], [1, 1], "同じメールは 2 回取り込まない");
  // 取引番号のないメール → あとの明細 (番号が崩れている) と 1 件にまとまる
  await MAIL.intakePayPayMail(job("mail_1_102", "【PayPay】決済完了のお知らせ", ["決済日時：2031/10/17 13:00", "決済金額：6,600円", `店舗名：${SHOP.koshi}`].join("\n"), "2031-10-17T04:01:00.000Z"));
  // 店舗の読めないメール → 要確認
  await MAIL.intakePayPayMail(job("mail_1_103", "【PayPay】決済完了のお知らせ", "決済金額：7,700円", "2031-10-18T01:00:00.000Z"));
  const nostore = txnBy((t) => (t.mailKeys ?? []).includes("mail_1_103"));
  eq([nostore.date, /日時が読めなかった/.test(nostore.needsCheck ?? ""), /店舗が読めません/.test(nostore.needsCheck ?? "")], ["2031-10-18", true, true], "日時・店舗の読めないメールは受信日 (日本時間) にして要確認");
  const n1 = txns().length;
  const stmt = iconv.encode(csv([PAYPAY_HEAD, ["2031/10/16 12:30:00", "5,500", "取引完了", "PX00000009", "S001", SHOP.koshi, "T1", "R9", "PayPay残高"], ["2031/10/17 13:00:00", "6,600", "取引完了", "5.1E+18", "S001", SHOP.koshi, "T1", "R10", "PayPay残高"]]), "Shift_JIS");
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_2.csv", bytes: stmt }], { today: "2031-10-20" });
  eq([r.import.files[0].added, r.import.files[0].same, r.import.files[0].merged, txns().length - n1], [0, 1, 1, 0], "メールと明細の同じ決済は 1 件 (取引番号が同じ / 日時・金額が同じ)");
  const merged = txnBy((t) => (t.mailKeys ?? []).includes("mail_1_102"));
  eq([merged.sources.sort(), merged.evidenceIds.length, merged.terminal], [["mail", "statement"], 2, "T1"], "まとめた取引は両方の証憑を持ち、明細の項目で補う");
  // 入金のメール・読めないメール
  await MAIL.intakePayPayMail(job("mail_1_104", "【PayPay】入金のお知らせ", "入金日：2031/10/31\n入金金額：10,000円", "2031-10-31T00:10:00.000Z"));
  const po = MODEL.cashlessPayouts(db()).find((p) => (p.mailKeys ?? []).includes("mail_1_104"));
  eq([po?.deposit, po?.date, po?.source, Boolean(po?.needsCheck)], [10000, "2031-10-31", "mail", true], "入金のメールから入金 (振込) を登録 (売上金額がなければ要確認)");
  await MAIL.intakePayPayMail(job("mail_1_105", "【PayPay】決済完了のお知らせ", "ご利用ありがとうございます。", "2031-10-19T00:10:00.000Z"));
  const imps = MODEL.cashlessImports(db()).filter((x) => x.files.some((f) => f.kind === "mail"));
  eq([imps.length, imps[0].files[0].problems.some((x) => /金額/.test(x)), EV.evidenceDocs(db()).filter((d) => d.kind === "paypay_mail").length], [1, true, 5], "読めないメールも証憑に残し、取込の「確かめること」に出す");
  // 転送されたメール (差出人が PayPay でない): 相手が 1 つに決まっても自動ではひも付けない
  await MAIL.intakePayPayMail({ ...job("mail_1_106", "Fwd: 【PayPay】決済完了のお知らせ", ["決済日時：2031/10/09 10:00", "決済金額：1,234円", `店舗名：${SHOP.koshi}`].join("\n"), "2031-10-09T02:00:00.000Z"), fromAddress: "someone@example.test" });
  const fw = txnBy((t) => (t.mailKeys ?? []).includes("mail_1_106"));
  const fv = MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === fw.id);
  eq([/差出人が PayPay/.test(fw.needsCheck ?? ""), fw.paymentId, fv.paymentCands.map((c) => c.paymentId)], [true, undefined, ["p7"]], "転送されたメールの取引は要確認・候補は出すが自動ではひも付けない");
}

section("6. カードの加盟店控え (撮影 → 確かめて入金として記録 → 明細と自動でひも付け)");
{
  eq(CS.cleanCardSlip({ amount: 16500.4, date: "2031-10-10", time: "9:05", approvalNo: "12-34-56", cardLast4: "**** 1234", brand: " VISA ", cancel: false }), { amount: 16500, date: "2031-10-10", time: "09:05", approvalNo: "123456", brand: "VISA", cardLast4: "1234", cancel: false }, "AI の答えを整える");
  eq(CS.cleanCardSlip({ amount: -5, date: "10/10", time: "25:00", approvalNo: "12", cardLast4: "123", cancel: "yes" }), { cancel: false }, "形の合わない値は捨てる");
  ok(PERM.canRecordCardSlip(staff, "chuo") && !PERM.canRecordCardSlip(staff, "koshi") && !PERM.canManageCashless(staff), "店舗の社員は自店舗の控えを記録できる (照合・取込はできない)");

  const photo = new File([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], "slip.jpg", { type: "image/jpeg" });
  let r = await act(staff, () => A.readCardSlipPhoto(form({ invoice: "i2", photo })));
  ok(/権限/.test(r.err ?? ""), "ほかの店舗の請求書の控えは撮影できない");
  const fd = new FormData();
  fd.set("invoice", "i5");
  fd.set("returnTo", "/schedule?qe=ev9");
  fd.set("photo", photo);
  r = await act(staff, () => A.readCardSlipPhoto(fd));
  const slip = r.sp?.get("slip");
  ok(r.path === "/finance/card-slip" && /^[0-9a-f]{16}$/.test(slip ?? ""), "AI がなくても写真を保存して確認の画面へ");
  const go = (o) => act(staff, () => A.recordCardSlipAction(form({ slip, date: "2031-10-10", amount: "16,500", time: "11:00", approvalNo: "123456", cardLast4: "1234", brand: "VISA", ...o })));
  r = await go({});
  ok(/確かめました/.test(r.err ?? "") && !db().payments.some((p) => p.invoiceId === "i5"), "「控えと見比べて確かめました」がなければ記録しない");
  r = await go({ confirm: "on", cardLast4: "12" });
  ok(/4 桁/.test(r.err ?? ""), "下 4 桁の誤り");
  r = await go({ confirm: "on" });
  eq([r.path, /カードの入金 ¥16,500/.test(r.msg ?? "")], ["/schedule", true], "記録して元の画面 (予定表) に戻る");
  const ps = db().payments.find((p) => p.invoiceId === "i5");
  eq([ps.method, ps.amount, ps.date, /承認番号 123456/.test(ps.memo ?? "")], ["card", 16500, "2031-10-10", true], "カードの入金 (決済会社からの入金待ち) を記録");
  const sev = EV.evidenceDocs(db()).find((d) => d.kind === "card_slip");
  eq([sev.storeId, sev.files.length, sev.refs.map((x) => x.type).sort()], ["chuo", 1, ["invoice", "payment"]], "控えの写真を証憑 (カードの加盟店控え) に保存し、請求書・入金とつなぐ");
  eq(MODEL.cashlessSlips(db()).map((s) => [s.paymentId, s.approvalNo, s.cardLast4]), [[ps.id, "123456", "1234"]], "控えの承認番号・下 4 桁を残す");
  r = await go({ confirm: "on" });
  ok(/見つかりません/.test(r.err ?? "") && db().payments.filter((p) => p.invoiceId === "i5").length === 1, "記録したあとは同じ写真で二重に記録できない");

  // 同じ日・同じ金額のカードの入金がもう 1 件 (p6) あっても、控えの承認番号・下 4 桁の合うほうとひも付く
  const r2 = await IMPORT.importCashlessFiles(admin.id, [{ name: "timespay_利用明細.csv", bytes: cardFile }], { today: "2031-10-20" });
  eq([r2.import.files[0].kind, r2.import.files[0].added, r2.import.linked], ["card_txn", 4, 1], `カードの明細を取り込むと自動でひも付け (${r2.summary})`);
  const c1 = txnBy((t) => t.txnNo === "C0001");
  eq([c1.paymentId, c1.linkedBy], [ps.id, "slip"], "控えの承認番号・下 4 桁で、控えの入金とひも付く");
  const m = MATCH.cashlessMatch(db());
  ok(m.unmatchedPayments.some((x) => x.payment.id === "p6"), "もう 1 件のカードの入金は「明細に決済がない入金」に出す");
  ok(m.views.find((v) => v.txn.txnNo === "C0003" && v.txn.kind === "sale").state === "cancelled", "取り消したカードの決済");
  const qr = m.views.find((v) => v.txn.txnNo === "C0002");
  eq([qr.txn.method, qr.state], ["paypay", "none"], "タイムズペイの QR コード決済は電子決済として照合");
  eq(MATCH.caseCashlessIndex(db())("o5")?.state, "confirmed", "控えの入金も明細で確かめると「決済を確認しました」");
  eq(MATCH.caseCashlessIndex(db())("o6")?.state, "unconfirmed", "明細で確かめていないカードの入金は「未確認」");

  // 取消の控え: 入金は記録せず控えだけ
  const fd2 = new FormData();
  fd2.set("invoice", "i3");
  fd2.set("photo", new File([Buffer.from([0xff, 0xd8, 9, 9])], "slip2.jpg", { type: "image/jpeg" }));
  r = await act(admin, () => A.readCardSlipPhoto(fd2));
  const slip2 = r.sp?.get("slip");
  const n = db().payments.length;
  r = await act(admin, () => A.recordCardSlipAction(form({ slip: slip2, date: "2031-10-12", amount: "500", cancel: "on", confirm: "on" })));
  eq([/取消の控え/.test(r.msg ?? ""), db().payments.length - n, EV.evidenceDocs(db()).filter((d) => d.kind === "card_slip").length], [true, 0, 2], "取消の控えは証憑だけ残す");
}

section("7. ひも付けを外す・証憑と変更履歴");
{
  const c1 = txnBy((t) => t.txnNo === "C0001");
  let r = await act(mgr, () => A.unlinkCashlessTxn(form({ txn: c1.id })));
  ok(/権限/.test(r.err ?? ""), "店長はほかの店舗のひも付けを外せない");
  r = await act(admin, () => A.unlinkCashlessTxn(form({ txn: c1.id })));
  ok(!txnBy((t) => t.id === c1.id).paymentId && db().payments.some((p) => p.invoiceId === "i5"), "ひも付けを外しても入金の記録は残る");
  r = await act(admin, () => A.runCashlessMatch(form({})));
  ok(/1 件/.test(r.msg ?? "") && txnBy((t) => t.id === c1.id).paymentId, "照合し直すと自動でひも付け直す");
  ok(db().auditLogs.filter((a) => a.entity === "cashless").length >= 5, "取込・消込・手入力の変更履歴");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
