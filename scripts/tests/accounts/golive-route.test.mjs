/**
 * 本番の運用の開始のお知らせ (/api/cron/golive-notice・src/lib/golive-notice.ts) のテスト (サンプルデータの JSON のデータベース)
 *   node scripts/tests/accounts/golive-route.test.mjs   (npm run test:accounts)
 * - 鍵がなければ断る / dry=1 は宛先の数だけ / 送ると有効な社員全員にメンションした社内連絡 (システム) と変更履歴 / 2 回目は送らない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-golive-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "golive-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  CHAT_DB_PATH: path.join(work, "chat.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-golive",
  CRON_SECRET: "test-cron-golive",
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
const ok = (c, m) => (c ? (pass++, console.log("  ✓", m)) : (fails.push(m), console.log("  ✗", m)));

const store = await imp("lib/db/store.ts");
await store.syncDb();
const now = new Date().toISOString();
await store.mutate((x) => {
  for (const u of x.users) u.active = false;
  const mk = (id, role, extra = {}) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: x.stores[0].id, active: true, createdAt: now, updatedAt: now, ...extra });
  mk("u_gl_a", "admin");
  mk("u_gl_m", "store_manager");
  mk("u_gl_s", "store_staff");
  mk("u_gl_off", "store_staff", { active: false });
  mk("u_gl_pend", "store_staff", { active: false, signupStatus: "pending" });
});
const route = await imp("app/api/cron/golive-notice/route.ts");
const golive = await imp("lib/golive-notice.ts");
const call = async (qs = "", auth = "test-cron-golive") => {
  const r = await route.POST(new Request(`http://127.0.0.1:3000/api/cron/golive-notice${qs}`, { method: "POST", headers: auth ? { authorization: `Bearer ${auth}` } : {} }));
  return { status: r.status, body: await r.json() };
};

const r0 = await call("", "wrong");
ok(r0.status === 401, "鍵が違えば断る");
const r1 = await call("?dry=1");
ok(r1.status === 200 && r1.body.sent === false && r1.body.dry === true && r1.body.recipients === 3, `dry=1 は宛先の数だけ (${r1.body.recipients} 名)`);
ok(!store.getDb().threads.some((t) => t.id === golive.GOLIVE_NOTICE_ID), "dry=1 では社内連絡を作らない");
const r2 = await call();
ok(r2.status === 200 && r2.body.sent === true && r2.body.mentions === 3, "送ると有効な社員 3 名にメンション");
const t = store.getDb().threads.find((x) => x.id === golive.GOLIVE_NOTICE_ID);
const m = store.getDb().messages.find((x) => x.threadId === golive.GOLIVE_NOTICE_ID);
ok(t && t.createdBy === "system" && t.title === golive.GOLIVE_NOTICE_TITLE && t.kind === "notice", "システムからの社内連絡 (お知らせ)");
ok(m && m.mentions.sort().join() === "u_gl_a,u_gl_m,u_gl_s" && /パスワード/.test(m.body), "本文と宛先 (無効・承認待ちは除く)");
ok(store.getDb().auditLogs.some((l) => l.entityId === golive.GOLIVE_NOTICE_ID && l.action === "create"), "変更履歴に残す");
ok(Array.isArray(r2.body.deliveries), "通知の送信の結果を返す");
const r3 = await call();
ok(r3.status === 200 && r3.body.sent === false && r3.body.already === true, "2 回目は送らない");
ok(store.getDb().threads.filter((x) => x.id === golive.GOLIVE_NOTICE_ID).length === 1, "社内連絡は 1 件だけ");

// チャットの要対応に「業務システムからのお知らせ」として出る
const inbox = await imp("lib/chat/inbox.ts");
const staff = store.getDb().users.find((u) => u.id === "u_gl_s");
const st = inbox.chatState(store.getDb(), staff, { withLists: true });
const item = st.inbox.find((i) => i.href === `/messages/${golive.GOLIVE_NOTICE_ID}`);
ok(item && item.title.includes("業務システムからのお知らせ"), "チャットの要対応に「業務システムからのお知らせ (社内連絡)」");

fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
