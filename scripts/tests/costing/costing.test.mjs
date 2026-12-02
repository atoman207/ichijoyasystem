/**
 * 原価・粗利の計算 (リフォームの見積。お客様のご説明 2026-11-30「見積の作成方法」) のテスト
 *   node scripts/tests/costing/costing.test.mjs   (npm run test:costing)
 * 1. お客様の実際の見積 (外構・解体の協力業者様の見積 → お客様向けの見積) の単価を、薄め・厚めの重みと切り上げで再現する
 * 2. 粗利率 → 見積総額 = 原価 ÷ (1 − 粗利率)・端数の差と調整する項目
 * 3. 単価を手で決める (総額を変えない / 総額を変える)・まとめる・分ける
 * 4. 言葉の指示 (AI なし) → 操作・変更の前と後
 * 5. 協力業者様の見積の読み取り結果のそろえ方 (合計の照らし合わせ・税込 → 税抜・表紙だけ)
 * 6. 画面の操作: 計算を作る → 保存 → 見積書に反映 (見積の作成と同じ処理) → 計算に見積と計画の粗利率が残る → 下書きの見積を直す
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-costing-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "costing-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-costing",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE)/.test(k)) delete process.env[k];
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

const C = await imp("lib/costing/calc.ts");
const RD = await imp("lib/costing/read.ts");
const cfg = C.DEFAULT_CONFIG;
let n = 0;
const nid = () => `x${++n}`;

// お客様の例 (2026-11-30): 協力業者様の見積 (税抜) とお客様向けの見積の単価 (税抜)
const L = (id, vendor, name, amount, qty, unit) => ({ id, vendor, name, amount, ...(qty ? { qty, unit } : {}) });
const lines = [
  L("d1", "解体", "木造納屋解体工事", 300000),
  L("d2", "解体", "クレーン作業費", 60000),
  L("d3", "解体", "重機回送・燃料費", 30000),
  L("d4", "解体", "工事車両費", 40000),
  L("d5", "解体", "解体廃材処分費", 200000),
  L("d6", "解体", "解体廃材運搬費", 60000),
  L("d7", "解体", "屋内残置物撤去・処分費", 120000),
  L("d8", "解体", "CBブロック解体・積込", 80000),
  L("d9", "解体", "CBガラ運搬・処分費", 60000),
  L("d10", "解体", "既存基礎撤去・処分費", 30000),
  L("d11", "解体", "諸経費", 70000),
  L("g1", "外構", "鋤取り残土撤去", 165000, 15, "m3"),
  L("g2", "外構", "コンクリート土間", 612000, 40.8, "㎡"),
  L("g3", "外構", "砕石敷工", 93800, 67, "㎡"),
  L("g4", "外構", "目隠しフェンス工", 306440, 18.8, "m"),
  L("g5", "外構", "片屋根カーポート", 320000, 1, "基"),
  L("g6", "外構", "重機輸送費", 75000),
  L("g7", "外構", "諸経費", 180593),
  L("g8", "外構", "法定福利費", 47167),
];
const I = (id, name, lineIds, weight, qty = 1, unit = "式", category = "other") => ({ id, name, lineIds, weight, qty, unit, category });

/* ================================================================== */
section("1. お客様の見積の単価を再現する (薄め = 原価の 1.4 倍のとき、厚めは約 1.57 倍。切り上げ)");
{
  const state = {
    lines,
    sources: [],
    items: [
      I("a", "木造納屋解体", ["d1"], "thin"),
      I("b", "CB解体・撤去・処分", ["d8", "d9", "d10"], "thin"),
      I("c", "屋内残置物撤去・処分", ["d7"], "thin"),
      I("e", "すき取り残土撤去", ["g1"], "thick"),
      I("f", "コンクリート土間", ["g2"], "thick", 40.8, "㎡"),
      I("g", "砕石敷工", ["g3"], "thick", 67, "㎡"),
      I("h", "フェンス工事", ["g4"], "thin", 19, "m"),
      I("i", "カーポート工事", ["g5"], "thin"),
    ],
    basis: { kind: "factor", k: 0.4 / 0.85 },
    taxMode: "included",
  };
  const r = C.computeCosting(state, cfg);
  const unit = Object.fromEntries(r.items.map((i) => [i.id, i.unitEx]));
  eq([unit.a, unit.b, unit.c], [420000, 240000, 170000], "解体 (薄め): 42万・24万・17万 (お客様の見積と同じ)");
  eq([unit.e, unit.f, unit.g], [260000, 23500, 2200], "土工 (厚め): 残土 26万・土間 23,500/㎡・砕石 2,200/㎡ (同じ)");
  eq([unit.h, unit.i], [23000, 450000], "商品 (薄め): フェンス 23,000/m (18.8 m を 19 m で)・カーポート 45万 (同じ)");
  eq(r.items.find((i) => i.id === "f").unitPrice, 25850, "内税の単価 = 税抜の単価 × 1.1 (土間 25,850。お客様の見積と同じ)");
  ok(r.unassigned.length === 9, "まとめていない原価の行は「項目にまとめていない」として数える (原価の合計に入れない)");
}

/* ================================================================== */
section("2. 粗利率 → 見積総額・端数の差・調整する項目");
{
  const items = [I("a", "解体工事", ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10", "d11"], "thin"), I("e", "土工", ["g1", "g2", "g3"], "thick"), I("h", "フェンス・カーポート", ["g4", "g5"], "thin"), I("m", "現場管理費", ["g6", "g7", "g8"], "cost")];
  const state = { lines, sources: [], items, basis: { kind: "margin", rate: 0.3 }, taxMode: "excluded" };
  const r = C.computeCosting(state, cfg);
  eq(r.cost, 2850000, "原価の合計 = 285 万円 (解体 105 万 + 外構 180 万。税抜)");
  eq(r.target, Math.round(2850000 / 0.7), "見積総額 = 原価 ÷ (1 − 30％) = 4,071,429 円");
  const pre = r.items.reduce((s, i) => s + i.target, 0);
  ok(Math.abs(pre - 2850000 / 0.7) < 1, "そろえる前の振り分けの合計 = 見積総額 (どの項目にも同じ率ではなく濃淡をつけて)");
  const m = Object.fromEntries(r.items.map((i) => [i.id, i.margin]));
  ok(m.e > m.a && m.a > 0 && Math.abs(m.m) < 0.03, `厚めの土工の粗利率 (${C.pct(m.e)}) > 薄めの解体 (${C.pct(m.a)}) > 現場管理費 ≒ 原価 (${C.pct(m.m)})`);
  ok(r.roundingDiff !== 0 && r.roundingDiff === r.totalEx - r.target, `単価を切り上げた差を出す (+${r.roundingDiff} 円)`);
  const r2 = C.computeCosting({ ...state, adjustItemId: "a" }, cfg);
  eq([r2.totalEx, r2.roundingDiff], [r.target, 0], "調整する項目 (解体工事) を選ぶと、合計は見積総額ちょうど");
  ok(r2.items.find((i) => i.id === "a").adjusted, "調整した項目に印");
  const r3 = C.computeCosting({ ...state, basis: { kind: "total", amount: 3928200 } }, cfg);
  ok(Math.abs(r3.target - 3928200) < 1 && r3.margin > 0.27 && r3.margin < 0.28, `見積総額 (税抜) 392 万 8,200 円を先に決める → 粗利率 ${C.pct(r3.margin)} (お客様の見積の約 27％)`);
  const inc = C.computeCosting({ ...state, taxMode: "included" }, cfg);
  eq(inc.totalIncl, inc.items.reduce((s, i) => s + i.amount, 0), "内税: お客様向けの合計 = 税込の金額の合計");
  eq(inc.tax, Math.floor((inc.totalIncl * 10) / 110), "内税の消費税 = 合計 × 10/110 (見積と同じ計算)");
}

/* ================================================================== */
section("3. 単価を手で決める・まとめる・分ける");
{
  const items = [I("a", "解体工事", ["d1", "d2", "d3"], "thin"), I("e", "土間", ["g2"], "thick", 40.8, "㎡"), I("h", "フェンス", ["g4"], "thin", 19, "m"), I("i", "カーポート", ["g5"], "thin")];
  const state = { lines, sources: [], items, basis: { kind: "margin", rate: 0.3 }, taxMode: "excluded", adjustItemId: "a" };
  const before = C.computeCosting(state, cfg);
  const keep = C.applyOps(state, [{ op: "set_price", itemId: "i", unitPrice: 480000, keepTotal: true }], cfg, nid);
  const rk = C.computeCosting(keep.state, cfg);
  eq(rk.items.find((i) => i.id === "i").unitEx, 480000, "カーポートの単価を 48 万円に決める");
  eq(rk.totalEx, before.totalEx, "「ほかの項目で調整して総額を変えない」: 総額はそのまま");
  ok(rk.items.find((i) => i.id === "e").unitEx < before.items.find((i) => i.id === "e").unitEx, "ほかの項目 (土間) が下がる");
  const chg = C.applyOps(state, [{ op: "set_price", itemId: "i", unitPrice: 480000, keepTotal: false }], cfg, nid);
  const rc = C.computeCosting(chg.state, cfg);
  eq(chg.state.basis.kind, "factor", "「総額を変える」: 振り分けの係数を今のまま固定");
  eq(rc.items.find((i) => i.id === "e").unitEx, before.items.find((i) => i.id === "e").unitEx, "ほかの項目の単価は変わらない");
  ok(rc.totalEx > before.totalEx, "総額が上がる");
  const mg = C.applyOps(state, [{ op: "merge", itemIds: ["h", "i"], name: "外構工事 (フェンス・カーポート)" }], cfg, nid);
  eq(mg.state.items.map((i) => i.name), ["解体工事", "土間", "外構工事 (フェンス・カーポート)"], "まとめる: 2 つの項目を 1 つに (ほかの項目に含める)");
  eq(mg.state.items[2].lineIds, ["g4", "g5"], "原価の行は両方ともまとめた項目に");
  const sp = C.applyOps(mg.state, [{ op: "split", itemId: "h" }], cfg, nid);
  eq(sp.state.items.length, 4, "分ける: 元の行ごとの項目に戻す");
  ok(C.applyOps(state, [{ op: "merge", itemIds: ["h"] }], cfg, nid).errors.length === 1, "1 つだけではまとめない");
  // 「この工事は別項目に」: まとめた項目から、選んだ原価の行だけを別の項目にする
  const mg3 = C.applyOps(state, [{ op: "merge", itemIds: ["h", "i", "a"], name: "外構工事一式" }], cfg, nid);
  const merged3 = mg3.state.items.find((x) => x.id === "h");
  const takeLine = merged3.lineIds[1];
  const ex = C.applyOps(mg3.state, [{ op: "extract", itemId: "h", lineIds: [takeLine], name: "カーポート設置工事" }], cfg, nid);
  const rest = ex.state.items.find((x) => x.id === "h");
  const part = ex.state.items[ex.state.items.findIndex((x) => x.id === "h") + 1];
  ok(ex.errors.length === 0 && rest.lineIds.length === merged3.lineIds.length - 1 && !rest.lineIds.includes(takeLine) && part.lineIds.length === 1 && part.lineIds[0] === takeLine && part.name === "カーポート設置工事", "まとめた項目の一部の行を別の項目に分ける (残りはまとめたまま・すぐ下に新しい項目)");
  eq(C.computeCosting(ex.state, cfg).cost, C.computeCosting(state, cfg).cost, "分けても原価の合計は変わらない");
  ok(C.applyOps(mg3.state, [{ op: "extract", itemId: "h", lineIds: merged3.lineIds }], cfg, nid).errors.length === 1 && C.applyOps(state, [{ op: "extract", itemId: "a", lineIds: ["zzz"] }], cfg, nid).errors.length === 1, "全部の行・知らない行は分けない (元の行に分けるを使う)");
  const CH = await imp("lib/costing/chat.ts");
  const raw = { rate: null, amount: null, weight: null, spec: null, qty: null, unit: null, keepTotal: null, category: null, taxMode: null };
  const got = CH.toOps([{ ...raw, op: "extract", itemIds: ["h"], lineIds: [takeLine, "unknown"], name: "カーポート" }, { ...raw, op: "extract", itemIds: ["h"], lineIds: ["unknown"], name: null }, { ...raw, op: "rename", itemIds: ["h"], lineIds: [], name: "お庭まわりの工事" }], mg3.state, cfg);
  eq(got, [{ op: "extract", itemId: "h", lineIds: [takeLine], name: "カーポート" }, { op: "rename", itemId: "h", name: "お庭まわりの工事" }], "AI の答え: 項目にない行は捨てる・当てはまる行のない extract は捨てる・言い換えは rename");
  const cost = C.applyOps(state, [{ op: "set_weight", itemIds: ["a"], weight: "cost" }], cfg, nid);
  const rcost = C.computeCosting({ ...cost.state, adjustItemId: undefined }, cfg);
  ok(rcost.items.find((i) => i.id === "a").unitEx >= 390000 && rcost.items.find((i) => i.id === "a").unitEx <= 395000, "原価のまま: 原価 39 万円をきりのよい単価に切り上げるだけ");
  const mm = C.applyOps(state, [{ op: "set_weight", itemIds: ["e"], weight: "margin", rate: 40 }], cfg, nid);
  const rmm = C.computeCosting({ ...mm.state, adjustItemId: undefined }, cfg);
  ok(Math.abs(rmm.items.find((i) => i.id === "e").margin - 0.4) < 0.01, `粗利率を指定 (40％) → ${C.pct(rmm.items.find((i) => i.id === "e").margin)}`);
}

/* ================================================================== */
section("4. 言葉の指示 (AI なし) → 操作・変更の前と後");
{
  const items = [
    { id: "a", name: "木造納屋解体", category: "demolition" },
    { id: "e", name: "コンクリート土間", category: "earth" },
    { id: "h", name: "フェンス工事", category: "product" },
  ];
  const ops = C.parseInstruction("粗利率を３０％に", items, cfg.categories);
  eq(ops, [{ op: "set_margin", rate: 0.3 }], "「粗利率を３０％に」(全角) → 粗利率 30％");
  const ops2 = C.parseInstruction("土間を少し厚めに、フェンスを薄めに", items, cfg.categories);
  eq(ops2, [{ op: "set_weight", itemIds: ["e"], weight: "thick" }, { op: "set_weight", itemIds: ["h"], weight: "thin" }], "「土間を少し厚めに、フェンスを薄めに」→ 土間 = 厚め・フェンス = 薄め");
  eq(C.parseInstruction("総額を400万円に", items, cfg.categories), [{ op: "set_total", amount: 4000000 }], "「総額を400万円に」→ 見積総額 400 万円");
  eq(C.parseInstruction("解体は原価のままで", items, cfg.categories), [{ op: "set_weight", itemIds: ["a"], weight: "cost" }], "「解体は原価のままで」→ 原価のまま");
  const state = { lines, sources: [], items: [I("a", "解体", ["d1"], "thin"), I("e", "土間", ["g2"], "normal", 40.8, "㎡")], basis: { kind: "margin", rate: 0.3 }, taxMode: "excluded" };
  const next = C.applyOps(state, [{ op: "set_weight", itemIds: ["e"], weight: "thick" }], cfg, nid).state;
  const d = C.diffCosting(C.computeCosting(state, cfg), C.computeCosting(next, cfg));
  ok(d.changed && d.rows.find((r) => r.id === "e").kind === "changed", "変更の前と後: 土間の行が変わる");
  ok(d.rows.find((r) => r.id === "e").after.amountEx > d.rows.find((r) => r.id === "e").before.amountEx, "厚めにした土間の金額が上がり、ほかが下がる (総額はそのまま)");
  ok(Math.abs(d.after.totalEx - d.before.totalEx) < 20000, "総額は粗利率のまま (差は単価をそろえた分だけ)");
}

/* ================================================================== */
section("5. 協力業者様の見積の読み取り結果をそろえる");
{
  const raw = {
    vendor: "テスト建設",
    title: "外構工事",
    taxBasis: "excluded",
    lines: [
      { name: "鋤取り残土撤去", spec: "t100-200", maker: "", partNo: "", qty: 15, unit: "m3", unitPrice: 11000, amount: 165000 },
      { name: "コンクリート土間", spec: "", maker: "", partNo: "", qty: 40.8, unit: "m2", unitPrice: 15000, amount: 612000 },
      { name: "砕石敷工", spec: "", maker: "", partNo: "", qty: 67, unit: "m2", unitPrice: 1400, amount: 93800 },
      { name: "目隠しフェンス工", spec: "H800", maker: "", partNo: "", qty: 18.8, unit: "m", unitPrice: 16300, amount: 306440 },
      { name: "片屋根カーポート", spec: "", maker: "", partNo: "", qty: 1, unit: "基", unitPrice: 320000, amount: 320000 },
      { name: "重機輸送費", spec: "", maker: "", partNo: "", qty: 1, unit: "式", unitPrice: null, amount: 75000 },
      { name: "諸経費", spec: "", maker: "", partNo: "", qty: null, unit: "", unitPrice: null, amount: 180593 },
      { name: "法定福利費", spec: "", maker: "", partNo: "", qty: null, unit: "", unitPrice: null, amount: 47167 },
    ],
    subtotalExTax: 1800000,
    tax: 180000,
    totalInclTax: 1980000,
    warnings: [],
  };
  let k = 0;
  const meta = { files: [{ name: "a.pdf", key: "costing/x/a.pdf" }], readAt: "2026-11-30T12:00:00Z", readBy: "u" };
  const out = RD.normalizeContractorQuote(raw, { source: "s1", line: () => `l${++k}` }, meta);
  eq([out.lines.length, out.lines.reduce((s, l) => s + l.amount, 0), out.source.statedExTax], [8, 1800000, 1800000], "8 行・明細の合計 180 万円 = 見積書の合計 (税抜)");
  ok(RD.sourceCheck(out.source, out.lines).ok && !out.source.warnings.some((w) => w.includes("合いません")), "合計と一致 → 注意なし");
  const bad = RD.normalizeContractorQuote({ ...raw, lines: raw.lines.map((l, i) => (i === 1 ? { ...l, amount: 621000 } : l)) }, { source: "s2", line: () => `m${++k}` }, meta);
  ok(bad.source.warnings[0]?.includes("合いません") && bad.lines[1].check, "AI の読み違い (61.2 万 → 62.1 万): 合計が合わない・数量 × 単価と違う行を要確認");
  const incl = RD.normalizeContractorQuote({ vendor: "B", taxBasis: "included", lines: [{ name: "解体", spec: "", maker: "", partNo: "", qty: 1, unit: "式", unitPrice: 1155000, amount: 1155000 }], subtotalExTax: null, tax: 105000, totalInclTax: 1155000, warnings: [] }, { source: "s3", line: () => `n${++k}` }, meta);
  eq([incl.lines[0].amount, incl.source.statedExTax], [1050000, 1050000], "税込の見積: 行を税抜 (÷1.1) に直し、合計 (税込 − 消費税) と照らし合わせる");
  eq([out.lines[0].unit, out.lines[1].unit], ["㎥", "㎡"], "単位をそろえる (m3 → ㎥・m2 → ㎡)");
  const area = RD.normalizeContractorQuote({ vendor: "D", taxBasis: "excluded", lines: [{ name: "木造納屋解体工事", spec: "", maker: "", partNo: "", qty: 115.29, unit: "㎡", unitPrice: null, amount: 300000 }], subtotalExTax: 300000, tax: null, totalInclTax: null, warnings: [] }, { source: "s5", line: () => `p${++k}` }, meta);
  const it = C.itemFromLines("it1", area.lines, cfg);
  eq([it.qty, it.unit, it.spec, it.category, it.weight], [1, "式", "115.29㎡", "demolition", "thin"], "単価のない一式の金額 (115.29㎡ 30 万円) は 1 式の項目 (面積は仕様に)・解体 = 薄め");
  const it2 = C.itemFromLines("it2", [out.lines[1]], cfg);
  eq([it2.qty, it2.unit, it2.category, it2.weight], [40.8, "㎡", "earth", "thick"], "数量 × 単価の行は数量・単位を引き継ぐ (土間 40.8㎡)・土工 = 厚め");
  const cover = RD.normalizeContractorQuote({ vendor: "C", title: "外構工事", taxBasis: "excluded", lines: [], subtotalExTax: 1800000, tax: 180000, totalInclTax: 1980000, warnings: [] }, { source: "s4", line: () => `o${++k}` }, meta);
  eq([cover.lines.length, cover.lines[0].amount, cover.lines[0].check], [1, 1800000, true], "表紙だけ (明細なし): 工事代金を 1 行 (要確認) にする");
}

/* ================================================================== */
section("6. 画面の操作: 作る → 保存 → 見積書に反映 → 計画の粗利率が残る → 下書きを直す");
{
  const store = await imp("lib/db/store.ts");
  const A = await imp("lib/actions/costing.ts");
  const S = await imp("lib/costing/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const staff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
  const other = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId !== "koshi" && u.storeId !== "hq");
  const cust = db().customers.find((c) => c.storeId === "koshi");
  ok(staff && other && cust, "サンプルデータ: 合志店の社員・ほかの店舗の社員・合志店のお客様");
  async function act(user, fn) {
    globalThis.__testUser = user;
    try {
      const v = await fn();
      return { value: v };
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
  const fd = (o) => {
    const f = new FormData();
    for (const [k2, v] of Object.entries(o)) f.set(k2, String(v));
    return f;
  };
  const made = await act(staff, () => A.createCosting(fd({ customerId: cust.id, title: "外構工事 (テスト)" })));
  const id = made.path?.split("/").pop();
  ok(made.path?.startsWith("/quotes/costing/") && S.sheetOf(db(), id), `計算を作る → 計算の画面へ (${made.msg ?? made.err})`);
  const items = [I("a", "解体工事", ["d1", "d2"], "thin"), I("e", "土間", ["g2"], "thick", 40.8, "㎡"), I("h", "フェンス", ["g4"], "thin", 19, "m")];
  const st = { lines: lines.filter((l) => ["d1", "d2", "g2", "g4"].includes(l.id)), sources: [], items, basis: { kind: "margin", rate: 0.3 }, taxMode: "included", reason: "手離れが良い・発注は 2 社" };
  // ほかの店舗の社員も保存できる (お客様の決定 2026-12-01: 全社員が全店舗の案件の見積を作れる)。無効のアカウントは保存できない
  const PERM = await imp("lib/auth/permissions.ts");
  ok(PERM.canUseCosting(other, "koshi") && !PERM.canUseCosting({ ...other, active: false }, "koshi"), "原価・粗利の計算はほかの店舗の社員も使える (無効のアカウントは不可)");
  const saved = await act(staff, () => A.saveCosting(id, st, "保存"));
  ok(saved.value?.ok && saved.value.data.versions.length === 1, "保存 → 版が 1 つ");
  const plan = await act(staff, () => A.planCostingChat(id, "粗利率を25％に", st));
  ok(plan.value?.ok && plan.value.data.diff.changed && plan.value.data.state.basis.rate === 0.25 && plan.value.data.via === "rules", "チャット (AI なし): 「粗利率を25％に」→ 変更の案 (保存はしない)");
  eq(S.sheetOf(db(), id).versions.length, 1, "案を見ただけでは保存しない");
  const rf = await act(staff, () => A.reflectCosting(id, fd({ title: "外構工事", intent: "save" })));
  const qid = rf.path?.split("/").pop();
  const q = db().quotes.find((x) => x.id === qid);
  ok(q && q.status === "draft" && q.category === "reform" && q.taxIncluded, `見積書に反映 → 下書きの見積 (リフォーム・内税) (${rf.msg ?? rf.err})`);
  const r = C.computeCosting(S.sheetOf(db(), id).state, cfg);
  eq(q.items.map((i) => [i.name, i.qty, i.unit, i.unitPrice]), r.items.map((i) => [i.name, i.qty, i.unit, i.unitPrice]), "見積の明細 = 計算の品名・数量・単位・単価 (税込)");
  ok(!JSON.stringify(q).includes("原価") && !("cost" in q.items[0]), "見積には原価・粗利を入れない");
  const sh = S.sheetOf(db(), id);
  ok(sh.quoteId === qid && sh.quoted.length === 1 && Math.abs(sh.quoted[0].margin - r.margin) < 1e-9 && sh.quoted[0].reason === "手離れが良い・発注は 2 社", "計算に見積・計画の粗利率・理由が残る");
  const st2 = C.applyOps(sh.state, [{ op: "set_margin", rate: 0.35 }], cfg, nid).state;
  await act(staff, () => A.saveCosting(id, st2, "粗利率 35％"));
  const rf2 = await act(staff, () => A.reflectCosting(id, fd({ title: "外構工事", mode: "update", intent: "save" })));
  const q2 = db().quotes.find((x) => x.id === qid);
  const r2 = C.computeCosting(S.sheetOf(db(), id).state, cfg);
  ok(rf2.path === `/quotes/${qid}` && q2.total === r2.totalIncl && db().quotes.filter((x) => x.customerId === cust.id && x.title === "外構工事").length === 1, `下書きの見積を今の内容に直す (別の見積を作らない。合計 ${q2.total})`);
  eq(S.sheetOf(db(), id).quoted.length, 2, "反映の記録が 2 回");
  const del = await act(staff, () => A.deleteCosting(id));
  ok(del.path === "/quotes/costing" && !S.sheetOf(db(), id) && db().quotes.some((x) => x.id === qid), "計算を削除しても見積書は残る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
