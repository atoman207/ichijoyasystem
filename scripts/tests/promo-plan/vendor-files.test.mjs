/**
 * 業者の部数表のファイル (年間チラシ計画の発注エリアごとの部数) のテスト
 *   node scripts/tests/promo-plan/vendor-files.test.mjs   (npm run test:promo-plan の続き)
 * 1. 様式の読み取り: ハイコムのエリア表 (今の様式・以前の様式)・西日本新聞総合オリコミの折込部数表・すぱいすの配布予定表 (月の列ごとの回)
 * 2. ファイルの名前から分かること (店舗・配布日・部数・按分 / 店舗別)
 * 3. 計画の行との突き合わせ (部数の裏付け・2 つの候補・同じ回の別のファイル・分けた部数表の合計・取りやめ)
 * 4. 区域表への登録 (番号で更新・画面で入れた町名を残す・販売店の町名を推測しない) と行の部数 (区域表にないエリア・行の部数に合わせる)
 * 5. まとめての取込 (planVendorImport → applyVendorImport。何度実行しても同じ・画面で入れた行は変えない)
 * 6. 画面の操作 (業者のファイルから区域表・計画の行の「部数表のファイルから読み込む」) と開発担当の取込 (data-fix の promo-vendor-files)
 * データはすべて架空 (一時フォルダーの JSON)。外部への送信の設定は消す
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-promo-vendor-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "promo-vendor-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-promo-vendor",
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

const W = await imp("lib/promo-plan/workbook.ts");
const VF = await imp("lib/promo-plan/vendor-files.ts");
const VM = await imp("lib/promo-plan/vendor-match.ts");
const VA = await imp("lib/promo-plan/vendor-apply.ts");
const VI = await imp("lib/promo-plan/vendor-import.ts");
const VR = await imp("lib/promo-plan/vendor-read.ts");
const M = await imp("lib/promo-plan/model.ts");
const C = await imp("lib/promo-plan/calc.ts");
const XW = await imp("lib/xlsx-write.ts");
const g = W.sheetFromGrid;

/* ---------------- 架空のファイル ---------------- */
// ハイコム (今の様式): 地区マスタ・エリアマスタ (区域表)・エリア表のみ (発注の部数)
const hicomSheets = (copies = [["2-1", "1000"], ["2-2", "600"], ["1-1", "400"]]) => [
  g("地区マスタ", [["名称", "コード"], ["城北地区", "1"], ["合志地区", "2"]]),
  g("エリアマスタ", [
    ["地区", "", "コード", "", "", "エリア名", "", "", "合計"],
    ["2", "", "2-1", "", "", "須屋", "", "", "1200"],
    ["2", "", "2-2", "", "", "幾久富・竹迫", "", "", "800"],
    ["1", "", "1-1", "", "", "植木町岩野", "", "", "500"],
  ]),
  g("エリア表のみ", [
    ["ｴﾘｱ№", "エリア名", "配布数", "", "ｴﾘｱ№", "エリア名", "配布数"],
    [copies[0][0], "", copies[0][1], "", copies[2]?.[0] ?? "", "", copies[2]?.[1] ?? ""],
    [copies[1][0], "", copies[1][1]],
  ]),
];
// ハイコム (以前の様式): 配布地区名の枠
const hicomOldSheets = () => [
  g("合志", [
    ["", "02 合志地区"],
    ["", "ｴﾘｱNo", "配布地区名", "合計数", "配布数"],
    ["", "1", "須屋", "1200", "1000"],
    ["", "2", "幾久富", "800", "600"],
    [],
    ["調整後部数／"],
    ["1500"],
  ]),
];
// 西日本新聞総合オリコミ: 販売店ごとの部数・折込部数 (新聞ごとの列の組) と 入力 (折込日・広告主・部数)
const nishiSheets = (total = "3500") => [
  g("熊本市", [
    ["", "", "西日本新聞", "", "", "", "熊本日日新聞"],
    ["", "地区", "販売店名", "コード", "部数", "折込部数", "販売店名", "コード", "部数", "折込部数"],
    ["", "北区", "植木", "123456", "1500", "1000", "菊池", "654321", "3000", "2000"],
    ["", "", "合志", "111111", "800", "500"],
    ["", "", "旧店", "222222", "廃店", ""],
    ["", "部数計", "", "", "2300", "1500"],
  ]),
  g("入力", [["", "折込日", "", "", "2030/10/5"], ["", "広告主", "", "", "架空の会社"], ["", "タイトル", "", "", "秋のチラシ"], ["", "部数", "", "", total]]),
];
// すぱいす: 番号のまとまり × 販売店、月の列 = 1 回の配布
const spiceSheets = () => [
  g("配布予定表", [
    ["No", "地域", "販売店", "配布部数", "除外後", "12月", "1月"],
    ["1", "須屋・幾久富", "A店", "1000", "900", "1500", ""],
    ["", "", "B店", "700", "600", "", ""],
    ["2", "竹迫", "C店", "500", "", "", "500"],
  ]),
];

/* ================================================================== */
section("1. 様式の読み取り");
{
  const h = VF.readVendorFile(hicomSheets());
  ok(h?.kind === "hicom" && h.fromMaster, "ハイコムのエリア表 (シート「エリアマスタ」= 今の様式)");
  eq(h.areas.map((a) => [a.code, a.name, a.towns, a.households, a.district]), [["2-1", "須屋", ["須屋"], 1200, "合志地区"], ["2-2", "幾久富・竹迫", ["幾久富", "竹迫"], 800, "合志地区"], ["1-1", "植木町岩野", ["植木町岩野"], 500, "城北地区"]], "区域表 (番号・エリア名・町名・世帯数・地区)");
  eq([[...h.copies.entries()], h.total], [[["2-1", 1000], ["1-1", 400], ["2-2", 600]], 2000], "エリア表のみ の 2 つの枠の配布数");
  ok(VF.vendorSheetWanted("エリアマスタ") && VF.vendorSheetWanted("熊本市") && !VF.vendorSheetWanted("グラフ"), "読むシートだけを選ぶ (大きなファイル)");

  const o = VF.readVendorFile(hicomOldSheets());
  ok(o?.kind === "hicom" && !o.fromMaster, "以前の様式 (配布地区名の枠) もハイコム。区域表には登録しない印 (fromMaster = false)");
  eq(o.areas.map((a) => [a.code, a.name, a.households, a.district]), [["2-1", "須屋", 1200, "合志地区"], ["2-2", "幾久富", 800, "合志地区"]], "枠の上の「02 合志地区」で番号 (地区-番号)");
  ok(o.total === 1600 && o.warnings.some((w) => /調整後部数.*1,500/.test(w)), "業者と決めた部数 (調整後部数) がエリアの合計と違えば知らせる");

  const n = VF.readVendorFile(nishiSheets());
  ok(n?.kind === "nishinippon" && n.fromMaster, "西日本新聞総合オリコミの折込部数表");
  eq(n.areas.map((a) => [a.code, a.name, a.towns, a.households, a.district, a.noGuess]), [["123456", "西日本 植木", [], 1500, "北区", true], ["654321", "熊日 菊池", [], 3000, "北区", true], ["111111", "西日本 合志", [], 800, "北区", true]], "販売店 = 発注エリア (新聞・地区。町名は推測しない印 noGuess)");
  ok(!n.areas.some((a) => a.code === "222222"), "「廃店」の販売店は読まない");
  eq([n.total, n.date, n.client, n.title, n.warnings], [3500, "2030-10-05", "架空の会社", "秋のチラシ", []], "折込日・広告主・タイトル・部数 (シート「入力」)");
  ok(VF.readVendorFile(nishiSheets("3000")).warnings.some((w) => /3,500.*3,000/.test(w)), "販売店の折込部数の合計と入力の部数が違えば知らせる");

  const s = VF.readVendorFile(spiceSheets());
  ok(s?.kind === "spice" && s.rounds?.length === 2, "すぱいすの配布予定表 (月の列 = 回)");
  eq(s.rounds.map((r) => [r.label, r.month, r.total, [...r.copies.entries()]]), [["12月", 12, 1500, [["1-A店", 900], ["1-B店", 600]]], ["1月", 1, 500, [["2-C店", 500]]]], "まとまりの部数を販売店に (除外後の部数)");
  ok(s.copies.size === 0 && s.warnings.some((w) => /2 回分/.test(w)), "何回分もあるファイルは配布の月を選ぶ");
  eq(s.areas.find((a) => a.code === "1-A店").towns, ["須屋", "幾久富"], "まとまりの地域から町名");
  eq([VF.roundCopies(s, 12)?.total, VF.roundCopies(s, 1)?.total, VF.roundCopies(s, 3)], [1500, 500, undefined], "配布日の月の列 (ない月は undefined)");
  const bad = VF.readVendorFile([g("配布予定表", [["No", "地域", "販売店", "配布部数", "除外後", "12月"], ["1", "須屋", "A店", "1000", "900", "1200"]])]);
  ok(bad.warnings.some((w) => /1,200.*900/.test(w)), "まとまりの部数と販売店の部数の合計が違えば知らせる");

  ok(VF.readVendorFile([g("Sheet1", [["名前", "電話"], ["x", "y"]])]) === undefined, "様式の分からないファイルは undefined");
  eq([VF.countOf("1,234"), VF.countOf("１２３"), VF.countOf("廃店"), VF.fileDate("47757"), VF.fileDate("2030.1.2")], [1234, 123, undefined, "2030-10-01", "2030-01-02"], "数・日付の読み方 (Excel の日数を含む)");

  // Excel のバイト列から (書いて読み直す)
  const rowsOf = (sh) => [...Array(Math.max(...sh.rows.keys()))].map((_, i) => {
    const m = sh.rows.get(i + 1);
    if (!m) return [];
    const out = Array(Math.max(...[...m.keys()].map((c) => W.colIndex(c))) + 1).fill("");
    for (const [c, v] of m) out[W.colIndex(c)] = v;
    return out;
  });
  const bytes = XW.writeXlsx(hicomSheets().map((sh) => ({ name: sh.name, rows: rowsOf(sh) })));
  const rb = VR.readVendorBytes(bytes);
  ok(rb?.kind === "hicom" && rb.areas.length === 3 && rb.total === 2000, "Excel のファイル (バイト列) から読む");
  const oldBytes = XW.writeXlsx(hicomOldSheets().map((sh) => ({ name: sh.name, rows: rowsOf(sh) })));
  ok(VR.readVendorBytes(oldBytes)?.fromMaster === false, "読むシートの名前でないシート (以前の様式) も 2 回目に読む");
  ok(VR.isVendorWorkbookName("a.xlsx") && VR.isVendorWorkbookName("b.XLSM") && !VR.isVendorWorkbookName("c.xls") && !VR.isVendorWorkbookName("d.csv"), "読めるファイルは .xlsx・.xlsm");
  globalThis.__bytes = { hicom: bytes, nishi: XW.writeXlsx(nishiSheets().map((sh) => ({ name: sh.name, rows: rowsOf(sh) }))), spice: XW.writeXlsx(spiceSheets().map((sh) => ({ name: sh.name, rows: rowsOf(sh) }))), old: oldBytes };
}

/* ================================================================== */
section("2. ファイルの名前から分かること");
{
  const names = ["合志", "中央", "西", "玉名"];
  eq(VF.vendorFileHints("2029年度/2030.4/【按分】R12.4月2.3日ポス合志店39448枚イベントチラシ.xlsx", names), { storeWords: ["合志"], dates: [{ year: 2030, month: 4, day: 2 }], copies: [39448], alloc: "shared" }, "令和の日付・店舗・部数・按分");
  eq(VF.vendorFileHints("2030.10/西日本 中央 10月5日 3,500部 店舗別.xlsx", names).storeWords, ["中央"], "「西日本」は店舗の「西」に数えない");
  eq(VF.vendorFileHints("2030.10/西日本 中央 10月5日 3,500部 店舗別.xlsx", names).dates.map((d) => [d.year, d.month, d.day]), [[2030, 10, 5]], "年の分からない日はフォルダーの年・月");
  eq(VF.vendorFileHints("2030.10/西日本 中央 10月5日 3,500部 店舗別.xlsx", names).alloc, "store", "店舗別");
  const hy = VF.vendorFileHints("2030年配布実績/玉名 11月7日 2030 8000.xlsx", names);
  eq([hy.storeWords, hy.dates.map((d) => [d.year, d.month, d.day]), hy.copies], [["玉名"], [[2030, 11, 7]], [8000]], "「2030年配布実績」は暦年・年の数字は部数にしない");
  ok(VM.isCancelledPath("2030.10/変更削除/合志 10月5日.xlsx") && !VM.isCancelledPath("2030.10/合志 10月5日.xlsx"), "取りやめた発注のフォルダー");
}

/* ================================================================== */
section("3. 計画の行との突き合わせ");
const storeShort = new Map([["koshi", "合志"], ["chuo", "中央"], ["nishi", "西"], ["tamana", "玉名"]]);
const NAMES = [...storeShort.values()];
const L = (id, storeId, date, medium, copies, extra = {}) => ({ id, fy: 2030, storeId, date, medium, copies, alloc: "shared", content: "通常", ...extra });
{
  const lines = [L("p1", "koshi", "2030-10-05", "posting", 2000), L("n1", "koshi", "2030-10-05", "newspaper", 3500), L("p2", "chuo", "2030-10-05", "posting", 2000), L("t1", "tamana", "2030-11-07", "posting", 8000)];
  const item = (key, p, medium, total, month) => ({ key, path: p, hints: VF.vendorFileHints(p, NAMES), medium, total, ...(month ? { month } : {}) });
  const twin = (key, p) => item(key, p, "posting", 2000);
  const t1 = VM.matchVendorFiles([twin("x1", "2030年度/2030.10/ポス合志店 10月5日 2000枚.xlsx"), twin("x2", "2030年配布実績/2030.10/ポス合志店 10月5日 2000枚.xlsx")], lines, storeShort);
  const t2 = VM.matchVendorFiles([twin("x2", "2030年配布実績/2030.10/ポス合志店 10月5日 2000枚.xlsx"), twin("x1", "2030年度/2030.10/ポス合志店 10月5日 2000枚.xlsx")], lines, storeShort);
  ok(t1.find((x) => x.lineId)?.item.key === "x1" && t2.find((x) => x.lineId)?.item.key === "x1", "同じ点数の 2 つのファイルは名前の順 (渡す順に左右されない)");
  const r = VM.matchVendorFiles([
    item("a", "2030.10/R12.10月5日ポス合志店2000枚.xlsx", "posting", 2000),
    item("b", "2030.10/西日本 合志 10月5日.xlsx", "newspaper", 3500),
    item("c", "2030.10/ポス 10月5日.xlsx", "posting", 2000),
    item("d", "2030.10/変更削除/ポス合志店 10月5日 2000枚.xlsx", "posting", 2000),
    item("e", "2030.11/玉名 11月7日 A.xlsx", "posting", 5000),
    item("f", "2030.11/玉名 11月7日 B.xlsx", "posting", 3000),
    item("g", "2030.10/ポス合志店 10月5日 1500枚.xlsx", "posting", 1500),
  ], lines, storeShort);
  const by = Object.fromEntries(r.map((x) => [x.item.key, x]));
  ok(by.a.lineId === "p1" && by.a.how === "single" && by.a.reasons.includes("部数が同じ"), "店舗・配布日・部数で 1 つの行に決まる");
  ok(by.b.lineId === "n1", "新聞折込のファイルは新聞折込の行");
  ok(!by.c.lineId && /2 つ以上/.test(by.c.why), "店舗の分からない名前で 2 つの店舗の行が合うときは決めない");
  ok(!by.d.lineId && /取りやめ/.test(by.d.why), "変更削除のフォルダーは使わない");
  ok(by.e.lineId === "t1" && by.f.lineId === "t1" && by.e.how === "sum" && by.f.how === "sum", "分けた部数表 (同じ店舗・配布日) の合計が行の部数なら同じ行");
  ok(!by.g.lineId && by.g.why, "部数の裏付けのないファイルは決めない (配布日だけでは決めない)");
  const dup = VM.matchVendorFiles([item("x", "2030.10/R12.10月5日ポス合志店2000枚.xlsx", "posting", 2000), item("y", "2030.10/ポス合志店 10月5日 2000枚 修正.xlsx", "posting", 2000)], lines, storeShort);
  ok(dup.filter((x) => x.lineId === "p1").length === 1 && dup.some((x) => /同じ回の別のファイル/.test(x.why ?? "")), "同じ行に 2 つのファイル → 点数の高いほう、ほかは「同じ回の別のファイル」");
  const sp = VM.matchVendorFiles([item("s12", "2030.12/すぱいす 西.xlsx", "freepaper", 1500, 12)], [L("w1", "nishi", "2030-12-04", "newspaper", 1500), L("w2", "nishi", "2031-01-10", "newspaper", 1500)], storeShort);
  ok(sp[0].lineId === "w1", "すぱいすの月の列はその月の行 (新聞折込とフリーペーパーは同じ折込)");
}

/* ================================================================== */
section("4. 区域表への登録と行の部数");
{
  const h = VF.readVendorFile(hicomSheets());
  const vid = "pv_hicom";
  const m1 = VA.mergeVendorAreas([], vid, h.areas, { updateExisting: true });
  ok(m1.added === 3 && m1.areas.every((a) => a.id && a.code), "新しい区域表 (番号から ID)");
  const edited = m1.areas.map((a) => (a.code === "2-2" ? { ...a, towns: ["幾久富"], townsAuto: undefined } : a)); // 画面で直した町名 (saveVendorArea は townsAuto を外す)
  const renamed = h.areas.map((a) => (a.code === "2-1" ? { ...a, name: "須屋 (一部)", households: 1300 } : a));
  const m2 = VA.mergeVendorAreas(edited, vid, renamed, { updateExisting: true });
  ok(m2.updated === 1 && m2.areas.find((a) => a.code === "2-1").households === 1300 && m2.areas.find((a) => a.code === "2-1").id === m1.areas[0].id, "同じ番号は名前・世帯数を新しく (ID はそのまま)");
  eq(m2.areas.find((a) => a.code === "2-2").towns, ["幾久富"], "画面で入れた町名は残す");
  const m3 = VA.mergeVendorAreas(m2.areas, vid, h.areas.slice(0, 1), { updateExisting: true });
  ok(m3.areas.length === 3, "ファイルにない番号は消さない");
  const again = VA.mergeVendorAreas(m1.areas, vid, h.areas, { updateExisting: true });
  ok(again.added === 0 && again.updated === 0 && JSON.stringify(again.areas.map(VA.canonVendorArea)) === JSON.stringify(m1.areas.map(VA.canonVendorArea)), "同じファイルをもう一度読んでも同じ");

  const n = VF.readVendorFile(nishiSheets());
  const resp = [{ name: "植木", towns: ["植木町岩野", "植木町滴水"] }, { name: "合志(須屋)", towns: ["須屋"] }];
  const mn = VA.mergeVendorAreas([], "pv_nishi", n.areas, { updateExisting: true, responseAreas: resp });
  eq(mn.areas.find((a) => a.code === "123456").towns, ["植木町岩野", "植木町滴水"], "販売店と同じ名前の反応率エリアがあればその町名 (印 townsAuto)");
  ok(mn.areas.find((a) => a.code === "123456").townsAuto && mn.areas.find((a) => a.code === "654321").towns.length === 0, "名前の当たらない販売店は町名を入れない (推測しない)");
  eq(VA.dealerTowns("熊日 植木中央", resp), ["植木町岩野", "植木町滴水"], "方角だけ違う名前 (植木中央 → 植木) は同じエリア");
  eq(VA.dealerTowns("西日本 合志", resp), ["須屋"], "「合志(須屋)」のように括弧の前が販売店の名前");
  eq(C.vendorAreaTownList({ name: "熊日 菊池", towns: [], noGuess: true }, new Set()), [], "町名のない販売店はエリア名から町名を推測しない");

  const la = VA.lineAreasFromFiles([{ copies: h.copies, areas: h.areas }], m1.areas);
  ok(la.matched === 2000 && la.free === 0 && la.areas.length === 3 && la.areas.every((a) => a.vendorAreaId), "ファイルの番号 → 区域表の発注エリア");
  const o = VF.readVendorFile(hicomOldSheets());
  const lo = VA.lineAreasFromFiles([{ copies: o.copies, areas: o.areas }], m1.areas);
  ok(lo.free === 600 && lo.matched === 1000 && lo.areas.some((a) => !a.vendorAreaId && a.name === "幾久富"), "同じ番号でも名前の違うエリアは区域表にないエリアとして名前で");
  const sc = VA.lineAreasFromFiles([{ copies: h.copies, areas: h.areas }], m1.areas, 1500);
  ok(sc.scaledFrom === 2000 && sc.areas.reduce((a, x) => a + x.copies, 0) === 1500, "行の部数 (業者と決めた部数) に割合で合わせる (合計は必ず一致)");
}

/* ================================================================== */
section("5. まとめての取込 (planVendorImport → applyVendorImport)");
{
  const settings = [];
  const db = { settings, stores: [{ id: "koshi", name: "合志店", shortName: "合志", kind: "store" }, { id: "tamana", name: "玉名店", shortName: "玉名", kind: "store" }, { id: "hq", name: "本部", shortName: "本部", kind: "hq" }] };
  const plan = { budget: { totalCopies: 0, stores: {}, prices: {}, max: {} }, lines: [
    { id: "p1", storeId: "koshi", date: "2030-10-05", medium: "posting", content: "通常", alloc: "shared", copies: 2000, areas: [] },
    { id: "p9", storeId: "koshi", date: "2031-05-01", medium: "posting", content: "春", alloc: "shared", copies: 2000, areas: [] },
    { id: "s1", storeId: "tamana", date: "2030-10-05", medium: "posting", content: "通常", alloc: "shared", copies: 2000, areas: [{ name: "手で入れた", copies: 2000 }] },
  ] };
  M.writeSetting(db, M.planId(2030), plan, "u", "2030-01-01T00:00:00Z");
  M.writeSetting(db, M.planId(2029), { budget: plan.budget, lines: [] }, "u", "2030-01-01T00:00:00Z");
  const before2029 = JSON.stringify(settings.find((s) => s.id === M.planId(2029)));
  const files = [
    { name: "2030.10/R12.10月5日ポス合志店2000枚.xlsx", read: VF.readVendorFile(hicomSheets()) },
    { name: "2031.5/ポス合志店 5月1日 2000枚.xlsx", read: VF.readVendorFile(hicomSheets()) },
    { name: "2030.10/ポス玉名店 10月5日 2000枚.xlsx", read: VF.readVendorFile(hicomSheets()) },
    { name: "メモ.xlsx", read: undefined },
  ];
  const p = VI.planVendorImport(db, files, { by: "u", at: "2030-12-01T00:00:00Z", today: "2030-12-01" });
  eq(p.vendors.map((v) => [v.name, v.isNew, v.added, v.areas]), [["ハイコムポスティング", true, 3, 3]], "業者がなければ登録し、区域表を足す");
  const row = (id) => p.lines.find((l) => l.lineId === id);
  ok(row("p1").status === "areas" && row("p1").distributed && row("p1").ordered, "配布日の過ぎた行 = 発注済み・配布済み (町別反応率の実績)");
  ok(row("p9").status === "areas" && !row("p9").distributed && row("p9").ordered, "配布日の前の行は発注済みだけ");
  ok(row("s1").status === "screen", "画面で発注エリアごとの部数を入れた行は変えない");
  eq(p.unknown, ["メモ.xlsx"], "様式の分からないファイル");
  const changed = VI.applyVendorImport(db, p, "u", "2030-12-01T00:00:00Z");
  ok(changed.includes(M.PROMO_VENDORS_ID) && changed.includes(M.planId(2030)) && !changed.includes(M.planId(2029)), "変わった設定だけ書く (行の変わらない年度は書かない)");
  eq(JSON.stringify(settings.find((s) => s.id === M.planId(2029))), before2029, "ほかの年度の計画はそのまま");
  const l1 = M.readPlan(db, 2030).lines.find((l) => l.id === "p1");
  ok(l1.vendorId && l1.areas.length === 3 && l1.areaFiles?.names[0].startsWith("R12.10月5日") && l1.distributed?.by === "u", "行に業者・発注エリアごとの部数・元のファイル (areaFiles)");
  const tc = C.lineTownCopies(l1, new Map(M.readVendorAreas(db, l1.vendorId).map((a) => [a.id, a])), { towns: [], aliases: [] });
  eq([...tc.towns.entries()].sort(), [["須屋", 1000], ["幾久富", 300], ["植木町岩野", 400], ["竹迫", 300]].sort(), "町名ごとの部数 (町別反応率の部数)");
  const p2 = VI.planVendorImport(db, files, { by: "u2", at: "2030-12-02T00:00:00Z", today: "2030-12-02" });
  ok(p2.lines.filter((l) => l.lineId !== "s1").every((l) => l.status === "same") && p2.vendors[0].added === 0 && !p2.vendors[0].isNew, "2 回目は同じ (前回と同じ)");
  eq(VI.applyVendorImport(db, p2, "u2", "2030-12-02T00:00:00Z"), [], "何度実行しても書かない");
  const p4 = VI.planVendorImport(db, [...files].reverse(), { by: "u2", at: "2030-12-02T00:00:00Z", today: "2030-12-02" });
  ok(JSON.stringify(p4.lines) === JSON.stringify(p2.lines) && JSON.stringify(p4.vendors) === JSON.stringify(p2.vendors), "ファイルの順が違っても同じ結果");
  const p3 = VI.planVendorImport(db, files, { by: "u", at: "x", today: "2030-12-02", assign: { "2031.5/ポス合志店 5月1日 2000枚.xlsx#": "skip" } });
  ok(!p3.lines.some((l) => l.lineId === "p9") && p3.files.find((f) => f.name.startsWith("2031.5")).results[0].why === "指定で使わない", "人の指定 (assign) で使わない");
  const empty = { settings: [], stores: db.stores };
  eq(VI.applyVendorImport(empty, VI.planVendorImport(empty, [{ name: "メモ.xlsx", read: undefined }], { by: "u", at: "x", today: "2030-12-01" }), "u", "x"), [], "業者のファイルがなければ何も作らない");
  ok(/ハイコムポスティング/.test(VI.vendorImportSummary(p)), "確認の文");
}

/* ================================================================== */
section("6. 画面の操作と開発担当の取込");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const A = await imp("lib/actions/promo-plan.ts");
  const LS = await imp("lib/promo-plan/line-stage.ts");
  const admin = db().users.find((u) => u.role === "admin" && u.active);
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active && u.storeId !== "hq");
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      await fn();
      return { msg: null, err: null };
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { path: u.pathname, sp: u.searchParams, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  }
  const fileForm = (obj, name, bytes) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
    fd.set("file", new File([bytes], name));
    return fd;
  };
  const B = globalThis.__bytes;
  let r = await act(mgr, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "エリア表.xlsx", B.hicom)));
  ok(r.err && !M.readVendors(db()).length, "業者の区域表の読み込みは本部スタッフ・管理者だけ");
  r = await act(admin, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "旧エリア表.xlsx", B.old)));
  ok(r.err && /以前の様式/.test(r.err), "以前の様式のファイルでは区域表を登録しない");
  r = await act(admin, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "エリア表.xlsx", B.hicom)));
  const hv = M.readVendors(db()).find((v) => v.name === "ハイコムポスティング");
  ok(!r.err && hv && M.readVendorAreas(db(), hv.id).length === 3 && r.sp.get("vendor") === hv.id, "業者のファイルから区域表 (業者がなければ登録)");
  ok(db().auditLogs.some((l) => l.entityId === M.vendorAreasId(hv.id) && /エリア表\.xlsx/.test(l.summary)), "変更履歴");
  r = await act(admin, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "エリア表.xlsx", B.hicom)));
  ok(!r.err && /新しく 0 件・更新 0 件・変わらない 3 件/.test(r.msg), "同じファイルをもう一度 = 変わらない");
  r = await act(admin, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "メモ.txt", new Uint8Array([1, 2, 3]))));
  ok(r.err, "Excel でないファイルは断る");

  // 計画の行の「部数表のファイルから読み込む」(保存はしない。欄に入れる)
  const fy = 2031;
  const lineId = "pl_test_line";
  await store.mutate((d) => {
    M.writeSetting(d, M.planId(fy), { budget: { totalCopies: 0, stores: {}, prices: {}, max: {} }, lines: [{ id: lineId, storeId: mgr.storeId, date: "2031-12-04", medium: "posting", content: "通常", alloc: "shared", copies: 1500, areas: [] }] }, admin.id, new Date().toISOString());
  });
  r = await act(mgr, () => A.loadPlanLineFile(fileForm({ fy, id: lineId, returnTo: "/promotions?tab=plan" }, "部数表.xlsx", B.hicom)));
  const key = r.sp?.get("staged");
  const staged = key ? await LS.readStagedLineFile(key, mgr.id) : undefined;
  ok(!r.err && r.path === "/promotions/plan/line" && staged?.vendorId === hv.id && staged.total === 2000 && staged.areas.length === 3, "店長も自店舗の行にファイルの部数を読み込める (欄に入れるだけ)");
  ok(M.readPlan(db(), fy).lines[0].areas.length === 0, "読み込むだけでは計画の行は変わらない");
  ok(key && (await LS.readStagedLineFile(key, admin.id)) === undefined, "読み込んだ内容はほかの人には見えない");
  r = await act(mgr, () => A.loadPlanLineFile(fileForm({ fy, id: lineId, returnTo: "/promotions?tab=plan" }, "すぱいす.xlsx", B.spice)));
  ok(r.err && /まだ登録されていません/.test(r.err) && M.readVendors(db()).every((v) => v.name !== "すぱいす"), "店長の読み込みでは業者を登録しない (本部・管理者に区域表の登録を頼む)");
  r = await act(admin, () => A.importVendorFile(fileForm({ returnTo: "/promotions?tab=areas" }, "配布予定表.xlsx", B.spice)));
  ok(!r.err && M.readVendors(db()).some((v) => v.name === "すぱいす"), "すぱいすの配布予定表から区域表");
  r = await act(mgr, () => A.loadPlanLineFile(fileForm({ fy, id: lineId, returnTo: "/promotions?tab=plan" }, "すぱいす.xlsx", B.spice)));
  const sk = r.sp?.get("staged");
  const ss = sk ? await LS.readStagedLineFile(sk, mgr.id) : undefined;
  ok(!r.err && ss?.total === 1500 && ss.free === 0 && ss.label === "12月" && ss.names[0] === "すぱいす.xlsx (12月)", "何回分もあるファイルは行の配布日の月 (12月) の列");
  // 保存 (savePlanLine) で元のファイルを残す
  const vAreas = M.readVendorAreas(db(), hv.id);
  const save = new FormData();
  for (const [k, v] of Object.entries({ fy, id: lineId, returnTo: "/promotions?tab=plan", storeId: mgr.storeId, date: "2031-12-04", medium: "posting", content: "通常", alloc: "shared", vendorId: hv.id, stagedFiles: staged.names.join("\n") })) save.set(k, String(v));
  for (const a of staged.areas) save.set(`va_${a.vendorAreaId}`, String(a.copies));
  r = await act(mgr, () => A.savePlanLine(save));
  const saved = M.readPlan(db(), fy).lines[0];
  ok(!r.err && saved.areas.length === vAreas.length && saved.areaFiles?.names[0] === "部数表.xlsx" && saved.vendorId === hv.id, `保存で発注エリアごとの部数と元のファイル名 (${r.err ?? "ok"})`);
  const save2 = new FormData();
  for (const [k, v] of save.entries()) if (k !== "stagedFiles") save2.set(k, v);
  save2.set(`va_${vAreas[0].id}`, "1");
  r = await act(mgr, () => A.savePlanLine(save2));
  ok(!r.err && !M.readPlan(db(), fy).lines[0].areaFiles, "画面で部数を変えたら元のファイルの印は外す");

  // 開発担当の取込 (data-fix の promo-vendor-files)
  const DF = await imp("lib/data-fix/promo-vendor-1212.ts");
  const call = async (q, body) => {
    const res = await DF.promoVendorFilesFix(new URL(`http://test.local/api/cron/data-fix?${q}`), new Request("http://test.local/api/cron/data-fix", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    return res.json();
  };
  await store.mutate((d) => {
    M.writeSetting(d, M.planId(2025), { budget: { totalCopies: 0, stores: {}, prices: {}, max: {} }, lines: [{ id: "df1", storeId: "koshi", date: "2025-10-05", medium: "newspaper", content: "通常", alloc: "shared", copies: 3500, areas: [] }] }, admin.id, new Date().toISOString());
  });
  const body = { owner: admin.id, files: [{ name: "2025.10/西日本 合志 10月5日.xlsx", base64: Buffer.from(B.nishi).toString("base64") }, { name: "2025.10/コピー/西日本 合志 10月5日.xlsx", base64: Buffer.from(B.nishi).toString("base64") }] };
  let j = await call("task=promo-vendor-files", { ...body, owner: mgr.id });
  ok(!j.ok && j.problems.some((x) => /登録できません/.test(x)), "owner は本部スタッフ・管理者");
  j = await call("task=promo-vendor-files", body);
  ok(j.ok && !j.applied && j.counts.duplicates === 1 && j.lines.length === 1 && j.lines[0].status === "areas", "確認だけ (同じ中身・同じ名前のファイルは 1 つ)");
  ok(!M.readVendors(db()).some((v) => v.name === "西日本新聞総合オリコミ"), "確認では書かない");
  j = await call("task=promo-vendor-files&apply=1", body);
  const df = M.readPlan(db(), 2025).lines[0];
  ok(j.ok && j.applied && df.areas.length === 3 && df.ordered && df.distributed && db().auditLogs.some((l) => l.entityId === "promo_vendor_files"), "apply=1 で書く (発注済み・配布済み・変更履歴)");
  j = await call("task=promo-vendor-files&apply=1", body);
  ok(j.ok && !j.applied && j.note, "同じ内容は書かない (何度実行しても同じ)");
  j = await call("task=promo-vendor-files", { owner: admin.id, files: [{ name: "x.csv", base64: "YQ==" }] });
  ok(!j.ok && j.problems.length, "Excel でないファイルは断る");

  // 分けて預ける (&stage=) → 預けたすべてのファイルで確認・書く (&run=1)
  await store.mutate((d) => {
    M.writeSetting(d, M.planId(2025), { budget: { totalCopies: 0, stores: {}, prices: {}, max: {} }, lines: [...M.readPlan(d, 2025).lines, { id: "df2", storeId: "koshi", date: "2025-11-02", medium: "posting", content: "通常", alloc: "shared", copies: 2000, areas: [] }] }, admin.id, new Date().toISOString());
  });
  j = await call("task=promo-vendor-files&stage=bad/../x", { files: body.files });
  ok(j.error, "預ける名前は英小文字・数字・- だけ");
  j = await call("task=promo-vendor-files&stage=t1", { files: body.files.slice(0, 1) });
  ok(j.ok && j.staged === 1 && j.total === 1, "1 回目に預ける");
  j = await call("task=promo-vendor-files&stage=t1", { files: [...body.files, { name: "2025.11/R7.11月2日ポス合志店2000枚.xlsx", base64: Buffer.from(B.hicom).toString("base64") }] });
  ok(j.ok && j.staged === 2 && j.already === 1 && j.total === 3, "2 回目 (同じファイルはもう一度預けない)");
  j = await call("task=promo-vendor-files&stage=t1&run=1", { owner: admin.id });
  ok(j.ok && !j.applied && j.counts.files === 2 && j.counts.duplicates === 1 && j.lines.some((l) => l.lineId === "df2" && l.status === "areas"), "預けたファイルで確認 (同じ中身・同じ名前は 1 つ)");
  j = await call("task=promo-vendor-files&stage=t1&run=1&apply=1", { owner: admin.id });
  ok(j.ok && j.applied && M.readPlan(db(), 2025).lines.find((l) => l.id === "df2").areas.length === 3, "預けたファイルで書く");
  j = await call("task=promo-vendor-files&stage=t1&run=1&apply=1", { owner: admin.id });
  ok(j.ok && !j.applied, "もう一度実行しても同じ");
  j = await call("task=promo-vendor-files&stage=empty&run=1", { owner: admin.id });
  ok(!j.ok && j.problems.some((x) => /預けたファイルがありません/.test(x)), "預けたファイルがなければ断る");
}

console.log(`\n${pass} 件 OK${fails.length ? ` / ${fails.length} 件 NG` : ""}`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  NG:", f);
  process.exit(1);
}
