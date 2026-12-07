/**
 * PayPay の入金データ (加盟店の管理画面の「入金データのダウンロード」) のテスト:
 *   「サービスの内訳 (YYYY年M月D日 入金分).csv」(入金 1 回の内訳) と、その入金の取引の明細を取り込み、組にして、銀行の明細の照合で消し込む
 *   node scripts/tests/finance/paypay-payout.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (店舗名・取引番号・金額はすべて作った値)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-paypay-payout-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "paypay-payout-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-paypay-payout",
  CRON_SECRET: "test-cron-paypay-payout",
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
// PayPay のファイルと同じ書き方: 数字は引用符なし、日時・支払い詳細 (JSON) は引用符つき
const q = (v) => (/[",\n]/.test(String(v)) || /^\d{4}\/\d/.test(String(v)) ? `"${String(v).replace(/"/g, "\"\"")}"` : String(v));
const csv = (rows) => rows.map((r) => r.map(q).join(",")).join("\r\n") + "\r\n";
const sjis = (rows) => iconv.encode(csv(rows), "Shift_JIS");

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const READ = await imp("lib/statements/read.ts");
const PARSE = await imp("lib/cashless/parse.ts");
const MODEL = await imp("lib/cashless/model.ts");
const MATCH = await imp("lib/cashless/match.ts");
const IMPORT = await imp("lib/cashless/import.ts");
const OPS = await imp("lib/cashless/ops.ts");
const MP = await imp("lib/cashless/mail-parse.ts");
const KIND = await imp("lib/bills/mail-kind.ts");
const SETL = await imp("lib/settlements.ts");
const BL = await imp("lib/bank/lines.ts");
const BM = await imp("lib/bank/match.ts");
const BA = await imp("lib/bank/apply.ts");
const A = await imp("lib/actions/cashless.ts");
const MAILM = await imp("lib/cashless/mail.ts");
const AUTH = await imp("lib/inbound/mail-auth.ts");
const EVD = await imp("lib/evidence/evidence.ts");

const at = "2026-10-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const SHOP = { koshi: "みどり畳 合志店", tamana: "みどり畳 玉名店" };

await store.mutate((x) => {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin];
  for (const k of Object.keys(x)) delete x[k];
  Object.assign(x, db);
});
const db = () => store.getDb();
const txns = () => MODEL.cashlessTxns(db());
const payouts = () => MODEL.cashlessPayouts(db());

/* ---------------- 入金データのファイル (架空) ---------------- */
const BD_HEAD = ["サービス名/入金額内訳", "取引額", "返金額", "売上額", "サービス利用料", "サービス利用料の税", "その他（非課税)", "ポイント付与原資", "調整額", "資金調達精算", "振込手数料", "振込手数料の税", "都度振込利用料", "都度振込利用料の税", "サービスごとの合計", "取引回数", "返金回数"];
// 売上 20,000 円 (3 件)・サービス利用料 396 円 (1.98%)・その税 39 円 → 入金 19,565 円
const breakdown = (o = {}) =>
  sjis([
    BD_HEAD,
    ["オフライン決済", 20000, 0, 20000, -396, "-", 0, "", 0, "", "", "", "", "", o.offline ?? 19604, 3, 0],
    ["その他", 0, 0, 0, 0, -39, 0, "", 0, 0, 0, 0, 0, 0, -39, 0, 0],
    ["合計", 20000, 0, 20000, -396, -39, 0, "", 0, 0, 0, 0, 0, 0, o.total ?? 19565, 3, 0],
  ]);
const BD_NAME = "サービスの内訳 (2026年10月5日 入金分).csv";

const TX_HEAD = ["取引番号", "加盟店ID", "屋号", "店舗ID", "店舗名", "端末番号/PosID", "取引ステータス", "取引日時", "取引金額", "レシート番号", "支払い方法", "支払い詳細", "取引確定期限", "決済システム利用料", "自動振込利用料", "サービス"];
const detail = (m, a) => JSON.stringify([{ paymentMethod: m, amount: a }]);
const TX_ROWS = [
  ["09000000000000000001", "900001", "みどり畳", "S001", SHOP.koshi, "T-01", "取引完了", "2026/09/10 10:15:30", 5500, "", "PayPay残高", detail("PayPay残高", 5500), "", 1.98, "", "オフライン決済"],
  ["09000000000000000002", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/18 16:00:05", 3300, "", "PayPayクレジット", detail("PayPayクレジット", 3300), "", 1.98, "", "オフライン決済"],
  ["09000000000000000003", "900001", "みどり畳", "S001", SHOP.koshi, "T-01", "取引完了", "2026/09/28 14:41:04", 11200, "", "PayPayポイント,PayPayクレジット", JSON.stringify([{ paymentMethod: "PayPayポイント", amount: 100 }, { paymentMethod: "PayPayクレジット", amount: 11100 }]), "", 1.98, "", "オフライン決済"],
];
const TX_NAME = "PayPay_取引明細_2026.10.5入金分.csv";
const txFile = sjis([TX_HEAD, ...TX_ROWS]);
// 次の入金の取引 (入金日より前の決済でも、この入金の取引の明細にないものは組にしない)
const LATER = ["09000000000000000004", "900001", "みどり畳", "S001", SHOP.koshi, "T-01", "取引完了", "2026/10/03 09:00:00", 2200, "", "PayPay残高", detail("PayPay残高", 2200), "", 1.98, "", "オフライン決済"];

section("1. サービスの内訳の読み取り (入金日はファイル名)");
{
  const tables = READ.readStatementFile(BD_NAME, breakdown());
  eq(tables[0].encoding, "Shift_JIS", "Shift_JIS の CSV");
  const p = PARSE.parseStatementTables(tables, { name: BD_NAME, refDate: "2026-12-07" });
  eq([p.kind, p.provider, p.problems, p.rows], ["payout", "paypay", [], 2], "PayPay の入金の内訳として読む (会社の名前のない見出しでも PayPay)");
  eq(p.payouts.map((x) => [x.date, x.deposit, x.gross, x.fee, x.feeTax, x.transferFee, x.count, x.key, x.needsCheck]), [["2026-10-05", 19565, 20000, 435, 39, undefined, 3, "paypay:payout:2026-10-05", undefined]], "入金日・入金額・売上額・手数料 (サービス利用料 + 税)・取引回数");
  eq([PARSE.payoutDateOfName("サービスの内訳 (2026年11月4日 入金分).csv"), PARSE.payoutDateOfName("PayPay_入金の内訳_2026.11.4入金分.csv"), PARSE.payoutDateOfName("ペイペイ11.4.csv"), PARSE.payoutDateOfName("2026年11月4日 出力.csv")], ["2026-11-04", "2026-11-04", undefined, undefined], "ファイル名の入金日 (「入金」の前の日付だけ)");
  const noDate = PARSE.parseStatementTables(READ.readStatementFile("サービスの内訳.csv", breakdown()), { name: "サービスの内訳.csv" });
  ok(noDate.kind === "payout" && !noDate.payouts.length && noDate.problems.some((x) => /入金日が分かりません/.test(x)), "ファイル名に入金日がなければ登録せず、名前のまま取り込むように知らせる");
  const bad = PARSE.parseStatementTables(READ.readStatementFile(BD_NAME, breakdown({ total: 19000, offline: 19039 })), { name: BD_NAME });
  ok(/合いません/.test(bad.payouts[0].needsCheck ?? ""), "内訳の計算が入金額と合わなければ要確認 (直さない)");
  // ほかの明細の読み方は変わらない
  const tx = PARSE.parseStatementTables(READ.readStatementFile(TX_NAME, txFile), { name: TX_NAME, refDate: "2026-12-07" });
  eq([tx.kind, tx.txns.map((t) => [t.txnNo, t.date, t.time, t.amount, t.payDetail])], ["paypay_txn", [["09000000000000000001", "2026-09-10", "10:15", 5500, "PayPay残高"], ["09000000000000000002", "2026-09-18", "16:00", 3300, "PayPayクレジット"], ["09000000000000000003", "2026-09-28", "14:41", 11200, "PayPayポイント,PayPayクレジット"]]], "取引の明細 (取引番号のあるそのままのファイル・支払い詳細の JSON の行も読む)");
}

section("2. 取込: サービスの内訳と取引の明細を組にする");
{
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: BD_NAME, bytes: breakdown() }, { name: TX_NAME, bytes: txFile }, { name: "PayPay_取引明細_10月.csv", bytes: sjis([TX_HEAD, LATER]) }], { today: "2026-12-07" });
  eq(r.import.files.map((f) => [f.kind, f.added, f.payouts]), [["payout", 0, 1], ["paypay_txn", 3, 0], ["paypay_txn", 1, 0]], `取り込む (${r.summary})`);
  ok(/1 件に、その入金の取引を組にしました/.test(r.summary), "組にしたことを知らせる");
  const p = payouts()[0];
  eq([p.periodFrom, p.periodTo, txns().filter((t) => t.payoutDate === "2026-10-05").map((t) => t.amount).sort((a, b) => a - b)], ["2026-09-10", "2026-09-28", [3300, 5500, 11200]], "その入金の取引に入金日・入金に取引の期間");
  ok(!txns().find((t) => t.amount === 2200).payoutDate, "この入金の取引の明細にない取引は組にしない");
  const lines = MATCH.payoutLines(db(), p);
  eq([lines.length, lines.filter((l) => l.picked).map((l) => l.amount).sort((a, b) => a - b), lines.every((l) => l.legacy)], [4, [3300, 5500, 11200], true], "消込の画面: その入金の取引だけを初めから選ぶ (ほかの入金待ちの取引は選ばない・12/1 より前の決済 = 以前の売上)");
  const again = await IMPORT.importCashlessFiles(admin.id, [{ name: BD_NAME, bytes: breakdown() }, { name: TX_NAME, bytes: txFile }], { today: "2026-12-07" });
  eq([again.import.files.map((f) => [f.added, f.payouts]), payouts().length, txns().length, /組にしました/.test(again.summary)], [[[0, 0], [0, 0]], 1, 4, false], "同じファイルをもう一度取り込んでも増えない");
}

section("3. 取引番号のある明細と Excel で番号の崩れた明細は同じ決済");
{
  const n = txns().length;
  // Excel で保存した同じ明細 (取引番号が指数の形・秒なし)
  const excel = sjis([TX_HEAD, ...TX_ROWS.map((r) => ["9E+18", ...r.slice(1, 7), r[7].slice(0, 16), ...r.slice(8)])]);
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: "ペイペイ_Excel.csv", bytes: excel }], { today: "2026-12-07" });
  eq([r.import.files[0].added, r.import.files[0].merged, txns().length], [0, 3, n], "Excel の明細の取引は、番号のある取引とまとめる (増やさない)");
  ok(txns().filter((t) => t.payoutDate === "2026-10-05").every((t) => t.keys.length === 2 && t.txnNo), "まとめた取引は両方の印と取引番号を持つ");
  // 逆の順 (先に Excel、あとから番号のある明細)
  const ex2 = sjis([TX_HEAD, ["9E+18", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/20 11:00", 4400, "", "PayPay残高", detail("PayPay残高", 4400), "", 1.98, "", "オフライン決済"], ["9E+18", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/20 11:00", 4400, "", "PayPay残高", detail("PayPay残高", 4400), "", 1.98, "", "オフライン決済"]]);
  await IMPORT.importCashlessFiles(admin.id, [{ name: "ペイペイ_Excel2.csv", bytes: ex2 }], { today: "2026-12-07" });
  eq(txns().filter((t) => t.amount === 4400).length, 2, "Excel の同じ内容の 2 行は 2 件");
  const raw2 = sjis([TX_HEAD, ["09000000000000000011", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/20 11:00:10", 4400, "", "PayPay残高", detail("PayPay残高", 4400), "", 1.98, "", "オフライン決済"], ["09000000000000000012", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/20 11:00:40", 4400, "", "PayPay残高", detail("PayPay残高", 4400), "", 1.98, "", "オフライン決済"]]);
  const r2 = await IMPORT.importCashlessFiles(admin.id, [{ name: "ペイペイ_番号あり2.csv", bytes: raw2 }], { today: "2026-12-07" });
  eq([r2.import.files[0].merged, txns().filter((t) => t.amount === 4400).map((t) => t.txnNo).sort()], [2, ["09000000000000000011", "09000000000000000012"]], "あとから番号のある明細を取り込むと 1 件ずつまとめる (2 件のまま)");
  // 端末・時刻が違えば別の決済
  const other = sjis([TX_HEAD, ["09000000000000000013", "900001", "みどり畳", "S002", SHOP.tamana, "T-02", "取引完了", "2026/09/20 11:05:00", 4400, "", "PayPay残高", detail("PayPay残高", 4400), "", 1.98, "", "オフライン決済"]]);
  const r3 = await IMPORT.importCashlessFiles(admin.id, [{ name: "ペイペイ_別.csv", bytes: other }], { today: "2026-12-07" });
  eq([r3.import.files[0].added, r3.import.files[0].merged], [1, 0], "時刻の違う決済はまとめない");
  // 後片付け (下の照合に入れない)
  await store.mutate((x) => {
    for (const s of x.settings) if (s.id.startsWith(MODEL.TXN_PREFIX)) s.value = { list: s.value.list.filter((t) => t.amount !== 4400) };
  });
}

section("4. PayPay の管理画面の操作のお知らせ (入金データのダウンロード完了) は取り込まない");
{
  const mail = { fromAddress: "info@paypay-corp.co.jp", fromName: "", subject: "【PayPay】入金データダウンロード完了のご連絡", text: "入金データのダウンロードが完了しました\n詳細を確認する\n[https://example.test/payouts]", fileNames: [], bulk: false };
  eq([MP.isPayPayMailLike(mail), KIND.billMailKind(mail, [])], [false, undefined], "入金・決済のメールにも、請求書のお知らせにもしない");
  ok(MP.isPayPayMailLike({ ...mail, subject: "【PayPay】入金のお知らせ", text: "入金額: 19,565円\n入金日: 2026/10/05" }), "入金のお知らせは今までどおり取り込む");
}

section("5. 銀行の明細の照合で消し込むと、PayPay の入金の記録も消込済み");
{
  const accId = "bka_test";
  const line = { id: "bkl_test1", accountId: accId, importId: "bki_test", date: "2026-10-05", dir: "in", amount: 19565, description: "振込", payer: "PAYPAY", seq: 1, fp: "fp1", balance: 100000 };
  await store.mutate((x) => {
    x.settings.push({ id: "bank_accounts", value: { list: [{ id: accId, bank: "みどり銀行", branch: "本店", type: "ordinary", last4: "1234", storeId: "hq", createdBy: admin.id, createdAt: at }] }, updatedBy: admin.id, updatedAt: at });
    x.settings.push({ id: BL.linesRowId(accId, "2026-10"), value: { lines: [line] }, updatedBy: admin.id, updatedAt: at });
  });
  const l = BL.findBankLine(db().settings, line.id);
  const top = BM.lineCandidates(BM.matchContext(db()), l, 3)[0];
  eq([top?.action, top?.legacyTxnIds?.length, top?.score >= 85], ["settle", 3, true], `候補: PayPay の以前の売上 3 件をまとめて消込 (${top?.title} · ${top?.score} 点)`);
  let res;
  await store.mutate((x) => void (res = BA.applyBankAction(x, admin.id, line.id, { action: "settle", legacyTxnIds: top.legacyTxnIds }, "2026-12-07")));
  ok(!res.error && /PayPayの入金の明細 \(2026-10-05\) も消込済み/.test(res.summary ?? ""), `照合する (${res.error ?? res.summary})`);
  const batch = SETL.settlementsOf(db().settings)[0];
  const p = payouts()[0];
  eq([batch.fee, batch.deposit, p.settleId === batch.id, MATCH.payoutSettled(db(), p), txns().filter((t) => t.payoutId === p.id).length], [435, 19565, true, true, 3], "手数料 435 円 · 入金の記録は消込済み · 取引に振込の印");
  eq(MATCH.payoutLines(db(), p).map((x) => [x.amount, x.picked]), [[2200, false]], "消し込んだ取引は残りに出ない (ほかの入金の取引だけ)");
  let r = await act(admin, () => A.cancelCashlessPayout(form({ payout: p.id, reason: "確認" })));
  ok(/銀行の明細/.test(r.err ?? ""), "銀行の明細と照合した消込は、PayPay の画面では取り消さない (銀行の明細の画面で)");
  await store.mutate((x) => void (res = BA.undoBankMatch(x, admin.id, line.id, "確認のため", "2026-12-07")));
  const p2 = payouts()[0];
  eq([res.error, SETL.settlementsOf(db().settings).length, p2.settleId, MATCH.payoutSettled(db(), p2), txns().filter((t) => t.payoutId || t.legacySettleId).length, MATCH.payoutLines(db(), p2).filter((x) => x.picked).length], [undefined, 0, undefined, false, 0, 3], "銀行の照合を取り消すと、入金の記録も取引も入金待ちに戻る (取引の消込の印も外す)");
  // PayPay の画面で消し込んだときは、銀行の明細に「消込済みの入金に結び付け」の候補
  r = await act(admin, () => A.settleCashlessPayout(form({ payout: p2.id, txn: MATCH.payoutLines(db(), p2).filter((x) => x.picked).map((x) => x.txn.id) })));
  ok(/3 件 ¥20,000 を消し込みました \(手数料など ¥435\)/.test(r.msg ?? ""), `PayPay の画面で消し込む (${r.msg ?? r.err})`);
  const c2 = BM.lineCandidates(BM.matchContext(db()), BL.findBankLine(db().settings, line.id), 3)[0];
  eq([c2?.action, c2?.key.startsWith("link:stl:")], ["link", true], "銀行の明細は消込済みの入金に結び付ける");
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: p2.id, reason: "確認" })));
  ok(/消込を取り消しました/.test(r.msg ?? ""), "銀行の明細と照合していなければ、PayPay の画面で取り消せる");
  // 入金の明細どおりの候補 (pout:) でも、組にした取引だけを消し込む
  const c3 = BM.lineCandidates(BM.matchContext(db()), BL.findBankLine(db().settings, line.id), 5).find((c) => c.key.startsWith("pout:"));
  eq([!!c3, c3?.payoutId === p2.id, (c3?.legacyTxnIds ?? []).length, c3?.warn], [true, true, 3, undefined], `入金の明細どおりの候補 (${c3?.title} · ${c3?.score} 点)`);
  await store.mutate((x) => void (res = BA.applyBankAction(x, admin.id, line.id, { action: "settle", payoutId: c3.payoutId, paymentIds: c3.paymentIds, legacyTxnIds: c3.legacyTxnIds }, "2026-12-07")));
  const p3 = payouts()[0];
  const b3 = SETL.settlementsOf(db().settings)[0];
  eq([res.error, b3?.fee, b3?.legacy?.count, MATCH.payoutSettled(db(), p3), txns().filter((t) => t.payoutId === p3.id).map((t) => t.amount).sort((a, b) => a - b)], [undefined, 435, 3, true, [3300, 5500, 11200]], `明細どおりに消し込む (${res.error ?? res.summary})`);
  r = await act(admin, () => A.cancelCashlessPayout(form({ payout: p3.id, reason: "確認" })));
  ok(/銀行の明細/.test(r.err ?? ""), "この消込も PayPay の画面では取り消さない");
  await store.mutate((x) => void (res = BA.undoBankMatch(x, admin.id, line.id, "確認のため", "2026-12-07")));
  eq([res.error, MATCH.payoutSettled(db(), payouts()[0]), txns().filter((t) => t.payoutId || t.legacySettleId).length], [undefined, false, 0], "取り消すと入金待ちに戻る");
  // 入金の記録のない消込 (銀行で手で選んだほかの組み合わせ) には印を付けない
  await store.mutate((x) => void (res = OPS.markPayoutSettledByBank(x, admin.id, "stl_none", { date: "2026-10-05", amount: 19565 }, "2026-12-07T00:00:00.000Z")));
  eq(res, undefined, "消込の記録がなければ何もしない");
}

section("6. PayPay の決済通知メール (加盟店あての「取引が完了しました」。2026-12 の実物と同じ並び)");
{
  // 本文の並び: 屋号 店舗名 / 端末ID / 決済が完了しました / 金額だけの行 / 取引番号 / 決済日時 (項目名と値が別の行)
  const notice = (store, terminal, amount, txnNo, when) => ({
    fromAddress: "info@paypay-corp.co.jp",
    fromName: "",
    subject: `【PayPay】取引が完了しました (取引番号：${txnNo})`,
    text: `PayPayロゴ [https://image.example.test/logo.png]\n\n${store}\n\n端末ID ${terminal}\n\n決済が完了しました\n\nアイコン [https://image.example.test/payment_complete.png]\n\n${amount}円\n\n\n\n取引番号\n\n${txnNo}\n\n\n\n決済日時\n\n${when}\n\n\n\n詳細を確認する [https://dashboard.example.test]\n`,
    fileNames: [],
    bulk: false,
  });
  const m1 = notice("みどり畳 玉名店", "05-TestTamana001", 12800, "09000000000000000101", "2026年12月02日9時05分");
  ok(MP.isPayPayMailLike(m1), "件名「取引が完了しました」の PayPay のメールを決済のお知らせとして読む");
  eq(MP.readPayPayMail({ subject: m1.subject, text: m1.text, receivedAt: "2026-12-02" }), { kind: "sale", date: "2026-12-02", time: "09:05", amount: 12800, txnNo: "09000000000000000101", storeName: "みどり畳 玉名店", terminal: "05-TestTamana001", missing: [] }, "金額だけの行・「9時05分」・端末ID・端末の上の行の店舗を読む");
  for (const subject of ["【PayPay】週間レポート 2026年11月29日 - 2026年12月05日", "【PayPay】月間レポート2026-11", "PayPay資金調達 今月は100万円のオファーが届いています", "【障害】【復旧報】一部の決済・チャージ等がご利用いただけませんでした"])
    ok(!MP.isPayPayMailLike({ ...m1, subject, text: "今週の売上の概要をお知らせします。\n詳細を確認する" }), `取り込まない: ${subject}`);

  // 明細の店舗名は「玉名店」(屋号は別の欄)。同じ端末の明細の取引があれば、その店舗にそろえる
  const st1 = sjis([TX_HEAD, ["09000000000000000102", "900001", "みどり畳", "S003", "玉名店", "05-TestTamana001", "取引完了", "2026/12/01 08:30:00", 3300, "", "PayPay残高", detail("PayPay残高", 3300), "", 1.98, "", "オフライン決済"]]);
  await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_12月.csv", bytes: st1 }], { today: "2026-12-07" });
  const tamanaKey = MODEL.storeKeyOf("paypay", "玉名店");
  eq(MAILM.resolveMailStore(db(), "みどり畳 玉名店", "05-TestTamana001"), { storeKey: tamanaKey, storeName: "玉名店" }, "端末が同じ明細の取引の店舗にそろえる");
  await store.mutate((x) => {
    const row = x.settings.find((r) => r.id === MODEL.CASHLESS_SETTINGS_ID);
    const value = { ...(row?.value ?? {}), stores: { ...(row?.value?.stores ?? {}), [MODEL.storeKeyOf("paypay", "西店")]: "nishi" } };
    if (row) row.value = value;
    else x.settings.push({ id: MODEL.CASHLESS_SETTINGS_ID, value, updatedBy: admin.id, updatedAt: at });
  });
  eq(MAILM.resolveMailStore(db(), "みどり畳 西店", "05-Unknown"), { storeKey: MODEL.storeKeyOf("paypay", "西店"), storeName: "西店" }, "端末が分からなければ、店舗の対応表のうち名前の終わりが同じもの (1 つだけのとき)");
  eq(MAILM.resolveMailStore(db(), "みどり畳 本店", undefined), { storeKey: MODEL.storeKeyOf("paypay", "みどり畳 本店"), storeName: "みどり畳 本店" }, "決まらなければメールのまま (店舗の対応表で選ぶ)");

  // 取り込む → 明細の店舗の取引になる → あとから同じ決済の明細を取り込んでも 1 件
  const input = { sourceKey: "mail_1_101", receivedAt: "2026-12-02T00:05:30.000Z", fromAddress: m1.fromAddress, subject: m1.subject, text: m1.text };
  const before = MAILM.planPayPayMail(db(), input);
  eq([before.accepted, before.seen, before.read?.amount, before.storeKey], [true, false, 12800, tamanaKey], "取り込む前の確かめ (読み取った内容と店舗)");
  await MAILM.intakePayPayMail({ kind: "paypay", ...input, links: [], files: [] });
  const t1 = txns().find((t) => t.txnNo === "09000000000000000101");
  eq([t1?.storeKey, t1?.storeName, t1?.terminal, t1?.date, t1?.time, t1?.amount, t1?.sources], [tamanaKey, "玉名店", "05-TestTamana001", "2026-12-02", "09:05", 12800, ["mail"]], "メールの決済を明細と同じ店舗の取引として記録");
  eq(MAILM.planPayPayMail(db(), input).seen, true, "同じメールは 2 回取り込まない (もう取り込んだ)");
  const n = txns().length;
  await MAILM.intakePayPayMail({ kind: "paypay", ...input, links: [], files: [] });
  eq(txns().length, n, "もう一度取り込んでも増えない");
  const st2 = sjis([TX_HEAD, ["09000000000000000101", "900001", "みどり畳", "S003", "玉名店", "05-TestTamana001", "取引完了", "2026/12/02 09:05:12", 12800, "", "PayPay残高", detail("PayPay残高", 12800), "", 1.98, "", "オフライン決済"]]);
  const r = await IMPORT.importCashlessFiles(admin.id, [{ name: "PayPay_取引明細_12月2.csv", bytes: st2 }], { today: "2026-12-07" });
  const t2 = txns().filter((t) => t.txnNo === "09000000000000000101");
  eq([r.import.files[0].added, t2.length, t2[0]?.sources.sort()], [0, 1, ["mail", "statement"]], "あとから取り込んだ明細の同じ決済とは 1 件");
}

section("7. 決済の数日後の日付で記録した入金 (12/1 の決済を 12/5 に記録。人が確かめてひも付ける)");
{
  const tamanaKey = MODEL.storeKeyOf("paypay", "玉名店");
  await store.mutate((x) => {
    const row = x.settings.find((r) => r.id === MODEL.CASHLESS_SETTINGS_ID);
    row.value = { ...row.value, stores: { ...row.value.stores, [tamanaKey]: "tamana" } };
    const inv = (id, number, storeId, total, issueDate) => ({ id, number, storeId, customerId: `cu_${id}`, orderId: `o_${id}`, status: "paid", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: total, issueDate, dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    // 12/2 の決済 12,800 円 (メールの取引)。入金の記録は 12/6 (4 日後)・ほかの店舗の 12/6・12/12 (10 日後)
    x.invoices.push(inv("i_late", "INV-2026-9001", "tamana", 12800, "2026-12-02"), inv("i_far", "INV-2026-9002", "tamana", 12800, "2026-12-02"), inv("i_oth", "INV-2026-9003", "koshi", 12800, "2026-12-02"));
    x.payments.push(
      { id: "p_late", invoiceId: "i_late", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 12800, date: "2026-12-06" },
      { id: "p_far", invoiceId: "i_far", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 12800, date: "2026-12-12" },
      { id: "p_oth", invoiceId: "i_oth", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 12800, date: "2026-12-06" },
    );
  });
  const t = txns().find((x) => x.txnNo === "09000000000000000101");
  const m = MATCH.cashlessMatch(db());
  const v = m.views.find((x) => x.txn.id === t.id);
  eq([v.state, v.paymentCands.map((c) => [c.paymentId, c.late ?? 0])], ["candidate", [["p_late", 4]]], "同じ店舗の 3〜7 日後の入金の記録だけを候補にする (ほかの店舗・10 日後は候補にしない)");
  ok(!m.autoLinks.some((l) => l.txnId === t.id) && !m.autoRecords.some((l) => l.txnId === t.id), "自動ではひも付けない・新しい入金も作らない");
  ok(v.issues.some((x) => /4 日後/.test(x)), `理由を出す (${v.issues.join(" / ")})`);
  const up = m.unmatchedPayments.find((x) => x.payment.id === "p_late");
  ok(!up || /4 日後/.test(up.reason), "明細に決済のない入金の記録の理由も同じ");
  const r = await act(admin, () => A.linkCashlessTxn(form({ txn: t.id, payment: "p_late", returnTo: "/finance/cashless?tab=match" })));
  ok(/ひも付けました/.test(r.msg ?? ""), `人が選べばひも付ける (${r.msg ?? r.err})`);
  eq([txns().find((x) => x.id === t.id)?.paymentId, MATCH.cashlessMatch(db()).views.find((x) => x.txn.id === t.id)?.state], ["p_late", "linked"], "ひも付いた");
  // 12/1 より前の決済は数日後の記録を候補にしない (以前の売上のまま)
  const old = txns().find((x) => x.date < MODEL.CASHLESS_START && x.storeKey === tamanaKey);
  if (old) {
    const ov = MATCH.cashlessMatch(db()).views.find((x) => x.txn.id === old.id);
    ok(!ov.paymentCands.some((c) => c.late), "12/1 より前の決済には数日後の入金の記録を候補にしない");
  }
}

section("8. 送信元の確認 (なりすまし): 会社のメールサーバーの Authentication-Results で、決済会社のドメインから届いたかを確かめる");
{
  // 会社のメールサーバーが付ける結果 (架空のサーバー名・署名)。本物の PayPay の知らせ = DKIM・SPF が pass、偽のメール = dkim=none・spf=none・dmarc=fail
  const real = "mx1.xserver.jp; dkim=pass header.d=paypay-corp.co.jp header.s=sel1 header.b=abc; dkim=pass header.d=amazonses.com header.s=sel2 header.b=def; spf=pass (mx1.xserver.jp: domain of 0106@from-ap.paypay-corp.co.jp designates 192.0.2.10 as permitted sender) smtp.mailfrom=0106@from-ap.paypay-corp.co.jp";
  const fake = 'mx1.xserver.jp; dkim=none; spf=none (mx1.xserver.jp: domain of noreply@paypay.ne.jp has no SPF policy when checking 192.0.2.99) smtp.mailfrom=noreply@paypay.ne.jp; dmarc=fail reason="No valid SPF, No valid DKIM" header.from=paypay.ne.jp (policy=quarantine)';
  eq(AUTH.senderAuth([real], "info@paypay-corp.co.jp").result, "pass", "PayPay のドメインの DKIM が pass なら本物");
  eq(AUTH.senderAuth([fake], "noreply@paypay.ne.jp").result, "fail", "DMARC が fail ならなりすまし");
  eq(AUTH.senderAuth(["mx1.xserver.jp; dkim=pass header.d=example.test; spf=pass smtp.mailfrom=x@example.test"], "info@paypay-corp.co.jp").result, "fail", "ほかのドメインの署名・SPF は数えない");
  eq(AUTH.senderAuth(["mx1.xserver.jp; spf=pass smtp.mailfrom=bounce@mail.paypay-corp.co.jp"], "info@paypay-corp.co.jp").result, "pass", "差出人のサブドメインからの SPF は pass");
  eq(AUTH.senderAuth(["mx1.xserver.jp; dmarc=pass header.from=paypay-corp.co.jp"], "info@paypay-corp.co.jp").result, "pass", "DMARC が pass");
  eq(AUTH.senderAuth([], "info@paypay-corp.co.jp").result, "none", "結果がなければ確かめられない");
  eq(AUTH.senderAuth(["evil.example.test; dkim=pass header.d=paypay-corp.co.jp"], "info@paypay-corp.co.jp").result, "none", "会社のメールサーバー以外が付けた結果は使わない");
  eq(AUTH.senderAuth([fake, "mx1.xserver.jp; dkim=pass header.d=paypay.ne.jp"], "noreply@paypay.ne.jp").result, "fail", "メールの中に書いた偽の結果 (下の行) は使わない = いちばん上だけ");
  eq(AUTH.senderAuth(["mx9.example.test; dkim=pass header.d=paypay-corp.co.jp"], "info@paypay-corp.co.jp", AUTH.authservList("mx9.example.test")).result, "pass", "会社のメールサーバーの名前は設定で変えられる");
  ok(!AUTH.alignedDomain("paypay-corp.co.jp.example.test", "paypay-corp.co.jp"), "似たドメインは同じ組織にしない");
  eq(AUTH.authResultsOf([{ key: "received", line: "Received: from x" }, { key: "authentication-results", line: `Authentication-Results: ${real}` }, { key: "authentication-results", line: "Authentication-Results: other; dkim=none" }]), [real, "other; dkim=none"], "メールのヘッダーの上から順に取り出す");

  const tamanaKey = MODEL.storeKeyOf("paypay", "玉名店");
  const notice = (amount, txnNo, when) => ({
    subject: `【PayPay】取引が完了しました (取引番号：${txnNo})`,
    text: `みどり畳 玉名店\n\n端末ID 05-TestTamana001\n\n決済が完了しました\n\n${amount}円\n\n取引番号\n\n${txnNo}\n\n決済日時\n\n${when}\n`,
  });
  // 12/3 の玉名店の請求書の PayPay の入金 (同じ日・同じ金額 = 本物の知らせなら自動でひも付く)
  await store.mutate((x) => {
    const inv = (id, number, total) => ({ id, number, storeId: "tamana", customerId: `cu_${id}`, orderId: `o_${id}`, status: "paid", title: "", total, subtotal: Math.round(total / 1.1), taxAmount: total - Math.round(total / 1.1), paidAmount: total, issueDate: "2026-12-03", dueDate: "2026-12-31", items: [], createdAt: at, updatedAt: at });
    x.invoices.push(inv("i_auth1", "INV-2026-9101", 7700), inv("i_auth2", "INV-2026-9102", 9900), inv("i_auth3", "INV-2026-9103", 5500));
    x.payments.push(
      { id: "p_auth1", invoiceId: "i_auth1", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 7700, date: "2026-12-03" },
      { id: "p_auth2", invoiceId: "i_auth2", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 9900, date: "2026-12-03" },
      { id: "p_auth3", invoiceId: "i_auth3", recordedBy: admin.id, createdAt: at, method: "paypay", amount: 5500, date: "2026-12-03" },
    );
  });
  const job = (sourceKey, n, fromAddress, auth) => ({ kind: "paypay", sourceKey, receivedAt: "2026-12-03T01:10:00.000Z", fromAddress, fromName: "", ...n, links: [], files: [], auth });
  const evCount = () => EVD.evidenceDocs(db()).length;
  const imports = () => MODEL.cashlessImports(db());

  // なりすまし (fail): 取引・入金・証憑を作らない。「確かめること」に件名と理由だけ (1 回)
  const ev0 = evCount();
  const n0 = txns().length;
  const spoof = job("mail_1_301", notice(5500, "09000000000000000301", "2026年12月03日10時00分"), "noreply@paypay.ne.jp", AUTH.senderAuth([fake], "noreply@paypay.ne.jp"));
  await MAILM.intakePayPayMail(spoof);
  await MAILM.intakePayPayMail(spoof);
  const rej = imports().filter((i) => i.id === "cim_rejected_mail_1_301");
  eq([txns().length - n0, evCount() - ev0, rej.length, db().payments.find((p) => p.id === "p_auth3")?.id], [0, 0, 1, "p_auth3"], "なりすましのメールは記録しない (取込の記録は 1 回だけ)");
  ok(/なりすまし/.test(rej[0]?.files[0].problems.join(" ") ?? "") && !/https?:/.test(rej[0]?.files[0].problems.join(" ") ?? ""), `理由を出す・リンクは出さない (${rej[0]?.files[0].problems[0]})`);
  ok(!txns().some((t) => t.paymentId === "p_auth3"), "同じ金額の入金の記録にもひも付けない");

  // 確かめられない (none): 取引は記録するが、自動ではひも付けない (要確認)
  await MAILM.intakePayPayMail(job("mail_1_302", notice(9900, "09000000000000000302", "2026年12月03日10時10分"), "info@paypay-corp.co.jp", AUTH.senderAuth([], "info@paypay-corp.co.jp")));
  const tn = txns().find((t) => t.txnNo === "09000000000000000302");
  ok(tn && !tn.paymentId && MODEL.isUnsureTxn(tn) && /送信元を確かめられません/.test(tn.needsCheck ?? ""), `確かめられないメールの取引は要確認で、自動ではひも付けない (${tn?.needsCheck})`);
  const vn = MATCH.cashlessMatch(db()).views.find((x) => x.txn.id === tn.id);
  ok(vn.paymentCands.some((c) => c.paymentId === "p_auth2") && !MATCH.cashlessMatch(db()).autoLinks.some((l) => l.txnId === tn.id), "候補には出す (人が選ぶ)");

  // 本物 (pass): これまでどおり自動でひも付く
  await MAILM.intakePayPayMail(job("mail_1_303", notice(7700, "09000000000000000303", "2026年12月03日10時20分"), "info@paypay-corp.co.jp", AUTH.senderAuth([real], "info@paypay-corp.co.jp")));
  const tp = txns().find((t) => t.txnNo === "09000000000000000303");
  eq([tp?.storeKey, tp?.paymentId, MODEL.isUnsureTxn(tp)], [tamanaKey, "p_auth1", false], "送信元を確かめたメールは自動でひも付く");

  // データの手直し (paypay-mail) も同じ確かめ: Authentication-Results を送る
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = async (mails, apply) => {
    const res = await route.POST(new Request(`http://test.local/api/cron/data-fix?task=paypay-mail${apply ? "&apply=1" : ""}`, { method: "POST", headers: { authorization: "Bearer test-cron-paypay-payout", "content-type": "application/json" }, body: JSON.stringify({ mails }) }));
    return { status: res.status, json: await res.json() };
  };
  const fm = { sourceKey: "mail_1_304", receivedAt: "2026-12-03T02:00:00.000Z", fromAddress: "noreply@paypay.ne.jp", ...notice(4400, "09000000000000000304", "2026年12月03日11時00分"), authenticationResults: fake };
  const nm = { sourceKey: "mail_1_305", receivedAt: "2026-12-03T02:10:00.000Z", fromAddress: "info@paypay-corp.co.jp", ...notice(3300, "09000000000000000305", "2026年12月03日11時10分") };
  const dry = await call([fm, nm], false);
  eq([dry.status, dry.json.plan.map((p) => p.auth?.result)], [200, ["fail", "none"]], "確認で送信元の確認の結果を出す (送らなければ確かめられない)");
  const done = await call([fm, nm], true);
  eq([done.json.added, txns().some((t) => t.txnNo === "09000000000000000304"), MODEL.isUnsureTxn(txns().find((t) => t.txnNo === "09000000000000000305"))], [1, false, true], "なりすましは取り込まない・確かめられないメールは要確認で取り込む");
}

section("9. タイムズペイのお知らせのメール (差出人 noreply@timespay.jp。証憑に保存するだけ)");
{
  const like = (subject, fromAddress = "noreply@timespay.jp") => ({ fromAddress, fromName: "タイムズペイ", subject, text: "", fileNames: [], bulk: false });
  ok(MP.isTimesPayMailLike(like("【タイムズペイ】お振込みのお知らせ")), "振込のお知らせ");
  ok(MP.isTimesPayMailLike(like("ご利用明細発行のお知らせ", "info@mail.timespay.jp")), "明細のお知らせ (サブドメイン)");
  ok(!MP.isTimesPayMailLike(like("【タイムズペイ】キャンペーンのご案内")), "キャンペーンは除く");
  ok(!MP.isTimesPayMailLike(like("パスワード変更のお知らせ")), "管理画面の操作のお知らせは除く");
  ok(!MP.isTimesPayMailLike(like("お振込みのお知らせ", "noreply@timespay.jp.example.test")), "似たドメインは除く");
  ok(!MP.isPayPayMailLike(like("お振込みのお知らせ")), "PayPay の知らせにはしない");

  const realTp = "mx1.xserver.jp; dkim=pass header.d=timespay.jp header.s=s1 header.b=x; spf=pass smtp.mailfrom=noreply@timespay.jp";
  const tjob = (sourceKey, authLine, files = []) => ({ kind: "timespay", sourceKey, receivedAt: "2026-12-15T23:00:00.000Z", fromAddress: "noreply@timespay.jp", fromName: "タイムズペイ", subject: "【タイムズペイ】お振込みのお知らせ", text: "お振込みのお知らせです。", links: [], files, auth: AUTH.senderAuth(authLine ? [authLine] : [], "noreply@timespay.jp") });
  const ev0 = EVD.evidenceDocs(db()).length;
  const n0 = txns().length;
  const file = { name: "振込明細.csv", bytes: Buffer.from("お振込日,支払金額\n2026/12/16,1000\n") };
  await MAILM.intakeTimesPayMail(tjob("mail_1_401", realTp, [file]));
  await MAILM.intakeTimesPayMail(tjob("mail_1_401", realTp, [file]));
  const ev = EVD.evidenceDocs(db()).filter((d) => d.sourceRef === "mail:mail_1_401");
  eq([ev.length, ev[0]?.kind, ev[0]?.counterparty, ev[0]?.files.length, txns().length - n0], [1, "settlement_statement", "タイムズペイ", 2, 0], "証憑 (決済会社の明細) にメールと添付を保存し、取引は作らない・同じメールは 1 回");
  const imp1 = MODEL.cashlessImports(db()).find((i) => i.files[0]?.evidenceId === ev[0]?.id);
  ok(imp1 && imp1.files[0].problems.some((x) => /「取込」で取り込んで/.test(x)), "「確かめること」で明細の取り込みを案内");
  const spoof = "mx1.xserver.jp; dkim=none; spf=fail smtp.mailfrom=noreply@timespay.jp; dmarc=fail header.from=timespay.jp";
  await MAILM.intakeTimesPayMail(tjob("mail_1_402", spoof));
  eq([EVD.evidenceDocs(db()).length - ev0, MODEL.cashlessImports(db()).filter((i) => i.id === "cim_rejected_mail_1_402").length], [1, 1], "なりすましのタイムズペイのメールは保存しない");
  await MAILM.intakeTimesPayMail(tjob("mail_1_403", ""));
  const ev3 = EVD.evidenceDocs(db()).find((d) => d.sourceRef === "mail:mail_1_403");
  ok(ev3 && /送信元を確かめられません/.test(ev3.note ?? ""), "確かめられないメールは注記つきで保存");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
