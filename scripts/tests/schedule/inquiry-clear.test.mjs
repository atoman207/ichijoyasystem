/**
 * お客様のご要望 2026-12-02 夜「■1 日程未定案件の区別」「■2 TEL待ち一覧の自動消込」「■3 問い合わせの未対応案件の自動消込」「■4 問い合わせのみ」のテスト
 *   node scripts/tests/schedule/inquiry-clear.test.mjs   (npm run test:schedule)
 * 1. 受注の日程未定 (引取・納品・施工。src/lib/order-dates.ts) と、受注前の日程未定 (src/lib/inquiry-flow.ts の UNDATED_STATES) を分けて数える
 * 2. 未対応の自動の消し込み (src/lib/inquiry-progress.ts): 同じ案件・同じお客様の見積・受注・施工完了。法人は現場が同じときだけ・90 日・別のご依頼として対応を続ければ戻る
 * 3. 案件の決め方が src/lib/case-group.ts と同じ
 * 4. TEL待ち一覧の自動の消し込み (src/lib/tel-wait.ts): 受注済みで日程確定・施工完了。日程未定の受注では外さない
 * 5. 問い合わせのみ (登録のとき・問い合わせの画面・対応を再開。src/lib/actions/inquiries.ts)
 * 6. ヘッダーの未対応の件数・ホームの件数・案件の一覧 (進行中 / 過去)
 * AI・外部への送信は使わない。データは一時フォルダーの JSON (サンプルデータ)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-inquiry-clear-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "inquiry-clear-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-inquiry-clear",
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
    const value = await fn();
    return { msg: null, err: null, value };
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
const jst = (s) => new Date(`${s}+09:00`);

const F = await imp("lib/inquiry-flow.ts");
const P = await imp("lib/inquiry-progress.ts");
const OD = await imp("lib/order-dates.ts");
const G = await imp("lib/case-group.ts");
const T = await imp("lib/tel-wait.ts");
const CS = await imp("lib/case-status.ts");

/* ---------------- 作り物の記録 ---------------- */
const now = jst("2026-12-02T10:00:00");
const today = "2026-12-02";
const at = (day, hm = "10:00") => jst(`2026-${day}T${hm}:00`).toISOString();
const inq = (id, o = {}) => ({ id, number: `INQ-${id}`, customerId: "c1", contactName: "架空 一郎", channel: "phone", storeId: "koshi", category: "tatami", summary: `問い合わせ ${id}`, detail: "", status: "new", receivedAt: at("11-20"), createdBy: "u1", updatedAt: at("11-20"), ...o });
const quote = (id, o = {}) => ({ id, number: `Q-${id}`, version: 1, customerId: "c1", storeId: "koshi", title: `見積 ${id}`, category: "tatami", items: [], subtotal: 10000, discount: 0, tax: 1000, total: 11000, status: "sent", validUntil: "2027-01-31", createdBy: "u2", source: "ocr", createdAt: at("11-22"), updatedAt: at("11-22"), issuedAt: "2026-11-22", handedOver: true, ...o });
const order = (id, o = {}) => ({ id, number: `O-${id}`, customerId: "c1", storeId: "koshi", title: `受注 ${id}`, category: "tatami", contractDate: "2026-11-23", total: 11000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: "u2", createdAt: at("11-23"), updatedAt: at("11-23"), scheduledStart: "2026-12-10", ...o });
const req = (id, inquiryId, o = {}) => ({ id, title: "依頼", kind: "request", createdBy: "u1", participants: [], relatedType: "inquiry", relatedId: inquiryId, status: "open", createdAt: at("11-20", "10:05"), updatedAt: at("11-20", "10:05"), assigneeIds: ["u2"], taskStatus: "requested", purpose: "schedule", storeId: "koshi", ...o });
const ev = (id, inquiryId, o = {}) => ({ id, title: "見積", kind: "survey", date: "2026-11-21", storeId: "koshi", assigneeIds: ["u2"], inquiryId, createdAt: at("11-20", "10:10"), ...o });
const mk = (o = {}) => ({
  inquiries: [],
  quotes: [],
  orders: [],
  threads: [],
  schedule: [],
  commLogs: [],
  invoices: [],
  payments: [],
  users: [
    { id: "u1", name: "事務 一郎", active: true, storeId: "hq", role: "hq_staff" },
    { id: "u2", name: "合志 太郎", active: true, storeId: "koshi", role: "store_manager" },
  ],
  stores: [{ id: "koshi", name: "合志店", managerUserId: "u2" }],
  customers: [
    { id: "c1", code: "C-1", name: "架空 一郎", kana: "", phone: "", address: "熊本県合志市テスト町1-2", storeId: "koshi", type: "individual", tags: [] },
    { id: "c2", code: "C-2", name: "架空建設", kana: "", phone: "", address: "熊本県熊本市テスト町9", storeId: "koshi", type: "corporate", tags: [] },
  ],
  ...o,
});
const flowOf = (db, id) => F.inquiryFlow(db.inquiries.find((i) => i.id === id), F.flowIndex(db), now);

/* ================================================================== */
section("1. 日程未定の区別 (受注済み = 受注一覧 / 受注前 = 問い合わせ一覧)");
{
  const row = (item, o = {}) => ({ id: `hv_${item}${Object.keys(o).length}`, item, ...o });
  eq(OD.orderDates(order("a", { scheduledStart: undefined })), { state: "undecided", label: "日程未定", noDate: 0, noDelivery: 0 }, "品目ごとの日程のない受注: 施工予定日がなければ日程未定");
  eq(OD.orderDates(order("a")).state, "fixed", "施工予定日があれば確定");
  eq(OD.orderDates(order("a", { scheduledStart: undefined, handovers: [row("tatami_omote"), row("fusuma")] })).state, "undecided", "受注登録で「日程未定」(品目だけ・日付なし) → 日程未定");
  const partial = OD.orderDates(order("a", { handovers: [row("fusuma", { pickupDate: "2026-12-10" }), row("tatami_omote", { pickupDate: "2026-12-10", deliveryDate: "2026-12-10" })] }));
  eq([partial.state, partial.label, partial.noDelivery], ["partial", "納品日 未定", 1], "引取日だけ決まっている品目 → 納品日 未定");
  const some = OD.orderDates(order("a", { handovers: [row("reform"), row("tatami_new", { deliveryDate: "2026-12-12" })] }));
  eq([some.state, some.label], ["partial", "一部の品目が日程未定"], "リフォームの施工日が未定・納品日だけの品目 (新調) は決まっている");
  eq(OD.orderDates(order("a", { handovers: [row("reform", { pickupDate: "2026-12-10" }), row("tatami_new", { deliveryDate: "2026-12-12" })] })).state, "fixed", "すべて決まっていれば確定");
  ok(OD.isUndatedOrder(order("a", { scheduledStart: undefined })) && !OD.isUndatedOrder(order("a", { scheduledStart: undefined, status: "paid" })) && !OD.isUndatedOrder(order("a", { scheduledStart: undefined, status: "cancelled" })) && !OD.isUndatedOrder(order("a", { scheduledStart: undefined, deleted: { at: "", by: "u1", reason: "" } })), "数えるのは進行中の受注だけ (入金済・キャンセル・削除した案件は数えない)");
  ok(!OD.hasOrderDate(order("a", { scheduledStart: undefined, handovers: [row("fusuma")] })) && OD.hasOrderDate(order("a", { scheduledStart: undefined, handovers: [row("fusuma", { deliveryDate: "2026-12-12" })] })), "日程が 1 つでもあるか (TEL待ちの消し込みに使う)");

  // 受注前の日程未定 = 依頼待ち・日程調整中・期限超過・お客様都合で日程未定
  eq([...F.UNDATED_STATES], ["request_waiting", "adjusting", "overdue", "on_hold"], "受注前の日程未定の対応状況");
  const db = mk({
    inquiries: [inq("inq_w"), inq("inq_h", { scheduleHold: { at: at("11-21"), by: "u2", reason: "お客様都合により日程未定" } }), inq("inq_s"), inq("inq_o", { quoteId: "q_o", status: "quoted" })],
    schedule: [ev("ev_s", "inq_s", { date: "2026-12-05" })],
    quotes: [quote("q_o", { inquiryId: "inq_o", orderId: "o_o", status: "accepted", customerId: "c9" })],
    orders: [order("o_o", { quoteId: "q_o", scheduledStart: undefined, customerId: "c9" })],
  });
  eq(["inq_w", "inq_h", "inq_s", "inq_o"].map((id) => [flowOf(db, id).state, F.isUndatedState(flowOf(db, id).state)]), [["request_waiting", true], ["on_hold", true], ["scheduled", false], ["ordered", false]], "受注前の日程未定に入るのは依頼待ち・お客様都合で日程未定 (日程確定・受注は入らない)");
  eq([db.orders.filter(OD.isUndatedOrder).map((o) => o.id), flowOf(db, "inq_o").state], [["o_o"], "ordered"], "受注済みで日程未定の案件は受注の側で数える (問い合わせは「受注」)");
}

/* ================================================================== */
section("2. 未対応の自動の消し込み (見積・受注・施工完了まで進んだ問い合わせ)");
{
  // (a) 同じお客様で、案件につながっていない見積 → 受注 (依頼が残っていても未対応にしない)
  let db = mk({ inquiries: [inq("inq_1")], threads: [req("t1", "inq_1")], quotes: [quote("q_1", { orderId: "o_1", status: "accepted" })], orders: [order("o_1", { quoteId: "q_1" })] });
  let f = flowOf(db, "inq_1");
  eq([f.state, f.auto?.via, f.auto?.kind, f.auto?.number, f.auto?.href, F.isUnhandledState(f.state)], ["ordered", "customer", "order", "O-o_1", "/orders/o_1", false], "つながっていない見積・受注があれば「受注」(同じお客様。依頼が残っていても未対応に含めない)");
  ok(/同じお客様の受注 O-o_1/.test(f.next) && /自動/.test(f.next), `どの受注で判定したかを出す (${f.next})`);
  eq(F.effectiveInquiryStatus(db.inquiries[0], f), "won", "状態の絞り込みは「受注」として数える (記録の状態は新規のまま)");
  eq(db.inquiries[0].status, "new", "記録は書き換えない");

  // 見積だけ → 見積提出済
  db = mk({ inquiries: [inq("inq_1")], threads: [req("t1", "inq_1")], quotes: [quote("q_1")] });
  f = flowOf(db, "inq_1");
  eq([f.state, f.auto?.kind, F.effectiveInquiryStatus(db.inquiries[0], f)], ["quoted", "quote", "quoted"], "見積の登録まで進んでいれば「見積提出済」");

  // 施工完了
  db = mk({ inquiries: [inq("inq_1")], quotes: [quote("q_1", { orderId: "o_1", status: "accepted" })], orders: [order("o_1", { quoteId: "q_1", status: "paid", completedAt: "2026-11-30", salesDate: "2026-11-30" })] });
  eq([flowOf(db, "inq_1").state, flowOf(db, "inq_1").auto?.stage, /施工完了/.test(flowOf(db, "inq_1").next)], ["ordered", "completed", true], "施工完了まで進んでいれば「受注」(施工完了)");

  // 問い合わせより前の見積・受注 (前の工事) では消し込まない = 新しいご連絡
  db = mk({ inquiries: [inq("inq_1", { receivedAt: at("11-25") })], quotes: [quote("q_1", { orderId: "o_1", status: "accepted" })], orders: [order("o_1", { quoteId: "q_1", status: "paid", completedAt: "2026-11-30" })] });
  eq([flowOf(db, "inq_1").state, flowOf(db, "inq_1").auto], ["request_waiting", undefined], "問い合わせより前に登録した見積・受注では消し込まない (新しいご連絡は未対応のまま)");

  // 90 日より後の受注は別のご依頼
  db = mk({ inquiries: [inq("inq_1", { receivedAt: "2026-08-01T01:00:00.000Z" })], orders: [order("o_1")] });
  eq(flowOf(db, "inq_1").state, "request_waiting", `同じお客様の記録で判定するのは ${P.PROGRESS_WINDOW_DAYS} 日以内`);

  // キャンセル・削除・移行した受注は数えない
  for (const [label, o] of [["キャンセルした受注", { status: "cancelled" }], ["削除した案件の受注", { deleted: { at: "", by: "u1", reason: "" } }], ["移行した過去の売上", { source: "import" }]]) {
    db = mk({ inquiries: [inq("inq_1")], orders: [order("o_1", o)] });
    eq(flowOf(db, "inq_1").state, "request_waiting", `${label}では消し込まない`);
  }
  db = mk({ inquiries: [inq("inq_1")], quotes: [quote("q_1", { deleted: { at: "", by: "u1", reason: "" } })] });
  eq(flowOf(db, "inq_1").state, "request_waiting", "削除した見積では消し込まない");

  // 法人 (業者) は現場がいくつもあるので、現場住所が同じときだけ
  db = mk({ inquiries: [inq("inq_1", { customerId: "c2", siteAddress: "熊本県菊池市テスト町 10-1" })], orders: [order("o_1", { customerId: "c2", siteAddress: "菊池市テスト町10‐1" }), order("o_2", { customerId: "c2", siteAddress: "熊本市テスト町 5" })] });
  eq([flowOf(db, "inq_1").state, flowOf(db, "inq_1").auto?.id], ["ordered", "o_1"], "法人: 現場住所が同じ受注で消し込む (県の省略・全角・ハイフンのゆれは同じ)");
  db = mk({ inquiries: [inq("inq_1", { customerId: "c2", siteAddress: "熊本県菊池市テスト町 10-1" })], orders: [order("o_2", { customerId: "c2", siteAddress: "熊本市テスト町 5" })] });
  eq(flowOf(db, "inq_1").state, "request_waiting", "法人: 別の現場の受注では消し込まない");
  db = mk({ inquiries: [inq("inq_1", { customerId: "c2" })], orders: [order("o_2", { customerId: "c2" })] });
  eq(flowOf(db, "inq_1").state, "request_waiting", "法人: 現場住所の登録がなければ消し込まない (案件につなげれば消える)");

  // 別のご依頼として対応を続けていれば (見積・受注の登録より後に依頼・日程・日程未定)、未対応に戻る
  db = mk({ inquiries: [inq("inq_1")], orders: [order("o_1")], threads: [req("t1", "inq_1", { createdAt: at("11-24") })] });
  eq([flowOf(db, "inq_1").state, flowOf(db, "inq_1").auto], ["adjusting", undefined], "受注の登録より後に依頼した問い合わせは、別のご依頼として未対応のまま");
  db = mk({ inquiries: [inq("inq_1")], orders: [order("o_1")], schedule: [ev("ev1", "inq_1", { date: "2026-12-08", createdAt: at("11-24") })] });
  eq(flowOf(db, "inq_1").state, "scheduled", "受注の登録より後に日程を登録した問い合わせは、その日程のとおり");
  db = mk({ inquiries: [inq("inq_1", { scheduleHold: { at: at("11-24"), by: "u2", reason: "お客様都合により日程未定" } })], orders: [order("o_1")] });
  eq(flowOf(db, "inq_1").state, "on_hold", "受注の登録より後に日程未定にした問い合わせは、日程未定のまま");

  // (b) 同じ案件: 追加した問い合わせ・案件の最初の問い合わせ
  db = mk({
    inquiries: [inq("inq_a", { status: "in_progress" }), inq("inq_b", { caseId: "inq_a", receivedAt: at("11-21"), status: "in_progress" })],
    quotes: [quote("q_b", { inquiryId: "inq_b", orderId: "o_b", status: "accepted" })],
    orders: [order("o_b", { quoteId: "q_b" })],
    threads: [req("t1", "inq_a"), req("t2", "inq_b", { createdAt: at("11-25") })],
    schedule: [ev("ev1", "inq_a", { date: "2026-12-01", createdAt: at("11-26") })],
  });
  // inq_b は見積に直接つながっている (quoteId はないが inquiryId) → 案件の記録で判定
  eq([flowOf(db, "inq_a").state, flowOf(db, "inq_a").auto?.via, flowOf(db, "inq_b").state, flowOf(db, "inq_b").auto?.via], ["ordered", "case", "ordered", "case"], "同じ案件に受注があれば、案件の問い合わせはどれも「受注」(案件の予定・依頼が後からあっても)");
  // 受注のあとに追加した問い合わせ (連絡・変更) は未対応のまま → 施工完了で消える
  db = mk({ inquiries: [inq("inq_a", { quoteId: "q_a", status: "won" }), inq("inq_c", { caseId: "inq_a", receivedAt: at("11-28"), addKind: "note" })], quotes: [quote("q_a", { inquiryId: "inq_a", orderId: "o_a", status: "accepted" })], orders: [order("o_a", { quoteId: "q_a" })] });
  eq(flowOf(db, "inq_c").state, "request_waiting", "受注のあとに追加した問い合わせ (連絡・変更) は、対応が要るので未対応");
  db.orders[0] = order("o_a", { quoteId: "q_a", status: "invoiced", completedAt: "2026-12-01", salesDate: "2026-12-01" });
  eq([flowOf(db, "inq_c").state, flowOf(db, "inq_c").auto?.stage], ["ordered", "completed"], "その受注が施工完了したら、追加した問い合わせも未対応から消える");
  db.inquiries[1] = inq("inq_c", { caseId: "inq_a", receivedAt: at("12-02", "09:00"), addKind: "note" });
  eq(flowOf(db, "inq_c").state, "request_waiting", "施工完了のあとに届いた問い合わせ (手直しのご連絡など) は未対応");

  // 状態が完了・失注の問い合わせはそのまま
  db = mk({ inquiries: [inq("inq_1", { status: "lost" })], orders: [order("o_1")] });
  eq([flowOf(db, "inq_1").state, flowOf(db, "inq_1").auto], ["closed", undefined], "失注・完了の問い合わせは自動の判定をしない");
}

/* ================================================================== */
section("3. 案件の決め方は案件の画面と同じ");
{
  const db = mk({
    inquiries: [inq("inq_1"), inq("inq_2", { caseId: "inq_1" }), inq("inq_3", { caseId: "o_imp" }), inq("inq_4", { caseId: "inq_missing" })],
    quotes: [quote("q_1", { inquiryId: "inq_2" }), quote("q_2", { caseId: "inq_1", createdAt: at("11-24") }), quote("q_3", { customerId: "c9" })],
    orders: [order("o_1", { quoteId: "q_1" }), order("o_2", { caseId: "q_3", customerId: "c9" }), order("o_imp", { source: "import", status: "paid", customerId: "c9" })],
  });
  const map = G.buildCaseMap(db);
  const ix = P.progressIndex(db);
  // 同じ案件の受注で進んだと判定される = 案件が同じ
  eq(["inq_1", "inq_2"].map((id) => ix.of(db.inquiries.find((i) => i.id === id))?.via), ["case", "case"], "案件の最初の問い合わせ・追加した問い合わせ → 同じ案件の受注");
  eq([map.caseOf("inq_3"), ix.of(db.inquiries[2])], ["o_imp", undefined], "移行した受注の案件に追加した問い合わせ (クレームなど) は、その案件の記録だけで決める (未対応のまま)");
  eq([map.caseOf("inq_4"), ix.of(db.inquiries[3])?.via], ["inq_4", "customer"], "ない案件を指す caseId は使わない (自分が案件。同じお客様の記録で判定)");
}

/* ================================================================== */
section("4. TEL待ち一覧の自動の消し込み (受注済みで日程確定・施工完了)");
{
  const view = (db) => T.telWaitView(db, G.buildCaseMap(db), today);
  // 見積を撮り直して別の見積で受注 → 前の見積は TEL待ちから外す
  let db = mk({ quotes: [quote("q_old"), quote("q_new", { createdAt: at("11-23"), orderId: "o_1", status: "accepted" })], orders: [order("o_1", { quoteId: "q_new", createdAt: at("11-23", "11:00") })] });
  let v = view(db);
  eq([v.rows.map((r) => r.quote.id), v.cleared.map((c) => [c.quote.id, c.order.id, c.reason])], [[], [["q_old", "o_1", "受注済み・日程確定"]]], "同じお客様の受注があり日程が決まっていれば、前の見積を TEL待ちから外す (外した見積と受注を出す)");
  eq(T.telWaitRows(db, G.buildCaseMap(db), today).length, 0, "一覧 (telWaitRows) にも出さない");
  // 受注済みでも日程未定なら TEL待ちのまま
  db.orders[0] = order("o_1", { quoteId: "q_new", createdAt: at("11-23", "11:00"), scheduledStart: undefined });
  v = view(db);
  eq([v.rows.map((r) => r.quote.id), v.cleared.length], [["q_old"], 0], "受注済みでも日程が未定のあいだは TEL待ちのまま");
  // 施工完了
  db.orders[0] = order("o_1", { quoteId: "q_new", createdAt: at("11-23", "11:00"), scheduledStart: undefined, status: "completed", completedAt: "2026-11-30" });
  v = view(db);
  eq([v.rows.length, v.cleared[0]?.reason], [0, "施工完了"], "施工が完了していれば外す");
  // 見積より前の受注・キャンセル・別のお客様では外さない
  db = mk({ quotes: [quote("q_old")], orders: [order("o_0", { createdAt: at("11-10") }), order("o_c", { status: "cancelled" }), order("o_x", { customerId: "c9" })] });
  eq(view(db).rows.map((r) => r.quote.id), ["q_old"], "見積より前の受注・キャンセルした受注・別のお客様の受注では外さない");
  // 法人は現場が同じときだけ
  db = mk({ quotes: [quote("q_old", { customerId: "c2", siteAddress: "菊池市テスト町10-1" })], orders: [order("o_1", { customerId: "c2", siteAddress: "熊本市テスト町5" })] });
  eq(view(db).rows.length, 1, "法人: 別の現場の受注では外さない");
  db.orders[0] = order("o_1", { customerId: "c2", siteAddress: "熊本県菊池市テスト町10-1" });
  eq([view(db).rows.length, view(db).cleared.length], [0, 1], "法人: 同じ現場の受注なら外す");
  // 案件の一覧 (TEL待ちの数) も同じ
  db = mk({ quotes: [quote("q_old"), quote("q_new", { createdAt: at("11-23"), orderId: "o_1", status: "accepted" })], orders: [order("o_1", { quoteId: "q_new", createdAt: at("11-23", "11:00") })] });
  const rows = CS.buildCases(db, () => true, today);
  const old = rows.find((r) => r.id === "q_old");
  eq([old?.closed, /受注済み/.test(old?.detail ?? ""), CS.CASE_PRESETS.find((p) => p.key === "waiting").test(old)], [true, true, false], "案件の進捗の「見積済で回答待ち (TEL待ち)」にも数えない");
}

/* ================================================================== */
section("5. 問い合わせのみ");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const admin = db().users.find((u) => u.active && u.role === "admin");
const hq = db().users.find((u) => u.active && u.role === "hq_staff") ?? admin;
const koshiStaff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const nowIso = new Date().toISOString();
const IA = await imp("lib/actions/inquiries.ts");
const Q = await imp("lib/db/queries.ts");
{
  eq([F.FLOW_STATE.inquiry_only.label, F.FLOW_TABS.includes("inquiry_only"), F.isUnhandledState("inquiry_only"), F.isUndatedState("inquiry_only")], ["問い合わせのみ", true, false, false], "対応状況「問い合わせのみ」(未対応・日程未定に含めない)");
  await store.mutate((x) => {
    x.inquiries.push(
      { id: "inq_o1", number: "INQ-O-1", contactName: "テスト照会", channel: "phone", storeId: "koshi", category: "tatami", summary: "料金の問い合わせ", detail: "6畳の表替えの料金", status: "new", receivedAt: nowIso, createdBy: hq.id, assignedUserId: koshiStaff.id, updatedAt: nowIso, nextAction: "折返し", nextActionDue: "2026-01-01" },
      { id: "inq_o2", number: "INQ-O-2", contactName: "テスト旧", channel: "phone", storeId: "koshi", category: "tatami", summary: "お礼の電話", detail: "先日の工事のお礼\n[次の対応は不要として登録 (担当者への通知・メンションなし)]", status: "closed", receivedAt: nowIso, createdBy: hq.id, updatedAt: nowIso },
      { id: "inq_o3", number: "INQ-O-3", contactName: "テスト失注", channel: "phone", storeId: "koshi", category: "tatami", summary: "失注", detail: "", status: "lost", receivedAt: nowIso, createdBy: hq.id, updatedAt: nowIso },
    );
  });
  const get = (id) => db().inquiries.find((i) => i.id === id);
  const state = (id) => F.inquiryFlow(get(id), F.flowIndex(db()), new Date()).state;
  // 依頼が残っている未対応の問い合わせ
  await act(hq, () => IA.requestInquiry("inq_o1", form({ storeId: "koshi", purpose: "schedule", due: "today" })));
  ok(F.isUnhandledState(state("inq_o1")) && Q.notificationsFor(admin).newInquiryIds.includes("inq_o1") === false, "依頼中の問い合わせ (未対応)");
  const before = Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries;
  let r = await act(koshiStaff, () => IA.setInquiryOnly("inq_o1", form({ note: "料金のお問い合わせのみ", returnTo: "/inquiries/inq_o1" })));
  let i = get("inq_o1");
  eq([r.err, r.path, i.status, i.inquiryOnly?.by, i.inquiryOnly?.note, i.inquiryOnly?.prevStatus, i.nextAction, i.nextActionDue], [null, "/inquiries/inq_o1", "closed", koshiStaff.id, "料金のお問い合わせのみ", "in_progress", undefined, undefined], `問い合わせのみにする: 履歴として残す (状態は完了・誰・いつ・メモ・前の状態) ${r.err ?? ""}`);
  eq([state("inq_o1"), F.isUnhandledState(state("inq_o1"))], ["inquiry_only", false], "対応状況 = 問い合わせのみ (未対応に含めない)");
  ok(db().threads.filter((t) => t.relatedId === "inq_o1").every((t) => t.taskStatus === "confirmed"), "日程の打ち合わせの依頼は完了にする");
  eq(Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries, before - 1, "ホームの「未対応・対応中の問い合わせ」から外れる");
  ok(db().inquiries.some((x) => x.id === "inq_o1" && x.detail === "6畳の表替えの料金"), "内容はそのまま残る (履歴)");
  const log = db().auditLogs.filter((l) => l.entity === "inquiry" && l.entityId === "inq_o1").at(-1);
  ok(/問い合わせのみ/.test(log?.summary ?? "") && (log?.changes ?? []).some((c) => c.field === "status" && c.after === "closed"), "変更履歴に残す");
  r = await act(koshiStaff, () => IA.setInquiryOnly("inq_o1", form({})));
  ok(/すでに/.test(r.err ?? ""), `2 回は押せない (${r.err})`);
  // 対応を再開する → 前の状態に戻る
  r = await act(koshiStaff, () => IA.clearInquiryOnly("inq_o1", form({ returnTo: "/inquiries/inq_o1" })));
  i = get("inq_o1");
  eq([r.err, i.status, i.inquiryOnly, state("inq_o1")], [null, "in_progress", undefined, "request_waiting"], `対応を再開する: 前の状態 (対応中) に戻り、未対応に入る ${r.err ?? ""}`);
  // 以前の「次の対応は不要」で登録した問い合わせも「問い合わせのみ」として出す・再開できる
  eq([F.isInquiryOnly(get("inq_o2")), state("inq_o2")], [true, "inquiry_only"], "以前の「次の対応は不要」で登録した問い合わせも「問い合わせのみ」");
  r = await act(koshiStaff, () => IA.clearInquiryOnly("inq_o2", form({})));
  eq([r.err, get("inq_o2").status, get("inq_o2").detail, F.isInquiryOnly(get("inq_o2"))], [null, "in_progress", "先日の工事のお礼", false], "以前の問い合わせの「対応を再開する」: 詳細に残した文を外して対応中に");
  // 失注・完了・見積のある問い合わせは選べない
  r = await act(koshiStaff, () => IA.setInquiryOnly("inq_o3", form({})));
  ok(/新規・対応中/.test(r.err ?? "") && get("inq_o3").status === "lost", `失注の問い合わせは選べない (${r.err})`);
  r = await act(koshiStaff, () => IA.clearInquiryOnly("inq_o3", form({})));
  ok(Boolean(r.err), "問い合わせのみでない問い合わせは「再開」できない");
  // 状態を手で変えたら印を外す
  await act(koshiStaff, () => IA.setInquiryOnly("inq_o1", form({})));
  await act(koshiStaff, () => IA.setInquiryStatus("inq_o1", "in_progress"));
  eq([get("inq_o1").status, get("inq_o1").inquiryOnly], ["in_progress", undefined], "状態を「対応中」に変えたら「問い合わせのみ」の印を外す");
}

/* ================================================================== */
section("5b. 対応済み (問い合わせ一覧のボタン。お客様のご要望 2026-12-03「■10」)");
{
  eq([F.FLOW_STATE.handled.label, F.FLOW_TABS.includes("handled"), F.isUnhandledState("handled"), F.isUndatedState("handled")], ["対応済み", true, false, false], "対応状況「対応済み」(未対応・日程未定に含めない・一覧のタブ)");
  await store.mutate((x) => {
    x.inquiries.push(
      { id: "inq_h1", number: "INQ-H-1", contactName: "テスト対応", channel: "phone", storeId: "koshi", category: "tatami", summary: "折返しの依頼", detail: "内容はそのまま", status: "in_progress", receivedAt: nowIso, createdBy: hq.id, assignedUserId: koshiStaff.id, updatedAt: nowIso, nextAction: "折返し", nextActionDue: "2026-01-01" },
      { id: "inq_h2", number: "INQ-H-2", contactName: "テスト見積済", channel: "phone", storeId: "koshi", category: "tatami", summary: "見積済", detail: "", status: "quoted", receivedAt: nowIso, createdBy: hq.id, updatedAt: nowIso },
    );
  });
  const get = (id) => db().inquiries.find((i) => i.id === id);
  const state = (id) => F.inquiryFlow(get(id), F.flowIndex(db()), new Date()).state;
  await act(hq, () => IA.requestInquiry("inq_h1", form({ storeId: "koshi", purpose: "contact", due: "today" })));
  ok(F.isUnhandledState(state("inq_h1")) && F.canMarkHandled(get("inq_h1"), state("inq_h1")), "依頼中の問い合わせ: ボタンを出す");
  const before = Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries;
  const other = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId !== "koshi") ?? koshiStaff;
  let r = await act(other, () => IA.markInquiryHandled("inq_h1"));
  let i = get("inq_h1");
  eq([r.err, r.value?.ok, i.status, i.inquiryOnly?.done, i.inquiryOnly?.by, i.inquiryOnly?.prevStatus, i.nextAction, i.nextActionDue, i.detail], [null, true, "closed", true, other.id, "in_progress", undefined, undefined, "内容はそのまま"], `対応済みにする (どの店舗の社員でも): 状態は完了・誰・前の状態を残す・内容はそのまま ${r.value?.error ?? ""}`);
  eq([state("inq_h1"), F.isInquiryOnly(get("inq_h1")), F.canMarkHandled(get("inq_h1"), "handled")], ["handled", false, false], "対応状況 = 対応済み (問い合わせのみ とは別)");
  const th = db().threads.filter((t) => t.relatedId === "inq_h1");
  ok(th.length > 0 && th.every((t) => t.taskStatus === "confirmed"), "開いたままの依頼 (連絡の依頼も) は完了にする");
  ok(db().messages.filter((m) => th.some((t) => t.id === m.threadId) && m.event === "confirm").every((m) => (m.mentions ?? []).length === 0), "依頼した人にはメンションしない");
  eq(Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries, before - 1, "ホームの「未対応・対応中の問い合わせ」から外れる");
  const log = db().auditLogs.filter((l) => l.entity === "inquiry" && l.entityId === "inq_h1").at(-1);
  ok(/対応済み/.test(log?.summary ?? "") && (log?.changes ?? []).some((c) => c.field === "status" && c.before === "in_progress" && c.after === "closed"), "変更履歴に残す");
  r = await act(other, () => IA.markInquiryHandled("inq_h1"));
  ok(r.value?.ok === false && /すでに/.test(r.value?.error ?? ""), `2 回は押せない (${r.value?.error})`);
  r = await act(koshiStaff, () => IA.unmarkInquiryHandled("inq_h1"));
  i = get("inq_h1");
  eq([r.value?.ok, i.status, i.inquiryOnly, F.isUnhandledState(state("inq_h1"))], [true, "in_progress", undefined, true], "元に戻す: 前の状態 (対応中) に戻り、未対応に入る");
  // 見積済みの問い合わせも片付けられ、元に戻すと見積済みに戻る
  r = await act(koshiStaff, () => IA.markInquiryHandled("inq_h2"));
  eq([r.value?.ok, state("inq_h2")], [true, "handled"], "見積提出済の問い合わせも対応済みにできる");
  r = await act(koshiStaff, () => IA.unmarkInquiryHandled("inq_h2"));
  eq([r.value?.ok, get("inq_h2").status, state("inq_h2")], [true, "quoted", "quoted"], "元に戻すと見積提出済に戻る");
  // 対応済みのあとに見積へ進んだら、そちらを優先する
  await act(koshiStaff, () => IA.markInquiryHandled("inq_h2"));
  await store.mutate((x) => void (x.inquiries.find((q) => q.id === "inq_h2").status = "quoted"));
  eq(state("inq_h2"), "quoted", "対応済みのあとに見積へ進んだら「見積提出済」");
  // 失注・問い合わせのみには出さない
  r = await act(koshiStaff, () => IA.markInquiryHandled("inq_o3"));
  ok(r.value?.ok === false && get("inq_o3").status === "lost", "失注の問い合わせは変えない");
  ok(!F.canMarkHandled(get("inq_o3"), "closed") && !F.canMarkHandled({ status: "in_progress" }, "ordered"), "失注・受注にはボタンを出さない");
}

/* ================================================================== */
section("6. ヘッダー・ホームの未対応の件数と案件の一覧");
{
  // サンプルデータのお客様には今日に近い見積・受注があることがある (日付で変わる) ので、記録のない架空のお客様を使う
  const customer = { id: "cust_clr", code: "C-9801", name: "架空 消込", kana: "", phone: "", postalCode: "", address: "", storeId: "koshi", type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: nowIso, updatedAt: nowIso };
  const earlier = new Date(Date.now() - 3 * 86_400_000).toISOString();
  await store.mutate((x) => {
    x.customers.push({ ...customer });
    x.inquiries.push({ id: "inq_p1", number: "INQ-P-1", customerId: customer.id, contactName: customer.name, channel: "phone", storeId: "koshi", category: "tatami", summary: "表替えの見積", detail: "", status: "new", receivedAt: earlier, createdBy: hq.id, updatedAt: earlier });
  });
  const kpi0 = Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries;
  ok(Q.notificationsFor(admin).newInquiryIds.includes("inq_p1"), "新しい問い合わせはヘッダーの「未対応の問い合わせ」に入る");
  const sums0 = G.customerCaseSummaries(db(), customer.id, new Date().toISOString().slice(0, 10));
  ok(sums0.open.some((s) => s.id === "inq_p1"), "お客様の案件: 進行中");
  // 問い合わせにつなげずに、同じお客様の見積・受注を登録
  await store.mutate((x) => {
    x.quotes.push({ id: "q_p1", number: "Q-P-1", version: 1, customerId: customer.id, storeId: "koshi", title: "表替え", category: "tatami", items: [], subtotal: 10000, discount: 0, tax: 1000, total: 11000, status: "accepted", validUntil: "2027-12-31", createdBy: koshiStaff.id, source: "ocr", createdAt: nowIso, updatedAt: nowIso, orderId: "o_p1" });
    x.orders.push({ id: "o_p1", number: "O-P-1", quoteId: "q_p1", customerId: customer.id, storeId: "koshi", title: "表替え", category: "tatami", contractDate: nowIso.slice(0, 10), total: 11000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: koshiStaff.id, createdAt: nowIso, updatedAt: nowIso, scheduledStart: "2027-01-10" });
  });
  ok(!Q.notificationsFor(admin).newInquiryIds.includes("inq_p1"), "見積・受注まで進んだら、ヘッダーの「未対応の問い合わせ」から自動で消える");
  eq(Q.storeKpis(db()).find((k) => k.storeId === "koshi").openInquiries, kpi0 - 1, "ホームの「未対応・対応中の問い合わせ」からも消える");
  const sums = G.customerCaseSummaries(db(), customer.id, new Date().toISOString().slice(0, 10));
  eq([sums.open.some((s) => s.id === "inq_p1"), sums.past.some((s) => s.id === "inq_p1"), sums.open.some((s) => s.id === "q_p1" || s.id === "o_p1")], [false, true, true], "お客様の案件: 問い合わせだけの案件は過去へ・受注の案件は進行中");
  const row = CS.buildCases(db(), () => true, new Date().toISOString().slice(0, 10)).find((r) => r.id === "inq_p1");
  eq([row?.closed, /受注 O-P-1/.test(row?.detail ?? ""), row?.tasks], [true, true, []], "案件の進捗: 残っている処理に出さない (どの受注で対応したかを出す)");
  // 閲覧の範囲の判定 (進行中の案件) は変えない
  const idx = CS.caseIndex(db());
  ok(!CS.inquiryCase(db().inquiries.find((i) => i.id === "inq_p1"), idx, new Date().toISOString().slice(0, 10)).closed, "閲覧の範囲の判定 (caseIndex の既定) には自動の判定を使わない");
  // 受注を取り消すと未対応に戻る (記録を書き換えていないので)
  await store.mutate((x) => {
    x.orders.find((o) => o.id === "o_p1").status = "cancelled";
    x.quotes.find((q) => q.id === "q_p1").deleted = { at: nowIso, by: admin.id, reason: "テスト" };
  });
  ok(Q.notificationsFor(admin).newInquiryIds.includes("inq_p1"), "受注を取り消す・見積を削除すると未対応に戻る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
