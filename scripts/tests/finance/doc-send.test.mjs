/**
 * お客様のご要望 2026-12-13「新システムに関する追加改善要望」■2〜■5 のテスト
 *   node scripts/tests/finance/doc-send.test.mjs   (npm run test:finance)
 * 1. 帳票を送るときの文面 (src/lib/doc-send-text.ts): メールの件名・本文・LINE・FAX 送付状を帳票の種類と内容から
 * 2. 顧客の FAX 番号 (src/lib/customer-fax.ts): 登録の形・携帯は不可・「ほかの電話番号」の「FAX」・以前の登録の移し替え
 * 3. 案件のやりとり (src/lib/case-comms.ts・actions/case-comms.ts): 日付・手段・内容を書いて残す・削除できる人
 * 4. 帳票の送信の材料 (src/lib/doc-send.ts): 送信先は顧客情報から自動・送ってよいか・初めのタブ
 * 5. FAX 送付状 (src/lib/pdf/fax-cover.ts) と FAX の送信 (src/lib/fax/general.ts): 送付状つきの PDF・やりとりと「送付済」の記録
 * 6. 顧客の登録・変更の FAX 番号 (actions/customers.ts)・メールの送信の設定がないとき
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { PDFDocument } from "pdf-lib";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-doc-send-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "doc-send-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-doc-send",
  CRON_SECRET: "test-cron-doc-send",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];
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

/* ================================================================== */
section("1. 帳票を送るときの文面");
const T = await imp("lib/doc-send-text.ts");
{
  const base = { number: "Q-2026-0012", title: "畳表替え・襖張替え", total: 80000, addressee: "架空 太郎 様", companyName: "株式会社一畳屋", storeName: "合志店", staffName: "試験 花子", tel: "096-000-0000", fax: "096-000-0001", address: "熊本県合志市テスト1-2", postalCode: "861-0000" };
  const q = T.docSendTexts({ ...base, kind: "quote", validUntil: "2027-01-12" });
  ok(q.mailSubject.includes("御見積書") && q.mailSubject.includes("Q-2026-0012") && q.mailSubject.includes("株式会社一畳屋"), "見積書: メールの件名に帳票の名前・番号・会社名");
  ok(q.mailBody.startsWith("架空 太郎 様") && q.mailBody.includes("お見積りのご依頼") && q.mailBody.includes("見積番号：Q-2026-0012") && q.mailBody.includes("件名：畳表替え・襖張替え"), "見積書: 本文に宛名・お礼・番号・件名");
  ok(q.mailBody.includes("お見積金額：¥80,000 (税込)") && q.mailBody.includes("有効期限：2027年1月12日"), "見積書: お見積金額 (税込) と有効期限");
  ok(q.mailBody.includes("株式会社一畳屋 合志店の試験 花子でございます") && q.mailBody.includes("添付の PDF"), "見積書: 名乗り (会社・店舗・送る社員) と PDF の添付の案内");
  ok(q.mailBody.includes("TEL 096-000-0000 ／ FAX 096-000-0001") && q.mailBody.includes("〒861-0000"), "見積書: 署名に TEL・FAX・住所");
  ok(!q.lineBody.includes("添付") && q.lineBody.includes("リンクから") && q.lineBody.includes("・お見積金額：¥80,000 (税込)"), "LINE: 添付ではなくリンクの案内 (リンクは送るときに付ける)");
  eq([q.coverSubject, q.coverBody.includes("御見積書をお送りいたします")], ["御見積書送付のご案内", true], "FAX 送付状: 件名「御見積書送付のご案内」と本文");
  const inv = T.docSendTexts({ ...base, kind: "invoice", number: "INV-2026-0005", dueDate: "2026-12-31" });
  ok(inv.mailSubject.includes("ご請求書") && inv.mailBody.includes("ご請求金額：¥80,000 (税込)") && inv.mailBody.includes("お支払期限：2026年12月31日") && inv.mailBody.includes("お振込先は、ご請求書に記載"), "請求書: ご請求金額・お支払期限・振込先の案内");
  ok(!inv.mailBody.includes("有効期限"), "請求書に見積の有効期限は書かない");
  const del = T.docSendTexts({ ...base, kind: "delivery", number: "O-2026-0001" });
  ok(del.mailSubject.includes("納品書") && del.mailBody.includes("納品番号：O-2026-0001") && del.mailBody.includes("合計金額"), "納品書: 納品番号・合計金額");
  const rc = T.docSendTexts({ ...base, kind: "receipt", number: "R-2026-0003", personName: "工事部 山田 様" });
  ok(rc.mailBody.includes("領収金額") && rc.mailBody.includes("お支払いいただき") && rc.mailBody.split("\n")[1] === "工事部 山田 様", "領収書: 領収金額・お礼、法人の先方の担当者を宛名の下に");
  eq(T.coverDefaults(["invoice"]).subject, "ご請求書送付のご案内", "送付状の初期値: 請求書");
  eq(T.coverDefaults(["quote", "invoice"]).subject, "書類送付のご案内", "送付状の初期値: 種類の違う帳票をまとめると「書類送付のご案内」");
  eq(T.coverDefaults([]).subject, "資料送付のご案内", "送付状の初期値: 帳票のない送信 (資料・写真) は「資料送付のご案内」");
  eq(T.jpDate("2027-01-02"), "2027年1月2日", "日付の書き方");
}

/* ================================================================== */
section("2. 顧客の FAX 番号");
const CF = await imp("lib/customer-fax.ts");
{
  eq(CF.customerFaxForSave("０９６-３８２-０８８７"), { fax: "096-382-0887" }, "全角で入れても 096-382-0887 の形で登録");
  eq(CF.customerFaxForSave("0968-44-4045"), { fax: "0968-44-4045" }, "区切って書いた番号は書いた区切りのまま");
  eq(CF.customerFaxForSave(""), {}, "空は登録なし");
  ok(/携帯電話/.test(CF.customerFaxForSave("090-1234-5678").error ?? ""), "携帯電話の番号は FAX 番号にできない");
  ok(/10〜11 桁/.test(CF.customerFaxForSave("12345").error ?? ""), "桁の足りない番号は断る");
  ok(CF.isFaxContact({ name: "FAX", relation: "本人 (自宅)" }) && CF.isFaxContact({ name: "FAX:", relation: "本人 (自宅)" }) && CF.isFaxContact({ relation: "ＦＡＸ" }), "「ほかの電話番号」に名前・続柄「FAX」で登録した番号は FAX として扱う");
  ok(!CF.isFaxContact({ relation: "その他", note: "FAX番号は旧登録" }) && !CF.isFaxContact({ name: "FAX", relation: "担当者", person: true }) && !CF.isFaxContact({ name: "旧FAX", relation: "本人" }), "メモだけの言及・担当者・「旧」の番号は FAX にしない");
  eq(CF.customerFaxOf({ fax: "096-111-2222", contacts: [] }), { fax: "096-111-2222", from: "fax" }, "送信先: FAX 番号の欄が先");
  eq(CF.customerFaxOf({ contacts: [{ id: "x", relation: "本人 (自宅)", name: "FAX", phone: "096-382-0887" }] }), { fax: "096-382-0887", from: "contact" }, "送信先: 欄が空なら「FAX」と書いたほかの電話番号");
  eq(CF.customerFaxOf({ contacts: [{ id: "x", relation: "FAX", phone: "090-1111-2222" }] }), null, "携帯電話の番号は送信先にしない");
  const customers = [
    { id: "c1", code: "T-1", name: "架空 施設", phone: "096-382-0888", contacts: [{ id: "k1", relation: "本人 (自宅)", name: "FAX", phone: "096-382-0887" }, { id: "k2", relation: "担当者", name: "所長", phone: "", person: true }], notes: "" },
    { id: "c2", code: "T-2", name: "架空 二郎", phone: "096-111-0000", contacts: [], notes: "【販売管理ソフト】得意先 / FAX: 096-111-0001 / 得意先コード: 10" },
    { id: "c3", code: "T-3", name: "架空 三郎", phone: "096-222-0000", contacts: [], notes: "【販売管理ソフト】得意先 / FAX: 090-9999-0000 / 得意先コード: 11" },
    { id: "c4", code: "T-4", name: "架空 四郎", phone: "096-333-0000", fax: "096-333-0001", contacts: [{ id: "k4", relation: "FAX", phone: "096-333-0009" }], notes: "" },
  ];
  const plan = CF.planCustomerFax(customers);
  eq(plan.map((f) => [f.code, f.fax, f.from]), [["T-1", "096-382-0887", "contact"]], "移し替えの計画: 「FAX」と書いたほかの電話番号だけ (FAX の欄があるお客様は飛ばす)");
  const plan2 = CF.planCustomerFax(customers, { compass: true });
  eq(plan2.map((f) => [f.code, f.from]), [["T-1", "contact"], ["T-2", "compass"]], "compass = true のときだけコンパスの備考の FAX も (携帯は除く)");
  const audits = [];
  const n = CF.applyCustomerFax(customers, plan, { now: "2026-12-13T00:00:00Z", audit: (e) => audits.push(e) });
  eq([n, customers[0].fax, customers[0].contacts.map((c) => c.id)], [1, "096-382-0887", ["k2"]], "移し替え: FAX 番号の欄に入れ、ほかの電話番号からは外す (担当者は残す)");
  ok(audits.length === 1 && audits[0].changes.some((c) => c.field === "fax") && audits[0].changes.some((c) => c.field === "contacts"), "変更履歴に FAX 番号とほかの電話番号の前後");
  eq(CF.applyCustomerFax(customers, plan, { now: "2026-12-13T00:00:00Z", audit: () => {} }), 0, "もう一度実行しても何も変えない");
}

/* ================================================================== */
section("3. 案件のやりとりの日時");
const CC = await imp("lib/case-comms.ts");
{
  const now = new Date("2026-12-13T01:00:00Z"); // 日本時間 12/13 10:00
  eq(CC.commAtOf("2026-12-12", "", now), "2026-12-12T00:00:00.000Z", "過去の日で時刻なし = その日の 9:00 (日本時間)");
  eq(CC.commAtOf("2026-12-12", "15:30", now), "2026-12-12T06:30:00.000Z", "時刻つき");
  eq(CC.commAtOf("2026-12-13", "", now), now.toISOString(), "今日で時刻なし = 今の時刻");
  eq(CC.commAtOf("2026-12-13", "23:00", now), now.toISOString(), "今日の先の時刻は今の時刻にする");
  eq([CC.commAtOf("2026-12-14", "", now), CC.commAtOf("2026-13-01", "", now), CC.commAtOf("2026-12-12", "25:00", now), CC.commAtOf("", "", now)], [null, null, null, null], "今日より先の日・正しくない日付と時刻は断る");
  ok(CC.isHandWrittenComm({ userId: "u1" }) && !CC.isHandWrittenComm({ userId: "u1", deliveryId: "d1" }) && !CC.isHandWrittenComm({ userId: "system" }), "手で書いた記録だけ削除できる (送信の記録・システムの記録は消さない)");
}

/* ================================================================== */
section("4〜6. 操作 (サンプルデータ)");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const S2 = db().stores.find((s) => s.kind === "store" && s.id !== S).id;
const now = new Date().toISOString();
await store.mutate((x) => {
  const mk = (id, role, storeId) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId, active: true, createdAt: now, updatedAt: now });
  mk("u_ds_boss", "admin", S);
  mk("u_ds_mgr", "store_manager", S);
  mk("u_ds_staff", "store_staff", S);
  mk("u_ds_other", "store_staff", S2);
  x.customers.push({ id: "c_ds", code: "C-99801", name: "架空 商事", kana: "カクウショウジ", phone: "096-555-0000", email: "info@example.test", postalCode: "", address: "熊本県テスト市テスト町1-2", storeId: S, type: "corporate", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now, contacts: [{ id: "cc_fax", relation: "本人 (自宅)", name: "FAX", phone: "096-555-0001" }, { id: "cc_p1", relation: "担当者", name: "山田", title: "工事部", phone: "", email: "yamada@example.test", person: true }] });
  x.quotes.push({ id: "q_ds1", number: "Q-2026-9801", version: 1, customerId: "c_ds", customerPersonId: "cc_p1", storeId: S, title: "畳表替え", category: "tatami", items: [{ id: "qi1", name: "畳 表替え", spec: "きずな", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }], subtotal: 60000, discount: 0, tax: 0, total: 60000, taxIncluded: true, status: "approved", validUntil: "2027-01-31", createdBy: "u_ds_staff", createdAt: now, updatedAt: now });
  x.quotes.push({ id: "q_ds2", number: "Q-2026-9802", version: 1, customerId: "c_ds", storeId: S, title: "襖張替え", category: "fusuma", items: [{ id: "qi2", name: "襖 張替え", qty: 2, unit: "枚", unitPrice: 5000, amount: 10000 }], subtotal: 10000, discount: 0, tax: 0, total: 10000, taxIncluded: true, status: "draft", createdBy: "u_ds_staff", createdAt: now, updatedAt: now });
});
const u = (id) => db().users.find((x) => x.id === id);
const DS = await imp("lib/doc-send.ts");
const CCA = await imp("lib/actions/case-comms.ts");
const CA = await imp("lib/actions/customers.ts");
const DA = await imp("lib/actions/documents.ts");
const G = await imp("lib/fax/general.ts");
const COVER = await imp("lib/pdf/fax-cover.ts");
{
  // 4. 帳票の送信の材料
  eq(DS.parseSendDoc("q:q_ds1"), { kind: "quote", id: "q_ds1" }, "帳票の指定 q:<見積>");
  eq([DS.parseSendDoc("x:1"), DS.parseSendDoc("q:a b")], [null, null], "正しくない指定は読まない");
  eq(DS.sendDocRef({ kind: "delivery", id: "o1" }), "d:o1", "指定の書き方 (納品書)");
  const info = DS.sendDocInfo(db(), u("u_ds_staff"), { kind: "quote", id: "q_ds1" });
  ok(!("error" in info), "見積の送信の材料を作れる");
  eq([info.recipients.fax?.value, info.recipients.email?.value, info.recipients.line], ["096-555-0001", "yamada@example.test", undefined], "送信先: FAX は顧客情報 (ほかの電話番号の「FAX」)・メールは案件の先方の担当者・LINE は未登録");
  ok(info.texts.mailBody.includes("架空 商事 御中") && info.texts.mailBody.includes("工事部") && info.texts.mailBody.includes("Q-2026-9801") && info.texts.mailBody.includes("有効期限：2027年1月31日"), "文面に宛名 (御中)・先方の担当者・番号・有効期限");
  eq(info.sendBlock, undefined, "登録 (確定) した見積は送れる");
  const draft = DS.sendDocInfo(db(), u("u_ds_staff"), { kind: "quote", id: "q_ds2" });
  ok(/登録 \(確定\) した見積だけ/.test(draft.sendBlock ?? ""), "下書きの見積は送れない (理由を出す)");
  eq(DS.defaultVia(info), "email", "初めのタブ: メールの送信先があればメール");
  eq(DS.defaultVia({ ...info, customer: { ...info.customer, preferredChannel: "fax" } }), "fax", "希望する連絡手段が FAX なら FAX");
  ok(DS.docSendHref({ kind: "quote", id: "q_ds1" }, "fax", "/quotes/q_ds1").startsWith("/docs/send?doc=q%3Aq_ds1&via=fax&back="), "送信の画面へのリンク");
  ok("error" in DS.sendDocInfo(db(), u("u_ds_staff"), { kind: "quote", id: "nope" }), "見つからない帳票は error");

  // 5. FAX 送付状
  const pdf = await COVER.renderFaxCoverPdf({ date: "2026-12-13", toName: "架空 商事 御中", toFax: "096-555-0001", fromCompany: "株式会社一畳屋", fromStore: "合志店", fromTel: "096-000-0000", fromFax: "096-000-0001", staffName: "試験 花子", subject: "御見積書送付のご案内", body: "いつもお世話になっております。\n御見積書をお送りいたします。", items: [{ label: "御見積書 Q-2026-9801 (お見積金額 ¥60,000 税込)", pages: 1 }], totalPages: 2 });
  const doc = await PDFDocument.load(pdf);
  eq(doc.getPageCount(), 1, "FAX 送付状は A4 1 枚");
  eq(G.faxDocLabel(db(), { kind: "quote", id: "q_ds1" }), "御見積書 Q-2026-9801 (お見積金額 ¥60,000 税込)", "送付状の送付内容: 帳票の名前・番号・金額");
  const preview = await G.previewGeneralFax(u("u_ds_staff"), [], [{ kind: "quote", id: "q_ds1" }], { input: { subject: "御見積書送付のご案内", body: "テスト本文" }, to: "096-555-0001", toName: "架空 商事 御中", storeId: S });
  const quoteOnly = await G.previewGeneralFax(u("u_ds_staff"), [], [{ kind: "quote", id: "q_ds1" }]);
  eq((await PDFDocument.load(preview)).getPageCount(), (await PDFDocument.load(quoteOnly)).getPageCount() + 1, "送る内容の確かめ: 送付状が 1 枚目に付く (見積書のページ + 1)");
  const fax = await G.sendGeneralFax(u("u_ds_staff"), { to: "096-555-0001", toName: "架空 商事 御中", subject: "御見積書 Q-2026-9801", storeId: S, customerId: "c_ds", orderIds: [], staged: [], docs: [{ kind: "quote", id: "q_ds1" }], key: "k-ds-1", mode: "manual", cover: { subject: "御見積書送付のご案内", body: "テスト本文" } });
  eq([fax.status, fax.pages], ["manual", (await PDFDocument.load(quoteOnly)).getPageCount() + 1], "FAX 機で送る記録: 送付状を含めたページ数");
  const q1 = db().quotes.find((q) => q.id === "q_ds1");
  eq([q1.status, q1.sentVia], ["sent", "fax"], "FAX で送った見積は「送付済」(送付: FAX)");
  const log = db().commLogs.find((c) => c.relatedId === "q_ds1" && c.channel === "fax");
  ok(Boolean(log) && log.customerId === "c_ds" && /FAX 機で送信/.test(log.body) && log.body.includes("Q-2026-9801"), "案件のやりとりに「御見積書 … を FAX 機で送信しました」が残る");
  const again = await G.sendGeneralFax(u("u_ds_staff"), { to: "096-555-0001", toName: "架空 商事 御中", subject: "", storeId: S, customerId: "c_ds", orderIds: [], staged: [], docs: [{ kind: "quote", id: "q_ds1" }], key: "k-ds-1", mode: "manual", cover: { subject: "x", body: "y" } });
  eq([again.id, db().commLogs.filter((c) => c.relatedId === "q_ds1" && c.channel === "fax").length], [fax.id, 1], "同じ操作キーの 2 回目は同じ記録 (やりとりも二重にしない)");

  // 3. 案件のやりとり (書く・消す)
  const r1 = await act(u("u_ds_staff"), () => CCA.addCaseCommLog("q_ds1", form({ date: "2026-12-12", time: "", channel: "fax", direction: "outbound", contactName: "山田様", body: "見積書 FAX 送信済み", returnTo: "/cases/q_ds1#history" })));
  ok(/やりとりを記録しました/.test(r1.msg ?? ""), "案件のやりとりを記録できる");
  const mine = db().commLogs.find((c) => c.body === "見積書 FAX 送信済み");
  eq([mine?.channel, mine?.direction, mine?.relatedType, mine?.relatedId, mine?.customerId, mine?.contactName, mine?.at.slice(0, 10)], ["fax", "outbound", "quote", "q_ds1", "c_ds", "山田様", "2026-12-12"], "記録の内容: 手段 FAX・案件の見積・お客様・相手・日付 (12 月 12 日)");
  ok(db().auditLogs.some((a) => a.entity === "comm" && a.entityId === "q_ds1" && /案件のやりとりを記録/.test(a.summary)), "変更履歴に残る");
  const rEmpty = await act(u("u_ds_staff"), () => CCA.addCaseCommLog("q_ds1", form({ date: "2026-12-12", channel: "phone", body: "  " })));
  ok(/内容を入力/.test(rEmpty.err ?? ""), "内容が空なら断る");
  const rFuture = await act(u("u_ds_staff"), () => CCA.addCaseCommLog("q_ds1", form({ date: "2099-01-01", channel: "phone", body: "未来" })));
  ok(/今日より先/.test(rFuture.err ?? ""), "今日より先の日付は断る");
  const rOther = await act(u("u_ds_other"), () => CCA.addCaseCommLog("q_ds1", form({ date: "2026-12-12", channel: "phone", body: "ほかの店舗の社員の記録" })));
  ok(/やりとりを記録しました/.test(rOther.msg ?? ""), "ほかの店舗の社員も案件にやりとりを書ける (全社員が編集できる決まり)");
  const otherLog = db().commLogs.find((c) => c.body === "ほかの店舗の社員の記録");
  const d1 = await act(u("u_ds_staff"), () => CCA.deleteCaseCommLog(otherLog.id, form({ returnTo: "/cases/q_ds1" })));
  ok(/書いた本人/.test(d1.err ?? ""), "ほかの人が書いた記録は消せない (店舗スタッフ)");
  const d2 = await act(u("u_ds_mgr"), () => CCA.deleteCaseCommLog(mine.id, form({ returnTo: "/cases/q_ds1" })));
  ok(/削除しました/.test(d2.msg ?? "") && !db().commLogs.some((c) => c.id === mine.id), "その店舗の店長は消せる");
  ok(db().auditLogs.some((a) => a.entity === "comm" && a.action === "delete" && a.changes?.some((c) => c.field === "deletedRecord")), "削除は変更履歴に削除の前の内容を残す");
  const d3 = await act(u("u_ds_boss"), () => CCA.deleteCaseCommLog(log.id, form({ returnTo: "/cases/q_ds1" })));
  ok(/削除しました/.test(d3.msg ?? "") && !db().commLogs.some((c) => c.id === log.id) && db().faxMessages.some((f) => f.id === fax.id), "管理者はやりとりの FAX の行を消せる (FAX の送信の記録そのものは FAX の一覧に残る)");

  // 6. 顧客の FAX 番号の登録・変更
  const base = { name: "架空 新規", kana: "カクウシンキ", type: "individual", phone: "096-777-0000", postalCode: "", address: "熊本県テスト市テスト町9-9", storeId: S, preferredChannel: "phone", firstContactChannel: "phone", confirmDuplicate: "1" };
  const c1 = await act(u("u_ds_boss"), () => CA.createCustomer(form({ ...base, fax: "０９６－７７７－０００１" })));
  const created = db().customers.find((c) => c.name === "架空 新規");
  ok(/登録しました/.test(c1.msg ?? "") && created?.fax === "096-777-0001", "顧客の登録で FAX 番号を入れられる (全角でも 096-777-0001)");
  const c2 = await act(u("u_ds_boss"), () => CA.createCustomer(form({ ...base, name: "架空 携帯", phone: "096-777-1111", fax: "090-0000-1111" })));
  ok(/携帯電話/.test(c2.err ?? "") && !db().customers.some((c) => c.name === "架空 携帯"), "携帯電話の番号は FAX 番号として登録しない");
  const editBase = { name: "架空 商事", kana: "カクウショウジ", type: "corporate", phone: "096-555-0000", email: "info@example.test", postalCode: "", address: "熊本県テスト市テスト町1-2", preferredChannel: "phone", tags: "", notes: "", contacts: JSON.stringify([{ relation: "本人 (自宅)", name: "FAX", phone: "096-555-0001" }]) };
  const e1 = await act(u("u_ds_staff"), () => CA.updateCustomer("c_ds", form({ ...editBase, fax: "096-555-0001" })));
  const after = db().customers.find((c) => c.id === "c_ds");
  ok(/更新しました/.test(e1.msg ?? "") && after.fax === "096-555-0001", "顧客情報の変更で FAX 番号を入れられる");
  ok(!(after.contacts ?? []).some((c) => c.name === "FAX"), "「ほかの電話番号」の「FAX」と同じ番号は外す (二重にしない)");
  ok((after.contacts ?? []).some((c) => c.person && c.name === "山田"), "先方の担当者はそのまま (欄のない担当者は今の値を残す)");
  ok(db().auditLogs.some((a) => a.entity === "customer" && a.entityId === "c_ds" && a.changes?.some((c) => c.field === "fax" && c.after === "096-555-0001")), "変更履歴に FAX 番号の前後");
  const e2 = await act(u("u_ds_staff"), () => CA.updateCustomer("c_ds", form({ name: "架空 商事", kana: "カクウショウジ", type: "corporate", phone: "096-555-0000", postalCode: "", address: "熊本県テスト市テスト町1-2", preferredChannel: "phone", tags: "", notes: "" })));
  ok(/更新しました/.test(e2.msg ?? "") && db().customers.find((c) => c.id === "c_ds").fax === "096-555-0001", "FAX 番号の欄のないフォームからの保存では FAX 番号を消さない");
  const info2 = DS.sendDocInfo(db(), u("u_ds_staff"), { kind: "quote", id: "q_ds1" });
  eq([info2.recipients.fax?.value, info2.recipients.fax?.from], ["096-555-0001", "顧客情報の FAX 番号"], "帳票の FAX の送信先は顧客情報の FAX 番号から自動で入る");
  const FN = await imp("lib/fax/numbers.ts");
  eq(FN.matchSender(db(), "0965550001"), { kind: "customer", customerId: "c_ds", label: "架空 商事" }, "受信した FAX の送信元を顧客の FAX 番号で見分ける");

  // メールの送信の設定がないとき
  const m1 = await act(u("u_ds_staff"), () => DA.sendDocumentMessage(form({ doc: "q:q_ds1", channel: "email", to: "yamada@example.test", subject: "件名", message: "本文", back: "/quotes/q_ds1", errorTo: "/docs/send?doc=q%3Aq_ds1&via=email" })));
  ok(/メールの送信設定がありません/.test(m1.err ?? "") && m1.path === "/docs/send", "メールの送信設定がないときは送らずに送信の画面へ戻す");
  const m2 = await act(u("u_ds_staff"), () => DA.sendDocumentMessage(form({ doc: "zz", channel: "email", to: "a@example.test", message: "x" })));
  ok(/送る帳票が正しくありません/.test(m2.err ?? ""), "帳票の指定が正しくなければ断る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
