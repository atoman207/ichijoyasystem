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

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
