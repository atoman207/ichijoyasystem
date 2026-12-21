/**
 * 勤怠の運用の確認の期間と、期間の終わりの記録の消去・打刻端末からの申請の印 (お客様のご要望 2026-12-10「■7」)
 *   node scripts/tests/hr/trial-1210.test.mjs   (npm run test:hr)
 * 1. 期間の設定・お知らせ・消去する時 (日本時間の翌日 0:00)
 * 2. 消すもの: 期間までの打刻・期間中に出した申請・休暇 (引き継いだ休暇は残す)・休日出勤 (振休の残 opening は残す)・承認で入れた予定・下書きの勤務表
 *    残すもの: 有給の付与・取り込んだ / 確定した勤務表・期間のあとの記録・ほかの予定。1 回だけ
 * 3. 打刻端末からの申請の印 (10 分・端末・パスワードの指紋・書き換え)
 * 4. 打刻端末からの申請と同じ処理 (createLeave・createAttendanceRequest) で、承認で予定表・勤務表に反映し、消去で一緒に消える
 * データは一時フォルダーのサンプルデータだけ (harness.mjs)
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const TR = await imp("lib/hr/trial-reset.ts");
const TK = await imp("lib/hr/punch-apply-token.ts");
const T = await imp("lib/hr/timecard.ts");
const TA = await imp("lib/hr/timecard-apply.ts");
const LA = await imp("lib/hr/apply.ts");
const L = await imp("lib/hr/leave.ts");

const db = store.getDb();
for (const k of ["attendanceDays", "attendanceRequests", "attendanceMonths", "attendanceLines", "leaveRequests", "leaveGrants", "holidayWorks"]) db[k] = [];
db.settings = db.settings.filter((s) => s.id !== TR.ATTENDANCE_TRIAL_ID);
const mgr = db.users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const staff = db.users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const now0 = "2026-12-10T03:00:00.000Z";

section("1. 期間の設定・お知らせ・消去する時");
{
  ok(!TR.trialConfig(db), "決めるまでは期間なし");
  ok(!TR.trialNotice(db, "2026-12-10"), "決めるまでお知らせを出さない");
  ok(!TR.trialDue(db, new Date("2026-12-25T00:00:00+09:00")), "決めるまで消さない");
  TR.armTrial(db, "2026-12-20", "system", now0);
  eq(TR.trialCutoff("2026-12-20"), "2026-12-20T15:00:00.000Z", "消す時 = 12/21 0:00 (日本時間)");
  eq(TR.trialNotice(db, "2026-12-20"), { until: "2026-12-20", startsOn: "2026-12-21" }, "12/20 はお知らせを出す");
  ok(!TR.trialNotice(db, "2026-12-21"), "12/21 はお知らせを出さない");
  ok(!TR.trialDue(db, new Date("2026-12-20T23:59:59+09:00")), "12/20 23:59 はまだ消さない");
  ok(TR.trialDue(db, new Date("2026-12-21T00:00:00+09:00")), "12/21 0:00 から消す");
}

section("2. 消すもの・残すもの");
{
  const at = (d, t) => new Date(`${d}T${t}:00+09:00`);
  // 期間中の打刻 (12/18) と、期間のあとの打刻 (12/21)
  T.attendanceSettings(db);
  TA.stamp(db, staff, "in", at("2026-12-18", "08:00"));
  TA.stamp(db, staff, "out", at("2026-12-18", "17:30"));
  db.attendanceDays.push({ id: T.dayRecordId(staff.id, "2026-12-21"), userId: staff.id, storeId: staff.storeId, date: "2026-12-21", clockIn: at("2026-12-21", "08:00").toISOString(), log: [], createdAt: "2026-12-20T23:00:00.000Z", updatedAt: "2026-12-20T23:00:00.000Z" });
  // 期間中に出した申請 (先の日付の休暇も)・期間のあとの申請
  const req = (id, requestedAt, extra = {}) => ({ id, number: id, userId: staff.id, storeId: staff.storeId, kind: "correction", date: "2026-12-18", clockIn: "08:00", reason: "r", status: "pending", requestedBy: staff.id, requestedAt, updatedAt: requestedAt, ...extra });
  db.attendanceRequests.push(req("atr_trial", "2026-12-18T01:00:00.000Z", { eventId: "ev_hw_trial" }), req("atr_after", "2026-12-20T15:30:00.000Z"));
  const lv = (id, requestedAt, extra = {}) => ({ id, number: id, userId: staff.id, storeId: staff.storeId, leaveType: "paid", date: "2026-12-26", slot: "day", dates: ["2026-12-26"], days: 1, status: "approved", requestedBy: staff.id, requestedAt, updatedAt: requestedAt, ...extra });
  db.leaveRequests.push(lv("lv_trial", "2026-12-15T01:00:00.000Z", { eventId: "ev_lv_trial" }), lv("lv_import", "2026-12-20T10:00:00.000Z", { source: "import", eventId: "ev_lv_import" }), lv("lv_after", "2026-12-21T01:00:00.000Z"));
  db.schedule.push(
    { id: "ev_hw_trial", kind: "other", title: "休日出勤", storeId: staff.storeId, date: "2026-12-19", assigneeIds: [staff.id], createdBy: staff.id, createdAt: now0 },
    { id: "ev_lv_trial", kind: "leave", title: "休暇", storeId: staff.storeId, date: "2026-12-26", assigneeIds: [staff.id], createdBy: staff.id, createdAt: now0 },
    { id: "ev_lv_import", kind: "leave", title: "休暇", storeId: staff.storeId, date: "2026-12-26", assigneeIds: [staff.id], createdBy: staff.id, createdAt: now0 },
    { id: "ev_other", kind: "visit", title: "お客様の訪問", storeId: staff.storeId, date: "2026-12-19", assigneeIds: [staff.id], createdBy: staff.id, createdAt: now0 },
  );
  db.holidayWorks.push(
    { id: "hw_trial", userId: staff.id, storeId: staff.storeId, kind: "work", date: "2026-12-13", slot: "day", days: 1, createdBy: mgr.id, createdAt: "2026-12-13T09:00:00.000Z" },
    { id: "hw_opening", userId: staff.id, storeId: staff.storeId, kind: "opening", date: "2026-12-20", slot: "day", days: 2, createdBy: mgr.id, createdAt: "2026-12-20T09:00:00.000Z" },
  );
  db.leaveGrants.push({ id: "lg_open", userId: staff.id, kind: "opening", grantDate: "2026-12-20", baseDate: "2026-04-01", expiresOn: "2028-03-31", days: 12, createdBy: mgr.id, createdAt: "2026-12-20T09:00:00.000Z" });
  const month = (id, ym, extra = {}) => ({ id, yearMonth: ym, status: "draft", createdBy: "system", createdAt: now0, updatedBy: "system", updatedAt: now0, ...extra });
  db.attendanceMonths.push(month("am_trial", "2026-12"), month("am_import", "2026-11", { status: "final", sourceLabel: "令和8年度.xlsx" }), month("am_next", "2027-01"));
  db.attendanceLines.push({ id: "al_trial", monthId: "am_trial", kind: "staff", sort: 1 }, { id: "al_import", monthId: "am_import", kind: "staff", sort: 1 });

  const plan = TR.planTrialReset(db, "2026-12-20");
  eq(TR.planCounts(plan), { attendanceDays: 1, attendanceRequests: 1, leaveRequests: 1, holidayWorks: 1, events: 2, months: 1, lines: 1 }, "消す件数");
  eq(plan.keep.leaveImports, 1, "引き継いだ休暇は残す");
  const counts = TR.applyTrialReset(db, plan, "system", "2026-12-20T15:00:05.000Z", "imports/attendance-trial/x.json");
  eq(counts.attendanceDays, 1, "期間までの打刻を消した");
  ok(!db.attendanceDays.some((d) => d.date === "2026-12-18"), "12/18 の打刻はない");
  ok(db.attendanceDays.some((d) => d.date === "2026-12-21"), "12/21 の打刻は残る");
  eq(db.attendanceRequests.map((r) => r.id), ["atr_after"], "期間のあとに出した申請だけ残る");
  eq(db.leaveRequests.map((r) => r.id).sort(), ["lv_after", "lv_import"], "期間中に出した休暇 (先の日付も) は消え、引き継いだ休暇と期間のあとの休暇は残る");
  eq(db.holidayWorks.map((w) => w.id), ["hw_opening"], "休日出勤は消え、振休の残 (opening) は残る");
  eq(db.leaveGrants.map((g) => g.id), ["lg_open"], "有給の付与 (移行した残日数) は残る");
  ok(!db.schedule.some((e) => e.id === "ev_hw_trial" || e.id === "ev_lv_trial"), "承認で入れた予定 (休日出勤・休暇) を消した");
  ok(db.schedule.some((e) => e.id === "ev_lv_import") && db.schedule.some((e) => e.id === "ev_other"), "引き継いだ休暇の予定・ほかの予定は残る");
  eq(db.attendanceMonths.map((m) => m.id).sort(), ["am_import", "am_next"], "下書きの 12 月分 (11/21〜12/20) は消え、取り込んだ表・期間のあとの月は残る");
  eq(db.attendanceLines.map((l) => l.id), ["al_import"], "消した勤務表の行も消す");
  const cfg = TR.trialConfig(db);
  ok(Boolean(cfg.doneAt) && cfg.result.backupKey === "imports/attendance-trial/x.json", "済みの印と控えの場所を残す");
  ok(!TR.trialDue(db, new Date("2026-12-22T00:00:00+09:00")), "2 回目は消さない");
  ok(!TR.trialNotice(db, "2026-12-15"), "消したあとはお知らせを出さない");
  let refused = "";
  try {
    TR.armTrial(db, "2026-12-27", "system", now0);
  } catch (e) {
    refused = String(e?.message);
  }
  ok(refused.includes("消去済み"), "消したあとは期間を変えない");
}

section("3. 打刻端末からの申請の印");
{
  const t0 = Date.parse("2026-12-10T03:00:00Z");
  const print = TK.passwordPrint({ passwordHash: "scrypt$a" });
  const tok = TK.createApplyToken(staff.id, "pd_1", print, t0);
  eq(TK.readApplyToken(tok, t0 + 60_000), { userId: staff.id, deviceId: "pd_1", print }, "10 分のうちは読める");
  ok(!TK.readApplyToken(tok, t0 + 11 * 60_000), "10 分を過ぎたら使えない");
  ok(!TK.readApplyToken(tok.replace(staff.id, mgr.id), t0), "社員を書き換えたら使えない");
  ok(!TK.readApplyToken(tok.replace("pd_1", "pd_2"), t0), "端末を書き換えたら使えない");
  ok(print !== TK.passwordPrint({ passwordHash: "scrypt$b" }), "パスワードを変えると指紋が変わる (前の印は使えない)");
  ok(!TK.readApplyToken("", t0) && !TK.readApplyToken("a~b~c~d~e", t0), "形の違う印は使えない");
}

section("4. 打刻端末からの申請と同じ処理: 承認で予定表・勤務表に反映");
{
  for (const k of ["attendanceDays", "attendanceRequests", "leaveRequests", "holidayWorks"]) db[k] = [];
  db.settings = db.settings.filter((s) => s.id !== TR.ATTENDANCE_TRIAL_ID);
  const today = "2026-12-10";
  // 有給: 付与 → 本人の申請 (承認待ち) → 店長の承認で予定表に「休暇」
  db.leaveGrants.push({ id: "lg_t", userId: staff.id, kind: "grant", grantDate: "2026-10-01", baseDate: "2026-10-01", expiresOn: "2028-09-30", days: 10, createdBy: mgr.id, createdAt: "2026-10-01T00:00:00.000Z" });
  const r = LA.createLeave(db, staff, { userId: staff.id, leaveType: "paid", date: "2026-12-15", slot: "day" }, today);
  ok(!r.approved, "本人の有給の申請は承認待ち");
  const d = LA.decideLeave(db, mgr, r.request.id, "approved", "", today);
  ok(Boolean(d.request.eventId) && db.schedule.some((e) => e.id === d.request.eventId && e.kind === "leave"), "承認で予定表に「休暇」");
  // 打刻修正: 承認で打刻が直る (勤務表は打刻から計算)
  const fix = TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "correction", date: "2026-12-09", clockIn: "08:10", clockOut: "17:40", reason: "打刻を忘れた" }, today);
  TA.decideAttendanceRequest(db, mgr, fix.request.id, "approved", "");
  const rec = db.attendanceDays.find((x) => x.id === T.dayRecordId(staff.id, "2026-12-09"));
  eq([new Date(rec.clockIn).toTimeString().slice(0, 5), new Date(rec.clockOut).toTimeString().slice(0, 5)], ["08:10", "17:40"], "承認で打刻を直す (遅刻・早退・残業は直した打刻から計算)");
  // 確認の期間を決めて消すと、この申請と予定も一緒に消える (申請の日時は今の時刻になるため、期間中の 12/10 にそろえる)
  for (const x of [r.request, fix.request]) x.requestedAt = "2026-12-10T01:00:00.000Z";
  TR.armTrial(db, "2026-12-20", "system", now0);
  const plan = TR.planTrialReset(db, "2026-12-20");
  ok(plan.leaves.some((x) => x.id === r.request.id) && plan.events.some((e) => e.id === d.request.eventId), "期間中の休暇の申請と予定表の「休暇」は消去の対象");
  ok(L.paidBalance(db, staff.id, today).remaining === 9, "消す前は有給の残 9 日");
  TR.applyTrialReset(db, plan, "system", "2026-12-20T15:00:01.000Z");
  ok(L.paidBalance(db, staff.id, today).remaining === 10, "消したあとは付与どおり 10 日 (移行した残日数に戻る)");
}

summary();
