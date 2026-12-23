/**
 * アンケートはがきの案件・担当者の紐付け (お客様のご確認 2026-11-30「ハガキに受注番号さえ記載しておけば、撮影で営業担当・工事担当が自動で紐付き、集計に反映」)
 *   node scripts/tests/kpi-import/survey-link.test.mjs   (npm run test:kpi-import)
 * 1. はがきに書いた受注番号の読み方 (手書きの揺れ)
 * 2. 受注の作業の担当 → ② 営業担当・③ 工事担当 (確定した担当 > 選んだ担当はそのまま > 予定の担当者)
 * 3. 担当者の名前のないはがきでも KPI に数える (担当者が紐付いていれば)
 * 4. AI の読み取り: 受注番号を残す・No. も受注番号もないときだけ注意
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
const B = await imp("lib/kpi-basis.ts");
const OCR = await imp("lib/ai/ocr.ts");

const order = (id, number, extra = {}) => ({ id, number, customerId: "c1", storeId: "koshi", status: "completed", contractDate: "2031-05-01", workerIds: [], progressNotes: [], ...extra });
const confirmed = order("o1", "O-2031-0123", { workStaff: { survey: ["u_sales"], pickup: ["u_craft1"], delivery: ["u_craft2"], install: [], confirmedAt: "2031-05-10T00:00:00Z" } });
const unconfirmed = order("o2", "O-2031-0124", { workerIds: ["u_worker"] });
const db = { orders: [confirmed, unconfirmed, order("o3", "O-2030-0123")], schedule: [], quotes: [], inquiries: [], surveys: [] };

section("1. はがきに書いた受注番号");
{
  for (const t of ["O-2031-0123", "o-2031-0123", "Ｏ－２０３１－０１２３", "O2031-123", "0-2031-0123", "2031-0123", "O 2031 0123", "受注2031-0123"]) eq(SL.findOrderByNumber(db, t)?.id, "o1", `「${t}」→ O-2031-0123`);
  eq(SL.findOrderByNumber(db, "O-2030-0123")?.id, "o3", "年が違えば別の受注");
  ok(!SL.findOrderByNumber(db, "0123"), "番号だけ (年なし) では決めない");
  ok(!SL.findOrderByNumber(db, "13338") && !SL.findOrderByNumber(db, "T698"), "はがき No. (13338・T698) を受注番号と取り違えない");
  ok(!SL.findOrderByNumber(db, ""), "空は探さない");
}

section("2. 受注の作業の担当 → ② 営業担当・③ 工事担当");
{
  const s = SL.orderSurveyStaff(db, confirmed);
  eq([s.salesUserId, s.deliveryUserIds, s.source], ["u_sales", ["u_craft2", "u_craft1"], "saved"], "確定した作業の担当: 見積 = 営業担当、納品・施工・引取 = 工事担当 (③ の評価の対象は納品の担当から)");
  const u = SL.orderSurveyStaff(db, unconfirmed);
  eq([u.salesUserId, u.deliveryUserIds, u.source], [undefined, ["u_worker"], "auto"], "まだ確定していない受注は予定の担当者 (なければ受注の施工担当)");
  eq(SL.fillSurveyStaff(db, confirmed, { deliveryUserIds: [] }), { salesUserId: "u_sales", salesUserIds: ["u_sales"], deliveryUserIds: ["u_craft2", "u_craft1"] }, "担当を選んでいなければ受注の担当を入れる");
  eq(SL.fillSurveyStaff(db, confirmed, { salesUserId: "u_other", deliveryUserIds: ["u_x"] }), { salesUserId: "u_other", salesUserIds: ["u_other"], deliveryUserIds: ["u_x"] }, "選んだ担当は変えない");
  eq(SL.fillSurveyStaff(db, undefined, { deliveryUserIds: [] }), { salesUserId: undefined, salesUserIds: [], deliveryUserIds: [] }, "案件が決まらなければそのまま");
}

section("3. 担当者の名前のないはがきも KPI に数える");
{
  const ex = { postcardNo: "13338", orderNumber: "O-2031-0123", answeredOn: "2031-05-20", phoneScore: 5, salesScore: 5, craftsmanScore: 4, finishScore: 5, priorityList: [], mediaList: [], comment: "" };
  const staff = SL.fillSurveyStaff(db, confirmed, { deliveryUserIds: [] });
  const r = SL.surveyFromExtracted(db, { extracted: ex, order: confirmed, storeId: "koshi", ...staff, userId: "u_clerk", source: "capture" });
  ok(!("error" in r), "登録できる");
  const sv = r.survey;
  eq([sv.orderId, sv.salesUserId, sv.craftsmanUserId, sv.deliveryUserIds, sv.salesName, sv.craftsmanName], ["o1", "u_sales", "u_craft2", ["u_craft2", "u_craft1"], undefined, undefined], "案件・営業担当・工事担当が入り、はがきの記入 (名前) は空");
  ok(B.staffNamed(sv) && B.countsCard(sv, { requireStaffNames: true }), "「担当の名前のないはがきは数えない」の決まりでも、担当者が紐付いていれば数える");
  const bare = SL.surveyFromExtracted({ surveys: [] }, { extracted: ex, storeId: "koshi", deliveryUserIds: [], userId: "u_clerk" }).survey;
  ok(!B.countsCard(bare, { requireStaffNames: true }), "案件も担当者もなければ数えない (今までどおり)");
}

section("4. AI の読み取り");
{
  const a = OCR.normalizeExtracted("survey_postcard", { postcardNo: "", orderNumber: " O-2031-0123 ", phoneScore: 5, salesScore: 5, craftsmanScore: 5, finishScore: 5 }, []);
  eq(a.extracted.orderNumber, "O-2031-0123", "受注番号を残す");
  ok(!a.warnings.some((w) => w.includes("No.")), "受注番号があれば No. の注意を出さない");
  const b = OCR.normalizeExtracted("survey_postcard", { postcardNo: "", orderNumber: "", phoneScore: 5, salesScore: 5, craftsmanScore: 5, finishScore: 5 }, []);
  ok(b.warnings.some((w) => w.includes("受注番号")), "No. も受注番号もなければ注意");
  ok("orderNumber" in OCR.emptyExtracted("survey_postcard"), "AI なしの読み取りの空の形にも受注番号の欄");
  const F = await imp("lib/capture-fields.ts");
  ok(F.CAPTURE_LAYOUT.survey_postcard.top.some((f) => f.key === "orderNumber"), "確認の画面に受注番号の欄 (直して登録できる)");
  ok(!F.CAPTURE_LAYOUT.survey_postcard.top.some((f) => f.key === "answeredOn"), "確認の画面にはがきの日付の欄を出さない");
}

section("4b. はがきの日付は判定に使わない・集計は消印の月");
{
  const bad = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", answeredOn: "令和8年13月40日", phoneScore: 5, salesScore: 5, craftsmanScore: 5, finishScore: 5, warnings: ["右上の日付が読めません"] }, []);
  ok(!("answeredOn" in bad.extracted), "読めない日付は残さない");
  ok(!bad.warnings.some((w) => /日付|回答日/.test(w)), "日付の有無・内容で注意を出さない");
  const empty = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", phoneScore: 5, salesScore: 5, craftsmanScore: 5, finishScore: 5 }, []);
  ok(!empty.warnings.some((w) => /日付|回答日/.test(w)), "日付が空欄でも注意を出さない");
  const C = await imp("lib/survey-count.ts");
  eq(C.fiscalMonths(2027, 12)[0], "2026-12", "12月始まりの 2027 年度は 2026-12 から");
  eq(C.fiscalMonths(2027, 12).at(-1), "2027-11", "2027 年度の終わりは 2027-11");
  const staff = SL.fillSurveyStaff(db, confirmed, { deliveryUserIds: [] });
  const r = SL.surveyFromExtracted({ surveys: [] }, { extracted: { postcardNo: "18801", phoneScore: 5, salesScore: 5, craftsmanScore: 5, finishScore: 5, answeredOn: "2031-12-20" }, order: confirmed, storeId: "koshi", ...staff, userId: "u_clerk", source: "capture", countMonth: "2031-11" });
  eq([r.survey.countMonth, r.survey.answeredOn], ["2031-11", undefined], "写真の登録は消印の月を集計月にし、はがきの日付は残さない");
  const dbDup = { surveys: [{ id: "s_prev", postcardNo: "18801", storeId: "koshi", countMonth: "2031-11", receivedAt: "2031-12-05T00:00:00.000Z" }] };
  ok("error" in SL.surveyFromExtracted(dbDup, { extracted: { postcardNo: "18801", phoneScore: 5 }, storeId: "koshi", deliveryUserIds: [], userId: "u_clerk", source: "capture", countMonth: "2031-11" }), "同じ店舗・同じ年度のはがき No. は二重に登録しない");
  const nextYear = SL.surveyFromExtracted(dbDup, { extracted: { postcardNo: "18801", phoneScore: 5 }, storeId: "koshi", deliveryUserIds: [], userId: "u_clerk", source: "capture", countMonth: "2032-11" });
  ok(!("error" in nextYear) && nextYear.survey.countMonth === "2032-11", "年度が違えば同じはがき No. でも登録できる");
  const orders = { orders: [order("o_old", "O-2030-0001", { postcardNo: "14600", salesDate: "2030-05-10", contractDate: "2030-05-01" }), order("o_new", "O-2031-0001", { postcardNo: "14600", salesDate: "2031-05-10", contractDate: "2031-05-01" })] };
  eq(SL.findOrderByPostcard(orders, "14600", { storeId: "koshi", countMonth: "2031-05" })?.id, "o_new", "同じはがき No. は集計月に近い案件");
  eq(SL.surveyOrderOf(orders, { postcardNo: "14600", answeredOn: "2020-01-01", _countMonth: "2031-05" }).order?.id, "o_new", "はがきに書かれた日付は案件の照合に使わない");
}

section("4c. 西店のはがき No. 13336〜13351 は同じ番号でも別のお客様として数える");
{
  eq([SL.nishiSharedPostcard("13336", "nishi"), SL.nishiSharedPostcard("13351", "nishi"), SL.nishiSharedPostcard("13335", "nishi"), SL.nishiSharedPostcard("13352", "nishi"), SL.nishiSharedPostcard("13337", "koshi"), SL.nishiSharedPostcard("N13340")], [true, true, false, false, false, true], "西店の 13336〜13351 だけ");
  const dbDup = { surveys: [{ id: "s_prev", postcardNo: "13337", storeId: "nishi", countMonth: "2031-11", receivedAt: "2031-12-05T00:00:00.000Z" }] };
  ok(!SL.findSurveyByPostcard(dbDup, "13337", { storeId: "nishi", countMonth: "2031-11" }), "西店の同じ番号は登録済みでも二重としない");
  const secondBare = SL.surveyFromExtracted(dbDup, { extracted: { postcardNo: "13337", phoneScore: 5 }, storeId: "nishi", deliveryUserIds: [], userId: "u_clerk", source: "capture", countMonth: "2031-11" });
  ok("error" in secondBare, "同じ番号で記入内容が違うときは、確かめるまで登録しない");
  const second = SL.surveyFromExtracted(dbDup, { extracted: { postcardNo: "13337", phoneScore: 5 }, storeId: "nishi", deliveryUserIds: [], userId: "u_clerk", source: "capture", countMonth: "2031-11", allowSharedNo: true });
  ok(!("error" in second), "別のはがきと確かめたら、同じ番号の 2 枚目も登録できる");
  const sameNishi = SL.surveyFromExtracted({ surveys: [{ id: "s_same", postcardNo: "13337", storeId: "nishi", countMonth: "2031-11", receivedAt: "2031-12-05T00:00:00.000Z", phoneScore: 5, salesScore: 3, craftsmanScore: 3, finishScore: 3 }] }, { extracted: { postcardNo: "13337", phoneScore: 5, salesScore: 3, craftsmanScore: 3, finishScore: 3 }, storeId: "nishi", deliveryUserIds: [], userId: "u_clerk", source: "manual", countMonth: "2031-11", allowSharedNo: true });
  ok("error" in sameNishi, "記入内容も同じなら、西店の同じ番号でも二重に登録しない");
  const koshi = { surveys: [{ id: "s_k", postcardNo: "13337", storeId: "koshi", countMonth: "2031-11", receivedAt: "2031-12-05T00:00:00.000Z" }] };
  ok(SL.findSurveyByPostcard(koshi, "13337", { storeId: "koshi", countMonth: "2031-11" })?.id === "s_k", "ほかの店舗はこれまでどおり二重を見つける");
  const nishiOther = { surveys: [{ id: "s_o", postcardNo: "13352", storeId: "nishi", countMonth: "2031-11", receivedAt: "2031-12-05T00:00:00.000Z" }] };
  ok("error" in SL.surveyFromExtracted(nishiOther, { extracted: { postcardNo: "13352", phoneScore: 5 }, storeId: "nishi", deliveryUserIds: [], userId: "u_clerk", source: "capture", countMonth: "2031-11" }), "範囲の外の西店の番号は二重に登録しない");
  const twoJobs = {
    orders: [
      order("o_a", "O-2031-1001", { storeId: "nishi", postcardNo: "13336", salesDate: "2031-10-09", contractDate: "2031-10-01", customerId: "c_a" }),
      order("o_b", "O-2031-1002", { storeId: "nishi", postcardNo: "13336", salesDate: "2031-11-06", contractDate: "2031-11-01", customerId: "c_b" }),
    ],
    surveys: [],
  };
  eq(SL.surveyOrderOf(twoJobs, { postcardNo: "13336", _countMonth: "2031-11" }).how, "none", "同じ番号の案件が 2 件なら、はがき No. では決めない");
  eq(SL.surveyOrderOf(twoJobs, { postcardNo: "13336", orderNumber: "O-2031-1002", _countMonth: "2031-11" }).order?.id, "o_b", "受注番号があればその案件");
  const oneJob = {
    orders: [order("o_c", "O-2031-1003", { storeId: "nishi", postcardNo: "13342", salesDate: "2031-10-22", contractDate: "2031-10-20", customerId: "c_c" })],
    surveys: [{ id: "s_first", postcardNo: "13342", storeId: "nishi", orderId: "o_c", countMonth: "2031-10", receivedAt: "2031-10-23T00:00:00.000Z" }],
  };
  eq(SL.surveyOrderOf(oneJob, { postcardNo: "13342", _countMonth: "2031-11" }).how, "none", "同じ番号のアンケートがすでにあれば、先の案件には付けない");
  const firstOnly = { orders: oneJob.orders, surveys: [] };
  eq(SL.surveyOrderOf(firstOnly, { postcardNo: "13342", _countMonth: "2031-11" }).how, "none", "同じ番号が別のお客様にも使われているので、案件が 1 件でもはがき No. では決めない");
  eq(SL.surveyOrderOf(firstOnly, { postcardNo: "13342", orderNumber: "O-2031-1003", _countMonth: "2031-11" }).order?.id, "o_c", "受注番号があれば、はがき No. が重なっていてもその案件");
  ok(SL.surveyPostcardOpen({ kind: "survey_postcard", status: "confirmed", linkedId: null }), "確定しただけで登録していないはがきは、まだ登録できる");
  ok(!SL.surveyPostcardOpen({ kind: "survey_postcard", status: "confirmed", linkedId: "sv_x" }), "登録済みのはがきは閉じたまま");
}

section("5. 評価の整え (○なしは 3・すべて 1 で次も頼みたいなら 5)");
{
  const blank = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", orderNumber: "O-2031-0123", phoneScore: 5, salesScore: 4, craftsmanScore: null, finishScore: 5, wouldUseAgain: "はい" }, []);
  eq([blank.extracted.phoneScore, blank.extracted.salesScore, blank.extracted.craftsmanScore, blank.extracted.finishScore], [5, 4, 3, 5], "○が付いていない設問は 3");
  ok(blank.warnings.some((w) => w.includes("③") && w.includes("3")), "○なしを 3 にしたことを知らせる");
  const flip = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", phoneScore: 1, salesScore: 1, craftsmanScore: 1, finishScore: 1, wouldUseAgain: "次も頼みたい" }, []);
  eq([flip.extracted.phoneScore, flip.extracted.salesScore, flip.extracted.craftsmanScore, flip.extracted.finishScore, flip.extracted.wouldUseAgain], [5, 5, 5, 5, "はい"], "すべて 1 で次も頼みたい → すべて 5");
  ok(flip.warnings.some((w) => w.includes("5")), "取り違えとして 5 にしたことを知らせる");
  const no = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", phoneScore: 1, salesScore: 1, craftsmanScore: 1, finishScore: 1, wouldUseAgain: "いいえ" }, []);
  eq([no.extracted.phoneScore, no.extracted.salesScore, no.extracted.craftsmanScore, no.extracted.finishScore], [1, 1, 1, 1], "すべて 1 でも次も頼みたいがなければ 1 のまま");
  const partial = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", phoneScore: 1, salesScore: 1, craftsmanScore: 1, finishScore: 2, wouldUseAgain: "はい" }, []);
  eq([partial.extracted.phoneScore, partial.extracted.finishScore], [1, 2], "一部だけ 1 なら直さない");
  const kept = OCR.normalizeExtracted("survey_postcard", { postcardNo: "13338", phoneScore: 1, salesScore: 1, craftsmanScore: 1, finishScore: 1, wouldUseAgain: "はい" }, [], { surveyKeepScores: true });
  eq([kept.extracted.phoneScore, kept.extracted.finishScore], [1, 1], "確認の画面で直した点数は残す");
  const staff = SL.fillSurveyStaff(db, confirmed, { deliveryUserIds: [] });
  const r = SL.surveyFromExtracted({ surveys: [] }, { extracted: { postcardNo: "19999", phoneScore: null, salesScore: 1, craftsmanScore: 1, finishScore: 1, wouldUseAgain: "はい" }, order: confirmed, storeId: "koshi", ...staff, userId: "u_clerk", source: "capture" });
  eq([r.survey.phoneScore, r.survey.salesScore, r.survey.craftsmanScore, r.survey.finishScore], [3, 1, 1, 1], "登録でも ○なしは 3 (一部が 1 なら 5 にしない)");
  const r2 = SL.surveyFromExtracted({ surveys: [] }, { extracted: { postcardNo: "19998", phoneScore: 1, salesScore: 1, craftsmanScore: 1, finishScore: 1, wouldUseAgain: "はい" }, order: confirmed, storeId: "koshi", ...staff, userId: "u_clerk", source: "capture" });
  eq([r2.survey.phoneScore, r2.survey.salesScore, r2.survey.craftsmanScore, r2.survey.finishScore], [5, 5, 5, 5], "登録でもすべて 1 で次も頼みたいなら 5");
  const man = SL.surveyFromExtracted({ surveys: [] }, { extracted: { postcardNo: "19997", phoneScore: null, salesScore: 4, craftsmanScore: 4, finishScore: 4, wouldUseAgain: "はい" }, storeId: "koshi", deliveryUserIds: [], userId: "u_clerk", source: "manual" });
  eq(man.survey.phoneScore, undefined, "手入力の空欄は今までどおり空のまま");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exitCode = 1;
}
