/**
 * 共有の表のテストの準備 (一時フォルダーの JSON・外部への送信の設定は消す・架空の社員と店舗)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
export const root = path.resolve(here, "../../..");
export const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-shared-tables-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "shared-tables-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  SESSION_SECRET: "test-secret-for-shared-tables",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|WEB_PUSH|VAPID|PUSH_VAPID_PUBLIC|PUSH_VAPID_PRIVATE)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
export const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
export const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
const fails = [];
export const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log("  ✓", msg);
  } else {
    fails.push(msg);
    console.log("  ✗", msg);
  }
};
export const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
export const section = (t) => console.log(`\n■ ${t}`);
export const throwsLike = (fn, re, msg) => {
  try {
    fn();
    ok(false, `${msg} (断られなかった)`);
  } catch (e) {
    ok(re.test(String(e?.message ?? e)), re.test(String(e?.message ?? e)) ? msg : `${msg} (message: ${e?.message})`);
  }
};
export function finish() {
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`\n${pass} 件 OK${fails.length ? ` / ${fails.length} 件 NG` : ""}`);
  if (fails.length) {
    for (const f of fails) console.log("  ✗", f);
    process.exit(1);
  }
}

/** 架空の店舗・社員 (名前は役割の言葉だけ) */
export const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" },
];
export const users = [
  { id: "u_admin", name: "管理 太郎", storeId: "hq", role: "admin", active: true },
  { id: "u_hq", name: "本部 花子", storeId: "hq", role: "hq_staff", active: true },
  { id: "u_mgr_k", name: "合志 店長", storeId: "koshi", role: "store_manager", active: true },
  { id: "u_staff_k", name: "合志 職人", storeId: "koshi", role: "store_staff", active: true },
  { id: "u_staff_c", name: "中央 職人", storeId: "chuo", role: "store_staff", active: true },
  { id: "u_old", name: "退職 次郎", storeId: "koshi", role: "store_staff", active: false },
];
export const userOf = (id) => users.find((u) => u.id === id);
export const emptyDb = () => ({
  stores: structuredClone(stores),
  users: structuredClone(users),
  settings: [],
  customers: [{ id: "c_1", code: "C-0001", name: "架空 一郎", storeId: "koshi", type: "individual", createdAt: "2026-01-01T00:00:00.000Z" }],
  inquiries: [],
  quotes: [],
  orders: [],
  auditLogs: [],
  sharedTables: [],
  sharedRows: [],
});
