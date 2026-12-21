/**
 * お客様のご連絡 2026-12-05 (支払の管理・請求書の受け取り方・Amazon とカードの照合) のテスト
 *   node scripts/tests/finance/payables-1205.test.mjs   (npm run test:finance)
 * 1. 銀行の受取人マスタ → 仕入先の振込先の口座 (空の項目だけ)・手数料の負担の確認・依頼人マスタ
 * 2. 毎月定額の支払 (請求書なし)・支払条件の既定 (月末締め・翌月末払い)
 * 3. 請求書の受け取り方 (送ってくるアドレス・取得するページ) と、届いたメールの仕入先
 * 4. 初めの設定 (定額・口座振替の支払先・定期の支払・受け取り方。何度でも同じ)
 * 5. Amazon の購入データと利用明細の照合・品目ごとの 科目・税率・インボイス・店舗
 * 6. 税理士事務所への「会社のカードの購入明細」
 * 7. 開発担当用の手直し (/api/cron/data-fix?task=payee-master・payables-setup)
 * データはこのファイルの中の架空の記録だけ (会社名・口座・アドレス・注文番号はすべて作ったもの)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-pay1205-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "pay1205-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-pay1205",
  CRON_SECRET: "test-cron-pay1205",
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
const NOW = "2031-12-05T09:00:00.000Z";
const sup = (id, name, extra = {}) => ({ id, name, category: "未分類", kind: "supplier", active: true, payMethod: "bulk_transfer", ...extra });

/* ================================================================== */
section("1. 銀行の受取人マスタ");
const PM = await imp("lib/payables/payee-master.ts");
const PAYEE_TEXT = [
  "                     受取人カナ名称           金融機関       預金種目         口座番号      振込指定区分   手数料区分     コード１         コード２       グループ指定",
  "          ｶ)ﾐﾎﾝｼﾖｳﾃﾝ             9990 ﾃｽﾄ          普通預金          1234567   電信振込     先方負担    0000000011   0000000012   00000001",
  "      1",
  "                    株式会社見本商店           101 ﾎﾝﾃﾝ",
  "          ﾚｲｼﾞﾅｲｿｳ               9990 ﾃｽﾄ          当座預金          7654321   電信振込     当方負担                              00000001",
  "      2",
  "                    例示内装           102 ｷﾀ",
  "          ｶ)ｲﾁｼﾞﾖｳﾔ              9990 ﾃｽﾄ          普通預金          1111111   電信振込     当方負担                              00000001",
  "      3",
  "                               103 ﾐﾅﾐ",
].join("\n");
{
  const r = PM.readPayeeMaster(PAYEE_TEXT);
  eq([r.rows.length, r.rows[0].kana, r.rows[0].bankCode, r.rows[0].branchCode, r.rows[0].feeBearer, r.rows[1].type], [3, "ｶ)ﾐﾎﾝｼﾖｳﾃﾝ", "9990", "101", "theirs", "2"], "3 件を読む (口座の種類・手数料区分)");
  const suppliers = [sup("s1", "見本商店", { payProfile: { code: "11", feeBearer: "ours" } }), sup("s2", "例示内装", { payProfile: { bank: { bankCode: "0001", branchCode: "001", type: "1", number: "0000001", holder: "ﾚｲｼﾞﾅｲｿｳ" } } }), sup("s3", "登録のない商店")];
  const plan = PM.planPayeeMaster(suppliers, r.rows, {});
  const act = Object.fromEntries(plan.suppliers.map((s) => [s.name, s.action]));
  eq([act["見本商店"], act["例示内装"], act["登録のない商店"], plan.own], ["fill", "differs", "none", 1], "名前で対応・登録済みの口座は変えない・自社の口座は数えない");
  const changed = PM.applyPayeeMaster(suppliers, plan, NOW);
  eq([changed.find((c) => c.supplier.id === "s1")?.fills.includes("口座"), suppliers[0].payProfile.bank.number, suppliers[0].payProfile.feeBearer, suppliers[0].payProfile.bankFeeBearer, suppliers[1].payProfile.bank.number, Boolean(changed.find((c) => c.supplier.id === "s2")?.fills.includes("口座"))], [true, "1234567", "ours", "theirs", "0000001", false], "空の口座だけ入れる・手数料の負担は人の値のまま・銀行の区分を写す");
  const checks = PM.feeChecks(suppliers);
  eq(checks.map((c) => [c.name, c.reason]), [["見本商店", "differs"], ["登録のない商店", "no_bank"]], "手数料の負担が銀行と違う・口座がない仕入先を出す");
  const s = PM.senderFromInput({ clientCode: "0000000001", clientName: "ｶ)ﾐﾎﾝ", bankCode: "9990", branchCode: "101", type: "1", number: "1234567" });
  eq([s.clientCode, s.type, s.codeKind], ["0000000001", "1", "0"], "依頼人マスタの値 → 振込元");
}

/* ================================================================== */
section("2. 毎月定額の支払・支払条件の既定");
{
  const F = await imp("lib/payables/fixed-lines.ts");
  const accounts = ["諸会費", "租税公課", "雑費"];
  const stores = [{ id: "hq", name: "本部・ショールーム", shortName: "本部" }, { id: "koshi", name: "合志店", shortName: "合志" }];
  const p = F.parseFixedLines("一般賦課金, 35,000, 諸会費\n固定資産税, 4676円, 租税公課, 合志\nだめな行, abc, 雑費", accounts, stores);
  eq([p.lines.length, p.lines[0].amount, p.lines[1].storeId, p.bad], [2, 35000, "koshi", ["だめな行, abc, 雑費"]], "1 行 1 件を読む (金額のカンマ・円・店舗の略称)");
  const s = sup("s9", "見本組合", { payProfile: { fixedLines: p.lines } });
  const d = F.fixedDraft(s, "2031-11", "hq");
  eq([d.invoiceDate, d.supplierInvoiceNo, d.amount, d.splits.length], ["2031-11-30", "定額-2031-11", 39676, 2], "登録の初期値: 月末の請求日・番号・合計・店舗 × 科目の内訳");
  const rows = F.fixedRows({ suppliers: [s], purchases: [{ id: "p1", supplierId: "s9", supplierInvoiceNo: "定額-2031-11", status: "received", amount: 39676 }] }, "2031-11");
  ok(rows[0].purchase?.id === "p1", "登録済みは請求書番号で分かる");
  const SU = await imp("lib/suppliers.ts");
  eq(SU.supplierTermsOrDefault({ id: "x", name: "x", category: "" }), { closingDay: 31, payMonthOffset: 1, payDay: 31 }, "支払条件のない仕入先は 月末締め・翌月末払い");
}

/* ================================================================== */
section("3. 請求書の受け取り方");
const SE = await imp("lib/bills/senders.ts");
{
  eq([SE.normSender(" Bill@Example.CO.JP "), SE.normSender("example.co.jp"), SE.normSender("＠example.co.jp"), SE.normSender("not an address")], ["bill@example.co.jp", "@example.co.jp", "@example.co.jp", undefined], "アドレス・ドメインをそろえる");
  const ps = SE.parseSenders("a@example.co.jp\n@sample.example, a@example.co.jp\nだめ");
  eq([ps.senders, ps.bad], [["a@example.co.jp", "@sample.example"], ["だめ"]], "欄の文字を読む (同じものは 1 つ)");
  const list = [sup("m1", "見本商店", { email: "office@mihon.example" }), sup("m2", "例示内装", { payProfile: { billSenders: ["invoice@billing-service.example", "@reiji.example"] } }), sup("m3", "架空印刷", { payProfile: { billSenders: ["invoice@billing-service.example"] } })];
  eq(SE.supplierBySender(list, "office@mihon.example")?.supplier.id, "m1", "仕入先のメール");
  eq([SE.supplierBySender(list, "keiri@reiji.example")?.supplier.id, SE.supplierBySender(list, "keiri@reiji.example")?.by], ["m2", "sender_domain"], "登録したドメイン");
  eq(SE.supplierBySender(list, "invoice@billing-service.example"), undefined, "2 社に登録した共通のアドレスでは決めない");
  eq([SE.cleanBillUrl("https://download.example/order/1"), SE.cleanBillUrl("javascript:alert(1)"), SE.cleanBillUrl("https://user:pw@download.example/")], ["https://download.example/order/1", undefined, undefined], "取得するページは http(s) だけ・ログイン情報入りは断る");
  const MK = await imp("lib/bills/mail-kind.ts");
  const mail = (from, files) => ({ fromAddress: from, subject: "11月分", text: "よろしくお願いします", fileNames: files, bulk: false });
  eq([MK.billMailKind(mail("keiri@reiji.example", ["doc.pdf"]), list), MK.billMailKind(mail("someone@other.example", ["doc.pdf"]), list)], ["bill", undefined], "登録した送信元からの言葉のない PDF は請求書");
  const IB = await imp("lib/bills/inbox.ts");
  const m = IB.matchSupplier({ suppliers: list, settings: [] }, { fromAddress: "keiri@reiji.example" });
  eq([m.supplierId, m.by], ["m2", "bill_sender"], "受信箱の仕入先も登録した送信元で決まる");
  const BS = await imp("lib/payables/bill-sources.ts");
  const r = BS.billSourceRows([sup("w1", "見本ウェブ", { payProfile: { via: "zac" } }), sup("w2", "見本メール", { payProfile: { via: "email" } }), sup("w3", "見本ビル", { payProfile: { via: "billone" } }), sup("w4", "未設定商店")]);
  eq(r.rows.map((x) => [x.supplier.name, x.issues]), [["見本メール", ["no_sender"]], ["見本ビル", []], ["見本ウェブ", ["no_url"]]], "足りない設定 (メールのアドレス・Web の取得先)");
  eq(r.unset.map((s) => s.name), ["未設定商店"], "受け取り方が未設定の仕入先");

  // 2026-12-06: 「+」のサブアドレス (やりとりごとに番号が変わる) と、Web の請求書の送信元からの利用料金のお知らせ
  const plus = [sup("p1", "見本不動産", { payProfile: { via: "email", billSenders: ["landlord+thread111@parking.example"] } }), sup("p2", "例示駐車場", { payProfile: { via: "email", billSenders: ["other@parking.example"] } })];
  eq([SE.baseAddress("landlord+thread222@parking.example"), SE.baseAddress("plain@parking.example"), SE.baseAddress("+x@parking.example")], ["landlord@parking.example", "plain@parking.example", "+x@parking.example"], "「+」から後ろを外す (先頭の「+」は外さない)");
  eq([SE.supplierBySender(plus, "landlord+thread222@parking.example")?.supplier.id, SE.supplierBySender(plus, "landlord+thread222@parking.example")?.by, SE.supplierBySender(plus, "landlord@parking.example")?.supplier.id], ["p1", "sender", "p1"], "番号の違う「+thread…」も同じ送信元");
  eq([SE.supplierBySender(plus, "stranger+thread111@parking.example"), SE.supplierBySender(plus, "stranger@parking.example")], [undefined, undefined], "同じサービスのドメインのほかの人には広げない");
  const twin = [...plus, sup("p3", "架空不動産", { payProfile: { billSenders: ["landlord+thread999@parking.example"] } })];
  eq(SE.supplierBySender(twin, "landlord+thread222@parking.example"), undefined, "「+」の前が同じアドレスを 2 社に登録していれば決めない");
  const web = [sup("t1", "見本通信", { payProfile: { via: "web", billSenders: ["mypage@bill.tsushin.example"] } }), sup("t2", "見本カード", { payProfile: { via: "web", billSenders: ["info@card.example"] } }), sup("t3", "見本メール商店", { payProfile: { via: "email", billSenders: ["info@mail-shop.example"] } }), sup("t4", "見本協力", { kind: "partner", payProfile: { via: "web", billSenders: ["info@partner.example"] } })];
  const notice = (from, subject, text) => ({ fromAddress: from, subject, text, fileNames: [], bulk: true });
  eq(MK.billMailKind(notice("info@card.example", "ご利用代金確定のお知らせ", "今月のご利用代金が確定しました。会員サイトにログインしてご確認ください。"), web), "bill_notice", "登録した Web の送信元からの利用代金のお知らせ (「請求」と書いていない)");
  eq(MK.billMailKind(notice("mypage@bill.tsushin.example", "ご利用料金のご案内", "ご利用料金は My Page でご確認いただけます。https://bill.tsushin.example/"), web), "bill_notice", "利用料金のお知らせ (リンクつき)");
  eq([MK.billMailKind(notice("info@card.example", "ご利用代金確定のお知らせ", "今月のご利用代金が確定しました。"), web), MK.billMailKind(notice("info@card.example", "年末年始の営業のご案内", "営業日のご案内です。https://card.example/"), web)], [undefined, undefined], "リンク・ログインの案内がない / 料金・代金の言葉がないお知らせはそのまま");
  eq([MK.billMailKind(notice("info@mail-shop.example", "ご利用代金のお知らせ", "サイトでご確認ください"), web), MK.billMailKind(notice("info@partner.example", "ご利用代金のお知らせ", "サイトでご確認ください"), web), MK.billMailKind(notice("info@unknown.example", "ご利用代金確定のお知らせ", "会員サイトにログインしてご確認ください"), web)], [undefined, undefined, undefined], "受け取り方がメールの仕入先・協力業者・登録のない送信元には使わない");
  const orico = (subject, text, from = "mail@s.onet.orico.co.jp") => ({ fromAddress: from, fromName: "オリコWeb明細サービス 『 Orico My BtoB 』", subject, text, fileNames: [], bulk: true });
  eq(MK.billMailKind(orico("【オリコ】 Web明細サービス 『 Orico My BtoB 』 お支払い案内書発行のお知らせ", "お支払い案内書を発行しました。ログインしてご確認ください。https://www.orico.co.jp/mybtob/"), []), "bill_notice", "Orico My BtoB のお支払い案内書 (仕入先の登録がなくても・「請求」と書かない)");
  eq(MK.billService(orico("ご利用代金明細のご案内", ""))?.name, "Orico My BtoB", "サービスの名前は Orico My BtoB");
  eq(MK.noticeSenderTrust({ fromAddress: "mail@s.onet.orico.co.jp" }), "service", "orico.co.jp の差出人はサービスのお知らせ (リンクを開ける)");
  eq([MK.billMailKind(orico("【オリコ】 Web明細サービス 『 Orico My BtoB 』 本登録のお願い", "本登録を完了してください。ご請求の確認にご利用いただけます。https://www.orico.co.jp/"), []), MK.billMailKind(orico("【オリコ】 Web明細サービス 『 Orico My BtoB 』 ID/パスワード変更完了のご案内", "ID・パスワードを変更しました。https://www.orico.co.jp/"), [])], [undefined, undefined], "会員サイトの本登録・ID とパスワードのお知らせは請求書のお知らせにしない");
  eq(MK.billMailKind(orico("ご利用明細更新のお知らせ", "ご利用代金はログインしてご確認ください。https://bridge.example.store/x", "chaos@ggiyhj.asia"), []), undefined, "オリコを名乗るほかのドメインからのメールはお知らせにしない");
  eq(MK.billMailKind(notice("billing@zac.example", "請求書送付のご案内 (パスワードは別送)", "請求書を送付しました。https://zac.example/"), web), "bill_notice", "件名に「請求」があればパスワードの言葉があってもお知らせ");
  eq(MK.billMailKind(notice("info@card.example", "キャンペーンのご案内", "ご利用代金がお得に。会員サイトへ"), web), undefined, "キャンペーン・メールマガジンの件名は除く");
}

/* ================================================================== */
section("4. 初めの設定 (payables-setup)");
const PS = await imp("lib/payables/payables-setup.ts");
const SETUP_SPEC = {
  fixed: [{ supplier: "91", lines: [{ label: "一般賦課金", amount: 35000, account: "諸会費" }, { label: "固定資産税", amount: 4676, account: "租税公課" }] }],
  suppliers: [{ name: "見本運送", payMethod: "debit", bookAs: "expense", via: "email" }],
  recurring: [{ key: "mihon-unso", name: "見本運送 (口座振替)", supplier: "見本運送", storeId: "hq", account: "運賃", day: 26, from: "2031-12" }],
  sources: [
    { supplier: "見本運送", via: "email", senders: ["@unso.example"] },
    { supplier: "91", via: "email", viaNote: "警備・ガスは別の請求書" },
    { supplier: "見本ウェブ帳票", via: "web", url: "https://download.example/order/1", viaNote: "Web 経由" },
  ],
};
{
  const db = { suppliers: [sup("k91", "見本組合", { payProfile: { code: "91" } }), sup("kw", "見本ウェブ帳票", { payProfile: { via: "mail" } })], settings: [], stores: [{ id: "hq", name: "本部" }] };
  const accounts = ["諸会費", "租税公課", "運賃"];
  const plan = PS.planPayablesSetup(db, SETUP_SPEC, accounts);
  eq([plan.problems, plan.fixed[0].action, plan.suppliers[0].action, plan.recurring[0].action, plan.sources.map((x) => x.fills.join("・"))], [[], "set", "create", "create", ["受け取り方・送ってくるアドレス", "受け取り方・受け取り方のメモ", "受け取り方のメモ・取得するページ"]], "計画: 定額・支払先の登録・定期の支払・受け取り方 (人が選んだ受け取り方は変えない)");
  let n = 0;
  const w = PS.applyPayablesSetup(db, SETUP_SPEC, plan, () => `new${++n}`, "u", NOW);
  const unso = db.suppliers.find((s) => s.name === "見本運送");
  eq([w.created.length, w.fixed.length, w.recurring.length, w.sources.length, unso.payProfile.billSenders, unso.closingDay, unso.payMonthOffset], [1, 1, 1, 3, ["@unso.example"], 31, 1], "書き込み (新しい支払先は月末締め・翌月末払い)");
  eq([db.suppliers.find((s) => s.id === "kw").payProfile.via, db.suppliers.find((s) => s.id === "kw").payProfile.billUrl], ["mail", "https://download.example/order/1"], "空の項目だけ入れる");
  const again = PS.planPayablesSetup(db, SETUP_SPEC, accounts);
  eq([again.fixed[0].action, again.suppliers[0].action, again.recurring[0].action, again.sources.every((x) => x.action === "same")], ["same", "same", "same", true], "2 回目は何もしない");
  const bad = PS.planPayablesSetup(db, { sources: [{ supplier: "ない仕入先", via: "web" }], recurring: [{ key: "X", name: "x", storeId: "nowhere", account: "なし", day: 40, from: "2031" }] }, accounts);
  ok(bad.problems.length >= 5, "読めない値は断る");
}

/* ================================================================== */
section("5. Amazon の購入データと利用明細の照合");
const AZ = await imp("lib/company-card/amazon.ts");
{
  const table = {
    rows: [
      ["注文日", "注文番号", "商品名", "ASIN", "数量", "商品の小計(税込)", "注文の合計(税込)", "税率", "出品者名", "適格請求書発行事業者登録番号", "支払い日", "支払い金額", "注文状況"],
      ["2031/11/03", "900-0000001-0000001", "見本のコピー用紙 A4 500枚×5冊", "B000000001", "1", "3,300", "4,380", "10%", "Amazon.co.jp", "", "2031/11/04", "3,300", "発送済み"],
      ["2031/11/03", "900-0000001-0000001", "見本の天然水 2L×9本", "B000000002", "1", "1,080", "4,380", "8%", "見本ストア", "T0000000000001", "2031/11/06", "1,080", "発送済み"],
      ["2031/11/10", "900-0000002-0000002", "見本の養生テープ", "B000000003", "2", "1,200", "1,200", "10%", "架空マーケット", "", "", "", "発送済み"],
      ["2031/11/11", "900-0000003-0000003", "見本の軍手 12双", "B000000004", "1", "800", "800", "10%", "Amazon.co.jp", "", "", "", "発送済み"],
      ["2031/11/12", "900-0000004-0000004", "見本の取り消した商品", "B000000005", "1", "500", "500", "10%", "Amazon.co.jp", "", "", "", "キャンセル済み"],
      ["2031/11/20", "900-0000005-0000005", "見本の脚立", "B000000006", "1", "9,800", "9,800", "10%", "Amazon.co.jp", "", "", "", "発送済み"],
    ],
  };
  const r = AZ.parseAmazonOrders([table]);
  eq([r.orders.length, r.errors.length], [4, 1], "注文ごとにまとめる (キャンセルは除く)");
  const o1 = r.orders.find((o) => o.id === "900-0000001-0000001");
  eq([o1.total, o1.charges, o1.items.map((i) => [i.amount, i.taxRate ?? null, i.nonInvoice ?? null])], [4380, [{ date: "2031-11-04", amount: 3300 }, { date: "2031-11-06", amount: 1080 }], [[3300, 10, false], [1080, 8, false]]], "注文の合計・発送ごとの請求・税率・インボイスの有無 (Amazon の販売・登録番号あり)");
  eq(r.orders.find((o) => o.id === "900-0000002-0000002").items[0].nonInvoice, true, "登録番号のない出品者は非インボイス");

  const orders = r.orders.map((o) => ({ ...o, importedAt: NOW, importedBy: "u" }));
  const L = (id, date, amount, merchant = "AMAZON.CO.JP") => ({ id, date, amount, merchant, status: "open", importedAt: NOW, importedBy: "u" });
  const lines = [L("c1", "2031-11-05", 3300), L("c2", "2031-11-08", 1080), L("c3", "2031-11-12", 2000), L("c4", "2031-11-21", 4900), L("c5", "2031-11-22", 4900), L("c6", "2031-11-05", 3300, "見本スーパー")];
  const matches = AZ.matchAmazon(lines, AZ.openCharges(orders, []));
  const by = Object.fromEntries(matches.map((m) => [m.lineId, m]));
  eq([by.c1?.how, by.c2?.how, by.c3?.how, by.c4?.how, by.c5?.how, by.c6], ["one", "one", "orders", "split", "split", undefined], "1 回の請求 = 1 行・何回かの請求の合計 = 1 行・1 回の請求を分けた行・Amazon でない行は照合しない");
  eq(by.c3.covers.map((c) => [c.orderId, c.amount]).sort(), [["900-0000002-0000002", 1200], ["900-0000003-0000003", 800]], "何回かの請求の内訳");

  const learned = new Map();
  const byId = new Map(orders.map((o) => [o.id, o]));
  const p2 = AZ.proposeLine(lines[1], by.c2, byId, learned, { storeId: "hq" });
  eq([p2.approx, p2.items.length, p2.items[0].name, p2.items[0].reduced, p2.items[0].account, p2.items[0].unsure], [false, 1, "見本の天然水 2L×9本", true, "福利厚生費", ["account"]], "請求の額にちょうどなる商品 (天然水 = 8%・福利厚生費の目安)");
  const p4 = AZ.proposeLine(lines[3], by.c4, byId, learned, { storeId: "hq" });
  eq([p4.approx, p4.items[0].amount], [true, 4900], "請求を分けた行は金額の割合");
  eq(AZ.apportion(1000, [1, 1, 1]), [334, 333, 333], "按分の合計は必ず一致");

  // 前に決めた内容を次の候補に
  const done = [{ status: "registered", handledAt: NOW, items: [{ name: "見本のコピー用紙 A4 500枚×5冊", asin: "B000000001", amount: 3300, account: "消耗品費", storeId: "koshi", nonInvoice: false }] }];
  const p1 = AZ.proposeLine(lines[0], by.c1, byId, AZ.learnedItems(done), { storeId: "hq" });
  eq([p1.items[0].storeId, p1.items[0].account, p1.items[0].unsure], ["koshi", "消耗品費", []], "同じ商品 (ASIN) は前に決めた店舗・科目");

  // 登録済みの行が払った分は、ほかの行に使わない
  const left = AZ.openCharges(orders, [{ status: "registered", amazonCovers: [{ orderId: "900-0000001-0000001", amount: 3300 }] }]);
  ok(!left.some((c) => c.orderId === "900-0000001-0000001" && c.amount === 3300) && left.some((c) => c.orderId === "900-0000001-0000001" && c.amount === 1080), "登録済みの行が払った請求を差し引く");
  const g = AZ.groupItems([{ name: "a", amount: 100, account: "消耗品費", storeId: "hq" }, { name: "b", amount: 200, account: "消耗品費", storeId: "hq" }, { name: "c", amount: 50, account: "福利厚生費", storeId: "hq", reduced: true }]);
  eq(g.map((x) => [x.account, x.amount, Boolean(x.reduced), x.names.length]), [["消耗品費", 300, false, 2], ["福利厚生費", 50, true, 1]], "店舗 × 科目 × 税率 × インボイスで経費 1 件ずつ");

  // 記録 (同じ注文は置き換え・同じ内容は数えない)
  const settings = [];
  eq(AZ.putAmazonOrders({ settings }, orders, "u", NOW), { added: 4, replaced: 0, same: 0 }, "注文を記録");
  eq(AZ.putAmazonOrders({ settings }, [{ ...orders[0] }, { ...orders[1], total: orders[1].total + 1 }], "u", NOW), { added: 0, replaced: 1, same: 1 }, "同じ注文は置き換え・同じ内容は書かない");
  eq(AZ.amazonOrders({ settings }).length, 4, "読み出し");
}

/* ================================================================== */
section("6. 会社のカードの購入明細 (税理士事務所へ)");
{
  const J = await imp("lib/company-card/journal.ts");
  const settings = [{ id: "ccard_lines:2031-11", value: { list: [
    { id: "a", date: "2031-11-05", merchant: "AMAZON.CO.JP", amount: 4380, status: "registered", expenseIds: ["e1", "e2"], items: [{ name: "見本の用紙", amount: 3300, account: "消耗品費", storeId: "koshi" }, { name: "見本の水", amount: 1080, account: "福利厚生費", storeId: "koshi", reduced: true, nonInvoice: true }] },
    { id: "b", date: "2031-11-07", merchant: "見本スーパー", amount: 990, status: "open" },
  ] } }];
  const expenses = [{ id: "e1", number: "EXP-1", amount: 3300, taxAmount: 300 }, { id: "e2", number: "EXP-2", amount: 1080, taxAmount: 80 }];
  const rows = J.cardPurchaseRows({ settings, expenses }, "2031-11");
  eq(rows.map((r) => [r.name, r.account, r.reduced, r.nonInvoice, r.amount]), [["見本の用紙", "消耗品費", false, false, 3300], ["見本の水", "福利厚生費", true, true, 1080], ["(振り分け待ち)", "", false, false, 990]], "品目ごとの科目・税率・非インボイス (振り分け待ちも出す)");
  eq(J.cardPurchaseRows({ settings, expenses }, "2031-11", (s) => s !== "koshi").length, 1, "見られない店舗の行は出さない");
}

/* ================================================================== */
section("7. 開発担当用の手直し (/api/cron/data-fix)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = (task, qs, body) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=${task}${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-pay1205", "content-type": "application/json" }, body: JSON.stringify(body) }));
  await store.mutate((db) => {
    db.suppliers.push(sup("t1", "見本商店"), sup("t91", "見本組合", { payProfile: { code: "91" } }));
  });
  let j = await (await call("payee-master", "", { text: PAYEE_TEXT, sender: { clientCode: "0000000001", clientName: "ｶ)ﾐﾎﾝ", bankCode: "9990", branchCode: "101", type: "1", number: "1234567" } })).json();
  ok(j.applied === false && j.fill?.some((x) => x.name === "見本商店"), "受取人マスタ: 確認だけ");
  ok(!store.getDb().suppliers.find((s) => s.id === "t1").payProfile?.bank, "確認では書き込まない");
  j = await (await call("payee-master", "&apply=1", { text: PAYEE_TEXT, sender: { clientCode: "0000000001", clientName: "ｶ)ﾐﾎﾝ", bankCode: "9990", branchCode: "101", type: "1", number: "1234567" } })).json();
  eq([j.applied, store.getDb().suppliers.find((s) => s.id === "t1").payProfile?.bank?.number], [true, "1234567"], "受取人マスタ: 書き込み");
  ok(store.getDb().settings.some((s) => s.id === "bulk_transfer_sender"), "振込元 (依頼人マスタ)");
  const spec = { fixed: SETUP_SPEC.fixed, suppliers: SETUP_SPEC.suppliers, sources: SETUP_SPEC.sources.slice(0, 2) };
  j = await (await call("payables-setup", "", spec)).json();
  eq([j.applied, j.problems], [false, []], "初めの設定: 確認だけ");
  j = await (await call("payables-setup", "&apply=1", spec)).json();
  eq([j.applied, j.result.created, j.result.fixed, j.result.sources], [true, 1, 1, 2], "初めの設定: 書き込み");
  ok(store.getDb().auditLogs.some((a) => a.entity === "supplier" && /請求書の受け取り方/.test(a.summary)), "変更履歴");
  j = await (await call("payables-setup", "&apply=1", spec)).json();
  eq([j.result.created, j.result.fixed, j.result.sources], [0, 0, 0], "2 回目は何もしない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
