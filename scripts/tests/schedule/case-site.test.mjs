/**
 * お客様のご要望 2026-11-28「■1〜■8」のテスト
 *   node scripts/tests/schedule/case-site.test.mjs   (npm run test:schedule)
 * ■1 案件の削除・付け替えの承認の決まり / ■2 予定の種類「発注」/ ■3 支払方法 (最大 3 つ・短い表示) / ■4 現場情報 (手書き見積書の備考欄以下) /
 * ■5 追加問い合わせ (種類・赤字の表示・日程の変更は出さない) / ■6 フリガナのカタカナ / ■7 受注の登録漏れ
 * データは一時フォルダーの JSON (サンプルデータ)。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-case-site-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "case-site-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-case-site",
  CRON_SECRET: "test-cron-case-site",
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
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const future = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const SI = await imp("lib/site-info.ts");
const KANA = await imp("lib/kana.ts");
const AK = await imp("lib/add-kind.ts");
const CA = await imp("lib/case-additions.ts");
const CP = await imp("lib/case-panel.ts");
const CD = await imp("lib/case-delete.ts");
const OCR = await imp("lib/ai/ocr.ts");
const C = await imp("lib/constants.ts");

section("■2 予定の種類「発注」");
eq([C.SCHEDULE_KIND.purchase?.label, C.SCHEDULE_KIND.purchase?.group], ["発注", "case"], "発注 (案件の予定)");

section("■6 フリガナはカタカナ");
eq(KANA.toKatakana("やまだ たろう"), "ヤマダ タロウ", "ひらがな → カタカナ");
eq(KANA.toKatakana("ﾔﾏﾀﾞ"), "ヤマダ", "半角カタカナ → 全角");
eq(KANA.toKatakana("山田タロウ"), "山田タロウ", "漢字・カタカナはそのまま");
ok(KANA.needsKatakana("いで えいじ") && !KANA.needsKatakana("イデ エイジ") && !KANA.needsKatakana(undefined), "直す必要があるか");
const ocr = OCR.normalizeExtracted("handwritten_quote", { furigana: "たなか いちろう", paymentMethods: ["現金", "カード", "商品券", "振込"], straw: "A" }, []);
eq([ocr.extracted.furigana, ocr.extracted.paymentMethods], ["タナカ イチロウ", ["現金", "カード", "商品券"]], "手書き見積書の読み取り: ふりがなはカタカナ・支払方法は 3 つまで");
eq(OCR.normalizeExtracted("handwritten_quote", { paymentMethod: "PayPay" }, []).extracted.paymentMethods, ["PayPay（電子決済）"], "以前の読み取り (支払い方法 1 つ) も読む");

section("■3 ■4 現場情報と支払方法");
const legacy = SI.toSiteInfo({ paymentMethod: "訪問集金", straw: "B", sizes: "江戸間", media: ["チラシ"], baggage: "タンス", fusumaPaper: "しずか166" });
eq([legacy.paymentMethods, legacy.doko], [["現金"], "ワラB"], "以前の登録: 訪問集金 → 現金・わら B → 畳床 ワラB");
eq(SI.paymentShort(["現金", "カード", "商品券"]), "現・カ・商", "予定表の短い表示");
eq(SI.paymentOption("プレミアム商品券"), "商品券", "書き方のゆれ");
const lines = SI.sitePanelLines({ ...legacy, oneOk: "NG", spareTatami: 2, floor: "戸建て 2F", equipment: ["脚立"], equipmentNote: "脚立 2", carryOut: "遠", rain: "NG", remarks: "駐車場なし", otherNotes: "犬がいます" });
const keys = lines.map((l) => l.key);
ok(!keys.includes("sizes") && !keys.includes("media") && !keys.includes("fusumaPaper"), "サイズ・媒体・襖紙は出さない");
eq(lines.find((l) => l.key === "equipment")?.value, "脚立・脚立 2", "道具は○と数");
ok(lines.find((l) => l.key === "oneOk")?.strong && lines.find((l) => l.key === "rain")?.strong, "1 人で作業 NG・雨天 NG は目立たせる");
eq(lines.find((l) => l.key === "carryOut")?.value, "遠い", "遠い・近い");
eq(SI.sitePanelLines({}).length, 0, "未記入は出さない");
eq(SI.mergeSiteInfo({ baggage: "ベッド" }, { baggage: "タンス", rain: "OK" })?.baggage, "ベッド", "受注 > 見積 > 問い合わせ の順");

section("■5 追加問い合わせの種類");
eq(AK.guessAddKind("襖を1枚キャンセルしたい"), "change", "一部キャンセル → 施工内容の変更");
eq(AK.guessAddKind("納品の時間を午後に変更してほしい"), "schedule", "時間の変更 → 日程の変更");
eq(AK.guessAddKind("別の日に隣の部屋の追加工事"), "extra", "別の日の追加工事");
eq(AK.guessAddKind("犬がいるのでチャイムを鳴らさないで"), "note", "連絡・注意事項");

// 架空のお客様と案件
const mkUser = (x, id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
await store.mutate((x) => {
  for (const u of x.users) if (u.storeId === S && u.role === "store_manager") u.active = false;
  mkUser(x, "u_cs_mgr", "store_manager");
  mkUser(x, "u_cs_staff", "store_staff");
  const cust = (id, name, extra = {}) => x.customers.push({ id, code: `C-7${id.slice(-4)}`, name, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町5", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now, ...extra });
  cust("c_cs_a", "架空 一郎");
  cust("c_cs_b", "架空 二郎");
  const inq = (id, extra = {}) => x.inquiries.push({ id, number: `INQ-CS-${id.slice(-2)}`, customerId: "c_cs_a", contactName: "架空", channel: "phone", storeId: S, category: "tatami", summary: "表替え", detail: "", status: "new", receivedAt: now, createdBy: "u_cs_staff", updatedAt: now, media: "flyer", ...extra });
  inq("inq_cs_01");
  inq("inq_cs_02", { caseId: "inq_cs_01", summary: "納品の時間を午後に", addKind: "schedule", receivedAt: future(1) + "T01:00:00.000Z" });
  inq("inq_cs_03", { caseId: "inq_cs_01", summary: "襖を1枚キャンセル", addKind: "change", receivedAt: future(1) + "T02:00:00.000Z" });
  inq("inq_cs_04", { caseId: "inq_cs_01", summary: "犬がいます", receivedAt: future(1) + "T03:00:00.000Z" });
  inq("inq_cs_10", { summary: "障子の張替え" });
  x.schedule.push({ id: "ev_cs_1", title: "架空 引取", kind: "pickup", date: future(3), storeId: S, assigneeIds: [], inquiryId: "inq_cs_01", customerId: "c_cs_a", source: "manual", createdBy: "u_cs_staff", createdAt: now, updatedAt: now });
  x.schedule.push({ id: "ev_cs_2", title: "架空 見積", kind: "survey", date: future(2), storeId: S, assigneeIds: [], inquiryId: "inq_cs_10", customerId: "c_cs_a", source: "manual", createdBy: "u_cs_staff", createdAt: now, updatedAt: now });
});
const u = (id) => db().users.find((x) => x.id === id);
const admin = db().users.find((x) => x.active && x.role === "admin");
const CS = await imp("lib/actions/cases.ts");
const IA = await imp("lib/actions/inquiries.ts");
const CQ = await imp("lib/actions/case-quick.ts");
const AA = await imp("lib/actions/approvals.ts");
const ev = (id) => db().schedule.find((e) => e.id === id);

section("■5 予定表の画面の追加問い合わせ");
{
  const adds = CA.caseAdditions(db(), "inq_cs_01");
  eq(adds.map((a) => a.id), ["inq_cs_04", "inq_cs_03"], "日程の変更は出さない・最初の問い合わせは出さない・新しい順");
  eq([adds[0].kind, adds[0].guessed, adds[1].kindLabel], ["note", true, "施工内容の追加・変更・一部キャンセル"], "種類 (選んでいなければ推定)");
  let r = await act(u("u_cs_staff"), () => IA.setInquiryAddKind("inq_cs_04", form({ addKind: "schedule", returnTo: "/schedule" })));
  ok(!r.err && db().inquiries.find((i) => i.id === "inq_cs_04").addKind === "schedule" && CA.caseAdditions(db(), "inq_cs_01").length === 1, `種類を「日程の変更」に直すと出さない (${r.msg ?? r.err})`);
}

section("■4 ■7 予定表の画面の現場情報と受注の状態");
{
  const p = CP.casePanel(db(), u("u_cs_staff"), ev("ev_cs_1"));
  ok(p && !p.order.ordered && /受注が登録されていません/.test(p.order.warn ?? ""), "引取の予定があるのに受注がない → 警告");
  eq([p.lines.length, p.recordId], [0, "inq_cs_01"], "見積の前の案件は問い合わせに保存する");
  const fd = form({ returnTo: "/schedule", si_baggage: "ベッド", si_paymentMethods: ["現金", "商品券"], si_doko: "建材A", si_rain: "NG" });
  const r = await act(u("u_cs_staff"), () => CS.saveCaseSiteInfo("inq_cs_01", fd));
  const si = db().inquiries.find((i) => i.id === "inq_cs_01").siteInfo;
  eq([r.err, si?.baggage, si?.paymentMethods, si?.doko, si?.rain], [null, "ベッド", ["現金", "商品券"], "建材A", "NG"], `現場情報を保存 (${r.msg ?? r.err})`);
  const ix = CP.scheduleCaseIndex(db());
  eq([ix(ev("ev_cs_1"))?.payments, ix(ev("ev_cs_1"))?.ordered], [["現金", "商品券"], false], "予定表のチップ: 支払方法と受注の有無");
  const un = CP.unorderedHandovers(db(), { from: today, to: future(60), storeId: S });
  ok(un.some((e) => e.id === "ev_cs_1") && !un.some((e) => e.id === "ev_cs_2"), "受注の登録漏れの一覧: 引取・納品だけ");
}

section("■1 案件の削除の決まり");
{
  const plan = CD.caseDeletePlan(db(), "inq_cs_10");
  eq([plan.inquiries.length, plan.quotes.length, plan.events, plan.blocker], [1, 0, 1, undefined], "問い合わせだけの案件");
  eq(CD.caseChangeRule(u("u_cs_staff"), S, false), { mode: "approval", role: "store_manager" }, "一般社員: 問い合わせだけ → 店長の承認");
  eq(CD.caseChangeRule(u("u_cs_mgr"), S, false), { mode: "direct" }, "店長: 問い合わせだけ → 承認なし");
  eq(CD.caseChangeRule(u("u_cs_mgr"), S, true), { mode: "approval", role: "admin" }, "店長: 見積・受注のある案件 → 管理者の承認");
  eq(CD.caseChangeRule(admin, S, true), { mode: "direct" }, "管理者は自分で");
  let r = await act(u("u_cs_staff"), () => CS.deleteCase("inq_cs_10", form({ reasonChoice: "誤って登録", returnTo: "/cases/inq_cs_10" })));
  const ap = db().approvals.find((a) => a.type === "case_delete" && a.targetId === "inq_cs_10" && a.status === "pending");
  ok(/店長へ申請/.test(r.msg ?? "") && ap?.requiredRole === "store_manager" && !db().inquiries.find((i) => i.id === "inq_cs_10").deleted, `一般社員は削除の申請 (${r.msg ?? r.err})`);
  r = await act(u("u_cs_mgr"), () => AA.decideApproval(ap.id, "approved", form({ returnTo: "/approvals" })));
  ok(!r.err && db().inquiries.find((i) => i.id === "inq_cs_10").deleted && !ev("ev_cs_2"), `店長の承認で削除 (予定も消える) (${r.err ?? ""})`);
}
{
  // 見積・受注のある案件
  await store.mutate((x) => {
    x.inquiries.push({ id: "inq_cs_20", number: "INQ-CS-20", customerId: "c_cs_a", contactName: "架空", channel: "phone", storeId: S, category: "tatami", summary: "新調", detail: "", status: "quoted", receivedAt: now, createdBy: "u_cs_staff", updatedAt: now, media: "flyer", quoteId: "q_cs_20" });
    x.quotes.push({ id: "q_cs_20", number: "Q-CS-20", version: 1, customerId: "c_cs_a", inquiryId: "inq_cs_20", storeId: S, title: "新調", category: "tatami", items: [{ id: "qi_cs", name: "畳新調", qty: 2, unit: "畳", unitPrice: 20000, amount: 40000 }], subtotal: 40000, discount: 0, tax: 3636, total: 40000, taxIncluded: true, status: "accepted", createdBy: "u_cs_staff", createdAt: now, updatedAt: now, orderId: "o_cs_20" });
    x.orders.push({ id: "o_cs_20", number: "O-CS-20", quoteId: "q_cs_20", customerId: "c_cs_a", storeId: S, title: "新調", category: "tatami", contractDate: today, total: 40000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: "u_cs_staff", createdAt: now, updatedAt: now });
    x.schedule.push({ id: "ev_cs_20", title: "架空 納品", kind: "delivery", date: future(5), storeId: S, assigneeIds: [], orderId: "o_cs_20", customerId: "c_cs_a", source: "manual", createdBy: "u_cs_staff", createdAt: now, updatedAt: now });
  });
  ok(CP.casePanel(db(), u("u_cs_staff"), ev("ev_cs_20")).order.ordered, "受注済み");
  let r = await act(u("u_cs_mgr"), () => CS.deleteCase("o_cs_20", form({ reasonChoice: "二重に登録", returnTo: "/cases/inq_cs_20" })));
  const ap = db().approvals.find((a) => a.type === "case_delete" && a.targetId === "inq_cs_20" && a.status === "pending");
  ok(/管理者へ申請/.test(r.msg ?? "") && ap?.requiredRole === "admin", `店長も見積・受注のある案件の削除は管理者の承認 (${r.msg ?? r.err})`);
  r = await act(u("u_cs_mgr"), () => AA.decideApproval(ap.id, "approved", form({ returnTo: "/approvals" })));
  ok(Boolean(r.err) && !db().orders.find((o) => o.id === "o_cs_20").deleted, `店長は管理者の承認の申請を承認できない (${r.err ?? r.msg})`);
  r = await act(admin, () => AA.decideApproval(ap.id, "approved", form({ returnTo: "/approvals" })));
  const o = db().orders.find((x) => x.id === "o_cs_20");
  eq([r.err, o.status, Boolean(o.deleted), Boolean(db().quotes.find((q) => q.id === "q_cs_20").deleted), Boolean(db().inquiries.find((i) => i.id === "inq_cs_20").deleted), Boolean(ev("ev_cs_20"))], [null, "cancelled", true, true, true, false], `管理者の承認で削除: 受注は取消・見積と問い合わせは削除済み・予定は消える (${r.err ?? ""})`);
  const map = (await imp("lib/case-group.ts")).buildCaseMap(db());
  ok(!map.members("inq_cs_20"), "削除した案件は案件の一覧に出ない");
  ok(db().orders.some((x) => x.id === "o_cs_20") && db().auditLogs.some((l) => l.entityId === "o_cs_20" && l.action === "delete"), "記録は残り、変更履歴に残る");
}

section("■1 お客様の付け替えの決まり");
{
  await store.mutate((x) => {
    x.inquiries.push({ id: "inq_cs_30", number: "INQ-CS-30", customerId: "c_cs_a", contactName: "架空", channel: "phone", storeId: S, category: "fusuma", summary: "襖", detail: "", status: "new", receivedAt: now, createdBy: "u_cs_staff", updatedAt: now, media: "flyer" });
  });
  let r = await act(u("u_cs_staff"), () => CQ.relinkCase("inq_cs_30", form({ customerId: "c_cs_b", returnTo: "/schedule" })));
  const ap = db().approvals.find((a) => a.type === "case_relink" && a.targetId === "inq_cs_30" && a.status === "pending");
  ok(/店長へ申請/.test(r.msg ?? "") && ap?.requiredRole === "store_manager" && db().inquiries.find((i) => i.id === "inq_cs_30").customerId === "c_cs_a", `一般社員: 問い合わせだけの案件の付け替えは店長の承認 (${r.msg ?? r.err})`);
  r = await act(u("u_cs_mgr"), () => AA.decideApproval(ap.id, "approved", form({ returnTo: "/approvals" })));
  eq([r.err, db().inquiries.find((i) => i.id === "inq_cs_30").customerId], [null, "c_cs_b"], `店長の承認で付け替え (${r.err ?? ""})`);
  r = await act(u("u_cs_mgr"), () => CQ.relinkCase("inq_cs_30", form({ customerId: "c_cs_a", returnTo: "/schedule" })));
  eq([r.err, db().inquiries.find((i) => i.id === "inq_cs_30").customerId], [null, "c_cs_a"], `店長: 問い合わせだけの案件は承認なしで付け替え (${r.msg ?? r.err})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
