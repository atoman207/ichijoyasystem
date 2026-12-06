/**
 * 畳の材料原価の自動計算 (材料構成 (BOM) なしで、見積の明細の銘柄と材料マスタの単価から)
 * お客様のご確認 2026-12-04「畳表・畳縁・畳床・副資材等の原価は案件ごとに自動計算・計上され、施工店舗の月次材料原価に自動反映」
 * 実行: node scripts/tests/mgmt/tatami-auto.test.mjs
 * 材料の名前・単価はすべてテスト用の架空の値 (お客様の原価をリポジトリに書かない)
 */
import { eq, ok, section, summary, imp } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const C = await imp("lib/mgmt/costing.ts");
const TA = await imp("lib/mgmt/tatami-auto.ts");
const LG = await imp("lib/mgmt/ledger.ts");
const P = await imp("lib/mgmt/pnl.ts");
const FZ = await imp("lib/mgmt/freeze.ts");
const MS = await imp("lib/accountant/material-sheet.ts");
const FL = await imp("lib/field-labels.ts");

const db0 = store.getDb();
const admin = db0.users.find((u) => u.role === "admin");
const now = new Date().toISOString();
let seq = 0;
const id = (p) => `${p}_ta${++seq}`;
const mat = (code, name, kind, extra = {}) => ({ id: `mat_${code}`, code, name, kind, unit: "枚", itemCategory: "tatami", active: true, createdAt: now, updatedAt: now, ...extra });

section("材料マスタに畳の材料の単価がない間は計算しない (すべての受注を要確認にしない)");
{
  const d = store.getDb();
  ok(!C.costingReady(d), "材料構成も単価もない");
  const lines = [{ key: "a", label: "畳表替え あおば", name: "畳表替え", spec: "あおば", unit: "畳", qty: 6, itemCategory: "tatami" }];
  const r = C.planUsage(d, lines, "2031-05-10");
  eq([r.usages.length, r.unmatched.length], [0, 1], "単価のない間は今までどおり要確認の一覧だけ");
}

const omoteA = mat("T-OM-A", "あおば", "omote");
const omoteB = mat("T-OM-B", "ひかり(引目)・特選", "omote");
const chemG = mat("T-CH-G", "化学表Z 五八", "chem_omote");
const chemH = mat("T-CH-H", "化学表Z 本間", "chem_omote");
const heriY = mat("T-HE-Y", "ゆり縁", "heri");
const heriS = mat("T-HE-S", "星", "heri");
const heriK = mat("T-HE-K", "こはく", "heri");
const dokoKG = mat("T-DK-KG", "テスト建材床55 五八", "doko", { spec: "建材床", thickness: 55, size: "gohachi" });
const dokoKH = mat("T-DK-KH", "テスト建材床55 本間", "doko", { spec: "建材床", thickness: 55, size: "honma" });
const dokoWH = mat("T-DK-WH", "テストわら床 本間", "doko", { spec: "わら床", thickness: 55, size: "honma" });
// 「建材床」は建材床 3型 (お客様のご説明 2026-12-06) なので、ほかの種類の畳床は床暖房用で試す
const dokoXG = mat("T-DK-XG", "テスト床暖房用床 五八", "doko", { spec: "床暖房", thickness: 55, size: "gohachi" });
const mite = mat("T-MITE", "マイトスタット", "sub");
const PRICES = [[omoteA, 3000], [omoteB, 4000], [chemG, 3200], [chemH, 3600], [heriY, 150], [heriS, 300], [heriK, 500], [dokoKG, 2800], [dokoKH, 3200], [dokoWH, 6000], [dokoXG, 3500], [mite, 250]];
await store.mutate((d) => {
  for (const [m] of PRICES) d.materials.push(m);
  for (const [m, c] of PRICES) C.setMaterialCost(d, { materialId: m.id, unitCost: c, kind: m.kind === "omote" ? "provisional" : "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now);
});

section("銘柄の照合 (ひらがな / カタカナ・全角半角・括弧・「・」・寸法の言葉)");
{
  eq(TA.brandKey("あおば ＡＢ"), "アオバAB", "ひらがな → カタカナ・全角 → 半角・空白を外す");
  const keys = TA.aliasesOf(omoteB).map((a) => a.key);
  ok(keys.includes("ヒカリ") && keys.includes("特選") && keys.includes(TA.brandKey("ひかり(引目)・特選")), `括弧の前・「・」の後ろも名前 (${keys.join(" / ")})`);
  ok(!TA.aliasesOf(heriS).some((a) => a.key !== "星") && TA.aliasesOf(heriS).length === 1, "1 文字の名前 (星) は名前そのものだけ");
  const idx = TA.brandIndex(store.getDb());
  eq(TA.findBrand(idx, "omote", "畳表替え アオバ").material?.id, omoteA.id, "カタカナで書いても当たる");
  eq(TA.findBrand(idx, "omote", "畳表替え 化学表Z", "honma").material?.id, chemH.id, "寸法 (本間) で化学表を選ぶ");
  const g = TA.findBrand(idx, "omote", "畳表替え 化学表Z");
  eq([g.material?.id, g.assumedSize], [chemG.id, true], "寸法が分からなければ五八間で計算し、その印を付ける");
  eq(TA.findBrand(idx, "heri", TA.heriText("畳表替え あおば 縁 こはく")).material?.id, heriK.id, "縁の銘柄は「縁」の後ろから探す");
  eq(TA.findBrand(idx, "heri", TA.heriText("畳表替え あおば")).material, undefined, "縁の言葉がなければ縁の銘柄はない");
}

section("1 行の数え方 (表替え・裏返し・新調・半畳・縁無・マイトスタット・加工)");
{
  eq(TA.tatamiLineInfo("半畳 表替え", "あおば", 2) && [TA.tatamiLineInfo("半畳 表替え", "あおば", 2).pieces, TA.tatamiLineInfo("半畳 表替え", "あおば", 2).equiv], [2, 1], "半畳 2 枚 = 縁・副資材 2 枚、畳表・畳床 1 枚分");
  const f = TA.tatamiLineInfo("畳表替え", "あおば", 4.5);
  eq([f.pieces, f.equiv], [5, 4.5], "4.5 畳 = 5 枚 (縁・副資材)・4.5 枚分 (畳表)");
  eq(TA.tatamiLineInfo("畳 炉加工", "", 1), undefined, "炉加工だけの行は材料を使わない");
  ok(TA.tatamiLineInfo("畳表替え 炉加工", "あおば", 1), "表替えと炉加工の行は表替えとして数える");
  ok(TA.isSheetUnit("畳") && TA.isSheetUnit("") && !TA.isSheetUnit("式", 1) && TA.isSheetUnit("式", 6) && !TA.isSheetUnit("m", 6), "1 式・m は枚数が分からない、6 式は 6 枚");
}

const L = (key, name, spec, qty, unit = "畳", extra = {}) => ({ key, label: [name, spec].filter(Boolean).join(" "), name, spec, unit, qty, itemCategory: "tatami", ...extra });
const DATE = "2031-05-10";
const plan = (lines, opts) => C.planUsage(store.getDb(), lines, DATE, {}, opts);
const total = (r) => r.usages.reduce((a, u) => a + (u.amount ?? 0), 0);
const part = (r, key) => r.usages.find((u) => u.lineKey === key);

section("表替え・縁の明細・裏返し・新調・マイトスタット (材料構成なし)");
{
  const r = plan([
    L("a", "畳表替え", "あおば", 6),
    L("h", "畳縁", "ゆり縁", 6),
    L("m", "マイトスタット", "巻き込み", 6),
  ]);
  eq(part(r, "a:omote").amount, 18000, "畳表 あおば 3,000 × 6");
  eq(part(r, "a:heri"), undefined, "畳縁の明細がある受注は畳の行で縁を数えない");
  eq(part(r, "h:heri").amount, 900, "畳縁の行 ゆり縁 150 × 6");
  eq(part(r, "a:sub").amount, 600, "副資材 100 × 6 枚");
  eq(part(r, "m:mite").amount, 1500, "マイトスタット 250 × 6");
  eq(total(r), 18000 + 900 + 600 + 1500, "合計");
  eq(r.unmatched.length, 0, "要確認の一覧はなし");
  ok(!r.usages.some((u) => u.needsReview || u.assumed), "すべて明細の銘柄で決まった (暫定ではない)");

  const u = plan([L("u", "畳裏返し", "縁 星", 4)]);
  eq(u.usages.map((x) => [x.lineKey, x.amount]), [["u:heri", 1200], ["u:sub", 400]], "裏返し = 縁 (星 300 × 4) + 副資材 (畳表は数えない)");

  const half = plan([L("hf", "半畳 表替え", "あおば 縁 こはく", 2)]);
  eq(half.usages.map((x) => [x.lineKey, x.qty, x.amount]), [["hf:omote", 1, 3000], ["hf:heri", 2, 1000], ["hf:sub", 2, 200]], "半畳 2 枚: 畳表 1 枚分・縁 2 枚・副資材 2 枚");

  const ryu = plan([L("r", "琉球畳 新調", "あおば 床 建材 サイズ 五八", 3)]);
  eq(ryu.usages.map((x) => x.lineKey), ["r:omote", "r:doko", "r:sub"], "縁無の新調 = 畳表 + 畳床 + 副資材 (縁なし)");
  eq(part(ryu, "r:doko").materialId, dokoKG.id, "品名の「床 建材」「五八」で建材床55 五八");

  const proc = plan([L("p", "畳 炉加工", "", 1, "畳"), L("a", "畳表替え", "あおば 縁 ゆり縁", 1)]);
  eq([proc.unmatched.length, proc.usages.filter((x) => x.lineKey.startsWith("p:")).length], [0, 0], "炉加工の行は材料なし (要確認にもしない)");
}

section("銘柄が分からないとき: 畳表は要確認・縁と畳床は既定 (暫定)・単位が式は要確認");
{
  const r = plan([L("n", "畳表替え", "", 6)]);
  const om = part(r, "n:omote");
  ok(om.needsReview && om.amount === undefined, "畳表の銘柄がない → 要確認 (推測の金額を入れない)");
  ok(part(r, "n:heri").needsReview, "既定の縁がなければ縁も要確認");
  eq(part(r, "n:sub").amount, 600, "副資材は数える");

  const s = plan([L("s", "畳表替え", "あおば", 1, "式")]);
  ok(s.usages.length === 1 && s.usages[0].needsReview && /単位/.test(s.usages[0].reviewNote), "「1 式」は枚数が分からないので要確認");
  const sm = plan([L("s", "畳表替え", "あおば", 3, "㎡")]);
  ok(sm.usages.length === 1 && sm.usages[0].needsReview, "㎡ も枚数が分からないので要確認");
  eq(part(plan([L("m", "防虫加工", "マイトスタット まきこみ", 6, "式")]), "m:mite").amount, 1500, "「マイトスタット 6 式」は 6 枚 (250 × 6)");
  const inh = plan([L("a", "畳表替え", "あおば", 5), L("b", "畳表替え", "半帖", 1)]);
  eq([part(inh, "b:omote").materialId, part(inh, "b:omote").qty, Boolean(part(inh, "b:omote").assumed)], [omoteA.id, 0.5, false], "銘柄のない「畳表替え 半帖」は同じ受注の畳表 (あおば) の半分");
  const two = plan([L("a", "畳表替え", "あおば", 5), L("c", "畳表替え", "ひかり", 2), L("b", "畳表替え", "半帖", 1)]);
  ok(part(two, "b:omote").needsReview, "同じ受注に畳表が 2 種類あれば決めない (要確認)");

  const amb = mat("T-OM-DUP", "ゆり縁", "omote");
  await store.mutate((d) => { d.materials.push(amb); C.setMaterialCost(d, { materialId: amb.id, unitCost: 1, kind: "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now); });
  // 縁と畳表に同じ名前があっても種類ごとに探すので、それぞれ 1 つに決まる
  eq(part(plan([L("x", "畳表替え", "ゆり縁", 1)]), "x:omote").materialId, amb.id, "種類ごとに照合 (畳表の行は畳表の材料だけ)");
  const amb2 = mat("T-OM-DUP2", "ゆり縁", "omote");
  await store.mutate((d) => { d.materials.push(amb2); C.setMaterialCost(d, { materialId: amb2.id, unitCost: 2, kind: "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now); });
  const a2 = part(plan([L("x", "畳表替え", "ゆり縁", 1)]), "x:omote");
  ok(a2.needsReview && /2 つ以上/.test(a2.reviewNote), "同じ名前の畳表が 2 つあれば決めずに要確認");
  await store.mutate((d) => { d.materials = d.materials.filter((m) => m.id !== amb.id && m.id !== amb2.id); });
}

section("既定の縁・既定の畳床 (設定。暫定の印)");
await store.mutate((d) => { d.settings.push({ id: TA.TATAMI_DEFAULTS_ID, value: { heriId: heriY.id, dokoId: dokoKH.id }, updatedBy: admin.id, updatedAt: now }); });
{
  const r = plan([L("n", "畳表替え", "あおば", 6)]);
  const he = part(r, "n:heri");
  eq([he.materialId, he.amount, he.assumed], [heriY.id, 900, true], "縁の銘柄がなければ既定の縁で計算し、暫定の印");
  const nw = plan([L("w", "畳新調", "あおば", 2)]);
  const dk = part(nw, "w:doko");
  eq([dk.materialId, dk.amount, dk.assumed], [dokoKH.id, 6400, true], "仕様の分からない新調は既定の畳床で計算し、暫定の印");
  const near = plan([L("w", "畳新調", "あおば 床 わら", 2)]);
  eq([part(near, "w:doko").materialId, Boolean(part(near, "w:doko").assumed)], [dokoWH.id, false], "「床 わら」が 1 つに決まれば既定ではなくわら床");
  const near2 = plan([L("w", "畳新調", "あおば 床 建材", 2)], { hintText: "" });
  eq(part(near2, "w:doko").materialId, dokoKH.id, "建材の候補が 2 つ (五八・本間) → 既定の畳床 (建材床55 本間) が候補にあればそれ");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value = { heriId: heriY.id, dokoId: dokoXG.id }; });
  const near3 = part(plan([L("w", "畳新調", "あおば 床 建材", 2)]), "w:doko");
  ok(near3.materialId === dokoKG.id && near3.assumed && /近い/.test(near3.spec?.inferred ?? near3.explain), `既定 (床暖房用 五八) が候補にない → 一番近い建材床 (同じ寸法の五八) を暫定で (${near3.explain})`);
  const hint = part(plan([L("w", "畳新調", "あおば", 2)], { hintText: "サイズ 六一 / 床 建材" }), "w:doko");
  eq(hint.materialId, dokoKH.id, "手書きの見積書のサイズ (六一 = 本間) と床で決まる");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value = { heriId: heriY.id, dokoId: dokoKH.id }; });
}

section("明細で選んだ畳床・画面で選んだ材料が優先");
{
  const r = C.planUsage(store.getDb(), [L("w", "畳新調", "あおば", 2, "畳", { dokoMaterialId: dokoWH.id })], DATE, {});
  eq(part(r, "w:doko").materialId, dokoWH.id, "見積の明細で選んだ畳床");
  const r2 = C.planUsage(store.getDb(), [L("w", "畳新調", "", 2)], DATE, { "w:omote": { materialId: omoteB.id }, "w:heri": { materialId: heriK.id } });
  eq([part(r2, "w:omote").materialId, part(r2, "w:heri").materialId], [omoteB.id, heriK.id], "材料原価の画面で選んだ畳表・縁");
  const bad = C.planUsage(store.getDb(), [L("w", "畳新調", "あおば", 2)], DATE, { "w:omote": { materialId: heriK.id } });
  eq(part(bad, "w:omote").materialId, omoteA.id, "種類の違う材料を選んでも使わない (明細の銘柄)");
}

section("材料構成 (BOM) を登録した明細は材料構成で計算する (今までどおり)");
await store.mutate((d) => {
  d.boms.push({ id: "bom_ta", matchName: "特注テスト表替え", name: "特注 (1 枚)", lines: [{ materialId: omoteB.id, materialKind: "omote", qty: 1 }, { materialId: heriK.id, materialKind: "heri", qty: 1 }, { materialKind: "sub", qty: 1 }], validFrom: "2000-01-01", createdBy: admin.id, createdAt: now });
});
{
  const r = plan([L("b", "特注テスト表替え", "", 2), L("h", "畳縁", "ゆり縁", 2)]);
  eq(r.usages.filter((u) => u.lineKey.startsWith("b:")).reduce((a, u) => a + u.amount, 0), (4000 + 500 + 100) * 2, "材料構成どおり");
  eq(part(r, "h:heri"), undefined, "材料構成で縁を数えた受注は、縁の明細を数えない (二重にしない)");
  await store.mutate((d) => { d.boms = d.boms.filter((b) => b.id !== "bom_ta"); });
}

section("読み替え・縁の銘柄だけの行・畳でない行・「ノ」の省略");
{
  eq(TA.brandKey("麻ノ葉"), TA.brandKey("麻葉"), "漢字の間の「ノ」は書かなくても同じ");
  const p0 = TA.parseTatamiAliases("ゆりボーダー5 = ゆり縁\n# メモ\nおかしい行\nあさひ表 → あおば\n建材 = テスト建材床55 本間");
  eq([p0.aliases.length, p0.bad], [3, ["おかしい行"]], "1 行 1 件 (= と → )・# はメモ・区切りのない行は誤り");
  ok(TA.aliasTargetOk(store.getDb(), "ゆり縁") && TA.aliasTargetOk(store.getDb(), "化学表Z") && TA.aliasTargetOk(store.getDb(), "建材床") && !TA.aliasTargetOk(store.getDb(), "ないもの"), "行き先は材料マスタの名前 (寸法を外した畳表・畳床の種類も可)");
  const before = part(plan([L("h", "へり", "ゆりボーダー5", 6)]), "h:heri");
  ok(before.needsReview || before.assumed, "読み替えの前は決まらない (既定の縁か要確認)");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.aliases = [{ from: "ゆりボーダー", to: "ゆり縁" }, { from: "化学ゼット", to: "化学表Z" }, { from: "建材", to: "建材床" }]; });
  const after = part(plan([L("h", "へり", "ゆりボーダー5", 6)]), "h:heri");
  eq([after.materialId, Boolean(after.assumed)], [heriY.id, false], "読み替えで「ゆりボーダー5」= ゆり縁");
  eq(part(plan([L("c", "畳表替え", "化学ゼット", 2)], { hintText: "サイズ 本間" }), "c:omote").materialId, chemH.id, "寸法違いの畳表は寸法で選ぶ (読み替え + 本間)");
  const asLine = plan([L("z", "アラ", "ゆりボーダー570", 4)]);
  eq(part(asLine, "z:heri")?.materialId, heriY.id, "「縁」の言葉のない縁の銘柄だけの行も畳縁の行");
  const other = plan([L("e", "エアコン取付・取外", "", 1, "式"), L("d", "DM割", "1000×6", 1, "式")]);
  eq([other.usages.length, other.unmatched.length], [0, 0], "畳でない工事・値引きの行は材料なし (要確認にしない)");
  const omOnly = plan([L("k", "あおば", "", 6)]);
  eq(omOnly.unmatched.length, 1, "畳表の銘柄だけで作業の分からない行は要確認の一覧");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.aliases = []; });
  // 既定が別の種類で、種類だけ分かる新調は、厚みの印のない畳床 (その種類の標準) を選ぶ
  const base = mat("T-DK-AG", "テストAB床 五八", "doko", { spec: "オールボード", size: "gohachi" });
  const thin = mat("T-DK-AG20", "テストAB床20 五八", "doko", { spec: "オールボード", thickness: 20, size: "gohachi" });
  await store.mutate((d) => { d.materials.push(base, thin); for (const m of [base, thin]) C.setMaterialCost(d, { materialId: m.id, unitCost: 2000, kind: "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now); });
  const ab = part(plan([L("w", "畳新調", "あおば オールボード", 1)], { hintText: "サイズ 五八" }), "w:doko");
  eq(ab.materialId, base.id, "厚みの書いていないオールボード → 厚みの印のない「テストAB床 五八」");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.dokoId = undefined; });
  const ab2 = part(plan([L("w", "畳新調", "あおば オールボード 五八", 1)]), "w:doko");
  eq([ab2.materialId, Boolean(ab2.assumed)], [base.id, false], "既定がなくても「オールボード 五八」は厚みの印のない標準の畳床 (売上台帳の書き方)");
  const ab3 = part(plan([L("w", "畳新調", "あおば オールボード20 五八", 1)]), "w:doko");
  eq(ab3.materialId, thin.id, "厚みを書けばその厚み");
  await store.mutate((d) => { d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.dokoId = dokoKH.id; });
  await store.mutate((d) => { d.materials = d.materials.filter((m) => m.id !== base.id && m.id !== thin.id); });
}

section("受注 → 元帳: 売上日に施工店舗の材料費 → 材料移動の資料の畳原価");
const M = "2031-06";
const cust = { id: id("cust"), code: "C-TA1", name: "自動 畳子", kana: "ジドウ タタミコ", type: "individual", phone: "", postalCode: "", address: "熊本県合志市テスト町1", storeId: "koshi", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
const mkOrder = (n, salesDate, extra = {}) => {
  const qid = `q_ta${n}`;
  const oid = `o_ta${n}`;
  const items = [
    { id: `${qid}_1`, name: "畳表替え", spec: "あおば", qty: 6, unit: "畳", unitPrice: 8000, amount: 48000 },
    { id: `${qid}_2`, name: "畳縁", spec: "ゆり縁", qty: 6, unit: "畳", unitPrice: 0, amount: 0 },
  ];
  const q = { id: qid, number: `QT-2031-9${n}`, version: 1, customerId: cust.id, storeId: "koshi", title: "畳表替え", category: "tatami", items, subtotal: 48000, discount: 0, tax: 4800, total: 52800, status: "accepted", validUntil: `${M}-30`, createdBy: admin.id, source: "manual", orderId: oid, createdAt: now, updatedAt: now };
  const o = { id: oid, number: `OR-2031-9${n}`, customerId: cust.id, storeId: "koshi", title: "畳表替え", category: "tatami", contractDate: `${M}-01`, salesDate, total: 52800, status: "completed", workerIds: [], siteAddress: "", progressNotes: [], createdBy: admin.id, createdAt: now, updatedAt: now, quoteId: qid, ...extra };
  return { q, o };
};
const A1 = mkOrder(1, `${M}-10`);
const A2 = mkOrder(2, `${M}-25`);
const IMP = mkOrder(3, `${M}-12`, { source: "import" });
await store.mutate((d) => {
  // 移行した受注は「自動計算を始める月」から (ここでは翌月から = この月の移行した受注は自動計算しない)
  d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.migratedFrom = "2031-07";
  d.customers.push(cust);
  for (const x of [A1, A2, IMP]) { d.quotes.push(x.q); d.orders.push(x.o); }
  // A1 は合志店の受注を中央店が施工
  d.orderAttributions.push({ id: id("att"), orderId: A1.o.id, receivedStoreId: "koshi", workStoreId: "chuo", workKind: "normal", updatedBy: admin.id, updatedAt: now });
});
const EXPECT = 18000 + 900 + 600; // 畳表 3,000 × 6 + 縁 150 × 6 + 副資材 100 × 6
{
  const d = store.getDb();
  const rows = LG.baseLedger(d, `${M}-01`, `${M}-30`).filter((r) => r.metric === "material" && r.itemCategory === "tatami");
  const of = (o) => rows.filter((r) => r.source.id.startsWith(`${o.id}:`));
  eq(of(A1.o).reduce((a, r) => a + r.amount, 0), EXPECT, "受注 1 の畳の材料費 (表 + 縁 + 副資材)");
  ok(of(A1.o).every((r) => r.storeId === "chuo" && r.date === `${M}-10` && r.source.kind === "usage_auto"), "施工店舗 (中央店) に売上日で計上");
  ok(of(A2.o).every((r) => r.storeId === "koshi"), "施工店舗の指定がなければ受注の店舗");
  eq(of(IMP.o).length, 0, "移行した受注は自動計算を始める月より前は自動計算しない (売上台帳の畳原価)");
  const blocks = MS.materialBlocks(d, M, () => true);
  eq(blocks.find((b) => b.store.id === "chuo")?.tatami.auto, EXPECT, "材料移動の資料の中央店の畳原価に自動で入る");
  eq(blocks.find((b) => b.store.id === "koshi")?.tatami.auto, EXPECT, "合志店の畳原価 (受注 2)");
  const pnl = P.storePnl(d, `${M}-01`, `${M}-30`);
  eq(pnl.stores.find((s) => s.storeId === "chuo").material, EXPECT, "店舗別損益の材料費にも入る");
}

section("単価を変えても過去の原価は変わらない (適用開始日から新しい単価)");
await store.mutate((d) => { C.setMaterialCost(d, { materialId: omoteA.id, unitCost: 3500, kind: "provisional", validFrom: `${M}-20` }, admin.id, id("mc"), now); });
{
  const d = store.getDb();
  const rows = LG.baseLedger(d, `${M}-01`, `${M}-30`).filter((r) => r.metric === "material");
  const sum = (o) => rows.filter((r) => r.source.id.startsWith(`${o.id}:`)).reduce((a, r) => a + r.amount, 0);
  eq(sum(A1.o), EXPECT, "売上日 (10 日) が適用開始日 (20 日) より前の受注は前の単価のまま");
  eq(sum(A2.o), EXPECT + 500 * 6, "売上日 (25 日) が適用開始日より後の受注は新しい単価 (3,500 × 6)");
  eq(C.costAt(d, omoteA.id, `${M}-19`).unitCost, 3000, "前の単価は履歴に残る");
}

section("月次確定で原価を固定 (確定のあとに単価を変えても確定した月は変わらない)");
{
  let fz;
  await store.mutate((d) => {
    fz = FZ.freezeMonth(d, M, { userId: admin.id, now, makeId: () => id("mu") });
    d.periodCloses.push({ id: M, month: M, status: "closed", history: [{ action: "close", by: admin.id, at: now }], updatedAt: now });
  });
  ok(fz.orders === 2 && fz.usages >= 6, `確定のときに 2 件の受注の自動計算を原価の行として保存 (${fz.usages} 行)`);
  const before = MS.materialBlocks(store.getDb(), M, () => true).map((b) => [b.store.id, b.tatami.auto]);
  await store.mutate((d) => { C.setMaterialCost(d, { materialId: omoteA.id, unitCost: 9999, kind: "provisional", validFrom: `${M}-01` }, admin.id, id("mc"), now); });
  const after = MS.materialBlocks(store.getDb(), M, () => true).map((b) => [b.store.id, b.tatami.auto]);
  eq(after, before, "確定した月の畳原価は変わらない");
}

section("設定の変更履歴の項目名");
eq([FL.fieldLabel("setting", "heriId"), FL.fieldLabel("setting", "dokoId")], ["既定の縁 (畳の材料原価)", "既定の畳床 (畳の材料原価)"], "既定の縁・畳床の変更履歴の項目名");

summary();
