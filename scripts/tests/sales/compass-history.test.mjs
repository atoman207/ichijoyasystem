/**
 * 販売管理ソフト (コンパス) の最新のデータから、取引停止・案件ごとの媒体・CTI の着信履歴を移す (src/lib/compass-history.ts) のテスト
 * (お客様のご要望 2026-12-11「■17」)
 *   node scripts/tests/sales/compass-history.test.mjs   (npm run test:sales)
 * 1. 取引停止: 得意先コード → 今のお客様 (統合先・旧コード)・取引中のコードの混ざったお客様は決めない・理由は空のときだけ
 * 2. 案件ごとの媒体: 伝票 → 受注 (o_s<№>・経過メモ)・いちばん古い伝票の媒体・販促の分析の媒体 (orderMedia) に使う
 * 3. CTI の着信履歴: 得意先コード → なければ電話番号 (1 人のときだけ)・仕入先の着信は移さない・何度実行しても同じ
 * 4. 開発担当用の手直し (/api/cron/data-fix?task=compass-stops / slip-media / cti-history)
 * データは架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-compass-history-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "compass-history-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-compass-history",
  CRON_SECRET: "test-cron-secret",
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

const H = await imp("lib/compass-history.ts");
const MD = await imp("lib/media.ts");
const T = "2030-01-01T00:00:00.000Z";
const cust = (id, code, name, extra = {}) => ({ id, code, name, kana: "", phone: "", postalCode: "", address: "", storeId: "tamana", type: "individual", preferredChannel: "phone", tags: [], notes: "", createdAt: T, updatedAt: T, ...extra });
const slipNote = (no) => ({ id: `pn_s${no}_fp${no}`, at: T, userId: "u", kind: "complete", body: `販売管理ソフトの売上明細より取込 (伝票№${no})` });
const order = (id, customerId, slipNos = [], extra = {}) => ({ id, number: `O-${id}`, customerId, storeId: "tamana", title: "畳", category: "tatami", total: 11000, status: "paid", contractDate: "2030-08-10", salesDate: "2030-08-10", workerIds: [], progressNotes: slipNos.map(slipNote), createdBy: "u", createdAt: T, updatedAt: T, source: "import", ...extra });
const mergeLog = (from, to) => ({ id: `a_${from}`, at: T, userId: "u", action: "delete", entity: "customer", entityId: from, entityLabel: "", summary: "", changes: [{ field: "mergeInto", before: null, after: to }] });

/* ================================================================== */
section("1. 取引停止");
{
  const db = {
    customers: [cust("c_s10", "C-10", "架空 一郎"), cust("c_s20", "C-20", "見本 二郎", { tradeStopNote: "支払いの遅れ" }), cust("c_k", "C-30", "例示 三郎", { tags: ["旧コード:T-40"] }), cust("c_m", "C-50", "仮名 四郎"), cust("c_s70", "C-70", "既停 七郎", { tradeStopped: true, tradeStopNote: "店長の判断" })],
    auditLogs: [mergeLog("c_s50", "c_m"), mergeLog("c_s51", "c_m")],
  };
  const plan = H.planCompassStops(db, { stopped: ["10", "020", "40", "50", "70", "99"], active: ["51", "60"] });
  eq(plan.summary, { stopCodes: 6, set: 3, same: 1, mixed: 1, released: 0, unresolved: 1, confirmed: 0 }, "得意先コード → お客様 (c_s<コード>・旧コードのタグ・統合先)");
  eq(plan.rows.find((r) => r.status === "mixed")?.customerId, "c_m", "統合したお客様に取引中の得意先コードもあれば決めない");
  eq(plan.unresolved, ["99"], "お客様の見つからない得意先コード");
  const changed = H.applyCompassStops(db, plan, "2030-02-01T00:00:00.000Z");
  eq(changed.map((c) => c.id).sort(), ["c_k", "c_s10", "c_s20"], "取引停止にする");
  eq([db.customers[0].tradeStopNote, db.customers[1].tradeStopNote, db.customers[4].tradeStopNote], [H.COMPASS_STOP_NOTE, "支払いの遅れ", "店長の判断"], "理由は空のときだけ入れる (人が書いた理由は変えない)");
  ok(!db.customers.find((c) => c.id === "c_m").tradeStopped, "決めなかったお客様は変えない");
  eq(H.planCompassStops(db, { stopped: ["10", "020", "40"] }).summary.set, 0, "2 回目は何もしない");
  // 取込で取引停止にしたあと、人が外したお客様は、もう一度取り込んでも戻さない
  for (const c of changed) db.auditLogs.push({ id: `a_stop_${c.id}`, at: T, userId: "system", action: "update", entity: "customer", entityId: c.id, entityLabel: c.name, summary: `${H.COMPASS_STOP_AUDIT_PREFIX} 10 が取引停止)`, changes: [] });
  db.customers[0].tradeStopped = false;
  const again = H.planCompassStops(db, { stopped: ["10", "020", "40"] });
  eq([again.summary.set, again.summary.released, again.rows.find((r) => r.customerId === "c_s10")?.status], [0, 1, "released"], "人が外した取引停止は戻さない (released)");
  eq(H.applyCompassStops(db, again, "2030-03-01T00:00:00.000Z").length, 0, "書き込まない");
  ok(!db.customers[0].tradeStopped, "取引停止を外したまま");

  // 取引中のコードも混ざるお客様 (c_m = 50 停止 + 51 取引中) を、確認のうえ取引停止にする (どちらのコードを書いてもよい)
  for (const code of ["50", "051", "51"]) {
    const p = H.planCompassStops(db, { stopped: ["10", "020", "40", "50"], active: ["51", "60"], confirmed: [code, "99"] });
    const r = p.rows.find((x) => x.customerId === "c_m");
    eq([r?.status, r?.confirmed, p.summary.mixed, p.summary.confirmed], ["set", true, 0, 1], `確認したお客様は取引中のコードがあっても取引停止にする (${code})`);
  }
  const conf = H.planCompassStops(db, { stopped: ["10", "020", "40", "50"], active: ["51", "60"], confirmed: ["51"] });
  eq(conf.rows.find((r) => r.customerId === "c_s10")?.status, "released", "確認していないお客様の人が外した取引停止は戻さない");
  eq(H.applyCompassStops(db, conf, "2030-04-01T00:00:00.000Z").map((c) => c.id), ["c_m"], "確認したお客様だけを書く");
  eq([db.customers.find((c) => c.id === "c_m").tradeStopped, db.customers.find((c) => c.id === "c_m").tradeStopNote], [true, H.COMPASS_STOP_NOTE], "取引停止の理由");
  const conf2 = H.planCompassStops(db, { stopped: ["50"], active: ["51"], confirmed: ["51"] });
  eq([conf2.rows[0].status, conf2.summary.set], ["same", 0], "2 回目は登録済み (same)");
  eq(H.planCompassStops(db, { stopped: ["50"], active: ["51"] }).rows[0].status, "mixed", "確認の指定がなければ今までどおり決めない");
}

/* ================================================================== */
section("2. 案件ごとの媒体");
{
  const db = {
    orders: [order("o_s101", "c1", ["101"]), order("o_l", "c2", ["103", "102"]), order("o_e", "c3", ["104"]), order("o_n", "c4", [])],
  };
  const plan = H.planSlipMedia(db, { slips: [{ no: "101", date: "2030/8/1", media: "折込チラシ" }, { no: "102", date: "2030/7/1", media: "業者紹介" }, { no: "103", date: "2030/9/1", media: "リピーター" }, { no: "104", date: "2030/9/2", media: "" }, { no: "999", date: "2030/9/3", media: "DM" }] });
  eq(plan.changes.map((c) => [c.orderId, c.after]), [["o_s101", "折込チラシ"], ["o_l", "業者紹介"]], "受注の伝票 (o_s<№>・経過メモ) のうち、いちばん古い伝票の売上媒体名");
  eq([plan.summary.conflicts, plan.summary.noMedia, plan.notFound], [1, 1, ["999"]], "媒体の違う伝票・媒体の空の受注・受注のない伝票を数える");
  eq(H.applySlipMedia(db, plan), 2, "書き込む");
  eq(H.planSlipMedia(db, { slips: [{ no: "101", date: "2030/8/1", media: "折込チラシ" }] }).summary.change, 0, "2 回目は何もしない");
  // 販促の分析の媒体: 案件の媒体は顧客のタグより先
  const ix = MD.mediaIndex({ settings: [], quotes: [], orders: db.orders, surveys: [], customers: [cust("c1", "C-1", "架空", { tags: ["媒体:ホームページ"] }), cust("c2", "C-2", "見本")] });
  const m1 = MD.orderMedia(ix, db.orders[0], () => undefined);
  eq([m1.media, m1.source, m1.raw], ["flyer", "slip", "折込チラシ"], "案件の媒体 (販売管理ソフト) を顧客の媒体より先に使う");
  eq(MD.orderMedia(ix, db.orders[1], () => undefined).media, "business", "業者紹介 = 取引先");
  for (const [v, k] of [["５年DM", "dm"], ["10年DM", "dm"], ["Google", "web"], ["リビング", "paper"], ["タウンページ（電話帳）", "paper"], ["来店(工場）", "store"], ["イベント・催事", "event"], ["点検のみ", "dm"], ["LINE", "sns"]]) eq(MD.mapMediaText(MD.DEFAULT_MEDIA_RULES, v), k, `売上媒体名「${v}」の分類`);
  eq(MD.mapMediaText(MD.DEFAULT_MEDIA_RULES, "手直し"), null, "媒体でない値 (手直し) は未分類のまま");
  // 読み替えられない案件の媒体は未分類 (顧客の媒体・アンケートで埋めない)
  const unm = { ...order("o_u", "c1", []), slipMedia: "手直し" };
  const ix2 = MD.mediaIndex({ settings: [], quotes: [], orders: [unm], surveys: [{ id: "sv1", orderId: "o_u", media: "チラシ" }], customers: [cust("c1", "C-1", "架空", { tags: ["媒体:ホームページ"] })] });
  const mu = MD.orderMedia(ix2, unm, () => undefined);
  eq([mu.media, mu.source, mu.raw], [null, "none", "手直し"], "読み替えられない案件の媒体は未分類 (元の値を残す)");
  const inqU = MD.inquiryMedia({ ...ix2, quotes: new Map([["q_u", { id: "q_u", orderId: "o_u" }]]), orderOfQuote: () => unm }, { quoteId: "q_u", customerId: "c1", channel: "phone" });
  eq([inqU.media, inqU.raw], [null, "手直し"], "問い合わせの媒体も同じ (顧客の媒体で埋めない)");
  const inqR = MD.inquiryMedia({ ...ix2, quotes: new Map([["q_u", { id: "q_u", orderId: "o_u" }]]), orderOfQuote: () => unm }, { quoteId: "q_u", customerId: "c1", channel: "referral" });
  eq([inqR.media, inqR.source], ["referral", "channel"], "問い合わせの入口 (紹介) は使う");
  const noSlip = { ...order("o_v", "c1", []) };
  eq(MD.orderMedia(MD.mediaIndex({ settings: [], quotes: [], orders: [noSlip], surveys: [], customers: [cust("c1", "C-1", "架空", { tags: ["媒体:ホームページ"] })] }), noSlip, () => undefined).source, "customer", "案件の媒体がなければ今までどおり顧客の媒体");
  // 「同じ値」の行は「含む」の行より先 (保存した表で「紹介」の行が上にあっても「業者紹介」は取引先)
  eq(MD.mapMediaText([{ from: "紹介", match: "contains", media: "referral" }, { from: "業者紹介", match: "exact", media: "business" }], "業者紹介"), "business", "「同じ値」の行を先に見る");
  eq(MD.mapMediaText([{ from: "紹介", match: "contains", media: "referral" }, { from: "業者紹介", match: "exact", media: "business" }], "知人の紹介"), "referral", "「含む」は今までどおり");
  // 2026-12-11 より前に保存した対応表には、あとから既定に足した行 (販売管理ソフトの売上媒体名) を足して使う
  const old = MD.readMediaRules({ settings: [{ id: MD.MEDIA_MAPPING_ID, value: { rules: [{ from: "紹介", match: "contains", media: "referral" }, { from: "Google", match: "exact", media: "map" }] }, updatedBy: "u", updatedAt: "2026-12-05T00:00:00.000Z" }] });
  eq(MD.mapMediaText(old.rules, "業者紹介"), "business", "以前に保存した表にも「業者紹介」を足す");
  eq(MD.mapMediaText(old.rules, "Google"), "map", "保存した行 (同じ値) は変えない");
  eq(MD.mapMediaText(old.rules, "タウンページ"), "paper", "「タウンページ」も足す");
  const fresh = MD.readMediaRules({ settings: [{ id: MD.MEDIA_MAPPING_ID, value: { rules: [{ from: "紹介", match: "contains", media: "referral" }] }, updatedBy: "u", updatedAt: "2026-12-11T03:00:00.000Z" }] });
  eq(fresh.rules.length, 1, "あとで保存した表は保存したとおり (消した行を戻さない)");
  ok(MD.legacyMediaValues({ settings: [], quotes: [], orders: [unm], surveys: [], customers: [] }, MD.DEFAULT_MEDIA_RULES).some((x) => x.value === "手直し" && x.media === null), "読み替えられない値は対応表の画面の「読み替えられない値」に出る");
  ok(MD.legacyMediaValues({ settings: [], quotes: [], orders: db.orders, surveys: [], customers: [] }, MD.DEFAULT_MEDIA_RULES).some((x) => x.where === "販売管理ソフトの案件の媒体" && x.value === "折込チラシ"), "対応表の画面の「過去の値」に出す");
}

/* ================================================================== */
section("3. CTI の着信履歴");
{
  const db = {
    customers: [cust("c_s10", "C-10", "架空 一郎", { storeId: "koshi" }), cust("c_p", "C-20", "見本 二郎", { phone: "090-1111-2222" }), cust("c_x", "C-30", "同番 三郎", { phone: "096-000-0000" }), cust("c_y", "C-31", "同番 四郎", { phone: "096-000-0000" })],
    auditLogs: [],
    commLogs: [],
    users: [{ id: "u_1", name: "架空 太郎" }],
  };
  const rows = [
    { no: "1", at: "2026/01/02 11:39:00", phone: "09012345678", code: "10", memo: "ＣＯＭＰＡＳＳが起動していない時の着信です。", receiver: "", staff: "" },
    { no: "2", at: "2026/01/03 09:05:00", phone: "09012345678", code: "10", memo: "表替えの日程の確認\t10\t架空 一郎\t\t", comment: "折り返し済み", receiver: "架空 太郎", staff: "架空 太郎" },
    { no: "3", at: "2026/01/04 10:00:00", phone: "090-1111-2222", code: "", memo: "見積の依頼" },
    { no: "4", at: "2026/01/05 10:00:00", phone: "0960000000", code: "", memo: "同じ番号が 2 人" },
    { no: "5", at: "2026/01/06 10:00:00", phone: "0965000000", code: "", supplierCode: "301", memo: "仕入先" },
    { no: "6", at: "日時なし", phone: "09012345678", code: "10" },
    { no: "2", at: "2026/01/03 09:05:00", phone: "09012345678", code: "10" },
  ];
  const plan = H.planCtiHistory(db, rows);
  eq(plan.logs.map((l) => [l.id, l.customerId]), [["cl_cti1", "c_s10"], ["cl_cti2", "c_s10"], ["cl_cti3", "c_p"]], "得意先コード → なければ電話番号 (1 人に決まるときだけ)");
  eq(plan.skipped, { supplier: 1, no_customer: 1, exists: 0, bad_date: 1, duplicate: 1 }, "仕入先の着信・お客様の決まらない着信・日時の読めない行は移さない");
  const l1 = plan.logs[0];
  const l2 = plan.logs[1];
  eq([l1.channel, l1.direction, l1.at, l1.storeId, l1.userId], ["phone", "inbound", "2026-01-02T02:39:00.000Z", "koshi", "system"], "電話の受信・日本時間の着信時刻・お客様の店舗");
  ok(l1.body.startsWith("メモなし") && l2.body.startsWith("表替えの日程の確認\n折り返し済み") && /受付: 架空 太郎/.test(l2.body) && !/担当:/.test(l2.body) && l2.userId === "u_1", "メモ (決まった文・後ろの得意先の欄を除く)・受付者は社員に当てる");
  ok(/電話番号でお客様に紐付け/.test(plan.logs[2].body), "電話番号で紐付けた着信はそう書く");
  db.commLogs.push(...plan.logs);
  eq(H.planCtiHistory(db, rows).summary.add, 0, "2 回目は何もしない");
}

/* ================================================================== */
section("4. 開発担当用の手直し (/api/cron/data-fix)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  await store.mutate((d) => {
    d.customers.push(cust("c_s10", "C-10", "架空 一郎"));
    d.orders.push(order("o_s101", "c_s10", ["101"]));
  });
  const call = (task, qs, b) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=${task}${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-secret", "content-type": "application/json" }, body: JSON.stringify(b) }));
  let r = await (await call("compass-stops", "", { stopped: ["10"] })).json();
  ok(r.ok && !r.applied && r.summary.set === 1 && !store.getDb().customers.find((c) => c.id === "c_s10").tradeStopped, "取引停止: 確認だけでは書かない");
  r = await (await call("compass-stops", "&apply=1", { stopped: ["10"] })).json();
  ok(r.applied && r.written === 1 && store.getDb().customers.find((c) => c.id === "c_s10").tradeStopped && store.getDb().auditLogs.some((a) => a.entity === "customer" && a.entityId === "c_s10" && /取引停止/.test(a.summary)), "取引停止: 書き込みと変更履歴");
  await store.mutate((d) => {
    d.customers.find((c) => c.id === "c_s10").tradeStopped = false; // 人が取引停止を外した
  });
  r = await (await call("compass-stops", "&apply=1", { stopped: ["10"] })).json();
  ok(!r.applied && r.summary.released === 1 && !store.getDb().customers.find((c) => c.id === "c_s10").tradeStopped, "取引停止: 人が外したお客様は、もう一度実行しても戻さない");
  const csv = await call("compass-stops", "&csv=1", { stopped: ["10", "77"] });
  ok(/text\/csv/.test(csv.headers.get("content-type")) && /お客様が見つからない/.test(await csv.text()), "取引停止: 一覧 (CSV)");
  r = await (await call("slip-media", "&apply=1", { slips: [{ no: "101", date: "2030/8/1", media: "折込チラシ" }] })).json();
  ok(r.applied && store.getDb().orders.find((o) => o.id === "o_s101").slipMedia === "折込チラシ", "案件の媒体: 書き込み");
  r = await (await call("cti-history", "&apply=1", { rows: [{ no: "9", at: "2026/02/01 10:00:00", phone: "09012345678", code: "10", memo: "日程" }] })).json();
  ok(r.applied && store.getDb().commLogs.some((l) => l.id === "cl_cti9" && l.customerId === "c_s10"), "着信履歴: 書き込み");
  r = await (await call("cti-history", "&apply=1", { rows: [{ no: "9", at: "2026/02/01 10:00:00", phone: "09012345678", code: "10", memo: "日程" }] })).json();
  ok(!r.applied && store.getDb().commLogs.filter((l) => l.id === "cl_cti9").length === 1, "着信履歴: 2 回目は何もしない");
  eq((await call("cti-history", "", { rows: Array.from({ length: 6001 }, (_, i) => ({ no: String(i), at: "2026/02/01 10:00:00" })) })).status, 400, "着信履歴: 1 回 6,000 行まで");
  eq((await call("slip-media", "", { slips: "x" })).status, 400, "読めない本文は断る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
