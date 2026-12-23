/**
 * キャスタイムの勤務記録表 (PDF) からの引き継ぎと出勤表 (お客様のご依頼 2026-12-21)
 *   node scripts/tests/hr/castime-1221.test.mjs   (npm run test:hr)
 * 1. 勤務記録表の文字 (pdftotext -layout) を社員ごとに読む (勤務日数・勤務時間・休暇の消化 / 付与 / 残・日ごとの記録)
 * 2. 労務士へ送る勤務表 (12 月分) を作る: 残業 = シフト外残業 − 固定残業・遅刻早退・パートの出勤時間・備考 (振休消化・休日出勤・インセンティブ (Google 口コミ))・役員は載せない
 * 3. 有給・振休の残日数 (締めの日) の取込: 合計だけの有給を古い付与から使う決まりで当年度分・繰越分に分ける
 * 4. 出勤表 (上の 5 つの数字と日ごとの区分)
 * 社員の名前はサンプルデータの社員と架空の名前だけ (harness.mjs)
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const CR = await imp("lib/hr/castime-record.ts");
const CM = await imp("lib/hr/castime-month.ts");
const AB = await imp("lib/hr/attendance-build.ts");
const LI = await imp("lib/hr/leave-import.ts");
const LA = await imp("lib/hr/apply.ts");
const L = await imp("lib/hr/leave.ts");
const SS = await imp("lib/hr/simple-sheet.ts");
const T = await imp("lib/hr/timecard.ts");

const db = store.getDb();
for (const k of ["attendanceDays", "attendanceRequests", "attendanceMonths", "attendanceLines", "leaveRequests", "leaveGrants", "holidayWorks"]) db[k] = [];
const staff = db.users.filter((u) => u.active && u.role === "store_staff");
const [a, b, p] = staff;
const boss = db.users.find((u) => u.active && u.role === "admin");
const hq = db.users.find((u) => u.active && (u.role === "hq_staff" || u.role === "admin"));
// パートの区分 (勤怠の設定)
const att = T.attendanceSettings(db);
db.settings = db.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID);
db.settings.push({ id: T.ATTENDANCE_SETTINGS_ID, value: { ...att, profiles: { ...att.profiles, [p.id]: { ...(att.profiles[p.id] ?? {}), category: "part", rates: [{ from: "2026-01-01", yen: 1000 }] } } } });

const nm = (u) => u.name.replace(/\s/g, "");
const head = (dept, name, id) => ` 部署名 ${dept}       氏名 ${name} 会員ID ${id}                        勤務記録表                              集計対象月 2026年12月              出力日 2026年12月20日              集計状況          出力`;
const COUNT_HEAD = "出勤 全日欠勤 遅刻 早退 深夜 所休出勤 法休出勤 所休 法休                           勤務 休憩 シフト 所定労働 残業 シフト外残業 法定内残業 法定外残業 深夜労働 所休労働 法休労働 全日欠勤 欠勤 遅刻 早退";
const LEAVE_HEAD = "  有休     振休  代休 独自休暇               有休     振休      代休 独自休暇            有休      振休       代休 独自休暇                      有休              振休              代休            独自休暇";
const page = ({ dept = "畳部", name, id = "m1", d, t, lv, days }) =>
  [
    head(dept, name, id),
    "                表示切替                                            集計方法                                                                  法定計算用",
    "  0:00 00日 給与計算(A～F) 通常 非表示                     通常労働制 シフト 月毎1分単位切り上げ 集計しない                            164:14          0:00       34:08      0:00         0:00        0:00",
    "                 勤務日数                                                                                             勤務時間",
    COUNT_HEAD,
    `${d.map((x) => `${x}日`).join(" ")}               ${t.join(" ")}`,
    "       休暇消化時間(集計月)                    休暇付与時間(集計月)                        休暇残時間(集計時点)                                        休暇残時間/休暇消化予定時間(出力日時点)",
    LEAVE_HEAD,
    lv,
    "                                                                             特殊日集計",
    "      休業        教育            特別休暇",
    "      0日        0日             0日",
    "      日付              シフト                 実績              勤務状況                 勤務 休憩 シフト外 (A)                (B)       (C)   (D)        (E)   (F)             特殊日",
    " 合計(丸め済み)               -                  -                  -               198:22 31:30 24:52 164:14 0:00 34:08 0:00 0:00 0:00                              -",
    ...days,
    "                                                                                                                                                  集計処理バージョン： v20261125",
  ].join("\n");
const DAYS = [
  "  11月21日(土)        08:00～17:20        07:45～17:20         勤務(振休)               9:20 0:00 0:00 8:00 0:00 1:20                 0:00        -     -",
  "  11月22日(日)             -                  -                法休(振休消化 08/30)     0:00 0:00 0:00      -          -         -      -       0:00 0:00",
  "  11月24日(火)        08:00～12:00        07:49～13:12         勤務(有休)               4:57 0:15 1:12 4:57 0:00 0:00                 0:00        -     -",
  "  11月25日(水)        08:00～17:20        07:40～18:00           勤務                 8:30 1:30 0:40 8:00 0:00 0:30                 0:00        -     -",
  "  11月26日(木)             -                  -                有休                 0:00 0:00 0:00 0:00 0:00 0:00                 0:00        -     -",
  "  12月19日(土)        07:55～17:20        07:26～17:38         所休出勤                 9:43 0:00 0:18 0:38 0:00 9:05                0:00        -     -",
  "  12月20日(日)        07:55～17:20        07:40～17:30         予定(休出)               9:35 0:00 0:10     -          -         -      -       9:35 0:00",
];
const text = [
  // a: 職人 (固定残業 30 時間)。シフト外残業 35:30 → 残業 5:30。有休 1.5 日・振休 1 日・休日出勤 2 日
  page({ name: nm(a), d: [24, 0, 0, 0, 0, 1, 1, 3, 5], t: ["192:21", "30:30", "181:40", "172:20", "37:30", "35:30", "2:52", "23:06", "0:00", "9:43", "9:35", "0:00", "0:00", "0:00", "0:00"], lv: "   1.5日 1日 0日 0日                     0日 0日 0日 0日                       33日 1.5日 0日 0日                                32日 /1日         1.5日 /0日           0日 /0日         0日 /0日", days: DAYS }),
  // b: シフト外残業 24:52 (固定残業以内)・遅刻 0:04 + 早退 0:10
  page({ dept: "玉名店", name: ` ${b.name} `.trim(), id: "32", d: [23, 0, 1, 1, 0, 0, 0, 2, 5], t: ["198:22", "31:30", "173:30", "171:40", "24:52", "24:52", "4:32", "34:08", "0:00", "0:00", "0:00", "0:00", "0:00", "0:04", "0:10"], lv: "   0日 0日 0日 0日                     10日 0日 0日 0日                       10日 0日 0日 0日                                10日 /0日         0日 /0日           0日 /0日         0日 /0日", days: DAYS }),
  // p: パート (勤務 63:11・欠勤 7 日)
  page({ dept: "襖部", name: nm(p), d: [12, 7, 1, 3, 0, 0, 0, 4, 5], t: ["63:11", "10:00", "70:00", "63:08", "0:03", "0:03", "0:03", "0:00", "0:00", "0:00", "0:00", "56:00", "56:00", "0:47", "4:25"], lv: "   0日 0日 0日 0日                     0日 0日 0日 0日                       45日 0日 0日 0日                                45日 /0日         0日 /0日           0日 /0日         0日 /0日", days: DAYS.slice(3, 4) }),
  // 役員・分からない人
  page({ dept: "TOP", name: nm(boss), d: [20, 0, 0, 0, 0, 0, 0, 5, 5], t: Array(15).fill("0:00"), lv: "   0日 0日 0日 0日                     0日 0日 0日 0日                       20日 0日 0日 0日                                20日 /0日         0日 /0日           0日 /0日         0日 /0日", days: DAYS.slice(3, 4) }),
  page({ dept: "TOP", name: "架空太郎", d: [20, 0, 0, 0, 0, 0, 0, 5, 5], t: ["160:00", "30:00", "160:00", "160:00", "1:00", "1:00", "0:00", "0:00", "0:00", "0:00", "0:00", "0:00", "0:00", "0:00", "0:00"], lv: "   0日 0日 0日 0日                     0日 0日 0日 0日                       5日 0日 0日 0日                                5日 /0日         0日 /0日           0日 /0日         0日 /0日", days: DAYS.slice(3, 4) }),
].join("\f");

section("1. 勤務記録表を読む");
const parsed = CR.parseCastimeText(text);
{
  eq(parsed.problems, [], "読めない箇所はない");
  eq(parsed.records.length, 5, "1 ページ = 1 人");
  const r = parsed.records[0];
  eq([r.yearMonth, r.outputOn, r.from, r.to], ["2026-12", "2026-12-20", "2026-11-21", "2026-12-20"], "集計対象月・出力日・締めの期間 (11 月の行は前の年ではなく 2026 年)");
  eq([r.attendDays, r.scheduledOffWorkDays, r.legalOffWorkDays, r.outsideMin, r.scheduledOffMin, r.legalOffMin], [24, 1, 1, 35 * 60 + 30, 9 * 60 + 43, 9 * 60 + 35], "勤務日数・シフト外残業・休日の労働");
  eq([r.taken.paid, r.taken.comp, r.remaining.paid, r.remaining.comp, r.scheduled.paid], [1.5, 1, 33, 1.5, 1], "休暇の消化・残 (集計時点)・出力日より後の予定 (1.5 日も読む)");
  eq(r.days.map((d) => d.status), ["勤務(振休)", "法休(振休消化 08/30)", "勤務(有休)", "勤務", "有休", "所休出勤", "予定(休出)"], "勤務状況は空白を含んでもそのまま");
  eq([r.days[0].in, r.days[0].out, r.days[0].workedMin, r.days[1].in, r.days[2].breakMin, r.days[2].outsideMin], ["07:45", "17:20", 560, undefined, 15, 72], "日ごとの打刻・勤務・休憩・シフト外");
  eq(r.days.map((d) => CR.castimeDayKind(d.status)), ["work", "comp", "paid_half", "work", "paid", "holiday_work", "holiday_work"], "区分 (振休消化・半日の有休・休日出勤)");
  eq(parsed.records[1].name, b.name, "氏名に空白があっても読む");
  ok(CR.parseCastimeText("ただの文書").problems.length === 1, "勤務記録表でない文字は読めないと知らせる");
}

section("2. 労務士へ送る勤務表 (12 月分)");
{
  // Google 口コミ (11 月の投稿 = 12 月分の現金のインセンティブ)
  db.reviews = [...(db.reviews ?? []).filter((r) => !String(r.id).startsWith("rv_ct")), { id: "rv_ct1", userId: a.id, storeId: a.storeId, postedOn: "2026-11-15", points: 3, stars: 5, createdAt: "2026-11-15T00:00:00.000Z" }];
  const built = CM.buildCastimeMonth(db, parsed.records, "2026-12-21");
  const line = (u) => built.lines.find((l) => l.userId === u.id);
  eq(built.yearMonth, "2026-12", "対象月");
  const la = line(a);
  eq([la.kind, la.workDays, la.overtime, la.paidLeaveDays, la.source], ["staff", 24, "5:30", 1.5, "import"], "残業 = シフト外残業 35:30 − 固定残業 30:00 = 5:30・有給 1.5 日");
  ok(la.note?.startsWith("振休消化1日 休日出勤2日"), `備考に振休消化・休日出勤 (${la.note})`);
  ok(la.note?.includes("インセンティブ￥3,000（現金）"), "備考に Google 口コミのインセンティブ (11 月の 3 点 × 1,000 円・現金)");
  // 口コミの担当者・写真 (点数) を直すと、勤務表を作り直したときに備考へ入る。集計を始める日より前の口コミは入らない
  db.reviews = [
    ...(db.reviews ?? []).filter((r) => !String(r.id).startsWith("rv_ct")),
    { id: "rv_ct1", userId: b.id, storeId: a.storeId, postedOn: "2026-11-15", points: 3, stars: 5, createdAt: "2026-11-15T00:00:00.000Z" },
    { id: "rv_ct2", userId: a.id, storeId: a.storeId, postedOn: "2026-11-20", points: 2, stars: 5, hasPhoto: false, createdAt: "2026-11-20T00:00:00.000Z" },
    { id: "rv_ct3", userId: a.id, storeId: a.storeId, postedOn: "2026-11-21", points: 3, stars: 5, uncounted: "before_count", createdAt: "2026-11-21T00:00:00.000Z" },
  ];
  const rebuilt = CM.buildCastimeMonth(db, parsed.records, "2026-12-21");
  const line2 = (u) => rebuilt.lines.find((l) => l.userId === u.id);
  ok(!line2(a).note?.includes("インセンティブ￥3,000"), "担当者を変えた口コミは、元の担当者の備考から外れる");
  ok(line2(b).note?.includes("インセンティブ￥3,000（現金）"), "担当者を変えた口コミは、新しい担当者の備考に入る");
  ok(line2(a).note?.includes("インセンティブ￥2,000（現金）"), "写真なしの 2 点は 2,000 円");
  db.reviews.find((r) => r.id === "rv_ct2").points = 3;
  db.reviews.find((r) => r.id === "rv_ct2").hasPhoto = true;
  const photo = CM.buildCastimeMonth(db, parsed.records, "2026-12-21").lines.find((l) => l.userId === a.id);
  ok(photo.note?.includes("インセンティブ￥3,000（現金）"), "写真ありにして 3 点になると 3,000 円");
  ok(!photo.note?.includes("6,000") && !photo.note?.includes("￥6,000"), "集計を始める日より前の口コミは支給に入れない");
  eq([la.calc.paidRemaining, la.calc.compRemaining, la.calc.targetMin, la.calc.fixedMin], [33, 1.5, 2130, 1800], "計算の内訳に残日数と固定残業");
  ok(la.calc.warnings.some((w) => w.includes("出力日より後の休暇の予定 (有休 1 日")), "出力日より後の休暇の予定は新システムで登録するよう知らせる");
  const lb = line(b);
  eq([lb.overtime, lb.lateEarly, lb.absenceDays], [undefined, "0:14", undefined], "固定残業以内は残業なし・遅刻 + 早退");
  const lp = line(p);
  eq([lp.kind, lp.workHours, lp.hourlyRate, lp.absenceDays, lp.overtime], ["part", "63:11", 1000, undefined, undefined], "パートは出勤時間と時給 (欠勤・残業の欄なし)");
  ok(!built.lines.some((l) => l.userId === boss.id), "役員は載せない");
  const unknown = built.lines.find((l) => l.name === "架空太郎");
  ok(unknown && !unknown.userId && unknown.calc.warnings.some((w) => w.includes("社員が見つかりません")), "分からない人は氏名のまま載せて知らせる");
  const missing = built.lines.filter((l) => l.source === "manual" && l.userId);
  ok(missing.every((l) => l.calc.warnings[0].includes("勤務記録表にありません")), "勤務記録表にない社員は空の行 (手で入れる)");
  const ms = CM.matchCastimeRecords(db, parsed.records);
  ok(CM.castimeImportSummary(built, ms).includes("役員のため"), "取り込みの文に載せなかった人");
  // 書き込み (下書き・取込の印)
  const res = AB.applyBuiltMonth(db, built, { userId: hq.id, now: "2026-12-21T01:00:00.000Z", makeId: (x) => `${x}_${Math.random().toString(36).slice(2, 8)}`, sourceLabel: CM.CASTIME_SOURCE_LABEL });
  eq([res.month.status, res.month.sourceLabel], ["draft", CM.CASTIME_SOURCE_LABEL], "下書きの勤務表 (キャスタイムの勤務記録表から作成)");
}

section("3. 有給・振休の残日数 (締めの日) の取込");
{
  await store.mutate((d) => {
    LA.saveProfile(d, hq, a.id, { hiredOn: "2015-06-21" });
    LA.saveProfile(d, hq, b.id, { hiredOn: "2025-12-01" });
    LA.saveProfile(d, hq, p.id, { hiredOn: "2016-06-21" });
  });
  const t = LI.castimeBalanceTable(parsed.records, "CastimeStamp_勤務記録表.pdf");
  eq(LI.findHead(t)?.kind, "balance", "残日数の表として読む");
  const plan = LI.planLeaveImport(store.getDb(), [t], "2026-12-21");
  const row = (u) => plan.balances.find((x) => x.user?.id === u.id);
  const ra = row(a);
  eq([ra.opening?.asOf, ra.opening?.current, ra.opening?.carry, ra.opening?.comp, ra.errors], ["2026-12-20", 20, 13, 1.5, []], "33 日 = 当年度分 20 日 (今回の付与) + 繰越分 13 日・振休 1.5 日・時点は締めの日");
  ok(ra.warnings.some((w) => w.includes("当年度分 20 日・繰越分 13 日 に分けました")), "分けたことを知らせる");
  const rb = row(b);
  eq([rb.opening?.current, rb.opening?.carry, rb.errors], [10, 0, []], "今回の付与以下はすべて当年度分");
  ok(rb.warnings.some((w) => w.includes("繰越分は使い切っています")), "古い付与から使う決まりで当年度分と知らせる");
  ok(row(p).errors.some((e) => e.includes("前回の付与")), "2 回の付与より多い残り (45 日) は内訳を求める");
  ok(plan.balances.some((x) => x.skipped?.includes("退職") || x.skipped?.includes("アカウントのない")) || plan.balances.some((x) => x.raw.startsWith("架空太郎") && x.errors.length), "分からない人は登録しない");
}

section("4. 残日数の取込と、予定表の締め後の休暇");
{
  const today = "2026-12-23";
  db.schedule = db.schedule.filter((e) => e.kind !== "leave");
  const beforeId = "ev_sched_paid";
  db.schedule.push({ id: beforeId, title: `${a.name} 有休`, kind: "leave", date: "2026-12-21", storeId: a.storeId, assigneeIds: [a.id], source: "manual" });
  db.schedule.push({ id: "ev_sched_unknown", title: `${hq.name} 休み`, kind: "leave", date: "2027-01-09", storeId: a.storeId, assigneeIds: [hq.id], source: "manual" });
  db.schedule.push({ id: "ev_sched_old", title: `${b.name} 有休`, kind: "leave", date: "2026-12-10", storeId: b.storeId, assigneeIds: [b.id], source: "manual" });
  const t = LI.castimeBalanceTable(parsed.records, "CastimeStamp_勤務記録表.pdf");
  const plan = LI.planLeaveImport(store.getDb(), [t], today);
  const neu = plan.scheduleLeaves.filter((l) => l.status === "new");
  eq(neu.map((l) => [l.user?.id, l.date, l.leaveType, l.slot]), [[a.id, "2026-12-21", "paid", "day"]], "締めの翌日以降の有給だけ登録する");
  ok(plan.scheduleLeaves.some((l) => l.user?.id === hq.id && l.status === "skip" && (l.note ?? "").includes("区別")), "種類の分からない休みは登録しない");
  ok(!plan.scheduleLeaves.some((l) => l.date === "2026-12-10"), "締めの日までの予定表の休暇は出さない (残日数に入っている)");
  const paidBefore = LI.planLeaveImport(store.getDb(), [t], today).balances.find((x) => x.user?.id === a.id)?.opening;
  const res = await store.mutate((d) => LA.applyLeaveImport(d, hq, LI.planLeaveImport(d, [t], today), today));
  eq(res.failed, [], "休暇の登録で失敗しない");
  ok(res.leaves >= 1, "予定表の締め後の有給を休暇として登録する");
  const now = store.getDb();
  const req = now.leaveRequests.find((r) => r.userId === a.id && r.date === "2026-12-21" && r.status === "approved");
  ok(req && req.eventId === beforeId, "予定表の今の休みを使い回す");
  eq(now.schedule.filter((e) => e.kind === "leave" && e.date === "2026-12-21" && e.assigneeIds.includes(a.id)).length, 1, "同じ日の休暇を二重に載せない");
  eq(L.paidBalance(now, a.id, "2026-12-20").remaining, (paidBefore.current + paidBefore.carry) - 1, "締め後の有給 1 日を残りから差し引く");
  ok(!now.leaveRequests.some((r) => r.userId === hq.id && r.date === "2027-01-09"), "種類の分からない休みは申請にしない");
  const again = await store.mutate((d) => LA.applyLeaveImport(d, hq, LI.planLeaveImport(d, [t], today), today));
  eq(again.failed, [], "もう一度取り込んでも失敗しない");
  eq(store.getDb().leaveRequests.filter((r) => r.userId === a.id && r.date === "2026-12-21" && r.status === "approved").length, 1, "もう一度取り込んでも二重に登録しない");
}

section("5. 出勤表");
{
  const r = parsed.records[0];
  const sh = SS.simpleFromCastime(r, { part: false, fixedMin: 1800, showBalance: true });
  eq([sh.attendDays, sh.workedMin, sh.overtimeMin, sh.overFixedMin, sh.paidTaken, sh.paidRemaining, sh.compTaken, sh.compRemaining, sh.holidayWorkDays], [24, 192 * 60 + 21, 2130, 330, 1.5, 33, 1, 1.5, 2], "上の数字: 出勤日数・実働・残業 (固定を超えた分も)・有給と振休の取得と残り・休日出勤");
  eq(sh.days.map((d) => d.label), ["出勤", "振休", "出勤・有給 (半日)", "出勤", "有給", "休日出勤", "休日出勤"], "日ごとの区分");
  eq([sh.days[0].memo, sh.days[1].memo, sh.days[3].memo], ["勤務(振休)", "法休(振休消化 08/30)", ""], "区分に表せない表記はメモにそのまま");
  eq(SS.simpleFromCastime(r, { part: false, fixedMin: 1800, showBalance: false }).paidRemaining, undefined, "残日数を見られない人には出さない");
  ok(SS.beforeTimecards("2026-12-21", "2026-12-20") && !SS.beforeTimecards("2026-12-21", "2027-01-20"), "打刻を使う前の月だけ勤務記録表で見る");
  const sum = T.periodSummary(db, a, "2027-01-21", "2027-02-20", "2026-12-21");
  const s2 = SS.simpleFromSummary(sum, true);
  eq([s2.source, s2.days.length, s2.attendDays], ["timecard", 31, 0], "打刻の月は同じ形で打刻から");
}

summary();
