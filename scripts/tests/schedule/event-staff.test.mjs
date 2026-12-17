/**
 * お客様のご要望 2026-12-03 (予定表から担当者の変更・追加・削除。売上確定のあとの案件・ほかの店舗の案件でも) のテスト
 *   node scripts/tests/schedule/event-staff.test.mjs   (npm run test:schedule)
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)。地域・人の名前は架空のもの
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-event-staff-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "event-staff-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-event-staff",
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
const SA = await imp("lib/actions/schedule.ts");
const HE = await imp("lib/db/handover-events.ts");
const DS = await imp("lib/db/schedule.ts");
const P = await imp("lib/auth/permissions.ts");
const ret = "/schedule?view=week&_r=t1";
const admin = db().users.find((u) => u.active && u.role === "admin");
const order0 = db().orders.find((o) => ["confirmed", "scheduled"].includes(o.status) && o.quoteId && o.storeId !== "hq" && db().users.some((u) => u.active && u.role === "store_manager" && u.storeId === o.storeId));
const M = order0.storeId;
const staff = db().users.filter((u) => u.active && u.storeId === M && u.role === "store_staff");
const manager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === M);
const others = db().users.filter((u) => u.active && u.role === "store_staff" && u.storeId !== M && u.storeId !== "hq");
const otherManager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId !== M && u.storeId !== "hq");
ok(staff.length >= 1 && others.length >= 2 && manager && otherManager, "見本の社員がそろっている");
const a = staff[0];
const [b, c] = others;
const day = "2031-06-03";
const ev = (id) => db().schedule.find((e) => e.id === id);
const order = () => db().orders.find((o) => o.id === order0.id);
const save = (user, id, ids, extra = {}) => act(user, () => SA.updateEventAssignees(id, form({ returnTo: ret, back: `/schedule?view=week&qe=${id}`, assigneeIds: ids, ...extra })));
/** 担当者と更新の記録のほかの項目 */
const rest = (e) => JSON.stringify({ ...e, assigneeIds: 0, updatedAt: 0, updatedBy: 0 });

// 品目ごとの引取・納品の日程のある受注 (引取 1 件・納品 1 件)
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === order0.id);
  d.schedule = d.schedule.filter((e) => e.orderId !== o.id && e.quoteId !== o.quoteId);
  o.workerIds = [a.id];
  o.handovers = [{ id: "hv_staff1", item: "tatami_omote", label: "畳 表替え", pickupDate: day, deliveryDate: "2031-06-05" }];
  HE.syncHandoverEvents(d, o, admin.id);
});
const pick = db().schedule.find((e) => e.orderId === order0.id && e.kind === "pickup").id;
let deliv = db().schedule.find((e) => e.orderId === order0.id && e.kind === "delivery").id;
eq([ev(pick).assigneeIds, ev(deliv).assigneeIds], [[a.id], [a.id]], "はじめの担当は受注の担当");

/* ================================================================== */
section("進行中の受注の予定: 追加・入れ替え・削除");
let keep = rest(ev(deliv));
let r = await save(a, deliv, [a.id, b.id]);
eq([r.err, ev(deliv).assigneeIds], [null, [a.id, b.id]], `追加 (ほかの店舗の社員も。${r.msg ?? r.err})`);
r = await save(a, deliv, [c.id]);
eq([r.err, ev(deliv).assigneeIds], [null, [c.id]], "入れ替え");
r = await save(a, deliv, []);
eq([r.err, ev(deliv).assigneeIds], [null, []], "削除 (担当者なし)");
eq([rest(ev(deliv)) === keep, order().workerIds], [true, [a.id]], "予定のほかの項目と受注の担当は変わらない");
const log = db().auditLogs.filter((l) => l.entity === "schedule" && l.entityId === deliv).at(-1);
eq([log.userId, log.changes[0].field, log.changes[0].before, log.changes[0].after], [a.id, "assigneeIds", [c.id], []], "変更履歴に だれが・変更前・変更後");
r = await save(a, deliv, []);
ok(/変更はありません/.test(r.msg ?? ""), "同じ担当者の保存は変更なし");

section("外した担当者は、受注の日程を保存し直しても戻らない");
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === order0.id);
  o.handovers = o.handovers.map((h) => ({ ...h, pickupDate: "2031-06-04" }));
  HE.syncHandoverEvents(d, o, admin.id, { prevWorkers: [...o.workerIds] });
});
eq([ev(pick).date, ev(pick).assigneeIds, ev(deliv).assigneeIds], ["2031-06-04", [a.id], []], "引取の日を動かしても、納品は担当者なしのまま");
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === order0.id);
  const prevWorkers = [...o.workerIds];
  o.workerIds = [b.id];
  HE.syncHandoverEvents(d, o, admin.id, { prevWorkers });
});
eq([ev(pick).assigneeIds, ev(deliv).assigneeIds], [[b.id], [b.id]], "受注の担当を変えたときは、前の担当のまま・担当なしの予定が新しい担当になる (今までどおり)");
await save(a, deliv, [c.id]);
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === order0.id);
  const prevWorkers = [...o.workerIds];
  o.workerIds = [a.id];
  HE.syncHandoverEvents(d, o, admin.id, { prevWorkers });
});
eq([ev(pick).assigneeIds, ev(deliv).assigneeIds], [[a.id], [c.id]], "予定ごとに変えた担当は、受注の担当を変えても残る (今までどおり)");

/* ================================================================== */
section("ほかの店舗の案件の予定");
for (const [who, u] of [["ほかの店舗の一般社員", b], ["ほかの店舗の店長", otherManager]]) {
  ok(!P.canEditEvent(u, ev(pick)) && P.canEditEventStaff(u, ev(pick)), `${who}: 日時などは変えられないが、担当者は変えられる`);
  r = await save(u, pick, [a.id, c.id]);
  eq([r.err, ev(pick).assigneeIds], [null, [a.id, c.id]], `${who}が追加 (${r.msg ?? r.err})`);
  r = await save(u, pick, [a.id]);
  eq([r.err, ev(pick).assigneeIds], [null, [a.id]], `${who}が削除`);
}
r = await act(b, () => SA.quickUpdateScheduleEvent(pick, form({ returnTo: ret, date: "2031-06-10" })));
ok(/権限がありません/.test(r.err ?? "") && ev(pick).date === "2031-06-04", "ほかの店舗の一般社員は日時を変えられない (今までどおり)");
r = await act(b, () => SA.deleteScheduleEvent(pick, form({ returnTo: ret })));
ok(/権限がありません/.test(r.err ?? "") && ev(pick), "ほかの店舗の一般社員は削除できない (今までどおり)");

/* ================================================================== */
section("売上確定・請求・入金のあとの案件の予定 (だれでも・どの店舗でも)");
const ws = { survey: [a.id], pickup: [a.id], delivery: [a.id], install: [], confirmedAt: "2031-06-01T00:00:00.000Z", confirmedBy: a.id };
let dayNo = 10;
for (const status of ["completed", "invoiced", "paid"]) {
  await store.mutate((d) => {
    const o = d.orders.find((x) => x.id === order0.id);
    o.status = status;
    o.workStaff = { ...ws };
    d.schedule.find((e) => e.id === deliv).assigneeIds = [a.id];
  });
  const before = JSON.stringify(order());
  keep = rest(ev(deliv));
  const got = [];
  for (const u of [a, manager, admin, b]) {
    await save(u, deliv, [a.id]);
    got.push((await save(u, deliv, [a.id, c.id])).err, ev(deliv).assigneeIds.length);
    got.push((await save(u, deliv, [])).err, ev(deliv).assigneeIds.length);
  }
  eq(got, [null, 2, null, 0, null, 2, null, 0, null, 2, null, 0, null, 2, null, 0], `${status}: 一般社員・店長・管理者・ほかの店舗の社員が追加・削除できる`);
  eq([JSON.stringify(order()) === before, rest(ev(deliv)) === keep], [true, true], `${status}: 受注 (売上・作業の担当・状態) と予定のほかの項目は変わらない`);
  // 請求書の発行のあとも納品日は変えられる (お客様のご連絡 2026-12-17 夜「■4」: 前倒し・後ろ倒しとも・管理者に限らず全社員)。売上日は変わらない
  const salesBefore = order().salesDate;
  const day = `2031-06-${dayNo++}`;
  r = await act(a, () => SA.quickUpdateScheduleEvent(deliv, form({ returnTo: ret, date: day })));
  const moved = db().schedule.find((e) => e.orderId === order0.id && /handover:delivery/.test(e.sourceRef ?? ""));
  ok(!r.err && moved?.date === day && order().salesDate === salesBefore, `${status}: 一般社員も納品日を変えられる・売上日は変わらない (${r.msg ?? r.err})`);
  if (moved) deliv = moved.id;
}
ok(db().auditLogs.some((l) => l.entity === "schedule" && l.entityId === deliv && /売上確定のあと/.test(l.summary ?? "")), "変更履歴に売上確定のあとの変更と分かる");
const route = await imp("app/api/schedule/events/[id]/route.ts");
const quick = async (user, id) => {
  globalThis.__testUser = user;
  const res = await route.GET(new Request("http://test.local/x"), { params: Promise.resolve({ id }) });
  globalThis.__testUser = undefined;
  return res.json();
};
let d1 = await quick(a, deliv);
eq([d1.canEdit, d1.canEditStaff, d1.orderDone?.staffFixed, d1.orderDone?.staffHref, d1.remove?.canDelete ?? false], [true, true, true, `/orders/${order0.id}#work-staff`, false], "予定表の小さな画面: 日時・担当者を変えられる (削除はできない)・実績の直し方の案内");

section("以前の形 (品目ごとの日程のない受注) の施工の予定");
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === order0.id);
  d.schedule = d.schedule.filter((e) => e.orderId !== o.id);
  o.handovers = undefined;
  o.status = "scheduled";
  o.workStaff = undefined;
  o.workerIds = [a.id];
  o.scheduledStart = "2031-06-11";
  o.scheduledEnd = undefined;
  DS.syncOrderEvent(d, o, admin.id);
});
const inst = db().schedule.find((e) => e.orderId === order0.id && e.source === "order").id;
r = await save(a, inst, [a.id, b.id]);
eq([r.err, ev(inst).assigneeIds, order().workerIds], [null, [a.id, b.id], [a.id, b.id]], `進行中は受注の施工担当も合わせる (今までどおり。${r.msg ?? r.err})`);
await store.mutate((d) => {
  d.orders.find((x) => x.id === order0.id).status = "invoiced";
});
r = await save(b, inst, [c.id]);
eq([r.err, ev(inst).assigneeIds, order().workerIds], [null, [c.id], [a.id, b.id]], "終わった受注は予定の担当者だけ変わり、受注の記録は変わらない");
await store.mutate((d) => DS.syncOrderEvent(d, d.orders.find((x) => x.id === order0.id), admin.id));
eq(ev(inst).assigneeIds, [c.id], "受注の予定を作り直しても、直した担当者は残る");

/* ================================================================== */
section("重複の確認・人数・案件でない予定");
await store.mutate((d) => {
  const base = { source: "manual", createdBy: admin.id, createdAt: "2031-01-01T00:00:00.000Z", updatedAt: "2031-01-01T00:00:00.000Z", storeId: M };
  d.schedule.push(
    { ...base, id: "ev_s_busy", title: "会議の見本", kind: "meeting", date: "2031-07-01", startTime: "10:00", endTime: "12:00", assigneeIds: [a.id, b.id] },
    { ...base, id: "ev_s_case", title: "見本 花子 様 見積り", kind: "survey", date: "2031-07-01", startTime: "10:00", endTime: "11:00", assigneeIds: [a.id, c.id] },
    { ...base, id: "ev_s_leave", title: "休暇の見本", kind: "leave", date: "2031-07-02", assigneeIds: [a.id] },
    { ...base, id: "ev_s_all", title: "全社の見本", kind: "company", date: "2031-07-03", companyWide: true, assigneeIds: [] },
  );
});
r = await save(a, "ev_s_case", [a.id, c.id, b.id]);
ok(/重複しています/.test(r.err ?? "") && r.path === "/schedule" && ev("ev_s_case").assigneeIds.length === 2, "足す人の予定が重なるときは確認する");
r = await save(a, "ev_s_case", [a.id, c.id, b.id], { allowOverlap: "1" });
eq([r.err, ev("ev_s_case").assigneeIds.length], [null, 3], "「重複を承知で保存する」で保存");
r = await save(a, "ev_s_case", [a.id, b.id]);
eq([r.err, ev("ev_s_case").assigneeIds], [null, [a.id, b.id]], "外すだけなら、残る人の以前からの重複では止めない");
ok(P.canEditEventStaff(otherManager, ev("ev_s_case")), "種類が案件の予定は、案件にひも付いていなくても全社員");
for (const id of ["ev_s_busy", "ev_s_leave", "ev_s_all"]) {
  const x = JSON.stringify(ev(id).assigneeIds);
  r = await save(c.id === b.id ? a : others.find((u) => !ev(id).assigneeIds.includes(u.id)) ?? otherManager, id, [c.id], { allowOverlap: "1" });
  ok(/権限がありません/.test(r.err ?? "") && JSON.stringify(ev(id).assigneeIds) === x, `案件でない予定 (${ev(id).title}) は、ほかの店舗の一般社員は変えられない (今までどおり)`);
}
r = await save(a, "ev_s_case", db().users.filter((u) => u.active).slice(0, 9).map((u) => u.id), { allowOverlap: "1" });
ok(/8 名まで/.test(r.err ?? "") && ev("ev_s_case").assigneeIds.length === 2, "8 名まで");
await store.mutate((d) => {
  d.schedule.find((e) => e.id === "ev_s_case").assigneeIds = [a.id, "u_retired"];
});
r = await save(a, "ev_s_case", [a.id, "u_retired", c.id], { allowOverlap: "1" });
eq([r.err, ev("ev_s_case").assigneeIds], [null, [a.id, "u_retired", c.id]], "いまの担当者 (退職した社員) は、ほかの人の追加で外れない");
r = await save(a, "ev_s_case", [a.id, "u_unknown"], { allowOverlap: "1" });
eq(ev("ev_s_case").assigneeIds, [a.id], "いない社員は足せない");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
