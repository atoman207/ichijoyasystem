/**
 * お客様のご要望 2026-12-02「■1 受注登録漏れの防止」「■2 受注登録から日程登録への動線」「■3 顧客情報の更新」のテスト
 *   node scripts/tests/schedule/quote-next.test.mjs   (npm run test:schedule)
 * 1. 見積を登録すると、登録した人が「受注登録する / 見積のみ」を選ぶまで選択の画面を出す (src/lib/quote-next.ts)
 * 2. 受注登録の「日程未定」(品目だけ・日付なし。予定表に載せない)・入力の誤りは選択の画面に戻る (errorTo)
 * 3. 見積の登録と一緒に顧客情報を更新 (お名前・フリガナ・住所・電話番号の追加。src/lib/customer-basics-update.ts)
 * AI・外部への送信は使わない。データは一時フォルダーの JSON。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-quote-next-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "quote-next-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-quote-next",
  CRON_SECRET: "test-cron-quote-next",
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


const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const now = new Date().toISOString();
await store.mutate((x) => {
  const mk = (id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
  mk("u_qn_mgr", "store_manager");
  mk("u_qn_staff", "store_staff");
  x.users.push({ id: "u_qn_admin", name: "試験 管理者", email: "u_qn_admin@example.test", role: "admin", title: "admin", storeId: x.stores.find((s) => s.kind === "hq")?.id ?? S, active: true, createdAt: now, updatedAt: now });
  const cust = (id, extra = {}) => x.customers.push({ id, code: `C-7${id.slice(-4)}`, name: `架空 ${id}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町2", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now, ...extra });
  cust("c_qn_a1");
  cust("c_qn_b1", { name: "仮名", phone: "096-000-1111" });
  cust("c_qn_b2", { name: "別人 次郎", phone: "090-0000-2222" });
  cust("c_qn_b3", { name: "空欄 三郎" });
  x.inquiries.push({ id: "inq_qn_a1", number: "INQ-2026-7001", customerId: "c_qn_a1", storeId: S, channel: "phone", category: "tatami", summary: "表替え", detail: "", status: "in_progress", receivedAt: now, createdBy: "u_qn_staff", createdAt: now, updatedAt: now, media: "repeat" });
});
const u = (id) => db().users.find((x) => x.id === id);
const QA = await imp("lib/actions/quotes.ts");
const QN = await imp("lib/quote-next.ts");
const QP = await imp("lib/quote-order-plan.ts");
const items = JSON.stringify([{ name: "畳表替え", spec: "さくら", qty: 6, unit: "畳", unitPrice: 9900 }]);
const newQuoteId = (r) => (r.path?.startsWith("/quotes/") ? r.path.split("/")[2] : null);
const quoteOf = (id) => db().quotes.find((q) => q.id === id);

section("1. 見積を登録したら「受注登録する / 見積のみ」を必ず選ぶ");
let qA, qB;
{
  let r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_a1", inquiryId: "inq_qn_a1", title: "表替え", items, intent: "submit" })));
  qA = newQuoteId(r);
  eq([r.path, r.sp?.get("next"), r.sp?.get("returnTo")], [`/quotes/${qA}`, "1", null], "登録のあとは見積の画面の選択の画面へ (?next=1)");
  ok(r.msg?.includes("「受注登録する」か「見積のみ」"), "どちらかを選ぶように知らせる");
  eq([QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qA)), QN.quoteNextPending(db(), u("u_qn_mgr"), quoteOf(qA))], [true, false], "登録した人には選ぶまで出す・ほかの人には出さない");
  r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_a1", caseId: "new", title: "別の工事", items, intent: "draft", returnTo: "/schedule?view=week&qe=ev_x" })));
  qB = newQuoteId(r);
  eq([r.path, r.sp?.get("next"), r.sp?.get("returnTo")], [`/quotes/${qB}`, "1", "/schedule?view=week&qe=ev_x"], "予定表から作った見積 (下書き) も選択の画面へ。戻り先は選んだあとに使う");
  ok(QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qB)), "下書きの見積も選ぶまで出す");
  // 見積のみ
  r = await act(u("u_qn_staff"), () => QA.finishQuoteOnly(qB, form({ returnTo: "/schedule?view=week&qe=ev_x" })));
  eq([r.path, r.sp?.get("qe"), Boolean(r.msg?.includes("見積のみ"))], ["/schedule", "ev_x", true], "「見積のみ」: 元の画面 (予定表) に戻る");
  eq([QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qB)), Boolean(quoteOf(qB)?.orderId)], [false, false], "選んだあとは出さない (受注はまだ)");
  ok(db().auditLogs.some((l) => l.entity === "quote" && l.entityId === qB && l.summary.includes("見積のみ")), "選んだことを変更履歴に残す");
  r = await act(u("u_qn_staff"), () => QA.finishQuoteOnly(qB, form({})));
  eq([r.path?.startsWith("/cases/") || r.path === `/quotes/${qB}`, db().auditLogs.filter((l) => l.entityId === qB && l.summary.includes("見積のみ")).length], [true, 1], "2 回押しても記録は 1 回・戻り先がなければ案件の画面");
  r = await act(u("u_qn_staff"), () => QA.finishQuoteOnly(qB, form({ returnTo: "//evil.example/x" })));
  ok(!r.url.includes("evil"), "外部のサイトへの戻り先は使わない");
  // 古い「まだ選んでいない」は出さない
  const old = new Date(Date.now() + (QN.QUOTE_NEXT_DAYS + 1) * 86400000);
  eq(QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qA), old), false, `${QN.QUOTE_NEXT_DAYS} 日を過ぎたら出さない`);
}

section("2. 受注登録する → 日程 (日程未定も選べる)");
{
  const plan = QP.quoteOrderPlan(db(), u("u_qn_staff"), quoteOf(qA));
  ok(plan && !("blocked" in plan) && plan.initial.length > 0, "選択の画面から受注にできる (日程の案)");
  // 入力の誤り (時間だけ・日付なし) は選択の画面に戻る
  const errorTo = `/quotes/${qA}?next=1`;
  let r = await act(u("u_qn_staff"), () => QA.convertQuoteToOrder(qA, form({ onsite: "0", errorTo, handovers: JSON.stringify(plan.initial.map((x) => ({ id: x.id, item: x.item, pickupStart: "10:00" }))) })));
  eq([r.path, r.sp?.get("next"), Boolean(r.err), Boolean(quoteOf(qA).orderId)], [`/quotes/${qA}`, "1", true, false], "入力の誤りは選択の画面に戻る (受注は作らない)");
  ok(QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qA)), "誤りで戻ったあとも、選ぶまで出す");
  const events0 = db().schedule.length;
  // 日程未定: 品目だけ (日付なし)
  r = await act(u("u_qn_staff"), () => QA.convertQuoteToOrder(qA, form({ onsite: "0", errorTo, note: "日程はご連絡待ち", siteAddress: plan.siteAddress, handovers: JSON.stringify(plan.initial.map((x) => ({ id: x.id, item: x.item, label: x.label }))) })));
  const o = db().orders.find((x) => x.quoteId === qA);
  eq([Boolean(o), r.path === `/orders/${o?.id}`, o?.scheduledStart ?? null, (o?.handovers ?? []).every((h) => !h.pickupDate && !h.deliveryDate), (o?.handovers ?? []).length > 0], [true, true, null, true, true], "日程未定のまま受注登録 (品目はあり・日付なし)");
  eq(db().schedule.length, events0, "日程未定の受注は予定表に載せない");
  eq(QN.quoteNextPending(db(), u("u_qn_staff"), quoteOf(qA)), false, "受注登録したら選択の画面は出さない");
  eq(Object.keys(QN.readQuoteNext(db())).length, 0, "選び終わった見積は記録から外す");
}

section("3. 見積の登録と一緒に顧客情報を更新");
{
  const cu = (id) => db().customers.find((c) => c.id === id);
  // 名字だけ → フルネーム、フリガナ (ひらがな → カタカナ)、登録にない電話番号を足す (登録済みの番号は残す)
  let r = await act(u("u_qn_mgr"), () => QA.createQuote(form({ customerId: "c_qn_b1", caseId: "new", title: "表替え", items, intent: "submit", custFor: "c_qn_b1", custName: "仮名 花子", custKana: "かめい はなこ", custAddress: "熊本県テスト市テスト町2", custAddPhone: "090-1111-2222" })));
  const c1 = cu("c_qn_b1");
  eq([Boolean(newQuoteId(r)), c1.name, c1.kana, c1.phone, (c1.contacts ?? []).map((x) => x.phone)], [true, "仮名 花子", "カメイ ハナコ", "096-000-1111", ["090-1111-2222"]], "お名前・フリガナを更新、電話番号は登録済みの番号を残して追加");
  ok(r.msg?.includes("お客様の情報"), "何を更新したか知らせる");
  const log = db().auditLogs.find((l) => l.entity === "customer" && l.entityId === "c_qn_b1" && l.summary.includes("見積の登録のときに"));
  eq((log?.changes ?? []).map((c) => c.field).sort(), ["contacts", "kana", "name"], "変更履歴に変更前後 (お名前・フリガナ・ほかの電話番号)");
  ok(db().threads.some((t) => (t.title ?? t.subject ?? "").includes("顧客情報の変更") || JSON.stringify(t).includes("顧客情報の変更")), "店長の重要な情報の変更は本部・管理者にお知らせ");
  // 同じ内容をもう一度 (変更なし) → 何も変えない
  const audits = db().auditLogs.filter((l) => l.entity === "customer" && l.entityId === "c_qn_b1").length;
  r = await act(u("u_qn_mgr"), () => QA.createQuote(form({ customerId: "c_qn_b1", caseId: "new", title: "2 回目", items, intent: "submit", custFor: "c_qn_b1", custName: "仮名 花子", custKana: "カメイ ハナコ", custAddress: "熊本県テスト市テスト町2", custAddPhone: "090 1111 2222" })));
  eq([Boolean(newQuoteId(r)), db().auditLogs.filter((l) => l.entity === "customer" && l.entityId === "c_qn_b1").length, (cu("c_qn_b1").contacts ?? []).length], [true, audits, 1], "登録と同じ内容・登録済みの番号は何も変えない");
  // ほかのお客様の欄の値 (custFor が違う) は使わない・空の欄は消さない
  r = await act(u("u_qn_mgr"), () => QA.createQuote(form({ customerId: "c_qn_b2", caseId: "new", title: "別人", items, intent: "submit", custFor: "c_qn_b1", custName: "まちがい", custAddPhone: "090-9999-0000" })));
  eq([Boolean(newQuoteId(r)), cu("c_qn_b2").name, cu("c_qn_b2").contacts ?? null], [true, "別人 次郎", null], "選び直す前のお客様の欄の値は、ほかのお客様に入れない");
  r = await act(u("u_qn_mgr"), () => QA.createQuote(form({ customerId: "c_qn_b2", caseId: "new", title: "空欄", items, intent: "submit", custFor: "c_qn_b2", custName: "", custKana: "", custAddress: "", custAddPhone: "" })));
  eq([cu("c_qn_b2").name, cu("c_qn_b2").address], ["別人 次郎", "熊本県テスト市テスト町2"], "空の欄では登録を消さない");
  // ほかのお客様に登録されている番号は足さない
  r = await act(u("u_qn_mgr"), () => QA.createQuote(form({ customerId: "c_qn_b2", caseId: "new", title: "番号", items, intent: "submit", custFor: "c_qn_b2", custName: "別人 次郎", custAddPhone: "096-000-1111" })));
  eq([Boolean(newQuoteId(r)), cu("c_qn_b2").contacts ?? null, Boolean(r.msg?.includes("追加していません"))], [true, null, true], "ほかのお客様の電話番号は追加しない (理由を知らせる)");
  // 電話番号が空のお客様は主の電話番号に入れる
  r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_b3", caseId: "new", title: "電話", items, intent: "submit", custFor: "c_qn_b3", custName: "空欄 三郎", custAddPhone: "０９０－３３３３－４４４４" })));
  eq([cu("c_qn_b3").phone, cu("c_qn_b3").contacts ?? null], ["090-3333-4444", null], "電話番号の登録がなければ主の電話番号に (全角も読む)");
  // 読めない電話番号は見積を作らずに知らせる
  const quotes = db().quotes.length;
  r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_b3", caseId: "new", title: "誤り", items, intent: "submit", custFor: "c_qn_b3", custAddPhone: "12345" })));
  eq([Boolean(r.err), r.path, db().quotes.length], [true, "/quotes/new", quotes], "短すぎる電話番号は登録せずに知らせる (見積も作らない)");
  // 設定で「顧客の重要情報の変更に承認」をオンにしているとき: 店舗スタッフのお名前の変更は申請 (見積は登録する)
  const AR = await imp("lib/approval-rules.ts");
  await store.mutate((x) => {
    const row = x.settings.find((s) => s.id === AR.APPROVAL_SETTINGS_ID);
    if (row) row.value = { ...row.value, customerChange: true };
    else x.settings.push({ id: AR.APPROVAL_SETTINGS_ID, value: { customerChange: true }, updatedAt: now });
  });
  r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_b3", caseId: "new", title: "申請", items, intent: "submit", custFor: "c_qn_b3", custName: "空欄 三郎太", custAddPhone: "090-5555-6666" })));
  const ap = db().approvals.find((a) => a.type === "customer_change" && a.targetId === "c_qn_b3" && a.status === "pending");
  eq([Boolean(newQuoteId(r)), cu("c_qn_b3").name, Boolean(ap), (cu("c_qn_b3").contacts ?? []).map((x) => x.phone)], [true, "空欄 三郎", true, ["090-5555-6666"]], "承認が要る設定では、お名前は申請 (承認まで元のまま)・電話番号の追加は反映・見積は登録");
  r = await act(u("u_qn_staff"), () => QA.createQuote(form({ customerId: "c_qn_b3", caseId: "new", title: "申請中", items, intent: "submit", custFor: "c_qn_b3", custName: "空欄 四郎" })));
  eq([Boolean(newQuoteId(r)), cu("c_qn_b3").name, db().approvals.filter((a) => a.type === "customer_change" && a.targetId === "c_qn_b3").length], [true, "空欄 三郎", 1], "承認待ちの変更があるお客様は重要な情報を変えない (見積は登録する)");
  // 画面に出す登録内容
  globalThis.__testUser = u("u_qn_staff");
  let view;
  try {
    view = await QA.loadCustomerBasics("c_qn_b1");
  } finally {
    globalThis.__testUser = undefined;
  }
  eq([view?.name, view?.phones.map((p) => p.phone)], ["仮名 花子", ["096-000-1111", "090-1111-2222"]], "確認の欄に出す登録内容 (登録済みの電話番号すべて)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
