/**
 * 棚卸: お客様からお預かりした以前の棚卸表 (2026-06-30) の取込のテスト
 *   node scripts/tests/inventory/workbook.test.mjs   (npm run test:inventory)
 * 表はリポジトリに入れていない (source/ はコミットしない) ため、ない環境では何もしない。
 * 場所は STOCKTAKE_WORKBOOK か source/13_店舗・設備・車両/畳の製造・材料/ の「棚卸 試作版.xlsx」(このリポジトリか、作業用のフォルダーなら元のリポジトリ)
 * 1. 取込の確認: 行・品目・店舗ごとの合計 (表紙の店舗の合計・総合計と一致)・表紙の違い・案件ごとの行
 * 2. 取り込み直しても同じ
 * 3. 12 月の棚卸を始める: 全店舗・旧・新単価の行・前回数量の合計
 * 金額・件数だけを確かめる (品目名・お客様の名前はテストに書かない)
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const DIR = path.join("source", "13_店舗・設備・車両", "畳の製造・材料");
function findWorkbook() {
  if (process.env.STOCKTAKE_WORKBOOK) return process.env.STOCKTAKE_WORKBOOK;
  const bases = [root];
  const wt = root.split(`${path.sep}.claude${path.sep}worktrees${path.sep}`)[0];
  if (wt !== root) bases.push(wt);
  for (const b of bases) {
    const dir = path.join(b, DIR);
    if (!fs.existsSync(dir)) continue;
    const f = fs.readdirSync(dir).find((n) => /^棚卸[\s　]*試作版\.xlsx$/.test(n));
    if (f) return path.join(dir, f);
  }
  return undefined;
}
const file = findWorkbook();
if (!file) {
  console.log("以前の棚卸表がこの環境にないため、取込の確認は行いません (STOCKTAKE_WORKBOOK で指定できます)。");
  process.exit(0);
}

const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, moduleCache: true });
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

const MASTER = await imp("lib/db/master.ts");
const IM = await imp("lib/inventory/import.ts");
const OPS = await imp("lib/inventory/ops.ts");
const RP = await imp("lib/inventory/report.ts");
const M = await imp("lib/inventory/model.ts");
const at = "2026-12-11T00:00:00.000Z";
const db = { settings: [], stores: MASTER.STORES, purchases: [], suppliers: [], materials: [], materialCosts: [] };
const buf = fs.readFileSync(file);

section("1. 以前の棚卸表の確認");
const plan = IM.planStocktakeImport(db, buf, { fileName: path.basename(file), userId: "u1", at });
{
  eq(plan.problems, [], "問題なし");
  eq(plan.date, "2026-06-30", "棚卸日");
  eq(plan.rows.length, 857, "行");
  eq(plan.items.length, 760, "品目 (店舗 × 分類 × 商品名・統一候補は 1 品目)");
  eq(Math.round(plan.total * 10) / 10, 19431557.3, "総合計");
  const byStore = Object.fromEntries(plan.stores.map((s) => [s.storeId, Math.round(s.amount * 10) / 10]));
  eq(byStore, { koshi: 2430652.7, chuo: 2399399, nishi: 1774131.6, tamana: 2270423, hq: 10556951 }, "店舗ごとの合計 (店舗の並び)");
  const storeCover = plan.cover.filter((c) => /の合計$/.test(c.label) && !plan.totals.some((t) => c.label.startsWith(`${t.category} `)));
  ok(storeCover.length >= 5 && storeCover.every((c) => Math.abs(c.sheet - c.computed) < 0.5), "表紙の店舗の合計と一致");
  ok(plan.cover.some((c) => c.label === "総合計" && Math.abs(c.sheet - c.computed) < 0.5), "表紙の総合計と一致");
  const diff = plan.cover.filter((c) => Math.abs(c.sheet - c.computed) >= 0.5).map((c) => c.label).sort();
  eq(diff, ["襖材料 × 中央", "襖材料 の合計"], "表紙の分類の表で違うのは 襖材料 × 中央 だけ (表紙の表の誤り)");
  eq(plan.rows.filter((r) => r.oneOff).length, 10, "案件ごとの行 (品目の一覧に入れない)");
  ok(plan.stripped.length > 0 && plan.dittos.length > 0, "ふりがな・「〃」を直した行を一覧に出す");
}

section("2. 取込・取り込み直し");
{
  const r = IM.applyStocktakeImport(db, plan, "u1", at);
  eq([r.newItems, r.stocktakes], [760, 5], "取り込む (5 店舗)");
  const plan2 = IM.planStocktakeImport(db, buf, { fileName: path.basename(file), userId: "u1", at: "2026-12-12T00:00:00.000Z" });
  eq([plan2.newItems, plan2.updatedItems, plan2.stores.every((s) => s.unchanged)], [0, 0, true], "もう一度読むと変わらない");
  ok(JSON.stringify(db.settings).length < 900_000, "設定の行の大きさ (1 MB 未満)");
}

section("3. 12 月の棚卸を始める");
{
  let lots = 0;
  for (const s of plan.stores) {
    const st = OPS.startStocktake(db, { date: "2026-12-31", storeId: s.storeId, userId: "u1", at });
    const prevImport = M.readStocktake(db, "2026-06-30", s.storeId);
    const prevQty = (lines) => Math.round(lines.reduce((n, l) => n + (l.prevQty ?? 0), 0) * 100) / 100;
    const carried = prevQty(st.lines);
    const before = Math.round(prevImport.lines.filter((l) => !l.oneOff).reduce((n, l) => n + (l.qty ?? 0), 0) * 100) / 100;
    ok(Math.abs(carried - before) < 0.01, `${s.label}: 前回数量の合計 = 以前の棚卸表の数量の合計 (案件ごとの行を除く)`);
    lots += st.lines.filter((l) => l.lot).length;
    const view = RP.stocktakeView(db, st);
    ok(view.missing === st.lines.length && view.lines.every((l) => l.qty === undefined), `${s.label}: 今回数量は空`);
  }
  ok(lots > 80, `旧・新単価の行を単価ごとに分けて引き継ぐ (${lots} 行)`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
