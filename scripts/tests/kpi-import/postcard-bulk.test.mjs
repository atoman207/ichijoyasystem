/**
 * アンケートはがきをまとめて読み取る (お客様のご要望 2026-12-10「■9」: 一括読み取り・略字の認識・店舗と担当の紐付け・自動の集計)
 *   node scripts/tests/kpi-import/postcard-bulk.test.mjs   (npm run test:kpi-import)
 * 1. 手書きの担当の名前 → 社員 (氏名・名字・名前・旧字体・読み・書き始め・1 文字の略字・社長・店舗で決める・決まらなければ空)
 * 2. はがきの担当の順番 (確定した作業の担当 > 手書き > 予定の担当者)・社員に当たらない名前
 * 3. 一覧の 1 行 (登録できる / 要確認 / 登録済みと同じ / 読み取れない)
 * 4. まとめての登録 (書類取込と同じ決まり: 案件・担当・経過メモ・二重を断る)
 * 5. AI への注意 (担当の名前は書かれたとおり)
 * データはすべて架空
 */
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
for (const k of Object.keys(process.env)) if (/^(OPENAI_|ANTHROPIC_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
process.env.DATA_BACKEND = "json";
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

const SL = await imp("lib/survey-link.ts");
const SB = await imp("lib/survey-bulk.ts");
const SR = await imp("lib/survey-register.ts");

const user = (id, name, kana, storeId, extra = {}) => ({ id, name, kana, storeId, role: "store_staff", active: true, email: `${id}@example.test`, ...extra });
const users = [
  user("u_yamada", "山田 太郎", "ヤマダ タロウ", "koshi"),
  user("u_taka", "髙橋 花子", "タカハシ ハナコ", "tamana"),
  user("u_yamaguchi", "山口 次郎", "ヤマグチ ジロウ", "tamana"),
  user("u_ueno", "上野 誠", "ウエノ マコト", "hq", { title: "代表取締役社長", role: "admin" }),
  user("u_suga", "菅 光", "スガ ヒカル", "chuo"),
  user("u_old", "山本 一郎", "ヤマモト イチロウ", "koshi", { active: false }),
];

section("1. 手書きの担当の名前 → 社員");
{
  const m = (n, s) => SL.matchStaff(users, n, s);
  eq(m("山田 太郎"), ["u_yamada"], "氏名");
  eq(m("山田"), ["u_yamada"], "名字だけ");
  eq(m("太郎"), ["u_yamada"], "名前だけ");
  eq(m("山田さん"), ["u_yamada"], "「さん」を外す");
  eq(m("山田店長"), ["u_yamada"], "肩書き (店長) を外す");
  eq(m("高橋"), ["u_taka"], "旧字体 (髙) で登録した社員を「高」で書いても当たる");
  eq(m("やまだ"), ["u_yamada"], "ひらがなの読み");
  eq(m("ヤマグチ"), ["u_yamaguchi"], "カタカナの読み");
  eq(m("山田太"), ["u_yamada"], "氏名の書き始め (2 文字以上)");
  eq(m("髙"), ["u_taka"], "1 文字の略字 (名字の 1 文字目)");
  eq(m("上"), ["u_ueno"], "1 文字の略字 (上野)");
  eq(m("誠"), ["u_ueno"], "名前の 1 文字");
  eq(m("ス"), ["u_suga"], "カタカナ 1 文字 = 読みの頭");
  eq(m("社長"), ["u_ueno"], "「社長」= 肩書きに社長のある社員");
  eq(m("社"), ["u_ueno"], "「社」= 社長");
  eq(m("山"), [], "「山」は山田・山口の 2 人に当たるので、店舗が分からなければ決めない");
  eq(m("山", "koshi"), ["u_yamada"], "はがきの店舗 (合志店) の社員が 1 人なら、その人");
  eq(m("山", "tamana"), ["u_yamaguchi"], "はがきの店舗 (玉名店) の社員が 1 人なら、その人");
  eq(m("山田、髙"), ["u_yamada", "u_taka"], "「、」で区切った 2 人");
  eq(m("山田・山田"), ["u_yamada"], "同じ人は 1 回");
  eq(m("鈴木"), [], "社員にいない名前は空 (間違えて担当にしない)");
  eq(m("山本"), [], "無効 (退職) の社員には当てない");
  eq(m(""), [], "空");
}

const order = (id, number, extra = {}) => ({ id, number, customerId: "c1", storeId: "koshi", title: "畳表替え", status: "completed", contractDate: "2031-05-01", workerIds: [], progressNotes: [], ...extra });
const confirmed = order("o1", "O-2031-0123", { workStaff: { survey: ["u_ueno"], pickup: ["u_yamada"], delivery: ["u_yamada"], install: [], confirmedAt: "2031-05-10T00:00:00Z" } });
const plain = order("o2", "O-2031-0124", { workerIds: ["u_yamaguchi"], storeId: "tamana" });

section("2. はがきの担当の順番");
{
  const base = { users, schedule: [], quotes: [], inquiries: [] };
  const s1 = SB.postcardStaff(base, { salesName: "鈴木", craftsmanName: "菅" }, confirmed, "koshi");
  eq([s1.salesUserId, s1.deliveryUserIds, s1.from], ["u_ueno", ["u_suga"], "written"], "はがきの「工事担当」の記入が優先、書かれていない (当たらない) 欄は確定した作業の担当");
  const w = SB.postcardStaff(base, { salesName: "髙", craftsmanName: "山田、上野" }, confirmed, "koshi");
  eq([w.salesUserId, [...w.deliveryUserIds].sort(), w.from], ["u_taka", ["u_ueno", "u_yamada"], "written"], "③ = はがきの「工事担当」に書かれた全員 (確定した作業の担当より先)");
  ok(w.differs.some((d) => d.startsWith("② 営業担当")) && w.differs.some((d) => d.startsWith("③ 工事担当")), `作業の担当と違うときは知らせる (${w.differs.join(" / ")})`);
  eq(SB.postcardStaff(base, { craftsmanName: "山田" }, confirmed, "koshi").differs, [], "作業の担当にいる人だけなら知らせない");
  eq(s1.unmatched, ["鈴木"], "社員に当たらない手書きの名前を知らせる");
  const s2 = SB.postcardStaff(base, { salesName: "髙", craftsmanName: "山" }, plain, "tamana");
  eq([s2.salesUserId, s2.deliveryUserIds, s2.from], ["u_taka", ["u_yamaguchi"], "written"], "略字も読む。「営業担当」の人は「工事担当」に書かれていなければ ③ に入れない");
  const s3 = SB.postcardStaff(base, {}, plain, "tamana");
  eq([s3.salesUserId, s3.deliveryUserIds, s3.from], [undefined, ["u_yamaguchi"], "auto"], "手書きがなければ予定の担当者 (受注の施工担当)");
  const s4 = SB.postcardStaff(base, {}, undefined, "koshi");
  eq([s4.salesUserId, s4.deliveryUserIds, s4.from], [undefined, [], "none"], "案件も手書きもなければ空");
}

section("2b. 写真から登録済みのはがきを、はがきの「工事担当」の記入にそろえる手直し");
{
  const DF = await imp("lib/data-fix/survey-staff-1214.ts");
  const sv = (id, extra) => ({ id, storeId: "koshi", source: "capture", craftsmanName: "山田", craftsmanUserId: "u_ueno", deliveryUserIds: ["u_ueno"], ...extra });
  const plan = DF.planWrittenStaff({ users, surveys: [sv("a", {}), sv("b", { deliveryUserIds: ["u_yamada"] }), sv("c", { source: "manual" }), sv("d", { craftsmanName: "山田、鈴木" }), sv("e", { craftsmanName: "" }), sv("f", { source: "import" })] });
  eq(plan.map((r) => [r.survey.id, r.before, r.after]), [["a", ["u_ueno"], ["u_yamada"]]], "違うはがきだけ (手入力・移行・社員に当たらない名前のあるはがきは変えない)");
}

const admin = { id: "u_admin", name: "管理 者", role: "admin", storeId: "hq", active: true };
const ex = (extra = {}) => ({ postcardNo: "14638", orderNumber: "O-2031-0123", _countMonth: "2031-05", phoneScore: 5, salesScore: 4, craftsmanScore: 5, finishScore: 5, priorityList: ["対応"], mediaList: ["店舗"], comment: "", salesName: "", craftsmanName: "", ...extra });
const doc = (id, extracted, extra = {}) => ({ id, kind: "survey_postcard", fileName: `${id}.jpg`, uploadedBy: "u_admin", storeId: "koshi", uploadedAt: "2031-05-21T01:00:00.000Z", status: "extracted", extracted, confidence: 0.9, ...extra });
function makeDb() {
  return {
    users: [...users, admin],
    stores: [{ id: "koshi", name: "合志店", kind: "store" }, { id: "nishi", name: "西店", kind: "store" }, { id: "tamana", name: "玉名店", kind: "store" }, { id: "hq", name: "本部", kind: "hq" }],
    customers: [{ id: "c1", name: "架空 一郎", storeId: "koshi" }],
    orders: [confirmed, plain].map((o) => ({ ...o, progressNotes: [] })),
    schedule: [],
    quotes: [],
    inquiries: [],
    surveys: [],
    attachments: [],
    settings: [],
    auditLogs: [],
    documents: [
      doc("d_ready", ex()),
      doc("d_noscore", ex({ postcardNo: "T339", orderNumber: "O-2031-0124", phoneScore: undefined, salesName: "鈴木" })),
      doc("d_noorder", ex({ postcardNo: "", orderNumber: "" })),
      doc("d_failed", { _error: "時間切れ" }, { status: "failed" }),
      doc("d_done", ex({ postcardNo: "13400" }), { status: "confirmed", linkedType: "survey", linkedId: "sv_x" }),
      doc("d_old", ex({ postcardNo: "13401" }), { uploadedAt: "2030-01-01T00:00:00.000Z" }),
      doc("d_tamana", ex({ postcardNo: "T402", orderNumber: "O-2031-0124" }), { storeId: "tamana" }),
    ],
  };
}

section("3. 一覧の 1 行");
{
  const db = makeDb();
  const now = new Date("2031-05-22T00:00:00Z");
  const pending = SB.pendingPostcards(db, admin, { now }).map((d) => d.id);
  eq(pending, ["d_ready", "d_noscore", "d_tamana", "d_noorder", "d_failed"], "読み取り済み・未登録・90 日以内のはがきを左上のナンバー順 (登録済み・古いものは出さない。番号のないものは後ろ)");
  const koshiStaff = { id: "u_k", name: "合志 社員", role: "store_staff", storeId: "koshi", active: true };
  eq(SB.pendingPostcards(db, koshiStaff, { now }).map((d) => d.id).includes("d_tamana"), false, "店舗の社員はほかの店舗のはがきを見ない");
  const row = (id) => SB.postcardRow(db, admin, db.documents.find((d) => d.id === id));
  const r = row("d_ready");
  eq([r.status, r.orderId, r.orderHow, r.storeId, r.salesUserId, r.deliveryUserIds, r.staffFrom], ["ready", "o1", "order_number", "koshi", "u_ueno", ["u_yamada"], "saved"], "受注番号の書かれたはがき: 案件・店舗・担当が決まり、そのまま登録できる");
  eq(r.scores, [5, 4, 5, 5], "①〜④");
  const c = row("d_noscore");
  eq(c.scores, [3, 4, 5, 5], "① に○がない → 3 (普通)");
  eq(c.status, "check", "社員に当たらない名前 → 要確認");
  ok(!c.reasons.some((x) => x.includes("①")) && c.reasons.some((x) => x.includes("鈴木")), "理由: 手書きの担当「鈴木」(○なしは要確認にしない)");
  eq(c.storeId, "tamana", "店舗ははがき No. の決まり (玉名店)");
  const n = row("d_noorder");
  eq(n.status, "check", "番号の読めていないはがき → 要確認");
  ok(n.reasons.some((x) => x.includes("読めていません")), "理由: はがき No.・受注番号が読めていない");
  db.documents.push(doc("d_overlap", ex({ postcardNo: "14650", craftsmanName: "山田", salesName: "", _aiWarnings: ["3段目の左から2枚目と3枚目は、下部の端がわずかに重なっています。", "① は○が付いていないため 3 (普通) として扱いました"] })));
  eq(row("d_overlap").status, "ready", "重なりや○なしの注意だけでは要確認にしない");
  db.documents.push(doc("d_nocase", ex({ postcardNo: "13320", orderNumber: "", craftsmanName: "山田", salesName: "山田" })));
  eq([row("d_nocase").status, row("d_nocase").storeId], ["ready", "nishi"], "案件がなくても店舗と担当が決まれば登録できる");
  eq(row("d_failed").status, "failed", "読み取れなかったはがき");
  db.surveys.push({ id: "sv_prev", postcardNo: "14638", storeId: "koshi", countMonth: "2031-05", receivedAt: "2031-05-02T00:00:00Z" });
  eq(row("d_ready").status, "duplicate", "同じはがき No. (同じ店舗・同じ年度) が登録済み → 登録しない");
  db.surveys.push({ id: "sv_nishi", postcardNo: "13337", storeId: "nishi", countMonth: "2031-05", receivedAt: "2031-05-02T00:00:00Z" });
  db.documents.push(doc("d_nishi2", ex({ postcardNo: "13337", orderNumber: "", craftsmanName: "山田", salesName: "山田" })));
  eq(row("d_nishi2").status, "ready", "西店の 13337 は登録済みでも、点数の違う 2 枚目は別のお客様のはがきとして登録できる");
  Object.assign(db.surveys.at(-1), { phoneScore: 5, salesScore: 4, craftsmanScore: 5, finishScore: 5, comment: "ありがとう" });
  eq([row("d_nishi2").status, row("d_nishi2").sharedSurveyIds, row("d_nishi2").fix], ["check", ["sv_nishi"], ["no"]], "点数が同じなら、登録済みのはがきと見比べてもらう");
  ok(!row("d_nishi2").orderId, "同じ番号のアンケートがすでにあれば、先の案件には付けない");
  db.documents.push(doc("d_closed", ex({ postcardNo: "13338", orderNumber: "", craftsmanName: "山田", salesName: "山田" }), { status: "confirmed" }));
  ok(SB.pendingPostcards(db, admin, { now }).some((d) => d.id === "d_closed"), "確定しただけで登録していないはがきは一覧に出す");
  const pairSame = SB.markListDuplicates([
    { docId: "p1", status: "check", storeId: "nishi", postcardNo: "13337", scores: [5, 4, 4, 4], reasons: [] },
    { docId: "p2", status: "check", storeId: "nishi", postcardNo: "13337", scores: [5, 4, 4, 4], reasons: [] },
  ]);
  ok(pairSame.every((r) => r.status === "duplicate"), "一覧に記入内容も同じはがきが 2 枚あれば二重と判定する");
  const pair = SB.markListDuplicates([
    { docId: "p1", status: "check", storeId: "nishi", postcardNo: "13337", scores: [5, 4, 4, 4], reasons: [] },
    { docId: "p2", status: "check", storeId: "nishi", postcardNo: "13337", scores: [3, 3, 3, 3], reasons: [] },
  ]);
  ok(pair.every((r) => r.status === "check" && r.reasons[0].includes("記入内容の違う")), "同じ番号でも記入内容が違うときは見比べて登録できると案内する");
  db.documents.push(doc("d_nodate", ex({ postcardNo: "14677", answeredOn: undefined, _aiWarnings: ["右上の日付が読めません", "日付「13月」を読み取れませんでした"] })));
  eq(row("d_nodate").status, "ready", "日付がなくても・日付の注意があっても要確認にしない");
  ok(!row("d_nodate").reasons.some((x) => /日付|回答/.test(x)), "日付の理由は一覧に出さない");
  const blocked = SB.postcardRow(db, { ...koshiStaff, storeId: "koshi" }, db.documents.find((d) => d.id === "d_tamana"));
  eq(blocked.status, "blocked", "案件がほかの店舗で操作できない社員 → 権限なし");
}

section("4. まとめての登録 (書類取込と同じ決まり)");
{
  const db = makeDb();
  const d = db.documents.find((x) => x.id === "d_ready");
  const row = SB.postcardRow(db, admin, d);
  const sv = SR.registerSurveyFromDoc(db, admin, d, d.extracted, { salesUserId: row.salesUserId, deliveryUserIds: row.deliveryUserIds, canAccess: () => true, via: "はがきをまとめて読み取り" });
  eq([sv.orderId, sv.customerId, sv.storeId, sv.salesUserId, sv.deliveryUserIds, sv.phoneScore, sv.postcardNo, sv.countMonth], ["o1", "c1", "koshi", "u_ueno", ["u_yamada"], 5, "14638", "2031-05"], "アンケートに案件・お客様・店舗・担当・評価・集計月");
  eq([d.status, d.linkedType, d.linkedId], ["confirmed", "survey", sv.id], "取込書類は登録済み (アンケートへのつながり)");
  const o = db.orders.find((x) => x.id === "o1");
  ok(o.progressNotes.some((p) => p.body.includes("お客様アンケートを登録")) && o.postcardNo === "14638", "受注の経過メモ・はがき No.");
  ok(db.auditLogs.some((a) => a.entity === "survey" && a.summary.includes("はがきをまとめて読み取り")), "変更履歴");
  let msg = "";
  try {
    SR.registerSurveyFromDoc(db, admin, { ...d, status: "extracted" }, d.extracted, { canAccess: () => true });
  } catch (e) {
    msg = e instanceof SR.SurveyRegisterError ? e.message : String(e);
  }
  ok(msg.includes("すでに登録されています"), "同じはがきは 2 回目を断る (二重に集計しない)");
  db.orders.push(order("o_n1", "O-2031-2001", { storeId: "nishi", postcardNo: "13337", salesDate: "2031-05-10", customerId: "c1" }));
  const nishiDoc = doc("d_nishi_a", ex({ postcardNo: "13337", orderNumber: "", craftsmanName: "山田", salesName: "山田", _store: "nishi" }));
  db.documents.push(nishiDoc);
  const svA = SR.registerSurveyFromDoc(db, admin, nishiDoc, nishiDoc.extracted, { canAccess: () => true, storeId: "nishi" });
  const nishiDoc2 = doc("d_nishi_b", ex({ postcardNo: "13337", orderNumber: "", craftsmanName: "山田", salesName: "山田", _store: "nishi" }));
  db.documents.push(nishiDoc2);
  let nishiDup = "";
  try {
    SR.registerSurveyFromDoc(db, admin, nishiDoc2, nishiDoc2.extracted, { canAccess: () => true, storeId: "nishi" });
  } catch (e) {
    nishiDup = e instanceof SR.SurveyRegisterError ? e.message : String(e);
  }
  ok(nishiDup.includes("記入内容も同じ"), "西店でも記入内容が同じなら二重に登録しない");
  nishiDoc2.extracted = { ...nishiDoc2.extracted, phoneScore: 3, salesScore: 3, craftsmanScore: 3, finishScore: 3 };
  const svB = SR.registerSurveyFromDoc(db, admin, nishiDoc2, nishiDoc2.extracted, { canAccess: () => true, storeId: "nishi", allowSharedNo: true });
  eq([svA.postcardNo, svB.postcardNo, svA.storeId, svB.storeId], ["13337", "13337", "nishi", "nishi"], "記入内容が違い、別のはがきと確かめたら同じ番号でも 2 枚とも登録する");
  ok(svA.id !== svB.id && db.surveys.filter((s) => s.postcardNo === "13337" && s.storeId === "nishi").length === 2, "2 枚とも別のアンケート");
  ok(!svB.orderId, "2 枚目は先の案件に付けない");
  msg = "";
  try {
    SR.registerSurveyFromDoc(db, admin, db.documents.find((x) => x.id === "d_noorder"), {}, { orderRef: "O-2099-9999", canAccess: () => true });
  } catch (e) {
    msg = e.message;
  }
  ok(msg.includes("見つかりません"), "入力した受注番号がなければ断る");
  msg = "";
  try {
    SR.registerSurveyFromDoc(db, admin, db.documents.find((x) => x.id === "d_tamana"), db.documents.find((x) => x.id === "d_tamana").extracted, { canAccess: (s) => s === "koshi" });
  } catch (e) {
    msg = e.message;
  }
  ok(msg.includes("権限"), "ほかの店舗の案件は権限のある社員だけ");
  eq(db.surveys.filter((s) => s.postcardNo === "14638").length, 1, "断ったはがきは登録しない");
  const withoutMonth = { ...ex({ postcardNo: "14680" }) };
  delete withoutMonth._countMonth;
  db.documents.push(doc("d_nomonth", withoutMonth));
  const old = db.documents.find((x) => x.id === "d_nomonth");
  const svOld = SR.registerSurveyFromDoc(db, admin, old, withoutMonth, { canAccess: () => true, countMonth: "2031-11" });
  eq(svOld.countMonth, "2031-11", "集計月のないはがきは、登録時に選んだ消印の月を使う");
}

section("4b. アンケート読み込み: はっきり読めたものはその場で登録・残りは一覧でまとめて (お客様のご要望 2026-12-25)");
{
  const AU = await imp("lib/survey-auto.ts");
  const CNT = await imp("lib/survey-count.ts");
  const at = (d) => new Date(`${d}T03:00:00Z`);
  eq([CNT.countMonthForFiscalYear(2032, 12, at("2031-12-25")), CNT.countMonthForFiscalYear(2031, 12, at("2031-12-25"))], ["2031-12", "2031-11"], "年度だけを選ぶ: 今年度 = 今月・前の年度 = その年度の最後の月");
  eq(CNT.readingFiscalYears(12, at("2031-12-25")), [2031, 2032], "選べる年度は前の年度と今年度だけ");
  const db = makeDb();
  const get = (id) => db.documents.find((x) => x.id === id);
  const s = AU.settlePostcard(db, admin, get("d_ready"));
  eq([s.outcome, get("d_ready").status, db.surveys.length, db.surveys[0].orderId], ["registered", "confirmed", 1, "o1"], "はっきり読めたはがきは、人の確認なしで登録する");
  db.documents.push(doc("d_again", ex()));
  eq([AU.settlePostcard(db, admin, get("d_again")).outcome, get("d_again").status, db.surveys.length], ["duplicate", "discarded", 1], "同じはがきをもう一度読み込んでも二重に登録しない・一覧にも残さない");
  for (const id of ["d_noscore", "d_noorder"]) eq([AU.settlePostcard(db, admin, get(id)).outcome, get(id).status], ["check", "extracted"], `${id}: 読み取れないところがあれば一覧に残す`);
  eq(SB.postcardRow(db, admin, get("d_noscore")).fix, ["sales"], "直す欄だけに色を付ける (社員の分からない営業担当)");
  // 低い点数・本部の社員に当たった工事担当は人が見る
  db.documents.push(doc("d_low", ex({ postcardNo: "14701", orderNumber: "", salesName: "山田", craftsmanName: "山田", finishScore: 2 })), doc("d_hq", ex({ postcardNo: "14702", orderNumber: "", salesName: "山田", craftsmanName: "上野" })));
  eq([AU.settlePostcard(db, admin, get("d_low")).row.fix, AU.settlePostcard(db, admin, get("d_hq")).row.fix], [["scores"], ["delivery"]], "低い点数・本部の社員に当たった工事担当は確かめる");
  // 番号の書き方だけの違いでは確かめない
  const w = (a, b) => `写真の中では No.${a} に見えたはがきを、No.${b} と読みました。元の写真と見比べてください。`;
  eq([SB.harmlessNoMismatch(w("H8-59", "H859"), false), SB.harmlessNoMismatch(w("7698", "T698"), false), SB.harmlessNoMismatch(w("H1295", "H1299"), true), SB.harmlessNoMismatch(w("H1337", "H1377"), false)], [true, true, true, false], "No. の見え方の違い: 書き方・T と 7・受注と合う番号は確かめない、数字が違えば確かめる");
  // 一覧で直してまとめて登録
  const edit = (docId, extra = {}) => ({ docId, postcardNo: "14710", storeId: "koshi", scores: [5, 5, 4, 5], salesUserIds: ["u_yamada"], deliveryUserIds: ["u_yamada"], ...extra });
  eq(AU.registerEditedPostcard(db, admin, edit("d_noorder", { storeId: "hq" })).error, "はがきの店舗を選んでください。", "本部は店舗に選べない");
  eq(AU.registerEditedPostcard(db, admin, edit("d_noorder", { postcardNo: "" })).error, "はがき No. を入れてください。", "番号がなければ登録しない");
  eq(AU.registerEditedPostcard(db, admin, edit("d_failed", { scores: [0, 5, 5, 5] })).error, "①〜④ の点数を選んでください。", "読み取れなかったはがきは点数を入れてから");
  ok(AU.registerEditedPostcard(db, admin, edit("d_noorder", { deliveryUserIds: [] })).error?.startsWith("工事担当を選んでください"), "担当が空のままなら、一度知らせる");
  const r = AU.registerEditedPostcard(db, admin, edit("d_noorder"));
  const sv = db.surveys.find((x) => x.id === r.surveyId);
  eq([sv.postcardNo, sv.storeId, sv.phoneScore, sv.craftsmanScore, sv.salesUserIds, sv.deliveryUserIds], ["14710", "koshi", 5, 4, ["u_yamada"], ["u_yamada"]], "直した内容で登録する");
  ok(db.auditLogs.some((a) => a.entityId === "d_noorder" && a.changes?.some((c) => c.field === "postcardNo" && c.after === "14710")), "直した内容は変更履歴に残る");
  const f = AU.registerEditedPostcard(db, admin, edit("d_failed", { postcardNo: "14711", scores: [1, 1, 1, 1] }));
  eq([db.surveys.find((x) => x.id === f.surveyId)?.finishScore, get("d_failed").status], [1, "confirmed"], "読み取れなかったはがきも一覧で入れて登録できる・人が入れた点数は変えない");
  db.documents.push(doc("d_same", ex({ postcardNo: "14710", orderNumber: "", salesName: "山田", craftsmanName: "山田", phoneScore: 3 })));
  eq(SB.postcardRow(db, admin, get("d_same")).sharedSurveyIds, [sv.id], "同じ番号で内容の違うはがきは、登録済みのはがきを並べて出す");
  ok(AU.registerEditedPostcard(db, admin, edit("d_same", { scores: [3, 4, 5, 5] })).error?.includes("同じ番号"), "見比べる前は登録しない");
  ok(AU.registerEditedPostcard(db, admin, edit("d_same", { scores: [3, 4, 5, 5], compared: true })).surveyId, "見比べて登録を押せば、別のはがきとして登録する");
  ok(AU.registerEditedPostcard(db, { id: "u_yamada", name: "山田", role: "store_staff", storeId: "koshi", active: true }, edit("d_tamana", { storeId: "tamana" })).error, "ほかの店舗のはがきは登録できない");
}

section("5. AI への注意");
{
  const h = SB.staffNameHint([...users]);
  ok(h.includes("書かれた文字のとおり") && h.includes("1 文字の略字"), "略字は書かれたとおりに (別の名前に直さない)");
  ok(h.includes("山田 太郎") && !h.includes("山本 一郎"), "候補は有効な社員の名前だけ");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
