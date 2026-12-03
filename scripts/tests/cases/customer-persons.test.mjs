/**
 * お客様のご要望 2026-12-03「法人顧客に複数の担当者・案件ごとに先方の担当者を選ぶ・過去の担当者の移行」のテスト
 *   node scripts/tests/cases/customer-persons.test.mjs   (npm run test:cases)
 * 1. 担当者の形 (src/lib/customer-contacts.ts): 入力の確かめ・ほかの電話番号と分ける・電話での照合
 * 2. 顧客の登録・編集の画面の保存 / 顧客の画面の担当者の登録・変更・使わない・削除
 * 3. 案件の担当者 (src/lib/case-person.ts): 問い合わせ・見積 → 受注への引き継ぎ・選び直し・案件のすべての記録・お客様の付け替え
 * 4. 登録の画面 (問い合わせ・見積・AI 受付の電話番号)
 * 5. 過去の記録の移行 (src/lib/person-migrate.ts)・顧客の統合で担当者を引き継ぐ
 * データは一時フォルダーの JSON (サンプルデータ)。会社・担当者の名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-customer-persons-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "customer-persons-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-customer-persons",
  CRON_SECRET: "test-cron-customer-persons",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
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
    return { value: await fn(), msg: null, err: null };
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

const P = await imp("lib/customer-contacts.ts");
section("1. 担当者の形");
{
  let n = 0;
  const id = () => `cc_t${n++}`;
  eq(P.personFrom({ name: "前川 様", phone: "090-0000-1111", email: "a@example.test" }, id).person?.name, "前川", "氏名の「様」を外す");
  ok(P.personFrom({ email: "a@example.test" }, id).person && P.personFrom({ phone: "０９０－００００－１１１１" }, id).person?.phone === "090-0000-1111", "メールだけ・携帯だけでも登録できる (全角は半角に)");
  eq(P.personFrom({ note: "メモだけ" }, id), {}, "氏名・携帯・メールのどれもなければ登録しない");
  ok(/メールアドレス/.test(P.personFrom({ name: "a", email: "abc" }, id).error ?? "") && /携帯電話番号/.test(P.personFrom({ name: "a", phone: "123" }, id).error ?? ""), "形の違うメール・短い電話番号は断る");
  const c = { phone: "096-000-0001", contacts: [{ id: "cc_1", relation: "本人 (自宅)", phone: "096-000-0002" }, { id: "cc_2", relation: "担当者", person: true, name: "前川", phone: "090-0000-1111", email: "a@example.test" }, { id: "cc_3", relation: "担当者", person: true, name: "退職", phone: "", email: "b@example.test", inactive: true }] };
  eq([P.otherPhonesOf(c).length, P.personsOf(c).length, P.activePersons(c).length], [1, 2, 1], "ほかの電話番号と担当者・使わない担当者を分ける");
  ok(P.customerHasPhone(c, "09000001111"), "担当者の携帯電話番号でも顧客を見つけられる");
  eq(P.personOfPhone(c, ["090 0000 1111"])?.name, "前川", "電話番号から担当者");
  ok(/前川/.test(P.customerPhonesText(c)) && /a@example/.test(P.customerPhonesText(c)), "顧客の一覧の検索の文字に担当者の名前・メール");
  eq(P.personName({ name: "前川", title: "工事部" }), "前川 様 (工事部)", "担当者の名前の表示");
}

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.filter((s) => s.kind === "store")[0].id;
const now = new Date().toISOString();
const cust = (id, code, name, extra = {}) => ({ id, code, name, kana: "", phone: "096-111-0000", postalCode: "", address: "熊本市中央区架空町1-1", storeId: S, type: "corporate", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now, ...extra });
await store.mutate((x) => {
  x.users.push({ id: "u_cp", name: "試験 太郎", email: "cp@example.test", role: "store_staff", title: "店舗", storeId: S, active: true, createdAt: now, updatedAt: now });
  x.customers.push(cust("c_cp1", "C-96001", "(株)架空建設", { contacts: [{ id: "cc_tel", relation: "会社", phone: "096-222-0000" }] }), cust("c_cp2", "C-96002", "(有)見本工務店"), cust("c_cp3", "C-96003", "個人 花子", { type: "individual" }));
});
const u = db().users.find((x) => x.id === "u_cp");
const c = (id) => db().customers.find((x) => x.id === id);

section("2. 顧客の編集の画面・顧客の画面の担当者");
const CA = await imp("lib/actions/customers.ts");
const PA = await imp("lib/actions/customer-persons.ts");
const base = (id, extra = {}) => ({ name: c(id).name, kana: c(id).kana, type: c(id).type, phone: c(id).phone, address: c(id).address, postalCode: c(id).postalCode, tags: "", notes: "", preferredChannel: "phone", contacts: JSON.stringify(P.otherPhonesOf(c(id))), ...extra });
{
  const r = await act(u, () => CA.updateCustomer("c_cp1", form(base("c_cp1", { persons: JSON.stringify([{ name: "前川", title: "工事部", phone: "090-0000-1111", email: "mae@example.test" }, { name: "後川", phone: "080-0000-2222" }, { name: "", phone: "", email: "" }]) }))));
  ok(!r.err, `編集の画面で 2 人を登録 ${r.err ?? ""}`);
  eq(P.personsOf(c("c_cp1")).map((p) => [p.name, p.title, p.phone, p.email]), [["前川", "工事部", "090-0000-1111", "mae@example.test"], ["後川", undefined, "080-0000-2222", undefined]], "担当者ごとに氏名・部署・携帯・メール (空の行は捨てる)");
  eq(P.otherPhonesOf(c("c_cp1")).map((x) => x.phone), ["096-222-0000"], "ほかの電話番号はそのまま");
  const log = db().auditLogs.filter((l) => l.entityId === "c_cp1" && l.changes?.some((x) => x.field === "persons")).at(-1);
  ok(log && log.changes.find((x) => x.field === "persons").after.length === 2, "変更履歴に担当者の変更前・変更後");
  await act(u, () => CA.updateCustomer("c_cp1", form(base("c_cp1", { notes: "メモ" }))));
  eq(P.personsOf(c("c_cp1")).length, 2, "担当者の欄のない画面から保存しても消えない");
  const bad = await act(u, () => CA.updateCustomer("c_cp1", form(base("c_cp1", { persons: JSON.stringify([{ name: "x", email: "abc" }]) }))));
  ok(/メールアドレス/.test(bad.err ?? "") && P.personsOf(c("c_cp1")).length === 2, "形の違うメールは保存せずに知らせる");
  const add = await act(u, () => PA.saveCustomerPerson("c_cp1", form({ personName: "中川", personPhone: "070-0000-3333" })));
  ok(/登録しました/.test(add.msg ?? "") && P.personsOf(c("c_cp1")).length === 3, "顧客の画面から担当者を追加");
  const dup = await act(u, () => PA.saveCustomerPerson("c_cp1", form({ personName: "前川 太郎", personPhone: "09000001111", personNote: "現場" })));
  ok(/登録済み/.test(dup.msg ?? "") && P.personsOf(c("c_cp1")).length === 3 && P.personsOf(c("c_cp1"))[0].name === "前川 太郎", "同じ携帯の担当者は増やさず、足りない項目と氏名だけ補う");
  const mid = P.personsOf(c("c_cp1")).find((p) => p.name === "中川").id;
  await act(u, () => PA.saveCustomerPerson("c_cp1", form({ personId: mid, personName: "中川 一郎", personPhone: "070-0000-3333", personEmail: "naka@example.test" })));
  eq(P.personsOf(c("c_cp1")).find((p) => p.id === mid)?.email, "naka@example.test", "担当者の変更");
  await act(u, () => PA.setCustomerPersonState("c_cp1", mid, form({ op: "remove" })));
  ok(!P.personsOf(c("c_cp1")).some((p) => p.id === mid), "案件で使われていない担当者は削除できる");
  const dupCust = await imp("lib/duplicates.ts");
  ok(dupCust.findDuplicateCustomers(db(), { name: "別名", phone: "080-0000-2222" }).high.some((m) => m.code === "C-96001"), "重複の確認: 担当者の携帯でも見つける");
  const L = await imp("lib/link-search.ts");
  ok(L.searchCustomers(db(), u, "後川").some((h) => h.code === "C-96001") && L.searchCustomers(db(), u, "mae@example").some((h) => h.code === "C-96001"), "顧客の検索: 担当者の名前・メール");
}

section("3. 案件の担当者");
const CP = await imp("lib/case-person.ts");
const ids = Object.fromEntries(P.personsOf(c("c_cp1")).map((p) => [p.name, p.id]));
{
  await store.mutate((x) => {
    const b = { customerId: "c_cp1", storeId: S, category: "tatami", createdBy: "u_cp", createdAt: now, updatedAt: now };
    x.inquiries.push({ ...b, id: "inq_cp1", number: "INQ-2031-9101", channel: "phone", summary: "表替え", detail: "", status: "quoted", receivedAt: now, media: "business", contactName: "(株)架空建設" });
    x.quotes.push({ ...b, id: "q_cp1", number: "Q-2031-9101", version: 1, inquiryId: "inq_cp1", title: "畳表替え", items: [{ id: "qi1", name: "畳表替え", qty: 6, unit: "畳", unitPrice: 11000, amount: 66000 }], subtotal: 60000, discount: 0, tax: 6000, total: 66000, taxIncluded: true, status: "approved" });
    x.inquiries.push({ ...b, id: "inq_cp2", number: "INQ-2031-9102", channel: "phone", summary: "追加の連絡", detail: "", status: "new", receivedAt: now, media: "business", contactName: "(株)架空建設", caseId: "inq_cp1" });
  });
  eq(CP.casePersonOf(db(), "q_cp1").person, undefined, "はじめは未選択");
  const r = await act(u, () => PA.saveCasePerson("inq_cp1", form({ customerPersonId: ids["前川 太郎"], returnTo: "/inquiries/inq_cp1" })));
  ok(/前川/.test(r.msg ?? ""), "問い合わせの画面で選ぶ");
  eq([CP.casePersonOf(db(), "q_cp1").person?.name, CP.casePersonOf(db(), "inq_cp2").person?.name], ["前川 太郎", "前川 太郎"], "見積・同じ案件に追加した問い合わせにも引き継ぐ");
  const Q = await imp("lib/actions/quotes.ts");
  const conv = await act(u, () => Q.convertQuoteToOrder("q_cp1", form({ handovers: "[]" })));
  const order = db().orders.find((o) => o.quoteId === "q_cp1");
  ok(order && order.customerPersonId === ids["前川 太郎"], `受注にしたときに引き継ぐ ${conv.err ?? ""}`);
  const r2 = await act(u, () => PA.saveCasePerson(order.id, form({ customerPersonId: ids["後川"], returnTo: "/x" })));
  eq([CP.casePersonOf(db(), order.id).person?.name, db().quotes.find((q) => q.id === "q_cp1").customerPersonId, db().inquiries.find((i) => i.id === "inq_cp1").customerPersonId], ["後川", ids["後川"], ids["後川"]], `受注で選び直すと、つながる見積・問い合わせもそろう ${r2.err ?? ""}`);
  const r3 = await act(u, () => PA.saveCasePerson("inq_cp1", form({ customerPersonId: "new", personName: "新川", personPhone: "090-9999-0000", personEmail: "shin@example.test", whole: "1", returnTo: "/cases/inq_cp1" })));
  ok(/新川/.test(r3.msg ?? "") && P.personsOf(c("c_cp1")).some((p) => p.name === "新川" && p.email === "shin@example.test"), "新しい担当者を登録して選ぶ");
  eq([CP.casePersonOf(db(), order.id).person?.name, db().inquiries.find((i) => i.id === "inq_cp2").customerPersonId === db().orders.find((o) => o.id === order.id).customerPersonId], ["新川", true], "案件の画面で選ぶと、案件のすべての記録がそろう");
  ok(db().auditLogs.some((l) => l.entityId === "inq_cp1" && l.changes?.some((x) => x.field === "customerPersonId" && /新川/.test(String(x.after)))), "案件の変更履歴");
  const bad = await act(u, () => PA.saveCasePerson(order.id, form({ customerPersonId: "cc_none" })));
  ok(/見つかりません/.test(bad.err ?? ""), "ほかの会社の担当者・消えた担当者は選べない");
  const empty = await act(u, () => PA.saveCasePerson(order.id, form({ customerPersonId: "new" })));
  ok(/どれかを入力/.test(empty.err ?? ""), "新しい担当者の内容が空なら断る");
  // 使われている担当者の削除
  const sid = P.personsOf(c("c_cp1")).find((p) => p.name === "新川").id;
  const rm = await act(u, () => PA.setCustomerPersonState("c_cp1", sid, form({ op: "remove" })));
  ok(/使わない/.test(rm.msg ?? "") && P.personsOf(c("c_cp1")).find((p) => p.id === sid)?.inactive && CP.casePersonOf(db(), order.id).person?.id === sid, "案件で使われている担当者は「使わない」になり、案件の表示に残る");
  ok(!CP.casePersonOf(db(), order.id).persons.some((p) => p.id === sid), "選択には出ない");
  await act(u, () => CA.updateCustomer("c_cp1", form(base("c_cp1", { persons: JSON.stringify([{ id: ids["後川"], name: "後川", phone: "080-0000-2222" }]) }))));
  ok(P.personsOf(c("c_cp1")).some((p) => p.id === sid && p.inactive), "編集の画面で消しても、使われている担当者は残す");
  await store.mutate((x) => Object.assign(x.orders.find((o) => o.id === order.id), { customerId: "c_cp2" }));
  eq(CP.casePersonOf(db(), order.id).person, undefined, "お客様を付け替えたら、前の会社の担当者は出さない");
  await store.mutate((x) => Object.assign(x.orders.find((o) => o.id === order.id), { customerId: "c_cp1" }));
}

section("4. 登録の画面");
{
  const I = await imp("lib/actions/inquiries.ts");
  const r = await act(u, () => I.createInquiry(form({ customerId: "c_cp1", summary: "襖の張替え", channel: "phone", media: "business", category: "fusuma", storeId: S, caseId: "new", customerPersonId: ids["後川"] })));
  const inq = db().inquiries.find((i) => i.summary === "襖の張替え");
  eq(inq?.customerPersonId, ids["後川"], `問い合わせの登録で選ぶ ${r.err ?? ""}`);
  const r2 = await act(u, () => I.createInquiry(form({ customerId: "c_cp2", summary: "障子の張替え", channel: "phone", media: "business", category: "shoji", storeId: S, caseId: "new", customerPersonId: "new", personName: "見本 次郎", personEmail: "jiro@example.test" })));
  const inq2 = db().inquiries.find((i) => i.summary === "障子の張替え");
  ok(inq2?.customerPersonId && P.personsOf(c("c_cp2"))[0]?.id === inq2.customerPersonId, `登録しながら新しい担当者を足す ${r2.err ?? ""}`);
  const l = await act(u, () => PA.loadCustomerPersons("c_cp3"));
  eq([l.value.corporate, l.value.persons.length], [false, 0], "個人のお客様には担当者の欄を出さない");
  const Q = await imp("lib/actions/quotes.ts");
  const r3 = await act(u, () => Q.createQuote(form({ customerId: "c_cp1", caseId: "new", storeId: S, category: "tatami", taxMode: "included", items: JSON.stringify([{ name: "畳表替え", spec: "", qty: 6, unit: "畳", unitPrice: 11000 }]), discount: "0", intent: "submit", customerPersonId: ids["後川"], title: "担当者つき" })));
  eq(db().quotes.find((q) => q.title === "担当者つき")?.customerPersonId, ids["後川"], `見積の作成で選ぶ ${r3.err ?? ""}`);
}

section("5. 過去の記録の移行・顧客の統合");
{
  const M = await imp("lib/person-migrate.ts");
  eq([M.notesMobile("【販売管理ソフト】携帯: 090-1234-5678 / FAX: 096-1-1"), M.notesMobile("携帯: 9012345678"), M.notesMobile("携帯: 096-111-2222")], ["090-1234-5678", "090-1234-5678", undefined], "備考の携帯電話 (先頭の 0 が消えた番号も。固定電話は移さない)");
  await store.mutate((x) => {
    x.customers.push(
      cust("c_cp4", "C-96004", "(株)移行建設", { contacts: [{ id: "cc_a", relation: "本人 (携帯)", name: "前山", phone: "090-1111-1111" }, { id: "cc_f", relation: "本人 (自宅)", name: "FAX", phone: "096-333-3333" }], notes: "【販売管理ソフト】携帯: 090-1111-1111 / 得意先コード: 1" }),
      cust("c_cp5", "C-96005", "移行 太郎", { notes: "【販売管理ソフト】携帯: 090-2222-2222" }),
      cust("c_cp6", "C-96006", "(有)携帯商店", { notes: "携帯: 080-3333-3333", representative: "担当 山下" }),
      cust("c_cp7", "C-96007", "移行学園", { type: "individual" }),
    );
    x.inquiries.push({ id: "inq_cp7", number: "INQ-2031-9201", customerId: "c_cp4", storeId: S, channel: "phone", category: "tatami", summary: "x", detail: "", status: "won", receivedAt: now, createdBy: "u_cp", createdAt: now, updatedAt: now, media: "business" });
    x.inquiries.push({ id: "inq_cp8", number: "INQ-2031-9202", storeId: S, channel: "phone", category: "tatami", summary: "y", detail: "", status: "won", receivedAt: now, createdBy: "u_cp", createdAt: now, updatedAt: now, media: "business", contactName: "移行建設 担当:前山" });
  });
  const spec = { persons: [{ code: "C-96004", name: "前山 一", email: "mae@iko.example", phone: "090-1111-1111", cases: ["INQ-2031-9201", "INQ-2031-9202"], evidence: "問い合わせの記載" }, { code: "C-96007", name: "学園 花子", title: "先生", corporate: true, evidence: "予定表" }], representatives: [{ code: "C-96006", value: "" }] };
  const run = () => store.mutate((x) => M.applyPersonMigrate(x, spec, { now, newId: (p) => `${p}_m${Math.random().toString(36).slice(2, 8)}`, audit: (e) => store.addAudit(x, { userId: "u_cp", ...e }) }));
  const r = await run();
  eq(r.problems, [], "問題なし");
  eq(P.personsOf(c("c_cp4")).map((p) => [p.name, p.phone, p.email]), [["前山 一", "090-1111-1111", "mae@iko.example"]], "ほかの電話番号の携帯・名前・メールを 1 人にまとめる (備考の同じ番号は足さない)");
  eq(P.otherPhonesOf(c("c_cp4")).map((x) => x.phone), ["096-333-3333"], "FAX はほかの電話番号に残る");
  eq(P.personsOf(c("c_cp5")).map((p) => [p.name, p.phone]), [["移行 太郎", "090-2222-2222"]], "お名前が個人の顧客は、その名前");
  eq(P.personsOf(c("c_cp6")).map((p) => [p.name, p.phone]), [[undefined, "080-3333-3333"]], "名前の記録のない携帯は「お名前未登録」の担当者");
  ok(/080-3333-3333/.test(c("c_cp6").notes) && !c("c_cp6").representative, "備考の文字は消さない・代表者の欄の直し");
  eq([c("c_cp7").type, P.personsOf(c("c_cp7"))[0]?.name], ["corporate", "学園 花子"], "個人のままの施設は法人・施設に");
  eq([db().inquiries.find((i) => i.id === "inq_cp7").customerPersonId, db().inquiries.find((i) => i.id === "inq_cp8").customerPersonId, r.unlinked.length], [P.personsOf(c("c_cp4"))[0].id, undefined, 1], "その会社に紐付いた案件だけに担当者を付ける");
  await store.mutate((x) => Object.assign(x.inquiries.find((i) => i.id === "inq_cp8"), { source: "import" }));
  spec.persons[0].link = ["INQ-2031-9202"];
  const rl = await run();
  eq([rl.links, db().inquiries.find((i) => i.id === "inq_cp8").customerId, db().inquiries.find((i) => i.id === "inq_cp8").customerPersonId], [1, "c_cp4", P.personsOf(c("c_cp4"))[0].id], "会社の分かる移行した問い合わせは、会社に紐付けて担当者を付ける");
  const r2 = await run();
  eq([r2.rows.length, r2.customers, r2.cases, r2.types], [0, 0, 0, 0], "もう一度実行しても何も変わらない");
  ok(/お名前未登録/.test(M.personMigrateCsv(r)) && /mae@iko/.test(M.personMigrateCsv(r)), "一覧の CSV");
  // 統合: 同じ担当者はまとめ、案件の担当者もそろえる
  await store.mutate((x) => {
    x.customers.push(cust("c_cp8", "C-96008", "移行建設 現場", { contacts: [{ id: "cc_z", relation: "担当者", person: true, name: "前山", phone: "09011111111" }, { id: "cc_y", relation: "担当者", person: true, name: "別人", phone: "", email: "b@example.test" }] }));
    x.inquiries.push({ id: "inq_cp9", number: "INQ-2031-9203", customerId: "c_cp8", customerPersonId: "cc_z", storeId: S, channel: "phone", category: "tatami", summary: "z", detail: "", status: "won", receivedAt: now, createdBy: "u_cp", createdAt: now, updatedAt: now, media: "business" });
  });
  const D = await imp("lib/customer-delete.ts");
  await store.mutate((x) => D.applyCustomerDelete(x, x.customers.find((y) => y.id === "c_cp8"), x.customers.find((y) => y.id === "c_cp4"), { at: now, newId: (p) => `${p}_d1`, decidedBy: "u_cp" }));
  eq(P.personsOf(c("c_cp4")).map((p) => p.name), ["前山 一", "別人"], "顧客の統合: 担当者を引き継ぐ (同じ人は 1 人に)");
  eq(CP.casePersonOf(db(), "inq_cp9").person?.name, "前山 一", "統合した顧客の案件の担当者もそろう");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log(" ✗", f);
  process.exit(1);
}
