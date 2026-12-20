/**
 * 整理整頓チェックシート (お客様のご要望 2026-12-17「■1」): 店舗ごとの項目・担当の保存 (Server Action の本物)
 *   node scripts/tests/posts-tidy/tidy-sheet.test.mjs   (npm run test:posts-tidy)
 * データはすべて架空 (一時フォルダーの JSON)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-tidy-sheet-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "tidy-sheet-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-tidy-sheet",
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
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else if (v !== undefined && v !== null) fd.set(k, String(v));
  }
  return fd;
};

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const A = await imp("lib/actions/tidy.ts");
const TS = await imp("lib/tidy-sheet.ts");
const admin = db().users.find((u) => u.active && u.role === "admin");
const koshiMgr = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const nishiMgr = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId !== "koshi" && u.storeId !== "hq");
const koshiStaff = db().users.filter((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
ok(admin && koshiMgr && nishiMgr && koshiStaff.length >= 1, "見本の社員がそろっている");

section("店舗ごとの項目・担当の保存 (画面の編集欄)");
const sheet = {
  items: [
    { label: "デスク", group: "定位置確認" },
    { label: "作業台A", group: "定位置確認", assigneeKey: "a1" },
    { label: "調整", group: "道具数確認", assigneeKey: "a2" },
    { label: "紙切り", group: "道具数確認", assigneeKey: "a3" },
    { label: "迷子", assigneeKey: "zz" },
  ],
  assignees: [
    { key: "a1", label: "担当A", userId: koshiStaff[0].id },
    { key: "a2", label: "担当B", userId: "u_unknown" },
    { key: "a3", label: "担当C" },
  ],
};
let r = await act(koshiStaff[0], () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: JSON.stringify(sheet) })));
ok(/変えられるのは/.test(r.err ?? ""), "店舗スタッフは項目を変えられない");
r = await act(nishiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: JSON.stringify(sheet) })));
ok(/変えられるのは/.test(r.err ?? ""), "ほかの店舗の店長は変えられない");
r = await act(koshiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: JSON.stringify(sheet) })));
ok(/保存しました/.test(r.msg ?? ""), `合志店の店長が保存 (${r.msg ?? r.err})`);
let saved = TS.tidySheetSettings(db()).byStore.koshi;
eq(saved.items.map((i) => i.label), ["デスク", "作業台A", "調整", "紙切り", "迷子"], "並べた順のまま保存");
eq(saved.items.find((i) => i.label === "迷子").assigneeKey, undefined, "ない担当に付いた項目は共通に戻す");
eq(saved.assignees.map((a) => [a.label, a.userId ?? null]), [["担当A", koshiStaff[0].id], ["担当B", null], ["担当C", null]], "3 名の担当 (いない社員は外す)");
ok(saved.updatedBy === koshiMgr.id && saved.updatedAt, "店舗ごとに最後に保存した人と日時");
ok(db().auditLogs.some((l) => l.entityId === "tidy_sheet" && l.changes?.some((c) => c.field === "tidySheet" && /作業台A \(担当A\)/.test(c.after))), "変更履歴に項目の前後");
eq(TS.tidyStoreSheet(db(), "nishi").items.length, TS.defaultTidySheet("nishi").items.length, "ほかの店舗は変わらない (社内資料の既定のまま)");

section("並べ替え・削除・担当の社員の差し替え (翌月以降も引き継ぐ)");
const next = { items: [saved.items[2], saved.items[0], saved.items[3]].map(({ key, ...i }) => i), assignees: saved.assignees.map((a) => (a.key === "a1" ? { ...a, userId: koshiStaff[1]?.id ?? admin.id } : a)) };
r = await act(admin, () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: JSON.stringify(next) })));
saved = TS.tidySheetSettings(db()).byStore.koshi;
eq(saved.items.map((i) => i.label), ["調整", "デスク", "紙切り"], "並べ替え・削除が反映");
eq(saved.assignees.find((a) => a.key === "a1").userId, koshiStaff[1]?.id ?? admin.id, "担当の社員を差し替え");
eq(TS.tidyStoreSheet(db(), "koshi").items.length, 3, "保存した内容を次の月も使う (月を持たない)");
r = await act(koshiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: JSON.stringify({ items: [], assignees: [] }) })));
ok(/1 つもありません/.test(r.err ?? "") && TS.tidyStoreSheet(db(), "koshi").items.length === 3, "項目を全部消して保存はできない (前の内容のまま)");
r = await act(koshiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", sheet: "{bad" })));
ok(/読めませんでした/.test(r.err ?? ""), "壊れた内容は断る");

section("文章でまとめて貼り付け");
r = await act(koshiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", text: "■定位置確認\nデスク\n担当: 担当A\nテーブル\n" })));
saved = TS.tidySheetSettings(db()).byStore.koshi;
eq(saved.items.map((i) => [i.label, i.assigneeKey ? "担当" : "共通"]), [["デスク", "共通"], ["テーブル", "担当"]], "貼り付けでも保存できる");
r = await act(koshiMgr, () => A.saveTidyStoreSheet(form({ storeId: "koshi", rotationFrom: "2026-11-30", text: "区画: 畳工場\n当番: 担当A, 担当B\n掃除セット\n■包丁\n包丁 @担当A\n包丁 @担当B\n区画: 事務所\n給湯室\n" })));
saved = TS.tidySheetSettings(db()).byStore.koshi;
eq([saved.areas?.map((a) => [a.name, a.rotation.length]), saved.rotationFrom], [[["畳工場", 2]], "2026-11-30"], `貼り付けで区画・当番・1 人目の週を保存 (${r.msg ?? r.err})`);
eq(saved.items.filter((i) => i.group === "包丁").length, 2, "持ち物の行は担当ごとに別々");
ok(db().auditLogs.some((l) => l.entityId === "tidy_sheet" && l.changes?.some((c) => /当番 畳工場: 担当A → 担当B/.test(c.after))), "変更履歴に当番の順番");

console.log(`\n${pass} 件成功 / ${fails.length} 件失敗`);
fs.rmSync(work, { recursive: true, force: true });
process.exit(fails.length ? 1 : 0);
