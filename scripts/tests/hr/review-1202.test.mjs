/**
 * 2026-12-02 の点検で直した勤怠・休暇の不具合のテスト
 *   node scripts/tests/hr/review-1202.test.mjs   (npm run test:hr)
 * 1. 先に出した休日出勤の申請 (予定の時刻) の承認を取り消しても、その日に本人が押した打刻を消さない
 * 2. 当日の朝に出した休日出勤の申請の、まだ来ていない時刻は打刻にしない (本当の退勤が「打刻済み」と断られていた)
 * 3. キャスタイムの 1 年ずつの残数の CSV: 繰越分の表にだけいる社員の時点は、当年度分の表の期間の終わり (1 年早くしない)
 * データは一時フォルダーのサンプルデータだけ (harness.mjs)
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const T = await imp("lib/hr/timecard.ts");
const TA = await imp("lib/hr/timecard-apply.ts");
const F = await imp("lib/format.ts");
const L = await imp("lib/hr/leave.ts");
const LA = await imp("lib/hr/apply.ts");
const LI = await imp("lib/hr/leave-import.ts");
const LB = await imp("lib/hr/leave-import-batch.ts");

const db = store.getDb();
for (const k of ["attendanceDays", "attendanceRequests", "attendanceMonths", "attendanceLines", "leaveRequests", "leaveGrants", "holidayWorks"]) db[k] = [];
const today = F.toDateKey(new Date());
const tomorrow = L.shiftDays(today, 1);
// 今日と明日を休業日にする (休日出勤の申請ができる日)
db.holidays = [{ id: "h_t1", date: today, name: "休業日" }, { id: "h_t2", date: tomorrow, name: "休業日" }];
const mgr = db.users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const staff = db.users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const rec = (userId, date) => db.attendanceDays.find((x) => x.id === T.dayRecordId(userId, date));
const hm = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 5) : undefined);

section("1. 先に出した休日出勤 (明日) を承認 → その日に打刻 → 承認を取り消す");
{
  const r = TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: tomorrow, slot: "day", clockIn: "08:00", clockOut: "17:20", reason: "予定" }, today);
  TA.decideAttendanceRequest(db, mgr, r.request.id, "approved", "");
  ok(!rec(staff.id, tomorrow)?.clockIn, "承認では予定の時刻を打刻にしない");
  const at = (t) => new Date(`${tomorrow}T${t}:00`);
  TA.stamp(db, staff, "in", at("08:05"));
  TA.stamp(db, staff, "out", at("18:30"));
  TA.cancelAttendanceRequest(db, mgr, r.request.id, "振休の日を変える");
  const d = rec(staff.id, tomorrow);
  eq([hm(d?.clockIn), hm(d?.clockOut)], ["08:05", "18:30"], "取り消しても本人の打刻 (08:05・18:30) は残る");
  ok(!d.log.some((l) => l.kind === "clear"), "打刻を消した記録 (clear) を作らない");
}

section("2. 当日の休日出勤の申請: 過ぎた時刻は打刻にし、まだ来ていない時刻は打刻にしない");
{
  db.attendanceDays = db.attendanceDays.filter((x) => x.date !== today);
  // 00:00 はいつも過ぎている・23:59 はまだ来ていない (23:59 ちょうどに実行したときだけ違う)
  const r = TA.createAttendanceRequest(db, mgr, { userId: staff.id, kind: "holiday_work", date: today, slot: "day", clockIn: "00:00", clockOut: "23:59", reason: "当日の休日出勤" }, today);
  ok(r.approved, "店長の代わりの申請はそのまま承認");
  const d = rec(staff.id, today);
  eq(hm(d?.clockIn), "00:00", "過ぎた時刻 (出勤 00:00) は打刻にする");
  ok(!d?.clockOut, "まだ来ていない時刻 (退勤 23:59) は打刻にしない");
  let refused = "";
  try {
    TA.stamp(db, staff, "out", new Date());
  } catch (e) {
    refused = String(e?.message);
  }
  ok(!refused, `本人がいま退勤を押せる${refused ? ` (断られた: ${refused})` : ""}`);
  TA.cancelAttendanceRequest(db, mgr, r.request.id, "取消し");
  const after = rec(staff.id, today);
  ok(!after?.clockIn, "承認で入れた出勤 (00:00) は取消しで戻す");
  ok(Boolean(after?.clockOut), "本人が押した退勤は取消しで消さない");
}

section("3. キャスタイムの残数の CSV (1 年ずつ 2 つ): 繰越分の表にだけいる社員");
{
  const hq = db.users.find((u) => u.active && u.role === "hq_staff");
  const [a, w] = db.users.filter((u) => u.active && !u.signupStatus && u.role !== "admin").slice(0, 2);
  await store.mutate((d) => {
    LA.saveProfile(d, hq, a.id, { hiredOn: "2020-06-21" });
    LA.saveProfile(d, hq, w.id, { hiredOn: "2015-06-21" });
  });
  const csv = (from, to, rows) => [`${from}~${to}に付与された残数`, "ユーザー名,有休残り日数,独自休暇残り日数", ...rows].join("\r\n");
  const cur = { name: "当年度.csv", rows: LB.rowsOfText(csv("2030-12-22", "2031-12-21", [`${a.name},15.0,0.0`])) };
  const prev = { name: "繰越.csv", rows: LB.rowsOfText(csv("2029-12-22", "2030-12-21", [`${a.name},10.0,0.0`, `${w.name},5.0,0.0`])) };
  const plan = LI.planLeaveImport(store.getDb(), [prev, cur], "2032-01-10");
  const bw = plan.balances.find((b) => b.user?.id === w.id);
  const ba = plan.balances.find((b) => b.user?.id === a.id);
  eq(bw?.opening?.asOf, "2031-12-21", "繰越分の表にだけいる社員の時点 = 当年度分の表の期間の終わり");
  eq(bw?.opening?.asOf, ba?.opening?.asOf, "両方の表にいる社員と同じ時点");
}

summary();
