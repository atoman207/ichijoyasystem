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
const INVI = await imp("lib/invoice-issue.ts");
const PAYM = await imp("lib/payments.ts");
const CASES = await imp("lib/actions/cases.ts");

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
  ok(!db().payments.some((p) => p.invoiceId === "i2") && !r.import.recorded, "店舗の対応が決まっていない決済は、その日の予定の案件でも自動で記録しない");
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

  // 保存のあとの照合で: その日に納品の予定のある同じ金額の案件 (請求書) が 1 件だけの PayPay の決済は、自動で入金を記録する
  m = MATCH.cashlessMatch(db());
  const b = m.views.find((v) => v.txn.txnNo === "PX00000001");
  const p2 = db().payments.find((p) => p.invoiceId === "i2");
  eq([b.state, p2?.method, p2?.amount, p2?.date, db().invoices.find((i) => i.id === "i2").status, b.txn.paymentId === p2?.id, b.txn.linkedBy, Boolean(b.txn.autoDone)], ["linked", "paypay", 8800, "2031-10-04", "paid", true, "auto_record", true], "その日に予定のある同じ金額の案件が 1 件だけの PayPay の決済は、自動で入金を記録してひも付ける");
  ok(db().auditLogs.some((a) => a.userId === "system" && a.entityId === "i2" && /自動で記録/.test(a.summary) && /1 件だけ/.test(a.summary)), "自動の記録は変更履歴に「システム」と理由を残す");
  const dd = m.views.find((v) => v.txn.txnNo === "PX00000003" && v.txn.kind === "sale");
  ok(!dd.best && dd.issues.some((x) => /店舗の対応/.test(x)), "店舗の決まっていない決済は、まとめての記録の候補にしない");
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
  ok(d2.best.reasons.length > 0 && !d2.txn.autoDone, "予定のない案件の候補は、自動では記録しない (候補として出す)");
  r = await act(admin, () => A.recordCashlessBulk(form({ pick: [d2.txn.id], [`inv_${d2.txn.id}`]: "i3" })));
  ok(/候補が変わりました/.test(r.msg ?? "") && !db().payments.some((p) => p.invoiceId === "i4"), "画面の候補と違う請求書は記録しない");
  r = await act(admin, () => A.recordCashlessBulk(form({ pick: [d2.txn.id], [`inv_${d2.txn.id}`]: "i4" })));
  ok(/1 件 ¥3,300/.test(r.msg ?? ""), `候補どおりにまとめて記録 (${r.msg ?? r.err})`);
  eq([db().payments.find((p) => p.invoiceId === "i4")?.amount, txnBy((t) => t.id === d2.txn.id).linkedBy], [3300, "record"], "返金を差し引いた額で入金を記録");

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
  eq([sum.actualFee, sum.expectedFee, sum.diff, sum.grossDiff, sum.tax], [370, 407, -37, 0, true], "PayPay の手数料は 1.98% + 消費税 (既定) で計算して、実際の差額と比べる");
  eq([MODEL.expectedFeeOf(1.98, true, 18700), MODEL.expectedFeeOf(1.98, false, 18700), MODEL.expectedFeeOf(undefined, true, 18700), MODEL.feeRateLabel(1.98, true)], [407, 370, undefined, "1.98% + 消費税"], "手数料の計算 (税抜の率 + 消費税 10%)");
  eq(MODEL.expectedFeeOf(1.98, true, 66414), 1315 + 131, "手数料の消費税は 1 円未満を切り捨て (PayPay の入金の内訳と同じ)");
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
  eq([ix("o2")?.state, ix("o2")?.label, ix("o5")], ["confirmed", "PayPayの決済を確認しました (10/4 14:00 ¥8,800)", undefined], "案件の決済を確認した印 (決済が 1 件なら日時と金額)");
  ok(MATCH.confirmedPayments(db()).has(db().payments.find((p) => p.invoiceId === "i2").id), "ひも付けた入金は確認済み");

  r = await act(mgr, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "誤り" })));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "消込の取消しは本部スタッフ・管理者");
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "取消しは理由が必要");
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "選んだ取引の誤り" })));
  eq([/4 件を入金待ち/.test(r.msg ?? ""), SETL.settlementsOf(db().settings).length, db().payments.filter((p) => p.settledOn).length, txns().filter((t) => t.payoutId).length], [true, 0, 0, 0], "消込を取り消すと入金待ちに戻る");
  eq(MATCH.caseCashlessIndex(db())("o2")?.state, "confirmed", "明細でひも付けた決済は、消込を取り消しても確認済み");
  // 手数料の消費税の設定 (欄のある画面から送ったときだけ変える)
  const koshiOnly = { [`store:${keyOf("paypay", SHOP.koshi)}`]: "koshi", [`store:${keyOf("paypay", SHOP.tamana)}`]: "tamana", paypayRate: "1.98" };
  r = await act(admin, () => A.saveCashlessSetup(form({ ...koshiOnly, taxFields: "1", cardTax: "on" })));
  eq([MODEL.cashlessSettings(db()).paypayTax, MODEL.cashlessSettings(db()).cardTax, MATCH.payoutSummary(MODEL.cashlessSettings(db()), payout, 18700).expectedFee], [false, true, 370], "消費税を外すと 1.98% だけで計算");
  r = await act(admin, () => A.saveCashlessSetup(form(koshiOnly)));
  eq([MODEL.cashlessSettings(db()).paypayTax, MODEL.cashlessSettings(db()).cardTax], [false, true], "欄のない保存では消費税の設定を変えない");
  r = await act(admin, () => A.saveCashlessSetup(form({ ...koshiOnly, taxFields: "1", paypayTax: "on" })));
  eq([MODEL.cashlessSettings(db()).paypayTax, MODEL.cashlessSettings(db()).cardTax], [true, false], "消費税を足す設定に戻す");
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

section("7. 請求書の発行の前の決済 (その日の予定の案件に自動で記録・受注の入金として予約・カードの控え)");
{
  // 11 月の案件 (合志店の PayPay は店舗の対応が決まっている)
  await store.mutate((x) => {
    const order = (n, customerId, storeId, total, o = {}) => ({ id: `o${n}`, number: `O-2031-00${n}`, customerId, storeId, title: `畳表替え ${n}`, status: "scheduled", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), items: [], history: [], progressNotes: [], source: "manual", workerIds: [], createdAt: at, updatedAt: at, ...o });
    const inv = (n, customerId, storeId, total, o = {}) => ({ id: `i${n}`, number: `INV-2031-00${n}`, storeId, customerId, orderId: `o${n}`, status: "issued", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: 0, issueDate: "2031-11-01", dueDate: "2031-12-31", items: [], createdAt: at, updatedAt: at, ...o });
    const ev = (id, orderId, customerId, storeId, date) => ({ id, kind: "delivery", date, orderId, customerId, storeId, title: "納品", assigneeIds: [], createdAt: at, updatedAt: at });
    x.orders.push(
      order(18, "cu1", "koshi", 5000, { plannedPayment: "epay" }),
      order(19, "cu2", "koshi", 6000),
      order(20, "cu3", "koshi", 7000),
      order(21, "cu4", "koshi", 7000),
      order(22, "cu5", "koshi", 4000, { plannedPayment: "card" }),
      order(23, "cu6", "koshi", 4500),
      order(24, "cu7", "koshi", 9000),
      order(25, "cu1", "koshi", 3000, { status: "completed" }),
      order(26, "cu2", "koshi", 2500),
      order(27, "cu5", "chuo", 12000),
      order(28, "cu6", "chuo", 11000),
    );
    x.invoices.push(inv(19, "cu2", "koshi", 6000), inv(20, "cu3", "koshi", 7000), inv(21, "cu4", "koshi", 7000), inv(22, "cu5", "koshi", 4000), inv(23, "cu6", "koshi", 4500));
    x.schedule.push(ev("ev18", "o18", "cu1", "koshi", "2031-11-05"), ev("ev19", "o19", "cu2", "koshi", "2031-11-06"), ev("ev20", "o20", "cu3", "koshi", "2031-11-07"), ev("ev21", "o21", "cu4", "koshi", "2031-11-07"), ev("ev22", "o22", "cu5", "koshi", "2031-11-08"), ev("ev23", "o23", "cu6", "koshi", "2031-11-09"), ev("ev26", "o26", "cu2", "koshi", "2031-11-13"));
  });
  // 転送された PayPay のメール (差出人が PayPay でない) は、予定の案件が 1 件でも自動で記録しない
  await MAIL.intakePayPayMail({ kind: "paypay", sourceKey: "mail_2_201", receivedAt: "2031-11-09T03:00:00.000Z", fromAddress: "someone@example.test", fromName: "", subject: "Fwd: 【PayPay】決済完了のお知らせ", text: ["決済日時：2031/11/09 11:00", "決済金額：4,500円", `店舗名：${SHOP.koshi}`].join("\n"), links: [], files: [] });
  const fwd = txnBy((t) => (t.mailKeys ?? []).includes("mail_2_201"));
  ok(fwd.unsure && !fwd.paymentId && !db().payments.some((p) => p.invoiceId === "i23"), "転送されたメールの決済は、その日の予定の案件が 1 件でも自動で記録しない (要確認)");
  eq(MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === fwd.id).best?.invoiceId, "i23", "候補としては出す");

  const rows = [
    ["2031/11/05 10:00:00", "5,000", "取引完了", "PN00000001", "S001", SHOP.koshi, "T1", "N1", "PayPay残高"],
    ["2031/11/06 11:00:00", "6,000", "取引完了", "PN00000002", "S001", SHOP.koshi, "T1", "N2", "PayPay残高"],
    ["2031/11/07 12:00:00", "7,000", "取引完了", "PN00000003", "S001", SHOP.koshi, "T1", "N3", "PayPay残高"],
    ["2031/11/08 13:00:00", "4,000", "取引完了", "PN00000004", "S001", SHOP.koshi, "T1", "N4", "PayPay残高"],
    ["2031/11/10 15:00:00", "9,000", "取引完了", "PN00000005", "S001", SHOP.koshi, "T1", "N5", "PayPay残高"],
    ["2031/11/11 16:00:00", "3,000", "取引完了", "PN00000006", "S001", SHOP.koshi, "T1", "N6", "PayPay残高"],
    ["2031/11/13 10:00:00", "2,500", "取引完了", "PN00000007", "S001", SHOP.koshi, "T1", "N7", "PayPay残高"],
  ];
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_11月.csv", bytes: iconv.encode(csv([PAYPAY_HEAD, ...rows]), "Shift_JIS") }], { today: "2031-11-20" });
  eq([r.import.recorded, r.import.held], [1, 2], `取込のあとに自動で記録 1 件・予約 2 件 (${r.summary})`);
  ok(/その日の予定の案件に入金を自動で記録 1 件/.test(r.summary) && /受注の入金として予約 2 件/.test(r.summary), "取込の要約に自動の記録・予約の件数");
  const tx = (no) => txnBy((t) => t.txnNo === no);
  // 予定の案件の請求書が 1 件だけ → 記録
  const p19 = db().payments.find((p) => p.invoiceId === "i19");
  eq([p19?.method, p19?.amount, p19?.date, tx("PN00000002").linkedBy], ["paypay", 6000, "2031-11-06", "auto_record"], "その日の予定の案件の請求書に自動で入金を記録");
  // 同じ日・同じ金額の予定の案件が 2 件 → 記録しない
  ok(!db().payments.some((p) => p.invoiceId === "i20" || p.invoiceId === "i21") && MATCH.cashlessMatch(db()).views.find((v) => v.txn.txnNo === "PN00000003").state === "candidate", "予定の案件が 2 件あれば自動では記録しない (候補から選ぶ)");
  // 支払予定方法がカードの案件 → 記録しない
  ok(!db().payments.some((p) => p.invoiceId === "i22") && !tx("PN00000004").autoDone, "支払予定方法がほかの方法の案件には自動で記録しない");
  // 請求書のまだない受注 → 予約
  const h18 = tx("PN00000001");
  eq([h18.holdOrderId, h18.hold?.by, h18.hold?.userId, tx("PN00000007").holdOrderId], ["o18", "auto", "system", "o26"], "請求書のまだない予定の受注は、受注の入金として自動で予約");
  let m = MATCH.cashlessMatch(db());
  const v18 = m.views.find((v) => v.txn.id === h18.id);
  eq([v18.state, v18.holdOrder?.number], ["held", "O-2031-0018"], "予約した取引の状況");
  let ix = MATCH.caseCashlessIndex(db());
  eq([ix("o18")?.state, ix("o18")?.label], ["confirmed", "PayPayの決済を確認しました (11/5 10:00 ¥5,000)"], "請求書の発行の前でも「決済を確認しました」(予定表)");
  ok(/請求書を発行すると/.test(ix("o18")?.detail ?? ""), "請求書の発行のときに記録すると知らせる");
  let rr = await act(admin, () => A.ignoreCashlessTxn(form({ txn: h18.id, reason: "x" })));
  ok(/予約を外して/.test(rr.err ?? ""), "予約した取引は対応不要にできない (先に予約を外す)");
  // 請求書を発行すると入金を記録する
  await store.mutate((x) => void INVI.buildOrderInvoice(x, admin, x.orders.find((o) => o.id === "o18"), { issueDate: "2031-11-20", dueDays: 30, sentVia: "visit" }));
  const inv18 = db().invoices.find((i) => i.orderId === "o18");
  const p18 = db().payments.find((p) => p.invoiceId === inv18.id);
  eq([p18?.method, p18?.amount, p18?.date, inv18.status, tx("PN00000001").paymentId === p18?.id, tx("PN00000001").linkedBy, tx("PN00000001").holdOrderId, Boolean(tx("PN00000001").hold?.appliedAt)], ["paypay", 5000, "2031-11-05", "paid", true, "hold", undefined, true], "請求書を発行したときに、予約した決済を入金 (決済の日) として記録");
  // 一度自動で記録した決済は、入金を取り消しても自動で記録し直さない
  await store.mutate((x) => void PAYM.voidPayment(x, admin.id, p19.id, "誤り", "2031-11-20"));
  rr = await act(admin, () => A.runCashlessMatch(form({})));
  ok(!db().payments.some((p) => p.invoiceId === "i19"), "自動で記録した入金を取り消しても、自動では記録し直さない");
  // 予約を外す
  rr = await act(mgr, () => A.releaseCashlessHold(form({ txn: tx("PN00000007").id })));
  ok(/予約を外しました/.test(rr.msg ?? "") && !tx("PN00000007").holdOrderId, "予約を外す (自店舗の店長)");
  rr = await act(admin, () => A.runCashlessMatch(form({})));
  ok(!tx("PN00000007").holdOrderId && MATCH.cashlessMatch(db()).views.find((v) => v.txn.txnNo === "PN00000007").orderCands.some((o) => o.orderId === "o26"), "外した予約は自動では付け直さない (受注は候補に出す)");
  // 手で予約 → 人が先に同じ額の入金を記録していれば、新しく記録せずひも付ける
  m = MATCH.cashlessMatch(db());
  const v24 = m.views.find((v) => v.txn.txnNo === "PN00000005");
  eq(v24.orderCands.map((o) => o.orderId), ["o24"], "予定のない受注も候補 (請求書がまだない)");
  rr = await act(mgr, () => A.holdCashlessTxn(form({ txn: v24.txn.id, order: "o27" })));
  ok(/権限/.test(rr.err ?? ""), "ほかの店舗の受注には予約できない");
  rr = await act(admin, () => A.holdCashlessTxn(form({ txn: v24.txn.id, order: "o19" })));
  ok(/請求書があります/.test(rr.err ?? ""), "請求書のある受注には予約しない");
  rr = await act(mgr, () => A.holdCashlessTxn(form({ txn: v24.txn.id, order: "o24" })));
  eq([/予約しました/.test(rr.msg ?? ""), tx("PN00000005").hold?.by, tx("PN00000005").hold?.userId], [true, "manual", "u_mgr"], "受注の入金として手で予約");
  rr = await act(admin, () => A.recordCashlessTxn(form({ txn: v24.txn.id, invoice: "i20" })));
  ok(/予約を外して/.test(rr.err ?? "") && !db().payments.some((p) => p.invoiceId === "i20"), "予約した取引は、予約を外すまでほかの請求書に記録しない");
  await store.mutate((x) => {
    x.invoices.push({ id: "i24", number: "INV-2031-0024", storeId: "koshi", customerId: "cu7", orderId: "o24", status: "paid", title: "", total: 9000, subtotal: 8182, taxAmount: 818, paidAmount: 9000, issueDate: "2031-11-12", dueDate: "2031-12-31", items: [], createdAt: at, updatedAt: at });
    x.payments.push({ id: "p24", invoiceId: "i24", recordedBy: "u_mgr", createdAt: at, method: "paypay", amount: 9000, date: "2031-11-12" });
  });
  m = MATCH.cashlessMatch(db());
  ok(m.views.find((v) => v.txn.txnNo === "PN00000005").issues.some((x) => /同じ額の入金の記録/.test(x)), "請求書に同じ額の入金があると知らせる");
  rr = await act(admin, () => A.runCashlessMatch(form({})));
  eq([db().payments.filter((p) => p.invoiceId === "i24").length, tx("PN00000005").paymentId, tx("PN00000005").linkedBy], [1, "p24", "hold"], `記録済みの入金とひも付け、二重に記録しない (${rr.msg})`);
  // 納品時の集金 (請求書を作る) で同じ額の PayPay を記録すると、予約した決済とひも付く
  rr = await act(admin, () => A.holdCashlessTxn(form({ txn: tx("PN00000006").id, order: "o25" })));
  ok(tx("PN00000006").holdOrderId === "o25", "完了した受注 (請求書なし) にも予約できる");
  rr = await act(mgr, () => CASES.recordCollection("o25", form({ amount: "3000", method: "paypay", date: "2031-11-11" })));
  const c25 = db().invoices.find((i) => i.orderId === "o25");
  eq([db().payments.filter((p) => p.invoiceId === c25?.id).length, tx("PN00000006").paymentId === db().payments.find((p) => p.invoiceId === c25?.id)?.id, tx("PN00000006").linkedBy], [1, true, "hold"], `納品時の集金の入金と予約した決済をひも付ける (${rr.msg ?? rr.err})`);

  // カードの加盟店控え (請求書の発行の前): 控えを保存して予約 → 請求書の発行で入金
  const photo = new File([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7])], "slip.jpg", { type: "image/jpeg" });
  const withPhoto = (o) => {
    const fd = form(o);
    fd.set("photo", photo);
    return fd;
  };
  rr = await act(staff, () => A.readCardSlipPhoto(withPhoto({ order: "o18" })));
  ok(/権限|決まっていません/.test(rr.err ?? ""), "ほかの店舗の受注の控えは撮影できない");
  rr = await act(staff, () => A.readCardSlipPhoto(withPhoto({ order: "o27", returnTo: "/schedule?qe=ev27" })));
  const slip = rr.sp?.get("slip");
  eq([rr.path, rr.sp?.get("order"), rr.sp?.get("invoice"), rr.err, /^[0-9a-f]{16}$/.test(slip ?? "")], ["/finance/card-slip", "o27", null, null, true], "請求書のない受注は受注のまま確認の画面へ");
  rr = await act(staff, () => A.recordCardSlipAction(form({ slip, date: "2031-11-12", time: "10:30", amount: "13,000", confirm: "on" })));
  ok(/受注の金額/.test(rr.err ?? ""), `受注の金額より多い控えは断る (${JSON.stringify([rr.err, rr.msg, rr.url])})`);
  rr = await act(staff, () => A.recordCardSlipAction(form({ slip, date: "2031-11-12", time: "10:30", amount: "12,000", approvalNo: "777777", cardLast4: "4321", brand: "VISA", confirm: "on" })));
  eq([rr.path, /請求書を発行したときに/.test(rr.msg ?? "")], ["/schedule", true], `控えを保存して元の画面へ (${rr.msg ?? rr.err})`);
  const hold = MODEL.cashlessSlipHolds(db()).find((h) => h.orderId === "o27");
  const hev = EV.evidenceDocs(db()).find((d) => d.id === hold?.evidenceId);
  eq([hold?.amount, hold?.by, hev?.kind, hev?.refs.map((x) => x.type)], [12000, "u_staff", "card_slip", ["order"]], "控えの写真を証憑 (受注とつなぐ) に保存して予約");
  ix = MATCH.caseCashlessIndex(db());
  eq([ix("o27")?.state, ix("o27")?.label], ["unconfirmed", "カードの控えを撮影しました (11/12 10:30 ¥12,000)"], "予定表に「カードの控えを撮影しました」");
  await store.mutate((x) => void INVI.buildOrderInvoice(x, admin, x.orders.find((o) => o.id === "o27"), { issueDate: "2031-11-20", dueDays: 30, sentVia: "visit" }));
  const inv27 = db().invoices.find((i) => i.orderId === "o27");
  const p27 = db().payments.find((p) => p.invoiceId === inv27.id);
  const hold2 = MODEL.cashlessSlipHolds(db()).find((h) => h.orderId === "o27");
  eq([p27?.method, p27?.amount, p27?.date, p27?.recordedBy, hold2.paymentId === p27?.id, MODEL.cashlessSlips(db()).some((x) => x.paymentId === p27?.id && x.approvalNo === "777777")], ["card", 12000, "2031-11-12", "u_staff", true, true], "請求書を発行したときに、控えをカードの入金 (撮影した人) として記録");
  ok(EV.evidenceDocs(db()).find((d) => d.id === hold2.evidenceId).refs.some((x) => x.type === "payment" && x.id === p27.id), "控えの証憑から入金をたどれる");
  eq(MATCH.caseCashlessIndex(db())("o27")?.state, "unconfirmed", "明細で確かめるまでは「未確認」");
  // 控えの記録をやめる
  rr = await act(staff, () => A.readCardSlipPhoto(withPhoto({ order: "o28" })));
  const slip3 = rr.sp?.get("slip");
  await act(staff, () => A.recordCardSlipAction(form({ slip: slip3, date: "2031-11-13", amount: "11000", confirm: "on" })));
  const h28 = MODEL.cashlessSlipHolds(db()).find((h) => h.orderId === "o28");
  rr = await act(staff, () => A.cancelCardSlipHold(form({ hold: h28.id, reason: "" })));
  ok(/理由/.test(rr.err ?? ""), "記録をやめるには理由が必要");
  rr = await act(staff, () => A.cancelCardSlipHold(form({ hold: h28.id, reason: "撮影の誤り" })));
  await store.mutate((x) => void INVI.buildOrderInvoice(x, admin, x.orders.find((o) => o.id === "o28"), { issueDate: "2031-11-20", dueDays: 30, sentVia: "visit" }));
  ok(!db().payments.some((p) => p.invoiceId === db().invoices.find((i) => i.orderId === "o28").id) && EV.evidenceDocs(db()).some((d) => d.id === h28.evidenceId), "やめた控えは記録しない (写真は証憑に残る)");
}

section("8. ひも付けを外す・証憑と変更履歴");
{
  const c1 = txnBy((t) => t.txnNo === "C0001");
  let r = await act(mgr, () => A.unlinkCashlessTxn(form({ txn: c1.id })));
  ok(/権限/.test(r.err ?? ""), "店長はほかの店舗のひも付けを外せない");
  r = await act(admin, () => A.unlinkCashlessTxn(form({ txn: c1.id })));
  ok(!txnBy((t) => t.id === c1.id).paymentId && db().payments.some((p) => p.invoiceId === "i5"), "ひも付けを外しても入金の記録は残る");
  r = await act(admin, () => A.runCashlessMatch(form({})));
  ok(/自動でひも付け 1 件/.test(r.msg ?? "") && txnBy((t) => t.id === c1.id).paymentId, `照合し直すと自動でひも付け直す (${r.msg})`);
  ok(db().auditLogs.filter((a) => a.entity === "cashless").length >= 5, "取込・消込・手入力の変更履歴");
}

section("9. 以前の売上 (このシステムを使い始める前の決済) を入金 (振込) で一緒に消し込む");
{
  const ACC = await imp("lib/accounting.ts");
  const ARM = await imp("lib/ar-monthly.ts");
  const DEP = await imp("lib/accountant/deposits.ts");
  const BM = await imp("lib/bank/match.ts");
  const BA = await imp("lib/bank/apply.ts");
  eq(MODEL.CASHLESS_START, "2026-12-01", "このシステムで記録する決済は 2026-12-01 から");
  // 以前のシステムの売上 (移行した受注) と、12/1 のあとのこのシステムの入金の記録
  await store.mutate((x) => {
    x.orders.push({ id: "o_old1", number: "O-OLD-0001", customerId: "cu1", storeId: "koshi", title: "畳表替え (移行)", category: "tatami", contractDate: "2026-11-28", status: "paid", total: 6600, siteAddress: "", workerIds: [], progressNotes: [], source: "import", salesDate: "2026-11-28", createdBy: "u_admin", createdAt: at, updatedAt: at });
    x.invoices.push({ id: "i_new", number: "INV-NEW-0001", storeId: "koshi", customerId: "cu3", orderId: "o3", status: "paid", title: "", total: 5500, subtotal: 5000, taxAmount: 500, paidAmount: 5500, issueDate: "2026-12-02", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.payments.push({ id: "p_new", invoiceId: "i_new", method: "paypay", amount: 5500, date: "2026-12-02", recordedBy: "u_admin", createdAt: at });
  });
  const LEG_ROWS = [
    ["2026/11/28 10:00:00", "6,600", "取引完了", "PZ00000081", "S001", SHOP.koshi, "T1", "L1", "PayPay残高"],
    ["2026/11/29 11:00:00", "2,750", "取引完了", "PZ00000082", "S001", SHOP.koshi, "T1", "L2", "PayPay残高"],
    ["2026/12/02 09:00:00", "5,500", "取引完了", "PZ00000091", "S001", SHOP.koshi, "T1", "N1", "PayPay残高"],
  ];
  await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_2026-11.csv", bytes: iconv.encode(csv([PAYPAY_HEAD, ...LEG_ROWS]), "Shift_JIS") }], { today: "2026-12-05" });
  const l1 = txnBy((t) => t.txnNo === "PZ00000081");
  const l2 = txnBy((t) => t.txnNo === "PZ00000082");
  const n1 = txnBy((t) => t.txnNo === "PZ00000091");
  const view = (id) => MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === id);
  eq([view(l1.id).state, view(l2.id).state, view(n1.id).state, n1.paymentId], ["legacy", "legacy", "linked", "p_new"], "12/1 より前で入金の記録も候補もない決済は「以前の売上」・あとの決済は入金の記録とひも付く");
  eq([view(l1.id).legacyOrders.map((o) => o.number), view(l2.id).legacyOrders.length, view(l1.id).issues], [["O-OLD-0001"], 0, []], "同じ日・同じ金額の移行した受注を参考に出す (合わない取引にはしない)");
  ok(!MATCH.cashlessMatch(db()).autoRecords.some((x) => [l1.id, l2.id].includes(x.txnId)), "以前の売上は自動で記録しない");

  // 入金 (振込) = 以前の売上 2 件 + このシステムの入金 1 件
  const po = Buffer.from(csv([["入金日", "振込金額", "売上金額", "手数料", "対象期間"], ["2026/12/10", "14,520", "14,850", "330", "2026/11/25～2026/12/05"]]));
  await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_入金明細_2026-12.csv", bytes: po }], { today: "2026-12-12" });
  const payout = MODEL.cashlessPayouts(db()).find((p) => p.date === "2026-12-10");
  // (2031 年の取引は前のテストの入金待ち。この入金の期間の外なので選ばれない)
  const lines = MATCH.payoutLines(db(), payout).filter((l) => l.txn.date < "2027");
  eq([lines.length, lines.filter((l) => l.legacy).length, lines.filter((l) => l.picked).length, lines.reduce((a, l) => a + l.amount, 0), lines.filter((l) => l.legacy).every((l) => l.storeId === "koshi" && !l.payment)], [3, 2, 3, 14850, true], "入金にまとめる取引に以前の売上も入る (入金の記録はない)");
  let r = await act(mgr, () => A.settleCashlessPayout(form({ payout: payout.id, txn: lines.map((l) => l.txn.id) })));
  ok(/3 件 ¥14,850 を消し込みました \(手数料など ¥330\)/.test(r.msg ?? ""), `自店舗の店長が消し込める・以前の売上も合わせた額 (${r.msg ?? r.err})`);
  const batch = SETL.settlementsOf(db().settings).find((b) => b.date === "2026-12-10");
  eq([batch.gross, batch.legacy?.gross, batch.legacy?.count, batch.fee, batch.deposit, SETL.batchGrossAll(batch), SETL.batchCount(batch), batch.paymentIds], [5500, 9350, 2, 330, 14520, 14850, 3, ["p_new"]], "消込の記録: 対象額はこのシステムの入金だけ・以前の売上は別に持つ・手数料は振込 1 回分");
  eq([txnBy((t) => t.id === l1.id).legacySettleId, txnBy((t) => t.id === l2.id).legacySettleId, view(l1.id).legacySettle?.date, db().payments.find((p) => p.id === "p_new").settleId], [batch.id, batch.id, "2026-12-10", batch.id], "以前の売上の取引にも消込の印");
  eq(MATCH.payoutLines(db(), payout).filter((l) => l.txn.date < "2027").length, 0, "消し込んだあとは入金にまとめる取引に出ない");

  // 仕訳: 普通預金 14,520 + 支払手数料 330 / 未収入金 14,850 (以前の売上の未入金も未収入金として引き継ぐ)
  const jr = ACC.buildJournal(db(), { from: "2026-12-01", to: "2026-12-31", kinds: ["settle"] }).filter((x) => x.ref === batch.id);
  const s = ACC.accountingSettings(db());
  const dr = (acc) => jr.filter((x) => x.debit.account === acc).reduce((a, x) => a + x.debit.amount, 0);
  eq([dr(s.bank), dr(s.settleFee), jr.filter((x) => x.credit.account === s.cardReceivable).reduce((a, x) => a + x.credit.amount, 0)], [14520, 330, 14850], "仕訳は振込 1 回分 (普通預金・支払手数料 / 未収入金)");
  ok(jr.some((x) => /12\/1より前の決済 2 件/.test(x.memo)), "仕訳の摘要に以前の売上の件数");
  // 売掛金・未収入金の月次の表: 以前の売上の入金は調整で戻す (このシステムの残高には入っていない)
  const m = ARM.arMonthly(db(), "2026-12");
  eq([m.receipts.settled, m.adjust.fee, m.adjust.legacy], [14520, 330, -9350], "月次の表: 銀行入金・手数料は振込 1 回分、以前の売上は調整");
  ok(ARM.arMonthlyCsv(m, () => "").some((row) => /以前の売上/.test(String(row[0]))), "月次の表の CSV に以前の売上の調整の行");
  // 入金の内訳 (税理士への資料)
  const d = DEP.depositReport(db(), "2026-12", () => true).list.find((x) => x.id === batch.id);
  eq([d.gross, d.fee, d.deposit, d.details.reduce((a, x) => a + x.amount, 0), d.details.some((x) => /以前の売上 2 件/.test(x.customer))], [14850, 330, 14520, 14850, true], "入金の内訳: 対象額 − 手数料 = 入金額・以前の売上の行");

  // 消込の取消し → 以前の売上も入金待ちに戻る
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: payout.id, reason: "選んだ取引の誤り" })));
  eq([SETL.settlementsOf(db().settings).some((b) => b.id === batch.id), txnBy((t) => t.id === l1.id).legacySettleId, MATCH.payoutLines(db(), payout).filter((l) => l.legacy).length], [false, undefined, 2], "消込を取り消すと以前の売上もまた選べる");

  // 銀行の明細から: 通帳の入金 1 行に、以前の売上 + このシステムの入金をまとめる候補
  await store.mutate((x) => {
    x.settings.push({ id: "bank_lines:acc_t:2026-12", value: { lines: [{ id: "bl_pp", accountId: "acc_t", date: "2026-12-10", dir: "in", amount: 14520, description: "振込 PAYPAY", seq: 1, fp: "fp_pp", importId: "imp_t" }] }, updatedBy: "u_admin", updatedAt: at });
  });
  const bl = () => db().settings.find((x) => x.id === "bank_lines:acc_t:2026-12").value.lines[0];
  const ctx = BM.matchContext(db());
  eq([ctx.legacy.length, BM.manualChoices(ctx).legacy.length], [2, 2], "銀行の明細の照合に以前の売上 (手で選ぶ欄も)");
  const c = BM.lineCandidates(ctx, bl(), 20).find((x) => x.action === "settle");
  eq([c?.paymentIds, (c?.legacyTxnIds ?? []).length, /うち以前の売上 2 件/.test(c?.title ?? "")], [["p_new"], 2, true], `通帳の入金額に合う組 (以前の売上を含む) (${c?.title})`);
  let res;
  await store.mutate((x) => {
    res = BA.applyBankAction(x, admin.id, "bl_pp", { action: "settle", paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds }, "2026-12-31");
  });
  ok(!res.error && /うち以前の売上 2 件 ¥9,350/.test(res.summary ?? ""), `銀行の明細から消し込む (${res.error ?? res.summary})`);
  const b2 = SETL.settlementsOf(db().settings).at(-1);
  eq([b2.legacy?.gross, b2.fee, SETL.batchDeposit(b2), txnBy((t) => t.id === l2.id).legacySettleId], [9350, 330, 14520, b2.id], "銀行の明細からの消込も同じ記録");
  eq(BM.matchContext(db()).legacy.length, 0, "消し込んだ以前の売上は候補に出ない");
  await store.mutate((x) => {
    res = BA.applyBankAction(x, admin.id, "bl_pp", { action: "settle", paymentIds: [], legacyTxnIds: [l1.id] }, "2026-12-31");
  });
  ok(/もう照合/.test(res.error ?? ""), "照合済みの行は二重に消し込まない");
  await store.mutate((x) => {
    res = BA.undoBankMatch(x, admin.id, "bl_pp", "確かめ直し", "2026-12-31");
  });
  ok(!res.error && BM.matchContext(db()).legacy.length === 2, `照合を取り消すと以前の売上はまた候補に出る (${res.error ?? res.summary})`);
}

section("10. 端末とは別の店舗の案件 (決済端末は店舗の間で入れ替わる。予定表の店舗を正として照合する。お客様のご指示 2026-12-07)");
{
  await store.mutate((x) => {
    x.invoices.push({ id: "i_x", number: "INV-X-0001", storeId: "chuo", customerId: "cu5", orderId: "o5", status: "paid", title: "", total: 7150, subtotal: 6500, taxAmount: 650, paidAmount: 7150, issueDate: "2026-12-03", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.payments.push({ id: "p_x", invoiceId: "i_x", method: "paypay", amount: 7150, date: "2026-12-03", recordedBy: "u_admin", createdAt: at });
    x.invoices.push({ id: "i_y", number: "INV-Y-0001", storeId: "chuo", customerId: "cu6", orderId: "o6", status: "paid", title: "", total: 3850, subtotal: 3500, taxAmount: 350, paidAmount: 3850, issueDate: "2026-12-01", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.payments.push({ id: "p_y", invoiceId: "i_y", method: "paypay", amount: 3850, date: "2026-12-01", recordedBy: "u_admin", createdAt: at });
    // 3 日離れた別の店舗の入金の記録 (候補にしない)
    x.invoices.push({ id: "i_z", number: "INV-Z-0001", storeId: "chuo", customerId: "cu7", orderId: "o7", status: "paid", title: "", total: 2750, subtotal: 2500, taxAmount: 250, paidAmount: 2750, issueDate: "2026-12-06", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.payments.push({ id: "p_z", invoiceId: "i_z", method: "paypay", amount: 2750, date: "2026-12-06", recordedBy: "u_admin", createdAt: at });
    // 別の店舗の未入金の請求書: その日に予定のある案件 (i_ev) と予定のない案件 (i_noev)
    x.invoices.push({ id: "i_ev", number: "INV-EV-0001", storeId: "chuo", customerId: "cu8", orderId: "o8", status: "issued", title: "", total: 5500, subtotal: 5000, taxAmount: 500, paidAmount: 0, issueDate: "2026-12-03", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.invoices.push({ id: "i_noev", number: "INV-NE-0001", storeId: "chuo", customerId: "cu9", orderId: "o9", status: "issued", title: "", total: 6600, subtotal: 6000, taxAmount: 600, paidAmount: 0, issueDate: "2026-12-03", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.schedule.push({ id: "ev_x8", kind: "delivery", date: "2026-12-03", orderId: "o8", customerId: "cu8", storeId: "chuo", title: "納品", assigneeIds: [], createdAt: at, updatedAt: at });
  });
  const rows = [
    ["2026/12/03 13:00:00", "7,150", "取引完了", "PZ00000101", "S001", SHOP.koshi, "T1", "X1", "PayPay残高"],
    ["2026/12/03 15:00:00", "3,850", "取引完了", "PZ00000102", "S001", SHOP.koshi, "T1", "X2", "PayPay残高"],
    ["2026/12/03 16:00:00", "2,750", "取引完了", "PZ00000103", "S001", SHOP.koshi, "T1", "X3", "PayPay残高"],
    ["2026/12/03 17:00:00", "5,500", "取引完了", "PZ00000104", "S001", SHOP.koshi, "T1", "X4", "PayPay残高"],
    ["2026/12/03 18:00:00", "6,600", "取引完了", "PZ00000105", "S001", SHOP.koshi, "T1", "X5", "PayPay残高"],
  ];
  await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_2026-12.csv", bytes: iconv.encode(csv([PAYPAY_HEAD, ...rows]), "Shift_JIS") }], { today: "2026-12-05" });
  const t = (no) => txnBy((x) => x.txnNo === no);
  const view = (no) => MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === t(no).id);
  eq([t("PZ00000101").paymentId, t("PZ00000101").linkedBy], ["p_x", "auto"], "合志店の端末の決済を、同じ日の中央店の請求書の入金の記録と自動でひも付ける (相手が 1 つ)");
  eq([t("PZ00000102").paymentId], ["p_y"], "2 日以内なら別の店舗の入金の記録とも自動でひも付ける");
  eq([view("PZ00000103").paymentCands.length], [0], "3 日離れた別の店舗の入金の記録は候補にしない");
  // PayPay: その日に予定表の予定のある同じ金額の案件が 1 件だけなら、端末とは別の店舗の案件でも自動で入金を記録する
  const v4 = view("PZ00000104");
  eq([v4.state, v4.invoice?.number, t("PZ00000104").linkedBy], ["linked", "INV-EV-0001", "auto_record"], "別の店舗の未入金の請求書は、その日に予定表の予定があれば候補 (PayPay で 1 件だけなら自動で記録)");
  {
    // 候補の理由 (記録を外した状態で確かめる)
    const plain = MATCH.cashlessMatch({ ...db(), payments: db().payments.filter((p) => p.invoiceId !== "i_ev"), invoices: db().invoices.map((i) => (i.id === "i_ev" ? { ...i, paidAmount: 0, status: "issued" } : i)) });
    const c = plain.views.find((v) => v.txn.id === t("PZ00000104").id)?.invoiceCands[0];
    ok(Boolean(c?.event) && c.reasons.some((r) => /別の店舗/.test(r)), `理由: 端末とは別の店舗の案件・その日の予定 (${c?.reasons.join(" / ")})`);
  }
  eq([view("PZ00000105").invoiceCands.length], [0], "予定のない別の店舗の請求書は候補にしない");
  // 人が外して、選び直すこともできる
  const u = await act(admin, () => A.unlinkCashlessTxn(form({ txn: t("PZ00000101").id })));
  ok(!t("PZ00000101").paymentId, `ひも付けを外せる (${u.msg ?? u.err})`);
  const r = await act(admin, () => A.linkCashlessTxn(form({ txn: t("PZ00000101").id, payment: "p_x" })));
  ok(/ひも付けました/.test(r.msg ?? "") && t("PZ00000101").paymentId === "p_x", "人が選べばひも付けられる");
}

section("11. 初めの設定 (開発担当の data-fix: 店舗の対応 + お預かりした明細の取込)");
{
  const SETUP = await imp("lib/cashless/setup.ts");
  const file = iconv.encode(csv([PAYPAY_HEAD, ["2026/11/20 10:00:00", "12,100", "取引完了", "PZ00000201", "S009", "みどり畳 西店", "T9", "W1", "PayPay残高"]]), "Shift_JIS");
  const spec = { stores: [{ provider: "paypay", name: "みどり畳 西店", storeId: "nishi" }, { provider: "paypay", name: SHOP.koshi, storeId: "chuo" }], files: [{ name: "PayPay_取引明細_西.csv", base64: file.toString("base64") }] };
  const plan = SETUP.planCashlessSetup(db(), spec, "2026-12-05");
  eq([plan.problems, plan.stores.map((x) => x.action), plan.files.map((f) => [f.provider, f.txns])], [[], ["set", "keep"], [["paypay", 1]]], "確認: 新しい店舗の対応は登録・別の店舗に決めてある対応は変えない・明細の件数");
  eq(SETUP.planCashlessSetup(db(), { stores: [{ provider: "paypay", name: "x", storeId: "nowhere" }] }, "2026-12-05").problems.length, 1, "ない店舗は断る");
  const r1 = await SETUP.applyCashlessSetup(spec, "system", "2026-12-05");
  const w = txnBy((t) => t.txnNo === "PZ00000201");
  eq([r1.stores, MODEL.cashlessSettings(db()).stores[MODEL.storeKeyOf("paypay", "みどり畳 西店")], MODEL.cashlessSettings(db()).stores[MODEL.storeKeyOf("paypay", SHOP.koshi)], Boolean(w), MATCH.cashlessMatch(db()).views.find((v) => v.txn.id === w.id).state], [1, "nishi", "koshi", true, "legacy"], "取込: 店舗の対応を登録して明細を取り込む (12/1 より前は以前の売上)");
  const n = txns().length;
  const r2 = await SETUP.applyCashlessSetup(spec, "system", "2026-12-05");
  eq([r2.stores, txns().length], [0, n], "2 回目は何も増えない");
  // 手数料率 (お客様の明細で確かめた率。送った項目だけ変える)
  const before = MODEL.cashlessSettings(db());
  eq(SETUP.planCashlessSetup(db(), { rates: { card: 25 } }, "2026-12-07").problems.length, 1, "手数料率は 0〜20 (%)");
  eq(SETUP.planCashlessSetup(db(), { rates: { cardTax: "no" } }, "2026-12-07").problems.length, 1, "消費税を足すかは true / false");
  const rp = SETUP.planCashlessSetup(db(), { rates: { card: 2.9, cardTax: false, paypay: before.paypayRate } }, "2026-12-07");
  eq([rp.problems, rp.rates.map((x) => [x.field, x.after])], [[], [["cardRate", 2.9]]], "確認: 変わる率だけ (同じ値は入れない)");
  const r3 = await SETUP.applyCashlessSetup({ rates: { card: 2.9, cardTax: false } }, "system", "2026-12-07");
  const after = MODEL.cashlessSettings(db());
  eq([r3.stores, after.cardRate, after.cardTax, after.paypayRate, after.paypayTax, JSON.stringify(after.stores) === JSON.stringify(before.stores)], [1, 2.9, false, before.paypayRate, before.paypayTax, true], "カードの手数料率だけを登録 (店舗の対応・PayPay の率はそのまま)");
  ok(db().auditLogs.some((a) => a.entityId === "cashless_settings" && /手数料率を登録 \(カードの手数料率 2\.9%\)/.test(a.summary) && a.changes?.length), "変更履歴に変更の前後");
  eq((await SETUP.applyCashlessSetup({ rates: { card: 2.9 } }, "system", "2026-12-07")).stores, 0, "同じ率は何もしない");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
