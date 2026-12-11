/**
 * 点検電話 (/inspections。src/lib/inspections) のテスト
 *   node scripts/tests/inspections/inspections.test.mjs   (npm run test:inspections)
 * 1. 決まり (結果 → 状態・電話番号・日本時間の日付)
 * 2. 対象の一覧 (個人・最新の売上日が施工時期の中・電話あり・取引停止 / 法人 / 仮のお客様を除く・1 人 1 行・店舗 = 最新の売上の店舗)
 * 3. 以前の点検リストの取込 (見出しの行・見出しのない電話の列・Excel の日付・お客様の照合・同じお客様は 1 行)
 * 4. 集計 (電話件数・出た件数・点検・受注・率・日ごと・店舗別・電話した人別)
 * 5. インセンティブ (勤怠のインセンティブと同じ数え方。「伺えなかった」は数えない・記録のない予定は今までどおり)
 * 6. 権限
 * 7. 画面の操作 (Server Action): 回の登録・対象の一覧の作成・結果の記録・点検の予定 (予定表と同じ処理・電話した人)・伺えなかった・問い合わせ・取込・対象外
 * 8. Excel・CSV の書き出し
 * データはすべて架空 (一時フォルダーの JSON)。外部への送信の設定は消す
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-inspections-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "inspections-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-inspections",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|WEB_PUSH|VAPID|PUSH_)/.test(k)) delete process.env[k];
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

const M = await imp("lib/inspections/model.ts");
const T = await imp("lib/inspections/targets.ts");
const I = await imp("lib/inspections/import.ts");
const S = await imp("lib/inspections/stats.ts");
const V = await imp("lib/inspections/visit.ts");
const X = await imp("lib/inspections/export.ts");
const IM = await imp("lib/hr/incentive-month.ts");
const P = await imp("lib/auth/permissions.ts");
const XW = await imp("lib/xlsx-write.ts");
const XR = await imp("lib/xlsx.ts");

const now = "2031-03-01T00:00:00.000Z";
const stores = ["koshi", "chuo", "nishi", "tamana"].map((id) => ({ id, name: `${id}店`, shortName: id, kind: "store" })).concat([{ id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" }]);
let seq = 0;
const cust = (x) => ({ id: `c${++seq}`, code: `C-${seq}`, name: `お客様${seq}`, type: "individual", storeId: "koshi", phone: "", address: "熊本県合志市須屋1-1", tags: [], createdAt: now, updatedAt: now, ...x });
const order = (customerId, salesDate, x = {}) => ({ id: `o${++seq}`, number: `O-${seq}`, customerId, storeId: "koshi", title: "畳 表替え", status: "paid", salesDate, createdAt: now, updatedAt: now, progressNotes: [], ...x });

/* ================================================================== */
section("1. 決まり");
{
  eq([M.statusOfResult(undefined), M.statusOfResult("no_answer"), M.statusOfResult("voicemail"), M.statusOfResult("inspection")], ["todo", "retry", "done", "done"], "つながらなかった = かけ直し・ほかは済み・まだ = 未対応");
  const c = { status: "todo", attempts: [{ id: "a2", at: "2031-03-02T01:00:00.000Z", by: "u1", result: "voicemail" }, { id: "a1", at: "2031-03-01T01:00:00.000Z", by: "u2", result: "no_answer" }] };
  M.refreshCallState(c);
  eq([c.attempts.map((a) => a.id), c.lastResult, c.lastCalledBy, c.status], [["a1", "a2"], "voicemail", "u1", "done"], "電話の記録から最後の結果・状態を作り直す (日時の順)");
  const ex = { status: "excluded", attempts: [{ id: "a", at: now, by: "u", result: "no_answer" }] };
  M.refreshCallState(ex);
  eq(ex.status, "excluded", "対象外の行は状態を変えない");
  eq(M.uniquePhones([{ label: "", number: "096-111-2222" }, { label: "", number: "0961112222" }, { label: "", number: "090-1234-5678" }, { label: "", number: "123" }]).map((p) => `${p.label}:${p.number}`), ["電話:096-111-2222", "携帯:090-1234-5678"], "同じ番号は 1 つ・短い番号は除く・携帯の印");
  eq([M.jstDay("2031-03-01T15:30:00.000Z"), M.jstTime("2031-03-01T15:30:00.000Z")], ["2031-03-02", "00:30"], "日本時間の日付・時刻");
  eq([M.ANSWERED_RESULTS.includes("voicemail"), M.ANSWERED_RESULTS.includes("none")], [false, true], "出た件数に留守電は入らず、特に対応なしは入る (シートと同じ)");
}

/* ================================================================== */
section("2. 対象の一覧");
{
  const a = cust({ name: "対象 太郎", phone: "096-100-0001" });
  const b = cust({ name: "二回 花子", phone: "090-1000-0002", storeId: "chuo" });
  const corp = cust({ name: "株式会社テスト", type: "corporate", phone: "096-100-0003" });
  const stop = cust({ name: "停止 次郎", phone: "096-100-0004", tradeStopped: true });
  const nophone = cust({ name: "電話 なし" });
  const ph = cust({ name: "仮", phone: "096-100-0005", tags: ["予定表から登録"] });
  const newer = cust({ name: "最近 三郎", phone: "096-100-0006" });
  const notes = cust({ name: "備考 四郎", notes: "携帯: 080-2222-3333" });
  const old = cust({ name: "昔 五郎", phone: "096-100-0007" });
  const db = {
    stores,
    customers: [a, b, corp, stop, nophone, ph, newer, notes, old],
    orders: [
      order(a.id, "2030-05-01"),
      order(b.id, "2029-12-01", { storeId: "chuo" }),
      order(b.id, "2030-06-01", { storeId: "nishi", source: "import" }),
      order(corp.id, "2030-05-01"),
      order(stop.id, "2030-05-01"),
      order(nophone.id, "2030-05-01"),
      order(ph.id, "2030-05-01"),
      order(newer.id, "2030-05-01"),
      order(newer.id, "2031-01-10"),
      order(notes.id, "2030-07-01"),
      order(old.id, "2028-01-01"),
      order(a.id, "2030-08-01", { status: "cancelled" }),
      order(a.id, "2030-09-01", { deleted: { at: now, by: "u", reason: "x" } }),
    ],
    inspectionCalls: [],
    settings: [],
  };
  const camp = { id: "icp1", name: "2031年 春", salesFrom: "2030-01-01", salesTo: "2030-12-31", storeIds: [], status: "open", createdBy: "u", createdAt: now };
  const plan = T.planTargets(db, camp);
  eq(plan.candidates.map((c) => c.name).sort(), ["二回 花子", "備考 四郎", "対象 太郎"].sort(), "対象は個人・電話あり (備考の携帯も)・施工時期の中だけ");
  const bb = plan.candidates.find((c) => c.customerId === b.id);
  eq([bb.storeId, bb.lastSaleDate, bb.firstSaleDate], ["nishi", "2030-06-01", "2029-12-01"], "店舗 = 最新の売上の店舗 (移行した受注も数える)・最新と初回の売上日");
  eq(plan.candidates.find((c) => c.customerId === a.id).lastSaleDate, "2030-05-01", "取消・削除した受注は数えない");
  eq([plan.skipped.corporate, plan.skipped.tradeStopped, plan.skipped.noPhone, plan.skipped.placeholder, plan.skipped.newerSale], [1, 1, 1, 1, 1], "対象にしなかった理由の数");
  eq(plan.candidates.find((c) => c.customerId === notes.id).phones.map((p) => p.label), ["携帯"], "備考の電話番号も使う");
  const only = T.planTargets(db, { ...camp, storeIds: ["koshi"] });
  eq(only.candidates.map((c) => c.storeId), ["koshi", "koshi"], "回の店舗の外は除く");
  eq(only.skipped.otherStore, 1, "店舗の外の数");
  const call = T.callFromCandidate(plan.candidates[0], "icp1", "icl1", "u1", now);
  db.inspectionCalls.push(call);
  eq([call.key, call.status, call.source], [`icp1:${plan.candidates[0].customerId}`, "todo", "system"], "電話の行 (お客様 × 回 に 1 行)");
  const again = T.planTargets(db, camp);
  eq([again.candidates.length, again.skipped.already], [2, 1], "一覧に入っているお客様は二重にしない");
  const other = T.planTargets(db, { ...camp, id: "icp2" }, { excludeOtherCampaigns: true });
  eq([other.candidates.length, other.skipped.otherCampaign], [2, 1], "ほかの回に入っているお客様を除く (選んだとき)");
  eq(T.planTargets(db, { ...camp, id: "icp2" }, { campaignNames: new Map([["icp1", "2031年 春"]]) }).candidates.find((c) => c.customerId === call.customerId).otherCampaigns, ["2031年 春"], "ほかの回の名前を添える");
  a.phone = "096-999-0000";
  eq(T.phonesOfCall(db, call).map((p) => p.number), ["096-999-0000", "096-100-0001"], "電話の行の番号 = お客様の今の登録 + 一覧の写し");
}

/* ================================================================== */
section("3. 以前の点検リストの取込");
{
  const table = [
    ["点検リスト 2023.6"],
    [],
    ["", "得意先名", "住所", "郵便番号(999-9999)", "最新売上年月日", "初回売上年月日", "", "", " かけた日", "反応", "担当"],
    ["", "電話 一致", "熊本県合志市須屋2-2", "861-1102", "45000", "2021/04/05", "096-200-0001", "", "", "", ""],
    ["", "住所 一致", "熊本県合志市須屋3-3", "", "2022-08-09", "", "096-300-0003", "090-3000-0003", "2023/6/10", "留守", "山"],
    ["", "知らない 人", "熊本県合志市竹迫1", "", "", "", "0968-11-2222", "", "", "", ""],
    ["", "電話 一致", "熊本県合志市須屋2-2", "", "", "", "096-200-0001", "", "", "", ""],
    ["", "電話 なし", "熊本県合志市", "", "", "", "", "", "", "", ""],
  ];
  const rows = I.rowsFromTable(table, "原本");
  eq(rows.length, 5, "表題の行の下の見出しを見つけて、名前のある行を読む");
  eq([rows[0].line, rows[0].lastSaleDate, rows[0].firstSaleDate, rows[0].postalCode], [4, "2023-03-15", "2021-04-05", "861-1102"], "Excel の日付の数・2021/04/05 を日付に");
  eq(rows[1].phones.map((p) => `${p.label}:${p.number}`), ["自宅:096-300-0003", "携帯:090-3000-0003"], "見出しのない電話の列を中身で見つける");
  eq([rows[1].calledText, rows[1].reaction, rows[1].staffText], ["2023/6/10", "留守", "山"], "かけた日・反応・担当");
  eq(I.cellDate("R5.4.30"), undefined, "読めない日付は空");
  const c1 = cust({ name: "電話一致の人", phone: "096-200-0001" });
  const c2 = cust({ name: "住所 一致", address: "熊本県合志市須屋3-3", storeId: "chuo" });
  const db = { stores, customers: [c1, c2], orders: [order(c1.id, "2022-01-01", { storeId: "tamana" })], inspectionCalls: [] };
  const plan = I.planInspectionImport(db, "icp9", rows, "koshi");
  eq([plan.rows.length, plan.matched, plan.skipped.noPhone, plan.skipped.duplicate], [3, 2, 1, 1], "電話なし・同じお客様の 2 行目は取り込まない");
  const byName = Object.fromEntries(plan.rows.map((r) => [r.row.name, r]));
  eq([byName["電話 一致"].customerId, byName["電話 一致"].matchedBy, byName["電話 一致"].storeId], [c1.id, "phone", "tamana"], "電話番号でお客様に結び付け、店舗はお客様の最新の売上の店舗");
  eq([byName["住所 一致"].customerId, byName["住所 一致"].matchedBy, byName["住所 一致"].storeId], [c2.id, "name", "chuo"], "お名前と住所で結び付け (売上がなければお客様の店舗)");
  eq([byName["知らない 人"].customerId, byName["知らない 人"].storeId], [undefined, "koshi"], "決まらなければ結び付けず、選んだ店舗");
  ok(/以前のリスト: かけた日 2023\/06\/10 \/ 反応 留守 \/ 担当 山/.test(byName["住所 一致"].note ?? ""), "以前のリストのかけた日・反応はメモに残す");
  const call = I.callFromImport(byName["知らない 人"], "icp9", "icl9", "u1", now, "list.xlsx");
  eq([call.source, call.sourceRef, call.attempts.length, call.status], ["import", "list.xlsx#原本!6", 0, "todo"], "取込の行 (結果の記録にはしない)");
  db.inspectionCalls.push(call);
  eq(I.planInspectionImport(db, "icp9", rows, "koshi").skipped.already, 1, "取り込み済みの行は二重にしない");
  const storeRows = I.rowsFromTable([["連番", "事務", "店舗", "得意先名", "住所", "ＴＥＬ－ＮＯ", "携帯電話"], ["1", "", "玉名", "店舗 指定", "玉名市1", "0968-00-0001", ""]], "店舗別一覧");
  eq(I.planInspectionImport({ stores: stores.map((s) => (s.id === "tamana" ? { ...s, name: "玉名店", shortName: "玉名" } : s)), customers: [], orders: [], inspectionCalls: [] }, "icp9", storeRows, "koshi").rows[0].storeId, "tamana", "店舗の列があればその店舗");
  const xbuf = XW.writeXlsx([{ name: "合志", rows: [["得意先名", "住所", "最新売上年月日", "ＴＥＬ－ＮＯ"], ["エクセル 一", "合志市1", "2022/1/2", "096-500-0001"]] }]);
  const read = I.readInspectionFile("リスト.xlsx", new Uint8Array(xbuf));
  eq([read.error, read.sheets.length, read.sheets[0]?.rows[0]?.name, read.sheets[0]?.rows[0]?.lastSaleDate], [undefined, 1, "エクセル 一", "2022-01-02"], ".xlsx を読む");
  const csv = new TextEncoder().encode("得意先名,住所,電話1,電話2\nシーエスブイ 二,合志市2,096-500-0002,080-5000-0002\n");
  eq(I.readInspectionFile("a.csv", csv).sheets[0].rows[0].phones.length, 2, "CSV を読む");
  ok(Boolean(I.readInspectionFile("a.pdf", csv).error), "Excel・CSV でないファイルは断る");
}

/* ================================================================== */
section("4. 集計");
{
  const at = (d, h, m = 0) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)), h - 9, m)).toISOString();
  const calls = [
    { storeId: "koshi", status: "done", eventId: "e1", attempts: [{ at: at("2031-03-02", 10), by: "u1", result: "no_answer" }, { at: at("2031-03-03", 10), by: "u1", result: "inspection" }] },
    { storeId: "koshi", status: "done", attempts: [{ at: at("2031-03-02", 11), by: "u1", result: "connected" }, { at: at("2031-03-02", 12), by: "u2", result: "order" }], orderId: "o1" },
    { storeId: "chuo", status: "done", attempts: [{ at: at("2031-03-02", 9), by: "u3", result: "voicemail" }, { at: at("2031-03-02", 9, 30), by: "u3", result: "none" }] },
    { storeId: "chuo", status: "excluded", attempts: [] },
    { storeId: "chuo", status: "todo", attempts: [] },
  ];
  const events = [{ id: "e1", date: "2031-03-05", inspectionBy: "u1" }];
  const st = S.inspectionStats(calls, events, "2031-03-10");
  eq([st.total.calls, st.total.answered, st.total.inspection, st.total.order, st.total.voicemail, st.total.noAnswer], [6, 4, 1, 1, 1, 1], "電話件数・出た件数 (つながった・点検・受注・特に対応なし)・点検・受注");
  eq([S.rateText(st.total.answered, st.total.calls), S.answeredRate(st.total), S.bookedRate(st.total)], ["66.7%", 66.7, 50], "つながった率 = 出た ÷ 電話、点検・受注率 = (点検 + 受注) ÷ 出た");
  eq([st.byStore.get("koshi").calls, st.byStore.get("chuo").calls, st.byUser.get("u1").calls, st.byUser.get("u2").order], [4, 2, 3, 1], "店舗別・電話した人別");
  eq(st.byDay.map((r) => `${r.day}|${r.storeId}|${r.userId}|${r.stat.calls}`), ["2031-03-02|chuo|u3|2", "2031-03-02|koshi|u1|2", "2031-03-02|koshi|u2|1", "2031-03-03|koshi|u1|1"], "日ごと (電話した日 × 店舗 × 電話した人)");
  eq([st.counts.targets, st.counts.done, st.counts.excluded, st.counts.todo, st.counts.booked, st.counts.visited, st.counts.linked], [5, 3, 1, 1, 1, 1, 1], "対象の状態・点検の予定・伺った・案件");
  eq(st.visitsByUser.get("u1"), { booked: 1, visited: 1, missed: 0 }, "電話した人ごとの点検の予定・伺った");
  const f = S.inspectionStats(calls, events, "2031-03-10", { from: "2031-03-03", to: "2031-03-03" });
  eq([f.total.calls, f.total.inspection], [1, 1], "電話した日で絞る");
  eq(S.inspectionStats(calls, events, "2031-03-04").counts.visited, 0, "予定の日の前は伺った数に入れない");
  eq(S.inspectionStats(calls, events, "2031-03-10", { storeIds: new Set(["chuo"]) }).total.calls, 2, "店舗で絞る");
}

/* ================================================================== */
section("5. インセンティブ (勤怠と同じ数え方)");
{
  const schedule = [
    { id: "e1", date: "2031-02-03", inspectionBy: "u1", kind: "inspection", title: "a", storeId: "koshi" },
    { id: "e2", date: "2031-02-10", inspectionBy: "u1", kind: "inspection", title: "b", storeId: "koshi" },
    { id: "e3", date: "2031-02-12", inspectionBy: "u2", kind: "inspection", title: "c", storeId: "koshi" },
    { id: "e4", date: "2031-02-28", inspectionBy: "u2", kind: "inspection", title: "d", storeId: "koshi" },
    { id: "e5", date: "2031-02-15", kind: "inspection", title: "電話した人なし", storeId: "koshi" },
    { id: "e6", date: "2031-01-31", inspectionBy: "u1", kind: "inspection", title: "期間の外", storeId: "koshi" },
  ];
  const inspectionCalls = [
    { eventId: "e2", visit: { result: "missed", eventId: "e2" } },
    { eventId: "e3", visit: { result: "done", eventId: "e3" } },
    { eventId: "e9", visit: { result: "missed", eventId: "e1" } },
  ];
  const db = { schedule, inspectionCalls };
  const today = "2031-02-20";
  const a = V.visitedInspectionCounts(db, "2031-02-01", "2031-02-28", today);
  eq(Object.fromEntries(a), { u1: 1, u2: 1 }, "伺えなかった・まだ (予定の日が先)・電話した人なし・期間の外は数えない");
  const b = IM.inspectionCounts(db, "2031-02-01", "2031-02-28", today);
  eq(Object.fromEntries(b), Object.fromEntries(a), "勤怠のインセンティブ (incentive-month.ts) と同じ数");
  eq(Object.fromEntries(IM.inspectionCounts({ schedule }, "2031-02-01", "2031-02-28", today)), { u1: 2, u2: 1 }, "点検電話の記録がなければ今までどおり (予定の日が過ぎた点検の予定を数える)");
  eq(V.inspectionEventsIn(db, "2031-02-01", "2031-02-28", today).map((x) => `${x.event.id}:${x.state}`), ["e1:visited", "e2:missed", "e3:visited", "e4:upcoming"], "予定ごとの状態 (勤怠の画面と点検電話の画面で同じ)");
  ok(V.missedInspectionEventIds(db).has("e2") && !V.missedInspectionEventIds(db).has("e1"), "結び付いていない予定の記録 (古い記録) は使わない");
}

/* ================================================================== */
section("6. 権限");
{
  const u = (role, storeId, x = {}) => ({ id: `${role}-${storeId}`, role, storeId, active: true, ...x });
  const staff = u("store_staff", "koshi");
  const mgr = u("store_manager", "koshi");
  const hq = u("hq_staff", "hq");
  const admin = u("admin", "hq");
  eq([P.canRecordInspectionCall(staff, { storeId: "koshi" }), P.canRecordInspectionCall(staff, { storeId: "chuo" }), P.canRecordInspectionCall(staff, { storeId: "chuo", assigneeId: staff.id })], [true, false, true], "店舗スタッフは自店舗と、担当に割り振られた行");
  eq([P.canManageInspectionStore(staff, "koshi"), P.canManageInspectionStore(mgr, "koshi"), P.canManageInspectionStore(mgr, "chuo"), P.canManageInspectionStore(hq, "chuo")], [false, true, false, true], "担当の割り振り・対象の一覧: 店長は自店舗・本部は全店舗");
  eq([P.canManageInspectionCampaigns(mgr), P.canManageInspectionCampaigns(hq), P.canManageInspectionCampaigns(admin)], [false, true, true], "回の登録は本部スタッフ・管理者");
  eq([P.canViewInspectionIncentiveOf(staff, { id: staff.id, storeId: "koshi" }), P.canViewInspectionIncentiveOf(staff, { id: "x", storeId: "koshi" }), P.canViewInspectionIncentiveOf(mgr, { id: "x", storeId: "koshi" }), P.canViewInspectionIncentiveOf(mgr, { id: "x", storeId: "chuo" })], [true, false, true, false], "インセンティブ: 本人・店長は自店舗の社員");
  eq(P.canRecordInspectionCall({ ...staff, active: false }, { storeId: "koshi" }), false, "無効なアカウントは使えない");
}

/* ================================================================== */
section("7. 画面の操作 (Server Action)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const A = await imp("lib/actions/inspections.ts");
  const SA = await imp("lib/actions/schedule.ts");
  const admin = db().users.find((u) => u.role === "admin" && u.active);
  const hq = db().users.find((u) => u.role === "hq_staff" && u.active);
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active);
  const staff = db().users.find((u) => u.role === "store_staff" && u.active && u.storeId === mgr.storeId) ?? db().users.find((u) => u.role === "store_staff" && u.active);
  const other = db().stores.find((s) => s.kind === "store" && s.id !== mgr.storeId);
  const otherStaff = db().users.find((u) => u.role === "store_staff" && u.active && u.storeId === other.id);
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      const r = await fn();
      return { msg: null, err: null, value: r };
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { path: u.pathname, hash: u.hash, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  }
  const form = (obj, multi = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
    for (const [k, list] of Object.entries(multi)) for (const v of list) fd.append(k, String(v));
    return fd;
  };
  // 架空のお客様と売上 (施工時期 2024 年)
  const mk = [
    { id: "c_insp_1", name: "点検 一郎", phone: "096-700-0001", storeId: mgr.storeId, sale: "2024-03-01", orderStore: mgr.storeId },
    { id: "c_insp_2", name: "点検 二郎", phone: "090-7000-0002", storeId: mgr.storeId, sale: "2024-05-01", orderStore: mgr.storeId },
    { id: "c_insp_3", name: "点検 三郎", phone: "096-700-0003", storeId: other.id, sale: "2024-06-01", orderStore: other.id },
  ];
  await store.mutate((d) => {
    const t = new Date().toISOString();
    for (const x of mk) {
      d.customers.push({ id: x.id, code: x.id, name: x.name, type: "individual", storeId: x.storeId, phone: x.phone, address: "熊本県合志市須屋9-9", tags: [], createdAt: t, updatedAt: t });
      d.orders.push({ id: `o_${x.id}`, number: `O-${x.id}`, customerId: x.id, storeId: x.orderStore, title: "畳 表替え", category: "tatami", status: "paid", salesDate: x.sale, contractDate: x.sale, items: [], subtotal: 0, tax: 0, total: 11000, workerIds: [], progressNotes: [], createdBy: admin.id, createdAt: t, updatedAt: t });
    }
  });

  // 回
  let r = await act(mgr, () => A.saveInspectionCampaign(form({ name: "店長の回", salesFrom: "2024-01-01", salesTo: "2024-12-31" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店長は回を登録できない");
  r = await act(hq, () => A.saveInspectionCampaign(form({ name: "2031年 春の点検", salesFrom: "2024-01-01", salesTo: "2024-12-31", callFrom: "2026-12-01", callTo: "2027-01-31" })));
  const camp = M.readCampaigns(db()).find((c) => c.name === "2031年 春の点検");
  ok(r.msg && camp && camp.status === "open", "本部スタッフは回を登録できる");
  ok(db().auditLogs.some((l) => l.entity === "inspection_campaign" && l.entityId === camp.id && l.changes?.some((c) => c.field === "salesFrom")), "回の登録の変更履歴");
  r = await act(hq, () => A.saveInspectionCampaign(form({ name: "誤り", salesFrom: "2024-12-31", salesTo: "2024-01-01" })));
  ok(r.err && /施工時期/.test(r.err), "施工時期の誤りは断る");

  // 対象の一覧
  const planMgr = T.planTargets(db(), camp).candidates.filter((c) => c.storeId === mgr.storeId);
  ok(planMgr.some((c) => c.customerId === "c_insp_1") && planMgr.some((c) => c.customerId === "c_insp_2"), "店長の店舗の対象 (架空のお客様)");
  r = await act(mgr, () => A.createInspectionTargets(form({ campaignId: camp.id, expected: planMgr.length + 5 })));
  ok(r.err && /件数が変わりました/.test(r.err), "確かめた件数と違えば作らない");
  r = await act(staff, () => A.createInspectionTargets(form({ campaignId: camp.id, expected: planMgr.length })));
  ok(r.err && db().inspectionCalls.length === 0, "店舗スタッフは対象の一覧を作れない");
  r = await act(mgr, () => A.createInspectionTargets(form({ campaignId: camp.id, expected: planMgr.length })));
  ok(r.msg && db().inspectionCalls.length === planMgr.length && db().inspectionCalls.every((c) => c.storeId === mgr.storeId), "店長は自店舗の分だけ作る");
  const all = T.planTargets(db(), camp).candidates;
  r = await act(hq, () => A.createInspectionTargets(form({ campaignId: camp.id, expected: all.length })));
  ok(r.msg && db().inspectionCalls.some((c) => c.customerId === "c_insp_3" && c.storeId === other.id), "本部はほかの店舗の分も作る (二重にしない)");
  eq(new Set(db().inspectionCalls.map((c) => c.key)).size, db().inspectionCalls.length, "同じお客様は 1 行");

  const call1 = () => db().inspectionCalls.find((c) => c.customerId === "c_insp_1");
  const call3 = () => db().inspectionCalls.find((c) => c.customerId === "c_insp_3");
  // 結果の記録
  r = await act(staff, () => A.recordInspectionCall(form({ callId: call3().id, result: "connected" })));
  ok(r.err && /権限/.test(r.err) && call3().attempts.length === 0, "ほかの店舗の行は記録できない");
  r = await act(staff, () => A.recordInspectionCall(form({ callId: call1().id, result: "no_answer", note: "夕方にかけ直す" })));
  eq([r.msg ? "ok" : r.err, call1().status, call1().lastResult, call1().attempts[0].by, call1().attempts[0].note], ["ok", "retry", "no_answer", staff.id, "夕方にかけ直す"], "つながらなかった = かけ直し");
  r = await act(staff, () => A.recordInspectionCall(form({ callId: call1().id, result: "connected", by: admin.id })));
  ok(r.err && /店長・本部スタッフ・管理者/.test(r.err), "店舗スタッフはほかの人の電話を記録できない");
  r = await act(staff, () => A.recordInspectionCall(form({ callId: call1().id, result: "connected" })));
  ok(r.msg && call1().status === "done" && call1().attempts.length === 2, "つながった = 済み");
  ok(db().auditLogs.some((l) => l.entity === "inspection_call" && l.entityId === call1().id && l.changes?.some((c) => c.field === "status" && c.before === "retry" && c.after === "done")), "電話の記録の変更履歴 (変更前・変更後)");
  r = await act(staff, () => A.recordInspectionCall(form({ callId: call1().id, result: "x" })));
  ok(r.err && /結果/.test(r.err), "決まった結果だけ");

  // 点検の予定 (予定表と同じ処理)
  const bookForm = (x = {}) =>
    form({ inspectionCall: call1().id, kind: "inspection", customerId: "c_insp_1", storeId: mgr.storeId, locationMode: "follow", back: `/inspections/${call1().id}#book`, returnTo: `/inspections/${call1().id}`, title: "点検 一郎 様 点検", date: "2026-11-20", slot: "am", inspectionBy: staff.id, memo: "網戸の動きが悪い", ...x });
  r = await act(staff, () => SA.createScheduleEvent(bookForm({ kind: "survey" })));
  ok(r.err && /点検の予定/.test(r.err), "点検の行からは点検の予定だけ");
  r = await act(otherStaff ?? hq, () => SA.createScheduleEvent(bookForm()));
  ok(otherStaff ? r.err && /権限/.test(r.err) : true, "ほかの店舗の社員は点検の行から予定を入れられない");
  r = await act(staff, () => SA.createScheduleEvent(bookForm({ repeat: "weekly", repeatUntil: "2026-12-31" })));
  const ev = db().schedule.find((e) => e.id === call1().eventId);
  ok(r.msg && /点検電話の記録に結び付けました/.test(r.msg) && r.path === `/inspections/${call1().id}`, "予定表と同じ処理で登録し、点検電話の画面に戻る");
  eq([ev?.kind, ev?.inspectionBy, ev?.customerId, ev?.storeId, ev?.date, db().schedule.filter((e) => e.inspectionBy === staff.id && e.customerId === "c_insp_1").length], ["inspection", staff.id, "c_insp_1", mgr.storeId, "2026-11-20", 1], "点検の予定 (点検の電話をした人・お客様・店舗。繰り返しにしない)");
  eq([call1().lastResult, call1().attempts.length, call1().attempts.at(-1).result], ["inspection", 2, "inspection"], "同じ日に同じ人が「つながった」と記録した電話を「点検につながった」に直す (電話件数を増やさない)");
  r = await act(staff, () => SA.createScheduleEvent(bookForm({ date: "2026-12-20" })));
  ok(r.err && /すでに入っています/.test(r.err), "点検の予定を二重に入れない");
  const ym = "2026-12";
  const users = db().users.filter((u) => u.active);
  const inc = () => IM.monthIncentives(db(), ym, users, "2026-12-11").persons.get(staff.id)?.items.find((i) => i.key === "inspection");
  const rule = (await imp("lib/hr/timecard.ts")).attendanceSettings(db()).incentives.inspection;
  eq([rule.enabled, rule.period], [true, "prev_month"], "点検のインセンティブの初期設定 (前月の 1 日〜末日)");
  eq(inc()?.yen, rule.yen, "伺った点検は電話をした人のインセンティブ (勤務表の月の前月の点検 1 件)");

  // 伺えなかった
  r = await act(staff, () => A.recordInspectionVisit(form({ callId: call1().id, result: "missed" })));
  ok(r.msg && call1().visit?.result === "missed", "伺えなかったを記録できる");
  eq(inc(), undefined, "伺えなかった点検はインセンティブに数えない");
  eq(Object.fromEntries(IM.inspectionCounts(db(), "2026-11-01", "2026-11-30", "2026-12-11")).hasOwnProperty(staff.id), false, "勤怠のインセンティブの件数からも外れる");
  r = await act(staff, () => A.recordInspectionVisit(form({ callId: call1().id, result: "done" })));
  ok(r.msg && call1().visit?.result === "done" && IM.inspectionCounts(db(), "2026-11-01", "2026-11-30", "2026-12-11").get(staff.id) === 1, "伺ったに戻すと数える");

  // 問い合わせにつなげる
  r = await act(staff, () => A.createInquiryFromInspection(form({ callId: call1().id, summary: "網戸の張替え", category: "amido" })));
  const inq = db().inquiries.find((i) => i.id === call1().inquiryId);
  eq([r.path?.startsWith("/inquiries/"), inq?.media, inq?.channel, inq?.customerId, inq?.storeId, inq?.sourceRef], [true, "teleapo", "phone", "c_insp_1", mgr.storeId, `inspection:${call1().id}`], "問い合わせ (媒体 = テレアポ・入口 = 電話) を登録して結び付ける");
  r = await act(staff, () => A.linkInspectionCase(form({ callId: call1().id, record: `order:o_c_insp_3` })));
  ok(r.err && /受注が見つかりません/.test(r.err), "ほかのお客様の受注は結び付けない");
  r = await act(staff, () => A.linkInspectionCase(form({ callId: call1().id, record: `order:o_c_insp_1` })));
  ok(r.msg && call1().orderId === "o_c_insp_1", "このお客様の受注を結び付ける");

  // 対象外・メモ・担当
  const call2 = () => db().inspectionCalls.find((c) => c.customerId === "c_insp_2");
  r = await act(staff, () => A.setInspectionCallState(form({ callId: call2().id, op: "exclude" })));
  ok(r.err && /理由/.test(r.err), "対象外は理由が必要");
  r = await act(staff, () => A.setInspectionCallState(form({ callId: call2().id, op: "exclude", reason: "転居された" })));
  eq([call2().status, call2().excludedReason], ["excluded", "転居された"], "対象外にする");
  r = await act(staff, () => A.setInspectionCallState(form({ callId: call2().id, op: "include" })));
  eq(call2().status, "todo", "対象に戻す");
  r = await act(staff, () => A.assignInspectionCallers(form({ assigneeId: staff.id }, { callIds: [call2().id] })));
  ok(r.err && /店長・本部スタッフ・管理者/.test(r.err), "店舗スタッフは担当を決められない");
  r = await act(mgr, () => A.assignInspectionCallers(form({ assigneeId: otherStaff?.id ?? staff.id }, { callIds: [call2().id] })));
  ok(r.msg && call2().assigneeId === (otherStaff?.id ?? staff.id), "店長は自店舗の行の担当を決める");
  if (otherStaff) {
    r = await act(otherStaff, () => A.recordInspectionCall(form({ callId: call2().id, result: "voicemail" })));
    ok(r.msg && call2().lastResult === "voicemail", "担当に割り振られた社員はほかの店舗の行も記録できる");
  }
  r = await act(mgr, () => A.removeInspectionAttempt(form({ callId: call2().id, attemptId: call2().attempts[0]?.id ?? "x" })));
  ok(!otherStaff || (r.msg && call2().attempts.length === 0 && call2().status === "todo"), "店長はほかの人の記録を取り消せる");

  // 回の削除 (記録のある回は不可)
  r = await act(hq, () => A.removeInspectionCampaign(form({ id: camp.id })));
  ok(r.err && /削除できません/.test(r.err), "電話の記録のある回は削除できない");

  // 以前のリストの取込 (確かめる → 取り込む)
  await act(hq, () => A.saveInspectionCampaign(form({ name: "取込の回", salesFrom: "2020-01-01", salesTo: "2020-12-31" })));
  const camp2 = M.readCampaigns(db()).find((c) => c.name === "取込の回");
  const xbuf = XW.writeXlsx([{ name: "原本", rows: [["得意先名", "住所", "最新売上年月日", "ＴＥＬ－ＮＯ", "携帯電話"], ["点検 一郎", "熊本県合志市須屋9-9", "2020/5/1", "096-700-0001", ""], ["新しい 人", "合志市", "2020/6/1", "096-800-0009", "090-8000-0009"]] }]);
  const fileForm = (x) => {
    const fd = form({ campaignId: camp2.id, storeId: mgr.storeId, ...x });
    fd.set("file", new File([xbuf], "リスト.xlsx"));
    return fd;
  };
  let res = (await act(mgr, () => A.importInspectionList(fileForm({ mode: "preview" })))).value;
  eq([res.ok, res.preview?.total, res.preview?.matched], [true, 2, 1], "確かめる (件数・結び付いたお客様。何も書かない)");
  ok(!db().inspectionCalls.some((c) => c.campaignId === camp2.id), "確かめるだけでは書かない");
  res = (await act(mgr, () => A.importInspectionList(fileForm({ mode: "apply", expected: 3 })))).value;
  ok(!res.ok && /件数が変わりました/.test(res.error ?? ""), "確かめた件数と違えば取り込まない");
  res = (await act(mgr, () => A.importInspectionList(fileForm({ mode: "apply", expected: 2 })))).value;
  const imported = db().inspectionCalls.filter((c) => c.campaignId === camp2.id);
  eq([res.ok, imported.length, imported.every((c) => c.storeId === mgr.storeId && c.source === "import"), imported.some((c) => c.customerId === "c_insp_1")], [true, 2, true, true], "店長は自店舗の一覧として取り込む");
  res = (await act(staff, () => A.importInspectionList(fileForm({ mode: "preview" })))).value;
  ok(!res.ok && /権限/.test(res.error ?? ""), "店舗スタッフは取り込めない");

  // 案内の文
  r = await act(mgr, () => A.saveInspectionGuide(form({ talk: "x" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "案内の文は本部・管理者");
  r = await act(hq, () => A.saveInspectionGuide(form({ talk: "明るく話す", voicemail: "", rules: "", concerns: "" })));
  const g = M.readInspectionGuide(db());
  eq([g.talk, g.voicemail === M.DEFAULT_INSPECTION_GUIDE.voicemail, g.custom], ["明るく話す", true, true], "案内の文を保存 (空欄は初めの内容)");

  // 画面の絞り込み
  const VW = await imp("lib/inspections/view.ts");
  const sc = VW.inspectionScope(db(), staff, { campaign: camp.id }, "2026-12-11");
  ok(sc.calls.every((c) => c.storeId === staff.storeId || c.assigneeId === staff.id) && sc.store === staff.storeId, "店舗スタッフの一覧は自店舗 (と担当の行)");
  const sh = VW.inspectionScope(db(), hq, { campaign: camp.id }, "2026-12-11");
  ok(sh.store === "all" && sh.calls.length > sc.calls.length, "本部はすべての店舗");
  eq(VW.filterCalls(sh.calls, { filter: "all", q: "700-0003" }).map((c) => c.customerId), ["c_insp_3"], "電話番号で探す");
  eq(VW.filterCalls(sh.calls, { filter: "booked" }).map((c) => c.customerId), ["c_insp_1"], "点検・受注の行");

  /* ================================================================== */
  section("8. Excel・CSV の書き出し");
  const stats = S.inspectionStats(sh.calls, db().schedule, "2026-12-11");
  const names = { store: (id) => id, user: (id) => db().users.find((u) => u.id === id)?.name ?? "-", phones: (c) => T.phonesOfCall(db(), c), eventDate: (c) => db().schedule.find((e) => e.id === c.eventId)?.date };
  const sheets = X.inspectionSheets(camp, sh.calls, stats, names, "2026-12-11", {});
  eq(sheets.map((s) => s.name), ["電話の一覧", "店舗別", "担当者別", "日ごと"], "シート = 電話の一覧・店舗別・担当者別・日ごと");
  const back = XR.readXlsx(XW.writeXlsx(sheets));
  const head = [...back[0].rows.get(4).values()];
  eq(head.slice(0, 4), ["店舗", "得意先名", "住所", "郵便番号"], "電話の一覧は過去の点検リストと同じ並び");
  const row1 = X.callListRow(call1(), names);
  eq([row1[1], row1[8], row1[11], row1[13], row1[14]], ["点検 一郎", "済み", "点検につながった", "2026/11/20", "伺った"], "一覧の行 (状態・反応・点検の予定・伺った)");
  const totalRow = sheets[1].rows.at(-1);
  eq([totalRow[0].v, totalRow[1].v], ["合計", stats.total.calls], "店舗別の合計の行 = 画面の集計");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
