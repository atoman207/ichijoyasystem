/**
 * 顧客住所と現場住所の管理・予定表の問い合わせ登録ボタン (お客様のご要望 2026-12-01 14:26「■1」「■2」) のテスト
 *   node scripts/tests/schedule/case-places.test.mjs   (npm run test:schedule)
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)。地域・人の名前は架空のもの
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-case-places-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "case-places-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-case-places",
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
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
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

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const admin = db().users.find((u) => u.active && u.role === "admin");
const staff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const otherStaff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "chuo");
const A = await imp("lib/maps/address.ts");
const CSI = await imp("lib/maps/case-site.ts");
const CP = await imp("lib/maps/case-places.ts");
const PV = await imp("lib/maps/place-view.ts");
const RS = await imp("lib/maps/resolve.ts");
const LBL = await imp("lib/schedule-label.ts");
const CQ = await imp("lib/actions/case-quick.ts");
const QA = await imp("lib/actions/quotes.ts");
const IA = await imp("lib/actions/inquiries.ts");
const OA = await imp("lib/actions/orders.ts");
const SA = await imp("lib/actions/schedule.ts");
const CC = await imp("lib/actions/case-content.ts");
const D = await imp("lib/maps/documents.ts");
const RC = await imp("lib/request-context.ts");
const DBS = await imp("lib/db/schedule.ts");
const { makePdf } = await import(path.join(root, "scripts/tests/maps/pdfs.mjs"));
const now = new Date().toISOString();
const future = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const get = (col, id) => db()[col].find((x) => x.id === id);
const ret = "/schedule?view=week";
const OFFICE = "合志市工業団地1-1";
const SITE = "熊本市東区築地1-2-3";

await store.mutate((x) => {
  const cust = (id, code, name, type, address) => x.customers.push({ id, code, name, kana: "", type, phone: "", postalCode: "", address, storeId: "koshi", preferredChannel: "phone", firstContactChannel: "unknown", tags: [], notes: "", createdAt: now, updatedAt: now });
  cust("c_p_corp", "C-91001", "見本工務店", "corporate", OFFICE);
  cust("c_p_ind", "C-91002", "見本 太郎", "individual", "合志市須屋12-3");
  const inq = (id, number, customerId, extra = {}) => x.inquiries.push({ id, number, customerId, contactName: "見本", channel: "phone", storeId: "koshi", category: "tatami", summary: "表替え", detail: "", status: "in_progress", receivedAt: now, createdBy: staff.id, updatedAt: now, ...extra });
  const ev = (id, extra) => x.schedule.push({ id, title: "見本工務店 様 見積り", kind: "survey", date: future(5), slot: "am", storeId: "koshi", assigneeIds: [staff.id], source: "manual", createdBy: staff.id, createdAt: now, updatedBy: staff.id, updatedAt: now, ...extra });
  const items = [{ id: "qi1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }];
  const quote = (id, number, customerId, extra = {}) => x.quotes.push({ id, number, version: 1, customerId, storeId: "koshi", title: "畳表替え", category: "tatami", items, subtotal: 60000, discount: 0, taxRate: 0.1, tax: 5454, total: 60000, taxIncluded: true, status: "approved", createdBy: staff.id, createdAt: now, updatedAt: now, ...extra });
  const order = (id, number, customerId, extra = {}) => x.orders.push({ id, number, customerId, storeId: "koshi", title: "畳表替え", category: "tatami", contractDate: now.slice(0, 10), total: 60000, status: "confirmed", workerIds: [], siteAddress: "", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now, ...extra });
  // ① 業者の問い合わせだけの案件 (現場住所なし)
  inq("inq_p1", "INQ-P1", "c_p_corp");
  ev("ev_p1", { inquiryId: "inq_p1", customerId: "c_p_corp", location: OFFICE });
  // ② 問い合わせ → 見積 → 受注 (現場あり) + 追加の問い合わせ・追加工事の受注 (同じ現場)・別の現場の見積
  inq("inq_p2", "INQ-P2", "c_p_corp", { siteAddress: SITE, quoteId: "q_p2", status: "won" });
  quote("q_p2", "Q-P2", "c_p_corp", { inquiryId: "inq_p2", siteAddress: SITE, orderId: "o_p2", status: "accepted" });
  order("o_p2", "O-P2", "c_p_corp", { quoteId: "q_p2", siteAddress: SITE });
  inq("inq_p2b", "INQ-P2B", "c_p_corp", { caseId: "inq_p2" });
  quote("q_p2c", "Q-P2C", "c_p_corp", { caseId: "inq_p2", siteAddress: SITE, orderId: "o_p2c", status: "accepted" });
  order("o_p2c", "O-P2C", "c_p_corp", { quoteId: "q_p2c", siteAddress: SITE });
  quote("q_p2d", "Q-P2D", "c_p_corp", { caseId: "inq_p2", siteAddress: "熊本市西区春日5-6" });
  order("o_p2e", "O-P2E", "c_p_corp", { caseId: "inq_p2", siteAddress: SITE, status: "invoiced" });
  ev("ev_p2b", { inquiryId: "inq_p2b", customerId: "c_p_corp", location: OFFICE });
  ev("ev_p2", { orderId: "o_p2", quoteId: "q_p2", inquiryId: "inq_p2", customerId: "c_p_corp", location: SITE, kind: "visit" });
  ev("ev_p2key", { orderId: "o_p2", customerId: "c_p_corp", location: OFFICE, kind: "visit" });
  x.mapLocationRefs.push({ id: "mlr_event_ev_p2key", recordType: "event", recordId: "ev_p2key", mode: "custom", addressSnapshot: OFFICE, linkedBy: staff.id, linkedAt: now });
  // ③ 個人 (現場住所なし)・番地のない現場・書き方の違い
  inq("inq_p3", "INQ-P3", "c_p_ind");
  ev("ev_p3", { inquiryId: "inq_p3", customerId: "c_p_ind", title: "見本 太郎 様 見積り" });
  inq("inq_p4", "INQ-P4", "c_p_ind", { siteAddress: "須屋" });
  inq("inq_p5", "INQ-P5", "c_p_ind", { siteAddress: "熊本県合志市須屋12番地3" });
  inq("inq_p6", "INQ-P6", "c_p_corp", { siteAddress: "熊本市東区保田窪 見本邸" });
  inq("inq_p7", "INQ-P7", undefined, { intake: { address: "合志市御代志7-8" } });
});

/* ================================================================== */
section("住所の関係");
eq([A.sameFullAddress("熊本県合志市須屋12番地3", "合志市須屋12-3"), A.sameFullAddress("合志市須屋12-3 サンハイツ201", "合志市須屋12-3 サンハイツ101"), A.sameFullAddress("須屋", "合志市須屋12-3")], [true, false, false], "県名・番地の書き方だけの違いは同じ。部屋番号が違えば別・地区だけは別");
const st = (id) => CP.casePlacesOf(db(), id)?.state;
eq([st("inq_p1"), st("o_p2"), st("inq_p3"), st("inq_p4"), st("inq_p5"), st("inq_p7")], ["unregistered", "differs", "unregistered", "area", "unregistered", "unregistered"], "登録なし / 違う / 番地のない同じ地区 / 書き方だけの違い (= 登録なし)");
eq([CSI.caseSiteText(db(), "inq_p1"), CSI.caseSiteText(db(), "o_p2"), CSI.caseSiteText(db(), "inq_p2b"), CSI.caseSiteText(db(), "q_p2d")], ["", SITE, SITE, "熊本市西区春日5-6"], "追加の問い合わせは案件の現場住所");
eq(CP.casePlacesOf(db(), "inq_p1").site.addressText, OFFICE, "現場住所の登録がなければ顧客住所を使う");

/* ================================================================== */
section("画面の内容 (現場・顧客の 2 つの住所と地図)");
let v = PV.casePlacesView(db(), staff, "o_p2");
eq([v.state, v.sides.map((s) => s.key), v.sides.map((s) => s.address), v.edit.canEdit, v.corporate], ["differs", ["site", "customer"], [SITE, OFFICE], true, true], "違う案件: 現場住所と顧客住所の両方");
ok(v.sides.every((s) => /google\.com\/maps\/search/.test(s.searchUrl) && /google\.com\/maps\/dir/.test(s.directionsUrl) && s.searchText.startsWith("熊本県") && s.canEdit), "どちらも Google マップ・経路・住所コピー・住宅地図の登録");
eq(v.sides.map((s) => s.target), [{ type: "order", id: "o_p2" }, { type: "customer", id: "c_p_corp", via: "o_p2" }], "住宅地図の登録先 (現場 = 案件・顧客 = お客様)");
v = PV.casePlacesView(db(), staff, "inq_p1");
eq([v.state, v.sides.length, v.sides[0].label, v.sides[0].address, v.edit.text], ["unregistered", 1, "顧客住所 (現場住所の登録なし)", OFFICE, ""], "登録なし: 顧客住所の 1 行だけ");
v = PV.casePlacesView(db(), otherStaff, "o_p2");
eq([v.sides.length, v.edit.canEdit, v.sides.some((s) => s.canEdit)], [2, true, true], "ほかの店舗の社員も両方の住所と地図を見て登録・変更できる (お客様の決定 2026-12-01: 全社員が全店舗の案件を扱える)");
v = PV.casePlacesView(db(), staff, "o_p2", { memberIds: ["o_p2", "o_p2c", "q_p2d"] });
eq(v.sides.map((s) => [s.key, s.address]), [["site", SITE], ["customer", OFFICE], ["other", "熊本市西区春日5-6"]], "同じ案件の別の現場 (追加工事など) も出す");
v = PV.casePlacesView(db(), staff, "inq_p7");
eq([v.sides[0].address, v.sides[0].label], ["合志市御代志7-8", "問い合わせで聞いた住所"], "お客様が未登録の問い合わせは聞いた住所");

/* ================================================================== */
section("予定表は現場住所 (登録がなければ顧客住所)");
const label = (id) => LBL.eventLabeler(db()).label(get("schedule", id));
const place = (id) => RS.placeOfEvent(db(), get("schedule", id)).addressText;
eq([label("ev_p1").area, label("ev_p1").place, place("ev_p1")], ["工業団地", OFFICE, OFFICE], "業者・現場住所なし: 顧客住所");
eq([label("ev_p2").area, place("ev_p2")], ["築地", SITE], "現場住所のある案件: 現場の町名・地図");
eq([label("ev_p2b").area, label("ev_p2b").place, place("ev_p2b")], ["築地", SITE, SITE], "追加の問い合わせの予定 (場所が顧客住所のまま) も案件の現場");
eq([place("ev_p2key")], [OFFICE], "この予定だけの場所 (鍵の受け取りで顧客住所) はそのまま");
eq([label("ev_p3").area, label("ev_p3").place], ["須屋", "合志市須屋12-3"], "個人・場所の入力なし: 顧客住所");
eq([DBS.createCaseResolver(db()).resolve?.("inquiry", "inq_p2b")?.location ?? DBS.createCaseResolver(db()).ofEvent(get("schedule", "ev_p2b"))?.location], [SITE], "新しい予定の場所の初期値も案件の現場");
let ev = PV.eventPlacesView(db(), staff, get("schedule", "ev_p2"));
eq([ev.state, ev.sides.map((s) => s.key), ev.edit.caseId], ["differs", ["site", "customer"], "o_p2"], "予定から開いても現場住所・顧客住所の両方");
ev = PV.eventPlacesView(db(), staff, get("schedule", "ev_p2key"));
eq([ev.sides.map((s) => s.key), ev.custom], [["site", "customer"], false], "予定の場所が顧客住所なら 2 つのまま (重ねて出さない)");
ev = PV.eventPlacesView(db(), otherStaff, get("schedule", "ev_p2"));
eq([ev.sides.length, ev.sides.every((s) => s.searchUrl)], [2, true], "ほかの店舗の社員も両方の地図を見られる");
await store.mutate((x) => x.schedule.push({ id: "ev_pc", title: "見本 太郎 様 打合せ", kind: "visit", date: future(6), storeId: "koshi", assigneeIds: [staff.id], customerId: "c_p_ind", location: "菊池市隈府50-1", source: "manual", createdBy: staff.id, createdAt: now }));
ev = PV.eventPlacesView(db(), staff, get("schedule", "ev_pc"));
eq([ev.sides.map((s) => [s.key, s.address]), ev.edit], [[["event", "菊池市隈府50-1"], ["customer", "合志市須屋12-3"]], undefined], "案件のない予定: 予定の場所と顧客住所");

/* ================================================================== */
section("案件の画面から現場住所の登録・変更");
let r = await act(otherStaff, () => CQ.setCaseSite("inq_p1", form({ siteAddress: "熊本市東区保田窪5-6", returnTo: "/cases/inq_p1" })));
ok(!r.err && /保田窪5-6/.test(get("inquiries", "inq_p1").siteAddress ?? ""), `ほかの店舗の社員も変えられる (2026-12-01。${r.msg ?? r.err})`);
r = await act(staff, () => CQ.setCaseSite("inq_p1", form({ siteAddress: "熊本県熊本市東区保田窪5丁目6-7", returnTo: "/cases/inq_p1#places" })));
eq([r.err, r.path, get("inquiries", "inq_p1").siteAddress, get("schedule", "ev_p1").location, label("ev_p1").area, place("ev_p1")], [null, "/cases/inq_p1", "熊本市東区保田窪5丁目6-7", "熊本市東区保田窪5丁目6-7", "保田窪", "熊本市東区保田窪5丁目6-7"], `問い合わせの段階で登録: 予定の場所・町名・地図も現場に (${r.msg ?? r.err})`);
eq([st("inq_p1"), get("customers", "c_p_corp").address, db().mapLocationRefs.find((x) => x.recordId === "ev_p1")?.mode], ["differs", OFFICE, "follow"], "顧客住所は変えない・予定は案件の場所に合わせたまま");
ok(db().auditLogs.some((l) => l.entity === "schedule" && l.entityId === "ev_p1" && /現場住所/.test(l.summary)) && db().changeNotices.some((n) => JSON.stringify(n).includes("保田窪5丁目6-7")), "変更履歴と変更のお知らせ");
r = await act(staff, () => CQ.setCaseSite("inq_p1", form({ siteAddress: "熊本市東区保田窪5丁目6-7", returnTo: "/cases/inq_p1" })));
ok(/変更はありません/.test(r.err ?? ""), "同じ住所は変更なし");
r = await act(staff, () => CQ.setCaseSite("inq_p1", form({ siteAddress: "㋜", returnTo: "/cases/inq_p1" })));
ok(/確かめて/.test(r.err ?? "") && get("inquiries", "inq_p1").siteAddress === "熊本市東区保田窪5丁目6-7", "記号だけの住所は断る");
r = await act(staff, () => CQ.setCaseSite("inq_p1", form({ siteAddress: OFFICE, returnTo: "/cases/inq_p1" })));
eq([r.err, get("inquiries", "inq_p1").siteAddress, get("schedule", "ev_p1").location, st("inq_p1")], [null, undefined, OFFICE, "unregistered"], "顧客住所と同じ住所なら登録なし (予定も顧客住所に戻る)");
const NEW = "熊本市東区戸島8-9";
r = await act(staff, () => CQ.setCaseSite("o_p2", form({ siteAddress: NEW, returnTo: ret })));
eq([r.err, get("orders", "o_p2").siteAddress, get("quotes", "q_p2").siteAddress, get("inquiries", "inq_p2").siteAddress], [null, NEW, NEW, NEW], `受注の案件: 受注・見積・問い合わせにそろえる (${r.msg ?? r.err})`);
eq([get("orders", "o_p2c").siteAddress, get("quotes", "q_p2c").siteAddress, get("quotes", "q_p2d").siteAddress, get("orders", "o_p2e").siteAddress, get("inquiries", "inq_p2b").siteAddress], [NEW, NEW, "熊本市西区春日5-6", SITE, undefined], "同じ案件の同じ現場の受注・見積もそろえる。別の現場・請求済みの受注・空の追加の問い合わせは変えない");
eq([place("ev_p2"), get("schedule", "ev_p2").location, place("ev_p2b"), label("ev_p2b").area, place("ev_p2key"), get("schedule", "ev_p2key").location], [NEW, NEW, NEW, "戸島", OFFICE, OFFICE], "合わせている予定はすべて新しい現場。この予定だけの場所は変えない");
ok(get("orders", "o_p2").progressNotes.some((n) => /現場住所を変更/.test(n.body)), "受注の経過メモに残す");
r = await act(staff, () => CQ.setCaseSite("o_p2", form({ siteAddress: NEW, clear: "1", returnTo: ret })));
eq([r.err, get("orders", "o_p2").siteAddress, get("quotes", "q_p2").siteAddress, place("ev_p2"), label("ev_p2").area, st("o_p2")], [null, OFFICE, undefined, OFFICE, "工業団地", "unregistered"], `「登録を外す」: 顧客住所に戻る (${r.msg ?? r.err})`);
await act(staff, () => CQ.setCaseSite("o_p2", form({ siteAddress: SITE, returnTo: ret })));
eq([get("orders", "o_p2").siteAddress, place("ev_p2"), place("ev_p2b")], [SITE, SITE, SITE], "もう一度登録できる");
await store.mutate((x) => { x.orders.find((o) => o.id === "o_p2e").status = "paid"; x.orders.find((o) => o.id === "o_p2e").closedAt = now; });
r = await act(staff, () => CQ.setCaseSite("o_p2e", form({ siteAddress: NEW, returnTo: ret })));
ok(r.err && get("orders", "o_p2e").siteAddress === SITE, "入金完了の案件は管理者だけ");

/* ================================================================== */
section("ほかの画面から現場住所を直したとき");
r = await act(staff, () => CC.saveInquiryContent(form({ id: "inq_p1", summary: "表替え", detail: "", category: "tatami", siteAddress: "熊本市南区江津1-2", returnTo: "/inquiries/inq_p1" })));
eq([r.err, get("schedule", "ev_p1").location, label("ev_p1").area], [null, "熊本市南区江津1-2", "江津"], "「内容を編集」で直しても予定の場所・町名が現場になる");
r = await act(staff, () => IA.updateInquiry("inq_p1", form({ status: "in_progress", category: "tatami", detail: "", siteAddress: "", media: "business", assignedUserId: staff.id })));
eq([r.err, get("inquiries", "inq_p1").siteAddress, get("schedule", "ev_p1").location], [null, undefined, OFFICE], "問い合わせの画面で消すと顧客住所に戻る");
const qItems = JSON.stringify([{ id: "l1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }]);
r = await act(staff, () => QA.createQuote(form({ customerId: "c_p_corp", inquiryId: "inq_p1", title: "畳表替え", category: "tatami", items: qItems, discount: 0, taxMode: "included", siteAddress: SITE, intent: "draft" })));
const q1 = db().quotes.find((q) => q.inquiryId === "inq_p1");
eq([r.err, q1?.siteAddress, get("schedule", "ev_p1").location, place("ev_p1"), st("inq_p1")], [null, SITE, SITE, SITE, "differs"], `見積で現場住所が決まったら、問い合わせの予定も現場 (${r.msg ?? r.err})`);
r = await act(staff, () => QA.updateQuote(q1.id, form({ title: "畳表替え", category: "tatami", items: qItems, discount: 0, taxMode: "included", siteAddress: NEW, receiptName: "", intent: "draft" })));
eq([r.err, get("quotes", q1.id).siteAddress, get("schedule", "ev_p1").location], [null, NEW, NEW], "見積の編集で直しても予定の場所が現場になる");
r = await act(staff, () => QA.convertQuoteToOrder(q1.id, form({ onsite: "1", returnTo: ret })));
const o1 = db().orders.find((o) => o.quoteId === q1.id);
eq([r.err, o1?.siteAddress, place("ev_p1")], [null, NEW, NEW], `受注に引き継ぐ (${r.msg ?? r.err})`);
r = await act(staff, () => OA.updateOrderInfo(o1.id, form({ title: "畳表替え", category: "tatami", siteAddress: "熊本市西区春日1-1", receiptName: "", workDetails: "" })));
eq([r.err, get("orders", o1.id).siteAddress, place("ev_p1"), get("schedule", "ev_p1").location], [null, "熊本市西区春日1-1", "熊本市西区春日1-1", "熊本市西区春日1-1"], "受注の画面で直しても、問い合わせの予定まで現場になる");
// 見積の段階で問い合わせに現場がある案件: 見積の施工場所を空にしても、案件の現場住所を使う
await store.mutate((x) => {
  x.inquiries.push({ id: "inq_p8", number: "INQ-P8", customerId: "c_p_corp", contactName: "見本", channel: "phone", storeId: "koshi", category: "tatami", summary: "表替え", detail: "", status: "quoted", receivedAt: now, createdBy: staff.id, updatedAt: now, siteAddress: SITE, quoteId: "q_p8" });
  x.quotes.push({ id: "q_p8", number: "Q-P8", version: 1, customerId: "c_p_corp", inquiryId: "inq_p8", storeId: "koshi", title: "畳表替え", category: "tatami", items: JSON.parse(qItems), subtotal: 60000, discount: 0, taxRate: 0.1, tax: 5454, total: 60000, taxIncluded: true, status: "approved", createdBy: staff.id, createdAt: now, updatedAt: now });
});
eq([RS.placeOfQuote(db(), get("quotes", "q_p8")).addressText, st("q_p8")], [SITE, "differs"], "見積の施工場所が空なら問い合わせの現場住所");
r = await act(staff, () => QA.convertQuoteToOrder("q_p8", form({ returnTo: ret })));
eq([r.err, db().orders.find((o) => o.quoteId === "q_p8")?.siteAddress], [null, SITE], "受注の施工場所も問い合わせの現場住所");
// 新しい予定: 案件の場所に合わせると現場
r = await act(staff, () => SA.createScheduleEvent(form({ title: "", kind: "visit", date: future(20), timeMode: "am", caseRef: "inquiry:inq_p2b", locationMode: "follow", assigneeIds: [], allowOverlap: "1", caseDuplicate: "add", returnTo: ret })));
eq([r.err, db().schedule.at(-1).location], [null, SITE], `追加の問い合わせに予定を登録すると案件の現場 (${r.msg ?? r.err})`);

/* ================================================================== */
section("住宅地図の登録 (現場・顧客それぞれ)");
const meta = { provider: "zenrin", kind: "residential", licenseConfirmed: true };
const reg = async (user, target, name, text) => D.registerMapDocument({ user, target, file: { name, bytes: Buffer.from(await makePdf(text)) }, meta, source: "upload" });
const r1 = await reg(staff, { type: "order", id: "o_p2" }, "site.pdf", "site map");
const r2 = await reg(staff, { type: "customer", id: "c_p_corp" }, "office.pdf", "office map");
v = PV.casePlacesView(db(), staff, "o_p2");
eq(v.sides.map((s) => s.docs.map((d) => d.id)), [[r1.document.id], [r2.document.id]], "現場の地図と顧客住所の地図を別々に出す (取り違えない)");
ev = PV.eventPlacesView(db(), otherStaff, get("schedule", "ev_p2"));
eq(ev.sides.map((s) => s.docs.length), [1, 1], "予定から開いても両方の住宅地図");
const r3 = await reg(staff, { type: "inquiry", id: "inq_p6" }, "area.pdf", "area map");
eq([r3.location.id, r3.location.precision, db().mapLocationRefs.some((x) => x.recordId === "inq_p6"), PV.casePlacesView(db(), staff, "inq_p6").sides[0].docs.length], ["loc_inq_p6", "area", false, 1], "問い合わせの番地のない現場にも登録できる (結び付けの表に問い合わせの行は作らない)");
await store.mutate((x) => {
  x.quotes.push({ id: "q_p6", number: "Q-P6", version: 1, customerId: "c_p_corp", inquiryId: "inq_p6", storeId: "koshi", title: "畳表替え", category: "tatami", items: JSON.parse(qItems), subtotal: 60000, discount: 0, taxRate: 0.1, tax: 5454, total: 60000, taxIncluded: true, status: "approved", createdBy: staff.id, createdAt: now, updatedAt: now, siteAddress: "熊本市東区保田窪 見本邸" });
  x.inquiries.find((i) => i.id === "inq_p6").quoteId = "q_p6";
});
eq([PV.casePlacesView(db(), staff, "q_p6").sides[0].docs.map((d) => d.id), RS.placeOfQuote(db(), get("quotes", "q_p6")).location?.id], [[r3.document.id], "loc_inq_p6"], "見積・受注に進んでも、問い合わせで登録した番地のない現場の地図を引き継ぐ");
await store.mutate((x) => { x.inquiries.find((i) => i.id === "inq_p6").siteAddress = "熊本市東区戸島 別邸"; x.quotes.find((q) => q.id === "q_p6").siteAddress = "熊本市東区戸島 別邸"; });
eq(PV.casePlacesView(db(), staff, "inq_p6").sides[0].docs.length, 0, "現場が変わったら前の現場の地図は出さない");
const r4 = await reg(staff, { type: "inquiry", id: "inq_p6" }, "area2.pdf", "area map 2");
ok(r4.location.id === "loc_inq_p6_2" || db().mapLocationRefs.some((x) => x.recordId === "q_p6"), "新しい現場の地図を別に登録できる");
eq(PV.casePlacesView(db(), staff, "inq_p6").sides[0].docs.map((d) => d.id), [r4.document.id], "新しい現場の地図だけを出す");
const AC = await imp("lib/maps/access.ts");
await store.mutate((x) => { const o = x.orders.find((y) => y.id === "o_p2c"); o.storeId = "chuo"; x.quotes.find((q) => q.id === "q_p2c").storeId = "chuo"; });
// 全社員が全店舗のお客様・案件を変更できる (お客様の決定 2026-12-01) ので、どの案件・お客様の住所の地図も登録できる。無効のアカウントは不可
eq([AC.canEditCustomerMapVia(otherStaff, db(), "c_p_corp", "o_p2c"), AC.canEditCustomerMapVia(otherStaff, db(), "c_p_corp", "o_p2"), AC.canEditCustomerMapVia(otherStaff, db(), "c_p_ind", "o_p2c"), AC.canEditCustomerMapVia(otherStaff, db(), "c_p_corp", "")], [true, true, true, true], "全社員がどの案件・お客様の住所の地図も登録できる");
eq(AC.canEditCustomerMapVia({ ...otherStaff, active: false }, db(), "c_p_corp", "o_p2"), false, "無効のアカウントは登録できない");
ok(RS.locationReferences(db(), db().mapLocations.find((l) => l.id === r1.location.id)).some((x) => x.type === "inquiry" || x.type === "order"), "場所の画面の「この場所の記録」に案件が出る");
const thread = { id: "th_p", kind: "request", taskStatus: "requested", relatedType: "order", relatedId: "o_p2", title: "依頼", storeId: "koshi", createdBy: admin.id, participants: [], createdAt: now };
eq(RC.requestContext(db(), staff, thread, now.slice(0, 10)).places.sides.map((s) => s.address), [SITE, OFFICE], "チャットの依頼の画面にも両方の住所と地図");

/* ================================================================== */
section("画面の部品");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
for (const f of ["src/app/(app)/cases/[id]/page.tsx", "src/app/(app)/inquiries/[id]/page.tsx", "src/app/(app)/quotes/[id]/page.tsx", "src/app/(app)/orders/[id]/page.tsx", "src/app/(app)/schedule/[id]/page.tsx", "src/app/(app)/messages/[id]/page.tsx", "src/components/schedule/EventQuick.tsx"]) ok(/<CasePlaces view=/.test(read(f)), `${f}: 現場住所・顧客住所と地図の欄`);
ok(/<NewInquiryButton/.test(read("src/app/(app)/schedule/page.tsx")) && /<NewInquiryButton/.test(read("src/app/(app)/page.tsx")) && /href="\/inquiries\/reception"/.test(read("src/components/features/NewInquiryButton.tsx")) && /問い合わせ登録/.test(read("src/components/features/NewInquiryButton.tsx")), "予定表とホームの「＋問い合わせ登録」のボタン");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
