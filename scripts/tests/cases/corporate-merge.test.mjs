/**
 * お客様のご要望 2026-12-03「■1 法人顧客の重複登録」のテスト
 *   node scripts/tests/cases/corporate-merge.test.mjs   (npm run test:cases)
 * 1. 会社名の照合 (src/lib/company-name.ts): (株)・字体・現場の名前つき・住所の欄の会社名・事業名。個人のお名前は取り違えない
 * 2. 登録のときの重複の確認・顧客の検索・問合せ登録の候補
 * 3. 統合 (src/lib/corporate-merge.ts): 同じ売上を 1 件に・受注と予定と請求・入金の引き継ぎ・現場の名前・種別・変更履歴・何度でも同じ・問題があれば書かない
 * 4. 台帳の顧客に別の人の受注があるときは、その受注を動かさない (sales-reconcile.ts)
 * 5. 事業名: 案件の文から自動・人が選ぶ・見積書 / 請求書 / まとめ請求 / 納品書の「現場」・顧客の画面の登録・売上確定の画面の選択
 * データは一時フォルダーの JSON (サンプルデータ)。会社・お客様の名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-corporate-merge-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "corporate-merge-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-corporate-merge",
  CRON_SECRET: "test-cron-corporate-merge",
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

const N = await imp("lib/company-name.ts");
const corp = (name, tags = [], type = "corporate") => ({ name, type, tags });

section("1. 会社名の照合");
eq(N.companyHit("㈱架空ハウス", corp("(株)架空ハウス"))?.level, "same", "㈱ と (株) の違い");
eq(N.companyHit("架空ハウス 山田様邸", corp("(株)架空ハウス"))?.level, "prefix", "会社の名前 + 現場の名前");
eq(N.companyHit("かくう邸 架空ハウス", corp("(株)架空ハウス"))?.level, "contains", "現場の名前 + 会社の名前");
eq(N.companyHit("株式会社 髙木建設", corp("高木建設"))?.level, "same", "字体の違い (髙・高)");
eq(N.companyHit("KAKUU246", corp("ＫＡＫＵＵ２４６建設株式会社")), undefined, "短い書き方だけでは同じ会社と決めない");
eq(N.companyHit("架空 洋子", corp("架空 洋")), undefined, "個人のお名前で登録した法人 (不動産のオーナーなど) を、別の人のお名前と取り違えない");
eq(N.companyHit("山田建設", corp("建設")), undefined, "「建設」だけの名前は使わない");
eq(N.companyHit("山田 太郎", corp("(株)架空ハウス")), undefined, "関係のないお名前");
eq(N.companyHit("架空ハウス", corp("架空ハウス", [], "individual")), undefined, "個人の顧客は会社として照合しない");
ok(N.companyHit("架空ハウス", corp("(株)架空ハウス", [], "individual")), "種別が個人でも、名前に法人格があれば会社として照合する");
ok(N.companyInAddress("架空ハウス")(corp("(株)架空ハウス")), "住所の欄に会社名だけが書かれている");
ok(!N.companyInAddress("架空ハウス 1-2-3")(corp("(株)架空ハウス")), "番地のある住所は会社名とみなさない");
eq(N.brandTag("架空ホーム", ["架空"]), "事業名:架空ホーム/架空", "事業名のタグ");
eq(N.brandsOf({ tags: ["リピーター", "事業名:架空ホーム/架空"] }), [{ name: "架空ホーム", words: ["架空ホーム", "架空"] }], "タグから事業名を読む");
eq(N.companyHit("みほんホーム 竹下", corp("(株)本体建設", ["事業名:みほんホーム/みほん"]))?.level, "brand", "事業名のお名前 → 会社");
ok(N.hasLegalForm("(有)架空") && N.hasLegalForm("社会福祉法人 架空会") && !N.hasLegalForm("架空 太郎"), "法人格の書かれた名前");

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.filter((s) => s.kind === "store")[0].id;
const now = new Date().toISOString();
const cust = (id, code, name, extra = {}) => ({ id, code, name, kana: "", phone: "", postalCode: "", address: "", storeId: S, type: "individual", preferredChannel: "unknown", firstContactChannel: "unknown", tags: [], notes: "", createdAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z", ...extra });
const ledger = (id, number, customerId, date, total, site) => ({ id, number, customerId, storeId: S, title: "畳", category: "tatami", contractDate: date, total, status: "paid", workerIds: [], siteAddress: site, completedAt: date, salesDate: date, progressNotes: [{ id: `pn_${id}`, at: `${date}T09:00:00.000Z`, userId: "u_cm", kind: "complete", body: "売上台帳より取込 (テスト)" }], createdBy: "u_cm", createdAt: `${date}T09:00:00.000Z`, updatedAt: `${date}T09:00:00.000Z`, source: "import", sourceRef: `テスト店 売上.xlsx#${date.slice(0, 7)}!1` });
const slip = (no, customerId, date, total, site, worker) => ({ id: `o_s${no}`, number: `S-${no}`, customerId, storeId: S, title: "畳", category: "tatami", contractDate: date, total, status: "paid", workerIds: worker ? [worker] : [], siteAddress: site, completedAt: date, salesDate: date, progressNotes: [{ id: `pn_s${no}_fp`, at: `${date}T09:00:00.000Z`, userId: "u_cm", kind: "complete", body: `販売管理ソフトの売上明細より取込 (伝票№${no})` }], createdBy: "u_cm", createdAt: `${date}T09:00:00.000Z`, updatedAt: `${date}T09:00:00.000Z`, source: "import", sourceRef: `売上明細#伝票№${no}` });
const linked = (o, no) => ({ ...o, progressNotes: [...o.progressNotes, { id: `pn_s${no}_fp`, at: o.createdAt, userId: "u_cm", kind: "complete", body: `(伝票№${no})` }] });

await store.mutate((x) => {
  x.users.push({ id: "u_cm", name: "試験 太郎", email: "cm@example.test", role: "store_staff", title: "店舗", storeId: S, active: true, createdAt: now, updatedAt: now });
  x.customers.push(
    cust("c_s90001", "T-90001", "(株)架空ハウス", { type: "corporate", phone: "096-000-1111", address: "熊本市中央区架空町1-1" }),
    // 現場ごとに作られた顧客 (会社の名前 + 現場 / 現場の名前 + 住所の欄に会社名)
    cust("c_aaaaaaaaaa01", "C-90011", "架空ハウス 小串", { type: "corporate", address: "上益城郡架空町", area: "架空町", tags: ["法人・業者"], notes: "売上台帳から取込 (テスト.xlsx)" }),
    cust("c_aaaaaaaaaa02", "C-90012", "斉藤", { address: "架空ハウス", area: "架空ハウス", notes: "売上台帳から取込 (テスト.xlsx)" }),
    // 別の人の受注も持つ台帳の顧客 (同じ名字)
    cust("c_aaaaaaaaaa03", "C-90013", "山口", { address: "架空町", area: "架空町" }),
    cust("c_s90002", "T-90002", "山口 花子"),
    // 人が確かめて統合する顧客 (売上・予定・問い合わせ・請求・入金・領収書つき)
    cust("c_aaaaaaaaaa04", "C-90014", "kakuu建築設計", { type: "corporate", phone: "090-1111-2222", contacts: [{ id: "cc1", relation: "会社", phone: "096-000-2222" }], address: "熊本市東区見本西2-3-91", notes: "売上台帳から取込 (テスト.xlsx)" }),
    cust("c_s90003", "T-90003", "(株)Kakuu建築設計", { type: "corporate", phone: "096-000-2222", address: "熊本市東区見本西2丁目3-91" }),
    // 種別の誤り
    cust("c_s90004", "T-90004", "有限会社 架空商店"),
    cust("c_s90005", "T-90005", "(株)本体建設", { type: "corporate", address: "熊本市南区架空3-1" }),
    cust("c_aaaaaaaaaa05", "C-90015", "みほん 末川", { address: "熊本市南区見本町", area: "見本町" }),
  );
  x.orders.push(
    ledger("o_l1", "O-2030-0001", "c_aaaaaaaaaa01", "2030-07-10", 54824, "架空町"),
    slip(80001, "c_s90001", "2030-07-10", 54824, "小串様邸(架空町広崎1295-10)", "u_cm"),
    ledger("o_l2", "O-2030-0002", "c_aaaaaaaaaa02", "2030-01-13", 44880, "架空ハウス"),
    slip(80002, "c_s90001", "2030-01-12", 44880, "斉藤勇人様邸(合志市架空2695)"),
    // 山口: 1 件は会社の伝票と同じ売上、1 件は別の人 (伝票とひも付いている)
    ledger("o_l3", "O-2030-0003", "c_aaaaaaaaaa03", "2030-04-01", 44990, "架空町"),
    slip(80003, "c_s90001", "2030-04-01", 44990, "山口様邸新築工事(架空町1647)"),
    linked(ledger("o_l4", "O-2030-0004", "c_aaaaaaaaaa03", "2030-05-01", 99000, "架空町"), 80004),
    // Kakuu: 人が確かめた組 (金額は 1 円違い) と、新システムの受注
    ledger("o_l5", "O-2030-0005", "c_aaaaaaaaaa04", "2030-10-22", 138000, "見本町"),
    slip(80005, "c_s90003", "2030-10-21", 138001, "赤崎様邸(見本町1-9)"),
    { ...ledger("o_n1", "O-2030-0101", "c_aaaaaaaaaa04", "2030-11-25", 42240, "熊本市中央区架空801"), source: undefined, sourceRef: undefined, quoteId: "q_n1", status: "invoiced" },
    // 以前の移行で伝票とひも付いたとき、施工場所が地区だけになった受注
    linked(ledger("o_l6", "O-2030-0006", "c_s90005", "2030-03-01", 58080, "城南"), 80006),
    // 会社の別の現場 (同じ金額・同じ時期でもまとめない)
    ledger("o_l7", "O-2030-0007", "c_s90005", "2030-03-08", 18700, "架空マンション"),
    slip(80007, "c_s90005", "2030-03-07", 18700, "見本こども園網戸取付工事"),
    ledger("o_l8", "O-2030-0008", "c_aaaaaaaaaa05", "2030-03-03", 178200, "見本町"),
    slip(80008, "c_s90005", "2030-03-02", 178200, "みほん:末川様邸新築工事(南区見本町329-2)"),
  );
  x.quotes.push({ id: "q_n1", number: "Q-2030-0101", version: 1, customerId: "c_aaaaaaaaaa04", inquiryId: "inq_n1", storeId: S, title: "畳表替え", category: "tatami", items: [{ id: "qi", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 7040, amount: 42240 }], subtotal: 38400, discount: 0, tax: 3840, total: 42240, taxIncluded: true, status: "accepted", createdBy: "u_cm", createdAt: now, updatedAt: now });
  x.inquiries.push({ id: "inq_n1", number: "INQ-2030-0101", customerId: "c_aaaaaaaaaa04", storeId: S, channel: "phone", category: "tatami", summary: "表替え", detail: "", status: "won", receivedAt: now, createdBy: "u_cm", createdAt: now, updatedAt: now, media: "business" });
  x.schedule.push({ id: "ev_n1", title: "納品", kind: "delivery", date: "2030-11-25", storeId: S, assigneeIds: [], orderId: "o_n1", customerId: "c_aaaaaaaaaa04", source: "manual", createdAt: now });
  x.schedule.push({ id: "ev_l1", title: "納品", kind: "delivery", date: "2030-07-10", storeId: S, assigneeIds: [], customerId: "c_aaaaaaaaaa01", source: "import", createdAt: now });
  x.invoices.push({ id: "inv_n1", number: "INV-2030-0101", orderId: "o_n1", customerId: "c_aaaaaaaaaa04", storeId: S, issueDate: "2030-11-25", dueDate: "2030-12-25", items: [], subtotal: 38400, tax: 3840, total: 42240, paidAmount: 20000, status: "partially_paid", createdBy: "u_cm", createdAt: now, updatedAt: now });
  x.payments.push({ id: "pay_n1", invoiceId: "inv_n1", amount: 20000, method: "transfer", date: "2030-11-28", recordedBy: "u_cm", createdAt: now });
  (x.receipts ??= []).push({ id: "rc_n1", number: "R-2030-0101", invoiceId: "inv_n1", orderId: "o_n1", customerId: "c_aaaaaaaaaa04", storeId: S, addressee: "kakuu建築設計", honorific: "御中", purpose: "工事代", issueDate: "2030-11-28", amount: 20000, tax: 1818, parts: [], status: "active", issuedBy: "u_cm", createdAt: now, updatedAt: now });
  x.documents.push({ id: "doc_n1", kind: "quote", status: "extracted", storeId: S, fileName: "a.jpg", uploadedBy: "u_cm", uploadedAt: now, createdAt: now, extracted: { _case: { customerId: "c_aaaaaaaaaa04", inquiryId: "inq_n1" }, items: [] } });
});
const u = (id) => db().users.find((x) => x.id === id);

section("2. 登録のときの重複の確認・検索・問合せ登録の候補");
const D = await imp("lib/duplicates.ts");
{
  const r = D.findDuplicateCustomers(db(), { name: "架空ハウス 田中様邸" });
  ok(D.needsConfirmation(r) && r.check.some((m) => m.code === "T-90001"), "登録済みの会社の名前を含むお名前は、確認してからでないと登録できない");
  const r2 = D.findDuplicateCustomers(db(), { name: "田中", address: "架空ハウス" });
  ok(r2.check.some((m) => m.code === "T-90001" && /住所の欄/.test(m.reasons.join())), "住所の欄に会社名を書いたとき");
  ok(!D.needsConfirmation(D.findDuplicateCustomers(db(), { name: "無関係 次郎", phone: "090-0000-9999" })), "関係のないお客様は今までどおり登録できる");
  const L = await imp("lib/link-search.ts");
  ok(L.searchCustomers(db(), u("u_cm"), "株式会社架空ハウス").some((h) => h.code === "T-90001"), "顧客の検索: 株式会社 / (株) の違いでも見つかる");
  ok(L.searchCustomers(db(), u("u_cm"), "架空ハウス 小串様邸").some((h) => h.code === "T-90001"), "顧客の検索: 現場の名前つきでも会社が見つかる");
  const R = await imp("lib/reception.ts");
  const fields = { ...Object.fromEntries(["customerName", "companyName", "kana", "phone", "otherPhone", "email", "postalCode", "address", "summary", "detail", "memoText", "caseHint", "siteAddress"].map((k) => [k, ""])), appointments: [], uncertain: [], notes: [] };
  const m = R.matchReception(db(), u("u_cm"), { ...fields, customerName: "小串", companyName: "架空ハウス" });
  ok(m.customers[0]?.customer.code === "T-90001", "問合せ登録: 会社名の欄の会社が候補の先頭に出る");
  const RD = await imp("lib/reception-dup.ts");
  ok(RD.receptionNewCustomerChecks(db(), u("u_cm"), { ...fields, customerName: "小串", companyName: "架空ハウス" }).matches.some((x) => x.code === "T-90001"), "問合せ登録: 新規顧客にするときは会社の確認が要る");
  const CA = await imp("lib/actions/customers.ts");
  await act(u("u_cm"), () => CA.createCustomer(form({ name: "(株)新しい会社", type: "individual", storeId: S })));
  eq(db().customers.find((c) => c.name === "(株)新しい会社")?.type, "corporate", "法人格の書かれた名前は、種別を選び忘れても法人・施設");
  // 表記の違う同じ会社 (英字とカタカナ。お客様のご連絡 2026-12-10「■13」: WOODSTYLE / ウッドスタイル)
  await store.mutate((x) => {
    x.customers.push({ id: "c_kana_t1", code: "T-90901", name: "カクウスタイル", type: "individual", phone: "", postalCode: "", address: "", storeId: S, preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  });
  eq(D.companyKanaKey("株式会社KAKUUSTYLE", "カブシキガイシャ カクウスタイル"), "カクウスタイル", "会社の読み: 法人格の読みと空白を除く");
  eq(D.companyKanaKey("かくうすたいる", ""), "カクウスタイル", "カタカナ・ひらがなだけのお名前はお名前を読みにする");
  eq(D.companyKanaKey("田中", ""), "", "漢字だけで読みのないお名前は比べない");
  const k1 = D.findDuplicateCustomers(db(), { name: "株式会社KAKUUSTYLE", kana: "カクウスタイル" });
  ok(D.needsConfirmation(k1) && k1.check.some((m) => m.code === "T-90901" && /読み/.test(m.reasons.join())), "英字の会社名と同じ読みのカタカナの登録は「表記の違う同じ会社の可能性」");
  ok(D.linkCandidates(k1).check.some((m) => m.code === "T-90901"), "紐付けの候補にも出る");
  ok(!D.findDuplicateCustomers(db(), { name: "加久 素多居留", kana: "カクウスタイル" }).check.some((m) => m.code === "T-90901"), "どちらも会社でないときは読みだけで候補にしない (個人の同じ読みは多い)");
}

section("3. 統合");
const CM = await imp("lib/corporate-merge.ts");
const spec = {
  slips: [{ no: "80004", code: "90002" }, { no: "80006", code: "90005", site: "阪口様邸新築工事(架空市城南町198)みほん" }],
  merges: [{ from: "C-90014", to: "T-90003", reason: "同じ会社 (住所・電話番号が同じ)", site: "", pairs: [{ ledger: ["O-2030-0005"], slips: ["S-80005"] }] }],
  fields: [],
  brands: [{ code: "T-90005", name: "みほんホーム", words: ["みほん"] }],
};
const run = () => store.mutate((x) => CM.applyCorporateMerge(x, spec, { now, userId: "u_cm", newId: (p) => `${p}_t${Math.random().toString(36).slice(2, 8)}`, audit: (e) => store.addAudit(x, { userId: "u_cm", ...e }) }));
{
  const p = CM.planCorporateMerge(db(), spec);
  eq(p.problems, [], "実行できない理由はない");
  ok(!p.pairs.some((x) => x.ledgerIds.includes("o_l7")), "会社の別の現場は、同じ金額でもまとめない");
  const bad = CM.planCorporateMerge(db(), { merges: [{ from: "C-90014", to: "T-90003", reason: "x", pairs: [{ ledger: ["O-2030-0005"], slips: ["S-80001"] }] }, { from: "C-99999", to: "T-99999", reason: "x" }] });
  ok(bad.problems.length >= 2, "金額・お客様の合わない組、見つからない顧客は断る");
  let threw = false;
  try {
    await store.mutate((x) => CM.applyCorporateMerge(x, { merges: [{ from: "C-99999", to: "T-99999", reason: "x" }] }, { now, userId: "u_cm", newId: (q) => q, audit: () => {} }));
  } catch {
    threw = true;
  }
  ok(threw && db().customers.some((c) => c.code === "C-90014"), "問題があれば何も書かない");
  const totalBefore = db().orders.filter((o) => !o.id.startsWith("o_s")).reduce((a, o) => a + o.total, 0);
  const nOrders = db().orders.length;
  const r = await run();
  const o = (id) => db().orders.find((x) => x.id === id);
  const c = (code) => db().customers.find((x) => x.code === code);
  eq([r.duplicateOrders, db().orders.length], [5, nOrders - 5], "同じ売上の 5 件を 1 件に (伝票の受注だけが消える)");
  eq(db().orders.filter((x) => !x.id.startsWith("o_s")).reduce((a, x) => a + x.total, 0), totalBefore, "台帳の売上・新システムの受注の金額は変わらない");
  ok(!c("C-90011") && !c("C-90012") && !c("C-90014") && !c("C-90015"), "現場ごとの顧客はなくなる");
  eq([o("o_l1").customerId, o("o_l2").customerId], ["c_s90001", "c_s90001"], "受注は会社の顧客へ");
  eq([o("o_l1").siteAddress, o("o_l2").siteAddress], ["小串様邸(架空町広崎1295-10)", "斉藤勇人様邸(合志市架空2695)"], "現場の名前と住所は受注の施工場所に残る");
  ok(o("o_l1").workerIds.includes("u_cm") && o("o_l1").progressNotes.some((n) => n.id.startsWith("pn_s80001")), "伝票の施工担当・明細も引き継ぐ");
  eq(db().schedule.find((e) => e.id === "ev_l1").customerId, "c_s90001", "予定も会社の顧客へ");
  eq([o("o_n1").customerId, db().quotes.find((q) => q.id === "q_n1").customerId, db().inquiries.find((i) => i.id === "inq_n1").customerId, db().schedule.find((e) => e.id === "ev_n1").customerId, db().invoices.find((i) => i.id === "inv_n1").customerId, db().receipts.find((x) => x.id === "rc_n1").customerId], Array(6).fill("c_s90003"), "問い合わせ・見積・受注・予定・請求書・領収書を引き継ぐ");
  const inv = db().invoices.find((i) => i.id === "inv_n1");
  eq([inv.total, inv.paidAmount, inv.status, db().payments.find((p) => p.id === "pay_n1").amount], [42240, 20000, "partially_paid", 20000], "請求・入金の金額と状態は変わらない");
  eq(db().documents.find((x) => x.id === "doc_n1").extracted._case.customerId, "c_s90003", "読み取り途中の見積書のお客様も");
  ok((c("T-90003").contacts ?? []).some((x) => x.phone === "090-1111-2222") && !(c("T-90003").contacts ?? []).some((x) => x.phone === "096-000-2222"), "会社にない電話番号だけを足す");
  ok(!/売上台帳から取込/.test(c("T-90003").notes) && c("T-90003").tags.includes("旧コード:C-90014"), "移行の注記は持ち込まず、旧コードは残す (旧コードで検索できる)");
  eq(o("o_l6").siteAddress, "阪口様邸新築工事(架空市城南町198)みほん", "地区だけの施工場所に、伝票の現場の名前・住所を入れる");
  eq(c("T-90004").type, "corporate", "法人格の書かれた個人 → 法人・施設");
  ok(c("T-90005").tags.includes("事業名:みほんホーム/みほん"), "事業名を登録");
  eq([o("o_l8").customerId, o("o_l8").siteAddress], ["c_s90005", "みほん:末川様邸新築工事(南区見本町329-2)"], "事業名の現場も会社の顧客へ");

  section("4. 別の人の受注を持つ台帳の顧客");
  eq(o("o_l3").customerId, "c_s90001", "会社の売上は会社の顧客へ");
  eq(o("o_l4").customerId, "c_aaaaaaaaaa03", "同じ名字の別の人の受注は動かさない (会社に関わらない付け替えはしない)");
  ok(c("C-90013"), "台帳の顧客は残る");

  section("変更履歴と、削除した顧客の画面");
  const logs = db().auditLogs;
  const del = logs.find((l) => l.entity === "customer" && l.action === "delete" && l.entityId === "c_aaaaaaaaaa02");
  ok(del?.changes.some((x) => x.field === "mergeInto" && x.after === "c_s90001") && del?.changes.some((x) => x.field === "deletedRecord" && x.before.name === "斉藤"), "統合先と削除の前の登録内容を残す");
  ok(logs.some((l) => l.entity === "order" && l.entityId === "o_s80001" && l.action === "delete" && /O-2030-0001/.test(l.summary)), "まとめた伝票の受注の記録");
  ok(logs.some((l) => l.entity === "order" && l.entityId === "o_l1" && l.changes?.some((x) => x.field === "customerId")), "受注の付け替えの記録");
  const DEL = await imp("lib/customer-delete.ts");
  eq(DEL.deletedCustomerOf(db(), "c_aaaaaaaaaa01")?.mergedInto, "c_s90001", "以前のリンクは統合先の画面へ");
  const r2 = await run();
  eq([r2.duplicateOrders, r2.movedOrders, r2.mergedCustomers, r2.sites, r2.types, r2.brands], [0, 0, 0, 0, 0, 0], "もう一度実行しても何も変わらない");
  ok(o("o_l7") && db().orders.some((x) => x.id === "o_s80007"), "会社の別の現場はそれぞれ残る");
}

section("4b. 人が確かめた同じ売上の組 (個人・得意先どうし。お客様のご連絡 2026-12-03「■4・■6」)");
{
  await store.mutate((x) => {
    x.customers.push(
      cust("c_bbbbbbbbbb01", "C-90021", "塚木", { address: "菊池郡架空町", area: "架空町", notes: "売上台帳から取込 (テスト.xlsx)" }),
      cust("c_s90021", "T-90021", "塚脇 稔", { address: "菊池郡架空町5-16" }),
      cust("c_s90022", "T-90022", "現場 次郎", { address: "熊本市見本4-38" }),
      cust("c_s90023", "T-90023", "(株)例示ケア", { type: "corporate", address: "熊本市架空7-3" }),
      // 予定表の仮のお客様から正式な登録にした得意先 (ID が得意先の形ではない)
      cust("c_bbbbbbbbbb02", "C-90022", "高田", { address: "架空市", area: "架空" }),
      cust("cust_promoted", "C-90023", "髙田 幹雄", { address: "架空市3904" }),
      cust("c_s90031", "T-90031", "例示の宿", { type: "corporate", phone: "0967-00-0811", address: "架空市黒川1230", notes: "【販売管理ソフト】得意先コード: 90031" }),
      cust("c_s90032", "T-90032", "みほんホテル架空リゾート", { type: "corporate", phone: "0967-00-0811", address: "架空市黒川1230" }),
      cust("c_s90033", "T-90033", "例示の宿 東京店", { type: "corporate", phone: "03-0000-7175", address: "東京都架空区瀬田4丁目29-11", notes: "【販売管理ソフト】得意先コード: 90033" }),
    );
    x.orders.push(
      ledger("o_p1", "O-2030-0101", "c_bbbbbbbbbb01", "2030-11-10", 213400, "架空町"),
      slip("80101", "c_s90021", "2030-11-10", 213400, "菊池郡架空町5-16", "u_cm"),
      ledger("o_p2", "O-2030-0102", "c_s90022", "2030-11-02", 345400, "架空"),
      slip("80102", "c_s90023", "2030-11-02", 345400, "熊本市架空7-3", "u_cm"),
      ledger("o_p3", "O-2030-0103", "c_bbbbbbbbbb02", "2030-11-04", 20900, "架空市"),
      slip("80103", "cust_promoted", "2030-11-04", 20900, "架空市3904"),
      // 同じ得意先の別の受注は動かさない
      ledger("o_p4", "O-2030-0104", "c_s90022", "2029-05-01", 8800, "架空"),
    );
  });
  const spec2 = {
    merges: [{ from: "T-90031", to: "T-90032", reason: "名称変更 (お客様の確認)", oldName: "例示の宿" }, { from: "T-90033", to: "T-90032", reason: "同じ会社 (お客様の確認)" }],
    pairs: [
      { ledger: ["O-2030-0101"], slips: ["S-80101"], reason: "お客様の確認" },
      { ledger: ["O-2030-0102"], slips: ["S-80102"], reason: "お客様の確認" },
      { ledger: ["O-2030-0103"], slips: ["S-80103"], reason: "お客様の確認" },
    ],
  };
  const apply = (sp) => store.mutate((x) => CM.applyCorporateMerge(x, sp, { now, userId: "u_cm", newId: (p) => `${p}_t${Math.random().toString(36).slice(2, 8)}`, audit: (e) => store.addAudit(x, { userId: "u_cm", ...e }) }));
  const p = CM.planCorporateMerge(db(), spec2);
  eq([p.problems, p.confirmed.length, p.pairs.length], [[], 3, 0], "確かめた 3 組だけ (ほかの組を巻き込まない)");
  ok(CM.corporateMergeCsv(db(), p).includes("O-2030-0102"), "一覧の CSV に出る");
  const bad = CM.planCorporateMerge(db(), { pairs: [{ ledger: ["O-2030-0101"], slips: ["S-80102"], reason: "x" }, { ledger: ["O-2030-0999"], slips: ["S-80103"], reason: "x" }, { ledger: ["O-2030-0103"], slips: ["O-2030-0104"], reason: "x" }] });
  eq(bad.problems.length, 3, "金額の合わない組・見つからない受注・伝票の受注でないものは断る");
  const n0 = db().orders.length;
  const sum0 = db().orders.filter((x) => !x.id.startsWith("o_s")).reduce((a, x) => a + x.total, 0);
  const r = await apply(spec2);
  const o = (id) => db().orders.find((x) => x.id === id);
  const c = (code) => db().customers.find((x) => x.code === code);
  eq([r.duplicateOrders, r.duplicateAmount, db().orders.length, db().orders.filter((x) => !x.id.startsWith("o_s")).reduce((a, x) => a + x.total, 0)], [3, 213400 + 345400 + 20900, n0 - 3, sum0], "伝票の受注 3 件だけが消える (台帳の金額・売上日はそのまま)");
  eq([o("o_p1").customerId, o("o_p2").customerId, o("o_p3").customerId, o("o_p4").customerId], ["c_s90021", "c_s90023", "cust_promoted", "c_s90022"], "お客様は伝票の得意先へ (ほかの受注は動かさない)");
  ok(!c("C-90021") && !c("C-90022") && c("T-90022"), "台帳の顧客はまとめて消し、得意先の顧客は残す");
  ok(!/塚木|高田/.test(o("o_p1").siteAddress + o("o_p3").siteAddress), `個人のお名前を施工場所に入れない (${o("o_p1").siteAddress} / ${o("o_p2").siteAddress} / ${o("o_p3").siteAddress})`);
  ok(o("o_p1").workerIds.includes("u_cm") && o("o_p1").progressNotes.some((x) => x.id.startsWith("pn_s80101")), "伝票の施工担当・明細を引き継ぐ");
  ok(o("o_p2").progressNotes.some((x) => x.kind === "change" && /T-90022 現場 次郎/.test(x.body) && /T-90023/.test(x.body)), "台帳に書かれていたお客様を経過メモに残す");
  ok(!o("o_p1").progressNotes.some((x) => x.kind === "change"), "台帳の顧客をまとめたときは経過メモを足さない (旧コードのタグに残る)");
  const log = db().auditLogs.filter((l) => l.entity === "order" && l.entityId === "o_p1").at(-1);
  ok(/^お客様の重複の統合/.test(log.summary), `個人の組は「お客様の重複の統合」 (${log.summary})`);
  ok(c("T-90032").tags.includes("旧名:例示の宿") && c("T-90032").tags.includes("旧コード:T-90031"), "以前の名前・旧コードで検索できる");
  ok(/東京都架空区瀬田4丁目29-11/.test(c("T-90032").notes) && !/黒川1230/.test(c("T-90032").notes), "統合先と違う住所だけをメモに残す");
  ok((c("T-90032").contacts ?? []).some((x) => x.phone === "03-0000-7175"), "統合先にない電話番号を残す");
  const r2 = await apply(spec2);
  eq([r2.duplicateOrders, r2.movedOrders, r2.mergedCustomers], [0, 0, 0], "もう一度実行しても何も変わらない");
}

section("4c. お客様が確かめた売上の訂正 (お客様のご連絡 2026-12-04: 正しい金額・二重登録の取り消し・売上の店舗)");
{
  const S2 = db().stores.filter((s) => s.kind === "store")[1].id;
  await store.mutate((x) => {
    x.customers.push(cust("c_s90041", "T-90041", "上野 試験"), cust("c_s90042", "T-90042", "中山 試験"), cust("c_s90043", "T-90043", "宮田 試験"));
    x.orders.push(
      { ...ledger("o_q1", "O-2030-0301", "c_s90041", "2030-11-06", 87000, "花園"), amounts: { fusuma: 85800, misc: 3300, discount: -2100 } },
      { ...slip("80301", "c_s90041", "2030-11-06", 82000, "熊本市西区花園7-42", "u_cm"), amounts: { fusuma: 85800, misc: 3300, discount: -7100 } },
      ledger("o_q2", "O-2030-0302", "c_s90042", "2030-11-05", 132000, "鶴羽田"),
      ledger("o_q3", "O-2030-0303", "c_s90042", "2030-11-06", 132000, "鶴羽田"),
      slip("80304", "c_s90043", "2030-11-13", 13950, "熊本市南区架空3-7"),
      slip("80305", "c_s90043", "2030-11-13", 13950, "熊本市南区架空3-7"),
      { ...ledger("o_q6", "O-2030-0306", "c_s90043", "2030-10-01", 5000, "架空"), source: undefined },
    );
    x.schedule.push(
      { id: "ev_q2a", title: "(鶴羽田) 中山 引き取り", kind: "pickup", date: "2030-11-02", storeId: S, orderId: "o_q2", customerId: "c_s90042", assigneeIds: [], createdBy: "u_cm", createdAt: now, updatedAt: now, source: "import" },
      { id: "ev_q4a", title: "(架空) 宮田 納品", kind: "delivery", date: "2030-11-13", storeId: S, orderId: "o_s80304", customerId: "c_s90043", assigneeIds: [], createdBy: "u_cm", createdAt: now, updatedAt: now, source: "import" },
    );
  });
  const spec3 = {
    pairs: [{ ledger: ["O-2030-0301"], slips: ["S-80301"], reason: "同じ売上 (お客様の確認)", total: 82000 }],
    duplicates: [
      { remove: "O-2030-0302", keep: "O-2030-0303", reason: "二重登録 (お客様の確認)" },
      { remove: "S-80305", keep: "S-80304", reason: "コンパスで削除した伝票 (お客様の確認)" },
    ],
    stores: [{ number: "S-80304", store: S2, reason: "売上は 2 店舗目 (お客様の確認)" }],
  };
  const apply = (sp) => store.mutate((x) => CM.applyCorporateMerge(x, sp, { now, userId: "u_cm", newId: (p) => `${p}_t${Math.random().toString(36).slice(2, 8)}`, audit: (e) => store.addAudit(x, { userId: "u_cm", ...e }) }));
  const p = CM.planCorporateMerge(db(), spec3);
  eq([p.problems, p.confirmed.map((x) => x.total), p.duplicates.length, p.stores.length, p.pairs.length], [[], [82000], 2, 1, 0], "確かめた組・二重登録・店舗の訂正だけ");
  const csv = CM.corporateMergeCsv(db(), p);
  ok(/二重登録の取り消し/.test(csv) && /売上の店舗/.test(csv) && /正しい金額 82000/.test(csv), "一覧の CSV に出る");
  const bad = CM.planCorporateMerge(db(), {
    pairs: [{ ledger: ["O-2030-0301"], slips: ["S-80301"], reason: "x", total: 83000 }],
    duplicates: [{ remove: "O-2030-0302", keep: "O-2030-0301", reason: "x" }, { remove: "O-2030-0306", keep: "O-2030-0303", reason: "x" }],
    stores: [{ number: "S-80304", store: "nowhere", reason: "x" }, { number: "O-2030-0306", store: S2, reason: "x" }],
  });
  eq(bad.problems.length, 5, `台帳・伝票と違う金額・金額やお客様の違う二重登録・新システムの受注・ない店舗は断る (${bad.problems.join(" / ")})`);
  ok(CM.planCorporateMerge(db(), { pairs: [{ ledger: ["O-2030-0301"], slips: ["S-80301"], reason: "x" }] }).problems.some((x) => /金額が合いません/.test(x)), "正しい金額がなければ、金額の違う組はまとめない (今までどおり)");
  const sum = () => db().orders.filter((x) => x.status !== "cancelled").reduce((a, x) => a + x.total, 0);
  const sum0 = sum();
  const n0 = db().orders.length;
  const r = await apply(spec3);
  const o = (id) => db().orders.find((x) => x.id === id);
  eq([r.totals, r.cancelled, r.stores, r.duplicateOrders], [1, 2, 1, 1], "金額 1・取り消し 2・店舗 1・まとめた伝票 1");
  eq([o("o_q1").total, o("o_q1").amounts.discount, Boolean(o("o_s80301"))], [82000, -7100, false], "残す台帳の受注を確かめた金額に (品目ごとの金額も伝票のもの)");
  eq(sum0 - sum(), 87000 - 82000 + 132000 + 82000 + 13950, "売上の合計は、二重の分と金額の差だけ減る");
  eq(db().orders.length, n0 - 1, "取り消した受注は消さずに残す (まとめた伝票の受注だけ消える)");
  ok(o("o_q2").deleted && o("o_q2").status === "cancelled" && o("o_q2").deleted.prevStatus === "paid" && o("o_s80305").status === "cancelled", "二重登録は削除済み (取消)");
  eq(db().schedule.find((e) => e.id === "ev_q2a").orderId, "o_q3", "取り消した受注の予定は残す受注へ");
  ok(o("o_q3").progressNotes.some((x) => x.kind === "change" && /O-2030-0302/.test(x.body)), "残す受注の経過メモに残す");
  eq([o("o_s80304").storeId, db().schedule.find((e) => e.id === "ev_q4a").storeId], [S2, S2], "売上の店舗を訂正 (予定も)");
  const logs = db().auditLogs.filter((l) => ["o_q1", "o_q2", "o_s80304"].includes(l.entityId));
  ok(logs.some((l) => l.entityId === "o_q1" && l.changes?.some((c) => c.field === "total" && c.before === 87000 && c.after === 82000)), "金額の訂正の変更履歴 (前後)");
  ok(logs.some((l) => l.entityId === "o_q2" && l.action === "delete" && l.changes?.some((c) => c.field === "mergeInto" && c.after === "o_q3")), "取り消しの変更履歴 (残す受注)");
  ok(logs.some((l) => l.entityId === "o_s80304" && l.changes?.some((c) => c.field === "storeId" && c.after === S2)), "店舗の訂正の変更履歴");
  const again = CM.planCorporateMerge(db(), spec3);
  eq([again.problems, again.confirmed.length, again.duplicates.length, again.stores.length], [[], 0, 0, 0], "もう一度確かめると何も残らない");
  const r2 = await apply(spec3);
  eq([r2.totals, r2.cancelled, r2.stores, r2.duplicateOrders], [0, 0, 0, 0], "もう一度実行しても何も変わらない");
}

section("5. 事業名を請求書などに明記する");
{
  const B = await imp("lib/customer-brands.ts");
  const PD = await imp("lib/pdf/data.ts");
  const AB = await imp("lib/actions/customer-brands.ts");
  await store.mutate((x) => {
    const base = { customerId: "c_s90005", storeId: S, category: "tatami", createdBy: "u_cm", createdAt: now, updatedAt: now };
    x.inquiries.push({ ...base, id: "inq_b1", number: "INQ-2030-0201", channel: "phone", summary: "宇都宮様邸の新築", detail: "みほんの現場。担当は前田様", status: "won", receivedAt: now, media: "business" });
    x.quotes.push({ ...base, id: "q_b1", number: "Q-2030-0201", version: 1, inquiryId: "inq_b1", title: "畳新調", items: [{ id: "qi1", name: "畳 新調", qty: 6, unit: "畳", unitPrice: 17500, amount: 105000 }], subtotal: 95455, discount: 0, tax: 9545, total: 105000, taxIncluded: true, status: "accepted", siteAddress: "宇城市架空町糸石3238-1", orderId: "o_b1" });
    x.orders.push({ ...base, id: "o_b1", number: "O-2030-0201", quoteId: "q_b1", title: "畳新調", total: 105000, status: "completed", contractDate: "2030-12-03", completedAt: "2030-12-10", salesDate: "2030-12-10", siteAddress: "宇城市架空町糸石3238-1", progressNotes: [], workerIds: [] });
    x.invoices.push({ ...base, id: "inv_b1", number: "INV-2030-0201", orderId: "o_b1", issueDate: "2030-12-10", dueDate: "2031-01-10", items: [], subtotal: 95455, tax: 9545, total: 105000, paidAmount: 0, status: "issued" });
    x.orders.push({ ...base, id: "o_b2", number: "O-2030-0202", title: "畳表替え", total: 132000, status: "completed", contractDate: "2030-12-03", completedAt: "2030-12-11", salesDate: "2030-12-11", siteAddress: "熊本市中央区架空2-3", progressNotes: [], workerIds: [] });
    x.invoices.push({ ...base, id: "inv_b3", number: "INV-2030-0203", orderId: "o_b1", orderIds: ["o_b1", "o_b2"], orderLines: [{ orderId: "o_b1", number: "O-2030-0201", title: "畳新調", site: "宇城市架空町糸石3238-1", amount: 105000 }, { orderId: "o_b2", number: "O-2030-0202", title: "畳表替え", site: "熊本市中央区架空2-3", amount: 132000 }], periodTo: "2030-12-20", issueDate: "2030-12-20", dueDate: "2031-01-31", items: [], subtotal: 215455, tax: 21545, total: 237000, paidAmount: 0, status: "issued" });
  });
  const inv = (id) => db().invoices.find((i) => i.id === id);
  eq(B.caseBrandOf(db(), "o_b1").brand, "みほんホーム", "問い合わせの内容の言葉から自動");
  eq(B.caseBrandOf(db(), "o_b2").brand, undefined, "言葉のない案件は会社の案件");
  ok(/^みほんホームの現場　宇城市/.test(PD.invoicePdfData(db(), inv("inv_b1")).siteAddress ?? ""), "請求書の「現場」に事業名を明記");
  ok(/^みほんホームの現場/.test(PD.quotePdfData(db(), db().quotes.find((q) => q.id === "q_b1")).siteAddress ?? ""), "見積書の「現場」");
  ok(/^みほんホームの現場/.test(PD.deliveryPdfData(db(), db().orders.find((o) => o.id === "o_b1"), "2030-12-10").siteAddress ?? ""), "納品書の「現場」");
  const lines = PD.invoicePdfData(db(), inv("inv_b3")).items;
  ok(/現場: みほんホームの現場　宇城市/.test(lines[0].spec) && /現場: 熊本市中央区/.test(lines[1].spec), "まとめ請求は、その事業の案件の行だけに明記");
  ok(!PD.invoicePdfData(db(), inv("inv_b3")).siteAddress, "まとめ請求の見出しには出さない");
  const r = await act(u("u_cm"), () => AB.saveCaseBrand("o_b2", form({ brand: "みほんホーム", returnTo: "/orders/o_b2" })));
  ok(/みほんホーム/.test(r.msg ?? "") && B.caseBrandOf(db(), "o_b2").source === "chosen", "言葉のない案件は、人が選べる");
  await act(u("u_cm"), () => AB.saveCaseBrand("q_b1", form({ brand: "none", returnTo: "/quotes/q_b1" })));
  eq([B.caseBrandOf(db(), "o_b1").brand, PD.invoicePdfData(db(), inv("inv_b1")).siteAddress?.startsWith("みほん")], [undefined, false], "「事業名なし」を選べば印字しない (見積で選んでも受注・請求書にそろう)");
  await act(u("u_cm"), () => AB.saveCaseBrand("o_b1", form({ brand: "auto", returnTo: "/orders/o_b1" })));
  eq(B.caseBrandOf(db(), "inq_b1").brand, "みほんホーム", "自動に戻す");
  const bad = await act(u("u_cm"), () => AB.saveCaseBrand("o_n1", form({ brand: "みほんホーム" })));
  ok(/事業名が登録されていません/.test(bad.err ?? ""), "事業名のない会社の案件では選べない");
  eq(B.siteWithBrand("みほんホーム", "みほんホーム 山田様邸"), "みほんホーム 山田様邸", "現場に書いてあれば重ねて書かない");
  eq(B.siteWithBrand("みほんホーム", undefined), "みほんホームの現場", "現場住所がなくても明記");
  await act(u("u_cm"), () => AB.saveCustomerBrand("c_s90001", form({ brandName: "架空リフォーム", brandWords: "架空リフォ, 架リフォ" })));
  eq(N.brandsOf(db().customers.find((c) => c.id === "c_s90001")), [{ name: "架空リフォーム", words: ["架空リフォーム", "架空リフォ", "架リフォ"] }], "会社の画面で事業名を登録");
  await act(u("u_cm"), () => AB.saveCustomerBrand("c_s90001", form({ removeBrand: "架空リフォーム" })));
  eq(N.brandsOf(db().customers.find((c) => c.id === "c_s90001")), [], "事業名を外す");
  // 売上確定・請求書発行の画面で選ぶ
  const SA = await imp("lib/actions/sales.ts");
  await store.mutate((x) => Object.assign(x.orders.find((o) => o.id === "o_b2"), { workStaff: { survey: [], pickup: [], delivery: [], install: [], none: ["survey", "pickup", "delivery", "install"], confirmedAt: now, confirmedBy: "u_cm" } }));
  const s = await act(u("u_cm"), () => SA.saveSales("o_b2", form({ intent: "save", workDetails: "表替え", caseBrand: "none", workStaffSent: "1", "workStaff.survey": "u_cm", "workStaff.pickup": "u_cm", "workStaff.delivery": "u_cm", "workStaff.install.none": "1" })));
  ok(!s.err && B.caseBrandOf(db(), "o_b2").source === "chosen" && !B.caseBrandOf(db(), "o_b2").brand, `売上確定の画面の選択を保存 ${s.err ?? ""}`);
}

section("見積の手入力 (■2): 明細は空から");
{
  const src = fs.readFileSync(path.join(root, "src/components/features/QuoteEditor.tsx"), "utf8");
  ok(!/p_misc/.test(src) && !/products\.find\(\(p\) => p\.category === \(defaultCategory/.test(src), "畳処分・諸経費などの商品を最初から入れない");
  ok(/rows\.length === 0/.test(src) && /明細を追加/.test(src), "空のときは「明細を追加」を出す");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log(" ✗", f);
  process.exit(1);
}
