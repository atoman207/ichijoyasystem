/**
 * 年間チラシ計画・町別反応率のテスト
 *   node scripts/tests/promo-plan/promo-plan.test.mjs   (npm run test:promo-plan)
 * 1. 町名 (エリア名の分け方・照合)
 * 2. 部数の配り方・店舗の合計と費用・業者への部数表
 * 3. スプレッドシートの読み取り (町別反応率・個人件数売上・年度チラシ計画) と取込 (何度でも同じ・画面で直した行は残す)
 * 4. 個人件数売上・町別反応率の集計 (個人のお客様・続けての案件は 1 件・税別・どのエリアにも入らない町名)
 * 5. 画面の操作 (Server Action): 計画の行・配布済み・発注済み・予測反応率 (権限・変更履歴)
 * 6. 開発担当の取込 (data-fix の promo-plan-workbook)・Excel と印刷の表
 * データはすべて架空 (一時フォルダーの JSON)。外部への送信の設定は消す
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-promo-plan-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "promo-plan-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-promo-plan",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|WEB_PUSH|VAPID|PUSH_)/.test(k)) delete process.env[k];
process.chdir(work);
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

const T = await imp("lib/promo-plan/towns.ts");
const C = await imp("lib/promo-plan/calc.ts");
const M = await imp("lib/promo-plan/model.ts");
const W = await imp("lib/promo-plan/workbook.ts");
const R = await imp("lib/promo-plan/reaction.ts");
const I = await imp("lib/promo-plan/individual.ts");
const P = await imp("lib/promo-plan/paste.ts");
const XW = await imp("lib/xlsx-write.ts");
const XR = await imp("lib/xlsx.ts");

const STORES = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
  { id: "nishi", name: "西店", shortName: "西", kind: "store" },
  { id: "tamana", name: "玉名店", shortName: "玉名", kind: "store" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" },
];
const settingsOf = (db, id) => db.settings.find((s) => s.id === id)?.value;

/* ================================================================== */
section("1. 町名 (エリア名の分け方・照合)");
{
  eq(T.splitAreaLabel("坪井（内・南）").towns, ["内坪井", "南坪井"], "「坪井（内・南）」= 内坪井・南坪井");
  const arao = T.splitAreaLabel("荒尾(万田、緑ヶ丘、一部、井手)");
  ok(arao.towns.length === 3 && arao.towns.every((t) => t.startsWith("荒尾")) && !arao.towns.some((t) => /一部/.test(t)) && arao.review.length > 0, "「一部」は町名にせず確かめの印 (review)");
  eq(T.splitAreaLabel("本山・本山町　迎町").towns, ["本山", "本山町", "迎町"], "「・」と空白で町名に分ける");
  const ex = T.splitAreaLabel("菊池市七城町（小野崎、松島を除く）");
  ok(ex.exclude.length === 2 && ex.towns.length >= 1, "「…を除く」は除く町名");
  eq(T.vendorAreaTowns("米屋1丁目・中唐人町・呉服町1丁目 他"), ["米屋", "中唐人町", "呉服町"], "区域表のエリア名から町名 (丁目・番地・「他」を外す)");
  const town = T.townOfAddress("熊本県合志市須屋1234-5");
  ok(/須屋$/.test(town) && T.bestMatch(["須屋"], town) > 0, `住所の町名 (${town}) がエリアの町名「須屋」に当たる`);
  ok(T.bestMatch(["健軍本町"], "熊本市東区健軍本町") > T.bestMatch(["健軍"], "熊本市東区健軍本町"), "長く一致した町名のほうが強い");
  ok(T.bestMatch(["須屋"], town, ["須屋"]) === 0, "除く町名に当たれば入れない");
  eq(T.applyAliases("西合志須屋", [{ from: "西合志須屋", to: "須屋" }]), "須屋", "町名の読み替え");
}

/* ================================================================== */
section("2. 部数の配り方・店舗の合計と費用・業者への部数表");
{
  eq(C.spreadInt(10, [1, 1, 1]), [4, 3, 3], "端数は前から (合計は必ず一致)");
  eq(C.spreadInt(1000, [300, 100]), [750, 250], "世帯数の比で配る");
  eq(C.spreadInt(5, [0, 0]), [3, 2], "重みがなければ均等");
  const towns = { towns: [{ name: "須屋", households: 300 }, { name: "幾久富", households: 100 }], aliases: [] };
  const va = new Map([["va1", { id: "va1", name: "須屋・幾久富", code: "12", towns: ["須屋", "幾久富"] }], ["va2", { id: "va2", name: "竹迫", towns: [], households: 50 }]]);
  const tc = C.lineTownCopies({ copies: 1500, areas: [{ vendorAreaId: "va1", name: "須屋・幾久富", copies: 1000 }, { vendorAreaId: "va2", name: "竹迫", copies: 400 }, { name: "", copies: 100 }] }, va, towns);
  eq([...tc.towns.entries()], [["須屋", 750], ["幾久富", 250], ["竹迫", 400]], "発注エリア → 町名 (世帯数の比・1 町のエリアはそのまま)");
  eq(tc.unplaced, 100, "町名の分からない部数は別に数える");
  const plan = {
    fy: 2030,
    budget: { totalCopies: 10000, stores: { koshi: 3000 }, prices: { posting: { print: 2.5, delivery: 4.3 }, newspaper: { print: 2.5, delivery: 3.3 } }, max: {} },
    lines: [
      { id: "l1", storeId: "koshi", date: "2030-07-04", medium: "posting", vendorId: "v1", content: "通常", alloc: "shared", copies: 1400, areas: [{ vendorAreaId: "va1", name: "須屋・幾久富", copies: 1000 }, { vendorAreaId: "va2", name: "竹迫", copies: 400 }], ordered: { by: "u", at: "x" } },
      { id: "l2", storeId: "koshi", date: "2030-07-04", medium: "posting", vendorId: "v1", content: "イベント", alloc: "store", copies: 2000, areas: [] },
      { id: "l3", storeId: "chuo", date: "2030-08-01", medium: "newspaper", content: "通常", alloc: "shared", copies: 500, areas: [] },
    ],
  };
  const [k, ch] = C.storeSummaries(plan, ["koshi", "chuo"]);
  eq([k.total, k.shared, k.storeOwn, k.over, k.cost, k.storeCost, k.ordered], [3400, 1400, 2000, 400, Math.round(3400 * 6.8), Math.round(2000 * 6.8), 1400], "店舗の合計・按分 / 店舗別・配分を超えた部数・費用 (部数 × (印刷費 + 配布費))");
  eq([ch.total, ch.allocated, ch.over, ch.cost], [500, undefined, 0, Math.round(500 * 5.8)], "配分のない店舗は超えた部数 0");
  const sheets = C.orderSheets(plan, [{ id: "v1", name: "ポスティング業者A", medium: "posting" }], va, ["koshi", "chuo"]);
  eq(sheets.map((s) => [s.vendorName, s.date, s.total, s.rows.length, s.ordered, s.partlyOrdered]), [["ポスティング業者A", "2030-07-04", 3400, 3, false, true], ["業者未定", "2030-08-01", 500, 1, false, false]], "業者 × 配布日 の部数表 (エリアのない行は 1 行)");
  eq(sheets[0].rows[0].code, "12", "区域表の番号");
}

/* ================================================================== */
section("3. スプレッドシートの読み取りと取込");
const REACTION_GRID = [
  ["合志店", "2028年反応率実績", "2028年件数実績", "2028年配布実績", "2029年反応率実績", "2029年件数実績", "2029年配布実績", "2030年度反応率予測", "2030年度配布予定", "中央店", "2029年反応率実績", "2029年件数実績", "2029年配布実績"],
  ["須屋", "0.1", "10", "10000", "0.2", "20", "10000", "0.15", "12000", "京町", "0.05", "5", "10000"],
  ["坪井（内・南）", "", "", "", "0.1", "3", "3000", "", "", "", "", "", ""],
  ["荒尾(万田、一部)", "#DIV/0!", "", "", "", "", "", "", "", "", "", "", ""],
  ["合計", "", "13", "", "", "", "", "", "", "合計", "", "5", ""],
];
const INDIVIDUAL_GRID = [
  ["個人売上目標・実績（2030年度）"],
  ["", "合志店　目標客単価：110,000円　前年：100,000円", "", "", "中央店　目標客単価：90,000円"],
  ["", "前年実績", "目標", "実績", "前年実績", "目標", "実績"],
  ["7月", "10", "12", "", "8", "9", ""],
  ["8月", "11", "13", "", "", "", ""],
];
const PLAN_GRID = [
  ["", "年間チラシ計画（2030年度）"],
  ["", "按分予算合計【100000枚】"],
  ["", "", "合志店【60000枚】", "", "", "", "中央店【40000枚】"],
  ["", "", "ポスティング（按分）", "", "新聞折込", "", "ポスティング", "", "すぱいす"],
  ["", "", "日付", "部数", "日付", "部数", "日付", "部数", "日付", "部数"],
  ["", "7月", "7/4 通常", "5,000", "", "", "7/10", "3000"],
  ["", "", "", "", "8/8 折込\n(店舗別)", "2000"],
  ["", "9月", "", "", "", "", "", "", "9/3.4 イベント", "1000"],
  ["", "合計", "", "5000", "", "2000", "", "3000", "", "1000"],
  [],
  ["", "", "", "", "印刷費", "折込費"],
  ["", "ポスティング", "", "", "2.5", "4.3"],
  ["", "新聞折込", "", "", "2.5", "3.3"],
  ["", "すぱいす", "", "", "2.5", "2.9"],
  [],
  ["", "", "ポスMAX", "新聞折込MAX"],
  ["", "合志店", "80000", "30000"],
];
const OLD_PLAN_GRID = [["", "年間チラシ計画（2028年度）"], ["", "", "合志店【1枚】", "", "中央店【1枚】"]];
const PRIOR_PLAN_GRID = [
  ["", "年間チラシ計画（2029年度）"],
  ["", "", "合志店【50000枚】", "", "中央店【1枚】"],
  ["", "", "ポスティング（按分）", "", "ポスティング"],
  ["", "", "日付", "部数", "日付", "部数"],
  ["", "1月", "1/16.17 通常", "4,000"],
  ["", "", "10/8~10 イベント\n(予定)(店舗別)", "1,500"],
  ["", "合計", "", "5500"],
];
const wbSheets = () => [W.sheetFromGrid("町別反応率", REACTION_GRID), W.sheetFromGrid("個人件数売上", INDIVIDUAL_GRID), W.sheetFromGrid("2030年度チラシ計画", PLAN_GRID), W.sheetFromGrid("2029年度チラシ計画", PRIOR_PLAN_GRID), W.sheetFromGrid("2028年度チラシ計画", OLD_PLAN_GRID), W.sheetFromGrid("合志店町別反応率", [["x"]])];
{
  const storeOf = W.storeResolver(STORES);
  eq([storeOf("合志店"), storeOf("中央店【40000枚】"), storeOf("西店"), storeOf("西合志"), storeOf("本部")], ["koshi", "chuo", "nishi", undefined, undefined], "店舗の名前 (「西合志」は西店ではない・本部は読まない)");
  const r = W.parseReactionSheet(W.sheetFromGrid("町別反応率", REACTION_GRID), storeOf);
  eq(r.years, [2028, 2029], "実績の年");
  eq(r.areas.map((a) => `${a.storeId}:${a.name}`), ["koshi:須屋", "koshi:坪井（内・南）", "koshi:荒尾(万田、一部)", "chuo:京町"], "店舗ごとのエリア (合計の行は読まない)");
  const suya = r.areas[0];
  eq([suya.actual["2029"], suya.plan["2030"]], [{ rate: 0.2, customers: 20, copies: 10000 }, { rate: 0.15, copies: 12000 }], "年ごとの 部数・件数・反応率 と年度の予測");
  ok(r.areas[2].review.length > 0 && r.areas[2].actual["2028"] === undefined, "「#DIV/0!」は値なし・「一部」は確かめの印");
  const ind = W.parseIndividualSheet(W.sheetFromGrid("個人件数売上", INDIVIDUAL_GRID), storeOf);
  eq(ind.rows.map((x) => [x.fy, x.storeId, x.unitTarget, x.unitPrior, x.months]), [[2030, "koshi", 110000, 100000, { "2030-07": { prior: 10, target: 12 }, "2030-08": { prior: 11, target: 13 } }], [2030, "chuo", 90000, undefined, { "2030-07": { prior: 8, target: 9 } }]], "個人件数売上の目標・前年実績・目標客単価");
  eq([W.planDate("7/4", 2030), W.planDate("1/20", 2030), W.planDate("2/31", 2030), W.planDate("9/3.4", 2030)], ["2030-07-04", "2031-01-20", "2031-02-28", "2030-09-03"], "配布日 (年度の 7 月始まり・月末を超えない・最初の日)");
  const p = W.parsePlanSheet(W.sheetFromGrid("2030年度チラシ計画", PLAN_GRID), storeOf);
  eq([p.fy, p.budget.totalCopies, p.budget.stores, p.budget.prices.posting, p.budget.prices.freepaper, p.budget.max.koshi], [2030, 100000, { koshi: 60000, chuo: 40000 }, { print: 2.5, delivery: 4.3 }, { print: 2.5, delivery: 2.9 }, { posting: 80000, newspaper: 30000 }], "予算・店舗の配分・単価・MAX");
  eq(p.lines.map((l) => [l.storeId, l.date, l.medium, l.content, l.alloc, l.copies]), [["koshi", "2030-07-04", "posting", "通常", "shared", 5000], ["chuo", "2030-07-10", "posting", "", "shared", 3000], ["koshi", "2030-08-08", "newspaper", "折込", "store", 2000], ["chuo", "2030-09-03", "freepaper", "イベント", "shared", 1000]], "計画の行 (店舗・配布日・種類・内容・按分 / 店舗別・部数)");
  eq(p.lines[3].dateText, "9/3.4", "2 日にわたる配布は書いた日付も残す");

  // 取込 (何度でも同じ・画面で直した行は残す)
  const db = { stores: STORES, settings: [] };
  const plan1 = W.planPromoWorkbook(db, wbSheets());
  eq(plan1.sheets, ["町別反応率", "個人件数売上", "2030年度チラシ計画", "2029年度チラシ計画"], "読むタブ (一番新しい年度とその前の年度の計画)");
  ok(plan1.skipped.some((x) => /合志店町別反応率/.test(x)) && plan1.skipped.some((x) => /2028年度チラシ計画/.test(x)), "合志店町別反応率と 2 年度より前の計画は読まない");
  eq([plan1.counts.areas, plan1.counts.newAreas, plan1.counts.planLines, plan1.counts.newLines, plan1.counts.individualStores, plan1.review.length, plan1.counts.priorLines, plan1.counts.newPriorLines], [4, 4, 4, 4, 2, 1, 2, 2], "確認の件数 (前の年度の行も)");
  eq(plan1.prior.lines.map((l) => [l.date, l.dateText, l.content, l.alloc, l.note ?? "", l.copies]), [["2030-01-16", "1/16.17", "通常", "shared", "", 4000], ["2029-10-08", "10/8~10", "イベント", "store", "予定", 1500]], "前の年度の行 (「10/8~10」は日付の書き方・かっこが 2 つ続いても按分 / 店舗別とメモに分ける)");
  W.applyPromoWorkbook(db, plan1, "u_admin", "2031-01-01T00:00:00.000Z");
  eq(M.readPlan(db, 2029).lines.length, 2, "前の年度の計画の行も登録する");
  const snap = () => JSON.stringify(db.settings.map((s) => ({ id: s.id, v: { ...s.value, importedAt: undefined } })));
  const first = snap();
  const plan2 = W.planPromoWorkbook(db, wbSheets());
  eq([plan2.counts.newAreas, plan2.counts.newLines, plan2.counts.updatedLines, plan2.counts.removedLines], [0, 0, 0, 0], "同じ内容の 2 回目は新しいもの・更新なし");
  W.applyPromoWorkbook(db, plan2, "u_admin", "2031-01-02T00:00:00.000Z");
  eq(snap(), first, "何度取り込んでも同じ");
  // 画面で直した行・エリア・目標
  const pv = settingsOf(db, M.planId(2030));
  pv.lines[0] = { ...pv.lines[0], copies: 9999, updatedAt: "2031-01-03", updatedBy: "u" };
  const av = settingsOf(db, M.PROMO_AREAS_ID);
  av.areas[0] = { ...av.areas[0], towns: ["須屋", "幾久富"] };
  settingsOf(db, M.PROMO_INDIVIDUAL_ID).years["2030"].koshi.manual = true;
  settingsOf(db, M.PROMO_INDIVIDUAL_ID).years["2030"].koshi.unitTarget = 123;
  const plan3 = W.planPromoWorkbook(db, wbSheets());
  eq(plan3.counts.keptLines, 1, "画面で直した行は「そのまま」に数える");
  W.applyPromoWorkbook(db, plan3, "u_admin", "2031-01-04T00:00:00.000Z");
  ok(M.readPlan(db, 2030).lines.some((l) => l.copies === 9999), "画面で直した計画の行は取込で戻さない");
  eq(M.readAreas(db)[0].towns, ["須屋", "幾久富"], "画面で直したエリアの町名は変えない");
  eq(M.readIndividual(db)["2030"].koshi.unitTarget, 123, "画面で入れた目標は変えない");
  // シートから行がなくなったら、直していない取込の行は消す
  const fewer = PLAN_GRID.map((r, i) => (i === 7 ? ["", "9月"] : r));
  const plan4 = W.planPromoWorkbook(db, [W.sheetFromGrid("2030年度チラシ計画", fewer)]);
  eq(plan4.counts.removedLines, 1, "なくなった行を数える");
  W.applyPromoWorkbook(db, plan4, "u_admin", "2031-01-05T00:00:00.000Z");
  eq(M.readPlan(db, 2030).lines.length, 3, "直していない取込の行は消える");
  ok(W.planSummary(plan1).includes("反応率エリア 4 件"), "確認の文");

  // 貼り付け (区域表・反応率エリア)
  const grid = P.pasteGrid("番号\tエリア名\t町名\t世帯数\n12\t須屋・幾久富\t須屋、幾久富\t1,200\n13\t竹迫\t\t300");
  const vr = P.vendorAreaRows(grid);
  eq(vr.rows.map((x) => [x.code, x.name, x.towns, x.households]), [["12", "須屋・幾久富", ["須屋", "幾久富"], 1200], ["13", "竹迫", ["竹迫"], 300]], "区域表の貼り付け (見出しで列を決める・町名がなければエリア名から)");
  eq(P.responseAreaRows("須屋・幾久富\n坪井（内・南）").map((x) => x.towns), [["須屋", "幾久富"], ["内坪井", "南坪井"]], "反応率エリアの貼り付け");
}

/* ================================================================== */
section("4. 個人件数売上・町別反応率の集計");
{
  const cust = (id, x = {}) => ({ id, name: `顧客${id}`, type: "individual", storeId: "koshi", address: "熊本県合志市須屋1-1", createdAt: "2028-01-01", ...x });
  const order = (id, x = {}) => ({ id, number: id, customerId: "c1", storeId: "koshi", status: "completed", total: 110000, salesDate: "2029-08-10", source: "manual", createdAt: "2029-08-01", ...x });
  const settings = [
    { id: M.PROMO_AREAS_ID, value: { areas: [{ id: "ra_koshi_suya", storeId: "koshi", name: "須屋", towns: ["須屋"], exclude: [], review: [], order: 0 }, { id: "ra_koshi_tsuboi", storeId: "koshi", name: "坪井", towns: ["内坪井"], exclude: [], review: [], order: 1 }] }, updatedBy: "u", updatedAt: "x" },
    { id: M.PROMO_REACTION_HISTORY_ID, value: { areas: { ra_koshi_suya: { actual: { 2028: { copies: 10000, customers: 10, rate: 0.1 } }, plan: { 2030: { rate: 0.3, copies: 8000 } } } }, years: [2028] }, updatedBy: "u", updatedAt: "x" },
    { id: M.planId(2029), value: { budget: { stores: {}, prices: {}, max: {} }, lines: [{ id: "pl1", storeId: "koshi", date: "2029-09-01", medium: "posting", content: "", alloc: "shared", copies: 4000, areas: [{ name: "須屋", copies: 4000 }], distributed: { by: "u", at: "x" }, createdBy: "u", createdAt: "x" }] }, updatedBy: "u", updatedAt: "x" },
    { id: M.planId(2030), value: { budget: { stores: {}, prices: {}, max: {} }, lines: [{ id: "pl2", storeId: "koshi", date: "2030-07-10", medium: "posting", content: "", alloc: "shared", copies: 6000, areas: [{ name: "須屋", copies: 5000 }, { name: "竹迫", copies: 1000 }], createdBy: "u", createdAt: "x" }] }, updatedBy: "u", updatedAt: "x" },
    { id: M.PROMO_INDIVIDUAL_ID, value: { years: { 2029: { koshi: { unitTarget: 100000, months: { "2029-08": { target: 3, prior: 2 } } } } } }, updatedBy: "u", updatedAt: "x" },
  ];
  const db = {
    stores: STORES,
    settings,
    customers: [cust("c1"), cust("c2", { address: "熊本県合志市竹迫5" }), cust("c3", { type: "corporate" }), cust("c4", { address: "" })],
    orders: [
      order("o1"),
      order("o2", { salesDate: "2029-08-20", total: 55000 }), // 同じお客様の 30 日以内 = 続けての案件 (件数は数えない・売上は入れる)
      order("o3", { customerId: "c2", salesDate: "2029-09-05" }), // エリアにない町名
      order("o4", { customerId: "c3", salesDate: "2029-08-15" }), // 法人
      order("o5", { customerId: "c4", salesDate: "2029-08-16", siteAddress: "熊本市中央区内坪井町2-3" }), // 施工場所の町名
      order("o6", { salesDate: "2029-10-01", status: "cancelled" }),
      order("o7", { customerId: "c2", salesDate: "2030-07-20", siteAddress: "合志市須屋9" }),
    ],
    quotes: [],
    invoices: [],
    orderAttributions: [{ orderId: "o5", taxCategory: "exempt" }],
    promotions: [{ id: "pr1", kind: "flyer", status: "done", storeId: "koshi", startDate: "2029-11-01", copies: 1000, areas: [{ area: "須屋", copies: 1000 }] }],
  };
  const act = I.individualActuals(db);
  eq(act.get("koshi|2029-08"), { count: 2, sales: 100000 + 50000 + 110000 }, "件数 = 個人・続けての案件は数えない / 売上は税別 (非課税の受注は税を引かない)・法人は入れない");
  const rep = I.individualReport(db, 2029, ["koshi"]);
  const aug = rep.stores[0].months.find((m) => m.month === "2029-08");
  eq([aug.target, aug.prior, aug.priorSource, aug.actual.count, rep.stores[0].unitTarget], [3, 2, "sheet", 2, 100000], "目標・前年実績 (取り込んだ値)・実績");
  const rep30 = I.individualReport(db, 2030, ["koshi"]);
  const aug30 = rep30.stores[0].months.find((m) => m.month === "2030-08");
  eq([aug30.prior, aug30.priorSource], [2, "system"], "前年実績の値がなければシステムの前年の同じ月");

  const rr = R.reactionReport(db, 2030, ["koshi"], "2030-03-01");
  eq(rr.years, [2030, 2029, 2028], "表示する暦年 (取り込んだ年 + 今年まで)");
  const [suya, tsuboi] = rr.stores[0].rows;
  eq(suya.years[2028], { copies: 10000, customers: 10, rate: 0.1, source: "sheet" }, "取り込んだ年はスプレッドシートの値");
  eq([suya.years[2029].copies, suya.years[2029].customers, suya.years[2029].source], [5000, 1, "system"], "システムの年 = 配布済みの計画の行 + 実施済みのチラシ / 個人の件数 (続けての案件・法人・取消は数えない)");
  ok(Math.abs(suya.years[2029].rate - 0.02) < 1e-9, "反応率 = 件数 ÷ 部数 × 100");
  eq(tsuboi.years[2029].customers, 1, "施工場所の町名 (内坪井町 → 内坪井) で数える");
  eq([suya.forecast.rate, suya.forecast.rateSource, suya.forecast.copies, suya.forecast.copiesSource, suya.forecast.customers], [0.3, "sheet", 5000, "plan", 15], "予測 = スプレッドシートの予測反応率 × 計画の部数 (発注エリアの部数があれば計画から)");
  const take = rr.unmapped.filter((u) => /竹迫$/.test(u.town));
  eq(take.map((u) => [u.town, u.customers, u.copies, [...u.from].sort()]), [["合志市竹迫", 1, 1000, ["customer", "vendor"]]], "どのエリアにも入らない町名 (お客様の住所の「合志市竹迫」と計画の「竹迫」は 1 行)");
  eq(rr.noAddress.koshi, undefined, "住所の分かる案件は町名なしに数えない");
  db.settings.push({ id: M.PROMO_REACTION_FORECAST_ID, value: { years: { 2030: { ra_koshi_suya: 0.5 } } }, updatedBy: "u", updatedAt: "x" });
  const rr2 = R.reactionReport(db, 2030, ["koshi"], "2030-03-01");
  eq([rr2.stores[0].rows[0].forecast.rate, rr2.stores[0].rows[0].forecast.rateSource], [0.5, "manual"], "入力した予測反応率が優先");
  db.settings = db.settings.filter((x) => x.id !== M.PROMO_REACTION_FORECAST_ID);
  settingsOf(db, M.PROMO_REACTION_HISTORY_ID).areas.ra_koshi_suya.plan = {};
  const rr3 = R.reactionReport(db, 2030, ["koshi"], "2030-03-01");
  ok(rr3.stores[0].rows[0].forecast.rateSource === "actual" && Math.abs(rr3.stores[0].rows[0].forecast.rate - 0.02) < 1e-9 && rr3.stores[0].rows[1].forecast.rate === undefined, "予測がなければ前年 (2029 年) の実際の反応率・部数のないエリアは空欄");
  const drill = R.areaDrill(db, "ra_koshi_suya", 2029);
  eq([drill.towns.map((t) => [t.town, t.customers, t.copies]), drill.orders.map((o) => o.orderId)], [[["須屋", 1, 5000]], ["o1"]], "エリアの町名ごとの件数・部数と数えた受注");
}

/* ================================================================== */
section("5. 画面の操作 (Server Action)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const A = await imp("lib/actions/promo-plan.ts");
  const admin = db().users.find((u) => u.role === "admin" && u.active);
  const hq = db().users.find((u) => u.role === "hq_staff" && u.active);
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active && u.storeId !== "hq");
  const staff = db().users.find((u) => u.role === "store_staff" && u.active);
  const other = db().stores.find((s) => s.kind !== "hq" && s.id !== mgr.storeId);
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      await fn();
      return { msg: null, err: null };
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  }
  const form = (obj, multi = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
    for (const [k, list] of Object.entries(multi)) for (const v of list) fd.append(k, String(v));
    return fd;
  };
  const start = (await imp("lib/ops-reports/promo-products.ts")).promoKpiSettings(db()).fyStartMonth;
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const fy = (await imp("lib/ops-reports/promo-products.ts")).promoFyOf(todayKey, start);
  const range = M.fyRange(fy, start);
  const past = range.from;
  const future = range.to > todayKey ? range.to : undefined;

  // 業者と区域表 (本部・管理者)
  let r = await act(mgr, () => A.saveVendor(form({ name: "ポスティング業者A", medium: "posting" })));
  ok(r.err && /権限|本部/.test(r.err), "店長は業者を登録できない");
  r = await act(hq, () => A.saveVendor(form({ name: "ポスティング業者A", medium: "posting" })));
  const vendor = M.readVendors(db()).find((v) => v.name === "ポスティング業者A");
  ok(r.msg && vendor, "本部スタッフは業者を登録できる");
  r = await act(hq, () => A.importVendorAreas(form({ vendorId: vendor.id, mode: "replace", text: "番号\tエリア名\t町名\t世帯数\n1\t須屋\t須屋\t1000\n2\t幾久富\t幾久富\t500" })));
  const vAreas = M.readVendorAreas(db(), vendor.id);
  ok(r.msg && vAreas.length === 2, "区域表の貼り付け");
  ok(db().auditLogs.some((l) => l.entityId === M.vendorAreasId(vendor.id) && l.changes?.length), "変更履歴 (区域表)");

  // 計画の行
  const va = (name) => vAreas.find((a) => a.name === name).id;
  r = await act(mgr, () => A.savePlanLine(form({ fy, storeId: mgr.storeId, date: past, medium: "posting", vendorId: vendor.id, [`va_${va("須屋")}`]: "3,000", [`va_${va("幾久富")}`]: "1000", content: "通常", alloc: "shared" })));
  const line = M.readPlan(db(), fy).lines.find((l) => l.storeId === mgr.storeId && l.content === "通常");
  ok(r.msg && line && line.copies === 4000 && line.areas.length === 2 && line.source === "screen", "店長は自店舗の計画の行を登録できる (発注エリアの部数の合計)");
  r = await act(mgr, () => A.savePlanLine(form({ fy, storeId: other.id, date: past, medium: "posting", copies: "100" })));
  ok(r.err && /権限/.test(r.err) && r.path === "/promotions/plan/line", "店長はほかの店舗の行を登録できない (入力の画面に戻る)");
  r = await act(staff, () => A.savePlanLine(form({ fy, storeId: staff.storeId, date: past, medium: "posting", copies: "100" })));
  ok(r.err && /権限/.test(r.err), "店舗スタッフは計画の行を登録できない");
  r = await act(mgr, () => A.savePlanLine(form({ fy, storeId: mgr.storeId, date: `${fy + 5}-01-01`, medium: "posting", copies: "100" })));
  ok(r.err && /年度/.test(r.err), "年度の外の日付は断る");
  r = await act(mgr, () => A.savePlanLine(form({ fy, storeId: mgr.storeId, date: past, medium: "posting", copies: "" })));
  ok(r.err && /部数/.test(r.err), "部数がなければ断る");
  r = await act(mgr, () => A.savePlanLine(form({ fy, id: line.id, storeId: mgr.storeId, date: past, medium: "posting", vendorId: vendor.id, [`va_${va("須屋")}`]: "3000", [`va_${va("幾久富")}`]: "1000", content: "通常", alloc: "shared" })));
  ok(r.msg && /変わっていません/.test(r.msg), "同じ内容は保存しない");
  const logs = () => db().auditLogs.filter((l) => l.entityId === M.planId(fy));
  ok(logs().length === 1 && logs()[0].changes?.length > 0, "変更履歴 (変更前・変更後)");

  // 配布済み・発注済み
  r = await act(mgr, () => A.markPlanOrdered(form({ fy }, { lineIds: [line.id] })));
  ok(r.err && /本部/.test(r.err), "発注済みは本部スタッフ・管理者だけ");
  r = await act(hq, () => A.markPlanOrdered(form({ fy }, { lineIds: [line.id] })));
  ok(r.msg && M.readPlan(db(), fy).lines.find((l) => l.id === line.id).ordered?.by === hq.id, "発注済み (誰・いつ)");
  r = await act(mgr, () => A.savePlanLine(form({ fy, id: line.id, storeId: mgr.storeId, date: past, medium: "posting", copies: "50" })));
  ok(r.err && /発注した行/.test(r.err), "発注済みの行は店長は変えられない");
  r = await act(mgr, () => A.markPlanDistributed(form({ fy }, { lineIds: [line.id] })));
  ok(r.msg && M.readPlan(db(), fy).lines.find((l) => l.id === line.id).distributed?.by === mgr.id, "店長は自店舗の行を配布済みにできる");
  if (future) {
    r = await act(mgr, () => A.savePlanLine(form({ fy, storeId: mgr.storeId, date: future, medium: "newspaper", copies: "500", content: "先の行" })));
    const later = M.readPlan(db(), fy).lines.find((l) => l.content === "先の行");
    r = await act(mgr, () => A.markPlanDistributed(form({ fy }, { lineIds: [later.id] })));
    ok(r.err && /配布日/.test(r.err) && !M.readPlan(db(), fy).lines.find((l) => l.id === later.id).distributed, "配布日より前は配布済みにできない");
  } else ok(true, "(年度の最後の日のため、先の日付の確かめは省略)");
  r = await act(mgr, () => A.deletePlanLine(form({ fy, id: line.id })));
  ok(r.err && /本部/.test(r.err), "発注済み・配布済みの行は店長は削除できない");

  // 予測反応率
  r = await act(hq, () => A.saveResponseArea(form({ storeId: mgr.storeId, name: "須屋・幾久富" })));
  const area = M.readAreas(db()).find((a) => a.storeId === mgr.storeId && a.name === "須屋・幾久富");
  ok(r.msg && area && area.towns.join("・") === "須屋・幾久富", "反応率エリアの登録 (名前から町名)");
  r = await act(mgr, () => A.saveForecastRates(form({ fy, storeId: mgr.storeId, [`r_${area.id}`]: "0.25%" })));
  eq([Boolean(r.msg), M.readForecast(db())[String(fy)]?.[area.id]], [true, 0.25], "店長は自店舗の予測反応率を保存できる");
  r = await act(mgr, () => A.saveForecastRates(form({ fy, storeId: other.id, [`r_${area.id}`]: "1" })));
  ok(r.err && /権限/.test(r.err), "ほかの店舗の予測反応率は変えられない");
  r = await act(mgr, () => A.saveForecastRates(form({ fy, storeId: mgr.storeId, [`r_${area.id}`]: "abc" })));
  ok(r.err && /0 以上の数/.test(r.err) && M.readForecast(db())[String(fy)][area.id] === 0.25, "数でない値は断る (保存しない)");
  ok(db().auditLogs.some((l) => l.entityId === M.PROMO_REACTION_FORECAST_ID && l.changes?.some((c) => c.after === 0.25)), "変更履歴 (予測反応率)");

  // 個人件数売上の目標
  const months = (await imp("lib/ops-reports/promo-products.ts")).promoFyMonths(fy, start);
  r = await act(mgr, () => A.saveIndividualTargets(form({ fy, storeId: mgr.storeId, [`t_${months[0]}`]: "12", unitTarget: "110,000" }, { months })));
  const saved = M.readIndividual(db())[String(fy)][mgr.storeId];
  eq([Boolean(r.msg), saved.months[months[0]].target, saved.unitTarget, saved.manual], [true, 12, 110000, true], "個人件数売上の目標 (画面で入れた印)");
  r = await act(mgr, () => A.savePlanBudget(form({ fy, totalCopies: "1000" })));
  ok(r.err && /権限/.test(r.err), "予算は本部スタッフ・管理者だけ");
  r = await act(admin, () => A.savePlanBudget(form({ fy, totalCopies: "850,000", [`alloc_${mgr.storeId}`]: "300000", print_posting: "2.5", delivery_posting: "4.3" })));
  const b = M.readPlan(db(), fy).budget;
  eq([Boolean(r.msg), b.totalCopies, b.stores[mgr.storeId], b.prices.posting, b.source], [true, 850000, 300000, { print: 2.5, delivery: 4.3 }, "screen"], "予算・配分・単価");
}

/* ================================================================== */
section("6. 開発担当の取込 (data-fix)・Excel と印刷の表");
{
  const store = await imp("lib/db/store.ts");
  const db = () => store.getDb();
  const DF = await imp("lib/data-fix/promo-plan.ts");
  const book = XW.writeXlsx(wbSheets().map((s) => ({ name: s.name, rows: [...Array(Math.max(...s.rows.keys()))].map((_, i) => {
    const m = s.rows.get(i + 1);
    if (!m) return [];
    const cols = [...m.keys()].map((c) => W.colIndex(c));
    const out = Array(Math.max(...cols) + 1).fill("");
    for (const [c, v] of m) out[W.colIndex(c)] = v;
    return out;
  }) })));
  ok(XR.readXlsx(book, { sheet: (n) => n === "町別反応率" }).length === 1, "Excel に書いて読み直せる");
  const call = async (q, body) => {
    const res = await DF.promoPlanWorkbookFix(new URL(`http://test.local/api/cron/data-fix?${q}`), new Request("http://test.local/api/cron/data-fix", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    return res.json();
  };
  const body = { files: [{ name: "年間チラシ計画.xlsx", base64: Buffer.from(book).toString("base64") }] };
  const before = M.readAreas(db()).length;
  let j = await call("task=promo-plan-workbook", body);
  ok(j.ok && !j.applied && j.counts.areas === 4 && j.counts.planLines === 4 && j.review.length === 1 && j.changed, "確認だけ (件数・確かめるエリア)");
  eq(M.readAreas(db()).length, before, "確認では書かない");
  j = await call("task=promo-plan-workbook&apply=1", body);
  ok(j.ok && j.applied && M.readAreas(db()).length === before + 4 && M.readPlan(db(), 2030).lines.length === 4, "apply=1 で書く");
  ok(db().auditLogs.some((l) => l.entityId === M.PROMO_PLAN_IMPORT_ID && l.userId === "system" && l.changes?.length), "変更履歴 (取込の内容)");
  j = await call("task=promo-plan-workbook&apply=1", body);
  ok(j.ok && !j.applied && !j.changed, "同じ内容は書かない (何度実行しても同じ)");
  j = await call("task=promo-plan-workbook", { files: [{ name: "x.csv", base64: Buffer.from("a,b\n1,2").toString("base64") }] });
  ok(!j.ok && j.problems.length, "取り込むタブのないファイルは断る");
  j = await call("task=promo-plan-workbook", { files: [{ name: "年間チラシ計画 - 町別反応率.csv", base64: Buffer.from(REACTION_GRID.map((r) => r.map((v) => `"${v}"`).join(",")).join("\n")).toString("base64") }] });
  ok(j.ok && j.sheets.includes("町別反応率") && j.counts.areas === 4, "タブごとの CSV (ファイル名のタブの名前)");

  // Excel と印刷の表 (同じ関数)
  const EX = await imp("lib/promo-plan/export.ts");
  const admin = db().users.find((u) => u.role === "admin" && u.active);
  for (const kind of ["individual", "plan", "orders", "reaction"]) {
    const ex = EX.promoPlanExport(db(), admin, { kind, pfy: "2030" }, "2031-03-01");
    ok(ex.kind === kind && ex.sheets.length > 0 && XW.writeXlsx(ex.sheets).length > 1000, `${ex.label} の表 (${ex.sheets.length} 枚) を Excel にできる`);
  }
  const ord = EX.promoPlanExport(db(), admin, { kind: "orders", pfy: "2030" }, "2031-03-01");
  ok(ord.sheets.length === 4, "部数表は業者 × 配布日ごとに 1 枚");
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active && u.storeId !== "hq");
  const P2 = await imp("lib/auth/permissions.ts");
  ok(P2.canViewPromoPlan(mgr) && P2.canEditPromoPlanStore(mgr, mgr.storeId) && !P2.canManagePromoPlan(mgr) && !P2.canEditPromoPlanStore(mgr, "hq"), "権限 (店長は自店舗・取込と予算は本部・管理者)");
}

console.log(`\n${pass} 件 OK${fails.length ? ` / ${fails.length} 件 NG` : ""}`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  NG:", f);
  process.exit(1);
}
