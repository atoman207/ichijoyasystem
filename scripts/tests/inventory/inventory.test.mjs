/**
 * 棚卸 (/inventory) のテスト
 *   node scripts/tests/inventory/inventory.test.mjs   (npm run test:inventory)
 * 1. 以前の棚卸表の商品名: ふりがなの文字を外す・「〃」を上の行の商品名にする
 * 2. 以前の棚卸表の取込: 確認 (店舗の合計・表紙との違い・別表記・統一候補・案件ごとの行) → 取込 → 取り込み直しても同じ
 * 3. 棚卸を始める: 品目の一覧 + 前回数量・旧・新単価の行を分けて引き継ぐ・案件ごとの行は引き継がない
 * 4. 単価: 手で入れた単価 → 仕入請求書の明細 (棚卸日まで・税抜・仕入先) → 原価表 → 前回の棚卸、覚えた明細の名前
 * 5. 記入: ほかの人が先に直した行は上書きしない・記入を終えたあとは本部だけ
 * 6. 行の追加・確定 (未記入を 0・単価なしは断る・足した品目を品目の一覧へ)・確定の取消し
 * 7. 集計・Excel (読み直せる)・印刷のページ分け
 * 8. 撮影・スキャンの読み取りの確かめ (行番号・商品名・同じ行番号・表にない品目) と反映
 * 9. 権限
 * 10. 画面の操作 (Server Action・ファイルの受け取り・Excel の出力)
 * 11. 開発担当の手直し (data-fix の stocktake-import)
 * データはすべて架空 (一時フォルダーの JSON)。外部への送信と AI の設定は消す
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-inventory-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "inventory-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-inventory",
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
const throws = (fn, re, msg) => {
  try {
    fn();
    ok(false, `${msg} (断られなかった)`);
  } catch (e) {
    ok(re.test(String(e?.message)), re.test(String(e?.message)) ? msg : `${msg} (${e?.message})`);
  }
};
const section = (t) => console.log(`\n■ ${t}`);

const PH = await imp("lib/inventory/phonetic.ts");
const M = await imp("lib/inventory/model.ts");
const IM = await imp("lib/inventory/import.ts");
const OPS = await imp("lib/inventory/ops.ts");
const PR = await imp("lib/inventory/price.ts");
const RP = await imp("lib/inventory/report.ts");
const SC = await imp("lib/inventory/scan.ts");
const XW = await imp("lib/xlsx-write.ts");
const XR = await imp("lib/xlsx.ts");
const P = await imp("lib/auth/permissions.ts");

const at = "2031-01-10T01:00:00.000Z";
const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq" },
];
const mkDb = () => ({ settings: [], stores, purchases: [], suppliers: [{ id: "s1", name: "畳材料商店" }, { id: "s2", name: "別の商店" }], materials: [], materialCosts: [] });

/** 架空の以前の棚卸表 (スプレッドシートと同じシートと見出し) */
function workbook({ koshi = "合志", hq = "本部", coverFusuma = 1700 } = {}) {
  const head = ["棚卸日", "店舗", "分類", "商品名", "今回数量", "単価区分", "単価", "金額", "前回数量", "備考"];
  const R = (store, cat, name, qty, cls, price, prev = null, note = null) => [null, store, cat, name, qty, cls, price, qty * price, prev, note];
  const input = [
    head,
    [null, "店舗", null, "各店で入力", null, null, null, null, null, null],
    R(koshi, "畳小物", "草履ゾウリ", 10, "現行", 100, 8),
    R(koshi, "畳小物", "ゴム　ブラック　2.8（袋）", 4, "現行", 30),
    R(koshi, "畳小物", "〃　ブロンズ　2.8（袋）", 2, "現行", 50),
    R(koshi, "襖材料", "襖紙 A", 5, "旧", 200),
    R(koshi, "襖材料", "襖紙 A", 3, "現行", 250),
    R(koshi, "畳材料", "畳表 きずな", 2, "現行", 3000),
    R(koshi, "畳材料", "ワラ床", 4, "現行", 3000),
    R(koshi, "仕掛品", "三石様", 1, null, 50000),
    R(hq, "その他", "段ボール", 7, "現行", 10),
    R(hq, "その他", "ダンボール", 3, "現行", 10),
  ];
  const cover = [
    ["棚卸集計"],
    [],
    ["品目", koshi, hq, "品目合計"],
    ["畳小物", 1220, null, 1220],
    ["畳材料", 18000, null, 18000],
    ["襖材料", coverFusuma, null, 1750],
    ["仕掛品", 50000, null, 50000],
    ["その他", null, 100, 100],
    [],
    ["店舗"],
    [koshi, 70970],
    [hq, 100],
    [],
    ["総合計"],
    [71070],
  ];
  return XW.writeXlsx([
    { name: "表紙", rows: cover },
    { name: "棚卸入力", rows: input },
    { name: "設定", rows: [["棚卸日", 47664]] },
    { name: "商品名マスター", rows: [["統一商品名", "別表記"], ["畳床（ワラ）", "ワラ床、藁床"]] },
    { name: "統一候補", rows: [["グループ", "商品名", "統一名"], ["g1", "段ボール", "段ボール"], ["g1", "ダンボール", null]] },
  ]);
}

/** 架空の紙の棚卸表と同じ形 (表紙 + 店舗 × 分類のシート。見出しは項目品名・数量・単価・価格) */
function paperWorkbook() {
  const head = ["項目品名", "数量", "単価", "価格", "備考"];
  return XW.writeXlsx([
    { name: "日付設定", rows: [["令和8年6月30日"]] },
    { name: "表紙", rows: [
      ["棚卸表 【表紙】"],
      ["令和8年6月30日現在"],
      head,
      ["畳小物（本部）", null, null, 1200],
      ["襖材料（合志）", null, null, 1750],
      ["仕掛品 合志", null, null, 50000],
      ["小計", null, null, 52950],
    ] },
    { name: "畳小物1", rows: [
      ["棚卸表 【本部】"],
      ["令和8年6月30日現在", null, null, null, "畳小物"],
      head,
      ["座布団", 2, 600, 1200],
      ["小計", null, null, 1200],
    ] },
    { name: "合志1", rows: [
      ["棚卸表 【合志店】"],
      ["令和8年5月31日現在", null, null, null, "襖材料"],
      head,
      ["襖紙 A", 5, 200, 1000],
      ["〃 B", 3, 250, 750],
      ["小計", null, null, 1750],
    ] },
    { name: "仕掛品(合志）", rows: [
      ["棚卸表 【合志店】"],
      ["令和8年6月30日現在", null, null, null, "仕掛品"],
      head,
      ["三石様", null, null, 50000],
      ["小計", null, 0, 50000],
    ] },
    { name: "白紙", rows: [["空"]] },
  ]);
}

/* ================================================================== */
section("1. 商品名のふりがな・「〃」");
{
  eq(PH.stripReading("草履ゾウリ"), "草履", "漢字の後ろの読みのカタカナを外す");
  eq(PH.stripReading("ワラ六一　45ｍｍ61"), "ワラ六一　45ｍｍ", "漢数字の読みの数字を外す");
  eq(PH.stripReading("20　黒　クロ"), "20　黒", "空白のあとの読みも外す");
  eq(PH.stripReading("三徳7218"), "三徳7218", "品番の数字は残す");
  eq(PH.stripReading("丁番　51ミリ"), "丁番　51ミリ", "単位のカタカナは残す");
  eq(PH.stripReading("障子紙　ストライク"), "障子紙　ストライク", "商品名のカタカナは残す");
  eq(PH.stripReading("ネット ニッポン", PH.wordsFrom(["ニッポン 製品"])), "ネット ニッポン", "ほかの行で商品名に使うカタカナは残す");
  eq(PH.resolveDitto("玄関マット　40×70", "〃　50×80"), "玄関マット　50×80", "「〃」= 上の行の商品名の前の部分 + 書いた部分");
  eq(PH.resolveDitto(undefined, "〃 黒"), "黒", "上の行がなければ「〃」を外すだけ");
  ok(PH.isDitto("〃 ブロンズ") && !PH.isDitto("ブロンズ"), "「〃」で始まる行を見分ける");
}

/* ================================================================== */
section("2. 以前の棚卸表の取込");
const db = mkDb();
{
  const plan = IM.planStocktakeImport(db, workbook(), { fileName: "棚卸表.xlsx", userId: "u1", at });
  eq(plan.problems, [], "問題なし");
  eq(plan.date, "2030-06-30", "棚卸日は「設定」のシート (Excel の日付の値)");
  eq(plan.rows.length, 10, "説明の行を除いた 10 行");
  ok(plan.stripped.some((s) => s.from === "草履ゾウリ" && s.to === "草履"), "ふりがなを外した行の一覧");
  eq(plan.dittos.map((d) => d.to), ["ゴム　ブラック　2.8（袋）".replace("ブラック", "ブロンズ")], "「〃」を上の行の商品名にした");
  ok(plan.rows.find((r) => r.raw === "ワラ床")?.name === "畳床（ワラ）", "商品名マスターの別表記 → 統一商品名");
  ok(plan.rows.find((r) => r.name === "三石様")?.oneOff === true, "仕掛品・お客様ごとの行は品目の一覧に入れない");
  eq([plan.items.filter((x) => x.storeId === "koshi").length, plan.items.filter((x) => x.storeId === "hq").length, plan.newItems], [6, 1, 7], "品目: 店舗 × 分類 × 商品名 (統一候補は 1 品目)");
  const dan = plan.items.find((x) => x.storeId === "hq");
  ok(dan?.name === "段ボール" && dan.aliases.includes("ダンボール"), "統一候補のほかの名前は別表記に残す");
  ok(plan.items.find((x) => x.name === "畳床（ワラ）")?.aliases.includes("ワラ床"), "元の名前も別表記に残す");
  ok(plan.items.find((x) => x.name === "畳床（ワラ）")?.aliases.includes("藁床"), "商品名マスターのほかの別表記も品目に足す");
  eq(plan.stores.map((s) => [s.storeId, s.lines, s.amount]), [["koshi", 8, 70970], ["hq", 2, 100]], "店舗ごとの行と金額 (数量 × 単価)");
  eq(plan.total, 71070, "合計");
  const coverWarn = plan.warnings.filter((w) => /表紙/.test(w));
  ok(coverWarn.length === 1 && /襖材料 × 合志/.test(coverWarn[0]), "表紙の金額と行の合計の違いを知らせる (違うところだけ)");
  const st = plan.stocktakes.find((s) => s.storeId === "koshi");
  ok(st.status === "confirmed" && st.source === "import" && st.lines.every((l) => l.via === "import"), "確定した棚卸として取り込む");
  eq(st.lines.slice(0, 3).map((l) => l.code), ["合-001", "合-002", "合-003"], "行番号は分類の並び");
  ok(st.lines.every((l) => l.unitPrice === undefined || l.price?.source === "import"), "単価の出どころ = 以前の棚卸表");
  const r1 = IM.applyStocktakeImport(db, plan, "u1", at);
  eq([r1.newItems, r1.stocktakes, r1.unchanged], [7, 2, 0], "取り込む");
  ok(M.readStocktake(db, "2030-06-30", "koshi") && M.readStocktakeItems(db).length === 7, "設定の行に保存 (stocktake_items・stocktake:<日>:<店舗>)");
  const plan2 = IM.planStocktakeImport(db, workbook(), { fileName: "棚卸表.xlsx", userId: "u1", at });
  eq([plan2.newItems, plan2.updatedItems, plan2.stores.every((s) => s.unchanged)], [0, 0, true], "同じファイルをもう一度読むと変わらない");
  const r2 = IM.applyStocktakeImport(db, plan2, "u1", at);
  eq([r2.stocktakes, r2.unchanged], [0, 2], "取り込み直しても何も書かない");
  const bad = IM.planStocktakeImport(mkDb(), XW.writeXlsx([{ name: "棚卸入力", rows: [["店舗", "分類", "商品名", "今回数量", "単価"], ["どこか", "畳小物", "草履", "十", 100]] }]), { fileName: "x.xlsx", userId: "u1", at });
  ok(bad.problems.some((p) => /数として読めません/.test(p)) && bad.problems.some((p) => /店舗「どこか」/.test(p)) && bad.problems.some((p) => /棚卸日/.test(p)), "読めない数量・ない店舗・棚卸日なしは取り込まない");
}

section("2b. 紙の棚卸表と同じ形の Excel");
{
  const plan = IM.planStocktakeImport(mkDb(), paperWorkbook(), { fileName: "棚卸表.xlsx", userId: "u1", at });
  eq(plan.problems, [], "問題なし");
  eq(plan.date, "2026-06-30", "棚卸日は表紙の令和の日付 (シートの日付が違っても表紙)");
  eq(plan.rows.length, 4, "小計・白紙は読まない");
  eq(plan.dittos.map((d) => d.to), ["襖紙　B"], "「〃」を上の行の商品名にした");
  ok(plan.rows.find((r) => r.name === "三石様")?.oneOff === true, "仕掛品は品目の一覧に入れない");
  eq(plan.rows.find((r) => r.name === "三石様")?.amount, 50000, "数量・単価がなく金額だけの行は金額で取り込む");
  eq(plan.total, 52950, "合計");
  eq(plan.cover.filter((c) => Math.abs(c.sheet - c.computed) >= 0.5).map((c) => c.label), [], "表紙と一致");
  eq(plan.stores.map((s) => [s.storeId, s.lines, s.amount]), [["koshi", 3, 51750], ["hq", 1, 1200]], "店舗ごとの行と金額");
}

/* ================================================================== */
section("3. 棚卸を始める (前回数量・旧・新単価の行)");
let st;
{
  st = OPS.startStocktake(db, { date: "2030-12-31", storeId: "koshi", userId: "u1", at });
  ok(st.status === "counting" && st.source === "system", "記入中の棚卸ができる");
  const fusuma = st.lines.filter((l) => l.name === "襖紙 A");
  eq(fusuma.map((l) => [l.prevQty, l.lot?.prevPrice, l.lot?.last]), [[5, 200, false], [3, 250, true]], "前回に単価の違う行がある品目は単価ごとの行 (前回数量も分ける)");
  ok(!st.lines.some((l) => l.name === "三石様"), "案件ごとの行は引き継がない");
  eq(st.lines.find((l) => l.name === "草履")?.prevQty, 10, "前回数量 = 前回の確定した棚卸の数量");
  eq(new Set(st.lines.map((l) => l.code)).size, st.lines.length, "行番号は重ならない");
  throws(() => OPS.startStocktake(db, { date: "2030-12-31", storeId: "koshi", userId: "u1", at }), /もう始めています/, "同じ日・同じ店舗は 2 回始めない");
  throws(() => OPS.startStocktake(db, { date: "2030-03-31", storeId: "koshi", userId: "u1", at }), /それより前の日付/, "あとの棚卸がある店舗は前の日付で始めない");
  throws(() => OPS.startStocktake(db, { date: "2030-12-31", storeId: "chuo", userId: "u1", at }), /品目がありません/, "品目のない店舗は始めない");
  eq(M.defaultStocktakeDate("2026-12-11"), "2026-12-31", "棚卸日の初期値 = 近いほうの 6/30・12/31");
  eq(M.defaultStocktakeDate("2027-02-01"), "2026-12-31", "年が明けても近いほう");
}

/* ================================================================== */
section("4. 単価の決まり方");
{
  const lineOf = (name, last) => st.lines.find((l) => l.name === name && (last === undefined || l.lot?.last === last));
  const priced = () => {
    const v = RP.stocktakeView(db, st);
    return (name, last) => v.lines.find((l) => l.name === name && (last === undefined || l.lot?.last === last));
  };
  db.purchases.push(
    { id: "p1", number: "PI-1", supplierInvoiceNo: "A-100", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-11-01", amount: 11000, taxAmount: 1000, status: "approved", createdAt: at, items: [{ name: "畳表 きずな", qty: 1, unit: "枚", unitPrice: 3300 }] },
    { id: "p2", number: "PI-2", supplierId: "s1", storeId: "koshi", invoiceDate: "2031-01-05", amount: 5500, taxAmount: 500, status: "approved", createdAt: at, items: [{ name: "畳表 きずな", qty: 1, unitPrice: 5500 }] },
    { id: "p3", number: "PI-3", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-12-01", amount: 9900, taxAmount: 900, status: "rejected", createdAt: at, items: [{ name: "畳表 きずな", qty: 1, unitPrice: 9900 }] },
  );
  db.materials.push({ id: "m1", name: "草履", kind: "other", active: true });
  db.materialCosts.push({ id: "mc1", materialId: "m1", validFrom: "2030-01-01", unitCost: 120, kind: "actual", createdAt: at });
  let get = priced();
  eq([get("畳表 きずな").effPrice, get("畳表 きずな").effSource.source], [3000, "purchase"], "仕入請求書の明細 (棚卸日まで・一番新しい・差し戻しを除く) の税抜の単価");
  ok(/A-100/.test(get("畳表 きずな").effSource.label) && /税込/.test(get("畳表 きずな").effSource.label), "出どころの説明 (請求書番号・税込 → 税抜)");
  eq([get("草履").effPrice, get("草履").effSource.source], [120, "material"], "仕入がなければ原価表の単価");
  eq([get("ゴム　ブラック　2.8（袋）").effPrice, get("ゴム　ブラック　2.8（袋）").effSource.source], [30, "previous"], "どちらもなければ前回の棚卸の単価");
  eq([get("襖紙 A", false).effPrice, get("襖紙 A", true).effPrice], [200, 250], "旧・新単価の行は前回のそれぞれの単価");
  db.purchases.push({ id: "p4", number: "PI-4", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-10-01", amount: 1080, taxAmount: 80, status: "paid", createdAt: at, items: [{ name: "襖紙", spec: " A", qty: 1, unitPrice: 324 }] });
  get = priced();
  eq([get("襖紙 A", false).effPrice, get("襖紙 A", true).effPrice], [200, 300], "仕入の単価は新単価の行だけ (8% の請求書は 1.08 で割る・品名 + 規格でも照合)");
  const items = M.readStocktakeItems(db);
  const omote = items.find((x) => x.name === "畳表 きずな");
  omote.supplierId = "s2";
  M.writeStocktakeItems(db, items, "u1", at);
  get = priced();
  eq(get("畳表 きずな").effSource.source, "previous", "品目の仕入先が決まっていれば、その仕入先の請求書だけ");
  omote.supplierId = undefined;
  M.writeStocktakeItems(db, items, "u1", at);
  const l = lineOf("草履");
  OPS.setManualPrice(st, l.id, 999, "u1");
  get = priced();
  eq([get("草履").effPrice, get("草履").effSource.source], [999, "manual"], "手で入れた単価がいちばん先");
  OPS.setManualPrice(st, l.id, undefined, "u1");
  eq(priced()("草履").effSource.source, "material", "自動に戻せる");
  db.purchases.push({ id: "p5", number: "PI-5", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-12-20", amount: 2200, taxAmount: 200, status: "approved", createdAt: at, items: [{ name: "畳床 ワラ 特注品", qty: 1, unitPrice: 2200 }] });
  const waraLine = lineOf("畳床（ワラ）");
  eq(priced()("畳床（ワラ）").effSource.source, "previous", "名前の違う明細は自動では使わない");
  const cands = PR.priceCandidates(PR.buildPriceIndex(db, st.date), waraLine, M.readStocktakeItems(db).find((x) => x.id === waraLine.itemId));
  ok(cands.some((c) => c.purchaseId === "p5"), "似た名前の明細を候補に出す");
  OPS.rememberPriceKey(db, st, waraLine.id, "畳床 ワラ 特注品", "u1", at);
  eq([priced()("畳床（ワラ）").effPrice, priced()("畳床（ワラ）").effSource.source], [2000, "purchase"], "明細の名前を覚えると次から自動");
  OPS.forgetPriceKey(db, waraLine.itemId, "畳床 ワラ 特注品", "u1", at);
  eq(priced()("畳床（ワラ）").effSource.source, "previous", "覚えを外せる");
  eq(PR.invoiceTaxRate({ amount: 1000, taxAmount: 0 }), 0, "消費税 0 円の請求書は税込 = 税抜");

  // 明細の単価が税抜の請求書 (明細の合計 = 請求金額 − 消費税): 1.1 で割らない
  eq(PR.lineTaxBasis(11000, 1000, [{ qty: 10, unitPrice: 1000, amount: 10000 }]), { included: false, sure: true }, "明細の合計が税抜の合計に合えば税抜");
  eq(PR.lineTaxBasis(11000, 1000, [{ qty: 10, unitPrice: 1100 }]), { included: true, sure: true }, "明細の合計が請求金額に合えば税込");
  eq(PR.lineTaxBasis(11000, 1000, [{ qty: 1, unitPrice: 3300 }]), { included: true, sure: false }, "どちらにも合わなければ税込として計算し、確かめる印");
  eq(PR.lineTaxBasis(5000, 0, [{ qty: 1, unitPrice: 5000 }]), { included: false, sure: true }, "消費税のない請求書は割らない");
  db.purchases.push({ id: "px1", number: "PI-X1", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-12-10", amount: 13200, taxAmount: 1200, status: "approved", createdAt: at, items: [{ name: "草履", qty: 100, unit: "足", unitPrice: 110, amount: 11000 }, { name: "送料", qty: 1, unitPrice: 1000, amount: 1000 }] });
  get = priced();
  eq([get("草履").effPrice, get("草履").effSource.source], [110, "purchase"], "税抜の明細の請求書はそのままの単価");
  ok(/税抜/.test(get("草履").effSource.label) && !/税込/.test(get("草履").effSource.label), "出どころの説明は「税抜」");
  db.purchases.splice(db.purchases.findIndex((x) => x.id === "px1"), 1);

  // 受信箱で読み取ってまだ登録していない請求書の単価
  const inboxDoc = (id, date, price, extra = {}) => ({ id, kind: "supplier_invoice", status: "extracted", fileName: `${id}.pdf`, uploadedAt: at, uploadedBy: "u1", storeId: "koshi", extracted: { supplier: "畳材料商店", invoiceNumber: `B-${id}`, invoiceDate: date, amount: price * 11, taxAmount: price, items: [{ name: "草履", qty: 10, unit: "足", unitPrice: price, amount: price * 10 }], _inbox: { via: "upload", sourceKey: `up_${id}`, receivedAt: at, origName: `${id}.pdf`, origSha: id, part: 1, parts: 1, split: "single", supplierId: "s1" } }, ...extra });
  db.documents = [inboxDoc("d1", "2030-12-15", 150)];
  get = priced();
  eq([get("草履").effPrice, get("草履").effSource.source], [150, "inbox"], "読み取ってまだ登録していない請求書の単価 (税抜の明細)");
  ok(/B-d1/.test(get("草履").effSource.label) && /畳材料商店/.test(get("草履").effSource.label), "出どころは請求書番号と仕入先");
  db.documents.push(inboxDoc("d2", "2031-01-10", 170));
  eq(priced()("草履").effPrice, 150, "棚卸日より後の請求書は使わない");
  db.documents.push(inboxDoc("d3", "2030-12-20", 160, { status: "discarded" }));
  eq(priced()("草履").effPrice, 150, "破棄した書類は使わない");
  db.purchases.push({ id: "px2", number: "PI-X2", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-12-15", amount: 1430, taxAmount: 130, status: "approved", createdAt: at, documentId: "d1", items: [{ name: "草履", qty: 10, unitPrice: 130, amount: 1300 }] });
  eq([priced()("草履").effPrice, priced()("草履").effSource.source], [130, "purchase"], "同じ日なら登録した仕入請求書が先");
  db.documents[0].linkedType = "purchase";
  db.documents[0].linkedId = "px2";
  db.purchases.splice(db.purchases.findIndex((x) => x.id === "px2"), 1);
  eq(priced()("草履").effSource.source, "material", "仕入請求書に登録した書類は書類としては数えない (登録した請求書で数える)");
  const cands2 = PR.priceCandidates(PR.buildPriceIndex({ ...db, documents: [inboxDoc("d4", "2030-12-01", 140, { extracted: { ...inboxDoc("d4", "2030-12-01", 140).extracted, items: [{ name: "草履 (黒)", qty: 1, unitPrice: 140, amount: 140 }], amount: 154, taxAmount: 14 } })] }, st.date), lineOf("草履"));
  ok(cands2.some((c) => c.via === "inbox" && c.unitPrice === 140), "読み取った請求書の明細も候補に出す");
  delete db.documents;
}

/* ================================================================== */
section("5. 記入 (ほかの人が先に直した行)");
{
  const a = st.lines.find((l) => l.name === "草履");
  let r = OPS.saveCounts(st, [{ lineId: a.id, qty: 5, origQty: null, note: "棚の上" }], { userId: "u2", at, manage: false });
  eq([r.changed, a.qty, a.note, a.countedBy], [1, 5, "棚の上", "u2"], "数量・備考を保存");
  r = OPS.saveCounts(st, [{ lineId: a.id, qty: 6, origQty: null }], { userId: "u3", at, manage: false });
  eq([r.changed, r.conflicts.length, a.qty], [0, 1, 5], "開いたあとにほかの人が直した行は上書きしない");
  r = OPS.saveCounts(st, [{ lineId: a.id, qty: 5, origQty: null }], { userId: "u3", at, manage: false });
  eq([r.changed, r.conflicts.length], [0, 0], "同じ値なら何もしない");
  r = OPS.saveCounts(st, [{ lineId: a.id, qty: null, origQty: 5 }], { userId: "u2", at, manage: false });
  ok(r.changed === 1 && a.qty === undefined, "空欄に戻せる");
  OPS.saveCounts(st, [{ lineId: a.id, qty: 5 }], { userId: "u2", at, manage: false });
  eq([M.parseQty("1/2"), M.parseQty("１，２００"), M.parseQty("abc"), M.parseQty("-1")], [0.5, 1200, undefined, undefined], "数量の読み方 (分数・全角・桁区切り。負の数は不可)");
  eq(["1 1/2", "1と1/2", "½", "2½", "半分", "3半", "3本半", "2.5本", "１２枚", "10 m", "1/0", "3/4"].map(M.parseQty), [1.5, 1.5, 0.5, 2.5, 0.5, 3.5, 3.5, 2.5, 12, 10, undefined, 0.75], "残量の書き方 (帯分数・½・半分・3本半・単位)");
}

/* ================================================================== */
section("6. 行の追加・確定・確定の取消し");
{
  const nextCode = M.lineCode("合", Math.max(...st.lines.map((l) => M.codeNumber(l.code, "合"))) + 1);
  const added = OPS.addLine(db, st, { category: "その他", name: "新しい品", unit: "個", qty: 2 }, { userId: "u2", at, manage: false });
  ok(added.added && added.code === nextCode && !added.itemId, "表にない品目の行 (次の行番号)");
  const job = OPS.addLine(db, st, { category: "仕掛品", name: "山田様", qty: 1 }, { userId: "u2", at, manage: false });
  ok(job.oneOff, "仕掛品は今回だけの行");
  throws(() => OPS.addLine(db, st, { category: "その他", name: "新しい品" }, { userId: "u2", at, manage: false }), /もうあります/, "同じ品目の行は 2 つ作らない");
  throws(() => OPS.addLine(db, st, { category: "畳材料", name: "藁床", qty: 1 }, { userId: "u2", at, manage: true }), /もうあります/, "別表記で書いた品目も同じ品目の行と分かる");
  const known = OPS.addLine(db, st, { category: "畳材料", name: "藁床", qty: 1, allowSame: true }, { userId: "u2", at, manage: true });
  ok(known.name === "畳床（ワラ）" && known.itemId, "別表記で書いた品目は品目の一覧の名前にそろえる");
  OPS.removeLine(st, known.id, true);
  throws(() => OPS.removeLine(st, st.lines.find((l) => l.name === "草履").id, true), /外せません/, "品目の一覧の行は外さない");
  OPS.submitStocktake(st, "u2", at);
  throws(() => OPS.saveCounts(st, [{ lineId: added.id, qty: 3 }], { userId: "u2", at, manage: false }), /記入を終えた/, "記入を終えたあとは店舗では直せない");
  ok(OPS.saveCounts(st, [{ lineId: added.id, qty: 3 }], { userId: "hq1", at, manage: true }).changed === 1, "本部は確認中でも直せる");
  throws(() => OPS.confirmStocktake(db, st, { userId: "hq1", at, blankAsZero: false }), /数量の入っていない行/, "未記入の行があれば確定しない");
  throws(() => OPS.confirmStocktake(db, st, { userId: "hq1", at, blankAsZero: true }), /単価の決まらない行が 2 行/, "単価の決まらない行があれば確定しない");
  OPS.setManualPrice(st, added.id, 500, "hq1");
  OPS.setManualPrice(st, job.id, 30000, "hq1");
  const missingBefore = st.lines.filter((l) => l.qty === undefined).length;
  const r = OPS.confirmStocktake(db, st, { userId: "hq1", at, blankAsZero: true });
  eq([st.status, r.zeroed, r.added.map((x) => x.name)], ["confirmed", missingBefore, ["新しい品"]], "未記入を 0 にして確定・足した品目を品目の一覧へ (今回だけの行は入れない)");
  ok(st.lines.every((l) => l.unitPrice !== undefined && l.price?.source), "確定で単価と出どころを行に写す");
  eq(st.lines.find((l) => l.name === "畳表 きずな").unitPrice, 3000, "確定した単価");
  db.purchases.push({ id: "p6", number: "PI-6", supplierId: "s1", storeId: "koshi", invoiceDate: "2030-12-30", amount: 11000, taxAmount: 1000, status: "approved", createdAt: at, items: [{ name: "畳表 きずな", qty: 1, unitPrice: 4400 }] });
  M.writeStocktake(db, st, "hq1", at);
  eq(RP.stocktakeView(db, M.readStocktake(db, "2030-12-31", "koshi")).lines.find((l) => l.name === "畳表 きずな").effPrice, 3000, "確定のあとに請求書が増えても単価は変わらない");
  throws(() => OPS.saveCounts(st, [{ lineId: added.id, qty: 9 }], { userId: "hq1", at, manage: true }), /確定した棚卸/, "確定した棚卸は直せない");
  ok(M.readStocktakeItems(db).some((x) => x.name === "新しい品" && x.storeId === "koshi" && x.active), "次の棚卸表から印刷する品目");
  const imported = M.readStocktake(db, "2030-06-30", "koshi");
  throws(() => OPS.unconfirmStocktake(db, imported), /取り込んだ棚卸/, "取り込んだ棚卸の確定は取り消さない");
  OPS.unconfirmStocktake(db, st);
  ok(st.status === "reviewing" && st.lines.every((l) => l.unitPrice === undefined), "確定の取消し (単価は自動の計算に戻る)");
  eq(RP.stocktakeView(db, st).lines.find((l) => l.name === "畳表 きずな").effPrice, 4000, "取り消すと新しい請求書の単価");
  OPS.confirmStocktake(db, st, { userId: "hq1", at, blankAsZero: true });
  M.writeStocktake(db, st, "hq1", at);
  const next = OPS.startStocktake(db, { date: "2031-06-30", storeId: "koshi", userId: "u1", at });
  ok(next.lines.some((l) => l.name === "新しい品" && l.prevQty === 3), "足した品目は次の棚卸の行 (前回数量つき)");
  ok(next.lines.filter((l) => l.name === "襖紙 A").length === 1, "空欄のまま 0 にした品目は次の棚卸表に残す (旧・新単価は 1 行に戻る)");
  ok(!next.omitted, "空欄のまま 0 にした品目は「載せていない品目」にしない");
  throws(() => OPS.unconfirmStocktake(db, st), /棚卸があるため/, "次の棚卸があれば確定を取り消さない");
  const keys = OPS.deleteStocktake(db, next);
  ok(!M.readStocktake(db, "2031-06-30", "koshi") && Array.isArray(keys), "間違えて始めた棚卸を消せる");
}

/* ================================================================== */
section("7. 集計・Excel・印刷");
{
  const sum = RP.dateSummary(db, "2030-06-30");
  eq([sum.total, sum.stores.map((s) => s.amount)], [71070, [70970, 100]], "棚卸日ごとの集計 (店舗の並び)");
  const book = XW.writeXlsx(RP.stocktakeSheets(sum, "2031-01-10"));
  const back = XR.readXlsx(book);
  eq(back.map((s) => s.name), ["表紙", "棚卸入力"], "Excel = 表紙 + 棚卸入力");
  eq(back[1].rows.size, sum.views.reduce((n, v) => n + v.lines.length, 0) + 1, "明細は 1 行 1 品目");
  const re = IM.planStocktakeImport(mkDb(), book, { fileName: "出力.xlsx", userId: "u1", at });
  eq([re.problems, re.total, re.warnings.filter((w) => /表紙/.test(w))], [[], 71070, []], "出力した Excel は取り込み直せる (合計と表紙が一致)");
  const st12 = M.readStocktake(db, "2030-12-31", "koshi");
  const pages = RP.printPages(st12, 10);
  ok(pages.every((p) => p.length <= 10 && p[0].kind === "head"), "印刷: 1 ページ 10 行まで・各ページは分類の見出しから");
  ok(pages.flat().filter((r) => r.kind === "line").length === st12.lines.length, "すべての行を印刷する");
  ok(pages.flat().some((r) => r.kind === "head" && / \(続き\)$/.test(r.category)), "ページをまたぐ分類は「(続き)」");
  const last = pages[pages.length - 1];
  ok(last.some((r) => r.kind === "head" && r.category === RP.EXTRA_SECTION) && last.filter((r) => r.kind === "blank" && r.category === RP.EXTRA_SECTION).length === RP.EXTRA_BLANK_ROWS, "最後に「表にない品目」の空いた行");
}

/* ================================================================== */
section("8. 撮影・スキャンの読み取り");
{
  const s2 = OPS.startStocktake(db, { date: "2031-06-30", storeId: "koshi", userId: "u1", at });
  const [a, b] = s2.lines;
  const row = (x) => ({ code: null, name: null, qty: null, qtyText: null, note: null, category: null, unit: null, isNew: false, sure: true, issue: null, ...x });
  const rows = SC.normalizeScanRows(s2, "合", [
    row({ code: a.code, name: a.name, qty: 4 }),
    row({ code: b.code, name: "まったく別の品", qty: 2 }),
    row({ code: "合-999", qty: 1 }),
    row({ code: a.code.replace("合-", "合"), qtyText: "1/2" }),
    row({ isNew: true, name: "手書きの品", qty: 3, category: "その他" }),
    row({ isNew: true, name: "分類のない品", qty: 1 }),
  ]);
  eq(rows.map((r) => r.sure), [false, false, false, false, true, false], "要確認: 同じ行番号 2 回・商品名が違う・ない行番号・分類のない手書きの行");
  ok(rows[3].qty === 0.5 && rows[3].code === a.code, "「1/2」は 0.5・「合1」のような行番号も読む");
  ok(/2 回/.test(rows[0].issue) && /違います/.test(rows[1].issue) && /ありません/.test(rows[2].issue), "要確認の理由");
  // 書かれた文字の残量 (AI が「3と1/2」を 3 と答えたとき = 実際の AI の答え)
  const half = SC.normalizeScanRows(s2, "合", [row({ code: a.code, name: a.name, qty: 3, qtyText: "3と1/2" }), row({ code: b.code, name: b.name, qty: 4.5, qtyText: "4本半" }), row({ isNew: true, name: "手書きの品", qty: 2, qtyText: "2〜3", category: "その他" })]);
  eq(half.map((r) => [r.qty, r.sure]), [[3.5, false], [4.5, true], [2, false]], "書かれた文字 (帯分数・本半) を数にする。AI の数と違えば要確認・読めない書き方も要確認");
  ok(/3\.5/.test(half[0].issue) && /AI の読み取りは 3/.test(half[0].issue) && /確かめて/.test(half[2].issue), "要確認の理由 (書かれた数量)");
  s2.scans.push({ id: "sc000000000001", fileName: "1.jpg", ext: "jpg", sourceKey: "x", uploadedBy: "u2", uploadedAt: at, pages: [{ page: 1, status: "read", rows }] });
  const r = OPS.applyScanRows(db, s2, "sc000000000001", 1, ["r1", "r3", "r5"], new Map([["r3", { code: b.code }]]), { userId: "u2", at, manage: false });
  eq([r.applied.length, r.skipped.length], [3, 0], "選んだ行だけ反映 (確認の画面で直した行番号を使う)");
  eq([a.qty, b.qty, a.via], [4, 1, "scan"], "行番号の行に数量");
  ok(s2.lines.some((l) => l.name === "手書きの品" && l.added && l.qty === 3), "手書きの行は行を足す");
  eq(s2.scans[0].pages[0].applied, ["r1", "r3", "r5"], "反映した行の印");
  OPS.deleteStocktake(db, s2);
}

/* ================================================================== */
section("9. 権限");
{
  const u = (role, storeId, active = true) => ({ id: `u_${role}`, role, storeId, active, name: role });
  const staff = u("store_staff", "koshi");
  const mgr = u("store_manager", "koshi");
  const hq = u("hq_staff", "hq");
  const admin = u("admin", "hq");
  eq([P.canViewStocktake(staff, "koshi"), P.canViewStocktake(staff, "chuo"), P.canCountStocktake(staff, "koshi"), P.canCountStocktake(staff, "chuo")], [true, false, true, false], "店舗のスタッフは自店舗の棚卸を見て記入する");
  eq([P.canCountStocktake(mgr, "koshi"), P.canManageStocktake(mgr), P.canManageStocktake(staff)], [true, false, false], "店長も自店舗の記入まで (始める・単価・確定は本部)");
  eq([P.canViewStocktake(hq, "chuo"), P.canManageStocktake(hq), P.canManageStocktake(admin)], [true, true, true], "本部スタッフ・管理者は全店舗・始める・確定");
  eq([P.canViewStocktake(u("store_staff", "koshi", false), "koshi"), P.canManageStocktake(u("admin", "hq", false))], [false, false], "無効のアカウントは使えない");
  const table = fs.readFileSync(path.join(root, "src/lib/auth/permission-table.ts"), "utf8");
  ok((table.match(/r\("棚卸"/g) ?? []).length === 4, "設定画面の権限一覧に棚卸の 4 行");
  eq([P.canLookupPurchasePrice(staff), P.canLookupPurchasePrice(mgr), P.canLookupPurchasePrice(hq), P.canLookupPurchasePrice(admin)], [false, true, true, true], "仕入単価を調べるのは店長・本部・管理者");
}

/* ================================================================== */
section("10. 画面の操作 (Server Action・ファイル)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const sdb = () => store.getDb();
  const A = await imp("lib/actions/inventory.ts");
  const scansRoute = await imp("app/api/inventory/scans/route.ts");
  const xlsxRoute = await imp("app/api/inventory/xlsx/route.ts");
  const admin = sdb().users.find((u) => u.role === "admin" && u.active);
  const staff = sdb().users.find((u) => u.role === "store_staff" && u.active && sdb().stores.some((s) => s.id === u.storeId && s.kind !== "hq"));
  const home = sdb().stores.find((s) => s.id === staff.storeId);
  const other = sdb().stores.find((s) => s.kind !== "hq" && s.id !== home.id);
  const hqStore = sdb().stores.find((s) => s.kind === "hq");
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      const v = await fn();
      return { value: v, msg: null, err: null };
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { url: e.url, path: u.pathname, search: u.searchParams, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  }
  const form = (obj, multi = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, v instanceof Blob ? v : String(v));
    for (const [k, list] of Object.entries(multi)) for (const v of list) fd.append(k, String(v));
    return fd;
  };
  const xlsxFile = new File([workbook({ koshi: home.shortName, hq: hqStore.shortName, coverFusuma: 1750 })], "棚卸　試作版.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });

  let r = await act(staff, () => A.uploadStocktakeImport(form({ file: xlsxFile })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "以前の棚卸表の取込は本部・管理者だけ");
  r = await act(admin, () => A.uploadStocktakeImport(form({ file: xlsxFile })));
  const key = r.search?.get("file");
  ok(r.path === "/inventory" && /^st[0-9a-f]{16}$/.test(key ?? ""), "ファイルを預けて確認の画面へ");
  r = await act(admin, () => A.applyStocktakeImportAction(form({ file: key })));
  ok(r.msg && /取り込みました/.test(r.msg) && M.readStocktake(sdb(), "2030-06-30", home.id)?.status === "confirmed", "取り込む");
  ok(sdb().auditLogs.some((l) => l.entity === "stocktake" && l.action === "import" && l.changes?.length), "取込の変更履歴");

  r = await act(staff, () => A.startStocktakeAction(form({ date: "2030-12-31" }, { store: [home.id] })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店舗のスタッフは棚卸を始められない");
  r = await act(admin, () => A.startStocktakeAction(form({ date: "2030-12-31" }, { store: [home.id, hqStore.id] })));
  ok(r.msg && M.readStocktake(sdb(), "2030-12-31", home.id) && M.readStocktake(sdb(), "2030-12-31", hqStore.id), "本部が店舗を選んで始める");
  const st0 = M.readStocktake(sdb(), "2030-12-31", home.id);
  const [l1, l2] = st0.lines;
  const base = { date: "2030-12-31", store: home.id };
  r = await act(staff, () => A.saveStocktakeCounts(form({ ...base, [`q:${l1.id}`]: "12", [`oq:${l1.id}`]: "", [`n:${l1.id}`]: "倉庫", [`on:${l1.id}`]: "", [`q:${l2.id}`]: "", [`oq:${l2.id}`]: "" }, { line: [l1.id, l2.id] })));
  const after = M.readStocktake(sdb(), "2030-12-31", home.id);
  ok(r.msg && /1 行を保存/.test(r.msg) && after.lines.find((l) => l.id === l1.id).qty === 12, "店舗のスタッフが数量を保存");
  ok(sdb().auditLogs.some((l) => l.entity === "stocktake" && l.action === "update" && l.changes?.some((c) => c.after?.qty === 12)), "記入の変更履歴 (変更前・変更後)");
  r = await act(staff, () => A.saveStocktakeCounts(form({ ...base, [`q:${l2.id}`]: "たくさん", [`c:${l2.id}`]: l2.code }, { line: [l2.id] })));
  ok(r.err && r.err.includes(l2.code), "数でない数量は断る (行番号を知らせる)");
  r = await act(staff, () => A.saveStocktakeCounts(form({ date: "2030-12-31", store: hqStore.id, [`q:${l1.id}`]: "1" }, { line: [l1.id] })));
  ok(r.err && /権限/.test(r.err), "ほかの店舗の棚卸は記入できない");
  r = await act(staff, () => A.addStocktakeLine(form({ ...base, category: "その他", name: "手書きで足した品", qty: "2" })));
  ok(r.msg && M.readStocktake(sdb(), "2030-12-31", home.id).lines.some((l) => l.name === "手書きで足した品" && l.added), "表にない品目を足す");

  // 撮影・スキャン (ファイルの受け取り → 読み取り → 反映)
  const png = new File([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")], "IMG_0001.png", { type: "image/png" });
  globalThis.__testUser = staff;
  const res = await scansRoute.POST(new Request("http://test.local/api/inventory/scans", { method: "POST", body: form({ ...base, file: png }) }));
  globalThis.__testUser = undefined;
  const up = await res.json();
  ok(res.status === 200 && up.ok && /^sc[0-9a-f]{12}$/.test(up.scanId) && up.pages === 1, "写真を受け取る (1 枚 = 1 ページ)");
  globalThis.__testUser = staff;
  const noai = await A.readStocktakeScanPage("2030-12-31", home.id, up.scanId, 1);
  globalThis.__testUser = undefined;
  ok(noai.ok && /設定されていない/.test(noai.message) && M.readStocktake(sdb(), "2030-12-31", home.id).scans[0].pages[0].status === "noai", "AI がなければ値を作らず「読み取っていません」");
  SC.scanReaderHooks.reader = async ({ codes }) => {
    ok(codes.length >= 2 && codes[0].code === l1.code, "AI には行番号と商品名を渡す");
    return { header: { store: home.shortName, date: "2030/12/31", page: "1" }, provider: "test", rows: [{ code: l2.code, name: l2.name, qty: 7, qtyText: "7", note: null, category: null, unit: null, isNew: false, sure: true, issue: null }, { code: null, name: "ノリ 大", qty: 1, qtyText: "1", note: null, category: "その他", unit: "缶", isNew: true, sure: false, issue: "読みにくい" }] };
  };
  globalThis.__testUser = staff;
  const read = await A.readStocktakeScanPage("2030-12-31", home.id, up.scanId, 1);
  globalThis.__testUser = undefined;
  SC.scanReaderHooks.reader = undefined;
  ok(read.ok && read.rows === 2 && read.applied === 1 && /1 行/.test(read.message), `読み取り (そのまま入れた行・確かめる行の件数) ${read.message}`);
  const pg = M.readStocktake(sdb(), "2030-12-31", home.id).scans[0].pages[0];
  ok(pg.status === "read" && pg.rows.length === 2 && pg.header.page === "1", "読み取った行を保存");
  const auto1 = M.readStocktake(sdb(), "2030-12-31", home.id);
  eq([auto1.lines.find((l) => l.id === l2.id).qty, auto1.lines.some((l) => l.name === "ノリ 大"), pg.auto], [7, false, ["r1"]], "はっきり読めた印刷の行は数量が入り、手書きで足した品は確かめてから");
  ok(sdb().auditLogs.some((l) => l.entity === "stocktake" && l.changes?.some((c) => c.after?.qty === 7)), "自動で入れた数量も変更履歴に残す");
  r = await act(staff, () => A.applyStocktakeScan(form({ ...base, scan: up.scanId, page: "1", "q:r1": "8", "name:r2": "ノリ 大缶", "cat:r2": "その他" }, { pick: ["r1", "r2"] })));
  const st1 = M.readStocktake(sdb(), "2030-12-31", home.id);
  ok(r.msg && st1.lines.find((l) => l.id === l2.id).qty === 8 && st1.lines.some((l) => l.name === "ノリ 大缶"), "確かめて直した値で反映");
  globalThis.__testUser = staff;
  const img = await scansRoute.GET(new Request(`http://test.local/api/inventory/scans?date=2030-12-31&store=${home.id}&scan=${up.scanId}&page=1`));
  globalThis.__testUser = undefined;
  ok(img.status === 200 && /image\/png/.test(img.headers.get("content-type") ?? ""), "読み取った画像を見られる");

  r = await act(staff, () => A.submitStocktakeAction(form(base)));
  ok(r.msg && M.readStocktake(sdb(), "2030-12-31", home.id).status === "reviewing", "記入を終える");
  r = await act(staff, () => A.saveStocktakeCounts(form({ ...base, [`q:${l1.id}`]: "13" }, { line: [l1.id] })));
  ok(r.err && /記入を終えた/.test(r.err), "記入を終えたあとは店舗では直せない");
  r = await act(staff, () => A.confirmStocktakeAction(form({ ...base, blankAsZero: "1" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店舗のスタッフは確定できない");
  r = await act(admin, () => A.confirmStocktakeAction(form({ ...base, blankAsZero: "1" })));
  ok(r.err && /単価の決まらない行/.test(r.err), "単価のない行があれば確定しない");
  const unpriced = RP.stocktakeView(sdb(), M.readStocktake(sdb(), "2030-12-31", home.id)).lines.filter((l) => (l.qty ?? 0) > 0 && l.effPrice === undefined);
  for (const l of unpriced) {
    r = await act(admin, () => A.setStocktakePrice(form({ ...base, lineId: l.id, price: "1,200" })));
    ok(r.msg && /1,200 円/.test(r.msg), `単価を手で入れる (${l.name})`);
  }
  r = await act(staff, () => A.setStocktakePrice(form({ ...base, lineId: l1.id, price: "1" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店舗のスタッフは単価を直せない");
  r = await act(admin, () => A.confirmStocktakeAction(form({ ...base, blankAsZero: "1" })));
  const done = M.readStocktake(sdb(), "2030-12-31", home.id);
  ok(r.msg && done.status === "confirmed" && /2 件を品目マスター/.test(r.msg), "確定 (足した品目を品目の一覧へ)");
  ok(sdb().auditLogs.some((l) => l.entity === "stocktake_item" && l.action === "create"), "足した品目の変更履歴");
  r = await act(admin, () => A.unconfirmStocktakeAction(form({ ...base, reason: "" })));
  ok(r.err && /理由/.test(r.err), "確定の取消しは理由が必要");

  globalThis.__testUser = staff;
  const xOwn = await xlsxRoute.GET(new Request(`http://test.local/api/inventory/xlsx?date=2030-12-31&store=${home.id}`));
  const xAll = await xlsxRoute.GET(new Request("http://test.local/api/inventory/xlsx?date=2030-12-31"));
  const xOther = await xlsxRoute.GET(new Request(`http://test.local/api/inventory/xlsx?date=2030-12-31&store=${other.id}`));
  globalThis.__testUser = undefined;
  ok(xOwn.status === 200 && /spreadsheetml/.test(xOwn.headers.get("content-type") ?? ""), "店舗の社員は自店舗の Excel を出せる");
  eq([xAll.status, xOther.status], [403, 403], "全店舗・ほかの店舗の Excel は本部・管理者だけ");
  const sheets = XR.readXlsx(Buffer.from(await xOwn.arrayBuffer()));
  ok(sheets[1].rows.size === done.lines.filter((l) => l.qty > 0).length + 1, "Excel の明細は確定した行 (在庫なしの行は載せない)");
}

/* ================================================================== */
section("11. 開発担当の手直し (data-fix の stocktake-import)");
{
  const store = await imp("lib/db/store.ts");
  const sdb = () => store.getDb();
  const DF = await imp("lib/data-fix/stocktake.ts");
  const hqStore = sdb().stores.find((s) => s.kind === "hq");
  const chuo = sdb().stores.find((s) => s.kind !== "hq" && !M.readStocktake(sdb(), "2030-06-30", s.id));
  const call = async (q, body) => {
    const res = await DF.stocktakeImportFix(new URL(`http://test.local/api/cron/data-fix?${q}`), new Request("http://test.local/api/cron/data-fix", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    return res.json();
  };
  const file = workbook({ koshi: chuo.shortName, hq: hqStore.shortName, coverFusuma: 1750 }).toString("base64");
  let j = await call("task=stocktake-import", { file, fileName: "棚卸表.xlsx", date: "2029-12-31" });
  ok(j.ok && !j.applied && j.changes && j.summary.date === "2029-12-31" && j.summary.total === 71070, "確認だけ (棚卸日の指定・合計)");
  ok(!M.readStocktake(sdb(), "2029-12-31", chuo.id), "確認では書かない");
  j = await call("task=stocktake-import&apply=1", { file, fileName: "棚卸表.xlsx", date: "2029-12-31" });
  ok(j.ok && j.applied && M.readStocktake(sdb(), "2029-12-31", chuo.id)?.status === "confirmed", "apply=1 で書く");
  ok(sdb().auditLogs.some((l) => l.entity === "stocktake" && l.action === "import" && l.entityId === "stocktake:2029-12-31"), "変更履歴");
  j = await call("task=stocktake-import&apply=1", { file, fileName: "棚卸表.xlsx", date: "2029-12-31" });
  ok(j.ok && !j.applied && !j.changes, "同じファイルは書かない (何度実行しても同じ)");
  j = await call("task=stocktake-import", { file: "" });
  ok(j.error, "ファイルがなければ断る");
  j = await call("task=stocktake-import", { file, date: "2029/12/31" });
  ok(j.error && /YYYY-MM-DD/.test(j.error), "棚卸日の形を確かめる");
  const route = fs.readFileSync(path.join(root, "src/app/api/cron/data-fix/route.ts"), "utf8");
  ok(/task === "stocktake-import"\) return stocktakeImportFix\(url, req\)/.test(route), "data-fix の task に登録");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
fs.rmSync(work, { recursive: true, force: true });
