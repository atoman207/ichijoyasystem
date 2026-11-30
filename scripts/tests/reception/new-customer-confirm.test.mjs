/**
 * 問合せ登録の「新規顧客として登録」と「別のお客様です」の確認のテスト (お客様のご連絡 2026-11-30「■1」:
 * 「上のお客様とは違うお客様」のチェックボックスが表示されず、エラーになって登録できない。同じメモを 2 人が撮影しても登録できなかった)
 *   node scripts/tests/reception/new-customer-confirm.test.mjs   (npm run test:reception)
 * 原因: サーバーは同じ町名のほかのお宅 (町名だけが同じ 3 軒) を「住所が一致」として確認を求めたが、画面はそれを候補に出さず
 * (町名だけの一致は住所の一致に数えない = お客様のご要望 2026-11-24)、チェックボックスも出なかった。そのあと 2 回押されて同じお客様が 2 件できた。
 * 1. 町名だけが同じお客様しかいないとき: 確認は要らない (src/lib/reception-dup.ts) → そのまま新規顧客として登録できる
 * 2. 続けて 2 回押しても、お客様は 1 件 (この受付で登録した顧客をそのまま使う)
 * 3. 画面の候補 (matchReception) に出ないが確認が要るお客様 (メールアドレスの一致): 画面にも同じ関数で出し、チェックすれば登録できる
 * 4. 番地まで同じ住所のお客様は今までどおり確認が要る
 * データは一時フォルダーの JSON (サンプルデータ)。名前・住所・電話は架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-new-customer-confirm-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "new-customer-confirm-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-new-customer-confirm",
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
const RD = await imp("lib/reception-dup.ts");
const RA = await imp("lib/actions/reception.ts");
await store.syncDb();
const db = () => store.getDb();
const nowIso = new Date().toISOString();
const koshi = db().stores.find((s) => s.id === "koshi");
const koshiManager = db().users.find((u) => u.id === koshi.managerUserId && u.active);
const staff = db().users.find((u) => u.active && u.storeId === "koshi" && u.role === "store_staff" && u.id !== koshiManager?.id);
ok(staff, "サンプルデータ: 合志店の社員がいる");

// 同じ町名 (みほん台) のほかのお宅 3 軒 (番地が違う・地区 = みほん台)
const base = { kana: "", type: "individual", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: nowIso, updatedAt: nowIso, storeId: "koshi", area: "みほん台" };
await store.mutate((d) => {
  d.customers.push({ ...base, id: "cust_nb1", code: "C-NB1", name: "近所 一子", phone: "096-100-0001", address: "熊本県テスト市東区みほん台1丁目2-23" });
  d.customers.push({ ...base, id: "cust_nb2", code: "C-NB2", name: "近所 二子", phone: "096-100-0002", address: "熊本県テスト市東区みほん台1丁目3-45 ハイツ203号" });
  d.customers.push({ ...base, id: "cust_nb3", code: "C-NB3", name: "近所 三子", phone: "096-100-0003", address: "熊本県テスト市東区みほん台3-4-9" });
  d.customers.push({ ...base, id: "cust_mail", code: "C-ML1", name: "別名 花子", phone: "096-100-0009", email: "kakuu@example.jp", address: "熊本県テスト市北区べつのまち5-6" });
});
const newReception = async (user, text) => (await act(user, () => RA.createReception(form({ source: "text", text })))).path?.split("/").pop();
const memo = { customerName: "カクウ イチロウ", kana: "カクウ イチロウ", address: "テスト市東区みほん台2-11-26", phone: "090-0000-8004", summary: "障子 大4枚 日程打合せ" };

/* ================================================================== */
section("1. 町名だけが同じお客様しかいない → 確認は要らず、そのまま登録できる");
{
  const f = R.normalizeReception(memo);
  const chk = RD.receptionNewCustomerChecks(db(), staff, f);
  eq([chk.matches.length, chk.sheet.length], [0, 0], "町名だけの一致 (同じ町のほかのお宅) は確認の候補にしない");
  const m = R.matchReception(db(), staff, f);
  ok(!m.customers.some((c) => c.level === "address"), "画面の候補にも「住所が一致」として出ない (画面とサーバーが同じ決まり)");
  const id = await newReception(staff, "カクウ イチロウ様 みほん台2-11-26 090-0000-8004 障子大4枚");
  ok(id, "受付を作る");
  const before = db().customers.length;
  const r = await act(staff, () => RA.registerReception(form({ id, quick: "new", ...memo, confirmedUncertain: "on" })));
  ok(!r.err && db().customers.length === before + 1, `チェックなしで新規顧客として登録できる (${r.msg ?? r.err})`);

  /* ================================================================== */
  section("2. 続けて 2 回押しても、お客様は 1 件");
  const r2 = await act(staff, () => RA.registerReception(form({ id, quick: "new", ...memo, confirmedUncertain: "on" })));
  ok(!r2.err && db().customers.length === before + 1 && /登録済み/.test(r2.msg ?? ""), `2 回目はこの受付で登録した顧客をそのまま使う (${r2.msg ?? r2.err})`);
  const doc = db().documents.find((d) => d.id === id);
  eq(R.receptionMetaOf(doc).customerId, doc.extracted._customerCreated, "受付のお客様 = 登録した顧客");
}

/* ================================================================== */
section("3. 画面の候補に出ないが確認が要るお客様 (メールアドレスの一致) → 画面にも出し、チェックすれば登録できる");
{
  const memo3 = { customerName: "別の 人", address: "テスト市南区みなみ1-1", phone: "090-0000-7777", email: "kakuu@example.jp", summary: "網戸 2枚" };
  const f = R.normalizeReception(memo3);
  const chk = RD.receptionNewCustomerChecks(db(), staff, f);
  ok(chk.matches.some((x) => x.id === "cust_mail"), "メールアドレスが一致するお客様は確認が要る");
  ok(!R.matchReception(db(), staff, f).customers.some((c) => c.customer.id === "cust_mail"), "上の ①〜③ の候補には出ない (画面は同じ関数の結果を「④ 確認が必要なお客様」として足し、チェックボックスを必ず出す)");
  const id = await newReception(staff, "別の人様 みなみ1-1 090-0000-7777 網戸2枚");
  const before = db().customers.length;
  let r = await act(staff, () => RA.registerReception(form({ id, quick: "new", ...memo3, confirmedUncertain: "on" })));
  ok(r.err?.includes("別のお客様です") && db().customers.length === before, `チェックなしでは登録しない (${r.err})`);
  r = await act(staff, () => RA.registerReception(form({ id, quick: "new", ...memo3, confirmDuplicate: "on", confirmedUncertain: "on" })));
  ok(!r.err && db().customers.length === before + 1, `「別のお客様です」にチェックすれば登録できる (${r.msg ?? r.err})`);
}

/* ================================================================== */
section("4. 番地まで同じ住所のお客様は今までどおり確認が要る");
{
  const f = R.normalizeReception({ customerName: "同番地 さん", address: "テスト市東区みほん台3-4-9", phone: "090-0000-6666", summary: "襖 1枚" });
  const chk = RD.receptionNewCustomerChecks(db(), staff, f);
  ok(chk.matches.some((x) => x.id === "cust_nb3"), "番地まで同じ住所は確認の候補 (同じお宅の別のご家族の可能性)");
  ok(R.matchReception(db(), staff, f).customers.some((c) => c.customer.id === "cust_nb3" && c.level === "address"), "画面の「① 住所が一致」にも出る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
