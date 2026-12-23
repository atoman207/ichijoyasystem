/**
 * 問い合わせの登録のときの「新規案件 / 既存の案件に追加」と、同じ情報を 1 回だけ入れる (お客様のご要望 2026-11-26「■2」「■5」) のテスト
 *   node scripts/tests/reception/case-choice.test.mjs   (npm run test:reception)
 * 1. 案件の候補 (src/lib/case-choice.ts): 進行中・最近の完了 (3 年以内)・追加できるか・初めに選ぶ案件
 * 2. 問合せ登録 (actions/reception.ts の registerReception): 案件に追加しても問い合わせを作る (caseId)・完了した案件へのクレーム・
 *    選んだ媒体・担当店舗・担当者を紐付けのあとも残す (_reg)・施工現場の住所の担当エリア・案件の予定の二重登録・「予定表で確認」のリンク・案件の画面から (caseId)
 * 3. 手入力の問い合わせ (actions/inquiries.ts の createInquiry・loadCustomerCases)
 * 4. 既存の案件に追加 (mergeInquiryIntoCase) と、付け替えのときに案件から外す (linkInquiryToCustomer)
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-case-choice-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "case-choice-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-case-choice",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE)/.test(k)) delete process.env[k];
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
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  return fd;
};

const store = await imp("lib/db/store.ts");
const R = await imp("lib/reception.ts");
const RA = await imp("lib/actions/reception.ts");
const IA = await imp("lib/actions/inquiries.ts");
const CC = await imp("lib/case-choice.ts");
const CG = await imp("lib/case-group.ts");
const F = await imp("lib/format.ts");
await store.syncDb();
const db = () => store.getDb();

const nowIso = new Date().toISOString();
const today = F.toDateKey(new Date());
const future = (n) => F.addDays(today, n);
const yearsAgo = (n) => `${Number(today.slice(0, 4)) - n}${today.slice(4)}`;
const koshi = db().stores.find((s) => s.id === "koshi");
const admin = db().users.find((u) => u.role === "admin" && u.active);
const koshiManager = db().users.find((u) => u.id === koshi.managerUserId && u.active);
const koshiStaff = db().users.find((u) => u.active && u.storeId === "koshi" && u.role === "store_staff" && u.id !== koshiManager?.id);
const estimator = db().users.find((u) => u.active && u.storeId === "koshi" && u.id !== koshiStaff?.id && u.id !== koshiManager?.id) ?? koshiManager;
const otherStore = db().stores.find((s) => s.id !== "koshi" && s.kind !== "hq");
ok(admin && koshiManager && koshiStaff && otherStore, "サンプルデータ: 管理者・合志店の店長と社員・ほかの店舗がいる");

// お客様 1 人の案件: A = 問い合わせ → 見積 → 受注 (進行中) / B = 完了した受注 (1 年前) / C = 完了した受注 (5 年前) / D = ほかの店舗の受注 (進行中)
await store.mutate((d) => {
  const base = { kana: "", type: "individual", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: nowIso, updatedAt: nowIso };
  d.customers.push({ ...base, id: "cust_cc1", code: "C-CC1", name: "案件 一郎", phone: "090-8301-0001", storeId: "koshi", address: "熊本県テスト市かがみ町1-2" });
  d.customers.push({ ...base, id: "cust_cc2", code: "C-CC2", name: "別人 二郎", phone: "090-8302-0002", storeId: "koshi", address: "熊本県テスト市かがみ町9-9" });
  const inqBase = { channel: "phone", category: "tatami", detail: "", createdBy: koshiStaff.id, updatedAt: nowIso, receivedAt: nowIso };
  d.inquiries.push({ ...inqBase, id: "inq_cc_a", number: "INQ-CC-A", customerId: "cust_cc1", contactName: "案件 一郎", storeId: "koshi", summary: "和室の表替え", status: "quoted", quoteId: "q_cc_a", media: "flyer", assignedUserId: koshiStaff.id });
  d.quotes.push({ id: "q_cc_a", number: "Q-CC-A", version: 1, customerId: "cust_cc1", inquiryId: "inq_cc_a", storeId: "koshi", title: "和室6畳 表替え", category: "tatami", items: [], subtotal: 60000, tax: 6000, total: 66000, status: "approved", validUntil: future(30), createdBy: koshiStaff.id, estimatorId: estimator.id, orderId: "o_cc_a", createdAt: nowIso, updatedAt: nowIso });
  const order = { category: "tatami", total: 66000, workerIds: [], progressNotes: [], createdBy: koshiManager.id, createdAt: nowIso, updatedAt: nowIso };
  d.orders.push({ ...order, id: "o_cc_a", number: "O-CC-A", quoteId: "q_cc_a", customerId: "cust_cc1", storeId: "koshi", title: "和室6畳 表替え", status: "scheduled", contractDate: today, scheduledStart: `${future(10)}T09:00:00+09:00` });
  d.orders.push({ ...order, id: "o_cc_b", number: "O-CC-B", customerId: "cust_cc1", storeId: "koshi", title: "襖 4枚 張替え", status: "paid", contractDate: yearsAgo(1), completedAt: yearsAgo(1), salesDate: yearsAgo(1), closedAt: `${yearsAgo(1)}T12:00:00+09:00`, createdAt: `${yearsAgo(1)}T09:00:00+09:00`, updatedAt: `${yearsAgo(1)}T12:00:00+09:00` });
  d.orders.push({ ...order, id: "o_cc_c", number: "O-CC-C", customerId: "cust_cc1", storeId: "koshi", title: "網戸 張替え", status: "paid", contractDate: yearsAgo(5), completedAt: yearsAgo(5), salesDate: yearsAgo(5), closedAt: `${yearsAgo(5)}T12:00:00+09:00`, createdAt: `${yearsAgo(5)}T09:00:00+09:00`, updatedAt: `${yearsAgo(5)}T12:00:00+09:00` });
  d.orders.push({ ...order, id: "o_cc_d", number: "O-CC-D", customerId: "cust_cc1", storeId: otherStore.id, title: "洋室 クロス", status: "confirmed", contractDate: today, createdBy: admin.id });
  // 案件 A の予定 (引き取り)
  d.schedule.push({ id: "ev_cc_a", title: "案件 一郎 引取", kind: "pickup", date: future(10), storeId: "koshi", assigneeIds: [koshiStaff.id], orderId: "o_cc_a", customerId: "cust_cc1", source: "order", createdBy: koshiStaff.id, createdAt: nowIso });
  // 営業エリア (社外秘の実データは使わない): テスト市みほん町 → ほかの店舗
  d.salesAreas.push({ id: "sa_cc1", municipality: "", town: "テスト市みほん町", storeId: otherStore.id, validFrom: "2020-01-01", source: "manual", createdBy: admin.id, createdAt: nowIso });
});

/* ================================================================== */
section("1. 案件の候補 (src/lib/case-choice.ts)");
{
  const o = CC.caseOptionsForCustomer(db(), koshiStaff, "cust_cc1", today);
  eq(o.open.map((c) => c.id).sort(), ["inq_cc_a", "o_cc_d"].sort(), "進行中の案件 (最初の記録の ID = 案件の ID)");
  eq(o.past.map((c) => c.id), ["o_cc_b"], "完了した案件は 3 年以内だけ (5 年前は出さない)");
  const a = o.open.find((c) => c.id === "inq_cc_a");
  eq([a.number, a.title, a.storeId, a.media, a.ownerId, a.canAdd, a.href], ["INQ-CC-A", "和室6畳 表替え", "koshi", "flyer", estimator.id, true, "/cases/inq_cc_a"], "案件の番号・工事内容・店舗・媒体・担当 (見積の担当者)・追加できる・案件の画面");
  ok(a.stageLabel && a.amount === 66000, "進み具合と金額");
  eq(o.open.find((c) => c.id === "o_cc_d").canAdd, true, "ほかの店舗の案件にも店舗スタッフが追加できる (お客様の決定 2026-12-01。canEditCaseStore)");
  eq(CC.caseOptionsForCustomer(db(), koshiManager, "cust_cc1", today).open.find((c) => c.id === "o_cc_d").canAdd, true, "店長は全店舗の案件に追加できる (canEditCaseStore)");
  eq(CC.initialCaseChoice(o), "new", "進行中が 2 件なら新規案件のまま (人が選ぶ)");
  eq(CC.initialCaseChoice({ open: [a], past: [] }), "inq_cc_a", "進行中が 1 件だけならその案件を提案");
  eq(CC.initialCaseChoice(o, "o_cc_b"), "o_cc_b", "指定 (案件の画面から・前に選んだ) が候補にあればそれ");
  eq(CC.initialCaseChoice(o, "o_cc_d"), "o_cc_d", "ほかの店舗の案件も指定どおり選ぶ");
  eq(CC.caseOptionsForCustomer(db(), { ...koshiStaff, active: false }, "cust_cc1", today).open.find((c) => c.id === "o_cc_d")?.canAdd ?? false, false, "無効のアカウントは追加できない");
  eq(CC.initialCaseChoice({ open: [a], past: [] }, "new"), "new", "前に新規案件を選んでいればそのまま");
  const otherStoreCase = CC.caseForAdd(db(), koshiStaff, "o_cc_d");
  ok(!("error" in otherStoreCase) && otherStoreCase.caseId, "店舗スタッフもほかの店舗の案件に追加できる");
  const viaOrder = CC.caseForAdd(db(), koshiStaff, "o_cc_a");
  eq([viaOrder.caseId, viaOrder.target?.id, viaOrder.media, viaOrder.category], ["inq_cc_a", "o_cc_a", "flyer", "tatami"], "記録の ID からも案件が決まる (受注 → 見積 → 問い合わせ)・連絡を残すのはいちばん進んだ記録 (受注)");
  eq(CC.caseForAdd(db(), koshiStaff, "q_cc_a", undefined, { record: true }).target?.id, "q_cc_a", "登録先で記録を選んだときはその記録に残す");
}

/* ================================================================== */
section("2. 問合せ登録: 案件に追加しても問い合わせを作る");
const newReception = async (user, text, extra = {}) => {
  const r = await act(user, () => RA.createReception(form({ source: "text", text, ...extra })));
  return r.path?.split("/").pop();
};
{
  // 案件の画面の「この案件に問い合わせを追加」から (caseId): お客様と案件が決まった状態
  const id = await newReception(koshiStaff, "案件一郎様から電話。090-8301-0001。引取の時間を午後にしてほしい", { caseId: "o_cc_a" });
  const doc = db().documents.find((d) => d.id === id);
  const meta = R.receptionMetaOf(doc);
  eq([meta.customerId, meta.reg.caseId, meta.channel], ["cust_cc1", "inq_cc_a", "phone"], "案件の画面から: お客様 = 案件のお客様・案件を選んだ状態・入口の初期値は電話");
  const before = db().inquiries.length;
  const notes = db().orders.find((o) => o.id === "o_cc_a").progressNotes.length;
  // 媒体を選ばなければ案件の媒体、担当者を選ばなければ案件の担当、担当店舗は案件の店舗
  const r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "inq_cc_a", summary: "引取の時間を午後に変更", storeId: "koshi", storeAuto: "1", confirmedUncertain: "on" })));
  const inq = db().inquiries.find((i) => i.sourceRef === `reception:${id}`);
  ok(!r.err && (r.path === "/cases/inq_cc_a" || r.path?.startsWith("/inquiries/reception/")), `案件に追加 (${r.msg ?? r.err})`);
  ok(db().inquiries.length === before + 1 && inq?.caseId === "inq_cc_a" && inq.customerId === "cust_cc1", "問い合わせを 1 件作る (caseId = 案件)");
  eq([inq.media, inq.storeId, inq.assignedUserId, inq.status], ["flyer", "koshi", estimator.id, "new"], "媒体 = 案件の媒体・担当店舗 = 案件の店舗・担当者 = 案件の担当・状態は新規");
  ok(db().orders.find((o) => o.id === "o_cc_a").progressNotes.length === notes + 1, "受注の経過メモにも残す");
  const map = CG.buildCaseMap(db());
  eq(map.caseOf(inq.id), "inq_cc_a", "案件の記録に入る (case-group)");
  ok(CG.customerCaseSummaries(db(), "cust_cc1", today).open.find((c) => c.id === "inq_cc_a")?.counts.inquiries === 2, "案件の問い合わせが 2 件");
  ok(r.msg?.includes(inq.number) && r.msg.includes("INQ-CC-A"), "知らせに問い合わせ番号と案件番号");
}
{
  // 完了した案件へのクレーム・手直し (過去の案件を選んで紐付ける)
  const id = await newReception(koshiStaff, "案件一郎様から電話。090-8301-0001。去年張り替えた襖の引手が外れた");
  let r = await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc1", confirmedUncertain: "on" })));
  ok(!r.err && R.receptionMetaOf(db().documents.find((d) => d.id === id)).customerId === "cust_cc1", "お客様に紐付ける");
  r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "o_cc_b", summary: "襖の引手が外れた (手直し)", media: "repeat", storeId: "koshi", storeAuto: "1", confirmedUncertain: "on" })));
  const inq = db().inquiries.find((i) => i.sourceRef === `reception:${id}`);
  ok(!r.err && (r.path === "/cases/o_cc_b" || r.path?.startsWith("/inquiries/reception/")) && inq?.caseId === "o_cc_b", "完了した案件を選んで問い合わせを追加 (クレーム・手直し)");
  ok(r.msg?.includes("完了した案件"), "知らせに「完了した案件」");
  ok(CG.customerCaseSummaries(db(), "cust_cc1", today).open.some((c) => c.id === "o_cc_b"), "対応中の問い合わせが入った完了の案件は、進行中に戻る");
}
{
  // ほかのお客様の案件には追加しない。ほかの店舗の案件には追加できる (お客様の決定 2026-12-01)
  const id = await newReception(koshiStaff, "案件一郎様から電話。090-8301-0001。洋室のクロスの件");
  await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc1", confirmedUncertain: "on" })));
  await store.mutate((d) => {
    d.orders.push({ id: "o_cc_x", number: "O-CC-X", customerId: "cust_cc2", storeId: "koshi", title: "別人の受注", status: "confirmed", category: "tatami", total: 1000, workerIds: [], progressNotes: [], contractDate: today, createdBy: koshiStaff.id, createdAt: nowIso, updatedAt: nowIso });
  });
  let r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "o_cc_x", summary: "クロスの件", media: "repeat", confirmedUncertain: "on" })));
  ok(/紐付けたお客様の案件ではありません/.test(r.err ?? "") && !db().inquiries.some((i) => i.sourceRef === `reception:${id}`), "紐付けたお客様の案件でなければ断る (問い合わせも作らない)");
  eq(R.receptionMetaOf(db().documents.find((d) => d.id === id)).reg.caseId, "o_cc_x", "断っても選んだ値は残す (入力し直さない)");
  r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "o_cc_d", summary: "クロスの件", media: "repeat", confirmedUncertain: "on" })));
  const added = db().inquiries.find((i) => i.sourceRef === `reception:${id}`);
  ok(!r.err && added?.caseId && (r.path === `/cases/${added.caseId}` || r.path?.startsWith("/inquiries/reception/")), `店舗スタッフもほかの店舗の案件に問い合わせを追加できる (${r.msg ?? r.err})`);
}
{
  // 新規案件は caseId なし
  const id = await newReception(koshiStaff, "案件一郎様から電話。090-8301-0001。洋室のクロスの張替え");
  await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc1", confirmedUncertain: "on" })));
  let r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "new", summary: "洋室のクロスの張替え (新しいご依頼)", media: "repeat", storeId: "koshi", storeAuto: "1", confirmedUncertain: "on" })));
  const inq = db().inquiries.find((i) => i.sourceRef === `reception:${id}`);
  ok(!r.err && inq && !inq.caseId && (r.path === `/inquiries/${inq.id}` || r.path?.startsWith("/inquiries/reception/")) && /新しい案件/.test(r.msg ?? ""), `新規案件として登録 (caseId なし) (${r.msg ?? r.err})`);
  eq(CG.caseIdOf(db(), inq.id), inq.id, "新しい問い合わせが新しい案件の始まり");
}

/* ================================================================== */
section("3. 媒体・担当店舗・担当者は 1 回だけ (紐付け・保存のあとも残す)");
{
  const id = await newReception(koshiStaff, "別人二郎様 090-8302-0002 網戸の張替え。ホームページを見た");
  // 確認の画面で選んでから「このお客様に紐付ける」
  let r = await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc2", media: "web", mediaPicked: "1", storeId: otherStore.id, storeAuto: "", assignedUserId: koshiManager.id, assigneePicked: "1", handoffSent: "1", confirmedUncertain: "on" })));
  let reg = R.receptionMetaOf(db().documents.find((d) => d.id === id)).reg;
  eq([r.err, reg.media, reg.storeId, reg.storeManual, reg.assigneeId, reg.handoff], [null, "web", otherStore.id, true, koshiManager.id, false], "紐付けたあとも選んだ媒体・担当店舗 (手で選んだ)・担当者・引き継ぎを残す");
  // 手で選んでいない値は残さない (開くたびに住所・案件から決め直す)
  r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "save", media: "flyer", mediaPicked: "", storeId: "koshi", storeAuto: "1", assignedUserId: koshiStaff.id, assigneePicked: "" })));
  reg = R.receptionMetaOf(db().documents.find((d) => d.id === id)).reg;
  eq([reg.media, reg.storeId, reg.storeManual, reg.assigneeId], [undefined, "koshi", false, undefined], "自動の値 (手で選んでいない媒体・担当者・住所から決めた店舗) は選んだ値として残さない");
  // 施工現場の住所の担当エリア (住所から自動。storeAuto = 1)
  r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "new", summary: "網戸の張替え", media: "web", storeId: "koshi", storeAuto: "1", siteAddress: "熊本県テスト市みほん町5-5", confirmedUncertain: "on" })));
  const inq = db().inquiries.find((i) => i.sourceRef === `reception:${id}`);
  eq([r.err, inq?.storeId, inq?.siteAddress], [null, otherStore.id, "テスト市みほん町5-5"], `担当店舗は施工現場の住所の担当エリア (${r.msg ?? r.err})`);
}
{
  // 手で選んだ店舗は住所で決め直さない
  const id = await newReception(koshiStaff, "別人二郎様 090-8302-0002 障子の張替え");
  await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc2", confirmedUncertain: "on" })));
  const r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", summary: "障子の張替え", media: "web", storeId: "koshi", storeAuto: "", siteAddress: "熊本県テスト市みほん町7-7", confirmedUncertain: "on" })));
  eq([r.err, db().inquiries.find((i) => i.sourceRef === `reception:${id}`)?.storeId], [null, "koshi"], "手で選んだ担当店舗はそのまま (住所の担当エリアより優先)");
}

/* ================================================================== */
section("4. 案件の予定の二重登録・「予定表で確認」");
{
  const id = await newReception(koshiStaff, "案件一郎様 090-8301-0001 引取の前に一度見てほしい");
  await act(koshiStaff, () => RA.registerReception(form({ id, quick: "link:cust_cc1", confirmedUncertain: "on" })));
  const appts = [
    { kind: "pickup", date: future(10), time: "", slot: "", text: "引取", register: true },
    { kind: "survey", date: future(5), time: "10:00", slot: "", text: "下見", register: true },
  ];
  const events = db().schedule.length;
  const r = await act(koshiStaff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "inq_cc_a", summary: "引取の前に下見", media: "flyer", storeId: "koshi", storeAuto: "1", appointments: JSON.stringify(appts), confirmedUncertain: "on" })));
  ok(!r.err && db().schedule.length === events + 1, `案件の受注の予定 (同じ日の引取) は登録せず、下見だけ登録 (${r.msg ?? r.err})`);
  ok(/同じ案件の予定/.test(r.msg ?? ""), "登録しなかった理由を知らせる");
  // 予定表へ移るときは該当店舗の週の表示 (お客様のご要望 2026-12-01「■1」。以前 (11-29) は日の表示)
  const link = `[[予定表で確認]](/schedule?view=week&date=${future(5)}&store=koshi)`;
  ok(r.msg?.endsWith(link), `知らせの最後に「予定表で確認」のリンク (${r.msg?.slice(-80)})`);
}

/* ================================================================== */
section("4b. 日程の決まった・次の対応が不要な問い合わせは知らせない (お客様のご要望 2026-11-29)");
{
  const NT = await imp("lib/inquiry-notice.ts");
  const Q = await imp("lib/db/queries.ts");
  const other = estimator.id === koshiStaff.id ? koshiManager : estimator;
  // 日程つき: メモの日程を予定表に登録 → 担当者がほかの人でも引き継ぎ (業務依頼) を作らない
  const id1 = await newReception(koshiStaff, "別人二郎様 090-8302-0002 襖の張替え。来週見に来てほしい");
  await act(koshiStaff, () => RA.registerReception(form({ id: id1, quick: "link:cust_cc2", confirmedUncertain: "on" })));
  const threads0 = db().threads.length;
  const appts = [{ kind: "survey", date: future(6), time: "13:00", slot: "", text: "見積り", register: true }];
  let r = await act(koshiStaff, () => RA.registerReception(form({ id: id1, intent: "inquiry", caseId: "new", summary: "襖の張替え (日程決定)", media: "flyer", storeId: "koshi", storeAuto: "1", assignedUserId: other.id, handoff: "on", handoffSent: "1", appointments: JSON.stringify(appts), confirmedUncertain: "on" })));
  const i1 = db().inquiries.find((i) => i.sourceRef === `reception:${id1}`);
  eq([Boolean(r.err), db().threads.length - threads0, i1?.status], [false, 0, "in_progress"], `日程の決まった問い合わせは引き継ぎのメンションを作らない (予定を登録したので対応中) (${r.msg ?? r.err})`);
  ok(/日程が決まっているため/.test(r.msg ?? ""), "知らせなかった理由を伝える");
  ok(i1 && !NT.inquiryNeedsNotice(db(), i1), "日程があれば「知らせる」の対象外");
  // 問い合わせのみ (以前の「次の対応は不要」): 完了で登録・引き継ぎなし・「問い合わせのみ」の印
  const id2 = await newReception(koshiStaff, "別人二郎様 090-8302-0002 先日の工事のお礼の電話");
  await act(koshiStaff, () => RA.registerReception(form({ id: id2, quick: "link:cust_cc2", confirmedUncertain: "on" })));
  r = await act(koshiStaff, () => RA.registerReception(form({ id: id2, intent: "inquiry", caseId: "new", summary: "お礼の電話", media: "repeat", storeId: "koshi", storeAuto: "1", assignedUserId: other.id, handoff: "on", handoffSent: "1", noAction: "1", confirmedUncertain: "on" })));
  const i2 = db().inquiries.find((i) => i.sourceRef === `reception:${id2}`);
  eq([Boolean(r.err), db().threads.length - threads0, i2?.status, i2?.nextAction, i2?.inquiryOnly?.by, /問い合わせのみ/.test(r.msg ?? "")], [false, 0, "closed", undefined, koshiStaff.id, true], `問い合わせのみ: 完了として登録し、メンションしない (${r.msg ?? r.err})`);
  // 日程も次の対応もない: これまでどおり引き継ぐ
  const id3 = await newReception(koshiStaff, "別人二郎様 090-8302-0002 網戸の見積がほしい");
  await act(koshiStaff, () => RA.registerReception(form({ id: id3, quick: "link:cust_cc2", confirmedUncertain: "on" })));
  r = await act(koshiStaff, () => RA.registerReception(form({ id: id3, intent: "inquiry", caseId: "new", summary: "網戸の見積", media: "repeat", storeId: "koshi", storeAuto: "1", assignedUserId: other.id, handoff: "on", handoffSent: "1", confirmedUncertain: "on" })));
  const i3 = db().inquiries.find((i) => i.sourceRef === `reception:${id3}`);
  ok(!r.err && db().threads.length - threads0 === 1 && i3 && NT.inquiryNeedsNotice(db(), i3), `対応が必要な問い合わせはこれまでどおり担当者に引き継ぐ (${r.msg ?? r.err})`);
  // ヘッダーのベル (未対応の問い合わせ) にも対応が必要なものだけ
  const n = Q.notificationsFor(admin);
  ok(n.newInquiryIds.includes(i3.id) && !n.newInquiryIds.includes(i1.id) && !n.newInquiryIds.includes(i2.id), "ベルの「未対応の問い合わせ」は対応が必要なものだけ");
  // 手入力の「問い合わせのみ」
  r = await act(koshiStaff, () => IA.createInquiry(form({ customerId: "cust_cc2", caseId: "new", channel: "phone", media: "repeat", summary: "連絡だけ", category: "tatami", storeId: "koshi", noAction: "1" })));
  const i4 = db().inquiries.at(-1);
  ok(!r.err && i4.status === "closed" && i4.inquiryOnly?.by === koshiStaff.id && !i4.detail.includes("次の対応は不要") && /問い合わせのみ/.test(r.msg ?? ""), `手入力でも「問い合わせのみ」は完了で登録し、印を付ける (${r.msg ?? r.err})`);
}

/* ================================================================== */
section("5. 手入力の問い合わせ (createInquiry)");
{
  const cases = await (async () => {
    globalThis.__testUser = koshiStaff;
    try {
      return await IA.loadCustomerCases("cust_cc1");
    } finally {
      globalThis.__testUser = undefined;
    }
  })();
  ok(cases?.open.some((c) => c.id === "inq_cc_a") && cases.past.length >= 0, "選んだお客様の案件を読む (loadCustomerCases)");
  const before = db().inquiries.length;
  let r = await act(koshiStaff, () => IA.createInquiry(form({ customerId: "cust_cc1", caseId: "inq_cc_a", channel: "phone", summary: "引取の日を確認したい", category: "tatami", storeId: "koshi", storeAuto: "1" })));
  const inq = db().inquiries.at(-1);
  eq([r.err, r.path, inq.caseId, inq.media, inq.storeId, db().inquiries.length], [null, "/cases/inq_cc_a", "inq_cc_a", "flyer", "koshi", before + 1], `既存の案件に問い合わせを追加 (媒体を選ばなければ案件の媒体) (${r.msg ?? r.err})`);
  r = await act(koshiStaff, () => IA.createInquiry(form({ contactName: "新規 三郎", contactPhone: "090-8303-0003", caseId: "inq_cc_a", channel: "phone", media: "web", summary: "x", category: "tatami" })));
  ok(r.err?.includes("お客様"), "新規のお客様を既存の案件には追加しない");
  r = await act(koshiStaff, () => IA.createInquiry(form({ customerId: "cust_cc1", caseId: "new", channel: "phone", summary: "新しいご依頼", category: "tatami", storeId: "koshi", storeAuto: "1" })));
  ok(r.err?.includes("媒体"), "新規案件は媒体が必須");
  r = await act(koshiStaff, () => IA.createInquiry(form({ customerId: "cust_cc1", caseId: "new", channel: "phone", media: "repeat", summary: "玄関の網戸", category: "amido", storeId: "koshi", storeAuto: "1", siteAddress: "熊本県テスト市みほん町3-3" })));
  const n = db().inquiries.at(-1);
  ok(!r.err && !n.caseId && n.storeId === otherStore.id && r.path === `/inquiries/${n.id}`, `新規案件: 担当店舗は施工現場の住所の担当エリア (${r.msg ?? r.err})`);

  // 基本情報が 1 つだけでも登録できる (お客様のご確認 2026-11-29。src/lib/customer-basics.ts)
  r = await act(koshiStaff, () => IA.createInquiry(form({ contactPhone: "090-8303-7771", caseId: "new", channel: "phone", media: "web", summary: "電話番号だけ分かる", category: "tatami", storeId: "koshi" })));
  const p1 = db().inquiries.at(-1);
  const c1 = db().customers.find((c) => c.id === p1.customerId);
  eq([r.err, p1.summary, c1?.name, c1?.phone, c1?.address, p1.contactName], [null, "電話番号だけ分かる", "お名前未確認", "090-8303-7771", "", "お名前未確認"], `電話番号だけ: お名前は「お名前未確認」で顧客も登録 (${r.msg ?? r.err})`);
  ok(c1?.notes?.includes("未入力: お名前・住所"), "顧客のメモに未入力の項目");
  r = await act(koshiStaff, () => IA.createInquiry(form({ address: "熊本県テスト市ためし町8-8", caseId: "new", channel: "phone", media: "web", summary: "住所だけ分かる", category: "tatami", storeId: "koshi" })));
  ok(!r.err && db().customers.find((c) => c.id === db().inquiries.at(-1).customerId)?.address === "テスト市ためし町8-8", `住所だけでも登録できる (${r.msg ?? r.err})`);
  const count0 = db().inquiries.length;
  r = await act(koshiStaff, () => IA.createInquiry(form({ caseId: "new", channel: "phone", media: "web", summary: "何も分からない", category: "tatami", storeId: "koshi" })));
  ok(r.err?.includes("1 つ以上") && db().inquiries.length === count0, "お名前・住所・電話番号のどれもなければ登録しない");
  const B = await imp("lib/customer-basics.ts");
  eq(B.missingBasics(c1), ["name", "address"], "未入力の基本情報 (お名前未確認・住所)");

  // あとから追記: 空の項目に入れるのは承認なしで反映 (お知らせもなし)。入っている値の変更も承認なしで反映し、担当店舗の店長・本部・管理者に知らせる (2026-12-01「■4」)
  const CA = await imp("lib/actions/customers.ts");
  const editForm = (over) => form({ name: c1.name, kana: "", type: "individual", phone: c1.phone, email: "", address: c1.address, postalCode: "", storeId: c1.storeId, assignedUserId: c1.assignedUserId ?? "", preferredChannel: "phone", tags: "", notes: c1.notes ?? "", ...over });
  const ap0 = db().approvals.length;
  r = await act(koshiStaff, () => CA.updateCustomer(c1.id, editForm({ name: "追記 花子", address: "熊本県テスト市ためし町9-9" })));
  const c1b = db().customers.find((c) => c.id === c1.id);
  eq([c1b.name, c1b.address, db().approvals.length], ["追記 花子", "テスト市ためし町9-9", ap0], `お名前未確認 → お名前・空の住所に入れるのは承認なしで反映 (${r.msg ?? r.err})`);
  r = await act(koshiStaff, () => CA.updateCustomer(c1.id, editForm({ name: "追記 花子", address: "熊本県テスト市ためし町9-9", phone: "090-8303-7772" })));
  const c1c = db().customers.find((c) => c.id === c1.id);
  ok(c1c.phone === "090-8303-7772" && !db().approvals.some((a) => a.type === "customer_change" && a.targetId === c1.id && a.status === "pending"), `入っている電話番号の変更も承認なしで反映 (${r.msg ?? r.err})`);
  ok(r.msg?.includes("お知らせしました") && db().threads.some((t) => t.relatedType === "customer" && t.relatedId === c1.id && t.kind === "notice"), "店舗スタッフの重要な情報の変更は社内連絡で知らせる");
}

/* ================================================================== */
section("6. 既存の案件に追加 (mergeInquiryIntoCase)・付け替えで案件から外す");
{
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_cc_m", number: "INQ-CC-M", customerId: "cust_cc1", contactName: "案件 一郎", channel: "ai_chat", storeId: "koshi", category: "tatami", summary: "引き取りの日の確認", detail: "AI 相談: 引き取りの日を確認したい", status: "new", receivedAt: nowIso, createdBy: "system", updatedAt: nowIso });
    d.schedule.push({ id: "ev_cc_m", title: "確認の電話", kind: "visit", date: future(3), storeId: "koshi", assigneeIds: [koshiStaff.id], inquiryId: "inq_cc_m", customerId: "cust_cc1", source: "manual", createdBy: koshiStaff.id, createdAt: nowIso });
  });
  let r = await act(koshiStaff, () => IA.mergeInquiryIntoCase("inq_cc_m", form({ caseId: "inq_cc_m" })));
  ok(r.err?.includes("この問い合わせの案件"), "自分の案件には追加しない");
  r = await act(koshiStaff, () => IA.mergeInquiryIntoCase("inq_cc_m", form({ caseId: "inq_cc_a" })));
  const m = db().inquiries.find((i) => i.id === "inq_cc_m");
  eq([r.err, r.path, m.caseId, m.status], [null, "/cases/inq_cc_a", "inq_cc_a", "in_progress"], "問い合わせは消さず (完了にせず) 案件の問い合わせにする");
  const ev = db().schedule.find((e) => e.id === "ev_cc_m");
  eq([ev.orderId, ev.quoteId, ev.inquiryId], ["o_cc_a", "q_cc_a", "inq_cc_m"], "予定は案件の受注・見積の予定にもする (問い合わせのつながりは残す)");
  ok(db().commLogs.some((c) => c.relatedType === "order" && c.relatedId === "o_cc_a" && c.subject.includes("INQ-CC-M")), "内容は案件のやりとりに残す");
  // 付け替え: ほかのお客様にすると案件から外す (一般社員は店長の承認になるため、管理者で。2026-11-28「■1」)
  r = await act(koshiStaff, () => IA.linkInquiryToCustomer("inq_cc_m", "cust_cc2", undefined, "inquiry"));
  ok(/店長へ申請/.test(r.msg ?? "") && db().inquiries.find((i) => i.id === "inq_cc_m").customerId !== "cust_cc2", `一般社員の付け替えは店長の承認の申請 (${r.msg ?? r.err})`);
  await store.mutate((x) => { x.approvals = x.approvals.filter((a) => !(a.type === "case_relink" && a.targetId === "inq_cc_m")); });
  r = await act(admin, () => IA.linkInquiryToCustomer("inq_cc_m", "cust_cc2", undefined, "inquiry"));
  const moved = db().inquiries.find((i) => i.id === "inq_cc_m");
  ok(!r.err && moved.customerId === "cust_cc2" && !moved.caseId && /案件 INQ-CC-A/.test(r.msg ?? ""), `ほかのお客様に付け替えると、前のお客様の案件から外す (${r.msg ?? r.err})`);
  ok(db().auditLogs.some((l) => l.entity === "inquiry" && l.entityId === "inq_cc_m" && (l.changes ?? []).some((c) => c.field === "caseId" && c.after === null)), "変更履歴に案件から外したことを残す");
  // 問い合わせから始まった案件にほかの記録があれば、別の案件には追加しない
  r = await act(koshiManager, () => IA.mergeInquiryIntoCase("inq_cc_a", form({ caseId: "o_cc_d" })));
  ok(r.err, "見積・受注のある問い合わせ (案件の最初の記録) は別の案件に追加しない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
