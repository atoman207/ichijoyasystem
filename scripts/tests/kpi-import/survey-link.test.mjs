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
  eq(SL.fillSurveyStaff(db, confirmed, { deliveryUserIds: [] }), { salesUserId: "u_sales", deliveryUserIds: ["u_craft2", "u_craft1"] }, "担当を選んでいなければ受注の担当を入れる");
  eq(SL.fillSurveyStaff(db, confirmed, { salesUserId: "u_other", deliveryUserIds: ["u_x"] }), { salesUserId: "u_other", deliveryUserIds: ["u_x"] }, "選んだ担当は変えない");
  eq(SL.fillSurveyStaff(db, undefined, { deliveryUserIds: [] }), { deliveryUserIds: [] }, "案件が決まらなければそのまま");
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
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exitCode = 1;
}
