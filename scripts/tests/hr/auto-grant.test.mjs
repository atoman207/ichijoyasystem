/**
 * 有給の自動の付与 (お客様のご要望 2026-12-24)   node scripts/tests/hr/auto-grant.test.mjs (npm run test:hr)
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";
const store = await imp("lib/db/store.ts");
const L = await imp("lib/hr/leave.ts");
const A = await imp("lib/hr/apply.ts");
const G = await imp("lib/hr/leave-auto-grant.ts");
const R = await imp("lib/hr/leave-auto-grant-run.ts");
const db0 = store.getDb();
const admin = db0.users.find((u) => u.active && u.role === "admin");
const [a, b, c, d] = db0.users.filter((u) => u.active && u.role === "store_staff");
const setup = async (profiles, extra = {}) => store.mutate((db) => {
  db.leaveRequests = []; db.leaveGrants = []; db.holidayWorks = [];
  for (const u of db.users) u.hiredOn = undefined;
  db.settings = db.settings.filter((s) => s.id !== L.HR_SETTINGS_ID && s.id !== L.AUTO_GRANT_ID);
  db.settings.push({ id: L.HR_SETTINGS_ID, value: { profiles, ...extra }, updatedAt: "2031-01-01T00:00:00.000Z" });
});
const at = (day, hm = "00:01") => new Date(`${day}T${hm}:00+09:00`);
const grants = (u) => store.getDb().leaveGrants.filter((g) => g.userId === u.id && g.kind === "grant").map((g) => [g.grantDate, g.days, g.expiresOn]);

section("付与日に 1 回だけ、法定の日数を付与する");
await setup({ [a.id]: { hiredOn: "2010-06-27", baseDate: "2030-12-27", openingBase: "2030-12-27", openingAsOf: "2031-12-20" }, [b.id]: { hiredOn: "2031-06-28" } });
await store.mutate((db) => { db.leaveGrants.push({ id: "op", userId: a.id, kind: "opening", grantDate: "2031-12-20", baseDate: "2030-12-27", expiresOn: "2032-12-26", days: 20, createdBy: "system", createdAt: "x" }, { id: "op2", userId: a.id, kind: "opening", grantDate: "2031-12-20", baseDate: "2029-12-27", expiresOn: "2031-12-26", days: 9, createdBy: "system", createdAt: "x" }); });
await R.runLeaveAutoGrant(at("2031-12-26", "23:59"));
eq(grants(a), [], "付与日の前の日 (日本時間) は付与しない");
await R.runLeaveAutoGrant(at("2031-12-27"));
eq(grants(a), [["2031-12-27", 20, "2033-12-26"]], "付与日の 0:01 に 20 日 (期限は 2 年)");
eq(L.paidRemainingOn(store.getDb(), a.id, "2031-12-27"), 40, "期限の切れた繰越分 9 日は残に入らない (20 + 20)");
await Promise.all([R.runLeaveAutoGrant(at("2031-12-27")), R.runLeaveAutoGrant(at("2031-12-27"))]);
eq(grants(a).length, 1, "何度動かしても 1 回だけ");
await R.runLeaveAutoGrant(at("2031-12-28"));
eq(grants(b), [["2031-12-28", 10, "2033-12-27"]], "新しく入社した社員は 6 か月後に 10 日");
ok(store.getDb().auditLogs.some((l) => l.entity === "leave_grant" && l.userId === "system" && l.summary.includes("自動で 20 日")), "変更履歴に残る");
await R.runLeaveAutoGrant(at("2032-12-27"));
eq(grants(a).map((g) => g[0]), ["2031-12-27", "2032-12-27"], "翌年の付与日にも付与する");

section("本部・管理者が削除した付与は付け直さない");
await store.mutate((db) => { A.removeGrant(db, admin, db.leaveGrants.find((g) => g.userId === b.id && g.grantDate === "2031-12-28").id, "2031-12-28"); });
await R.runLeaveAutoGrant(at("2031-12-29"));
eq(grants(b), [], "削除した付与日には付け直さない");
await R.runLeaveAutoGrant(at("2032-12-28"));
eq(grants(b), [["2032-12-28", 11, "2034-12-27"]], "次の付与日には付与する");

await setup({ [a.id]: { hiredOn: "2010-06-27", baseDate: "2030-12-27", openingBase: "2030-12-27", openingAsOf: "2031-12-20" } });
await R.runLeaveAutoGrant(at("2031-12-27"));
await store.mutate((db) => { A.removeGrant(db, admin, db.leaveGrants[0].id, "2031-12-28"); });
eq(L.suggestGrant(store.getDb(), a, "2032-01-05").date, "2032-12-27", "削除したあとの次の付与日は翌年 (付与日を過ぎた扱いにしない)");
await R.runLeaveAutoGrant(at("2032-12-27"));
eq(grants(a).map((g) => g[0]), ["2032-12-27"], "残日数を取り込んだ社員も、削除した翌年に付与する");

section("自動で付けない社員");
await setup({
  [a.id]: { baseDate: "2031-12-01" },
  [b.id]: { hiredOn: "2020-06-10" },
  [c.id]: { hiredOn: "2031-05-01", baseDate: "2031-11-01" },
  [d.id]: { hiredOn: "2031-06-10", weeklyDays: 3 },
  [admin.id]: { hiredOn: "2010-06-10", openingBase: "2030-12-10" },
});
const plan = G.planAutoGrants(store.getDb(), "2031-12-10");
eq(plan.due.map((x) => [x.user.id, x.days]), [[d.id, 5]], "週 3 日の社員は比例付与 (5 日)。役員は対象外");
const why = (u) => plan.hold.find((h) => h.user.id === u.id)?.reason ?? "";
ok(why(a).includes("雇い入れ日"), "雇い入れ日のない社員は理由を出す");
ok(why(b).includes("残日数が登録されていません"), "これまでの付与が分からない社員は付けない");
ok(why(c).includes("31 日"), "付与日から 31 日より経った付与は付けない");
await setup({ [d.id]: { hiredOn: "2031-06-10" } }, { autoGrant: false });
await R.runLeaveAutoGrant(at("2031-12-10"));
eq(grants(d), [], "設定で止めると付与しない");
await setup({ [d.id]: { hiredOn: "2031-06-10" } });
await store.mutate((db) => { A.addGrant(db, admin, { userId: d.id, grantDate: "2031-12-10", days: 12 }); });
await R.runLeaveAutoGrant(at("2031-12-10"));
eq(grants(d).map((g) => g[1]), [12], "人が先に登録した付与日には重ねない");

section("自動で付与しない社員 (出勤率 8 割未満が続く社員)");
await setup({ [a.id]: { hiredOn: "2012-04-11", baseDate: "2030-10-11", openingBase: "2030-10-11" }, [d.id]: { hiredOn: "2031-04-11" } });
await store.mutate((db) => { A.setNoAutoGrant(db, admin, a.id, true); });
await R.runLeaveAutoGrant(at("2031-10-11"));
eq(grants(a), [], "付与日になっても付与しない");
eq(grants(d).map((g) => g[1]), [10], "ほかの社員には付与する");
eq(G.planAutoGrants(store.getDb(), "2031-10-11").hold, [], "未登録の知らせにも出さない");
await store.mutate((db) => { A.saveProfile(db, admin, a.id, { hiredOn: "2012-04-11", baseDate: "2030-10-11" }); });
eq(L.hrSettings(store.getDb()).profiles[a.id].noAutoGrant, true, "ほかの項目を保存しても設定は残る");
await store.mutate((db) => { A.applyOpeningImport(db, admin, [{ line: 1, user: a, errors: [], warnings: [], asOf: "2031-10-01", baseDate: "2030-10-11", current: 0, carry: 0, comp: 0 }]); });
eq(L.hrSettings(store.getDb()).profiles[a.id].noAutoGrant, true, "残日数を取り込み直しても設定は残る");
await store.mutate((db) => { A.setNoAutoGrant(db, admin, a.id, false); });
await R.runLeaveAutoGrant(at("2031-10-12"));
eq(grants(a).map((g) => g[1]), [20], "元に戻すと付与する");
summary();
