/**
 * 2026-12-02 の点検で直した現場住所・予定の場所の不具合のテスト
 *   node scripts/tests/schedule/case-places-1202.test.mjs   (npm run test:schedule)
 * 1. 「この予定だけの場所」でお客様の住所 (事務所) を選んだ予定は、あとで現場住所を登録しても動かさない
 * 2. 過去の予定の場所は変えない
 * 3. 追加の問い合わせから現場住所を直しても、終わった元の案件の問い合わせ・見積は変えない
 * 4. 引取・納品の日程の画面で受注の施工場所を変えると、問い合わせの予定 (案件の場所に合わせているもの) も新しい現場にする
 * 5. 終わった受注に追加した問い合わせの現場住所を外せる (お客様のご連絡 2026-12-03)。移行した受注の地区だけの施工場所は引き継がない
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)。地域・人の名前は架空のもの
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-case-places-1202-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "case-places-1202-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-case-places-1202",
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
const past = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const HA = await imp("lib/actions/handovers.ts");
const OFFICE = "合志市工業団地1-1";
const SITE = "熊本市東区築地1-2-3";
const NEW = "熊本市東区戸島8-9";
await store.mutate((x) => {
  const cust = (id, code, name, type, address) => x.customers.push({ id, code, name, kana: "", type, phone: "", postalCode: "", address, storeId: "koshi", preferredChannel: "phone", firstContactChannel: "unknown", tags: [], notes: "", createdAt: now, updatedAt: now });
  cust("c_x", "C-99001", "見本工務店", "corporate", OFFICE);
  const inq = (id, number, customerId, extra = {}) => x.inquiries.push({ id, number, customerId, contactName: "見本", channel: "phone", storeId: "koshi", category: "tatami", summary: "表替え", detail: "", status: "in_progress", receivedAt: now, createdBy: staff.id, updatedAt: now, ...extra });
  const ev = (id, extra) => x.schedule.push({ id, title: "見本工務店 様 見積り", kind: "survey", date: future(5), slot: "am", storeId: "koshi", assigneeIds: [staff.id], source: "manual", createdBy: staff.id, createdAt: now, updatedBy: staff.id, updatedAt: now, ...extra });
  const items = [{ id: "qi1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }];
  const quote = (id, number, customerId, extra = {}) => x.quotes.push({ id, number, version: 1, customerId, storeId: "koshi", title: "畳表替え", category: "tatami", items, subtotal: 60000, discount: 0, taxRate: 0.1, tax: 5454, total: 60000, taxIncluded: true, status: "approved", createdBy: staff.id, createdAt: now, updatedAt: now, ...extra });
  const order = (id, number, customerId, extra = {}) => x.orders.push({ id, number, customerId, storeId: "koshi", title: "畳表替え", category: "tatami", contractDate: now.slice(0, 10), total: 60000, status: "confirmed", workerIds: [], siteAddress: "", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now, ...extra });
  // S1/S2
  inq("inq_s1", "INQ-S1", "c_x");
  ev("ev_key", { inquiryId: "inq_s1", customerId: "c_x", location: OFFICE, kind: "visit", title: "鍵の受け取り" });
  x.mapLocationRefs.push({ id: "mlr_event_ev_key", recordType: "event", recordId: "ev_key", mode: "custom", addressSnapshot: OFFICE, linkedBy: staff.id, linkedAt: now });
  ev("ev_past", { inquiryId: "inq_s1", customerId: "c_x", location: OFFICE, date: past(10) });
  // S3 root completed + added inquiry
  inq("inq_r", "INQ-R", "c_x", { siteAddress: SITE, quoteId: "q_r", status: "won" });
  quote("q_r", "Q-R", "c_x", { inquiryId: "inq_r", siteAddress: SITE, orderId: "o_r", status: "accepted" });
  order("o_r", "O-R", "c_x", { quoteId: "q_r", siteAddress: SITE, status: "completed" });
  inq("inq_add", "INQ-ADD", "c_x", { caseId: "inq_r" });
  // S4 handover path
  inq("inq_h", "INQ-H", "c_x", { quoteId: "q_h", status: "won" });
  quote("q_h", "Q-H", "c_x", { inquiryId: "inq_h", orderId: "o_h", status: "accepted" });
  order("o_h", "O-H", "c_x", { quoteId: "q_h", siteAddress: OFFICE });
  ev("ev_h", { inquiryId: "inq_h", customerId: "c_x", location: OFFICE, kind: "visit" });
});

section("1. お客様の住所を「この予定だけの場所」にした予定 (事務所での鍵の受け取り)");
let r = await act(staff, () => CQ.setCaseSite("inq_s1", form({ siteAddress: SITE, returnTo: "/cases/inq_s1" })));
ok(r.msg && !r.err, `問い合わせに現場住所を登録 (${r.msg ?? r.err})`);
eq(get("schedule", "ev_key").location, OFFICE, "鍵の受け取りの予定は事務所のまま");
eq(RS.placeOfEvent(db(), get("schedule", "ev_key")).addressText, OFFICE, "地図も事務所");

section("2. 過去の予定");
eq(get("schedule", "ev_past").location, OFFICE, "過去の予定の場所は変えない");
ok(!db().auditLogs.some((l) => l.entityId === "ev_past"), "過去の予定に変更履歴を作らない");

section("3. 追加の問い合わせから現場住所を直す (元の案件の受注は施工完了)");
r = await act(staff, () => CQ.setCaseSite("inq_add", form({ siteAddress: NEW, returnTo: "/cases/inq_add" })));
ok(r.msg && !r.err, `追加の問い合わせの現場住所 (${r.msg ?? r.err})`);
eq([get("inquiries", "inq_r").siteAddress, get("quotes", "q_r").siteAddress, get("orders", "o_r").siteAddress], [SITE, SITE, SITE], "終わった元の案件の問い合わせ・見積・受注は元の現場のまま (見積と受注が食い違わない)");
eq(get("inquiries", "inq_add").siteAddress, NEW, "追加の問い合わせは新しい現場");

section("4. 引取・納品の日程の画面で受注の施工場所を変える");
await store.mutate((x) => {
  const items = [{ id: "qi1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }];
  x.inquiries.push({ id: "inq_h2", number: "INQ-H2", customerId: "c_x", contactName: "見本", channel: "phone", storeId: "koshi", category: "tatami", summary: "表替え", detail: "", status: "won", receivedAt: now, createdBy: staff.id, updatedAt: now, quoteId: "q_h2", siteAddress: SITE });
  x.quotes.push({ id: "q_h2", number: "Q-H2", version: 1, customerId: "c_x", storeId: "koshi", title: "畳表替え", category: "tatami", items, subtotal: 60000, discount: 0, taxRate: 0.1, tax: 5454, total: 60000, taxIncluded: true, status: "accepted", createdBy: staff.id, createdAt: now, updatedAt: now, inquiryId: "inq_h2", orderId: "o_h2", siteAddress: SITE });
  x.orders.push({ id: "o_h2", number: "O-H2", customerId: "c_x", storeId: "koshi", title: "畳表替え", category: "tatami", contractDate: now.slice(0, 10), total: 60000, status: "confirmed", workerIds: [], siteAddress: SITE, progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now, quoteId: "q_h2" });
  x.schedule.push({ id: "ev_h2", title: "見本工務店 様 打合せ", kind: "visit", date: future(7), slot: "am", storeId: "koshi", assigneeIds: [staff.id], source: "manual", createdBy: staff.id, createdAt: now, updatedBy: staff.id, updatedAt: now, inquiryId: "inq_h2", customerId: "c_x", location: SITE });
});
eq(RS.eventLocationMode(db(), get("schedule", "ev_h2")), "follow", "問い合わせの予定は案件の場所に合わせている");
r = await act(staff, () => HA.saveOrderHandovers("o_h2", form({ handovers: "[]", siteAddress: NEW })));
eq(get("orders", "o_h2").siteAddress, NEW, `受注の施工場所を変更 (${r.msg ?? r.err})`);
eq(get("schedule", "ev_h2").location, NEW, "問い合わせの予定の場所も新しい現場");
eq(RS.placeOfEvent(db(), get("schedule", "ev_h2")).addressText, NEW, "地図も新しい現場");

section("5. 終わった受注に追加した問い合わせの現場住所を外す (お客様のご連絡 2026-12-03)");
const HOME = "熊本市南区田迎2丁目3-86";
await store.mutate((x) => {
  x.customers.push({ id: "c_h", code: "C-99002", name: "見本 花子", kana: "", type: "individual", phone: "", postalCode: "", address: HOME, storeId: "nishi", preferredChannel: "phone", firstContactChannel: "unknown", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.customers.push({ id: "c_n", code: "C-99003", name: "見本 次郎", kana: "", type: "individual", phone: "", postalCode: "", address: "", storeId: "nishi", preferredChannel: "phone", firstContactChannel: "unknown", tags: [], notes: "", createdAt: now, updatedAt: now });
  const order = (id, number, customerId, siteAddress, extra = {}) => x.orders.push({ id, number, customerId, storeId: "nishi", title: "襖張替え", category: "fusuma", contractDate: "2025-08-01", salesDate: "2025-08-20", total: 60000, status: "paid", workerIds: [], siteAddress, progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now, ...extra });
  const inq = (id, number, customerId, caseId) => x.inquiries.push({ id, number, customerId, contactName: "見本", channel: "phone", storeId: "nishi", category: "fusuma", summary: "襖の手直し", detail: "", status: "in_progress", receivedAt: now, createdBy: staff.id, updatedAt: now, caseId });
  order("o_old", "O-OLD", "c_h", "田迎", { source: "import" });
  inq("inq_old", "INQ-OLD", "c_h", "o_old");
  order("o_far", "O-FAR", "c_h", SITE);
  inq("inq_far", "INQ-FAR", "c_h", "o_far");
  order("o_sys", "O-SYS", "c_h", "田迎");
  inq("inq_sys", "INQ-SYS", "c_h", "o_sys");
  order("o_no", "O-NO", "c_n", SITE);
  inq("inq_no", "INQ-NO", "c_n", "o_no");
  x.schedule.push({ id: "ev_far", title: "見本 花子 様 確認", kind: "visit", date: future(4), slot: "am", storeId: "nishi", assigneeIds: [staff.id], source: "manual", createdBy: staff.id, createdAt: now, updatedBy: staff.id, updatedAt: now, inquiryId: "inq_far", customerId: "c_h", location: SITE });
});
const placesOf = (id) => CP.casePlacesOf(db(), id);
eq([placesOf("inq_old").state, placesOf("inq_old").siteText, placesOf("inq_old").site.addressText], ["unregistered", "", HOME], "移行した受注の地区だけの施工場所 (田迎) は引き継がず、顧客住所を使う");
eq(get("orders", "o_old").siteAddress, "田迎", "移行した受注の施工場所はそのまま");
eq(placesOf("inq_sys").siteText, "田迎", "システムで登録した受注の現場住所は、これまでどおり引き継ぐ");
eq(placesOf("inq_far").site.addressText, SITE, "別の場所の現場住所は引き継ぐ");
r = await act(otherStaff, () => CQ.setCaseSite("inq_far", form({ clear: "1", returnTo: "/inquiries/inq_far" })));
ok(r.msg?.includes("登録を外しました") && !r.err, `終わった受注に追加した問い合わせで登録を外せる (${r.msg ?? r.err})`);
eq([placesOf("inq_far").siteText, placesOf("inq_far").site.addressText, placesOf("inq_far").state], ["", HOME, "unregistered"], "顧客住所を使う");
eq(get("orders", "o_far").siteAddress, SITE, "終わった受注の施工場所は変えない");
eq(get("schedule", "ev_far").location, HOME, "案件の場所に合わせている予定も顧客住所に");
ok(db().auditLogs.some((l) => l.entityId === "inq_far" && /登録を外した/.test(l.summary)), "変更履歴に残す");
r = await act(otherStaff, () => CQ.setCaseSite("inq_far", form({ clear: "1", returnTo: "/inquiries/inq_far" })));
ok(/変更はありません/.test(r.err ?? ""), "もう一度押しても何も変えない");
r = await act(otherStaff, () => CQ.setCaseSite("inq_sys", form({ siteAddress: "", returnTo: "/inquiries/inq_sys" })));
eq([r.err, placesOf("inq_sys").siteText, placesOf("inq_sys").site.addressText], [null, "", HOME], "空にして保存しても外せる");
r = await act(otherStaff, () => CQ.setCaseSite("inq_no", form({ clear: "1", returnTo: "/inquiries/inq_no" })));
ok(/お客様の情報に住所を登録/.test(r.err ?? ""), `顧客住所がなければ断る (${r.err})`);
// 顧客住所を変えると、外した問い合わせは新しい顧客住所 (引き継ぎに戻らない)
const MST = await imp("lib/maps/store.ts");
const HOME2 = "熊本市南区田迎2丁目5-1";
await store.mutate((x) => {
  const c = x.customers.find((y) => y.id === "c_h");
  const before = c.address;
  c.address = HOME2;
  MST.propagateCustomerAddress(x, admin, c, before);
});
eq([placesOf("inq_far").siteText, placesOf("inq_far").site.addressText, get("inquiries", "inq_far").siteAddress], ["", HOME2, HOME2], "顧客住所の変更に合わせる");
r = await act(otherStaff, () => CQ.setCaseSite("inq_far", form({ siteAddress: NEW, returnTo: "/inquiries/inq_far" })));
eq(placesOf("inq_far").site.addressText, NEW, "あとで現場住所を登録し直せる");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
