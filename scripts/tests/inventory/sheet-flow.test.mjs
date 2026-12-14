/**
 * 棚卸表を 印刷 → 手書き → 撮影 → 新しい棚卸表 (お客様のご要望 2026-12-14「■2〜■5」) のテスト
 *   node scripts/tests/inventory/sheet-flow.test.mjs   (npm run test:inventory)
 * 1. 二重線・「0」の品目は新しい棚卸表から外れ、次の棚卸表にも載らない (仕入れがあれば載る・書き足せば戻る・空欄は残す)
 * 2. 読み取り: 二重線・単価・仕入先・ほかの店舗や棚卸日の用紙・桁の違う数量・自動で入れてよい行
 * 3. 手書きで足した品: 農家の名前・仕入先・単価の違う行・同じ商品の行
 * 4. 単価: 書かれた単価・税抜の請求書 (繰越つき)・箱や反の単価・ほかの店舗・覚え (仕入先・いくつ分)
 * 5. 候補と検索 (請求書の明細・これまでの棚卸)
 * 6. Excel・集計 (在庫なしの行は載せない)
 * データはすべて架空
 */
import path from "node:path";
import { createJiti } from "jiti";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/ops-reports/stubs/empty.cjs") } });
const imp = (p) => jiti.import(path.join(root, "src", p));
let pass = 0;
const fails = [];
const ok = (cond, msg) => {
  if (cond) pass++;
  else fails.push(msg);
  console.log(cond ? "  ✓" : "  ✗", msg);
};
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
const section = (t) => console.log(`\n■ ${t}`);

const M = await imp("lib/inventory/model.ts");
const OPS = await imp("lib/inventory/ops.ts");
const PR = await imp("lib/inventory/price.ts");
const RP = await imp("lib/inventory/report.ts");
const SC = await imp("lib/inventory/scan.ts");

const at = "2031-01-10T01:00:00.000Z";
const who = { userId: "u1", at, manage: true };
const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store" },
];
const mkDb = () => ({ settings: [], stores, purchases: [], suppliers: [{ id: "s1", name: "株式会社 青空商店" }, { id: "s2", name: "みどり畳材" }], materials: [], materialCosts: [] });
let n = 0;
const bill = (supplierId, invoiceDate, items, extra = {}) => {
  const net = items.reduce((s, x) => s + (x.amount ?? x.qty * x.unitPrice), 0);
  const tax = Math.round(net * 0.1);
  return { id: `p${++n}`, number: `PI-${n}`, supplierInvoiceNo: `INV-${n}`, supplierId, storeId: "koshi", invoiceDate, amount: net + tax, taxAmount: tax, status: "approved", createdAt: at, items, ...extra };
};
/** 確定した前回の棚卸 */
function prevOf(db, storeId, date, rows) {
  const items = M.readStocktakeItems(db);
  const prefix = M.codePrefix(storeId, stores);
  const lines = rows.map(([category, name, unit, qty, unitPrice, extra = {}], i) => {
    let it = items.find((x) => x.storeId === storeId && x.category === category && x.name === name);
    if (!it) items.push((it = { id: `${storeId}_${i}_${date}`, storeId, category, name, aliases: [], unit, priceKeys: [], order: (i + 1) * 10, active: true, createdAt: at, createdBy: "u1" }));
    return { id: `l_${storeId}_${date}_${i}`, code: M.lineCode(prefix, i + 1), itemId: it.id, category, name, unit, qty, unitPrice, price: { source: "manual" }, ...extra };
  });
  M.writeStocktakeItems(db, items, "u1", at);
  const st = { date, storeId, status: "confirmed", lines, scans: [], seq: lines.length + 1, source: "system", createdAt: at, createdBy: "u1", confirmedAt: at, confirmedBy: "u1" };
  M.writeStocktake(db, st, "u1", at);
  return st;
}
const names = (st) => st.lines.map((l) => l.name);
const start = (db, date, storeId = "koshi") => OPS.startStocktake(db, { date, storeId, userId: "u1", at });
const price = (db, st, name) => RP.stocktakeView(db, st).lines.find((l) => l.name === name);
const raw = (x) => ({ code: null, name: null, qty: null, qtyText: null, priceText: null, supplier: null, struck: false, note: null, category: null, unit: null, isNew: false, sure: true, issue: null, ...x });
const pageOf = (st, rows) => {
  const id = `sc${String(st.scans.length + 1).padStart(12, "0")}`;
  st.scans.push({ id, fileName: "1.jpg", ext: "jpg", sourceKey: "x", uploadedBy: "u1", uploadedAt: at, pages: [{ page: 1, status: "read", rows: SC.normalizeScanRows(st, "合", rows) }] });
  return { id, pg: st.scans.at(-1).pages[0] };
};

section("1. 二重線・「0」の品目は次の棚卸表に載せない");
{
  const db = mkDb();
  prevOf(db, "koshi", "2030-06-30", [
    ["襖材料", "襖紙 A", "枚", 5, 200],
    ["襖材料", "襖紙 B", "枚", 0, 300],
    ["襖材料", "襖紙 C", "枚", 0, 400],
    ["襖材料", "襖紙 D", "枚", 0, 100, { blankZero: true }],
    ["襖材料", "襖紙 E", "枚", 0, 100],
    ["襖材料", "襖紙 E", "枚", 4, 150],
  ]);
  db.purchases.push(bill("s1", "2030-05-01", [{ name: "襖紙 B", qty: 1, unitPrice: 300 }]), bill("s1", "2030-11-01", [{ name: "襖紙 C", qty: 2, unitPrice: 420 }]));
  const st = start(db, "2030-12-31");
  eq(names(st), ["襖紙 A", "襖紙 C", "襖紙 D", "襖紙 E"], "前回 0 の品目は外れる (前回のあとに仕入れた品目と、空欄のまま 0 にした品目は載せる)");
  eq(st.omitted.map((o) => o.name), ["襖紙 B"], "外した品目は「載せていない品目」に出す");
  eq(st.lines.find((l) => l.name === "襖紙 E").prevQty, 4, "旧単価の行だけ 0 なら、その行だけ外れる");
  const back = OPS.addLine(db, st, { category: "襖材料", name: "襖紙 B", unit: "枚", qty: 3 }, who);
  ok(back.itemId && st.omitted.length === 0, "書き足せば元の品目の行に戻る (一覧からも消える)");
  OPS.removeLine(st, back.id, true);
  // 二重線を引いて確定 → 次の棚卸表から外れる
  const { id, pg } = pageOf(st, [raw({ code: st.lines[0].code, name: "襖紙 A", struck: true }), raw({ code: st.lines[1].code, name: "襖紙 C", qty: 0, qtyText: "0" }), raw({ code: st.lines[2].code, name: "襖紙 D", qty: 6, qtyText: "6" })]);
  OPS.applyScanRows(db, st, id, 1, OPS.autoScanRows(st, pg, "合"), new Map(), { ...who, auto: true });
  eq(st.lines.map((l) => [l.name, l.qty, Boolean(l.struck)]), [["襖紙 A", 0, true], ["襖紙 C", 0, false], ["襖紙 D", 6, false], ["襖紙 E", undefined, false]], "二重線 = 0・「0」= 0 と読む");
  const r = OPS.confirmStocktake(db, st, { userId: "u1", at, blankAsZero: true });
  eq([r.zeroed, st.lines.at(-1).blankZero], [1, true], "空欄のまま 0 にした行の印");
  M.writeStocktake(db, st, "u1", at);
  const sum = RP.dateSummary(db, "2030-12-31");
  const rows = RP.stocktakeSheets(sum, "2031-01-10")[1].rows.flat().map((c) => String(c && typeof c === "object" ? c.v : c).replace(/ \(枚\)$/, ""));
  ok(!rows.includes("襖紙 A") && !rows.includes("襖紙 C") && rows.includes("襖紙 D"), "新しい棚卸表 (Excel) に在庫なしの行は載らない");
  const all = RP.stocktakeSheets(sum, "2031-01-10", { zero: true })[1].rows.length;
  ok(all > RP.stocktakeSheets(sum, "2031-01-10")[1].rows.length, "「在庫なしの行も」で全部の行を出せる");
  eq(RP.goneCount(sum.views), 3, "在庫なしの行の数");
  const next = start(db, "2031-06-30");
  eq(names(next), ["襖紙 D", "襖紙 E"], "次の棚卸表には二重線・0 の品目がない (空欄のまま 0 にした品目は残る)");
  eq(next.omitted.map((o) => o.name).sort(), ["襖紙 A", "襖紙 B", "襖紙 C"].sort(), "前々回から外している品目も外れたまま (一覧に残る)");
  OPS.deleteStocktake(db, next);
  OPS.unconfirmStocktake(db, st);
  ok(st.lines.at(-1).qty === undefined && st.lines[0].qty === 0, "確定を取り消すと、空欄だった行は空欄に戻る (二重線はそのまま)");
}

section("2. 手書きの用紙の読み取り");
{
  const db = mkDb();
  prevOf(db, "koshi", "2030-06-30", [["畳材料", "やすらぎ　山内", "枚", 30, 5000], ["襖材料", "引手 K-7", "個", 120, 195], ["襖材料", "襖紙 A", "枚", 5, 200]]);
  const st = start(db, "2030-12-31");
  const [a, b, c] = st.lines;
  const R = (rows, issue) => SC.normalizeScanRows(st, "合", rows, issue);
  let r = R([raw({ code: a.code, name: a.name, qty: 28, qtyText: "28", priceText: "@5,200" })])[0];
  eq([r.sure, r.qty, r.price], [true, 28, 5200], "数量と単価 (「@5,200」) を読む");
  r = R([raw({ code: a.code, name: a.name, struck: true, qty: 5, qtyText: "5" })])[0];
  ok(!r.sure && /二重線/.test(r.issue), "二重線と数量の両方が書かれていれば確かめる");
  r = R([raw({ code: b.code, name: b.name, qty: 12, qtyText: "12" })])[0];
  ok(!r.sure && /前回の数量 120/.test(r.issue), "前回と桁の違う数量は確かめる");
  ok(R([raw({ code: c.code, name: c.name, qty: 1, qtyText: "1" })])[0].sure, "少ない在庫の増減は確かめない");
  r = R([raw({ code: a.code, name: a.name, qty: 1, qtyText: "1", priceText: "時価" })])[0];
  ok(!r.sure && /単価「時価」/.test(r.issue), "読めない単価は確かめる");
  const H = (store, date) => SC.headerProblem({ store, date }, { store: "合志店", date: "2030-12-31", otherStores: ["中央店"] });
  eq([H("合志店", "2030/12/31"), H(null, null)], [undefined, undefined], "同じ店舗・棚卸日の用紙は問題なし");
  ok(/棚卸日 2030\/06\/30/.test(H("合志店", "2030年6月30日")) && /中央店/.test(H("中央店", "2030/12/31")), "ほかの棚卸日・ほかの店舗の用紙を知らせる");
  const wrong = R([raw({ code: a.code, name: a.name, qty: 3, qtyText: "3" })], "用紙の店舗が違います");
  ok(!wrong[0].sure, "違う用紙の行はすべて確かめてから");
  const { id, pg } = pageOf(st, [raw({ code: a.code, name: a.name, qty: 28, qtyText: "28" }), raw({ code: b.code, name: b.name, qty: 12, qtyText: "12" }), raw({ isNew: true, name: "のり", category: "その他", qty: 2, qtyText: "2" }), raw({ code: c.code, name: c.name, qty: 9, qtyText: "9" })]);
  OPS.saveCounts(st, [{ lineId: c.id, qty: 4 }], who);
  eq(OPS.autoScanRows(st, pg, "合"), ["r1"], "自動で入れるのは、はっきり読めた印刷の行だけ (要確認・手書きの品・ほかの数量が入っている行は確かめてから)");
  OPS.applyScanRows(db, st, id, 1, ["r1"], new Map(), { ...who, auto: true });
  eq([a.qty, a.via, pg.auto, OPS.pendingScanRows(st)], [28, "scan", ["r1"], 3], "自動で入れた行の印と、確かめていない行の数");
}

section("3. 手書きで足した品");
{
  const db = mkDb();
  prevOf(db, "koshi", "2030-06-30", [["畳材料", "やすらぎ　山内", "枚", 30, 5000], ["襖材料", "襖紙 A", "枚", 5, 200]]);
  const st = start(db, "2030-12-31");
  const { id } = pageOf(st, [
    raw({ isNew: true, name: "やすらぎ", supplier: "谷川", category: "畳材料", unit: "枚", qty: 10, qtyText: "10", priceText: "5,400" }),
    raw({ isNew: true, name: "やすらぎ", supplier: "山内", category: "畳材料", unit: "枚", qty: 8, qtyText: "8" }),
    raw({ isNew: true, name: "襖紙 Z", supplier: "青空商店", category: "襖材料", unit: "枚", qty: 3, qtyText: "3", priceText: "780" }),
    raw({ isNew: true, name: "襖紙 Z", supplier: "みどり畳材", category: "襖材料", unit: "枚", qty: 2, qtyText: "2", priceText: "820" }),
    raw({ isNew: true, name: "襖紙 Z", supplier: "みどり畳材", category: "襖材料", unit: "枚", qty: 4, qtyText: "4", priceText: "850" }),
    raw({ isNew: true, name: "襖紙 Z", supplier: "みどり畳材", category: "襖材料", unit: "枚", qty: 9, qtyText: "9" }),
  ]);
  const r = OPS.applyScanRows(db, st, id, 1, ["r1", "r2", "r3", "r4", "r5", "r6"], new Map(), who);
  const find = (name, supplier) => st.lines.filter((l) => l.name === name && (l.supplier ?? "") === (supplier ?? ""));
  eq(find("やすらぎ　谷川").map((l) => [l.qty, l.writtenPrice, l.added]), [[10, 5400, true]], "畳表は農家の名前を商品名に付けて、農家ごとの行・単価");
  eq(find("やすらぎ　山内").map((l) => [l.qty, Boolean(l.added)]), [[8, false]], "棚卸表にある農家なら、その行に数量を入れる");
  eq(find("襖紙 Z", "株式会社 青空商店").map((l) => [l.qty, l.writtenPrice, l.supplierId]), [[3, 780, "s1"]], "仕入先マスタの会社はその仕入先の行");
  eq(find("襖紙 Z", "みどり畳材").map((l) => [l.qty, l.writtenPrice]), [[2, 820], [4, 850]], "同じ商品でも仕入先・単価が違えば別の行");
  ok(r.skipped.length === 1 && /同じ商品名の行/.test(r.skipped[0].reason), "単価の書かれていない同じ商品は、どちらの行か確かめるため入れない");
  OPS.confirmStocktake(db, st, { userId: "u1", at, blankAsZero: true });
  M.writeStocktake(db, st, "u1", at);
  const next = start(db, "2031-06-30");
  eq(next.lines.filter((l) => l.name === "襖紙 Z").map((l) => [l.supplier, l.prevQty, l.lot?.prevPrice]), [["株式会社 青空商店", 3, undefined], ["みどり畳材", 2, 820], ["みどり畳材", 4, 850]], "足した品は次の棚卸表に印刷される (仕入先・単価ごと)");
  ok(next.lines.some((l) => l.name === "やすらぎ　谷川" && l.prevQty === 10), "農家ごとの畳表も次から印刷される");
  eq([780, 820, 850].every((p) => RP.stocktakeView(db, next).lines.some((l) => l.effPrice === p)), true, "単価も前回の棚卸から入る");
}

section("4. 単価の決まり方");
{
  const db = mkDb();
  prevOf(db, "chuo", "2030-06-30", [["襖材料", "引手 X-9", "個", 5, 640]]);
  prevOf(db, "koshi", "2030-06-30", [["畳材料", "縁 ひかり", "畳", 40, 300], ["畳材料", "やすらぎ　山内", "枚", 30, 4800], ["その他", "のり", "缶", 4, 2000]]);
  // 繰越のある請求書: 請求金額は明細の合計 + 消費税より大きい
  db.purchases.push(bill("s2", "2030-11-20", [{ name: "のり", qty: 10, unitPrice: 2100, amount: 21000 }, { name: "送料", qty: 1, unitPrice: 1000, amount: 1000 }], { amount: 24200 + 50000, taxAmount: 2200 }));
  db.purchases.push(bill("s1", "2030-11-25", [{ name: "縁 ひかり", qty: 2, unit: "反", unitPrice: 3050, amount: 6100 }, { name: "本間綿々", spec: "E 山内", qty: 20, unitPrice: 5000, amount: 100000 }, { name: "本間綿々", spec: "E 谷川", qty: 10, unitPrice: 5300, amount: 53000 }]));
  const st = start(db, "2030-12-31");
  let v = price(db, st, "のり");
  eq([v.effPrice, v.effSource.source], [2100, "purchase"], "前月の繰越を含む請求書でも、明細の単価が税抜と分かる (1.1 で割らない)");
  v = price(db, st, "縁 ひかり");
  ok(v.effPrice === 300 && v.effSource.source === "previous" && /3,050/.test(v.effSource.note) && /反・箱/.test(v.effSource.note), "反・箱の単価 (前回の 10 倍) は自動では使わず、知らせる");
  const idx = PR.buildPriceIndex(db, st.date);
  const heri = st.lines.find((l) => l.name === "縁 ひかり");
  const item = M.readStocktakeItems(db).find((x) => x.id === heri.itemId);
  eq(PR.priceCandidates(idx, heri, item, 3, 300)[0].perHint, 10, "「1 反 = 10」の案を出す");
  OPS.rememberPriceKey(db, st, heri.id, "縁 ひかり", "u1", at, { per: 10 });
  v = price(db, st, "縁 ひかり");
  eq([v.effPrice, v.effSource.source], [305, "purchase"], "「1 反 = 10」と覚えると 305 円");
  // 農家の名前で探して覚える
  const omote = st.lines.find((l) => l.name === "やすらぎ　山内");
  const cands = PR.priceCandidates(idx, omote, undefined, 5, 4800);
  eq([cands[0].name, cands[0].spec, cands[0].unitPrice], ["本間綿々", "E 山内", 5000], "会社だけの商品名でも、農家の名前で請求書の明細を候補に出す");
  eq(cands[0].remember, "本間綿々 E 山内", "農家で単価の違う明細は 名前 + 農家 で覚える");
  OPS.rememberPriceKey(db, st, omote.id, cands[0].remember, "u1", at, { supplierId: cands[0].supplierId });
  v = price(db, st, "やすらぎ　山内");
  eq([v.effPrice, v.effSource.source, v.effSource.supplier], [5000, "purchase", "株式会社 青空商店"], "覚えた明細の単価が入る (ほかの農家の単価にならない)");
  // ほかの店舗・書かれた単価
  const x9 = OPS.addLine(db, st, { category: "襖材料", name: "引手 X-9", unit: "個", qty: 2 }, who);
  v = price(db, st, "引手 X-9");
  ok(v.effPrice === 640 && /ほかの店舗/.test(v.effSource.note), "この店舗で初めての品は、ほかの店舗の棚卸の単価 (その旨を表示)");
  x9.writtenPrice = 700;
  v = price(db, st, "引手 X-9");
  eq([v.effPrice, v.effSource.source], [700, "written"], "棚卸表に書かれた単価を使う");
  OPS.setManualPrice(st, x9.id, 710, "u1");
  eq(price(db, st, "引手 X-9").effPrice, 710, "本部が手で直した単価がいちばん先");
  const nori = st.lines.find((l) => l.name === "のり");
  nori.writtenPrice = 1900;
  ok(/2,100 円/.test(price(db, st, "のり").effSource.note), "書かれた単価が請求書と違えば知らせる");
  // 仕入先ごとの単価
  db.purchases.push(bill("s1", "2030-12-01", [{ name: "襖紙 Y", qty: 1, unitPrice: 500 }]), bill("s2", "2030-12-10", [{ name: "襖紙 Y", qty: 1, unitPrice: 560 }]));
  OPS.addLine(db, st, { category: "襖材料", name: "襖紙 Y", supplier: "青空商店", qty: 1 }, who);
  OPS.addLine(db, st, { category: "襖材料", name: "襖紙 Y", supplier: "みどり畳材", qty: 1 }, who);
  eq(RP.stocktakeView(db, st).lines.filter((l) => l.name === "襖紙 Y").map((l) => l.effPrice).sort(), [500, 560], "同じ商品でも仕入先ごとの請求書の単価");
  eq(PR.lineTaxBasis(74200, 2200, [{ qty: 1, unitPrice: 22000, amount: 22000 }]).included, false, "消費税の額から税抜と決める");
  eq(["5,200円", "￥1200", "@350", "850.5", "1200(税抜)", "時価", ""].map(M.parsePrice), [5200, 1200, 350, 850.5, 1200, undefined, undefined], "単価の書き方");
}

section("5. 仕入単価を調べる");
{
  const db = mkDb();
  prevOf(db, "koshi", "2030-06-30", [["畳材料", "やすらぎ　山内", "枚", 30, 4800], ["襖材料", "引手 Ｓ-６８６", "個", 10, 400]]);
  db.purchases.push(bill("s1", "2030-11-25", [{ name: "北野引手", spec: "K-7 大", qty: 10, unitPrice: 195 }, { name: "引手", spec: "S-686", qty: 10, unitPrice: 420 }, { name: "引手", spec: "S-680", qty: 10, unitPrice: 300 }, { name: "本間綿々", spec: "E 山内", qty: 20, unitPrice: 5000 }]));
  db.purchases.push(bill("s1", "2030-10-25", [{ name: "本間綿々", spec: "E 山内", qty: 20, unitPrice: 4900 }]));
  const idx = PR.buildPriceIndex(db, "2030-12-31");
  const hit = PR.searchPurchaseLines(idx, "山内");
  eq([hit.total, hit.rows.map((r) => r.unitPrice)], [2, [5000, 4900]], "農家の名前で請求書の明細を探す (新しい順)");
  eq(PR.searchPurchaseLines(idx, "青空 s-686").rows.map((r) => r.spec), ["S-686"], "仕入先と品番の組み合わせ (大文字・全角を区別しない)");
  eq(PR.searchStocktakePrices(idx, "やすらぎ").map((r) => [r.date, r.unitPrice]), [["2030-06-30", 4800]], "これまでの棚卸の単価も探せる");
  const c = PR.priceCandidates(idx, { name: "引手 Ｓ-６８６" });
  eq([c[0].spec, c[0].score > 0.9], ["S-686", true], "品番が同じ明細がいちばん先");
  ok(!c.some((x) => x.spec === "K-7 大"), "品番の違うほかの引手は候補に出さない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
