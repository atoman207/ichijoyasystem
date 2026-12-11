/**
 * お客様のご要望 2026-12-11 (勤怠・依頼) のテスト
 *   node scripts/tests/hr/requests-1211.test.mjs   (npm run test:hr)
 * 1. ■2 承認する人: 店舗スタッフの申請は所属店舗の店長だけ (本部・管理者の承認待ちに出さない)。店長本人・店長のいない店舗は管理者
 * 2. ■2 店長が承認した休暇・打刻修正・休日出勤のお知らせ (本部・管理者だけ。再承認なし)
 * 3. ■3 案件の対応が済んだ依頼の要対応を自動で消す (依頼のあとの見積・予定・削除。依頼より前の記録では消さない)
 * 4. ■7 振休の上限 3 日: 上限以内なら取る日なしで申請できる・超えるときだけ必須・申請中の休日出勤も数える・承認では断らない
 * 5. ■6 特別休暇 (理由が必須)
 * 6. ■5 休暇の日付の変更 (申請中 = 申請し直し / 承認済み = 承認で入れ替わる / 却下で元のまま / 店長はそのまま / 始まった休暇)
 * 7. ■5 休日出勤の日付の変更 (承認済みは承認で日付が移る・振休はそのまま・過ぎた休日出勤は変えない)
 * データは一時フォルダーのサンプルデータだけ (harness.mjs)
 */
import { imp, ok, eq, throws, section, summary } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const P = await imp("lib/auth/permissions.ts");
const AN = await imp("lib/hr/approval-notice.ts");
const RA = await imp("lib/request-autoclose.ts");
const RR = await imp("lib/request-autoclose-run.ts");
const LA = await imp("lib/hr/apply.ts");
const L = await imp("lib/hr/leave.ts");
const TA = await imp("lib/hr/timecard-apply.ts");

const db = store.getDb();
for (const k of ["attendanceDays", "attendanceRequests", "leaveRequests", "leaveGrants", "holidayWorks"]) db[k] = [];
const mgr = db.users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const staff = db.users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const admin = db.users.find((u) => u.active && u.role === "admin");
const hq = db.users.find((u) => u.active && u.role === "hq_staff");
ok(Boolean(mgr && staff && admin && hq), "サンプルデータに店長・店舗スタッフ・管理者・本部スタッフがいる");
const today = "2026-12-11";

section("1. ■2 承認する人");
{
  const req = { userId: staff.id, storeId: staff.storeId };
  ok(P.isLeaveApprover(mgr, req, db.users), "店舗スタッフの申請: 所属店舗の店長が承認する");
  ok(!P.isLeaveApprover(admin, req, db.users), "店舗スタッフの申請: 管理者の承認待ちには出さない (店長だけで完了)");
  ok(P.canApproveLeave(admin, req), "管理者は代わりに判断することもできる (店長が不在のときなど)");
  ok(!P.isLeaveApprover(hq, req, db.users), "本部スタッフは承認しない");
  const own = { userId: mgr.id, storeId: mgr.storeId };
  ok(!P.isLeaveApprover(mgr, own, db.users), "店長本人の申請は店長が承認しない");
  ok(P.isLeaveApprover(admin, own, db.users), "店長本人の申請は管理者が承認する");
  const noManager = { userId: staff.id, storeId: "no_such_store" };
  ok(P.isLeaveApprover(admin, noManager, db.users), "店長のいない店舗の申請は管理者が承認する");
}

section("2. ■2 店長が承認したお知らせ (本部・管理者)");
{
  db.leaveGrants.push({ id: "lg_t", userId: staff.id, kind: "grant", grantDate: "2026-10-01", expiresOn: "2028-09-30", days: 10, createdBy: admin.id, createdAt: "2026-10-01T00:00:00.000Z" });
  const r = LA.createLeave(db, staff, { userId: staff.id, leaveType: "paid", date: "2027-01-12", slot: "day" }, today);
  ok(!r.approved, "店舗スタッフの有給は申請中");
  LA.decideLeave(db, mgr, r.request.id, "approved", "");
  eq(r.request.status, "approved", "店長の承認で承認済み (本部・管理者の承認はいらない)");
  const now = new Date();
  const forAdmin = AN.managerDecidedHr(db, admin, now);
  ok(forAdmin.some((d) => d.key === r.request.id), "管理者に「店長が承認した申請」のお知らせ");
  ok(AN.managerDecidedHr(db, hq, now).some((d) => d.key === r.request.id), "本部スタッフにもお知らせ");
  ok(!AN.managerDecidedHr(db, mgr, now).length, "店長本人にはお知らせを出さない");
  ok(!AN.managerDecidedHr(db, staff, now).length, "店舗スタッフにはお知らせを出さない");
  // 後片付け (以下のテストの残日数に影響しないように)
  LA.cancelLeave(db, mgr, r.request.id, "テストの後片付け", today);
}

section("3. ■3 対応が済んだ依頼の要対応を自動で消す");
{
  const t0 = "2026-12-01T01:00:00.000Z";
  const later = "2026-12-01T03:00:00.000Z";
  const before = "2026-11-30T01:00:00.000Z";
  const cust = db.customers.find((c) => c.type !== "corporate");
  const inq = (id) => ({ id, number: id.toUpperCase(), customerId: cust.id, storeId: "koshi", channel: "phone", status: "in_progress", receivedAt: t0, createdAt: t0, updatedAt: t0, subject: "畳の表替え" });
  const thread = (id, relatedId) => ({ id, kind: "request", title: "依頼", relatedType: "inquiry", relatedId, status: "open", taskStatus: "requested", createdAt: t0, updatedAt: t0, createdBy: mgr.id, participantIds: [mgr.id, staff.id] });
  const mini = {
    threads: [thread("th_q", "inq_q"), thread("th_d", "inq_d"), thread("th_old", "inq_old"), thread("th_none", "inq_none")],
    inquiries: [inq("inq_q"), { ...inq("inq_d"), deleted: { by: mgr.id, at: later, reason: "誤登録" } }, inq("inq_old"), { ...inq("inq_none"), customerId: undefined }],
    quotes: [
      { id: "q_after", number: "Q-T1", customerId: cust.id, inquiryId: "inq_q", storeId: "koshi", status: "draft", items: [], createdAt: later, updatedAt: later },
      { id: "q_before", number: "Q-T2", customerId: cust.id, inquiryId: "inq_old", storeId: "koshi", status: "draft", items: [], createdAt: before, updatedAt: before },
    ],
    orders: [],
    schedule: [],
    customers: db.customers,
  };
  const h = RA.handledRequests(mini, new Date("2026-12-02T00:00:00.000Z"));
  const ids = h.map((x) => x.thread.id).sort();
  ok(ids.includes("th_q"), "依頼のあとに同じ案件の見積を登録 → 自動で完了");
  ok(ids.includes("th_d"), "問い合わせを削除 → 自動で完了");
  ok(!ids.includes("th_none"), "対応の記録がない依頼は残す");
  // th_old: 依頼より前の見積 q_before だけ。q_after はほかの問い合わせ (inq_q) の見積なので数えない
  ok(!ids.includes("th_old"), "依頼より前の見積と、ほかの問い合わせの見積では消さない");
  const qh = h.find((x) => x.thread.id === "th_q");
  ok(qh.reason.includes("Q-T1"), `理由に見積の番号 (${qh.reason})`);
  // 完了にする: スレッドに理由・要対応から消える
  db.threads.push(mini.threads[0]);
  RR.closeHandledRequest(db, qh);
  const th = db.threads.find((x) => x.id === "th_q");
  eq([th.status, th.taskStatus], ["done", "confirmed"], "依頼は完了 (要対応から消える)");
  ok(db.messages.some((m) => m.threadId === "th_q" && m.body.includes("自動で完了") && m.body.includes("Q-T1")), "スレッドに自動で完了にした理由を残す");
  db.threads = db.threads.filter((x) => x.id !== "th_q");

  // 追加の問い合わせ・予定表から移行した仮の問い合わせ・「完了にしない」の印・完了の問い合わせへの依頼
  const sheetInq = { ...inq("inq_sheet"), source: "import", sourceRef: "sheet:case:合志|山田" };
  const cust2 = db.customers.find((c) => c.type !== "corporate" && c.id !== cust.id);
  const mini2 = {
    threads: [thread("th_root", "inq_root"), thread("th_add", "inq_add"), thread("th_dup", "inq_dup"), thread("th_keep", "inq_keep"), thread("th_closed", "inq_closed"), thread("th_add2", "inq_add2")],
    inquiries: [
      { ...inq("inq_root"), customerId: cust2.id },
      { ...inq("inq_add"), customerId: cust2.id, caseId: "inq_root", addKind: "extra" },
      sheetInq,
      { ...sheetInq, id: "inq_sheet2", number: "INQ_SHEET2", sourceRef: "sheet:case:合志|田中" },
      inq("inq_dup"),
      inq("inq_keep"),
      { ...inq("inq_closed"), customerId: cust2.id, status: "closed", updatedAt: before },
      { ...inq("inq_add2"), caseId: "inq_sheet2" },
    ],
    quotes: [
      { id: "q_root", number: "Q-R1", customerId: cust2.id, inquiryId: "inq_root", storeId: "koshi", status: "draft", items: [], createdAt: later, updatedAt: later },
      { id: "q_sheet", number: "Q-S1", customerId: cust.id, inquiryId: "inq_sheet", storeId: "koshi", status: "draft", items: [], createdAt: later, updatedAt: later },
      { id: "q_sheet2", number: "Q-S2", customerId: cust.id, inquiryId: "inq_sheet2", storeId: "koshi", status: "draft", items: [], createdAt: later, updatedAt: later },
    ],
    orders: [],
    schedule: [{ id: "ev_keep", kind: "survey", date: "2026-12-05", title: "見積", customerId: cust.id, inquiryId: "inq_keep", storeId: "koshi", assigneeIds: [], createdAt: later, updatedAt: later }],
    customers: db.customers,
    messages: [{ id: "m_keep", threadId: "th_keep", userId: staff.id, body: "日程を登録しました", at: "2026-12-01T03:00:30.000Z", mentions: [], event: "keep" }],
  };
  // inq_root・inq_add・inq_closed は別のお客様 (cust2)。inq_dup・inq_keep・仮の問い合わせは同じお客様 (cust)。q_sheet は仮の問い合わせ (問い合わせとみなさない) なので同じお客様の記録として数える
  const h2 = RA.handledRequests(mini2, new Date("2026-12-02T00:00:00.000Z"));
  const ids2 = new Set(h2.map((x) => x.thread.id));
  ok(ids2.has("th_root"), "案件の最初の問い合わせ: 自分の見積で消える");
  ok(!ids2.has("th_add"), "追加の問い合わせ: 最初の問い合わせの見積では消さない");
  ok(ids2.has("th_dup") && h2.find((x) => x.thread.id === "th_dup").reason.includes("Q-S1"), "予定表から移行した仮の問い合わせの見積は、同じお客様の問い合わせの対応として数える");
  ok(ids2.has("th_add2") && h2.find((x) => x.thread.id === "th_add2").reason.includes("Q-S2"), "仮の問い合わせの案件に追加した問い合わせも、仮の問い合わせの見積で消える");
  ok(!ids2.has("th_keep"), "予定の登録で「完了にしない」を選んだ依頼は、その予定では消さない");
  ok(!ids2.has("th_closed"), "完了の問い合わせにあとから依頼したときは消さない");
  const later2 = { ...mini2, schedule: [...mini2.schedule, { ...mini2.schedule[0], id: "ev_keep2", createdAt: "2026-12-01T05:00:00.000Z" }] };
  ok(RA.handledRequests(later2, new Date("2026-12-02T00:00:00.000Z")).some((x) => x.thread.id === "th_keep"), "「完了にしない」の印より後の予定では消える");
}

section("4. ■7 振休の上限 3 日 (取る日の決まっていない振休)");
{
  const sundays = ["2027-01-10", "2027-01-17", "2027-01-24", "2027-01-31", "2027-02-07"];
  const gate0 = L.compGateOf(db, staff.id, true);
  eq([gate0.untaken, gate0.limit, gate0.require], [0, 3, true], "はじめは未取得 0 日・上限 3 日・超えるときは必須");
  const ask = (date, comp) => TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date, slot: "day", reason: "納品", comp }, today);
  const r1 = ask(sundays[0]);
  const r2 = ask(sundays[1]);
  const r3 = ask(sundays[2]);
  ok(!r1.approved && !r2.approved && !r3.approved, "3 日目まで (上限以内) は振休を取る日なしで申請できる");
  eq(L.compAfterWork(db, staff.id, 0, 0), 3, "申請中の休日出勤も未取得に数える (3 日)");
  throws(() => ask(sundays[3]), "上限", "4 日目 (上限を超える) は振休を取る日がないと申請できない");
  const r4 = ask(sundays[3], { date: "2027-01-19", slot: "day" });
  ok(!r4.approved && r4.request.comp?.date === "2027-01-19", "振休を取る日を入れれば申請できる");
  // 承認では断らない (申請のときに確かめた。店長は承認のときに振休の日を入れられない)
  for (const r of [r1, r2, r3]) TA.decideAttendanceRequest(db, mgr, r.request.id, "approved", "");
  const r5 = TA.decideAttendanceRequest(db, mgr, r4.request.id, "approved", "");
  ok(r5.approved, "店長が承認できる (振休も承認済み)");
  ok(db.leaveRequests.some((l) => l.id === r4.request.comp.leaveId && l.status === "approved"), "一緒に決めた振休は承認済み");
  eq(L.compGateOf(db, staff.id, true).untaken, 3, "未取得 = 4 日 − 取る日の決まった 1 日 = 3 日");
}

section("5. ■6 特別休暇");
{
  throws(() => LA.createLeave(db, staff, { userId: staff.id, leaveType: "special", date: "2027-01-13", slot: "day" }, today), "理由", "特別休暇は理由がないと申請できない");
  const r = LA.createLeave(db, staff, { userId: staff.id, leaveType: "special", date: "2027-01-13", slot: "day", reason: "慶弔" }, today);
  ok(!r.approved && r.request.leaveType === "special", "理由を入れれば申請できる (店長の承認待ち)");
  LA.cancelLeave(db, staff, r.request.id, "", today);
}

section("6. ■5 休暇の日付の変更");
{
  const paidLeft = () => L.paidBalance(db, staff.id, today).remaining;
  const start = paidLeft();
  // 申請中 → 変更 = 申請し直し
  const a = LA.createLeave(db, staff, { userId: staff.id, leaveType: "paid", date: "2027-01-14", slot: "day" }, today);
  const ac = LA.changeLeaveDate(db, staff, { id: a.request.id, date: "2027-01-15", slot: "day" }, today);
  eq([a.request.status, ac.request.status, ac.request.replacesId], ["cancelled", "pending", a.request.id], "申請中の休暇: 元の申請は取り下げ、新しい日付で申請中");
  LA.decideLeave(db, mgr, ac.request.id, "approved", "");
  const ev1 = db.schedule.find((e) => e.id === ac.request.eventId);
  eq(ev1?.date, "2027-01-15", "承認で予定表に「休暇」(1/15)");
  eq(paidLeft(), start - 1, "残日数は 1 日減る");
  // 承認済み → 店舗スタッフが変更 = 承認まで元のまま
  const b = LA.changeLeaveDate(db, staff, { id: ac.request.id, date: "2027-01-18", slot: "day", reason: "家の用事の日が変わった" }, today);
  ok(!b.approved, "承認済みの休暇の変更は店長の承認待ち");
  eq(ac.request.status, "approved", "承認されるまで元の休暇 (1/15) は承認済みのまま");
  ok(db.schedule.some((e) => e.id === ac.request.eventId && e.date === "2027-01-15"), "予定表も元の日付のまま");
  eq(paidLeft(), start - 1, "残日数は二重に減らない");
  eq(L.paidBalance(db, staff.id, today).remaining - L.paidBalance(db, staff.id, today).pending, start - 1, "申請中の表示 (残 − 申請中) も、同じ日数の日付の変更を二重に数えない");
  throws(() => LA.changeLeaveDate(db, staff, { id: ac.request.id, date: "2027-01-19", slot: "day" }, today), "申請中", "変更の申請中に、もう一度は変えられない");
  // 却下 → 元のまま
  LA.decideLeave(db, mgr, b.request.id, "rejected", "その日は人が足りないため");
  eq(ac.request.status, "approved", "却下すると元の休暇 (1/15) のまま");
  // もう一度変更 → 承認で入れ替わる
  const c = LA.changeLeaveDate(db, staff, { id: ac.request.id, date: "2027-01-18", slot: "am" }, today);
  LA.decideLeave(db, mgr, c.request.id, "approved", "");
  eq([ac.request.status, c.request.status], ["cancelled", "approved"], "承認で元の休暇は取消し・新しい日付が承認済み");
  ok(!db.schedule.some((e) => e.id === ac.request.eventId), "元の予定表の「休暇」は消える");
  eq(db.schedule.find((e) => e.id === c.request.eventId)?.date, "2027-01-18", "新しい日付の「休暇」が予定表に入る");
  eq(paidLeft(), start - 0.5, "残日数は新しい日数 (午前 0.5 日) で数え直す");
  // 店長が変えたときはそのまま入れ替わる
  const d = LA.changeLeaveDate(db, mgr, { id: c.request.id, date: "2027-01-20", slot: "day" }, today);
  ok(d.approved, "店長の変更はそのまま反映");
  eq([c.request.status, d.request.status], ["cancelled", "approved"], "元の休暇は取消し・新しい日付は承認済み");
  // 始まった休暇は本人は変えられない (店長はできる)
  const past = { ...d.request, date: "2026-12-10", status: "approved" };
  ok(!P.canChangeLeaveDate(staff, past, today), "始まった (過ぎた) 承認済みの休暇は本人は変えられない");
  ok(P.canChangeLeaveDate(mgr, past, today), "店長は変えられる");
  ok(P.canChangeLeaveDate(staff, { ...past, status: "pending" }, today), "申請中の休暇は本人が変えられる");
  LA.cancelLeave(db, mgr, d.request.id, "後片付け", today);
}

section("7. ■5 休日出勤の日付の変更");
{
  // 先の日付の承認済みの休日出勤 (4. の 1/31 = 振休 1/19 と一緒) を移す
  const r = db.attendanceRequests.find((x) => x.date === "2027-01-31" && x.status === "approved");
  const workId = r.holidayWorkId;
  const compLeave = r.comp.leaveId;
  const ch = TA.changeHolidayWorkDate(db, staff, { id: r.id, date: "2027-02-07", slot: "day", comp: { date: "2027-01-19", slot: "day" } }, today);
  ok(!ch.approved, "店舗スタッフの変更は店長の承認待ち");
  eq(db.holidayWorks.find((w) => w.id === workId)?.date, "2027-01-31", "承認されるまで元の日付のまま");
  eq(L.compAfterWork(db, staff.id, 0, 0), 3, "変更の申請中も未取得を二重に数えない");
  TA.decideAttendanceRequest(db, mgr, ch.request.id, "approved", "");
  eq(db.holidayWorks.find((w) => w.id === workId)?.date, "2027-02-07", "承認で休日出勤 (振休のもと) が 2/7 に移る");
  eq(ch.request.holidayWorkId, workId, "同じ休日出勤の記録を使う (充てた振休はそのまま)");
  eq(db.schedule.find((e) => e.id === ch.request.eventId)?.date, "2027-02-07", "予定表の「休日出勤」も 2/7 に移る");
  eq(r.status, "cancelled", "元の申請は取消し");
  ok(db.leaveRequests.some((l) => l.id === compLeave && l.status === "approved" && l.holidayWorkId === workId), "一緒に決めた振休 (1/19) はそのまま");
  // 振休の日を変える
  const ch2 = TA.changeHolidayWorkDate(db, mgr, { id: ch.request.id, date: "2027-02-07", slot: "day", comp: { date: "2027-01-21", slot: "day" } }, today);
  ok(ch2.approved, "店長の変更はそのまま反映");
  ok(db.leaveRequests.some((l) => l.id === compLeave && l.status === "cancelled"), "前の振休 (1/19) は取り消し");
  ok(db.leaveRequests.some((l) => l.id === ch2.request.comp.leaveId && l.date === "2027-01-21" && l.status === "approved"), "新しい振休 (1/21) が承認済み");
  // 申請中の休日出勤の変更 = 申請し直し
  const p = TA.createAttendanceRequest(db, staff, { userId: staff.id, kind: "holiday_work", date: "2027-02-14", slot: "am", reason: "片付け", comp: { date: "2027-02-15", slot: "am" } }, today);
  const p2 = TA.changeHolidayWorkDate(db, staff, { id: p.request.id, date: "2027-02-21", slot: "am", comp: { date: "2027-02-15", slot: "am" } }, today);
  eq([p.request.status, p2.request.status, p2.request.replacesId], ["cancelled", "pending", p.request.id], "申請中の休日出勤: 元の申請は取り下げ、新しい日付で申請中");
  // 過ぎた休日出勤は変えない
  const done = { ...ch2.request, date: "2026-12-06", status: "approved" };
  ok(!P.canChangeHolidayWorkDate(staff, done, today), "過ぎた休日出勤の日付は変えられない (取り消して申請し直す)");
  ok(!P.canChangeHolidayWorkDate(mgr, done, today), "店長も日付の変更ではなく取消し → 申請し直し");
}

section("8. 日付の変更のくり返し・取消し・終了日 (点検で直したこと)");
{
  const paidLeft = () => L.paidBalance(db, staff.id, today).remaining;
  const start = paidLeft();
  const e = LA.createLeave(db, mgr, { userId: staff.id, leaveType: "paid", date: "2027-02-01", slot: "day" }, today);
  ok(e.approved, "店長が代わりに登録した休暇は承認済み");
  const f = LA.changeLeaveDate(db, staff, { id: e.request.id, date: "2027-02-02", slot: "day" }, today);
  // 変更の申請 (申請中) をもう一度変える: 前の変更の申請は取り下げ、新しい申請も元の休暇を置き換える
  const g = LA.changeLeaveDate(db, staff, { id: f.request.id, date: "2027-02-03", slot: "day" }, today);
  eq([f.request.status, g.request.status, g.request.replacesId, e.request.status], ["cancelled", "pending", e.request.id, "approved"], "変更の申請を変える: 前の変更は取り下げ・元の休暇を置き換える申請になる");
  LA.decideLeave(db, mgr, g.request.id, "approved", "");
  const live = db.leaveRequests.filter((l) => l.userId === staff.id && ["2027-02-01", "2027-02-02", "2027-02-03"].includes(l.date) && l.status === "approved");
  eq(live.map((l) => l.date), ["2027-02-03"], "承認すると休暇は 1 つだけ (元の 2/1 は取消し)");
  eq(paidLeft(), start - 1, "残日数は 1 日分だけ減る");
  // 元の休暇を取り消すと、日付の変更の申請も取り下げる
  const h = LA.changeLeaveDate(db, staff, { id: g.request.id, date: "2027-02-04", slot: "day" }, today);
  LA.cancelLeave(db, mgr, g.request.id, "休暇をやめた", today);
  eq([g.request.status, h.request.status], ["cancelled", "cancelled"], "元の休暇の取消しで、変更の申請も取り下げ (あとから承認して休暇が戻らない)");
  eq(paidLeft(), start, "残日数は元に戻る");
  // 終了日が新しい開始日より前
  const k = LA.createLeave(db, mgr, { userId: staff.id, leaveType: "paid", date: "2027-02-08", endDate: "2027-02-09", slot: "day" }, today);
  throws(() => LA.changeLeaveDate(db, staff, { id: k.request.id, date: "2027-02-15", endDate: "2027-02-09", slot: "day" }, today), "終了日", "終了日が新しい開始日より前なら断る (終了日も直してもらう)");
  // 日数の多い日付への変更は、申請中のあいだ多いほうで数える (二重にも少なくも数えない)
  const k2 = LA.changeLeaveDate(db, staff, { id: k.request.id, date: "2027-02-15", endDate: "2027-02-17", slot: "day" }, today);
  const bal = L.paidBalance(db, staff.id, today);
  eq(bal.remaining, start - 2, "承認されるまで残日数は元の 2 日分");
  eq(bal.remaining - bal.pending, start - 3, "申請中を含めると新しい 3 日分 (元の 2 日と二重に数えない)");
  LA.decideLeave(db, mgr, k2.request.id, "approved", "");
  eq(paidLeft(), start - 3, "承認で新しい 3 日分");
  LA.cancelLeave(db, mgr, k2.request.id, "後片付け", today);
  eq(paidLeft(), start, "後片付けで元に戻る");
  // 振休を取り消した休日出勤は、変更の画面に古い振休の日を出さない
  ok(L.liveHolidayComp(db, { comp: { date: "2027-01-19", slot: "day", leaveId: "no_such_leave" } }) === undefined, "取り消した振休は「振休を取る日」の初期値にしない");
  ok(L.liveHolidayComp(db, { comp: { date: "2027-01-19", slot: "day" } })?.date === "2027-01-19", "まだ振休を作っていない日はそのまま");
}

section("9. 休日出勤の日付の変更のくり返し・取消し");
{
  const r = TA.createAttendanceRequest(db, mgr, { userId: staff.id, kind: "holiday_work", date: "2027-03-07", slot: "day", reason: "納品", comp: { date: "2027-03-08", slot: "day" } }, today);
  ok(r.approved, "店長が代わりに申請した休日出勤は承認済み");
  const hw0 = r.request.holidayWorkId;
  const c1 = TA.changeHolidayWorkDate(db, staff, { id: r.request.id, date: "2027-03-14", slot: "day", comp: { date: "2027-03-08", slot: "day" } }, today);
  const c2 = TA.changeHolidayWorkDate(db, staff, { id: c1.request.id, date: "2027-03-21", slot: "day", comp: { date: "2027-03-08", slot: "day" } }, today);
  eq([c1.request.status, c2.request.status, c2.request.replacesId, r.request.status], ["cancelled", "pending", r.request.id, "approved"], "変更の申請を変える: 前の変更は取り下げ・元の休日出勤を置き換える申請になる");
  TA.decideAttendanceRequest(db, mgr, c2.request.id, "approved", "");
  const works = db.holidayWorks.filter((w) => w.userId === staff.id && w.kind === "work" && w.date.startsWith("2027-03"));
  eq([works.map((w) => w.date), c2.request.holidayWorkId === hw0], [["2027-03-21"], true], "承認で休日出勤は 3/21 に移る (同じ記録・1 つだけ)");
  eq(r.request.status, "cancelled", "元の申請は取消し");
  // 元の休日出勤を取り消すと、日付の変更の申請も取り下げる
  const c3 = TA.changeHolidayWorkDate(db, staff, { id: c2.request.id, date: "2027-03-28", slot: "day", comp: { date: "2027-03-08", slot: "day" } }, today);
  TA.cancelAttendanceRequest(db, mgr, c2.request.id, "休日出勤をやめた");
  eq([c2.request.status, c3.request.status], ["cancelled", "cancelled"], "元の休日出勤の取消しで、変更の申請も取り下げ");
}

summary();
