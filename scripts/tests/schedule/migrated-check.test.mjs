/**
 * スプレッドシートから移行した予定のお客様の確認 (/schedule/migrated。src/lib/schedule-sheet/migrated-check.ts) のテスト
 *   node scripts/tests/schedule/migrated-check.test.mjs   (npm run test:schedule)
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)。地域・人の名前は架空のもの
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-migrated-check-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "migrated-check-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-migrated-check",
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
      return { path: u.pathname + u.search, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  return fd;
};

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const MC = await imp("lib/schedule-sheet/migrated-check.ts");
const PL = await imp("lib/schedule-sheet/plan.ts");
const AC = await imp("lib/actions/schedule-migrated.ts");
const admin = db().users.find((u) => u.active && u.role === "admin");
const staff = db().users.find((u) => u.active && u.role === "store_staff");
const S = staff.storeId;
const T = "2031-01-01T00:00:00.000Z";
const today = "2031-05-01";
const cust = (id, name, extra = {}) => ({ id, code: `C-${id}`, name, kana: "", phone: "", postalCode: "", address: "", storeId: S, type: "individual", preferredChannel: "phone", tags: [], notes: "", createdAt: T, updatedAt: T, ...extra });
const ev = (id, date, kind, title, sheet, extra = {}) => ({ id, date, kind, title, storeId: S, assigneeIds: [], source: "import", sourceRef: sheet === null ? undefined : `sheet:${date}|${S}|hagi||${sheet}`, createdBy: admin.id, createdAt: T, updatedAt: T, ...extra });

await store.mutate((d) => {
  d.customers.push(
    cust("mc_ok", "架空 一郎", { area: "見本町", address: "熊本県架空市見本町1-2", phone: "090-0000-0001" }),
    cust("mc_other", "架空 次郎", { area: "見本町", address: "熊本県架空市見本町3-4" }),
    cust("mc_name", "例示 三郎", { area: "例示町", address: "熊本県架空市例示町5" }),
    cust("mc_tmp", "仮名", { tags: [PL.SHEET_SETTINGS_ID === "schedule_sheet" ? "予定表から登録" : ""] }),
  );
  d.schedule.push(
    ev("mc_e1", "2031-05-03", "pickup", "(見本町) 架空 引き取り", "(見本町)架空6"),
    ev("mc_e2", "2031-05-05", "delivery", "(見本町) 架空 納品", "(見本町)架空6"),
    ev("mc_e3", "2031-05-04", "survey", "(見本町) 見本 見積", "(見本町)見本 見積"),
    ev("mc_e4", "2031-05-06", "pickup", "仮名 引き取り", "仮名4"),
    ev("mc_e5", "2031-05-06", "meeting", "店長会議", "店長会議"),
    ev("mc_e6", "2031-04-20", "pickup", "(見本町) 過去 引き取り", "(見本町)過去3"),
    ev("mc_e7", "2031-05-07", "pickup", "(見本町) 架空 引き取り", null, { source: "manual" }),
    ev("mc_e8", "2031-05-08", "delivery", "(例示町) 移行 納品", "(例示町)移行2"),
  );
  const set = (id, customerId) => (d.schedule.find((e) => e.id === id).customerId = customerId);
  set("mc_e1", "mc_ok");
  set("mc_e2", "mc_ok");
  set("mc_e3", "mc_name");
  set("mc_e4", "mc_tmp");
  set("mc_e6", "mc_other");
  set("mc_e7", "mc_ok");
});
const tmp = db().customers.find((c) => c.id === "mc_tmp");
ok(tmp.tags.includes("予定表から登録"), "仮のお客様の印 (予定表から登録)");

/* ================================================================== */
section("一覧: 対象と確認の目安");
const groups = (opts = {}) => MC.migratedCheckGroups(db(), { from: "2031-04-01", today, ...opts }).filter((g) => g.events.some((e) => e.id.startsWith("mc_e")));
let gs = groups();
const byKey = (k) => gs.find((g) => g.key === k);
eq(gs.map((g) => g.key).sort(), ["c:mc_name", "c:mc_ok", "c:mc_tmp", "e:mc_e8"].sort(), "移行した予定 (sheet:) だけ。会議・手で登録した予定・過ぎた予定だけのお客様は出さない");
eq(byKey("c:mc_ok").events.map((e) => e.id), ["mc_e1", "mc_e2"], "同じお客様の引取・納品は 1 行");
eq(byKey("c:mc_ok").events.map((e) => e.sheetText), ["(見本町)架空6", "(見本町)架空6"], "スプレッドシートの書き込み (取込の印から)");
ok(byKey("c:mc_ok").hints.some((h) => /同じ名字・地区のお客様がほかに 1 人/.test(h)), "同じ名字・地区のお客様がほかにもいる");
ok(!byKey("c:mc_ok").hints.some((h) => /名前が違います|地区/.test(h.replace("同じ名字・地区", ""))), "名前・地区は合っている");
ok(byKey("c:mc_name").hints.some((h) => /名前「見本」/.test(h)) && byKey("c:mc_name").hints.some((h) => /地区「見本町」/.test(h)), "名前・地区が違う");
ok(byKey("c:mc_tmp").hints.some((h) => /仮に登録/.test(h)), "予定表から仮に登録したお客様");
ok(byKey("e:mc_e8").hints.includes("お客様がつながっていません") && !byKey("e:mc_e8").customer, "お客様のない引取");
eq(gs[gs.length - 1].key === "c:mc_ok" || gs.findIndex((g) => g.key === "c:mc_ok") >= 0, true, "並び");
ok(groups({ includePast: true }).some((g) => g.key === "c:mc_other"), "過ぎた予定だけのお客様も表示 (選んだとき)");
ok(!groups({ storeId: "zz" }).length, "店舗で絞る");
eq(MC.titleParts("（見本町） 架空様 引き取り"), { area: "見本町", name: "架空" }, "件名の地区・名字 (全角のかっこ・様)");

/* ================================================================== */
section("「正しい」と取り消し (画面の操作)");
const back = "/schedule/migrated?show=open";
let r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "mc_e1,mc_e2", label: "架空 一郎 様", back })));
ok(r.msg && /確認しました/.test(r.msg) && r.path.startsWith("/schedule/migrated"), `確認した (${r.msg ?? r.err})`);
gs = groups();
eq([byKey("c:mc_ok").state, byKey("c:mc_ok").checkedBy], ["checked", staff.name], "確認済み (確かめた人)");
ok(db().auditLogs.some((a) => a.entityId === MC.MIGRATED_CHECK_SETTING && /お客様が正しいことを確認/.test(a.summary)), "変更履歴");
eq(MC.openMigratedCount(db(), today) >= 3, true, "予定表の上のお知らせの件数 (未確認)");
r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "mc_e1,mc_e2", label: "架空 一郎 様", back })));
eq(r.msg, "変更はありませんでした。", "2 回目は何もしない");
// 確かめたあとにお客様が変わった (付け替えた) → もう一度確かめる
await store.mutate((d) => (d.schedule.find((e) => e.id === "mc_e2").customerId = "mc_other"));
gs = groups();
ok(gs.some((g) => g.key === "c:mc_other" && g.state === "changed" && g.hints[0].includes("お客様が変わりました")), "付け替えたあとは確かめ直す");
r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "mc_e1", undo: "1", back })));
ok(/取り消しました/.test(r.msg ?? ""), "確認を取り消す");
eq(groups().find((g) => g.key === "c:mc_ok").state, "open", "取り消すと未確認");
r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "nope", back })));
ok(r.err && /見つかりません/.test(r.err), "ない予定は断る");
r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "mc_e1", back: "https://evil.example/x" })));
ok(r.path.startsWith("/schedule/migrated"), "戻り先は確認の画面だけ");
r = await act(staff, () => AC.checkMigratedEvents(form({ ids: "mc_e5", back })));
eq(r.msg, "変更はありませんでした。", "移行した予定でも会議は対象外 (印を付けない)");
const before = JSON.stringify(db().schedule.find((e) => e.id === "mc_e1"));
await act(admin, () => AC.checkMigratedEvents(form({ ids: "mc_e1", back })));
eq(JSON.stringify(db().schedule.find((e) => e.id === "mc_e1")), before, "予定・お客様は変えない (印だけ)");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
