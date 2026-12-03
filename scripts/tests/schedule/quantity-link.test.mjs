/**
 * お客様のご要望 2026-12-03「予定表の作業内容の数量が二倍・見積登録のときの予定の二重登録」のテスト
 * 1. 数量: 要件と内容・件名とメモに同じ数量を書いても足さない (見積書の「シ4」が予定表で「シ8」になっていた)。分けて納品した予定は、それぞれの枚数だけ
 * 2. 予定との対応 (src/lib/handover-match.ts): 同じ日の予定 (過ぎた日も) → 同じ日の訪問 → 違う日のこれからの予定は新しい日程に移す
 * 3. 受注登録 (convertQuoteToOrder): チェックなし (既定) = 登録済みの予定に紐付け / チェックあり = 同じ日程に追加 / 違う日程 = 新しい日程に反映
 * データは一時フォルダーの JSON (サンプルデータ)。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-quantity-link-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "quantity-link-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-quantity-link",
  CRON_SECRET: "test-cron-quantity-link",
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

const WS = await imp("lib/work-summary.ts");
const HO = await imp("lib/handover.ts");
const HM = await imp("lib/handover-match.ts");
const SW = await imp("lib/schedule-work.ts");
const SC = await imp("lib/schedule-capacity.ts");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const now = new Date().toISOString();
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const plus = (d, n) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const [y1, d1, d3, d5, d7, d9] = [-1, 1, 3, 5, 7, 9].map((n) => plus(today, n));
const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const text = (c) => WS.workText(c);

section("1. 文字からの数え方: 同じ数量を 2 か所に書いても足さない");
{
  const a = WS.countsFromText("障子4枚の張替え");
  const b = WS.countsFromText("障子 4枚、引取り希望");
  eq(text(WS.maxCounts(a, b)), "シ4", "要件と内容の両方に「障子4枚」→ シ4 (シ8 にならない)");
  eq(text(WS.maxCounts(WS.countsFromText("畳 表替え6"), WS.countsFromText("襖 張替3"))), "タ6 フ3", "片方だけに書いた品目はどちらも数える");
  eq(text(WS.maxCounts(WS.countsFromText("畳 表替え6・新調2"), WS.countsFromText("畳 8枚"))), "タ6 タ新2", "合計が同じなら新調の内訳を残す");
  eq(text(WS.countsFromText("障子大2枚・中2枚")), "シ4", "大きさごとの書き方は合計 (大2 + 中2)");
  eq(text(WS.countsFromText("障子8枚、大4枚、中4枚")), "シ8", "合計のあとの内訳は足さない");
  eq(SC.workOf({ title: "引き取り (畳 表替え 6畳・襖 7枚)", memo: "畳 表替え6 / 襖 張替7" }), { tatami: 6, fusuma: 7, shoji: 0, amido: 0 }, "1 日の作業量 (件名とメモ) も足さない・「6畳・襖 7枚」を畳 13 枚と読まない");
}

section("2. 「分けて納品」の行の名前");
{
  eq(HO.splitLabel("襖 6枚", 2), "襖 (2回目)", "足した行の名前は枚数を外す");
  eq(HO.splitLabel("襖 6枚 (2回目)", 3), "襖 (3回目)", "もう 1 回分けても元の名前から");
  eq(HO.splitLabelBase("2階の障子（2回目）"), { base: "2階の障子", nth: 2 }, "名前と何回目か");
}

section("3. 予定との対応 (どの予定に紐付けるか)");
{
  const row = (id, p, d, extra = {}) => ({ id, item: "shoji", label: "障子 4枚", pickupDate: p, deliveryDate: d, ...extra });
  const e = (id, kind, date, extra = {}) => ({ id, kind, date, linked: true, ...extra });
  const run = (rows, events, opts = {}) => {
    const groups = HO.handoverGroups(rows);
    return HM.matchHandoverEvents(groups, rows, events, { today, ...opts }).map((m, i) => `${groups[i].role}:${m ? `${m.eventId}:${m.how}${m.absorb ? `:${m.absorb}` : ""}` : "新規"}`);
  };
  eq(run([row("hv_row1", d1, d5)], [e("p", "pickup", d1), e("d", "delivery", d5)]), ["pickup:p:same", "delivery:d:same"], "同じ日の引き取り・納品に紐付ける");
  eq(run([row("hv_row1", y1, d5)], [e("p", "pickup", y1), e("d", "delivery", d5)]), ["pickup:p:same", "delivery:d:same"], "過ぎた日の引き取り (作業の翌日に受注を登録) も紐付ける");
  eq(run([row("hv_row1", d3, d7)], [e("p", "pickup", d1), e("d", "delivery", d5)]), ["pickup:p:move", "delivery:d:move"], "違う日なら、これからの予定を新しい日程に移す");
  eq(run([row("hv_row1", d3, undefined)], [e("p", "pickup", y1)]), ["pickup:新規"], "過ぎた日の予定は別の日に動かさない");
  eq(run([row("hv_row1", d1, undefined)], [e("v", "survey", d1)]), ["pickup:v:visit"], "同じ日の訪問は現見に");
  eq(run([row("hv_row1", d1, undefined)], [e("v", "survey", d1), e("p", "pickup", d1)]), ["pickup:p:same"], "同じ日に引き取りの予定があれば、訪問より引き取りに紐付ける");
  eq(run([row("hv_row1", d1, d5)], [e("v", "onsite_quote", d1), e("p", "pickup", d3)]), ["pickup:v:visit:p", "delivery:新規"], "訪問の日に引き取るなら、別の日に残る引き取りの予定はまとめる");
  eq(run([row("hv_row1", d1, d5)], [e("v", "onsite_quote", d1), e("p", "pickup", d3, { locked: true })]), ["pickup:v:visit", "delivery:新規"], "車両の予約などのつながる予定はまとめて消さない");
  eq(run([row("hv_row1", d1, d5)], [e("v", "onsite_quote", d5)]), ["pickup:新規", "delivery:v:visit"], "引き取りのあとの日の現見は、その日の納品の予定に");
  eq(run([row("hv_row1", d1, undefined)], [e("p", "pickup", d1, { linked: false })]), ["pickup:p:same"], "お客様だけの予定も同じ日なら紐付ける");
  eq(run([row("hv_row1", d3, undefined)], [e("p", "pickup", d1, { linked: false })]), ["pickup:新規"], "お客様だけの予定は、違う日には動かさない");
  eq(run([row("hv_row1", d1, undefined, { pickupStart: "13:00" }), row("hv_row2", d1, undefined, { pickupStart: "09:00" })], [e("am", "pickup", d1, { startTime: "09:00" }), e("pm", "pickup", d1, { slot: "pm" })]).sort(), ["pickup:am:same", "pickup:pm:same"], "同じ日に 2 件あれば時間の近い予定へ (1 件ずつ)");
  eq(run([row("hv_row1", d5, undefined)], [e("t", "pickup", d1, { items: ["tatami"] })]), ["pickup:新規"], "別の品目 (畳) だけが書いてある予定は、障子の日程に動かさない");
  eq(run([row("hv_row1", d5, undefined)], [e("t", "pickup", d3, { items: ["tatami"] }), e("s", "pickup", d1, { items: ["shoji"] })]), ["pickup:s:move"], "品目の合う予定を動かす (日付の近い順より先)");
  eq(run([row("hv_row1", d1, undefined)], [e("t", "pickup", d1, { items: ["tatami"] }), e("s", "pickup", d1, { items: ["shoji", "fusuma"] })]), ["pickup:s:same"], "同じ日に何件かあれば品目の合う予定に紐付ける");
  eq(run([row("hv_row1", d1, undefined)], [e("t", "pickup", d1, { items: ["tatami"] })]), ["pickup:t:same"], "同じ日に 1 件だけなら、書いてある品目が違っても紐付ける (二重にしない)");
  eq(run([row("hv_row1", d1, undefined)], [e("v", "onsite_quote", d1), e("t", "pickup", d3, { items: ["tatami"] })]), ["pickup:v:visit"], "別の品目の予定は訪問にまとめない");
  const ins = (id, p) => ({ id, item: "reform", label: "クロス", pickupDate: p });
  eq(run([ins("hv_row1", d5)], [e("i", "install", d3)]), ["install:i:move"], "施工は日程も予定も 1 つなら新しい日程に移す");
  eq(run([ins("hv_row1", d7)], [e("i1", "install", d3), e("i2", "install", d5)]), ["install:新規"], "施工の予定が何日かに分かれているときは動かさない");
  const rows = [row("hv_row1", d3, d7)];
  const out = HM.matchOutcomes(HO.handoverGroups(rows), rows, [e("p", "pickup", d1), e("d", "delivery", d7), e("v", "survey", y1)], { today });
  eq([out.events.map((x) => x.how), out.added.length], [["move", "same", "keep"], 0], "画面の案内: 移す・紐付ける・そのまま / 新しく載る予定なし");
  const add = HM.matchOutcomes(HO.handoverGroups(rows), rows, [e("p", "pickup", d1), e("d", "delivery", d7)], { today, addNew: true });
  eq([add.events.map((x) => x.how), add.added.map((g) => `${g.role}:${g.date}`)], [["keep", "keep"], [`pickup:${d3}`, `delivery:${d7}`]], "チェックあり: 登録済みの予定は残し、上の日程に追加する");
}

const shojiItem = (qty = 4) => ({ id: "qi", name: "障子張替え", spec: "エコノミー", qty, unit: "枚", unitPrice: 4000, amount: 4000 * qty });
await store.mutate((x) => {
  const mk = (id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
  mk("u_ql_mgr", "store_manager");
  mk("u_ql_staff", "store_staff");
  const cust = (id) => x.customers.push({ id, code: `C-6${id.slice(-4)}`, name: `架空 ${id}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町2", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  const inq = (id, cid, extra = {}) => x.inquiries.push({ id, number: `INQ-2026-${id.slice(-4)}`, customerId: cid, storeId: S, channel: "phone", category: "shoji", summary: "障子4枚の張替え", detail: "障子 4枚。引取り希望", status: "in_progress", receivedAt: now, createdBy: "u_ql_staff", createdAt: now, updatedAt: now, media: "repeat", ...extra });
  const quote = (id, cid, inqId, extra = {}) => x.quotes.push({ id, number: `Q-2026-${id.slice(-4)}`, version: 1, customerId: cid, inquiryId: inqId, storeId: S, title: `障子 ${id}`, category: "shoji", items: [shojiItem()], subtotal: 16000, discount: 0, tax: 0, total: 16000, taxIncluded: true, status: "approved", createdBy: "u_ql_staff", createdAt: now, updatedAt: now, ...extra });
  const ev = (id, kind, date, extra) => x.schedule.push({ id, title: `（テスト町）架空 ${id}`, kind, date, storeId: S, assigneeIds: ["u_ql_staff"], source: "manual", createdBy: "u_ql_staff", createdAt: now, updatedAt: now, ...extra });
  const set = (k, pick, deliv, evExtra = {}) => {
    cust(`c_ql_${k}`);
    inq(`inq_ql_${k}`, `c_ql_${k}`);
    quote(`q_ql_${k}`, `c_ql_${k}`, `inq_ql_${k}`);
    if (pick) ev(`ev_ql_${k}_p`, "pickup", pick, { inquiryId: `inq_ql_${k}`, customerId: `c_ql_${k}`, ...evExtra });
    if (deliv) ev(`ev_ql_${k}_d`, "delivery", deliv, { inquiryId: `inq_ql_${k}`, customerId: `c_ql_${k}`, ...evExtra });
  };
  set("none1", d1, d5, { startTime: "10:00", memo: "門の前に駐車" });
  set("tick1", d1, d5);
  set("othr1", d1, d5);
  set("otad1", d1, d5);
  set("past1", y1, d5, { title: "（テスト町）架空 障子 張替4", memo: "障子 張替4" });
  set("plan1");
  // 予定表 (スプレッドシート) から移行した問い合わせ: 内容に予定ごとの行が並ぶ
  cust("c_ql_imp01");
  inq("inq_ql_imp01", "c_ql_imp01", { source: "import", sourceRef: "sheet:case:x", summary: "障子 張替4", detail: "12/1 引き取り: 障子 張替4\n12/5 納品: 障子 張替4" });
  ev("ev_ql_imp01_p", "pickup", d1, { inquiryId: "inq_ql_imp01", customerId: "c_ql_imp01", source: "import", sourceRef: `sheet:${d1}|${S}|hagi|x` });
  // 見積が 2 件ある問い合わせ
  cust("c_ql_two01");
  inq("inq_ql_two01", "c_ql_two01");
  quote("q_ql_two01", "c_ql_two01", "inq_ql_two01", { items: [shojiItem(6)] });
  quote("q_ql_two02", "c_ql_two01", "inq_ql_two01", { items: [shojiItem(2)] });
  ev("ev_ql_two01_p", "pickup", d1, { inquiryId: "inq_ql_two01", customerId: "c_ql_two01" });
  // 見積の前の問い合わせ (要件と内容に同じ数量)
  cust("c_ql_inq01");
  inq("inq_ql_inq01", "c_ql_inq01");
  ev("ev_ql_inq01_p", "pickup", d1, { inquiryId: "inq_ql_inq01", customerId: "c_ql_inq01" });
  // 工程表から作った予定は受注の予定にしない
  cust("c_ql_kou01");
  inq("inq_ql_kou01", "c_ql_kou01");
  quote("q_ql_kou01", "c_ql_kou01", "inq_ql_kou01");
  ev("ev_ql_kou01_k", "reform", d1, { inquiryId: "inq_ql_kou01", customerId: "c_ql_kou01", sourceRef: "koutei:k1:t1:1" });
});
const u = (id) => db().users.find((x) => x.id === id);
const QA = await imp("lib/actions/quotes.ts");
const QP = await imp("lib/quote-order-plan.ts");
const HE = await imp("lib/db/handover-events.ts");
const planOf = (qid) => QP.quoteOrderPlan(db(), u("u_ql_mgr"), db().quotes.find((q) => q.id === qid));
const orderOf = (qid) => db().orders.find((o) => o.quoteId === qid);
const evs = (cid) => db().schedule.filter((e) => e.customerId === cid).sort((a, b) => a.date.localeCompare(b.date));
const workOfEv = (cid) => {
  const list = evs(cid);
  const w = SW.scheduleWork(db(), list);
  return list.map((e) => `${e.date}:${e.kind}:${text(w.get(e.id))}`);
};
const send = (rows) => JSON.stringify(rows.map((r) => ({ id: r.id, item: r.item, label: r.label, pickupDate: r.pickupDate, pickupStart: r.pickupStart, pickupSlot: r.pickupSlot, deliveryDate: r.deliveryDate, deliveryStart: r.deliveryStart, deliverySlot: r.deliverySlot })));
const convert = (qid, rows, existingEvents) => act(u("u_ql_mgr"), () => QA.convertQuoteToOrder(qid, form({ handovers: send(rows), ...(existingEvents ? { existingEvents } : {}) })));

section("4. 予定表の作業内容 (見積の前・見積のあと)");
{
  eq(workOfEv("c_ql_inq01"), [`${d1}:pickup:シ4`], "見積の前: 問い合わせの要件と内容の両方に障子 4枚 → シ4");
  eq(workOfEv("c_ql_imp01"), [`${d1}:pickup:シ4`], "予定表から移行した案件: 内容に予定ごとの行が並んでいても シ4");
  eq(workOfEv("c_ql_two01"), [`${d1}:pickup:シ4`], "見積が 2 件ある問い合わせは、どちらとも決めずに問い合わせの数量");
  eq(workOfEv("c_ql_past1").every((x) => x.endsWith(":シ4")), true, "件名とメモの両方に同じ数量 → シ4");
  await store.mutate((x) => {
    const q = x.quotes.find((i) => i.id === "q_ql_plan1");
    q.items = [shojiItem(5)];
    x.schedule.push({ id: "ev_ql_plan1_v", title: "見積", kind: "onsite_quote", date: d1, storeId: S, assigneeIds: [], source: "manual", inquiryId: "inq_ql_plan1", customerId: "c_ql_plan1", createdBy: "u_ql_staff", createdAt: now, updatedAt: now });
  });
  eq(workOfEv("c_ql_plan1"), [`${d1}:onsite_quote:シ5`], "見積を登録すると、問い合わせの文ではなく見積の明細の数量 (足さない)");
}

section("5. チェックなし (既定): 登録済みの予定に紐付け、予定も数量も増えない");
{
  const before = db().schedule.length;
  const p = planOf("q_ql_none1");
  eq([p.initial[0].pickupDate, p.initial[0].pickupStart, p.initial[0].deliveryDate], [d1, "10:00", d5], "日程の案 = 登録済みの引き取り・納品 (時間も)");
  const r = await convert("q_ql_none1", p.initial);
  eq(db().schedule.length, before, `予定は増えない ${r.err ?? ""}`);
  const o = orderOf("q_ql_none1");
  eq(evs("c_ql_none1").map((e) => [e.id, e.source, e.orderId === o.id, e.memo]), [["ev_ql_none1_p", "order", true, "門の前に駐車"], ["ev_ql_none1_d", "order", true, "門の前に駐車"]], "登録済みの 2 件が受注の予定になる (メモは残る)");
  eq(workOfEv("c_ql_none1"), [`${d1}:pickup:シ4`, `${d5}:delivery:シ4`], "作業内容は見積の枚数のまま シ4");
  ok(/登録済みの予定 \(.*\) に紐付けました \(新しい予定は足していません\)/.test(r.msg ?? ""), "紐付けたことを知らせる");
  ok(db().auditLogs.some((l) => l.entityId === "ev_ql_none1_p" && /紐付け/.test(l.summary)), "変更履歴に残す");
  // もう一度保存しても増えない
  await store.mutate((x) => HE.syncHandoverEvents(x, x.orders.find((i) => i.id === o.id), "u_ql_mgr"));
  eq(db().schedule.length, before, "受注の日程を保存し直しても増えない");
}

section("6. チェックあり: 同じ日程に追加の予定として登録する");
{
  const before = db().schedule.length;
  const p = planOf("q_ql_tick1");
  const r = await convert("q_ql_tick1", p.initial, "add");
  eq([db().schedule.length, evs("c_ql_tick1").map((e) => `${e.date}:${e.kind}:${e.source}`)], [before + 2, [`${d1}:pickup:manual`, `${d1}:pickup:order`, `${d5}:delivery:manual`, `${d5}:delivery:order`]], "登録済みの予定はそのまま・同じ日に 2 件追加");
  ok(/予定を追加しました/.test(r.msg ?? ""), "追加したことを知らせる");
}

section("7. 登録済みの予定と違う日程: 新しい日程に反映する");
{
  const before = db().schedule.length;
  const p = planOf("q_ql_othr1");
  const rows = p.initial.map((x) => ({ ...x, pickupDate: d3, deliveryDate: d9 }));
  const r = await convert("q_ql_othr1", rows);
  eq([db().schedule.length, evs("c_ql_othr1").map((e) => `${e.id}:${e.date}`)], [before, [`ev_ql_othr1_p:${d3}`, `ev_ql_othr1_d:${d9}`]], "チェックなし: 予定が新しい日程に移る (前の日には残らない)");
  eq(workOfEv("c_ql_othr1"), [`${d3}:pickup:シ4`, `${d9}:delivery:シ4`], "数量も二重にならない");
  ok((r.msg ?? "").includes(`${md(d1)} → ${md(d3)}`), "移したことを知らせる (前の日 → 新しい日)");
  ok(db().auditLogs.some((l) => l.entityId === "ev_ql_othr1_p" && l.changes?.some((c) => c.field === "date" && c.before === d1 && c.after === d3)), "変更履歴に前の日付と新しい日付");
  const before2 = db().schedule.length;
  const p2 = planOf("q_ql_otad1");
  await convert("q_ql_otad1", p2.initial.map((x) => ({ ...x, pickupDate: d3, deliveryDate: d9 })), "add");
  eq([db().schedule.length, evs("c_ql_otad1").map((e) => `${e.date}:${e.kind}`)], [before2 + 2, [`${d1}:pickup`, `${d3}:pickup`, `${d5}:delivery`, `${d9}:delivery`]], "チェックあり: 登録済みの予定は残し、新しい日程に追加する");
}

section("8. 作業の翌日に受注を登録する (過ぎた日の予定)");
{
  const before = db().schedule.length;
  const p = planOf("q_ql_past1");
  eq([p.initial[0].pickupDate, p.initial[0].deliveryDate], [y1, d5], "日程の案 = 済んだ引き取りの日・これからの納品の日");
  await convert("q_ql_past1", p.initial);
  eq([db().schedule.length, evs("c_ql_past1").map((e) => e.id)], [before, ["ev_ql_past1_p", "ev_ql_past1_d"]], "済んだ引き取りの予定にも紐付き、増えない");
}

section("9. 予定のない見積・工程表の予定");
{
  const before = db().schedule.length;
  await convert("q_ql_kou01", [{ id: "hv_row1", item: "shoji", label: "障子 4枚", pickupDate: d3, deliveryDate: d7 }]);
  eq(db().schedule.length, before + 2, "登録済みの予定がなければ、引き取り・納品を新しく載せる");
  eq(db().schedule.find((e) => e.id === "ev_ql_kou01_k")?.source, "manual", "工程表から作った予定には触れない");
  const b2 = db().schedule.length;
  await convert("q_ql_plan1", [{ id: "hv_row1", item: "shoji", label: "障子 5枚", pickupDate: d1, deliveryDate: d5 }]);
  eq([db().schedule.length, db().schedule.find((e) => e.id === "ev_ql_plan1_v")?.source], [b2 + 1, "order"], "同じ日の現見は受注の予定になり、納品だけが増える");
  eq(workOfEv("c_ql_plan1"), [`${d1}:onsite_quote:シ5`, `${d5}:delivery:シ5`], "作業内容は見積の枚数");
}

section("10. 分けて納品した予定は、それぞれの枚数だけ");
{
  const o = orderOf("q_ql_kou01");
  const save = (handovers) =>
    store.mutate((x) => {
      const i = x.orders.find((v) => v.id === o.id);
      i.handovers = handovers;
      HE.syncHandoverEvents(x, i, "u_ql_mgr");
    });
  const only = () => workOfEv("c_ql_kou01").filter((x) => !x.includes(":reform:"));
  await save([{ id: "hv_row1", item: "shoji", label: "障子 3枚", pickupDate: d3, deliveryDate: d7 }, { id: "hv_row2", item: "shoji", label: "障子 (2回目)", pickupDate: d3, deliveryDate: d9 }]);
  eq(only(), [`${d3}:pickup:シ4`, `${d7}:delivery:シ3`, `${d9}:delivery:シ1`], "1 回目 3 枚・2 回目は残りの 1 枚 (引き取りは 4 枚)");
  await save([{ id: "hv_row1", item: "shoji", label: "障子 4枚", pickupDate: d3, deliveryDate: d7 }, { id: "hv_row2", item: "shoji", label: "障子 4枚 (2回目)", pickupDate: d3, deliveryDate: d9 }]);
  eq(only().map((x) => x.split(":").at(-1)), ["シ4", "シ4", "シ"], "枚数を書き分けていない 2 回目は枚数なし (合計が シ8 にならない)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
