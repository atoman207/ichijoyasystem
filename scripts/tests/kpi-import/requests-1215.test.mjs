/**
 * お客様のご連絡 2026-12-15 (■3 はがきの店舗・略字 / ■4 電話番号の検索の並び / ■5 業者の予定の地域名 / ■7 社員の 2 つの携帯電話)
 *   node scripts/tests/kpi-import/requests-1215.test.mjs   (npm run test:kpi-import)
 * 1. はがき No. の決まり (14,000 番台 = 合志店・13,000 番台と N = 西店・H = 中央店・T = 玉名店。西店の頭文字は 2026-12-16 に M → N に訂正)
 * 1b. 中央店の売上台帳は頭の「H」を省いた番号のことがある (2026-12-16)
 * 2. はがきの店舗 (選んだ店舗 → 案件 → No. → 取り込んだ人の店舗。本部は使わない)
 * 3. カタカナ 1 文字の略字・続けて書いた略字・読み違いやすい漢字
 * 4. まとめて読み取る一覧の店舗と登録 (店舗が決まらなければ登録しない・選んだ店舗で登録・No. の店舗の案件だけ)
 * 5. 本部で登録済みのはがきの店舗を直す手直し
 * 6. 電話番号の検索の並び (完全一致 → 末尾 4 桁 → 途中)
 * 7. 予定表の地域名 (「（株）」を地域名にしない)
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
const DF = await imp("lib/data-fix/survey-store-1215.ts");
const PR = await imp("lib/phone-rank.ts");
const LB = await imp("lib/schedule-label.ts");

const stores = [
  { id: "koshi", name: "合志店", kind: "store" },
  { id: "chuo", name: "中央店", kind: "store" },
  { id: "nishi", name: "西店", kind: "store" },
  { id: "tamana", name: "玉名店", kind: "store" },
  { id: "hq", name: "本部・ショールーム", kind: "hq" },
];

section("1. はがき No. の決まり");
{
  const f = SL.storeFromPostcard;
  eq([f("14611"), f("１４６４０")], ["koshi", "koshi"], "14,000 番台 = 合志店 (全角も)");
  eq([f("13338"), f("N186"), f("n96")], ["nishi", "nishi", "nishi"], "13,000 番台・N = 西店");
  eq(f("M120"), undefined, "「M」は西店にしない (2026-12-16 の訂正)");
  eq(f("H187"), "chuo", "H = 中央店");
  eq(f("T706"), "tamana", "T = 玉名店");
  eq([f("15001"), f(""), f(undefined), f("140")], [undefined, undefined, undefined, undefined], "ほかの番号・空は決めない");
}

section("1b. 中央店の売上台帳の「H」を省いた番号");
{
  eq([SL.samePostcardNo("H187", "187"), SL.samePostcardNo("187", "h-187"), SL.samePostcardNo("H187", "H187"), SL.samePostcardNo("H187", "S187"), SL.samePostcardNo("H187", "H188"), SL.samePostcardNo("H", "")], [true, true, true, false, false, false], "同じはがき = 数字が同じで英字が同じか片方にない (S と H は別)");
  const o = (id, storeId, postcardNo, salesDate = "2031-05-10") => ({ id, number: id, customerId: "c1", storeId, title: "畳表替え", status: "completed", contractDate: salesDate, salesDate, postcardNo, workerIds: [] });
  const db = { orders: [o("o_c", "chuo", "187"), o("o_s", "chuo", "S190"), o("o_w", "nishi", "190")] };
  eq(SL.surveyOrderOf(db, { postcardNo: "H187", answeredOn: "2020-01-01", _countMonth: "2031-05" }).order?.id, "o_c", "はがき H187 → 中央店の台帳の「187」の案件 (はがきの日付は使わない)");
  eq(SL.surveyOrderOf(db, { postcardNo: "H190", _countMonth: "2031-05" }).order?.id, undefined, "中央店の「S190」・西店の「190」には紐付けない");
  const sv = { surveys: [{ id: "s_old", postcardNo: "187", storeId: "chuo", answeredOn: "2031-05-01", receivedAt: "2031-05-01T00:00:00.000Z", countMonth: "2031-05" }] };
  eq(SL.findSurveyByPostcard(sv, "H187", { storeId: "chuo", countMonth: "2031-05" })?.id, "s_old", "登録済みの「187」と同じはがき (二重に登録しない)");
  eq(SL.findSurveyByPostcard(sv, "H187", { storeId: "nishi", countMonth: "2031-05" })?.id, undefined, "別の店舗なら別のはがき");
  const rows = SB.markListDuplicates([
    { docId: "a", status: "ready", storeId: "chuo", postcardNo: "H187", reasons: [] },
    { docId: "b", status: "ready", storeId: "chuo", postcardNo: "187", reasons: [] },
    { docId: "c", status: "ready", storeId: "chuo", postcardNo: "S190", reasons: [] },
    { docId: "d", status: "ready", storeId: "chuo", postcardNo: "H190", reasons: [] },
  ]);
  eq(rows.map((r) => r.status), ["duplicate", "duplicate", "ready", "ready"], "一覧の中の「H187」と「187」は同じはがきとして二重にする (「S190」と「H190」は別)");
}

section("2. はがきの店舗 (本部は使わない)");
{
  const db = { stores };
  eq([SL.isSurveyStore(db, "koshi"), SL.isSurveyStore(db, "hq"), SL.isSurveyStore(db, "nowhere"), SL.isSurveyStore(db, undefined)], [true, false, false, false], "選べるのは 4 店舗だけ");
  const st = (o) => {
    const r = SL.postcardStoreOf(db, o);
    return [r.storeId, r.from];
  };
  eq(st({ chosen: "tamana", order: { storeId: "koshi" }, no: "H1", uploadStore: "koshi" }), ["tamana", "chosen"], "選んだ店舗が先");
  eq(st({ chosen: "hq", order: { storeId: "koshi" }, no: "H1" }), ["chuo", "number"], "本部を選んでも使わない → はがき No. の決まり");
  eq(st({ order: { storeId: "koshi" }, no: "H1" }), ["chuo", "number"], "はがき No. の決まり (案件の店舗より先)");
  eq(st({ no: "14619", uploadStore: "hq" }), ["koshi", "number"], "本部の人が取り込んだ 14,000 番台 = 合志店 (以前は本部になった)");
  eq(st({ no: "", uploadStore: "chuo" }), ["chuo", "upload"], "No. で決まらなければ取り込んだ人の店舗");
  eq(st({ no: "", uploadStore: "hq" }), [undefined, "none"], "本部の人の取込で No. もなければ決めない (一覧で選ぶ)");
  eq(SL.chosenPostcardStore({ _store: "nishi" }), "nishi", "一覧で選んだ店舗は取込書類の _store");
}

section("3. カタカナ 1 文字の略字・続けて書いた略字");
{
  const u = (id, name, kana, storeId) => ({ id, name, kana, storeId, role: "store_staff", active: true, email: `${id}@example.test` });
  const users = [u("u_ha", "羽田 一郎", "ハネダ イチロウ", "chuo"), u("u_ma", "松井 次郎", "マツイ ジロウ", "koshi"), u("u_ue", "上村 三郎", "ウエムラ サブロウ", "koshi"), u("u_ka", "川口 四郎", "カワグチ シロウ", "nishi")];
  const m = (n, s) => SL.matchStaff(users, n, s);
  eq(m("ハ"), ["u_ha"], "「ハ」= 読みの頭がハの社員");
  eq(m("マ"), ["u_ma"], "「マ」= 読みの頭がマの社員");
  eq(m("八"), ["u_ha"], "漢字の「八」と読んでもカタカナの「ハ」として当てる");
  eq(m("力"), ["u_ka"], "漢字の「力」と読んでもカタカナの「カ」");
  eq(m("ま"), ["u_ma"], "ひらがな 1 文字もカタカナと同じ");
  eq(m("上マ"), ["u_ue", "u_ma"], "続けて書いた 2 人の略字 (「上マ」) は 1 人ずつ");
  eq(m("上・マ"), ["u_ue", "u_ma"], "「・」で区切った 2 人");
  eq(m("上ゴ"), [], "どちらかが当たらなければ決めない (間違えて担当にしない)");
  const more = [...users, u("u_taka", "高田 雅人", "タカダ マサト", "tamana"), u("u_taka2", "高野 一郎", "タカノ イチロウ", "tamana"), u("u_ue2", "上野 誠", "ウエノ マコト", "hq")];
  eq(SL.matchStaff(more, "上、マ、高ま", "koshi").sort(), ["u_ma", "u_taka", "u_ue"].sort(), "3 人の工事担当 (「高ま」は名字の頭と名前の頭の 1 人)");
  eq(SL.matchStaff(more, "上、マ、菅", "koshi").sort(), ["u_ma", "u_ue"].sort(), "区切った 3 人のうち当たる人は全員 (当たらない名前は入れない)");
  const hint = SB.staffNameHint(users);
  ok(hint.includes("「ハ」") && hint.includes("八") && hint.includes("上・マ"), "AI への注意: カタカナの略字・続けて書いた略字");
}

const admin = { id: "u_admin", name: "管理 者", role: "admin", storeId: "hq", active: true };
const ex = (extra = {}) => ({ postcardNo: "14619", _countMonth: "2031-05", phoneScore: 5, salesScore: 4, craftsmanScore: 5, finishScore: 5, priorityList: [], mediaList: [], comment: "", salesName: "", craftsmanName: "", ...extra });
const doc = (id, extracted, extra = {}) => ({ id, kind: "survey_postcard", fileName: `${id}.jpg`, uploadedBy: "u_admin", storeId: "hq", uploadedAt: "2031-05-21T01:00:00.000Z", status: "extracted", extracted, confidence: 0.9, ...extra });
function makeDb() {
  return {
    users: [admin],
    stores,
    customers: [{ id: "c1", name: "架空 一郎", storeId: "nishi" }],
    // 西店の売上台帳のはがき No. H187 (中央店のはがきとは別の番号)
    orders: [{ id: "o_n", number: "O-2031-0200", customerId: "c1", storeId: "nishi", title: "畳表替え", status: "completed", contractDate: "2031-05-01", salesDate: "2031-05-10", postcardNo: "H187", workerIds: [], progressNotes: [] }],
    schedule: [],
    quotes: [],
    inquiries: [],
    surveys: [],
    attachments: [],
    settings: [],
    auditLogs: [],
    documents: [doc("d_14", ex()), doc("d_none", ex({ postcardNo: "" })), doc("d_h", ex({ postcardNo: "H187" }))],
  };
}

section("4. まとめて読み取る一覧の店舗と登録");
{
  const db = makeDb();
  const row = (id) => SB.postcardRow(db, admin, db.documents.find((d) => d.id === id));
  const r14 = row("d_14");
  eq([r14.storeId, r14.storeFrom], ["koshi", "number"], "本部の人が取り込んだ 14619 → 合志店 (No. から)");
  const rn = row("d_none");
  eq([rn.storeId, rn.status], ["", "check"], "No. もなく本部の人の取込 → 店舗なし・要確認");
  ok(rn.reasons.some((x) => x.includes("店舗を選んでください")) && rn.fix.includes("store"), "理由: 店舗を選ぶ (店舗の欄に色を付ける)");
  const rh = row("d_h");
  eq([rh.storeId, rh.orderId], ["chuo", undefined], "中央店の H187 は西店の台帳の H187 の案件にしない");
  db.documents.find((d) => d.id === "d_none").extracted._store = "tamana";
  eq([row("d_none").storeId, row("d_none").storeFrom], ["tamana", "chosen"], "一覧で選んだ店舗");
  let msg = "";
  const db2 = makeDb();
  try {
    SR.registerSurveyFromDoc(db2, admin, db2.documents.find((d) => d.id === "d_none"), db2.documents.find((d) => d.id === "d_none").extracted, { canAccess: () => true });
  } catch (e) {
    msg = e instanceof SR.SurveyRegisterError ? e.message : String(e);
  }
  ok(msg.includes("店舗が決まりません"), "店舗が決まらないはがきは登録しない (本部で登録しない)");
  const d14 = db2.documents.find((d) => d.id === "d_14");
  const sv = SR.registerSurveyFromDoc(db2, admin, d14, d14.extracted, { canAccess: () => true });
  eq(sv.storeId, "koshi", "14619 は合志店で登録");
  const dn = db2.documents.find((d) => d.id === "d_none");
  const sv2 = SR.registerSurveyFromDoc(db2, admin, dn, dn.extracted, { storeId: "chuo", canAccess: () => true });
  eq(sv2.storeId, "chuo", "画面で選んだ店舗で登録");
  msg = "";
  const db3 = makeDb();
  const dh = db3.documents.find((d) => d.id === "d_h");
  try {
    SR.registerSurveyFromDoc(db3, admin, dh, dh.extracted, { canAccess: (s) => s === "koshi" });
  } catch (e) {
    msg = e.message;
  }
  ok(msg.includes("権限"), "店舗を操作できない社員は登録できない");
}

section("5. 本部で登録済みのはがきの店舗を直す手直し");
{
  const db = makeDb();
  db.surveys = [
    { id: "s1", postcardNo: "14619", storeId: "hq", source: "capture" },
    { id: "s2", postcardNo: "H1", storeId: "hq", source: "manual", orderId: "o_n" },
    { id: "s3", postcardNo: "", storeId: "hq", source: "capture" },
    { id: "s4", postcardNo: "14620", storeId: "hq", source: "import" },
    { id: "s5", postcardNo: "14621", storeId: "koshi", source: "capture" },
  ];
  const plan = DF.planSurveyStores(db).map((r) => [r.survey.id, r.to, r.from]);
  eq(plan, [["s1", "koshi", "number"], ["s2", "nishi", "order"], ["s3", undefined, "none"]], "写真・手入力の本部のはがきだけ (案件 → No.)。移行したはがき・店舗の決まっているはがきは変えない");
}

section("6. 電話番号の検索の並び");
{
  eq([PR.phoneQueryDigits("090-1234-5678"), PR.phoneQueryDigits("+81 90 1234 5678"), PR.phoneQueryDigits("山田"), PR.phoneQueryDigits("123")], ["09012345678", "09012345678", "", ""], "電話番号の検索の言葉 (4 桁以上の数字だけ・+81 は 0)");
  eq([PR.phoneRankOf("090-1234-5678", "09012345678"), PR.phoneRankOf("090-1234-5678", "5678"), PR.phoneRankOf("090-1234-5678", "1234"), PR.phoneRankOf("090-1234-5678", "9999")], [0, 1, 2, 3], "完全一致 0・末尾 1・途中 2・なし 3");
  const rows = [
    { id: "mid", phones: ["096-556-7811"] },
    { id: "none", phones: ["096-000-0000"] },
    { id: "tail", phones: ["090-9999-5678"] },
    { id: "exact", phones: ["5678"] },
    { id: "tail2", phones: ["", "080-1111-5678"] },
  ];
  eq(PR.sortByPhoneRank(rows, "5678", (r) => r.phones).map((r) => r.id), ["exact", "tail", "tail2", "mid", "none"], "完全一致 → 末尾 4 桁 → 途中の一致 → そのほか (同じ順位は元の並び)");
  eq(PR.sortByPhoneRank(rows, "山田", (r) => r.phones).map((r) => r.id), rows.map((r) => r.id), "電話番号でない検索は並びを変えない");
}

section("7. 予定表の地域名");
{
  eq(LB.splitAreaTitle("（株）架空ライン"), { rest: "（株）架空ライン" }, "「（株）」は地域名にしない");
  eq(LB.splitAreaTitle("(有)架空工務店"), { rest: "(有)架空工務店" }, "「(有)」も");
  eq(LB.splitAreaTitle("（植木）架空 様"), { area: "植木", rest: "架空 様" }, "地区のかっこは今までどおり");
  const db = {
    inquiries: [],
    quotes: [],
    orders: [],
    customers: [{ id: "c_corp", name: "（株）架空ライン", type: "corporate", address: "熊本県熊本市北区植木町滴水1-1" }],
  };
  const l = LB.eventLabeler(db).label({ title: "（株）架空ライン", kind: "delivery", customerId: "c_corp" });
  ok(Boolean(l.area) && l.area !== "株" && l.text.startsWith(`（${l.area}）`), `業者の予定もお客様の住所の地域名 (${l.text})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
