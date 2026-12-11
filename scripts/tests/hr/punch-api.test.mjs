/**
 * 店舗の打刻端末の読み込み・打刻・取消しの API (/api/punch) のテスト (お客様のご連絡 2026-12-11「■4」:
 * 夜のあいだ開いたままのタブレットが朝「通信できません」になった。新しい版を公開すると、開いたままの画面から Server Action が呼べなくなるため)
 *   node scripts/tests/hr/punch-api.test.mjs   (npm run test:hr)
 * - src/app/api/punch/route.ts: GET = 全社員の今日の出退勤 + 版 / POST = 打刻・取消し (x-punch の見出しがないと断る)
 * - 登録した端末の Cookie がなければ unregistered (社員の名前を返さない)
 * データは一時フォルダーの JSON (サンプルデータ)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-punch-api-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.mkdirSync(path.join(work, ".next"), { recursive: true });
fs.writeFileSync(path.join(work, ".next", "BUILD_ID"), "build-test-1\n");
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "punch-api-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-punch-api",
  CRON_SECRET: "test-cron-punch-api",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "next/headers": path.join(here, "stubs/next-headers.cjs"),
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
const section = (t) => console.log(`\n■ ${t}`);

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.filter((s) => s.kind === "store")[0].id;
const now = new Date().toISOString();
await store.mutate((x) => {
  const mk = (id, role, storeId) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId, active: true, createdAt: now, updatedAt: now });
  mk("u_pa_admin", "admin", "hq");
  mk("u_pa_staff", "store_staff", S);
});
const D = await imp("lib/hr/devices.ts");
const route = await imp("app/api/punch/route.ts");
const u = (id) => db().users.find((x) => x.id === id);

const get = async () => (await route.GET()).json();
const post = async (body, headers = { "x-punch": "1", "content-type": "application/json" }) => {
  const res = await route.POST(new Request("http://test.local/api/punch", { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
};

section("1. 登録していない端末");
{
  globalThis.__testCookies = new Map();
  const r = await get();
  ok(r.unregistered === true && !r.rows, "Cookie がなければ unregistered (社員の名前は返さない)");
  const p = await post({ op: "in", userId: "u_pa_staff" });
  ok(p.body.unregistered === true && !db().attendanceDays?.some?.((d) => d.userId === "u_pa_staff"), "登録していない端末からは打刻できない");
}

section("2. 登録した端末の読み込み (GET)");
const { token } = await store.mutate((x) => D.registerThisDevice(x, u("u_pa_admin"), { name: "事務所のタブレット", storeId: S }));
globalThis.__testCookies = new Map([[D.PUNCH_COOKIE, token]]);
{
  const r = await get();
  ok(r.ok && Array.isArray(r.rows) && r.rows.some((x) => x.userId === "u_pa_staff"), "全社員の今日の出退勤を返す");
  ok(r.build === "build-test-1", "動いているアプリの版 (.next/BUILD_ID) を返す (画面が古ければ読み込み直す)");
  const res = await route.GET();
  ok(res.headers.get("cache-control") === "no-store", "答えは保存させない (no-store)");
}

section("3. 打刻・取消し (POST)");
{
  const bad = await post({ op: "in", userId: "u_pa_staff" }, { "content-type": "application/json" });
  ok(bad.status === 400 && !bad.body.ok, "x-punch の見出しがない送信は断る (ほかのサイトから送らせない)");
  const r1 = await post({ op: "in", userId: "u_pa_staff" });
  ok(r1.body.ok && /出勤/.test(r1.body.message) && r1.body.rows.find((x) => x.userId === "u_pa_staff")?.clockIn, "出勤を打刻できる (一覧も新しくなる)");
  ok(r1.body.build === "build-test-1" && r1.cache === "no-store", "打刻の答えにも版");
  const r2 = await post({ op: "in", userId: "u_pa_staff" });
  ok(!r2.body.ok, "同じ日の 2 回目の出勤は断る (二重の打刻にしない)");
  const r3 = await post({ op: "undo", userId: "u_pa_staff", kind: "in" });
  ok(r3.body.ok && /取り消しました/.test(r3.body.message) && !r3.body.rows.find((x) => x.userId === "u_pa_staff")?.clockIn, "押し間違いを取り消せる");
  const r4 = await post({ op: "x", userId: "u_pa_staff" });
  ok(r4.status === 400 && !r4.body.ok, "出勤・退勤・取消し以外は断る");
  const r5 = await post({ op: "in", userId: "u_none" });
  ok(!r5.body.ok && /見つかりません/.test(r5.body.message), "いない社員は断る");
}

section("4. 端末の登録を外したら");
{
  const dev = D.activePunchDevices(db())[0];
  await store.mutate((x) => D.revokePunchDevice(x, u("u_pa_admin"), dev.id));
  const r = await get();
  ok(r.unregistered === true, "登録を外した端末は unregistered (画面が読み込み直して登録の欄になる)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
fs.rmSync(work, { recursive: true, force: true });
