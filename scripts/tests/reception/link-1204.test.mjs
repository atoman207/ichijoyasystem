/**
 * お客様のご要望 2026-12-04「■1 紐付け候補は電話番号・住所の完全一致だけ」「■4 案件・受注の一覧の住所と地図」「■5 点検」
 * 「■6 紐付けたときの住所の補完」「■7 誤った紐付けの修正 (inquiry-rehome)」のテスト
 *   node scripts/tests/reception/link-1204.test.mjs   (npm run test:reception)
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない。お名前・住所は架空 (お客様の情報は使わない)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-link-1204-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, { DATA_BACKEND: "json", DATA_FILE_NAME: "link-1204-test-db.json", FILE_STORAGE_DIR: path.join(work, "uploads"), DB_SNAPSHOT: "off", ICHIJOYA_DATA_DB: "off", ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"), CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"), ROUTING_DB_PATH: path.join(work, "routing.sqlite"), SESSION_SECRET: "test-secret-for-link-1204", TZ: "Asia/Tokyo" });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE)/.test(k)) delete process.env[k];
fs.symlinkSync(path.join(root, "src"), path.join(work, "src"));
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: { "next/navigation": path.join(stubs, "next-navigation.cjs"), "next/cache": path.join(stubs, "next-cache.cjs"), "@/lib/auth/session": path.join(stubs, "session.cjs"), "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") },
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
    return { path: null, msg: null, err: null };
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
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.append(k, v);
  return f;
};

const M = await imp("lib/memo-marks.ts");
const F = await imp("lib/postal/formal.ts");
const AR = await imp("lib/address-refine.ts");
const DUP = await imp("lib/duplicates.ts");
const R = await imp("lib/reception.ts");
const RA = await imp("lib/actions/reception.ts");
const IA = await imp("lib/actions/inquiries.ts");
const LS = await imp("lib/link-search.ts");
const RH = await imp("lib/inquiry-rehome.ts");
const LM = await imp("lib/maps/list-marks.ts");
const K = await imp("lib/constants.ts");
const SP = await imp("lib/schedule-sheet/parse.ts");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const admin = db().users.find((u) => u.active && u.role === "admin");
const koshiStaff = db().users.find((u) => u.active && u.storeId === "koshi" && u.role === "store_staff");
ok(admin && koshiStaff, "サンプルデータ: 管理者と合志店の社員");

const now = new Date().toISOString();
const base = { kana: "", type: "individual", postalCode: "", storeId: "koshi", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
await store.mutate((d) => {
  // 町名だけ登録のお客様 (誤って紐付けた側) と、番地まで登録のお客様
  d.customers.push({ ...base, id: "cust_t1", code: "C-T1", name: "架空 一郎", phone: "096-000-1111", address: "合志市野々島" });
  d.customers.push({ ...base, id: "cust_t2", code: "C-T2", name: "架空 二郎", phone: "096-000-2222", address: "合志市野々島9000-1" });
  d.customers.push({ ...base, id: "cust_t3", code: "C-T3", name: "架空 三郎", phone: "096-000-3333", address: "合志市須屋8000" });
});

section("■1 紐付け候補 = 電話番号・番地まで同じ住所の一致だけ");
{
  const dup = DUP.linkCandidates(DUP.findDuplicateCustomers(db(), { name: "架空", address: "合志市野々島" }));
  ok(![...dup.high, ...dup.check].some((m) => m.customer.id === "cust_t1" || m.customer.id === "cust_t2"), "名字と町名だけの一致は候補にしない");
  const byAddr = DUP.linkCandidates(DUP.findDuplicateCustomers(db(), { name: "", address: "熊本県合志市野々島9000-1" }));
  ok([...byAddr.high, ...byAddr.check].some((m) => m.id === "cust_t2"), "番地まで同じ住所は候補");
  const byPhone = DUP.linkCandidates(DUP.findDuplicateCustomers(db(), { name: "別人", phone: "0960003333" }));
  ok([...byPhone.high, ...byPhone.check].some((m) => m.id === "cust_t3"), "電話番号の一致は候補 (お名前が違っても)");
  eq(DUP.linkCandidates(DUP.findDuplicateCustomers(db(), { name: "架空 三郎" })).sameName, [], "同じお名前だけの一覧は出さない");
  const f = R.normalizeReception({ callType: "new_inquiry", customerName: "架空", address: "合志市野々島5000-2", phone: "080-0000-9999" });
  const m = R.matchReception(db(), koshiStaff, f);
  ok(!m.customers.some((c) => c.customer.id === "cust_t1" || c.customer.id === "cust_t2"), "問合せ登録: 名字・町名だけの一致のお客様は出さない (番地の違うお宅も)");
  eq(m.suggestion.customerId, undefined, "問合せ登録: お客様を自動では選ばない");
}

section("■6 住所の補完の判定 (address-refine.ts)");
{
  eq(AR.addressRefine("", "合志市野々島5000-2"), "fill", "空欄 → 補う");
  eq(AR.addressRefine("合志市野々島", "野々島5000-2"), "fill", "番地のない同じ町名 → 補う");
  eq(AR.addressRefine("合志市野々島5000", "合志市野々島5000-2"), "fill", "号の足りない番地 → 補う");
  eq(AR.addressRefine("合志市野々島5000-2", "合志市野々島5000"), undefined, "聞いた住所のほうが大まか → 何もしない");
  eq(AR.addressRefine("合志市野々島5000-2", "合志市野々島"), undefined, "町名だけ → 何もしない");
  eq(AR.addressRefine("合志市野々島9000-1", "合志市野々島5000-2"), "differs", "別の番地 → 確かめてから更新");
  eq(AR.addressRefine("合志市須屋8000", "合志市野々島5000-2"), "differs", "別の町名 → 確かめてから更新");
  eq(AR.addressRefine("合志市野々島5000-2", "熊本県合志市野々島5000-2"), undefined, "同じ住所 → 何もしない");
}

section("■6 問い合わせを紐付けたとき・確かめて更新するとき");
{
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_t1", number: "INQ-T1", contactName: "架空", contactPhone: "096-000-1111", channel: "phone", storeId: "koshi", category: "shoji", summary: "障子の張替え", detail: "", status: "new", receivedAt: now, createdBy: admin.id, updatedAt: now, media: "unknown", intake: { address: "野々島5000-2" } });
    d.inquiries.push({ id: "inq_t2", number: "INQ-T2", contactName: "架空", contactPhone: "096-000-3333", channel: "phone", storeId: "koshi", category: "shoji", summary: "障子の張替え", detail: "", status: "new", receivedAt: now, createdBy: admin.id, updatedAt: now, media: "unknown", intake: { address: "合志市須屋8100" } });
  });
  let r = await act(koshiStaff, () => IA.linkInquiryToCustomer("inq_t1", "cust_t1"));
  eq(db().customers.find((c) => c.id === "cust_t1").address, "合志市野々島5000-2", `番地のない登録の住所を、聞いた住所で補う (${r.msg ?? r.err})`);
  ok(/補いました/.test(r.msg ?? ""), "知らせ: 住所を補った");
  ok(db().auditLogs.some((l) => l.entity === "customer" && l.entityId === "cust_t1" && /補完/.test(l.summary)), "変更履歴に補完を残す");
  ok(!db().approvals.some((a) => a.type === "customer_change" && a.payload?.customerId === "cust_t1"), "補完は承認なし");
  r = await act(koshiStaff, () => IA.linkInquiryToCustomer("inq_t2", "cust_t3"));
  eq(db().customers.find((c) => c.id === "cust_t3").address, "合志市須屋8000", "違う住所はその場では変えない");
  ok(/違います/.test(r.msg ?? ""), `知らせ: 聞いた住所が登録と違う (${r.msg})`);
  r = await act(koshiStaff, () => IA.updateCustomerAddressFromInquiry(form({ inquiryId: "inq_t2" })));
  eq(db().customers.find((c) => c.id === "cust_t3").address, "合志市須屋8100", `確かめて「登録の住所を更新する」で更新 (${r.msg ?? r.err})`);
  ok(db().auditLogs.some((l) => l.entity === "customer" && l.entityId === "cust_t3" && (l.changes ?? []).some((c) => c.field === "address" && c.before === "合志市須屋8000")), "変更履歴に変更前の住所");
  r = await act(koshiStaff, () => IA.updateCustomerAddressFromInquiry(form({ inquiryId: "inq_t2" })));
  ok(/同じ/.test(r.err ?? ""), "同じ住所なら何もしない");
}

section("■6 問合せ登録で既存のお客様に紐付けたとき");
{
  await store.mutate((d) => {
    d.customers.push({ ...base, id: "cust_t6", code: "C-T6", name: "架空 六郎", phone: "096-000-6666", address: "合志市野々島" });
    d.customers.push({ ...base, id: "cust_t7", code: "C-T7", name: "架空 七郎", phone: "096-000-7777", address: "合志市野々島7000" });
  });
  const newReception = async (text) => (await act(koshiStaff, () => RA.createReception(form({ source: "text", text })))).path?.split("/").pop();
  let id = await newReception("架空様 野々島6000-1 096-000-6666 障子");
  let r = await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_t6", customerName: "架空", address: "野々島6000-1", phone: "096-000-6666", summary: "障子", confirmedUncertain: "on" })));
  eq(db().customers.find((c) => c.id === "cust_t6").address, "合志市野々島6000-1", `紐付けると番地のない登録の住所を補う (${r.msg ?? r.err})`);
  id = await newReception("架空様 野々島7100 096-000-7777 襖");
  r = await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_t7", customerName: "架空", address: "野々島7100", phone: "096-000-7777", summary: "襖", confirmedUncertain: "on" })));
  eq(db().customers.find((c) => c.id === "cust_t7").address, "合志市野々島7000", "違う住所はその場では変えない");
  ok(/違います|異なります/.test(r.msg ?? ""), `知らせ: メモの住所が登録と違う (${r.msg})`);
  r = await act(koshiStaff, () => RA.registerReception(form({ id, quick: "addr", customerName: "架空", address: "野々島7100", phone: "096-000-7777", summary: "襖", confirmedUncertain: "on" })));
  eq(db().customers.find((c) => c.id === "cust_t7").address, "合志市野々島7100", `確かめて「登録の住所を更新する」(${r.msg ?? r.err})`);
}

section("■1 顧客の画面の「紐付けられる問い合わせ」も名字・町名では出さない");
{
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_t3", number: "INQ-T3", contactName: "架空", contactPhone: "", channel: "phone", storeId: "koshi", category: "tatami", summary: "畳", detail: "", status: "new", receivedAt: now, createdBy: admin.id, updatedAt: now, media: "unknown", intake: { address: "合志市野々島" } });
    d.inquiries.push({ id: "inq_t4", number: "INQ-T4", contactName: "別の方", contactPhone: "", channel: "phone", storeId: "koshi", category: "tatami", summary: "畳", detail: "", status: "new", receivedAt: now, createdBy: admin.id, updatedAt: now, media: "unknown", intake: { address: "合志市野々島9000-1" } });
  });
  const hits = LS.linkableInquiries(db(), admin, db().customers.find((c) => c.id === "cust_t2"), "").map((h) => h.id);
  ok(!hits.includes("inq_t3"), "名字・町名だけの問い合わせは候補にしない");
  ok(hits.includes("inq_t4"), "番地まで同じ住所の問い合わせは候補");
}

section("■7 誤って紐付けた問い合わせを正しいお客様へ (inquiry-rehome.ts)");
{
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_t5", number: "INQ-T5", customerId: "cust_t2", contactName: "架空", contactPhone: "080-1234-0000", channel: "phone", storeId: "koshi", category: "shoji", summary: "障子10枚", detail: "", status: "in_progress", receivedAt: now, createdBy: admin.id, updatedAt: now, media: "unknown", intake: { address: "合志市野々島5000-9" } });
    d.schedule.push({ id: "ev_t5", title: "架空 様 現場見積 (現見)", kind: "onsite_quote", date: "2099-12-21", slot: "am", storeId: "koshi", assigneeIds: [], customerId: "cust_t2", inquiryId: "inq_t5", source: "manual", location: "合志市野々島", createdAt: now });
    d.customers.find((c) => c.id === "cust_t2").contacts = [{ id: "cc_t5", relation: "問い合わせの電話", phone: "080-1234-0000" }];
  });
  const spec = { from: "cust_t2", inquiries: ["inq_t5"], customer: { name: "架空", phone: "080-1234-0000", address: "野々島5000-9", storeId: "koshi" }, removeContacts: ["cc_t5"], events: [{ inquiry: "inq_t5", kind: "delivery", date: "2099-12-23", slot: "pm", work: "シ10" }] };
  const plan = RH.planInquiryRehome(db(), spec);
  ok(plan.ok && plan.to.created && plan.to.address === "合志市野々島5000-9", `確認: 新しいお客様 (住所は市から) ${JSON.stringify(plan.problems)}`);
  ok(plan.locations.some((l) => l.id === "ev_t5") && plan.events[0].exists === false, "確認: 予定の場所 (町名だけ) と足す予定");
  let done;
  await store.mutate((d) => (done = RH.applyInquiryRehome(d, spec)));
  const inq = db().inquiries.find((i) => i.id === "inq_t5");
  const to = db().customers.find((c) => c.id === inq.customerId);
  ok(done.ok && to && to.id !== "cust_t2" && to.phone === "080-1234-0000", "問い合わせを新しいお客様へ");
  eq(db().schedule.find((e) => e.id === "ev_t5").customerId, to.id, "問い合わせの予定も移す");
  eq(db().schedule.find((e) => e.id === "ev_t5").location, "合志市野々島5000-9", "予定の場所を番地まで");
  ok(!db().customers.find((c) => c.id === "cust_t2").contacts?.some((x) => x.id === "cc_t5"), "前のお客様に足した電話番号を外す");
  const del = db().schedule.find((e) => e.inquiryId === "inq_t5" && e.kind === "delivery");
  eq([del?.date, del?.slot, del?.customerId, del?.work], ["2099-12-23", "pm", to.id, "シ10"], "納品の予定を登録");
  const count = db().customers.length;
  const events = db().schedule.length;
  await store.mutate((d) => (done = RH.applyInquiryRehome(d, spec)));
  eq([db().customers.length, db().schedule.length, done.ok], [count, events, true], "2 回目は何もしない (同じ電話番号のお客様を使う・同じ予定は足さない)");
  ok(db().auditLogs.some((l) => l.entity === "inquiry" && l.entityId === "inq_t5" && /誤った紐付けの修正/.test(l.summary)), "変更履歴");
}

section("■4 案件・受注の一覧の住所と地図の印");
{
  await store.mutate((d) => {
    d.orders.push({ id: "o_t1", number: "O-T1", customerId: "cust_t3", storeId: "koshi", title: "畳", category: "tatami", contractDate: "2026-12-01", total: 1000, status: "scheduled", workerIds: [], createdBy: admin.id, createdAt: now, updatedAt: now });
    d.orders.push({ id: "o_t2", number: "O-T2", customerId: "cust_t3", storeId: "koshi", title: "畳", category: "tatami", contractDate: "2026-12-01", total: 1000, status: "scheduled", workerIds: [], siteAddress: "合志市御代志1000", createdBy: admin.id, createdAt: now, updatedAt: now });
  });
  const a = LM.recordPlaceMark(db(), { kind: "order", row: db().orders.find((o) => o.id === "o_t1") });
  eq([a.address, a.site, a.mark], ["合志市須屋8100", false, undefined], "施工場所のない受注 = お客様の住所 (地図なし)");
  const b = LM.recordPlaceMark(db(), { kind: "order", row: db().orders.find((o) => o.id === "o_t2") });
  eq([b.address, b.site], ["合志市御代志1000", true], "施工場所のある受注 = 現場");
  const c = LM.recordPlaceMark(db(), { kind: "inquiry", row: db().inquiries.find((i) => i.id === "inq_t5") });
  eq(c.address, "合志市野々島5000-9", "問い合わせ = 問い合わせの画面と同じ場所");
}

section("■5 点検の予定");
{
  ok(K.SCHEDULE_KIND.inspection?.label === "点検" && K.SCHEDULE_KIND.inspection.group === "case", "予定の種類「点検」(案件の予定)");
  ok(K.SCHEDULE_KINDS.includes("inspection"), "予定の入力で選べる");
}

section("■3 前の画面に戻る (画面の並び)");
{
  const BB = await imp("lib/back-stack.ts");
  eq(BB.nextStack([], "/inquiries/a"), ["/inquiries/a"], "最初の画面");
  eq(BB.nextStack(["/inquiries/a"], "/schedule"), ["/inquiries/a", "/schedule"], "次の画面に進む");
  eq(BB.nextStack(["/inquiries/a", "/schedule"], "/inquiries/a"), ["/inquiries/a"], "1 つ前の画面に戻ったら外す");
  eq(BB.nextStack(["/inquiries/a", "/schedule"], "/schedule"), ["/inquiries/a", "/schedule"], "同じ画面 (表示の切り替え) は数えない");
  eq([BB.parentPath("/inquiries/inq_1", "/schedule"), BB.parentPath("/orders", "/schedule")], ["/inquiries", "/schedule"], "前の画面がないときは 1 つ上の画面");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
