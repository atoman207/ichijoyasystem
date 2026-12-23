// 実行: npm run test:hr (または node scripts/tests/hr/rules-1201.test.mjs)
// お客様のご要望 2026-12-01: ■5 打刻端末・全員の出退勤 / ■6 自動作成・保管 / ■7 振休の前取り (申請から) / ■9 固定残業 / ■10 変則勤務 / ■4 キャスタイムからの引き継ぎ
// 2031 年の日付だけを使う (サンプルデータ)
import { imp, ok, eq, throws, section, summary } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const T = await imp("lib/hr/timecard.ts");
const TA = await imp("lib/hr/timecard-apply.ts");
const SP = await imp("lib/hr/special-shift.ts");
const D = await imp("lib/hr/devices.ts");
const PB = await imp("lib/hr/punch-board.ts");
const B = await imp("lib/hr/attendance-build.ts");
const AUTO = await imp("lib/hr/attendance-auto.ts");
const L = await imp("lib/hr/leave.ts");
const LA = await imp("lib/hr/apply.ts");
const LI = await imp("lib/hr/leave-import.ts");
const LB = await imp("lib/hr/leave-import-batch.ts");
const P = await imp("lib/auth/permissions.ts");
const SCHEMA = await imp("lib/db/schema.ts");
const XW = await imp("lib/xlsx-write.ts");
const PL = await imp("lib/hr/punch-log.ts");

const db = store.getDb();
for (const k of ["attendanceDays", "attendanceRequests", "attendanceMonths", "attendanceLines", "leaveRequests", "leaveGrants", "holidayWorks"]) db[k] = [];
db.schedule = db.schedule.filter((e) => e.date < "2031-01-01");
db.holidays = [];
db.settings = db.settings.filter((s) => !s.id.startsWith("attendance_") && s.id !== L.HR_SETTINGS_ID);
const setAtt = (v) => {
  db.settings = db.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID);
  db.settings.push({ id: T.ATTENDANCE_SETTINGS_ID, value: { startDate: "2031-01-21", ...v }, updatedAt: "2031-01-01T00:00:00Z" });
};
setAtt({});
const pick = (f, msg) => {
  const u = db.users.find(f);
  if (!u) throw new Error(`サンプルデータに ${msg} がいません`);
  return u;
};
const admin = pick((u) => u.active && u.role === "admin", "管理者");
const hq = pick((u) => u.active && u.role === "hq_staff", "本部スタッフ");
const mgrK = pick((u) => u.active && u.role === "store_manager" && u.storeId === "koshi", "合志店の店長");
const staff = pick((u) => u.active && u.role === "store_staff" && u.storeId === "koshi", "合志店の社員");
const chuo = pick((u) => u.active && u.role === "store_staff" && u.storeId === "chuo", "中央店の社員");
const punchDay = (u, date, i, o) => {
  db.attendanceDays = db.attendanceDays.filter((r) => r.id !== T.dayRecordId(u.id, date));
  db.attendanceDays.push({ id: T.dayRecordId(u.id, date), userId: u.id, storeId: u.storeId, date, clockIn: i ? T.isoOnDay(date, T.toMin(i)) : undefined, clockOut: o ? T.isoOnDay(date, T.toMin(o)) : undefined, log: [], createdAt: "", updatedAt: "2031-02-01T00:00:00.000Z" });
};
const day = (u, date, today = "2031-03-25") => T.periodSummary(db, u, date, date, today).days[0];
const setSpecial = (items) => {
  db.settings = db.settings.filter((s) => s.id !== SP.SPECIAL_SHIFT_ID);
  db.settings.push({ id: SP.SPECIAL_SHIFT_ID, value: { items }, updatedAt: "2031-01-01T00:00:00Z" });
};

section("■10 変則勤務 (イベント 2 日間の例)");
{
  const BR = [{ start: "12:00", end: "13:00" }];
  // 2031-02-06 (木)・02-07 (金)
  punchDay(staff, "2031-02-06", "08:00", "16:30");
  punchDay(staff, "2031-02-07", "08:50", "17:00");
  let d1 = day(staff, "2031-02-06");
  let d2 = day(staff, "2031-02-07");
  ok(d1.earlyMin > 0 && d2.lateMin > 0 && d2.earlyMin > 0, "通常のシフト (8:00〜17:20) のままなら早退・遅刻になる");
  setSpecial([
    { id: "sp1", name: "冬の感謝祭", date: "2031-02-06", start: "08:00", end: "16:30", breaks: BR, userIds: [staff.id], createdBy: admin.id, createdAt: "" },
    { id: "sp2", name: "冬の感謝祭", date: "2031-02-07", start: "09:00", end: "17:00", breaks: BR, userIds: [staff.id, chuo.id], createdBy: admin.id, createdAt: "" },
  ]);
  d1 = day(staff, "2031-02-06");
  d2 = day(staff, "2031-02-07");
  eq([d1.attended, d1.lateMin, d1.earlyMin, d1.outsideMin, d1.workedMin], [true, 0, 0, 0, 7.5 * 60], "1 日目 8:00〜16:30: 1 日の出勤・遅刻早退なし・実働 7:30");
  eq([d2.attended, d2.lateMin, d2.earlyMin, d2.outsideMin], [true, 0, 0, 0], "2 日目 9 時前に出勤・17:00 退勤: 遅刻・早退なし");
  eq([d2.inMin, d2.outMin], [T.toMin("08:50"), T.toMin("17:00")], "実際の打刻の時刻はそのまま");
  eq(d1.special?.name, "冬の感謝祭", "勤務表に変則勤務の名前");
  punchDay(staff, "2031-02-07", "08:50", "18:10");
  eq(day(staff, "2031-02-07").outsideMin, 70, "決めた終業より後は残業 (17:00 → 18:10 = 1:10)");
  punchDay(staff, "2031-02-07", "09:20", "17:00");
  eq(day(staff, "2031-02-07").lateMin, 20, "決めた始業より遅ければ遅刻");
  eq(day(chuo, "2031-02-06").special, undefined, "対象でない社員は通常のシフト");
  eq(T.shiftOn(db, T.attendanceSettings(db), staff, "2031-02-06").end, "16:30", "その日のシフト (申請・予定表で使う)");
  eq(T.periodSummary(db, staff, "2031-02-06", "2031-02-07", "2031-03-25").specialShiftDays, 2, "変則勤務の日数を記録");
  eq(SP.specialShifts({ settings: [{ id: SP.SPECIAL_SHIFT_ID, value: { items: [{ id: "x", date: "2031-02-06", start: "17:00", end: "09:00", userIds: ["a"] }, { id: "y", date: "bad" }] } }] }).length, 0, "壊れた値は使わない");
  // 休日 (日曜) のイベント + 休日出勤
  setSpecial([{ id: "sp3", name: "日曜のイベント", date: "2031-02-09", start: "09:00", end: "16:00", breaks: BR, userIds: [staff.id], createdBy: admin.id, createdAt: "" }]);
  LA.addHolidayWork(db, mgrK, { userId: staff.id, date: "2031-02-09", slot: "day" }, { today: "2031-02-10" });
  punchDay(staff, "2031-02-09", "09:00", "16:30");
  const d3 = day(staff, "2031-02-09");
  eq([d3.attended, d3.outsideMin], [true, 30], "休日出勤の日も、変則勤務の時間を基準に残業を計算");
  ok(P.canManageSpecialShift(mgrK, staff) && !P.canManageSpecialShift(mgrK, chuo) && P.canManageSpecialShift(hq, chuo) && !P.canUseSpecialShift(staff), "登録は 店長 = 自店舗・本部 = 全員 (一般社員は不可)");
  db.holidayWorks = [];
  db.attendanceDays = [];
  setSpecial([]);
}

section("■9 固定残業 (社員ごと・適用する/しない・適用開始日・超過分の自動計算)");
{
  // 2 月分 = 1/21〜2/20。平日 (日曜以外) に 1 日 1:30 の残業を 24 日 = 36:00
  const dates = T.datesBetween("2031-01-21", "2031-02-20").filter((d) => T.weekdayOf(d) !== 0).slice(0, 24);
  for (const d of dates) punchDay(staff, d, "08:00", "18:50");
  const sum = (u = staff) => T.periodSummary(db, u, "2031-01-21", "2031-02-20", "2031-03-25");
  eq([sum().targetMin / 60, sum().fixedMin / 60, sum().overtimeMin / 60], [36, 30, 6], "実際の残業 36 時間・固定残業 30 時間 (職人の既定) → 超過 6 時間");
  setAtt({ profiles: { [staff.id]: { fixedHistory: [{ from: "2031-01-21", on: true, hours: 25 }] } } });
  eq([sum().fixedMin / 60, sum().overtimeMin / 60, sum().fixed.from], [25, 11, "2031-01-21"], "社員ごとの時間 (25 時間) と適用開始日");
  setAtt({ profiles: { [staff.id]: { fixedHistory: [{ from: "2031-01-21", on: true, hours: 25 }, { from: "2031-02-21", on: true, hours: 20 }] } } });
  eq(sum().fixedMin / 60, 25, "先の適用開始日の変更は、その月分 (3 月分) から");
  eq(T.periodSummary(db, staff, "2031-02-21", "2031-03-20", "2031-03-25").fixedMin / 60, 20, "3 月分は新しい時間");
  setAtt({ profiles: { [staff.id]: { fixedHistory: [{ from: "2031-01-21", on: false, hours: 0 }] } } });
  eq([sum().fixed.on, sum().overtimeMin / 60], [false, 36], "固定残業制を適用しない社員は、残業の全部");
  setAtt({ profiles: { [staff.id]: { category: "office" } } });
  eq(sum().fixedMin / 60, 20, "事務の既定は 20 時間 (社員ごとに 25 時間などへ変えられる)");
  setAtt({ profiles: { [staff.id]: { category: "part" } } });
  eq([sum().fixed.source, sum().overtimeMin], ["none", 0], "パートは固定残業の対象外");
  // 以前の設定 (適用開始日のない時間) もそのまま使える
  setAtt({ profiles: { [staff.id]: { fixedOvertimeHours: 28 } } });
  eq(sum().fixedMin / 60, 28, "以前の「固定残業 (時間)」の設定も有効");
  // 深夜・休日の区分
  setAtt({});
  db.attendanceDays = [];
  punchDay(staff, "2031-01-22", "08:00", "23:20"); // 17:20 → 23:20 = 6:00 (うち深夜 1:20)
  let s = sum();
  eq([s.targetMin, s.nightMin, s.days.find((d) => d.date === "2031-01-22").outsideNightMin], [360, 80, 80], "深夜 (22:00〜) の残業は、残業に入り深夜としても記録する");
  setAtt({ fixedScope: { scheduledOff: false, legalOff: false, night: false } });
  eq(sum().targetMin, 280, "設定で深夜を固定残業の対象から外すと、深夜の分を除く");
  setAtt({});
  LA.addHolidayWork(db, admin, { userId: staff.id, date: "2031-01-26", slot: "day" }, { today: "2031-01-27" });
  punchDay(staff, "2031-01-26", "08:00", "18:20"); // 法定休日 (日曜) の休日出勤
  s = sum();
  eq([s.legalOffMin, s.scheduledOffMin, s.targetMin], [620 - 90, 0, 420], "法定休日の労働を別に記録。既定では終業より後 (1:00) だけが残業");
  setAtt({ fixedScope: { scheduledOff: false, legalOff: true, night: true } });
  eq(sum().targetMin, 360 + 530, "設定で法定休日の労働を固定残業の対象に含められる");
  setAtt({});
  // 所定休日 (土曜を休業日に)
  db.holidays = T.datesBetween("2031-01-01", "2031-02-28").filter((d) => T.weekdayOf(d) === 0 || T.weekdayOf(d) === 6).map((date) => ({ id: `h_${date}`, date, kind: "closed" }));
  LA.addHolidayWork(db, admin, { userId: staff.id, date: "2031-01-25", slot: "am" }, { today: "2031-01-27" });
  punchDay(staff, "2031-01-25", "08:00", "12:00");
  s = sum();
  eq([s.scheduledOffMin, s.legalOffMin], [225, 530], "所定休日の労働と法定休日の労働を分けて記録 (半日は 10:30 の休憩を引く)");
  const built = B.buildAttendanceMonth(db, "2031-02", "2031-02-21").lines.find((l) => l.userId === staff.id);
  eq([built.calc.targetMin, built.calc.fixedMin, built.calc.scheduledOffMin, built.calc.legalOffMin, built.calc.nightMin], [s.targetMin, 1800, 225, 530, 80], "労務士へ送る勤務表の行に、実際の残業・休日労働・深夜も記録として残す");
  db.holidays = [];
  db.holidayWorks = [];
  db.attendanceDays = [];
}

section("■5 店舗の打刻端末");
{
  const t0 = new Date("2031-02-03T08:00:00+09:00");
  // 店長は自店舗に置く端末を登録できる (お客様のご連絡 2026-12-09「店長から、打刻端末の設定ができない」)
  throws(() => D.issuePunchCode(db, mgrK, { name: "端末", storeId: "chuo" }), "その店舗の店長", "店長はほかの店舗の端末を登録できない");
  throws(() => D.issuePunchCode(db, staff, { name: "端末", storeId: "koshi" }), "その店舗の店長", "一般社員は登録できない");
  throws(() => D.registerThisDevice(db, mgrK, { name: "端末", storeId: "chuo" }, t0), "その店舗の店長", "店長はほかの店舗の端末として登録できない");
  const mc = D.issuePunchCode(db, mgrK, { name: "合志店 デスクトップ", storeId: "koshi" }, t0);
  const md = D.registerByCode(db, mc.code, "UA", t0);
  const mp = D.registerThisDevice(db, mgrK, { name: "合志店 店長のスマートフォン", storeId: "koshi" }, t0);
  ok(D.deviceOfToken(db, md.token)?.storeId === "koshi" && D.deviceOfToken(db, mp.token)?.name === "合志店 店長のスマートフォン", "店長は登録番号でも「この端末を打刻端末にする」でも自店舗の端末を登録できる");
  throws(() => D.renamePunchDevice(db, mgrK, mp.device.id, { name: "x", storeId: "chuo" }), "その店舗の店長", "店長は端末をほかの店舗へ移せない");
  eq(D.punchDeviceStores(db.stores, mgrK).map((s) => s.id), ["koshi"], "店長の店舗の選択肢は自店舗だけ");
  D.revokePunchDevice(db, mgrK, md.device.id);
  D.revokePunchDevice(db, mgrK, mp.device.id);
  const c = D.issuePunchCode(db, hq, { name: "合志店 事務所のタブレット", storeId: "koshi" }, t0);
  ok(/^\d{8}$/.test(c.code), "登録番号は 8 桁");
  throws(() => D.registerByCode(db, "00000000", "UA", t0), "登録番号が違う", "違う番号では登録できない");
  throws(() => D.registerByCode(db, c.code, "UA", new Date(t0.getTime() + 31 * 60000)), "期限", "30 分を過ぎた番号は使えない");
  const a = D.registerByCode(db, `${c.code.slice(0, 4)}-${c.code.slice(4)}`, "UA", t0);
  throws(() => D.registerByCode(db, c.code, "UA", t0), "登録番号が違う", "番号は 1 回だけ");
  eq(D.deviceOfToken(db, a.token)?.name, "合志店 事務所のタブレット", "端末の印 (Cookie) で端末が分かる");
  ok(!D.deviceOfToken(db, `${a.device.id}.${"x".repeat(43)}`) && !D.deviceOfToken(db, undefined) && !D.deviceOfToken(db, "abc"), "偽の印・印なしは端末とみなさない");
  ok(!JSON.stringify(db.settings.find((s) => s.id === D.PUNCH_DEVICES_ID)).includes(a.token.split(".")[1]), "サーバーには印そのものを残さない (ハッシュだけ)");
  const b = D.registerThisDevice(db, admin, { name: "中央店 デスクトップ", storeId: "chuo" }, t0);
  // 出勤 = 合志店の端末、退勤 = 中央店の端末 (所属店舗に関係なく)
  const at = (hm, d = "2031-02-03") => new Date(`${d}T${hm}:00+09:00`);
  const r1 = TA.stamp(db, staff, "in", at("07:58"), { id: a.device.id, name: a.device.name });
  const r2 = TA.stamp(db, staff, "out", at("17:25"), { id: b.device.id, name: b.device.name });
  eq([r1.record.log[0].via, r1.record.log[0].device, r2.record.log[1].device], ["device", "合志店 事務所のタブレット", "中央店 デスクトップ"], "出勤と退勤で違う店舗の端末を使え、端末の名前を記録に残す");
  throws(() => TA.stamp(db, staff, "in", at("17:26"), { id: a.device.id, name: "x" }), "打刻済み", "二重の打刻は断る");
  const row = PB.punchRow(db, staff, "2031-02-03");
  eq([row.state, row.clockIn, row.clockOut, row.inDevice, row.outDevice], ["done", "07:58", "17:25", "合志店 事務所のタブレット", "中央店 デスクトップ"], "全員の出退勤に時刻と端末が出る");
  ok(P.canViewPunchTimes(staff) && P.canViewPunchTimes(chuo), "全員の出退勤は全社員が見られる");
  ok(!("paidRemaining" in row) && !("leaveType" in row), "全員の出退勤に残日数・休暇の種類は含めない");
  // 押し間違いの取消し
  TA.stamp(db, chuo, "in", at("08:00"), { id: a.device.id, name: a.device.name });
  throws(() => TA.undoDeviceStamp(db, chuo, "in", { id: b.device.id, name: b.device.name }, at("08:01")), "取り消せる打刻がありません", "ほかの端末からは取り消せない");
  throws(() => TA.undoDeviceStamp(db, chuo, "in", { id: a.device.id, name: a.device.name }, at("08:06")), "取り消せる打刻がありません", "5 分を過ぎたら取り消せない");
  const u = TA.undoDeviceStamp(db, chuo, "in", { id: a.device.id, name: a.device.name }, at("08:03"));
  eq([u.clockIn, u.log.at(-1).kind, u.log.length], [undefined, "clear", 2], "5 分以内なら取り消せる (押した記録と取消しの記録は残る)");
  eq(PB.punchRow(db, chuo, "2031-02-03").state, "none", "取り消したあとは未出勤");
  const gone = D.revokePunchDevice(db, admin, b.device.id);
  ok(gone && !D.deviceOfToken(db, b.token) && D.activePunchDevices(db).length === 1, "登録を外した端末は、すぐに打刻できなくなる");
  eq(T.attendanceSettings({ settings: [] }).stampPolicy, "devices", "既定は「店舗の打刻端末だけ」(個人のスマートフォンからは打刻できない)");

  // 打刻の記録 (お客様のご質問 2026-12-01「誰が・いつ・どの端末で打刻したのか、取り消しの履歴も管理者側で確認できるのか」)
  const fix = TA.createAttendanceRequest(db, mgrK, { userId: staff.id, kind: "correction", date: "2031-02-03", clockOut: "17:30", reason: "退勤の押し忘れ" }, "2031-02-04");
  ok(fix.approved, "店長の打刻修正 (自店舗の社員) はそのまま承認");
  const all = PL.punchLogUsers(db, "2031-02-03", "2031-02-03", (x) => P.canViewAttendanceOf(hq, x));
  const log = PL.punchLogRows(db, { from: "2031-02-03", to: "2031-02-03", users: all });
  const who = (r) => (r.userId === staff.id ? "staff" : r.userId === chuo.id ? "chuo" : "?");
  // 打刻修正の承認の時刻は実際の時刻 (2031 年の打刻より前) なので、端末の打刻だけで並びを確かめる
  eq(
    log.filter((r) => r.via === "device").map((r) => [who(r), r.label, r.device]),
    [
      ["staff", "退勤", "中央店 デスクトップ"],
      ["chuo", "取消し", "合志店 事務所のタブレット"],
      ["chuo", "出勤", "合志店 事務所のタブレット"],
      ["staff", "出勤", "合志店 事務所のタブレット"],
    ],
    "本部・管理者: 全員の打刻・取消しが、端末の名前つきで新しい順に並ぶ (取り消した打刻も残る)",
  );
  eq(log.filter((r) => r.via !== "device").map((r) => [who(r), r.label, r.viaLabel]), [["staff", "修正", "申請の承認"]], "打刻修正 (申請の承認) も同じ一覧に出る");
  const undoRow = log.find((r) => r.kind === "clear");
  eq([PL.jstStamp(undoRow.at), PL.punchLogText(undoRow), PL.punchLogActor(undoRow), undoRow.note], ["2031/02/03 08:03:00", "出勤 なし (前: 出勤 08:00)", "本人の名前で打刻 (端末)", "押し間違いの取消し (打刻端末)"], "取消しの日時 (日本時間)・内容・端末での操作");
  const fixRow = log.find((r) => r.kind === "fix");
  ok(PL.punchLogText(fixRow) === "退勤 17:30 (前: 退勤 17:25)" && PL.punchLogActor(fixRow).includes(`承認: ${mgrK.name}`) && PL.punchLogActor(fixRow).includes(fix.request.number) && fixRow.note === "退勤の押し忘れ", "打刻修正は 直す前・直した時刻・承認した人・申請番号・理由");
  eq(PL.punchLogRows(db, { from: "2031-02-03", to: "2031-02-03", users: all, kind: "changes" }).map((r) => r.label).sort(), ["修正", "取消し"].sort(), "取消し・修正だけに絞れる");
  eq(PL.punchLogRows(db, { from: "2031-02-03", to: "2031-02-03", users: all, device: b.device.id }).map((r) => r.label), ["退勤"], "端末で絞れる (登録を外した端末の記録も残る)");
  eq(PL.punchLogRows(db, { from: "2031-02-03", to: "2031-02-03", users: all, device: "approval" }).map((r) => r.label), ["修正"], "申請の承認だけに絞れる");
  const mine = PL.punchLogUsers(db, "2031-02-03", "2031-02-03", (x) => P.canViewAttendanceOf(mgrK, x));
  ok(PL.punchLogRows(db, { from: "2031-02-03", to: "2031-02-03", users: mine }).every((r) => r.storeId === "koshi") && mine.every((x) => x.storeId === "koshi" || x.id === mgrK.id), "店長は自店舗の社員の記録だけ");
  ok(P.canViewAttendance(hq) && P.canViewAttendance(mgrK) && !P.canViewAttendance(staff), "打刻の記録の画面は 店長・本部・管理者");
  eq(PL.punchLogText({ kind: "breaks", label: "休憩の変更", value: "0,2", before: "なし" }), "とらなかった休憩: 1・3 番目 (前: なし)", "休憩の変更は何番目の休憩か");
  db.attendanceDays = [];
  db.attendanceRequests = [];
}

section("■7・■8 休日出勤の申請 (事前) と振休の前取り");
{
  const today = "2031-03-03";
  // 店舗スタッフが 3/16 (日) の休日出勤と、3/12 (水) の振休 (前取り) を申請 → 店長が承認
  const r = TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2031-03-16", slot: "day", reason: "イベントの手伝い", comp: { date: "2031-03-12", slot: "day" } }, today);
  eq([r.approved, r.request.comp?.date], [false, "2031-03-12"], "先の日付の休日出勤を申請でき、振休を取る日も一緒に出せる");
  // requestedAt は実際の時刻なので、申請の日付をそろえる
  r.request.requestedAt = `${today}T01:00:00.000Z`;
  const d = TA.decideAttendanceRequest(db, mgrK, r.request.id, "approved", "");
  ok(d.request.status === "approved" && d.request.holidayWorkId && d.request.comp.leaveId, "承認で休日出勤と振休の両方が決まる");
  const lv = db.leaveRequests.find((x) => x.id === d.request.comp.leaveId);
  eq([lv.leaveType, lv.status, lv.date, lv.holidayWorkId], ["comp", "approved", "2031-03-12", d.request.holidayWorkId], "振休 (前取り) は承認済みで、休日出勤にひも付く");
  ok(!db.attendanceDays.some((x) => x.date === "2031-03-16"), "先の日付の休日出勤では打刻を作らない (打刻は当日に押す)");
  eq(db.schedule.filter((e) => e.date === "2031-03-16" || e.date === "2031-03-12").length, 2, "予定表に休日出勤と振休が載る");
  const sum = T.periodSummary(db, staff, "2031-02-21", "2031-03-20", "2031-03-13");
  ok(!sum.days.find((x) => x.date === "2031-03-12").absent && sum.compDays === 1, "振休を前取りした日は欠勤にならない");
  // 休日出勤の日が過ぎて打刻がなければ知らせる
  const after = T.periodSummary(db, staff, "2031-02-21", "2031-03-20", "2031-03-18");
  ok(after.days.find((x) => x.date === "2031-03-16").warnings.some((w) => w.includes("休日出勤の日の打刻がありません")), "休日出勤の日に打刻がなければ知らせる");
  throws(() => TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2031-03-23", slot: "day", reason: "x", comp: { date: "2031-03-23", slot: "day" } }, today), "別の日", "休日出勤の日と振休の日は別の日");
  throws(() => TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2031-03-23", slot: "day", reason: "x", comp: { date: "2031-03-30", slot: "day" } }, today), "休業日", "振休を取る日は出勤日");
  throws(() => TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "correction", date: "2031-03-23", clockIn: "08:00", reason: "x" }, today), "今日まで", "打刻修正は先の日付にできない");
  // 4 日目以降の振休
  for (const dt of ["2031-02-02", "2031-02-09", "2031-02-16"]) LA.addHolidayWork(db, mgrK, { userId: staff.id, date: dt, slot: "day" }, { today });
  eq(L.compBalance(db, staff.id, today).remaining, 3, "振休の残り 3 日");
  throws(() => TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2031-03-02", slot: "day", reason: "納品" }, today), "振休を取る日を入れてください", "4 日目になる休日出勤の申請は、振休を取る日が必須");
  const ok4 = TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2031-03-02", slot: "day", clockIn: "08:00", clockOut: "17:20", reason: "納品", comp: { date: "2031-03-19", slot: "day" } }, today);
  ok(ok4.request.status === "pending", "取る日を入れれば申請できる");
  TA.decideAttendanceRequest(db, mgrK, ok4.request.id, "approved", "");
  eq(L.compBalance(db, staff.id, today).remaining, 3, "承認後も残りは 3 日 (取る日が決まっているため)");
  // 取消し: まだ取っていない振休は一緒に取り消す
  const before = db.leaveRequests.filter((x) => x.status === "approved").length;
  const orig = ok4.request.comp.leaveId;
  db.leaveRequests.find((x) => x.id === orig).date = "2099-03-19"; // まだ先の日付にして確かめる
  TA.cancelAttendanceRequest(db, mgrK, ok4.request.id, "中止");
  ok(db.leaveRequests.find((x) => x.id === orig).status === "cancelled" && db.leaveRequests.filter((x) => x.status === "approved").length === before - 1, "休日出勤の取消しで、まだ取っていない振休も取り消す");
  for (const c of ["compOver", "sameDayPaid"]) ok(c in L.HR_DEFAULTS, `設定 ${c} の既定がある`);
  db.leaveRequests = [];
  db.holidayWorks = [];
  db.schedule = db.schedule.filter((e) => e.kind !== "leave");
  db.attendanceRequests = [];
  db.attendanceDays = [];
}

section("■6 締めのあとの自動作成");
{
  setAtt({ startDate: "2031-01-21" });
  eq(AUTO.autoMonth(db, "2031-02-20"), undefined, "締めの日まで (2/20) は作らない");
  eq(AUTO.autoMonth(db, "2031-02-21"), "2031-02", "締めの翌日 (21 日) から 2 月分を作る");
  eq(AUTO.autoMonth(db, "2031-03-05"), undefined, "締めから 9 日を過ぎたら自動では作らない");
  eq(AUTO.autoMonth(db, "2031-01-25"), undefined, "打刻を使い始める前の月は作らない");
  const at = new Date("2031-02-21T09:30:00+09:00");
  let r = await AUTO.runAttendanceAuto(at);
  const cur = store.getDb();
  let m = cur.attendanceMonths.find((x) => x.yearMonth === "2031-02");
  ok(r.built && m?.status === "draft" && m.updatedBy === "system" && cur.attendanceLines.some((l) => l.monthId === m.id), "下書きの勤務表が自動でできる");
  ok(!r.sent && !m.sentAt, "自動の送信は既定でオフ (送らない)");
  ok(AUTO.attendanceTodo(cur, "2031-02-21")?.month.id === m.id, "本部・管理者に知らせる");
  await store.mutate((d) => {
    const x = d.attendanceMonths.find((y) => y.yearMonth === "2031-02");
    x.updatedBy = hq.id;
  });
  r = await AUTO.runAttendanceAuto(new Date("2031-02-22T09:30:00+09:00"));
  ok(!r.built, "人が直した勤務表は自動で作り直さない");
  eq([T.ATTENDANCE_DEFAULTS.auto.build, T.ATTENDANCE_DEFAULTS.auto.send], [true, false], "既定: 自動作成 = オン・自動送信 = オフ");
}

section("■4 キャスタイムなどからの引き継ぎ (CSV・Excel)");
{
  const db = store.getDb();
  const today = "2031-12-21";
  const a = db.users.find((u) => u.id === staff.id);
  const c = db.users.find((u) => u.id === chuo.id);
  await store.mutate((d) => {
    d.leaveRequests = [];
    d.leaveGrants = [];
    d.holidayWorks = [];
    d.schedule = d.schedule.filter((e) => e.kind !== "leave");
    d.settings = d.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID && s.id !== L.HR_SETTINGS_ID);
    d.settings.push({ id: T.ATTENDANCE_SETTINGS_ID, value: { profiles: { [c.id]: { employeeNo: "24" } } }, updatedAt: "" });
  });
  const csv = ["従業員番号,氏名,所属,入社年月日,有休付与日,有休残日数（当年度分）,有休残日数（繰越分）,振休残日数,集計日", `18,${a.name},合志店,2020/4/1,2031/10/1,12.5,3,1.5,2031/12/20`, `24,,中央店,2026年7月16日,2031/1/16,8日と4時間,0,0,2031/12/20`, `99,いない 太郎,西店,2020/4/1,2031/10/1,1,0,0,2031/12/20`].join("\r\n");
  const t1 = { name: "残日数.csv", rows: LB.rowsOfText(csv) };
  eq(LI.findHead(t1)?.kind, "balance", "残日数の表を見出しから見分ける");
  const leaves = ["申請番号,申請者,所属店舗,申請種別,対象日,終了日,休暇範囲,申請理由,ステータス,承認者", `1,${a.name},合志店,有休,2031/12/29,2031/12/30,全日休暇,私用,承認済,社長`, `2,${a.name},合志店,振休,2031/12/24(水),,前半休暇,,承認済,社長`, `3,${c.name},中央店,有休,2031/12/25,,後半休暇,通院,申請中,`, `4,${c.name},中央店,慶弔休暇,2032/1/6,,全日休暇,忌引き,承認済,社長`, `5,${a.name},合志店,有休,2031/12/15,,全日休暇,私用,承認済,社長`, `6,${c.name},中央店,有休,x,,全日休暇,,承認済,社長`].join("\n");
  const t2 = { name: "休暇.csv", rows: LB.rowsOfText(leaves) };
  eq(LI.findHead(t2)?.kind, "leaves", "休暇の一覧を見出しから見分ける");
  const plan = LI.planLeaveImport(db, [t1, t2], today);
  eq(plan.balances.map((b) => [b.user?.id, b.hiredOn, b.opening?.current, b.opening?.carry, b.opening?.comp, b.errors.length]), [[a.id, "2020-04-01", 12.5, 3, 1.5, 0], [c.id, "2026-07-16", 8.5, 0, 0, 0], [undefined, "2020-04-01", 1, 0, 0, 1]], "入社日・当年度分・繰越分・振休を読む (社員番号でも探す・「8日と4時間」は 8.5 日)");
  eq(plan.leaves.map((l) => [l.leaveType, l.slot, l.status]), [["paid", "day", "new"], ["comp", "am", "new"], ["paid", "pm", "skip"], ["special", "day", "new"], ["paid", "day", "skip"], ["paid", "day", "error"]], "承認済みだけ登録・残日数の時点より前は登録しない・読めない日付はエラー");
  throws(() => LA.applyLeaveImport(db, mgrK, plan, today), "本部", "取込は本部・管理者だけ");
  const res = await store.mutate((d) => LA.applyLeaveImport(d, hq, LI.planLeaveImport(d, [t1, t2], today), today));
  eq([res.profiles, res.balances, res.leaves, res.failed.length], [2, 2, 3, 0], "入社日・基準日 2 人、残日数 2 人、承認済みの休暇 3 件を登録");
  const now = store.getDb();
  eq([L.leaveProfile(now, a).hiredOn, L.leaveProfile(now, a).baseDate], ["2020-04-01", "2031-10-01"], "入社日・基準日が設定される");
  eq([L.paidBalance(now, a.id, today).remaining, L.compBalance(now, a.id, today).remaining], [13.5, 1], "登録後の残り = 15.5 − 2 日 (12/29・30)、振休 1.5 − 0.5");
  const lv = now.leaveRequests.find((r) => r.date === "2031-12-29");
  eq([lv.status, lv.source, lv.days], ["approved", "import", 2], "休暇は承認済み");
  ok(now.schedule.some((e) => e.id === lv.eventId && e.kind === "leave"), "予定表にも載る");
  const again = LI.planLeaveImport(now, [t2], today);
  eq(again.leaves.map((l) => l.status), ["same", "same", "skip", "same", "skip", "error"], "もう一度読み込んでも二重に登録しない");
  // Excel でも読める
  const xlsx = XW.writeXlsx([{ name: "休暇", rows: [["氏名", "休暇の種類", "日付", "範囲", "状態"], [c.name, "有休", "2032/1/20", "午前", "承認済み"]] }]);
  const xt = LB.tablesOfFile("a.xlsx", new Uint8Array(xlsx));
  eq(LI.planLeaveImport(now, xt, today).leaves.map((l) => [l.date, l.slot, l.status]), [["2032-01-20", "am", "new"]], ".xlsx も読める");
  eq(LI.planLeaveImport(now, [{ name: "x", rows: [["a", "b"], ["1", "2"]] }], today).problems.length, 1, "見出しの分からない表は知らせる");
  eq([LI.parseImportDate("12/28(日)", today), LI.parseImportDate("令和13年12月28日", today), LI.parseImportDate("2031/12/28 00:00", today)], ["2031-12-28", "2031-12-28", "2031-12-28"], "日付の書き方のゆれを読む");
}

section("キャスタイムの月次の集計の CSV (お客様から 2026-12-02 にお預かりした形)");
{
  const today = "2031-12-21";
  const a = db.users.find((u) => u.id === staff.id);
  const c = db.users.find((u) => u.id === chuo.id);
  await store.mutate((d) => {
    d.leaveRequests = [];
    d.leaveGrants = [];
    d.holidayWorks = [];
    d.schedule = d.schedule.filter((e) => e.kind !== "leave");
    d.settings = d.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID && s.id !== L.HR_SETTINGS_ID);
  });
  const head = "ユーザー名,入社日,一日所定労働時間,有休消化日数,出勤日数,法休出勤日数,所休出勤日数,休憩時間,所定労働時間,全日欠勤日数,残業時間,打刻時間,勤務時間,シフト時間,法定外残業時間,シフト外残業時間,遅刻日数,早退日数,有休残時間(集計時点)(日数単位管理),有休付与時間(集計月)(日数単位管理),有休消化時間(集計月)(日数単位管理),休日日数,所定休日日数,法定休日日数,所定休日労働時間,法定休日労働時間,振休消化時間(集計月)(日数単位管理),振休付与時間(集計月)(日数単位管理),振休残時間(集計時点)(日数単位管理)";
  const line = (name, hired, used, left, compUsed, compLeft) => `${name},${hired},450,${used},9,0,0,10:30,171:40:00,0,8:34,74:36:00,72:24:00,173:30:00,12:10,8:34,0,0,${left},0,1,7,2,5,0:00,0:00,${compUsed},1,${compLeft}`;
  const csv = [head, line(a.name.replace(" ", "　"), "2025.2.16", 2, 9, 3, 1.5), line(c.name, "2020.9.12", 2, 25, 0, 0)].join("\r\n");
  const t = { name: "集計　12_2　14：25時点_2031年12月_20311202_1425.csv", rows: LB.rowsOfText(csv) };
  const h = LI.findHead(t);
  const cells = t.rows[0];
  eq([h?.kind, cells[h.col.paid], cells[h.col.comp], h.col.asOf, cells[h.col.hired]], ["balance", "有休残時間(集計時点)(日数単位管理)", "振休残時間(集計時点)(日数単位管理)", undefined, "入社日"], "有休残・振休残の列を読む (消化・付与の列、「(集計時点)」を時点の列と読み違えない)");
  eq([LI.fileAsOf(t.name, today), LI.fileAsOf("x_20991231_0900.csv", today), LI.fileAsOf("holiday.csv", today)], ["2031-12-02", undefined, undefined], "ファイル名の出力日 = 時点 (先の日付・日付なしは使わない)");
  const plan = LI.planLeaveImport(store.getDb(), [t], today);
  const ra = plan.balances.find((b) => b.user?.id === a.id);
  const rc = plan.balances.find((b) => b.user?.id === c.id);
  eq([ra.hiredOn, ra.opening?.current, ra.opening?.comp, ra.opening?.asOf, ra.opening?.baseDate, ra.errors], ["2025-02-16", 9, 1.5, "2031-12-02", "2031-08-16", []], "入社日「2025.2.16」・有休残 9 日・振休残 1.5 日・時点 12/2・本年基準日は入社日の 6 か月後から");
  ok(ra.warnings.some((w) => w.includes("ファイル名の出力日")), "時点をファイル名から決めたと知らせる");
  ok(rc.errors.some((e) => e.includes("繰越分が入っています")), "1 回の付与より多い合計は内訳が要る");
}

section("キャスタイムの「休暇残数」の CSV (お客様から 2026-12-01 にお預かりした形)");
{
  const today = "2031-12-21";
  const a = db.users.find((u) => u.id === staff.id);
  const c = db.users.find((u) => u.id === chuo.id);
  const z = db.users.find((u) => u.id === hq.id);
  // 退職した社員 (無効のアカウント) と、アカウントのない社員 (勤務表だけ)
  const goneUser = { ...a, id: "u_test_gone", name: "退職 次郎", email: "gone@example.invalid", active: false };
  await store.mutate((d) => {
    d.users.push(goneUser);
    d.leaveRequests = [];
    d.leaveGrants = [];
    d.holidayWorks = [];
    d.schedule = d.schedule.filter((e) => e.kind !== "leave");
    d.settings = d.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID && s.id !== L.HR_SETTINGS_ID);
    d.settings.push({ id: T.ATTENDANCE_SETTINGS_ID, value: { extraStaff: [{ name: "勤務表 花子", kind: "staff", employeeNo: "56", until: "2031-11" }] }, updatedAt: "" });
  });
  const csv = (from, to, rows) => [`${from}~${to}に付与された残数`, "ユーザー名,有休残り日数,独自休暇残り日数", ...rows].join("\r\n");
  const two = csv("2029-12-22", "2031-12-21", [`${a.name.replace(" ", "")},25.0,0.0`, `${c.name},8.0,1.5`, `${z.name},40.0,0.0`, "勤務表　花子,0.0,0.0", "退職次郎,3.0,0.0", "いない 三郎,1.0,0.0"]);
  const t = { name: "holiday.csv", rows: LB.rowsOfText(two) };
  eq([LI.findHead(t)?.kind, LI.grantPeriodOf(t, LI.findHead(t).row)], ["balance", { from: "2029-12-22", to: "2031-12-21" }], "1 行目の付与日の期間を読む");
  let plan = LI.planLeaveImport(store.getDb(), [t], today);
  const row = (p, u) => p.balances.find((b) => b.user?.id === u.id);
  ok(plan.balances.every((b) => b.skipped || b.errors.length), "入社日も基準日もないと、どの行も登録できない");
  ok(row(plan, a).errors.some((e) => e.includes("入社日 (雇い入れ日) か本年基準日")), "足りないのは入社日か本年基準日 (キャスタイムの残数の CSV には入っていない)");
  eq(plan.balances.filter((b) => b.skipped).map((b) => b.skipped.slice(0, 8)), ["勤務表 花子 さ", "退職 次郎 さん"], "アカウントのない社員・退職した社員は「対象外」(エラーにしない)");
  ok(plan.balances.find((b) => b.raw.startsWith("いない")).errors.length === 1, "分からない名前はエラー");
  ok(row(plan, c).warnings.some((w) => w.includes("独自休暇の残り 1.5 日")), "独自休暇の残りは取り込まないと知らせる");
  // 入社日を社員の設定に登録したあと
  await store.mutate((d) => {
    LA.saveProfile(d, hq, a.id, { hiredOn: "2020-06-21" });
    LA.saveProfile(d, hq, c.id, { hiredOn: "2030-06-21" });
    LA.saveProfile(d, hq, z.id, { hiredOn: "2015-06-21" });
  });
  plan = LI.planLeaveImport(store.getDb(), [t], today);
  eq([row(plan, a).opening.baseDate, row(plan, a).opening.asOf], ["2031-12-21", "2031-12-21"], "本年基準日 = 入社日の 6 か月後の記念日・時点 = 期間の終わりの日");
  ok(row(plan, a).errors.some((e) => e.includes("25 日は 1 回の付与 (20 日) より多く")), "合計が 1 回の付与より多いと、内訳 (当年度分・繰越分) が要る");
  ok(!row(plan, c).errors.length && row(plan, c).warnings.some((w) => w.includes("すべて当年度分")), "1 回の付与以下の合計は当年度分として登録できる (注意つき)");
  // 付与日の期間を 1 年ずつにした 2 つの CSV (順番は問わない)
  const cur = { name: "当年度.csv", rows: LB.rowsOfText(csv("2030-12-22", "2031-12-21", [`${a.name},15.0,0.0`, `${c.name},8.0,0.0`, `${z.name},20.0,0.0`, "勤務表 花子,0.0,0.0"])) };
  const prev = { name: "繰越.csv", rows: LB.rowsOfText(csv("2029-12-22", "2030-12-21", [`${a.name},10.0,0.0`, `${z.name},20.0,0.0`, "勤務表 花子,0.0,0.0"])) };
  plan = LI.planLeaveImport(store.getDb(), [prev, cur], today);
  eq([a, c, z].map((u) => [row(plan, u).opening.current, row(plan, u).opening.carry, row(plan, u).errors.length]), [[15, 10, 0], [8, 0, 0], [20, 20, 0]], "1 年ずつの 2 つの表: 新しい期間 = 当年度分・前の期間 = 繰越分 (前の期間にいない社員は繰越分 0)");
  eq([plan.problems.length, plan.balances.filter((b) => b.skipped).length], [0, 1], "期間が続いていれば注意なし・対象外は 1 行だけ");
  ok(LI.planLeaveImport(store.getDb(), [cur], today).problems.some((p) => p.includes("繰越分 (その前の 1 年")), "1 年の表だけでは繰越分の表を求める");
  // 確認の画面で直す (内訳・0 日・取り込まない)
  const edits = {
    [row(LI.planLeaveImport(store.getDb(), [t], today), a).key]: { current: "20", reason: "内訳はキャスタイムの画面で確認", by: hq.id, at: "" },
    [row(LI.planLeaveImport(store.getDb(), [t], today), z).key]: { current: "0", carry: "0", reason: "出勤日数が足りず付与の対象外", by: hq.id, at: "" },
    [row(LI.planLeaveImport(store.getDb(), [t], today), c).key]: { skip: true, reason: "あとで確認", by: hq.id, at: "" },
  };
  // 直した内容は読み込んだファイルの一時保存に足す (何回直しても保存できる。ストレージは上書きを断るため消してから書く)
  const batchId = await LB.saveLeaveBatch(hq.id, [t]);
  await LB.saveLeaveBatchEdits(await LB.readLeaveBatch(batchId), { x: { reason: "1 回目", by: hq.id, at: "" } });
  await LB.saveLeaveBatchEdits(await LB.readLeaveBatch(batchId), edits);
  const saved = await LB.readLeaveBatch(batchId);
  eq([Object.keys(saved.edits).length, saved.tables.length], [3, 1], "行を直した内容を 2 回目も保存できる (読み込んだ表はそのまま)");
  await LB.removeLeaveBatch(batchId);
  plan = LI.planLeaveImport(store.getDb(), [t], today, edits);
  eq([row(plan, a).opening.current, row(plan, a).opening.carry, row(plan, a).errors.length], [20, 5, 0], "当年度分だけ直すと、繰越分は合計との差 (25 − 20 = 5)");
  eq([row(plan, z).opening.current, row(plan, z).opening.carry, row(plan, z).errors.length], [0, 0, 0], "0 日に直せる");
  ok(row(plan, c).skipped?.includes("取り込まない"), "「取り込まない」にした行は対象外");
  const res = await store.mutate((d) => LA.applyLeaveImport(d, hq, LI.planLeaveImport(d, [t], today, edits), today));
  eq([res.balances, res.failed.length], [2, 0], "直した 2 人を登録し、対象外・エラーの行は登録しない");
  const now = store.getDb();
  eq([L.paidBalance(now, a.id, today).remaining, L.paidBalance(now, z.id, today).remaining, now.leaveGrants.filter((g) => g.userId === c.id).length], [25, 0, 0], "残日数: 25 日・0 日、取り込まない行は何も登録しない");
  ok(now.auditLogs.some((l) => l.entity === "leave_grant" && l.entityId === z.id && l.summary.includes("出勤日数が足りず付与の対象外")), "直した理由は変更履歴に残る");
  const next = L.suggestGrant(now, z, today);
  ok(next && next.date > "2031-12-21" && !next.due, "0 日で取り込んだ社員も、取り込んだ付与は済んだものとして次の付与日を出す (付与日を過ぎたことにしない)");
  eq(L.staffLeaveRows(now, [z], today)[0].opening, { asOf: "2031-12-21", days: 0 }, "社員ごとの一覧でも 0 日の取込が分かる");
  // 期間の終わりの日の休暇は残数に入っている (二重に引かない)
  const lv = { name: "休暇.csv", rows: LB.rowsOfText(["氏名,休暇の種類,日付,範囲,状態", `${a.name},有休,2031/12/21,全日,承認済み`, `${a.name},有休,2031/12/24,全日,承認済み`, "勤務表 花子,有休,2031/12/24,全日,承認済み"].join("\n")) };
  eq(LI.planLeaveImport(now, [t, lv], today, edits).leaves.map((l) => l.status), ["skip", "new", "skip"], "期間の終わりの日の休暇は登録しない・アカウントのない社員の休暇は対象外");
  await store.mutate((d) => {
    d.users = d.users.filter((u) => u.id !== goneUser.id);
  });
}

section("表の列・権限");
{
  const cols = (t) => SCHEMA.TABLES.find((x) => x.table === t).columns.map((c) => c[0]);
  ok(cols("attendance_requests").includes("comp") && cols("attendance_requests").includes("exception"), "attendance_requests に comp・exception");
  ok(cols("leave_requests").includes("exception") && cols("leave_requests").includes("source"), "leave_requests に exception・source");
  ok(P.canExceptLeave(admin) && !P.canExceptLeave(hq) && !P.canExceptLeave(mgrK), "例外は管理者だけ");
  ok(P.canManagePunchDevices(hq, "chuo") && P.canManagePunchDevices(admin, "chuo") && !P.canManagePunchDevices(staff), "打刻端末の登録は本部・管理者 (全店舗)");
  ok(P.canManagePunchDevices(mgrK) && P.canManagePunchDevices(mgrK, "koshi") && !P.canManagePunchDevices(mgrK, "chuo"), "店長は自店舗の打刻端末だけ");
}

summary();
