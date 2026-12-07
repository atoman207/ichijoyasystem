/**
 * お客様のご要望 2026-12-07 のテスト
 *   ■1 問い合わせの内容を直したら、チャット・依頼の画面の依頼の内容 (太字の件名と本文) もそろう (src/lib/inquiry-request-sync.ts)
 *   ■3 予定表の「来店」の種類 (constants の store_visit)
 *   ■5 問合せ登録で直したお名前・住所・電話番号などが顧客情報にも反映される (src/lib/reception-customer-sync.ts・actions/reception.ts)
 *   node scripts/tests/reception/sync-1207.test.mjs   (npm run test:reception)
 * データは一時フォルダーの JSON (サンプルデータ)。名前・住所・電話は架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-sync-1207-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, { DATA_BACKEND: "json", DATA_FILE_NAME: "sync-1207-test-db.json", FILE_STORAGE_DIR: path.join(work, "uploads"), DB_SNAPSHOT: "off", ICHIJOYA_DATA_DB: "off", ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"), CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"), CHAT_DB_PATH: path.join(work, "chat.sqlite"), PUSH_DB_PATH: path.join(work, "push.sqlite"), ROUTING_DB_PATH: path.join(work, "routing.sqlite"), SESSION_SECRET: "test-secret-for-sync-1207", TZ: "Asia/Tokyo" });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE|PUSH_VAPID)/.test(k)) delete process.env[k];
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
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else fd.set(k, String(v));
  }
  return fd;
};

const store = await imp("lib/db/store.ts");
const R = await imp("lib/reception.ts");
const RA = await imp("lib/actions/reception.ts");
const CC = await imp("lib/actions/case-content.ts");
const CA = await imp("lib/actions/customers.ts");
const SYNC = await imp("lib/inquiry-request-sync.ts");
const RCS = await imp("lib/reception-customer-sync.ts");
const C = await imp("lib/constants.ts");
const WS = await imp("lib/work-summary.ts");
await store.syncDb();
const db = () => store.getDb();
const nowIso = new Date().toISOString();
const koshi = db().stores.find((s) => s.id === "koshi");
const manager = db().users.find((u) => u.id === koshi.managerUserId && u.active);
const staff = db().users.find((u) => u.active && u.storeId === "koshi" && u.role === "store_staff" && u.id !== manager?.id);
ok(staff && manager, "サンプルデータ: 合志店の店長と社員がいる");
const newReception = async (user, text) => (await act(user, () => RA.createReception(form({ source: "text", text })))).path?.split("/").pop();

/* ================================================================== */
section("■5-1 新規顧客として登録したあとで、読み取り違いのお名前・住所・電話を直す → 顧客も直る");
let createdId = "";
let inqId = "";
{
  const wrong = { customerName: "架空 一部", kana: "カクウ イチブ", address: "テスト市東区ためし町1-2-3", phone: "090-0000-1111", summary: "畳 表替え6 日程打合せ", detail: "和室の畳を表替えしたい。午後なら在宅。" };
  const id = await newReception(staff, "架空 一部様 ためし町1-2-3 090-0000-1111 畳表替え6");
  ok(id, "受付を作る");
  let r = await act(staff, () => RA.registerReception(form({ id, quick: "new", ...wrong, confirmedUncertain: "on" })));
  createdId = db().documents.find((d) => d.id === id)?.extracted?._customerCreated ?? "";
  const c0 = db().customers.find((c) => c.id === createdId);
  ok(c0 && c0.name === "架空 一部", `読み取ったままの内容で新規顧客を登録 (${r.msg ?? r.err})`);
  // 確認の画面で直して「修正を保存」
  const fixed = { ...wrong, customerName: "架空 一郎", kana: "カクウ イチロウ", address: "テスト市東区ためし町1-2-8", phone: "090-0000-1112" };
  r = await act(staff, () => RA.registerReception(form({ id, intent: "save", ...fixed, confirmedUncertain: "on" })));
  const c1 = db().customers.find((c) => c.id === createdId);
  eq([c1.name, c1.kana, c1.address, c1.phone], [fixed.customerName, fixed.kana, fixed.address, fixed.phone], "修正を保存すると、この受付で登録した顧客も直した内容になる");
  ok(/顧客/.test(r.msg ?? ""), `結果の知らせに顧客も直したと出る (${r.msg})`);
  ok(db().auditLogs.some((a) => a.entity === "customer" && a.entityId === createdId && a.action === "update" && /直した内容/.test(a.summary)), "変更履歴に残る");

  // ほかの人が顧客の画面でフリガナを直したあと → 受付の画面の値で上書きしない
  await store.mutate((d) => {
    d.customers.find((c) => c.id === createdId).kana = "カクウ イチロウ (顧客の画面で直した)";
  });
  const fixed2 = { ...fixed, customerName: "架空 壱郎", kana: "カクウ イチロー" };
  r = await act(staff, () => RA.registerReception(form({ id, intent: "inquiry", caseId: "new", ...fixed2, media: "unknown", storeId: "koshi", storeAuto: "1", assignedUserId: manager.id, assigneePicked: "1", handoff: "on", handoffSent: "1", confirmedUncertain: "on" })));
  const c2 = db().customers.find((c) => c.id === createdId);
  inqId = db().inquiries.find((q) => q.customerId === createdId)?.id ?? "";
  ok(inqId, `問い合わせとして登録 (${r.msg ?? r.err})`);
  eq([c2.name, c2.kana], ["架空 壱郎", "カクウ イチロウ (顧客の画面で直した)"], "登録のときもそろえる。顧客の画面でほかの人が直した項目 (フリガナ) はそのまま");
}

/* ================================================================== */
section("■1 問い合わせの内容を直す → 依頼の件名 (チャットの太字) と本文もそろう");
{
  const inq = db().inquiries.find((q) => q.id === inqId);
  const t = db().threads.find((x) => x.relatedType === "inquiry" && x.relatedId === inqId && x.kind === "request");
  ok(t, "担当者への依頼 (業務依頼) ができている");
  ok(t && t.title.includes(inq.summary) && t.title.includes(inq.number), `件名に問い合わせの番号と要件 (${t?.title})`);
  const first = () => db().messages.filter((m) => m.threadId === t.id && !m.event).sort((a, b) => a.at.localeCompare(b.at))[0];
  ok(first()?.body.includes("和室の畳を表替えしたい"), "最初のメッセージに問い合わせの内容");
  const r = await act(staff, () => CC.saveInquiryContent(form({ id: inqId, summary: "襖 張替え4 日程打合せ", detail: "和室の襖を張り替えたい。午前なら在宅。", category: inq.category })));
  ok(!r.err, `問い合わせの内容を直す (${r.msg ?? r.err})`);
  const t2 = db().threads.find((x) => x.id === t.id);
  ok(t2.title.includes("襖 張替え4 日程打合せ") && !t2.title.includes("畳 表替え6"), `依頼の件名も新しい要件に (${t2.title})`);
  ok(t2.title.startsWith(t.title.split(inq.number)[0]), "件名の頭 (依頼の種類) はそのまま");
  ok(first().body.includes("和室の襖を張り替えたい。午前なら在宅。") && !first().body.includes("和室の畳を表替えしたい"), "最初のメッセージの内容も新しい内容に");
  ok(first().body.includes("対応したら「報告」"), "依頼した人が書いた文はそのまま");
  ok(/依頼/.test(r.msg ?? ""), `結果の知らせに依頼もそろえたと出る (${r.msg})`);
  ok(db().auditLogs.some((a) => a.entity === "thread" && a.entityId === t.id && a.changes?.some((c) => c.field === "title")), "依頼の変更も変更履歴に残る");

  // お客様のお名前を直す → 依頼の件名のお名前もそろう
  const before = db().threads.find((x) => x.id === t.id).title;
  const n = SYNC.syncedTitle({ title: before, purpose: t.purpose }, { number: inq.number, summary: "襖 張替え4 日程打合せ" }, "架空 太郎", { summary: "襖 張替え4 日程打合せ" });
  ok(n && n.includes("架空 太郎 様 襖 張替え4"), `お名前を直すと件名のお名前も (${n})`);
  // 依頼した人が自分で書いた件名 (要件が入っていない) は変えない
  eq(SYNC.syncedTitle({ title: `至急お願いします ${inq.number} 見てください`, purpose: undefined }, inq, "x", { summary: "まったく別の要件" }), undefined, "自分で書いた件名は変えない");
  eq(SYNC.syncedBody("本文だけ", { summary: "", detail: "ない文" }, { detail: "新しい" }), undefined, "内容の入っていない本文は変えない");
}

/* ================================================================== */
section("■5-2 紐付けた既存のお客様: 登録と違うお名前は、チェックした項目だけ顧客情報を直す");
{
  await store.mutate((d) => {
    d.customers.push({ id: "cust_s1207", code: "C-S1207", name: "見本 花子", kana: "ミホン ハナコ", type: "individual", phone: "096-200-0001", address: "テスト市北区みほん台5-6-7", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: nowIso, updatedAt: nowIso, storeId: "koshi" });
  });
  const c = db().customers.find((x) => x.id === "cust_s1207");
  eq(RCS.basicsDiffRows(c, { customerName: "見本", companyName: "", kana: "" }).length, 0, "メモが名字だけなら出さない (登録を短くしない)");
  const rows = RCS.basicsDiffRows(c, { customerName: "見本 華子", companyName: "", kana: "ミホン ハナコ" }, { customerName: "見本 花子", kana: "ミホン ハナコ" });
  eq(rows.map((x) => [x.field, x.registered, x.memo, x.corrected]), [["name", "見本 花子", "見本 華子", true]], "違うお名前だけを出す (AI の読み取りから直した項目はチェックを入れておく)");
  const id = await newReception(staff, "見本 華子様 096-200-0001 網戸2枚");
  await act(staff, () => RA.registerReception(form({ id, quick: "link:cust_s1207", customerName: "見本 華子", phone: "096-200-0001", summary: "網戸 2枚", confirmedUncertain: "on" })));
  // チェックなしで登録 → 顧客は変えない
  let r = await act(staff, () => RA.registerReception(form({ id, intent: "save", customerName: "見本 華子", phone: "096-200-0001", summary: "網戸 2枚", confirmedUncertain: "on" })));
  eq(db().customers.find((x) => x.id === "cust_s1207").name, "見本 花子", "チェックを入れなければ顧客のお名前は変えない (登録のほうが正しいこともある)");
  // チェックして「顧客情報を更新する」
  r = await act(staff, () => RA.registerReception(form({ id, quick: "basics", custSync: ["name"], customerName: "見本 華子", phone: "096-200-0001", summary: "網戸 2枚", confirmedUncertain: "on" })));
  eq(db().customers.find((x) => x.id === "cust_s1207").name, "見本 華子", `チェックした項目は顧客情報も直す (${r.msg ?? r.err})`);
  ok(db().auditLogs.some((a) => a.entity === "customer" && a.entityId === "cust_s1207" && a.changes?.some((x) => x.field === "name")), "顧客の変更として変更履歴に残る");
  // 顧客のお名前を直すと、そのお客様の依頼の件名のお名前もそろう (customers.ts の updateCustomer)
  ok(typeof CA.updateCustomer === "function", "顧客の変更の操作がある");
}

/* ================================================================== */
section("■3 予定表の「来店」");
{
  const k = C.SCHEDULE_KIND.store_visit;
  eq([k?.label, k?.short, k?.group], ["来店", "来店", "case"], "種類「来店」(案件の予定)");
  eq(WS.stripKindWords("見本 花子 来店", "store_visit"), "見本 花子", "件名の右の「来店」は仕事内容に出さない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
