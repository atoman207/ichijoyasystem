/**
 * 経理の第 3 段階: 仕入先の請求書の受信箱 (src/lib/bills/) のテスト
 *   node scripts/tests/finance/bills.test.mjs   (npm run test:finance)
 * メールの見分け方・お知らせの読み取り・PDF の分け方・取り込み (同じものを 2 回入れない・証憑)・仕入先の照合・二重の注意・
 * 振り分けの覚え・到着チェック・AI のキーがないときの読み取り・画面の操作
 * データはこのファイルの中の架空の記録だけ (会社名・番号・アドレスはすべて作ったもの)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bills-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bills-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bills",
  CRON_SECRET: "test-cron-bills",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "next/server": path.join(root, "node_modules/next/server.js"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
const imp = (p) => jiti.import(path.join(root, "src", p));
const req = createRequire(path.join(root, "package.json"));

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
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const KIND = await imp("lib/bills/mail-kind.ts");
const MAIL = await imp("lib/bills/mail.ts");
const SPLIT = await imp("lib/bills/split.ts");
const INBOX = await imp("lib/bills/inbox.ts");
const LEARN = await imp("lib/bills/learn.ts");
const INTAKE = await imp("lib/bills/intake.ts");
const ARR = await imp("lib/payables/arrival.ts");
const MC = await imp("lib/accountant/month-close.ts");
const EV = await imp("lib/evidence/evidence.ts");
const EVS = await imp("lib/evidence/store.ts");
const STORAGE = await imp("lib/storage.ts");
const PROVIDER = await imp("lib/ai/provider.ts");
const A_BILL = await imp("lib/actions/bill-inbox.ts");
const A_PUR = await imp("lib/actions/purchases.ts");
const AUTH = await imp("lib/inbound/mail-auth.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const REG1 = "T9000000000011";
const sup = (id, name, email, o = {}) => ({ id, name, email, category: "材料", paymentTerms: "月末締め 翌月末払い", closingDay: 31, kind: "supplier", active: true, createdAt: at, updatedAt: at, ...o });
const SUPPLIERS = [
  sup("s1", "みなと建材株式会社", "keiri@minato-kenzai.example", { registrationNumber: REG1, payProfile: { cycle: "monthly" } }),
  sup("s2", "ひかり資材有限会社", "info@hikari-shizai.example", { payProfile: { cycle: "monthly" } }),
  sup("s3", "株式会社みなと設備", "a@minato-setsubi.example"),
  sup("s4", "かわせ木材", "kawase.mokuzai@gmail.com"),
  sup("s5", "つばさ内装", "tsubasa@tsubasa-naisou.example", { kind: "partner" }),
  sup("s6", "おわった商事", "end@owatta.example", { active: false }),
];
const pur = (id, supplierId, storeId, invoiceDate, amount, o = {}) => ({ id, number: `AP-${id}`, supplierId, storeId, invoiceDate, dueDate: invoiceDate, amount, taxAmount: Math.floor(amount - amount / 1.1), account: "仕入高", status: "received", source: "manual", registeredBy: "u_admin", createdAt: `${invoiceDate}T01:00:00.000Z`, updatedAt: at, ...o });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, office, mgr, staff];
  db.suppliers = SUPPLIERS.map((s) => ({ ...s }));
  db.purchases = [
    pur("p1", "s1", "tamana", "2030-12-20", 5500, { account: "畳材料" }),
    pur("p2", "s1", "koshi", "2031-01-25", 8800, { account: "襖材料", items: [{ name: "襖紙 のぞみ", qty: 2, unit: "本", unitPrice: 4000, amount: 8000 }] }),
    pur("p3", "s2", "koshi", "2031-01-20", 10000, { splits: [{ storeId: "koshi", account: "仕入高", amount: 6000 }, { storeId: "tamana", account: "仕入高", amount: 4000 }] }),
    pur("ap_open_x1", "s3", "nishi", "2031-01-31", 3000),
  ];
  return db;
}

/* ---------------- 架空の請求書の PDF (日本語の文字つき・ページごとに 1 通) ---------------- */
const { PDFDocument, rgb } = req("pdf-lib");
const fontkit = req("@pdf-lib/fontkit");
const fontBytes = fs.readFileSync(path.join(root, "src/assets/fonts/NotoSansJP-Regular.ttf"));
async function makePdf(pages) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(fontBytes, { subset: true });
  for (const lines of pages) {
    const page = doc.addPage([595, 842]);
    lines.forEach((t, i) => page.drawText(t, { x: 60, y: 780 - i * 28, size: 14, font, color: rgb(0, 0, 0) }));
  }
  return Buffer.from(await doc.save());
}
/** 1x1 の PNG (写真の請求書の代わり) */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

/* =============================================================== */
section("メールの見分け方 (billMailKind・hasBillWords・isFaxBill)");
{
  const m = (o) => ({ fileNames: [], subject: "", text: "", bulk: false, ...o });
  const S = SUPPLIERS;
  eq(KIND.billMailKind(m({ fileNames: ["請求書_2031年1月分.pdf"], subject: "資料の送付" }), S), "bill", "添付のファイル名に「請求書」= 請求書のメール");
  eq(KIND.billMailKind(m({ fileNames: ["御見積書.pdf"], subject: "ご請求の件" }), S), undefined, "ファイル名が見積書なら請求書にしない");
  eq(KIND.billMailKind(m({ fileNames: ["scan0012.pdf"], subject: "1月分 ご請求書の送付" }), S), "bill", "件名に請求の言葉 (ファイル名に言葉なし)");
  eq(KIND.billMailKind(m({ fileNames: ["scan0012.pdf"], subject: "お見積りの件", text: "請求書は後日お送りします" }), S), undefined, "件名が見積なら本文に請求とあっても見積書");
  eq(KIND.billMailKind(m({ fileNames: ["scan0012.pdf"], subject: "工事の内訳", text: "内訳と請求書を添付します" }), S), undefined, "件名に「内訳」= 見積の言葉 (請求書にしない)");
  eq(KIND.billMailKind(m({ fileNames: ["doc.pdf"], subject: "1月分", text: "1月分の請求書を添付いたします。" }), S), "bill", "本文に請求の言葉");
  eq(KIND.billMailKind(m({ fileNames: ["doc.pdf"], subject: "1月分", text: "見積書と請求書を添付します" }), S), undefined, "本文に見積の言葉もあれば決めない (見積書の確かめに任せる)");
  eq(KIND.billMailKind(m({ fileNames: ["請求書の書き方.pdf"], subject: "経理セミナーのご案内", bulk: true }), S), undefined, "自動送信のセミナーの案内は請求書にしない");
  eq(KIND.billMailKind(m({ fileNames: ["doc.pdf"], subject: "【自動送信】ご請求書の発行", bulk: true }), S), "bill", "自動送信でも件名が請求書なら請求書");
  eq(KIND.billMailKind(m({ fileNames: ["doc.pdf"], subject: "1月分", text: "請求書です", bulk: true }), S), undefined, "自動送信は本文の言葉だけでは決めない");
  eq(KIND.billMailKind(m({ fileNames: ["20310131.pdf"], subject: "送付", fromAddress: "KEIRI@minato-kenzai.example" }), S), "bill", "登録済みの仕入先のアドレスからの言葉のない PDF = 請求書");
  eq(KIND.billMailKind(m({ fileNames: ["20310131.pdf"], subject: "送付", fromAddress: "tsubasa@tsubasa-naisou.example" }), S), undefined, "協力業者からの言葉のない PDF は決めない (見積書かもしれない)");
  eq(KIND.billMailKind(m({ fileNames: ["20310131.pdf"], subject: "送付", fromAddress: "end@owatta.example" }), S), undefined, "取引の終わった仕入先は数えない");
  eq(KIND.billMailKind(m({ fileNames: ["photo.jpg"], subject: "送付", fromAddress: "keiri@minato-kenzai.example" }), S), undefined, "写真だけ・言葉なしは請求書にしない");
  // 添付のないメール = Web で受け取る請求書のお知らせ
  eq(KIND.billMailKind(m({ fromAddress: "noreply@billone.example", fromName: "Bill One", subject: "請求書が届きました", text: "みなと建材株式会社 様から請求書が届きました。\nhttps://app.billone.example/inv/abc" }), S), "bill_notice", "Bill One のお知らせ");
  eq(KIND.billMailKind(m({ fromName: "ZAC", subject: "請求書発行のお知らせ", text: "請求書を発行しました。ログインしてご確認ください。" }), S), "bill_notice", "ZAC のお知らせ");
  eq(KIND.billMailKind(m({ subject: "請求書発行のお知らせ", text: "下記の URL からダウンロードしてください。\nhttps://portal.example/inv/1" }), S), "bill_notice", "知らないサービスでも件名 + リンクならお知らせ");
  eq(KIND.billMailKind(m({ subject: "請求書発行のお知らせ", text: "いつもありがとうございます。" }), S), undefined, "リンク・ログインの案内のないメールはお知らせにしない");
  eq(KIND.billMailKind(m({ fromName: "Bill One", subject: "Bill One 新機能のご紹介", text: "請求書の受け取りがもっと便利に https://example.test/" }), S), undefined, "サービスの新機能の案内はお知らせにしない");
  eq(KIND.billMailKind(m({ fromName: "Bill One", subject: "お見積りのご案内", text: "請求書の受け取りサービス" }), S), undefined, "件名が見積の案内はお知らせにしない");
  eq(KIND.billMailKind(m({ fromAddress: "info@biz.moneyforward.com", fromName: "マネーフォワード クラウド", subject: "日々の取引入力から決算書作成までを自動化！経理業務の負担を軽くしませんか？", text: "請求書・経費精算・給与などバックオフィスに欠かせないサービス\nhttps://biz.moneyforward.com/x" }), S), undefined, "サービスの広告 (本文に「請求書・経費精算」) はお知らせにしない");
  eq(KIND.billMailKind(m({ fromAddress: "info@biz.moneyforward.com", fromName: "マネーフォワード クラウド", subject: "バックオフィスの業務を見直す 5 つのポイント", text: "請求書・経費精算・給与\nhttps://biz.moneyforward.com/x" }), S), undefined, "件名がお知らせでない (請求・発行・届 などの言葉がない) サービスのメールはお知らせにしない");
  eq(KIND.billMailKind(m({ fromAddress: "noreply@invoice.moneyforward.com", fromName: "マネーフォワード クラウド請求書", subject: "【マネーフォワード クラウド請求書】みなと建材株式会社から請求書が届きました", text: "請求書が届きました。\nhttps://invoice.moneyforward.com/x" }), S), "bill_notice", "同じサービスの請求書のお知らせはお知らせのまま");
  eq(KIND.billMailKind(m({ fromName: "楽楽明細", subject: "【楽楽明細】みなと建材株式会社より書類が発行されました", text: "請求書を発行しました。https://x.eco-serv.jp/a" }), S), "bill_notice", "件名が「書類が発行されました」でもお知らせ");
  eq(KIND.billMailKind(m({ subject: "打ち合わせの件", text: "来週の打ち合わせについて" }), S), undefined, "ふつうのメールは何もしない");
  eq(KIND.billMailKind(m({ fromName: "株式会社イオン銀行", fromAddress: "notice@example.cn", subject: "ご請求額のお知らせ", text: "ご請求額をご確認ください。https://example.cn/" }), S), undefined, "イオン銀行を名乗るメールは請求書の受信箱に入れない");
  eq(KIND.billMailKind(m({ fromName: "イオンカード", fromAddress: "card@example.asia", subject: "12月ご請求額のお知らせ", text: "ご請求額のお知らせです。https://example.asia/" }), S), undefined, "イオンカードを名乗るメールは請求書の受信箱に入れない");
  // mail.ts (受け取りの入口) も同じ判定
  eq(MAIL.billMailKind(m({ fileNames: ["請求書.pdf"] }), S), "bill", "mail.ts の billMailKind も同じ");
  ok(MAIL.hasBillWords("今回請求額 11,000円") && KIND.hasBillWords("御請求書"), "PDF の文字に請求の言葉 = hasBillWords");
  ok(!KIND.hasBillWords("御見積金額 11,000円") && !MAIL.hasBillWords("納品書"), "見積・納品の文字だけでは請求書にしない");
  ok(KIND.isFaxBill({ label: "business", confidence: 0.9, reason: "", documentType: "請求書", poNumbers: [] }), "FAX: 業務関連で書類の種類が請求書");
  ok(!KIND.isFaxBill({ label: "business", confidence: 0.9, reason: "", documentType: "見積書兼請求書", poNumbers: [] }), "FAX: 見積を含む書類は請求書にしない");
  ok(!KIND.isFaxBill({ label: "ad", confidence: 0.9, reason: "", documentType: "請求書", poNumbers: [] }) && !KIND.isFaxBill(undefined) && !KIND.isFaxBill({ label: "business", confidence: 0, reason: "", documentType: "請求書", poNumbers: [], error: "x" }), "FAX: 広告・判定なし・失敗は請求書にしない");
}

section("お知らせの読み取り (リンク・請求元)");
{
  const links = KIND.noticeLinks("詳しくは https://example.test/inv/123。配信停止は https://example.test/unsubscribe から", ["https://example.test/login"]);
  eq(links, ["https://example.test/login", "https://example.test/inv/123", "https://example.test/unsubscribe"], "HTML のリンク → 本文のリンク、配信停止の案内は後ろ (URL のすぐ後ろの日本語を含めない)");
  eq(KIND.noticeLinks("javascript:alert(1) ftp://example.test/x"), [], "http・https 以外は出さない");
  eq(KIND.noticeIssuer("請求書が届きました", "みなと建材株式会社 様から請求書が届きました。"), "みなと建材株式会社", "「○○ 様から請求書」の会社名");
  eq(KIND.noticeIssuer("請求書発行のお知らせ", "請求元：ひかり資材有限会社\n金額: 11,000円"), "ひかり資材有限会社", "「請求元:」の会社名");
  eq(KIND.noticeIssuer("請求書発行のお知らせ", "こちらから請求書をご確認ください"), undefined, "「こちらから」は会社名にしない");
  eq(KIND.billService({ fromAddress: "noreply@zac-cloud.example" })?.name, "ZAC", "差出人のアドレスでサービスを見分ける");
}

section("PDF のページの分け方 (splitPages・parseRanges)");
{
  const inv = (no, amount, extra = []) => ["請求書", `請求書番号: ${no}`, "みなと建材株式会社", ...extra, `御請求金額 ${amount}円`].join("\n");
  eq(SPLIT.splitPages([inv("A-101", "11,000")]), { ranges: [[1, 1]], method: "single" }, "1 ページ = 1 通");
  eq(SPLIT.splitPages([inv("A-101", "11,000"), inv("A-102", "22,000")]), { ranges: [[1, 1], [2, 2]], method: "text" }, "見出しのある 2 ページ = 2 通");
  eq(SPLIT.splitPages([inv("A-101", "11,000", ["1/2"]), inv("A-101", "11,000", ["2/2"])]), { ranges: [[1, 2]], method: "text" }, "「2/2」のページは続き");
  eq(SPLIT.splitPages([inv("A-101", "11,000"), ["請求明細書", "請求書番号: A-101", "畳表 6枚 ほか明細の続き"].join("\n"), inv("B-7", "5,500")]), { ranges: [[1, 2], [3, 3]], method: "text" }, "同じ請求書番号の明細のページは前の請求書");
  eq(SPLIT.splitPages([inv("A-101", "11,000"), ""]), { ranges: [[1, 2]], method: "unclear" }, "文字のないページ (スキャン) があれば決めない");
  eq(SPLIT.splitPages(["納品のご案内です。いつもありがとうございます。", "そのほかの資料をお送りします。よろしくお願いします。"]), { ranges: [[1, 2]], method: "unclear" }, "見出しも番号もなければ決めない");
  eq(SPLIT.pageMark("2 / 3 ページ"), 2, "ページ番号を読む");
  eq(SPLIT.invoiceNoOf("請求書No. ab-0012"), "AB-0012", "請求書番号を読む");
  eq(SPLIT.parseRanges("1-2, 3", 3).ranges, [[1, 2], [3, 3]], "「1-2, 3」");
  eq(SPLIT.parseRanges("3、1〜2", 3).ranges, [[1, 2], [3, 3]], "順番・全角の区切りも読む");
  ok(/3〜3 ページが入っていません/.test(SPLIT.parseRanges("1-2", 3).error ?? ""), "入っていないページを知らせる");
  ok(/2 ページが 2 回/.test(SPLIT.parseRanges("1-2, 2-3", 3).error ?? ""), "2 回入ったページを知らせる");
  ok(/ページがありません/.test(SPLIT.parseRanges("1-4", 3).error ?? "") && /読めません/.test(SPLIT.parseRanges("あ", 3).error ?? ""), "ないページ・読めない文字は断る");
  eq(SPLIT.rangesLabel([[1, 2], [3, 3]]), "1-2 / 3", "分け方の表示");
}

section("仕入先の照合 (登録番号 → 届いたときの仕入先 → アドレス → 覚え → ドメイン → 会社名)");
{
  eq(INBOX.normRegistration("t9-0000-0000-0011"), REG1, "登録番号を T + 13 桁にそろえる");
  eq(INBOX.normRegistration("9000000000011"), REG1, "T のない 13 桁");
  eq(INBOX.normRegistration("T12345"), undefined, "桁の足りない番号は使わない");
  eq(INBOX.registrationsIn("適格請求書発行事業者 登録番号：T 9-0000-0000-0011 です"), [REG1], "文の中の登録番号 (区切りつき)");
  const db = { suppliers: SUPPLIERS.map((s) => ({ ...s })), settings: [] };
  const m1 = INBOX.matchSupplier(db, { text: `請求書 登録番号 ${REG1}` });
  ok(m1.supplierId === "s1" && m1.by === "registration", "登録番号で決める");
  const m2 = INBOX.matchSupplier(db, { supplierId: "s2", supplierBy: "fax", text: `登録番号 ${REG1}` });
  ok(m2.supplierId === "s1" && m2.by === "registration", "登録番号は届いたときの仕入先より強い");
  const m3 = INBOX.matchSupplier(db, { supplierId: "s2", supplierBy: "fax" });
  ok(m3.supplierId === "s2" && m3.by === "fax", "届いたときに分かった仕入先 (FAX 番号)");
  ok(INBOX.matchSupplier(db, { fromAddress: "Info@Hikari-Shizai.example" }).by === "email", "メールアドレス (大文字・小文字は同じ)");
  ok(INBOX.matchSupplier(db, { fromAddress: "sato@hikari-shizai.example" }).supplierId === "s2" && INBOX.matchSupplier(db, { fromAddress: "sato@hikari-shizai.example" }).by === "domain", "同じドメインの仕入先が 1 社");
  ok(!INBOX.matchSupplier(db, { fromAddress: "someone@gmail.com" }).supplierId, "誰でも使えるドメインでは決めない");
  INBOX.rememberSender(db, "m:tanto@other.example", "s3", "u_admin", at);
  const m4 = INBOX.matchSupplier(db, { fromAddress: "tanto@other.example", senderKey: "m:tanto@other.example" });
  ok(m4.supplierId === "s3" && m4.by === "sender", "前回人が選んだ差出人を覚えている");
  const m5 = INBOX.matchSupplier(db, { supplierName: "みなと建材(株)" });
  ok(m5.supplierId === "s1" && m5.by === "name", "会社名 (法人格の書き方の違い)");
  const m6 = INBOX.matchSupplier(db, { supplierName: "みなと" });
  ok(!m6.supplierId && m6.candidates.length >= 2, "近い会社が 2 社なら決めずに候補を出す");
  ok(!INBOX.matchSupplier(db, { supplierName: "おわった商事" }).supplierId, "取引の終わった仕入先には当てない");
  eq(INBOX.senderKeyOf("fax", { faxNumber: "096-000-0000" }), "f:0960000000", "FAX の差出人の印");
  eq(INBOX.senderKeyOf("upload", {}), undefined, "画面から追加したファイルは差出人を覚えない");
}

section("二重の受け取り・登録の注意 (billDuplicates)");
{
  const doc = (id, o = {}, meta = {}) => ({ id, kind: "supplier_invoice", fileName: `${id}.pdf`, uploadedBy: "u_admin", storeId: "koshi", uploadedAt: at, status: "extracted", extracted: { invoiceNumber: "A-101", amount: 11000, invoiceDate: "2031-01-31", ...o, _inbox: { via: "upload", sourceKey: id, receivedAt: at, origName: `${id}.pdf`, origSha: id, part: 1, parts: 1, split: "single", supplierId: "s1", ...meta } } });
  const d = doc("d1");
  const db = {
    documents: [d, doc("d2"), doc("d3", { invoiceNumber: "Z-9", invoiceDate: "2031-02-02" }), { ...doc("d4"), status: "discarded" }, doc("d5", {}, { supplierId: "s2" })],
    purchases: [pur("x1", "s1", "koshi", "2031-01-31", 12000, { supplierInvoiceNo: "a101" }), pur("x2", "s1", "koshi", "2031-02-03", 11000), pur("x3", "s1", "koshi", "2031-02-10", 11000), pur("x4", "s1", "koshi", "2031-01-31", 11000, { status: "rejected", supplierInvoiceNo: "A-101" }), pur("x5", "s2", "koshi", "2031-01-31", 11000, { supplierInvoiceNo: "A-101" })],
  };
  const dups = INBOX.billDuplicates(db, d);
  eq(dups.map((x) => [x.kind, x.type, x.id]), [["number", "purchase", "x1"], ["near", "purchase", "x2"], ["number", "document", "d2"], ["near", "document", "d3"]], "同じ請求書番号 (書き方の違いも)・同じ金額で 3 日以内 (却下・破棄・ほかの仕入先・4 日以上は数えない)");
  eq(INBOX.billDuplicates(db, d, undefined).length, INBOX.billDuplicates(db, d).length, "仕入先は受信箱の請求書の値を使う");
  eq(INBOX.billDuplicates(db, doc("d9", {}, { supplierId: undefined })).length, 0, "仕入先が決まらなければ確かめない");
}

section("振り分けの覚え (suggestFor)");
{
  const db = makeDb();
  const s1 = LEARN.suggestFor(db, "s1");
  ok(s1?.storeId === "koshi" && s1.account === "襖材料" && s1.basedOn?.id === "p2" && /前回/.test(s1.reason), "一番新しい仕入請求書と同じ店舗・科目");
  const s2 = LEARN.suggestFor(db, "s2", [], 5001);
  eq(s2?.splits?.map((s) => [s.storeId, s.amount]), [["koshi", 3001], ["tamana", 2000]], "前回の内訳の割合を今回の金額に当てる (合計は今回の金額)");
  ok(/金額を読み取れていない/.test(LEARN.suggestFor(db, "s2")?.reason ?? ""), "金額が分からなければ内訳は入れずに知らせる");
  eq(LEARN.suggestFor(db, "s3"), undefined, "以前の買掛残高として引き継いだ請求書は覚えに使わない");
  const s3 = LEARN.suggestFor(db, "s1", [{ name: "畳表 特上", amount: 3000, storeName: "玉名店様" }, { name: "襖紙のぞみ", amount: 2000 }], 5500);
  ok(s3?.byItems && s3.storeId === "tamana", `明細の店舗名と以前の同じ品名で分ける (${s3?.reason})`);
  eq(s3?.splits?.map((s) => [s.storeId, s.account, s.amount]), [["tamana", "襖材料", 3300], ["koshi", "襖材料", 2200]], "明細の金額の割合で内訳 (合計 5,500)");
  eq(LEARN.apportion(10, [1, 1, 1]), [4, 3, 3], "按分の端数は大きい行に");
  eq(LEARN.storeOfName(db.stores, "合志"), "koshi", "店舗名の短い書き方");
  eq(LEARN.storeOfName(db.stores, "どこか"), undefined, "分からない店舗名は決めない");
}

/* =============================================================== */
await store.mutate((x) => {
  const d = makeDb();
  for (const k of Object.keys(d)) x[k] = d[k];
});
const db = () => store.getDb();
const docOf = (id) => db().documents.find((d) => d.id === id);

section("取り込み (画面から・1 つの PDF に 2 通) と AI のキーがないとき");
let part1;
let part2;
let firstPdf;
{
  ok(!PROVIDER.aiEnabled(), "AI のキーはない (読み取りは手入力の案内)");
  firstPdf = await makePdf([
    ["請求書", "請求書番号: A-101", "みなと建材株式会社", `登録番号 ${REG1}`, "御請求金額 11,000円"],
    ["請求書", "請求書番号: Q-777", "ほしぞら産業株式会社", "御請求金額 22,000円"],
  ]);
  ok(INTAKE.sniffBill(firstPdf)?.ext === "pdf" && INTAKE.sniffBill(PNG)?.ext === "png" && !INTAKE.sniffBill(Buffer.from("hello")), "ファイルの中身で種類を見分ける");
  const texts = await INTAKE.pdfPageTexts(firstPdf, 2);
  ok(texts.length === 2 && /A-101/.test(texts[0]) && /Q-777/.test(texts[1]), "PDF のページごとの文字");
  const r = await INTAKE.intakeBill({ via: "upload", receivedAt: "2031-02-15T01:00:00.000Z", files: [{ name: "まとめ請求書.pdf", bytes: firstPdf }], userId: "u_admin" });
  ok(r.ids.length === 2 && r.evidenceIds.length === 1 && !r.skipped.length, `2 通に分けて受信箱へ (${r.ids.length} 通)`);
  [part1, part2] = r.ids;
  const d1 = docOf(part1);
  const d2 = docOf(part2);
  const m1 = INBOX.billMeta(d1);
  const m2 = INBOX.billMeta(d2);
  ok(d1.kind === "supplier_invoice" && d1.status === "uploaded" && INBOX.billState(d1) === "waiting", "読み取り待ち");
  ok(m1.split === "text" && m1.parts === 2 && JSON.stringify(m1.pages) === "[1,1]" && JSON.stringify(m2.pages) === "[2,2]" && m1.totalPages === 2, "文字で分けた・ページの範囲を残す");
  ok(m1.supplierId === "s1" && m1.supplierBy === "registration" && !m2.supplierId, "1 通目は登録番号で仕入先、2 通目は決めない");
  ok(d1.storeId === "koshi" && m1.storeAuto && d2.storeId === "hq", "店舗は仕入先のいつもの店舗 (分からなければ本部)");
  const atts = db().attachments.filter((a) => a.parentType === "document" && [part1, part2].includes(a.parentId));
  const b1 = await STORAGE.readObject(atts.find((a) => a.parentId === part1).storageKey);
  ok(atts.length === 2 && b1 && (await PDFDocument.load(b1)).getPageCount() === 1, "請求書ごとの 1 ページの PDF を保存");
  const ev = EV.findEvidence(db(), m1.evidenceId);
  ok(ev && ev.kind === "supplier_invoice" && ev.source === "upload" && ev.files.length === 1 && ev.refs.filter((x) => x.type === "document").length === 2, "元の PDF のまま証憑に保存 (2 通とひも付け)");
  const orig = await EVS.readEvidenceFile(ev, 0);
  ok(orig && Buffer.compare(orig.bytes, firstPdf) === 0, "証憑のファイルは元のファイルと同じ");
  ok(db().auditLogs.some((a) => a.entity === "document" && /2 通に分けました/.test(a.summary)), "変更履歴に残す");
  // 同じものを 2 回入れない
  const again = await INTAKE.intakeBill({ via: "upload", files: [{ name: "もう一度.pdf", bytes: firstPdf }], userId: "u_admin" });
  ok(!again.ids.length && again.existing.length === 2, "同じファイルは 2 回取り込まない");
  const evCount = EV.evidenceDocs(db()).length;
  const again2 = await INTAKE.intakeBill({ via: "mail", sourceKey: "up_dummy", files: [{ name: "x.pdf", bytes: await makePdf([["請求書", "請求書番号: N-1", "御請求金額 1,000円"]]) }] });
  const again3 = await INTAKE.intakeBill({ via: "mail", sourceKey: "up_dummy", files: [{ name: "y.pdf", bytes: await makePdf([["請求書", "請求書番号: N-2", "御請求金額 2,000円"]]) }] });
  ok(again2.ids.length === 1 && !again3.ids.length && again3.existing.length === 1 && EV.evidenceDocs(db()).length === evCount + 1, "同じ元 (メール・FAX) は 2 回取り込まない");
  const bad = await INTAKE.intakeBill({ via: "upload", files: [{ name: "memo.txt", bytes: Buffer.from("請求書のメモ") }] });
  ok(!bad.ids.length && /PDF・写真/.test(bad.skipped[0] ?? ""), "PDF・写真でないファイルは取り込まずに理由を返す");
  // AI のキーがないときの読み取り: 値を作らない
  INTAKE.readBillsLater([part1]);
  eq(INTAKE.billQueueLength(), 0, "AI のキーがなければ読み取りを積まない");
  const rd = await INTAKE.readBillDoc(part1, "u_admin");
  const after = docOf(part1);
  ok(/AI に接続できない/.test(rd.error ?? "") && after.status === "failed" && INBOX.billState(after) === "review", "読み取れないと知らせて確認待ち (手入力)");
  const f = INBOX.billFields(after);
  ok(f.amount === undefined && f.invoiceDate === undefined && !f.items.length && after.extracted.supplier === undefined, "AI のキーがなければ読み取りの値を作らない");
  ok(INBOX.billMeta(after).readAttempts === 1 && /手入力/.test(INBOX.billMeta(after).readError), "読み取れなかった理由と回数を残す");
  eq(INTAKE.waitingBills(db(), [part1, part2]), [part2], "読み取りを始めていない請求書");
}

section("文字のない PDF は分け方の確認 → ページで分け直す");
{
  const pdf = await makePdf([["請求書", "請求書番号: K-55", "ひかり資材有限会社", "御請求金額 3,300円"], []]);
  const r = await INTAKE.intakeBill({ via: "upload", receivedAt: "2031-02-16T01:00:00.000Z", files: [{ name: "スキャン.pdf", bytes: pdf }], userId: "u_admin" });
  const m = INBOX.billMeta(docOf(r.ids[0]));
  ok(r.ids.length === 1 && m.split === "unclear" && m.totalPages === 2, "1 通のまま「分け方の確認が必要」");
  let res = await act(admin, () => A_BILL.resplitBillPages(form({ id: r.ids[0], ranges: "1-3" })));
  ok(/ページがありません/.test(res.err ?? ""), "ないページの分け方は断る");
  res = await act(admin, () => A_BILL.resplitBillPages(form({ id: r.ids[0], ranges: "1, 2" })));
  const fresh = INBOX.billDocs(db()).filter((d) => INBOX.billMeta(d).origSha === m.origSha);
  ok(/2 通に分けました/.test(res.msg ?? "") && fresh.length === 2 && fresh.every((d) => INBOX.billMeta(d).split === "manual") && !docOf(r.ids[0]), `手で分け直した (${res.msg ?? res.err})`);
  ok(/手入力/.test(res.msg ?? ""), "AI のキーがなければ手入力の案内");
  const ev = EV.findEvidence(db(), m.evidenceId);
  eq(ev.refs.filter((x) => x.type === "document").map((x) => x.id).sort(), fresh.map((d) => d.id).sort(), "証憑は分け直したあとの請求書にひも付く (前の請求書のひも付けは外す)");
  ok(ev.files.length === 1 && !ev.deleted, "証憑の元のファイルは残す");
}

section("FAX・写真の取り込みと差出人の覚え");
let faxDoc;
{
  const r = await INTAKE.intakeBill({ via: "fax", sourceKey: "fax_f1", receivedAt: "2031-02-17T01:00:00.000Z", from: "FAX 0960000000", faxNumber: "096-000-0000", files: [{ name: "fax.png", bytes: PNG }], userId: "system" });
  faxDoc = r.ids[0];
  const m = INBOX.billMeta(docOf(faxDoc));
  ok(r.ids.length === 1 && m.via === "fax" && m.split === "single" && m.senderKey === "f:0960000000" && !m.supplierId, "FAX の写真の請求書 (仕入先は未定)");
  ok(db().attachments.find((a) => a.parentId === faxDoc)?.kind === "photo", "写真として保存");
  // 人が仕入先を選ぶと、同じ FAX 番号は次から同じ仕入先
  const res = await act(admin, () => A_BILL.setBillSupplier(form({ id: faxDoc, supplierId: "s3" })));
  ok(/株式会社みなと設備/.test(res.msg ?? "") && INBOX.billMeta(docOf(faxDoc)).supplierBy === "manual", "仕入先を手で選ぶ");
  eq(INBOX.senderMemory(db())["f:0960000000"]?.supplierId, "s3", "FAX 番号 → 仕入先を覚える");
  const r2 = await INTAKE.intakeBill({ via: "fax", sourceKey: "fax_f2", receivedAt: "2031-02-18T01:00:00.000Z", faxNumber: "0960000000", files: [{ name: "fax2.pdf", bytes: await makePdf([["請求書", "請求書番号: F-2", "御請求金額 4,400円"]]) }] });
  const m2 = INBOX.billMeta(docOf(r2.ids[0]));
  ok(m2.supplierId === "s3" && m2.supplierBy === "sender", "次の FAX は覚えた仕入先");
}

section("メールの取り込み (intakeBillMail)・Web の請求書のお知らせ");
let noticeId;
let mailDoc;
{
  const pdf = await makePdf([["御請求書", "請求書番号: H-31", "ひかり資材有限会社", "御請求金額 7,700円"]]);
  await MAIL.intakeBillMail({ kind: "bill", sourceKey: "mail_1_10", receivedAt: "2031-02-19T01:00:00.000Z", fromAddress: "info@hikari-shizai.example", fromName: "ひかり資材", subject: "2月分 御請求書", text: "2月分の御請求書を添付いたします。", links: [], files: [{ name: "御請求書.pdf", bytes: pdf }, { name: "logo.gif", bytes: Buffer.from("GIF89a") }], supplierId: "s2" });
  mailDoc = INBOX.billDocs(db()).find((d) => INBOX.billMeta(d).sourceKey === "mail_1_10");
  const m = INBOX.billMeta(mailDoc);
  ok(mailDoc && m.via === "mail" && m.supplierId === "s2" && m.supplierBy === "email" && m.senderKey === "m:info@hikari-shizai.example", "メールの PDF を受信箱へ (仕入先 = 差出人)");
  const ev = EV.findEvidence(db(), m.evidenceId);
  ok(ev.source === "mail" && ev.files.length === 2 && ev.files.some((f) => /メールの本文/.test(f.name)), "証憑に PDF とメールの本文を保存");
  await MAIL.intakeBillMail({ kind: "bill", sourceKey: "mail_1_10", receivedAt: "2031-02-19T01:00:00.000Z", fromAddress: "info@hikari-shizai.example", subject: "2月分 御請求書", text: "", links: [], files: [{ name: "御請求書.pdf", bytes: pdf }] });
  eq(INBOX.billDocs(db()).filter((d) => INBOX.billMeta(d).sourceKey === "mail_1_10").length, 1, "同じメールを読み直しても 1 通");
  // 添付のないお知らせ
  const job = { kind: "bill_notice", sourceKey: "mail_1_11", receivedAt: "2031-02-20T01:00:00.000Z", fromAddress: "no-reply@bill-one.com", fromName: "Bill One", subject: "みなと建材株式会社 様から請求書が届きました", text: "みなと建材株式会社 様から請求書が届きました。\n下記からご確認ください。\nhttps://app.bill-one.com/inv/xyz", links: [], files: [] };
  await MAIL.intakeBillMail(job);
  await MAIL.intakeBillMail(job);
  const ns = INBOX.billNotices(db()).filter((n) => n.sourceKey === "mail_1_11");
  ok(ns.length === 1 && ns[0].status === "open" && ns[0].service === "Bill One", "お知らせは 1 通 = 1 件 (取得が必要)");
  noticeId = ns[0].id;
  ok(ns[0].supplierId === "s1" && ns[0].supplierBy === "name", "本文の請求元の名前で仕入先");
  eq(ns[0].links, ["https://app.bill-one.com/inv/xyz"], "本文のリンク");
  eq(KIND.noticeLinkChecks(ns[0]).map((x) => x.open), [true], "請求書のサービスのドメインからのお知らせ: サービスのリンクは開ける");
  ok(ns[0].storeId === "koshi", "お知らせの店舗は仕入先のいつもの店舗");
  const nev = EV.findEvidence(db(), ns[0].evidenceId);
  ok(nev?.kind === "bill_notice" && nev.files.length === 1 && nev.refs.some((x) => x.type === "bill_notice"), "お知らせの本文を証憑に保存");
  // 添付を取り込めなかった請求書のメールもお知らせとして残す
  await MAIL.intakeBillMail({ kind: "bill", sourceKey: "mail_1_12", receivedAt: "2031-02-20T02:00:00.000Z", fromAddress: "keiri@minato-kenzai.example", subject: "請求書のご案内", text: "https://portal.example/dl", links: [], files: [{ name: "請求書.zip", bytes: Buffer.from("PK\u0003\u0004") }] });
  ok(INBOX.billNotices(db()).some((n) => n.sourceKey === "mail_1_12" && n.supplierId === "s1" && n.supplierBy === "email"), "取り込めない添付だけのメールは「取得が必要」へ");
  // お知らせから取得した PDF を入れると取得済み
  const pdf2 = await makePdf([["請求書", "請求書番号: W-12", "みなと建材株式会社", `登録番号 ${REG1}`, "御請求金額 9,900円"]]);
  const res = await INTAKE.intakeBill({ via: "upload", noticeId, supplierId: "s1", supplierBy: "service", files: [{ name: "web請求書.pdf", bytes: pdf2 }], userId: "u_admin" });
  const n = INBOX.findNotice(db(), noticeId);
  ok(res.ids.length === 1 && n.status === "done" && n.docIds?.includes(res.ids[0]) && INBOX.billMeta(docOf(res.ids[0])).noticeId === noticeId, "取得した PDF を入れるとお知らせは取得済み");
  // 対応不要は理由が必要
  const other = INBOX.billNotices(db()).find((x) => x.sourceKey === "mail_1_12");
  let r = await act(admin, () => A_BILL.skipNotice(form({ id: other.id, note: "" })));
  ok(/理由/.test(r.err ?? ""), "対応不要は理由が必要");
  r = await act(admin, () => A_BILL.skipNotice(form({ id: other.id, note: "紙で届いた" })));
  ok(INBOX.findNotice(db(), other.id).status === "skipped", "対応不要にする");
  r = await act(admin, () => A_BILL.reopenNotice(form({ id: other.id })));
  ok(INBOX.findNotice(db(), other.id).status === "open" && !INBOX.findNotice(db(), other.id).note, "「取得が必要」に戻す");
}

section("登録のない差出人のお知らせ (なりすましのメール。2026-12-06)");
{
  eq([KIND.baseDomain("rbnut.eco-serv.jp"), KIND.baseDomain("kansai_ebusiness@sagawa-exp.co.jp"), KIND.baseDomain("https://www.e.sagawa-exp.co.jp/x"), KIND.baseDomain("aeon.zlecjkd.cn"), KIND.baseDomain("192.0.2.1"), KIND.baseDomain("co.jp")], ["eco-serv.jp", "sagawa-exp.co.jp", "sagawa-exp.co.jp", "zlecjkd.cn", undefined, undefined], "会社ごとのドメイン (co.jp は 3 つ・IP アドレスは使わない)");
  eq(KIND.billService({ fromAddress: "notice@rbtest.eco-serv.jp", subject: "請求書発行のお知らせ" })?.name, "楽楽明細", "eco-serv.jp の差出人 = 楽楽明細");
  // 例: 銀行・カード会社を名乗る、関係のないドメインからの「ご請求額のお知らせ」(本文に「Web明細」、リンクは別のドメイン)
  const fake = { kind: "bill_notice", sourceKey: "mail_1_90", receivedAt: "2031-02-21T01:00:00.000Z", fromAddress: "alerts@fake-sender.example", fromName: "みなと建材株式会社", subject: "ご請求額のお知らせ", text: "みなと建材株式会社 様から請求書が届きました。Web明細にご登録のお客さまにお送りしています。\n▼ご請求明細のご確認はこちら https://login.other-site.example/x1", links: [], files: [] };
  eq(KIND.billMailKind({ fromAddress: fake.fromAddress, fromName: fake.fromName, subject: fake.subject, text: fake.text, fileNames: [], bulk: false }, SUPPLIERS), "bill_notice", "見分け方はお知らせのまま (記録は残す)");
  await MAIL.intakeBillMail(fake);
  const n = INBOX.billNotices(db()).find((x) => x.sourceKey === "mail_1_90");
  ok(n && !n.supplierId && n.supplierGuess === "みなと建材株式会社", "登録のない差出人: 本文・差出人の名前では仕入先を決めない (候補だけ)");
  eq(KIND.noticeSenderTrust(n), "unknown", "差出人は確かめていない");
  eq(KIND.noticeLinkChecks(n).map((x) => x.open), [false], "リンクは開けない");
  // 以前の記録 (サービスの言葉で仕入先を決めていた) も到着チェックに数えない・リンクを開けない
  const legacy = { ...n, supplierId: "s2", supplierBy: "service" };
  eq(KIND.noticeSenderTrust(legacy), "unknown", "サービスの言葉だけで決めた仕入先は確かめていない");
  const g = INBOX.guessNoticeSupplier({ suppliers: db().suppliers.map((x) => (x.id === "s2" ? { ...x, payProfile: { ...(x.payProfile ?? {}), via: "web" } } : x)), settings: [] }, { fromAddress: "alerts@fake-sender.example", serviceVia: "web", text: "Web明細のお知らせ" });
  ok(!g.supplierId, "受け取り方「Web」の仕入先が 1 社でも、登録のない差出人のお知らせはその仕入先にしない");
  // 登録した送信元のアドレスからのお知らせ: 同じドメインのリンクは開け、別のドメインのリンクは開けない
  const reg = { fromAddress: "notice@rbtest.eco-serv.jp", supplierId: "s1", supplierBy: "bill_sender", links: ["https://rbtest.eco-serv.jp/minato/", "https://tracking.other.example/c?u=1"] };
  eq(KIND.noticeSenderTrust(reg), "supplier", "登録した送信元のアドレス = 確かめた差出人");
  eq(KIND.noticeLinkChecks(reg).map((x) => x.open), [true, false], "差出人と同じドメインのリンクだけ開ける");
  eq(KIND.noticeLinkChecks({ fromAddress: "keiri@minato-kenzai.example", supplierId: "s1", supplierBy: "manual", links: ["https://portal.minato-dl.example/inv"] }, "https://portal.minato-dl.example/").map((x) => x.open), [true], "仕入先の「取得するページ」のドメインのリンクは開ける");
  // 人が仕入先を決めると、次からは確かめた差出人
  await act(admin, () => A_BILL.setNoticeSupplier(form({ id: n.id, supplierId: "s1" })));
  eq(KIND.noticeSenderTrust(INBOX.findNotice(db(), n.id)), "supplier", "人が仕入先を決めたお知らせは確かめた差出人");
  eq(KIND.noticeLinkChecks(INBOX.findNotice(db(), n.id)).map((x) => x.open), [false], "それでも差出人と別のドメインのリンクは開けない");
  await act(admin, () => A_BILL.skipNotice(form({ id: n.id, note: "なりすましのメール" })));
}

section("送信元の確認 (DMARC) に失敗した請求書のメール (2026-12-08)");
{
  const dmarcFail = AUTH.senderAuth(['mx1.xserver.jp; dkim=none; spf=none smtp.mailfrom=keiri@minato-kenzai.example; dmarc=fail header.from=minato-kenzai.example'], "keiri@minato-kenzai.example");
  ok(dmarcFail.result === "fail" && dmarcFail.dmarcFail === true, "DMARC の失敗は dmarcFail の印");
  const noRecords = AUTH.senderAuth(["mx1.xserver.jp; dkim=none; spf=none smtp.mailfrom=keiri@minato-kenzai.example"], "keiri@minato-kenzai.example");
  ok(noRecords.result === "fail" && !noRecords.dmarcFail, "DKIM・SPF を設定していないだけのメールは DMARC の失敗にしない");
  // 登録済みの仕入先のアドレスを名乗る、DMARC に失敗した請求書のメール (PDF つき)
  const pdfS = await makePdf([["御請求書", "請求書番号: S-1", "御請求金額 50,000円"]]);
  await MAIL.intakeBillMail({ kind: "bill", sourceKey: "mail_1_95", receivedAt: "2031-02-22T01:00:00.000Z", fromAddress: "keiri@minato-kenzai.example", fromName: "みなと建材", subject: "御請求書", text: "御請求書を添付します。", links: [], files: [{ name: "御請求書.pdf", bytes: pdfS }], supplierId: "s1", auth: dmarcFail });
  const sd = INBOX.billDocs(db()).find((d) => INBOX.billMeta(d).sourceKey === "mail_1_95");
  const sm = sd && INBOX.billMeta(sd);
  ok(sm && sm.spoofed && !sm.senderKey && sm.supplierBy !== "email" && sm.supplierBy !== "sender" && sm.supplierBy !== "bill_sender" && sm.supplierBy !== "domain", "差出人のアドレスで仕入先を決めない・差出人を覚えない (受信箱には入れて注意を出す)");
  ok(sm.fromAddress === "keiri@minato-kenzai.example", "差出人のアドレスは表示のために残す");
  // 同じアドレスでも DMARC を通ったメールは今までどおり
  await MAIL.intakeBillMail({ kind: "bill", sourceKey: "mail_1_96", receivedAt: "2031-02-22T02:00:00.000Z", fromAddress: "keiri@minato-kenzai.example", subject: "御請求書", text: "", links: [], files: [{ name: "御請求書2.pdf", bytes: await makePdf([["御請求書", "請求書番号: S-2", "御請求金額 60,000円"]]) }], supplierId: "s1", auth: noRecords });
  const pm = INBOX.billMeta(INBOX.billDocs(db()).find((d) => INBOX.billMeta(d).sourceKey === "mail_1_96"));
  ok(!pm.spoofed && pm.supplierId === "s1" && pm.supplierBy === "email", "DKIM・SPF がないだけのメールは差出人で仕入先を決める (今までどおり)");
  // Web の請求書のお知らせ: 請求書のサービスのドメインを名乗っても、DMARC に失敗すればリンクを開けない
  await MAIL.intakeBillMail({ kind: "bill_notice", sourceKey: "mail_1_97", receivedAt: "2031-02-22T03:00:00.000Z", fromAddress: "no-reply@bill-one.com", fromName: "Bill One", subject: "みなと建材株式会社 様から請求書が届きました", text: "みなと建材株式会社 様から請求書が届きました。\nhttps://app.bill-one.com/inv/zzz", links: [], files: [], auth: { ...dmarcFail, reason: "差出人 (bill-one.com) の送信元の確認に失敗しました (DMARC: fail)" } });
  const sn = INBOX.billNotices(db()).find((x) => x.sourceKey === "mail_1_97");
  ok(sn && sn.spoofed && KIND.noticeSenderTrust(sn) === "unknown", "DMARC に失敗したお知らせは確かめていない差出人");
  eq(KIND.noticeLinkChecks(sn).map((x) => x.open), [false], "サービスのドメインのリンクでも開けない");
  await act(admin, () => A_BILL.skipNotice(form({ id: sn.id, note: "なりすましのメール" })));
  await act(admin, () => A_BILL.discardBill(form({ id: sd.id, reason: "なりすましのメール" })));
}

section("到着チェックに受信箱の請求書を数える");
{
  const rows = ARR.arrivalRows(db(), "2031-02", "2031-03-20");
  const r1 = rows.find((r) => r.supplier.id === "s1");
  const r2 = rows.find((r) => r.supplier.id === "s2");
  ok(r1?.state === "arrived" && r1.arrived?.some((a) => a.kind === "document" && a.id === part1), "仕入先 1: 受信箱に届いて未登録 = 「届いた (未登録)」");
  ok(r1.arrived?.some((a) => a.kind === "notice"), "取得が必要なお知らせも出す");
  ok(r2?.state === "arrived", "仕入先 2: メールで届いた請求書");
  eq(ARR.ARRIVAL_STATE.arrived.label, "届いた (未登録)", "状態の名前");
  ok(rows.findIndex((r) => r.state === "arrived") >= 0 && ARR.arrivalRows({ ...db(), documents: undefined }, "2031-02", "2031-03-20").find((r) => r.supplier.id === "s2")?.state === "missing", "受信箱を渡さなければ今までどおり (未着)");
  const mc = MC.monthClose(db(), admin, "2031-02", "2031-03-20");
  const bills = mc.find((c) => c.id === "bills");
  ok(bills?.items?.some((i) => /届いた・未登録/.test(i.label) && /payables\/inbox/.test(i.href)), "月末の確認にも「届いた・未登録」(受信箱へのリンク)");
}

section("画面の操作 (破棄・元に戻す・店舗・権限)");
{
  let r = await act(staff, () => A_BILL.discardBill(form({ id: part2, reason: "x" })));
  ok(r.err && docOf(part2).status !== "discarded", "店舗スタッフは受信箱を使えない");
  r = await act(mgr, () => A_BILL.discardBill(form({ id: part2, reason: "x" })));
  ok(/見つかりません/.test(r.err ?? "") && docOf(part2).status !== "discarded", "店長はほかの店舗 (本部) の請求書を扱えない");
  r = await act(admin, () => A_BILL.discardBill(form({ id: part2, reason: "" })));
  ok(/理由/.test(r.err ?? ""), "破棄は理由が必要");
  const evId = INBOX.billMeta(docOf(part2)).evidenceId;
  r = await act(admin, () => A_BILL.discardBill(form({ id: part2, reason: "請求書ではない" })));
  const ev = EV.findEvidence(db(), evId);
  ok(docOf(part2).status === "discarded" && INBOX.billState(docOf(part2)) === "discarded" && ev && !ev.deleted && ev.files.length === 1, "破棄しても証憑 (元のファイル) は残す");
  ok(db().attachments.some((a) => a.parentId === part2), "添付も残す");
  r = await act(admin, () => A_BILL.restoreBill(form({ id: part2 })));
  ok(docOf(part2).status === "uploaded" && !INBOX.billMeta(docOf(part2)).discarded, "元に戻す (前の状態へ)");
  r = await act(mgr, () => A_BILL.setBillStore(form({ id: part1, storeId: "tamana" })));
  ok(/本部・管理者/.test(r.err ?? ""), "店舗の変更は本部・管理者");
  r = await act(admin, () => A_BILL.setBillStore(form({ id: part2, storeId: "chuo" })));
  ok(docOf(part2).storeId === "chuo" && db().attachments.find((a) => a.parentId === part2)?.storeId === "chuo" && INBOX.billMeta(docOf(part2)).storeAuto === false, "店舗を変えると添付も同じ店舗に");
  r = await act(admin, () => A_BILL.readWaitingBills(form({})));
  ok(/AI に接続できない/.test(r.err ?? ""), "まとめて読み取りも AI のキーがなければ手入力の案内");
  const sees = (user) => INBOX.billDocs(db()).filter((d) => INBOX.canSeeBillDoc(user, d)).map((d) => d.id);
  ok(sees(mgr).includes(part1) && !sees(mgr).includes(part2) && sees(admin).includes(part2) && !sees(staff).length, "見られる請求書 (店長は自店舗・店舗スタッフは見ない)");
}

section("仕入請求書に登録 (証憑のひも付け・差出人の覚え・到着チェック)");
{
  const base = { supplierId: "s1", storeId: "koshi", invoiceDate: "2031-02-15", dueDate: "2031-03-31", amount: 11000, account: "仕入高", supplierInvoiceNo: "A-101", intent: "save" };
  let r = await act(admin, () => A_PUR.createPurchase(form({ ...base, documentId: part1 })));
  const p = db().purchases.find((x) => x.documentId === part1);
  ok(p && docOf(part1).status === "confirmed" && docOf(part1).linkedId === p.id && INBOX.billState(docOf(part1)) === "registered", `登録すると「登録済み」(${r.msg ?? r.err})`);
  ok(/payables\/inbox/.test(r.msg ?? ""), "知らせに「請求書の受信箱に戻る」");
  const ev = EV.findEvidence(db(), INBOX.billMeta(docOf(part1)).evidenceId);
  ok(ev.refs.some((x) => x.type === "purchase" && x.id === p.id), "証憑を仕入請求書にもひも付け");
  ok(db().attachments.some((a) => a.parentType === "purchase" && a.parentId === p.id), "請求書のファイルは仕入請求書の添付に");
  eq(ARR.arrivalRows(db(), "2031-02", "2031-03-20").find((x) => x.supplier.id === "s1")?.state, "registered", "到着チェックは「登録済み」");
  r = await act(admin, () => A_BILL.discardBill(form({ id: part1, reason: "x" })));
  ok(/登録した請求書は破棄できません/.test(r.err ?? ""), "登録済みは破棄できない");
  // メールの請求書の登録 → 差出人を覚える・仕入先に登録番号がなければ読み取った番号を入れる
  await store.mutate((x) => {
    const d = x.documents.find((y) => y.id === mailDoc.id);
    d.extracted = { ...d.extracted, registrationNumber: "T 9000-0000-0002-2" };
  });
  r = await act(admin, () => A_PUR.createPurchase(form({ supplierId: "s2", storeId: "koshi", invoiceDate: "2031-02-19", dueDate: "2031-03-31", amount: 7700, account: "仕入高", intent: "save", documentId: mailDoc.id })));
  eq(INBOX.senderMemory(db())["m:info@hikari-shizai.example"]?.supplierId, "s2", "登録した仕入先を差出人として覚える");
  eq([db().suppliers.find((x) => x.id === "s2").registrationNumber, db().suppliers.find((x) => x.id === "s2").email], ["T9000000000022", "info@hikari-shizai.example"], "仕入先に登録番号がなければ請求書の番号を入れる (メールアドレスは変えない)");
  ok(db().auditLogs.some((a) => a.entity === "supplier" && a.entityId === "s2" && a.changes?.some((c) => c.field === "registrationNumber")), "登録番号の登録は変更履歴に残す");
  eq(INBOX.matchSupplier(db(), { registration: "T9000000000022" }).supplierId, "s2", "次から登録番号で仕入先が決まる");
  eq(db().suppliers.find((x) => x.id === "s1").registrationNumber, REG1, "登録番号のある仕入先は変えない");
  // 覚えた振り分け: 次の仕入先 1 の請求書は今回の店舗・科目
  const s = LEARN.suggestFor(db(), "s1");
  ok(s?.basedOn?.id === p.id && s.storeId === "koshi" && s.account === "仕入高", "次の請求書の初期値は今回の登録 (人が直した振り分けを覚える)");
  // 二重の注意: 同じ請求書番号の請求書がもう一度届いたら
  const dupPdf = await makePdf([["請求書", "請求書番号: A-101", "みなと建材株式会社", `登録番号 ${REG1}`, "御請求金額 11,000円 (再送)"]]);
  const rr = await INTAKE.intakeBill({ via: "upload", files: [{ name: "再送.pdf", bytes: dupPdf }], userId: "u_admin" });
  const dd = docOf(rr.ids[0]);
  dd.extracted = { ...dd.extracted, invoiceNumber: "A-101", amount: 11000, invoiceDate: "2031-02-15" };
  const dups = INBOX.billDuplicates(db(), dd);
  ok(dups.some((x) => x.kind === "number" && x.type === "purchase" && x.id === p.id), "登録済みの仕入請求書と同じ請求書番号を知らせる");
}

/* =============================================================== */
section("仕入先ごとの読み取りの癖 (readingHabits・habitPrompt・habitChecks)");
const HAB = await imp("lib/bills/reading-habits.ts");
{
  const d = makeDb();
  const doc = (id, purchaseId, ex) => ({ id, kind: "supplier_invoice", fileName: `${id}.pdf`, uploadedBy: "u_admin", storeId: "koshi", uploadedAt: at, status: "confirmed", linkedType: "purchase", linkedId: purchaseId, extracted: { supplier: "ひかり資材有限会社", items: [], ...ex, _ai: { supplier: "ひかり資材有限会社", items: [], ...ex } } });
  // 1 通目: 繰越を含めた額を読んだ・発行日を読んだ (登録は月末の締め日)・お客様番号を請求書番号と読んだ (登録なし)
  d.documents.push(doc("dh1", "q1", { amount: 15000, subtotal: 10000, taxAmount: 1000, invoiceDate: "2031-01-05", invoiceNumber: "CUST-77" }));
  d.purchases.push(pur("q1", "s2", "koshi", "2031-01-31", 11000, { documentId: "dh1", source: "ocr", createdAt: "2031-02-02T00:00:00.000Z" }));
  // 2 通目: 税抜の合計を読んだ (あとで一部支払で 2 枚に分けた = 分ける前の金額で比べる)・番号の形が違う
  d.documents.push(doc("dh2", "q2", { amount: 20000, subtotal: 20000, taxAmount: 2000, invoiceDate: "2031-02-28", invoiceNumber: "12-345" }));
  d.purchases.push(pur("q2", "s2", "koshi", "2031-02-28", 12000, { documentId: "dh2", source: "ocr", supplierInvoiceNo: "2031-0001", status: "paid", createdAt: "2031-03-02T00:00:00.000Z" }));
  d.purchases.push(pur("q2_r2", "s2", "koshi", "2031-02-28", 10000, { number: "AP-q2-2", status: "approved", createdAt: "2031-03-05T00:00:00.000Z" }));
  d.settings.push({ id: "ap_partials", value: { list: [{ id: "pt1", purchaseId: "q2", remainderId: "q2_r2", remainderNumber: "AP-q2-2", before: { amount: 22000, taxAmount: 2000 }, paid: 12000, reason: "一部", source: "form", by: "u_admin", at }] } });
  // 却下した請求書・読み取りどおりの請求書は癖にしない
  d.documents.push(doc("dh3", "q3", { amount: 99999, invoiceDate: "2031-03-03" }));
  d.purchases.push(pur("q3", "s2", "koshi", "2031-03-10", 5000, { documentId: "dh3", status: "rejected", createdAt: "2031-04-01T00:00:00.000Z" }));
  d.documents.push(doc("dh4", "q4", { amount: 8800, subtotal: 8000, taxAmount: 800, invoiceDate: "2031-01-10", invoiceNumber: "A-1" }));
  d.purchases.push(pur("q4", "s1", "koshi", "2031-01-10", 8800, { documentId: "dh4", source: "ocr", supplierInvoiceNo: "A-1" }));
  // AI で読み取っていない (手入力の) 取込書類は比べない
  d.documents.push({ ...doc("dh5", "q5", {}), extracted: { amount: 1, invoiceDate: "2031-01-01", invoiceNumber: "X" } });
  d.purchases.push(pur("q5", "s2", "koshi", "2031-01-20", 7000, { documentId: "dh5", source: "ocr", createdAt: "2031-01-21T00:00:00.000Z" }));
  // 取込書類の画面で担当者が直した値ではなく、AI が読み取ったままの値 (_ai) と比べる
  d.documents.push({ ...doc("dh6", "q6", {}), extracted: { amount: 4400, invoiceDate: "2031-01-15", invoiceNumber: "B-2", _ai: { amount: 4400, invoiceDate: "2031-01-15", invoiceNumber: "B-2" } } });
  d.purchases.push(pur("q6", "s1", "koshi", "2031-01-15", 4400, { documentId: "dh6", source: "ocr", supplierInvoiceNo: "B-2" }));
  const habits = HAB.readingHabits(d, "s2");
  eq(habits.map((h) => h.kind), ["carryover", "tax_excluded", "closing_date", "no_number", "number_shape"], "直した点を種類ごとに覚える (却下した請求書は使わない)");
  eq(habits.map((h) => `${h.count}/${h.of}`), ["1/2", "1/2", "1/2", "1/2", "1/2"], "直近の何通のうち何通で直したか");
  ok(habits.find((h) => h.kind === "tax_excluded")?.examples[0]?.registered === "¥22,000", "一部支払で分けた請求書は分ける前の金額で比べる");
  ok(/月末/.test(habits.find((h) => h.kind === "closing_date")?.label ?? ""), "締め日 (月末) で登録している");
  ok(/「9999-9999」/.test(habits.find((h) => h.kind === "number_shape")?.label ?? ""), "請求書番号の形 (数字を 9 に)");
  eq(HAB.readingHabits(d, "s1"), [], "読み取りどおりに登録した仕入先は癖なし");
  {
    const d2 = JSON.parse(JSON.stringify(d));
    d2.documents.find((x) => x.id === "dh6").extracted.amount = 3300; // 取込書類の画面で直した (AI の読み取りは 4,400 のまま)
    d2.purchases.find((x) => x.id === "q6").amount = 3300;
    eq(HAB.readingHabits(d2, "s1").map((h) => h.kind), ["amount"], "取込書類の画面で直した値も、AI が読み取ったままの値と比べて覚える");
  }
  eq(HAB.readingHabits(d, undefined), [], "仕入先が分からなければ癖なし");
  const prompt = HAB.habitPrompt(habits);
  ok(/今回のお買上げの額/.test(prompt) && /締め日 \(月末\)/.test(prompt) && /9999-9999/.test(prompt) && /お客様番号/.test(prompt), "AI に伝える文");
  ok(!/15,000|15000|11,000|CUST-77|2031-0001|2031-01-05/.test(prompt), "AI には前の請求書の金額・日付・番号を渡さない (直し方の種類と番号の形だけ)");
  eq(HAB.habitPrompt([]), undefined, "癖がなければ何も伝えない");
  const checks = HAB.habitChecks(habits, { extracted: { amount: 33000, subtotal: 20000, taxAmount: 2000, invoiceDate: "2031-05-07", invoiceNumber: "77" } });
  ok(checks.some((c) => /¥22,000/.test(c)), "今回も繰越を含めた額を読んでいれば、今回のお買上げの額を示す");
  ok(checks.some((c) => /月末ではありません/.test(c)) && checks.some((c) => /いつもの形「9999-9999」/.test(c)), "請求日・請求書番号の確かめ");
  eq(HAB.habitChecks(habits, { extracted: { amount: 22000, subtotal: 20000, taxAmount: 2000, invoiceDate: "2031-05-31" } }), [], "前回までの直しと同じ形に読めていれば確かめることはない");
  ok(HAB.HABIT_TRUSTED_BY.has("registration") && !HAB.HABIT_TRUSTED_BY.has("domain") && !HAB.HABIT_TRUSTED_BY.has("name"), "ドメイン・会社名だけで決めた仕入先の癖は AI に伝えない");
}

section("読み取りのときに AI へ癖を伝える (モックの OpenAI)");
{
  const http = req("node:http");
  // 仕入先 1 で、繰越を含めた額を読んで直した請求書を登録済みにする
  await store.mutate((x) => {
    x.documents.push({ id: "dh9", kind: "supplier_invoice", fileName: "dh9.pdf", uploadedBy: "u_admin", storeId: "koshi", uploadedAt: at, status: "confirmed", linkedType: "purchase", linkedId: "q9", extracted: { amount: 50000, subtotal: 30000, taxAmount: 3000, invoiceDate: "2031-03-31", _ai: { amount: 50000, subtotal: 30000, taxAmount: 3000, invoiceDate: "2031-03-31" } } });
    x.purchases.push(pur("q9", "s1", "koshi", "2031-03-31", 33000, { documentId: "dh9", source: "ocr", createdAt: "2031-04-02T00:00:00.000Z" }));
  });
  const pdf = await makePdf([["請求書", "みなと建材株式会社", `登録番号 ${REG1}`, "今回御請求額 70,000円"]]);
  const r = await INTAKE.intakeBill({ via: "upload", files: [{ name: "癖.pdf", bytes: pdf }], userId: "u_admin" });
  const id = r.ids[0];
  eq(INBOX.billMeta(docOf(id))?.supplierBy, "registration", "読み取る前に登録番号で仕入先が決まる");
  const bodies = [];
  const server = http.createServer((rq, rs) => {
    let raw = "";
    rq.on("data", (c) => (raw += c));
    rq.on("end", () => {
      bodies.push(raw);
      rs.writeHead(200, { "content-type": "application/json" });
      rs.end(JSON.stringify({ id: "c", model: "gpt-4.1", choices: [{ message: { role: "assistant", content: JSON.stringify({ confidence: 0.9, warnings: [], supplier: "みなと建材株式会社", invoiceNumber: "", invoiceDate: "2031-04-30", dueDate: "", registrationNumber: REG1, items: [], subtotal: 40000, taxAmount: 4000, amount: 44000, note: "" }) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
    });
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  Object.assign(process.env, { OPENAI_API_KEY: "sk-test-mock", OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, OPENAI_MODEL: "gpt-4.1" });
  try {
    const rr = await INTAKE.readBillDoc(id, "u_admin");
    ok(!rr.error && docOf(id).status === "extracted", `読み取れた (${rr.error ?? "ok"})`);
    ok(bodies.length >= 1 && bodies.some((b) => b.includes("今回のお買上げの額")), "AI への依頼に、この仕入先の直した点を添える");
    eq(INBOX.billMeta(docOf(id))?.habitsApplied, ["carryover"], "伝えた癖を記録する (画面に「AI に伝えました」)");
    // 癖のない仕入先 (仕入先 2 はまだ AI で読み取った請求書の登録がない) には何も添えない
    const pdf2 = await makePdf([["請求書", "ひかり資材有限会社", "今回御請求額 5,500円"]]);
    const r2 = await INTAKE.intakeBill({ via: "upload", files: [{ name: "癖なし.pdf", bytes: pdf2 }], userId: "u_admin" });
    await store.mutate((x) => {
      const dd = x.documents.find((y) => y.id === r2.ids[0]);
      dd.extracted = { ...dd.extracted, _inbox: { ...dd.extracted._inbox, supplierId: "s2", supplierBy: "manual" } };
    });
    const before = bodies.length;
    await INTAKE.readBillDoc(r2.ids[0], "u_admin");
    ok(bodies.length > before && !bodies.slice(before).some((b) => b.includes("担当者が読み取りを直した点")), "直した点のない仕入先には何も添えない");
    eq(INBOX.billMeta(docOf(r2.ids[0]))?.habitsApplied, undefined, "伝えた癖の記録もない");
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    await new Promise((res) => server.close(res));
  }
}

console.log(`\n${pass} 件 OK${fails.length ? ` / ${fails.length} 件 NG` : ""}`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  NG:", f);
  process.exit(1);
}
