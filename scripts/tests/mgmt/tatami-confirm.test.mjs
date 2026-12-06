/**
 * 売上確定のときの畳の材料 (縁の品番・畳床)・原価表にない材料の知らせ (原価未設定)・材料の削除と元に戻す・売上の帰属の保存
 * お客様のご依頼 2026-12-06「畳の材料原価: 縁の品番は売上確定時に登録・畳床は新調の売上確定時に種別 → サイズ → 厚み・原価表にない材料は本部・管理者へ」
 * 実行: node scripts/tests/mgmt/tatami-confirm.test.mjs
 * 材料の名前・単価はすべてテスト用の架空の値 (お客様の原価をリポジトリに書かない)
 */
import { eq, ok, section, summary, imp } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
const C = await imp("lib/mgmt/costing.ts");
const TA = await imp("lib/mgmt/tatami-auto.ts");
const TC = await imp("lib/mgmt/tatami-confirm.ts");
const CH = await imp("lib/mgmt/tatami-choice.ts");
const CR = await imp("lib/mgmt/cost-requests.ts");
const MU = await imp("lib/mgmt/material-usable.ts");
const LG = await imp("lib/mgmt/ledger.ts");
const AS = await imp("lib/mgmt/attribution-save.ts");
const AT = await imp("lib/mgmt/attribution.ts");

const db0 = store.getDb();
const admin = db0.users.find((u) => u.role === "admin");
const now = "2031-06-20T03:00:00.000Z";
let seq = 0;
const id = (p) => `${p}_tc${++seq}`;
const mat = (code, name, kind, extra = {}) => ({ id: `mat_${code}`, code, name, kind, unit: "枚", itemCategory: "tatami", active: true, createdAt: now, updatedAt: now, ...extra });

const omoteA = mat("TC-OM-A", "あさひ", "omote");
const heriY = mat("TC-HE-Y", "やまぶき縁", "heri");
const heriR = mat("TC-HE-R", "るり縁", "heri");
const dokoXG = mat("TC-DK-XG", "テスト3型床55 五八", "doko", { spec: "3型", thickness: 55, size: "gohachi" });
const dokoXG40 = mat("TC-DK-XG40", "テスト3型床40 五八", "doko", { spec: "3型", thickness: 40, size: "gohachi" });
const dokoWG = mat("TC-DK-WG", "テストワラ床 五八", "doko", { spec: "わら床", thickness: 55, size: "gohachi" });
const PRICES = [[omoteA, 3000], [heriY, 150], [heriR, 250], [dokoXG, 3500], [dokoXG40, 3300], [dokoWG, 6000]];
await store.mutate((d) => {
  for (const [m] of PRICES) d.materials.push(m);
  for (const [m, c] of PRICES) C.setMaterialCost(d, { materialId: m.id, unitCost: c, kind: "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now);
});

const M = "2031-06";
const cust = { id: id("cust"), code: "C-TC1", name: "確定 畳男", kana: "カクテイ タタミオ", type: "individual", phone: "", postalCode: "", address: "熊本県合志市テスト町2", storeId: "koshi", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
const qid = "q_tc1";
const oid = "o_tc1";
const items = [
  { id: `${qid}_1`, name: "畳表替え", spec: "あさひ", qty: 6, unit: "畳", unitPrice: 8000, amount: 48000 },
  { id: `${qid}_2`, name: "畳新調", spec: "あさひ 建材床", qty: 2, unit: "畳", unitPrice: 20000, amount: 40000 },
];
await store.mutate((d) => {
  d.customers.push(cust);
  d.quotes.push({ id: qid, number: "QT-2031-8001", version: 1, customerId: cust.id, storeId: "koshi", title: "畳", category: "tatami", items, subtotal: 88000, discount: 0, tax: 8800, total: 96800, status: "accepted", validUntil: `${M}-30`, createdBy: admin.id, source: "manual", orderId: oid, createdAt: now, updatedAt: now });
  d.orders.push({ id: oid, number: "OR-2031-8001", customerId: cust.id, storeId: "koshi", title: "畳", category: "tatami", contractDate: `${M}-01`, total: 96800, status: "in_progress", workerIds: [], siteAddress: "", progressNotes: [], createdBy: admin.id, createdAt: now, updatedAt: now, quoteId: qid });
});
const order = () => store.getDb().orders.find((o) => o.id === oid);
const L1 = `${qid}_1`;
const L2 = `${qid}_2`;

section("売上確定の欄: 縁の品番・新調の畳床が決まらなければ確定できない");
{
  const r = TC.tatamiReadiness(store.getDb(), order(), `${M}-20`);
  const row1 = r.rows.find((x) => x.key === L1);
  const row2 = r.rows.find((x) => x.key === L2);
  eq([row1?.heri?.source, row1?.doko, row1?.work], ["missing", undefined, "表替え"], "表替えの行: 縁の品番が未登録・畳床は聞かない");
  eq([row2?.work, row2?.doko?.source, row2?.doko?.selection.type], ["新調", "missing", "3型"], "新調の行: 畳床が未登録 (見積の「建材床」から種別 = 建材床 3型 を初期値)");
  ok(!r.ok && r.missing.length === 3 && /畳の材料を登録してください/.test(r.reason), `未登録の 3 つを理由に断る (${r.missing.join(" / ")})`);
}

section("フォーム → 選択: 原価表の縁・原価表にない縁・種別 → サイズ → 厚みの畳床");
let choice;
{
  const d = store.getDb();
  const rows = TC.tatamiConfirmRows(d, order(), `${M}-20`);
  const fd = new FormData();
  fd.set("tm.sent", "1");
  fd.set(`tm.${L1}.heri`, "ヤマブキ縁");
  fd.set(`tm.${L2}.heri`, "テスト新縁QQ");
  fd.set(`tm.${L2}.dokoType`, "3型");
  fd.set(`tm.${L2}.dokoSize`, "gohachi");
  const half = TC.tatamiChoicesFromForm(fd, d, rows, `${M}-20`, admin.id, now);
  ok(!half.value.lines[L2].doko, "厚みをまだ選んでいない (原価表にある種別・サイズ) は登録しない");
  fd.set(`tm.${L2}.dokoThick`, "55");
  const r = TC.tatamiChoicesFromForm(fd, d, rows, `${M}-20`, admin.id, now);
  eq(r.errors, [], "誤りなし");
  choice = r.value;
  eq(choice.lines[L1].heri.materialId, heriY.id, "カタカナで書いても原価表の縁 (やまぶき縁)");
  eq([choice.lines[L2].heri.materialId, choice.lines[L2].heri.text], [undefined, "テスト新縁QQ"], "原価表にない縁は文のまま");
  eq(choice.lines[L2].doko.materialId, dokoXG.id, "種別 3型 → 五八 → 55mm の畳床");
  const fd2 = new FormData();
  fd2.set("tm.sent", "1");
  fd2.set(`tm.${L2}.dokoType`, TC.DOKO_OTHER);
  const r2 = TC.tatamiChoicesFromForm(fd2, d, rows, `${M}-20`, admin.id, now);
  ok(r2.errors.length === 1, "「その他」で文がなければ誤り");
  fd2.set(`tm.${L2}.dokoText`, "特注テスト床 70mm 五八");
  eq(TC.tatamiChoicesFromForm(fd2, d, rows, `${M}-20`, admin.id, now).value.lines[L2].doko, { text: "特注テスト床 70mm 五八" }, "その他の畳床は書いた文のまま");
  const fd3 = new FormData();
  fd3.set("tm.sent", "1");
  fd3.set(`tm.${L1}.heriNone`, "1");
  eq(TC.tatamiChoicesFromForm(fd3, d, rows, `${M}-20`, admin.id, now).value.lines[L1].heri, { none: true }, "縁なし");
  eq(TC.tatamiChoicesFromForm(new FormData(), d, rows, `${M}-20`, admin.id, now).value, undefined, "欄のないフォーム (tm.sent なし) は変えない");
}

section("選択を保存 → 自動計算に使う・確定できる・原価表にない縁は本部・管理者への知らせ");
await store.mutate((d) => {
  const o = d.orders.find((x) => x.id === oid);
  o.tatamiMaterials = choice;
  CR.syncOrderCostRequests(d, o, admin.id, now);
});
{
  const d = store.getDb();
  const r = TC.tatamiReadiness(d, order(), `${M}-20`);
  eq([r.ok, r.rows.find((x) => x.key === L1).heri.source, r.rows.find((x) => x.key === L2).heri.source, r.rows.find((x) => x.key === L2).doko.source], [true, "chosen", "typed", "chosen"], "すべて登録済み → 確定できる");
  const plan = C.autoUsage(d, order(), undefined, `${M}-20`, "");
  const part = (k) => plan.usages.find((u) => u.lineKey === k);
  eq([part(`${L1}:heri`)?.materialId, part(`${L2}:doko`)?.materialId], [heriY.id, dokoXG.id], "自動計算は選んだ縁・畳床");
  const reqs = CR.openCostRequests(d);
  eq(reqs.map((x) => [x.kind, x.text, x.uses.map((u) => u.number)]), [["heri", "テスト新縁QQ", ["OR-2031-8001"]]], "原価表にない縁を「原価未設定」の記録に");
  eq(CR.costAlerts(d).count, 1, "本部・管理者に知らせる件数");
}

section("原価表に登録して単価を入れると、知らせが消えて自動で計算する");
const heriQ = mat("TC-HE-Q", "テスト新縁QQ", "heri");
await store.mutate((d) => {
  d.materials.push(heriQ);
  ok(CR.refreshCostRequests(d, admin.id, now) === 0, "単価のない間は対応済みにしない");
  eq(CR.unpricedMaterials(d).map((m) => m.id), [heriQ.id], "単価のない材料は「原価未設定」の一覧の上に");
  C.setMaterialCost(d, { materialId: heriQ.id, unitCost: 400, kind: "standard", validFrom: "2030-01-01" }, admin.id, id("mc"), now);
  eq(CR.refreshCostRequests(d, admin.id, now), 1, "単価を入れたら対応済み (自動)");
});
{
  const d = store.getDb();
  eq([CR.openCostRequests(d).length, CR.costAlerts(d).count], [0, 0], "知らせは 0 件");
  const plan = C.autoUsage(d, order(), undefined, `${M}-20`, "");
  eq(plan.usages.find((u) => u.lineKey === `${L2}:heri`)?.materialId, heriQ.id, "次からは自動で計算");
}

section("読み替え: 書き方の違う縁を原価表の縁として認識する");
await store.mutate((d) => {
  const row = d.settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID);
  if (row) row.value.aliases = [{ from: "ルリ510", to: "るり縁" }];
  else d.settings.push({ id: TA.TATAMI_DEFAULTS_ID, value: { aliases: [{ from: "ルリ510", to: "るり縁" }] }, updatedBy: admin.id, updatedAt: now });
});
eq(CH.resolveHeriText(store.getDb(), "るり510")?.id, heriR.id, "読み替えの言葉 (ひらがなで書いても)");
eq(CH.resolveHeriText(store.getDb(), "るり縁 紺")?.id, heriR.id, "名前を含む文");
eq(CH.resolveHeriText(store.getDb(), "まったく別の縁"), undefined, "当たらない文は決めない");

section("材料の削除: 削除した日までの売上はそのまま・あとの売上には使わない・元に戻せる");
{
  const del = { ...heriY, deletedAt: "2031-06-25T05:00:00.000Z" };
  eq([MU.materialUsableOn(del, "2031-06-25"), MU.materialUsableOn(del, "2031-06-26"), MU.materialUsableOn(del), MU.isLiveMaterial(del)], [true, false, false, false], "削除した日 (日本時間) までは使う・あとは使わない");
  await store.mutate((d) => {
    const o = d.orders.find((x) => x.id === oid);
    o.status = "completed";
    o.salesDate = `${M}-20`;
    o.completedAt = `${M}-20`;
  });
  const before = LG.baseLedger(store.getDb(), `${M}-01`, `${M}-30`).filter((r) => r.source.id.startsWith(`${oid}:`)).reduce((a, r) => a + r.amount, 0);
  ok(before > 0, `売上確定した受注の材料費 ${before}`);
  await store.mutate((d) => { Object.assign(d.materials.find((m) => m.id === heriY.id), { deletedAt: "2031-06-25T05:00:00.000Z", deletedBy: admin.id }); });
  const after = LG.baseLedger(store.getDb(), `${M}-01`, `${M}-30`).filter((r) => r.source.id.startsWith(`${oid}:`)).reduce((a, r) => a + r.amount, 0);
  eq(after, before, "削除より前に売上確定した受注の材料費は変わらない");
  ok(!TA.brandIndex(store.getDb(), "2031-07-01").heri.some((a) => a.material.id === heriY.id), "削除のあとの日付の照合には使わない");
  ok(!CR.unpricedMaterials(store.getDb()).some((m) => m.id === heriY.id), "削除した材料は原価未設定の一覧に出さない");
  await store.mutate((d) => { const m = d.materials.find((x) => x.id === heriY.id); delete m.deletedAt; delete m.deletedBy; });
  ok(TA.brandIndex(store.getDb(), "2031-07-01").heri.some((a) => a.material.id === heriY.id), "元に戻すと、また使う");
}

section("売上の帰属の保存 (内部受注)");
{
  const o2 = { id: "o_tc2", number: "OR-2031-8002", customerId: cust.id, storeId: "tamana", title: "畳", category: "tatami", contractDate: `${M}-01`, salesDate: `${M}-22`, total: 110000, status: "completed", workerIds: [], siteAddress: "", progressNotes: [], createdBy: admin.id, createdAt: now, updatedAt: now };
  let r1, r2, r3;
  await store.mutate((d) => {
    d.orders.push(o2);
    r1 = AS.saveOrderAttribution(d, admin.id, { orderId: o2.id, receivedStoreId: "koshi", workStoreId: "tamana", workKind: "normal", taxCategory: "unset", reason: "合志店で受注・玉名店が施工" }, now, `${M}-25`);
  });
  const d = store.getDb();
  const calc = AT.calcInternalOrder(d, o2, "normal");
  ok(!r1.error && r1.changed && r1.adjustment, "内部受注を計上");
  eq([r1.adjustment.fromStoreId, r1.adjustment.toStoreId, r1.adjustment.amount], ["koshi", "tamana", calc.amount], "依頼元 (合志店) + ・施工店舗 (玉名店) −");
  await store.mutate((d2) => { r2 = AS.saveOrderAttribution(d2, admin.id, { orderId: o2.id, receivedStoreId: "koshi", workStoreId: "tamana", workKind: "normal", taxCategory: "unset", reason: "再実行" }, now, `${M}-25`); });
  ok(!r2.changed && store.getDb().salesAdjustments.filter((a) => a.orderId === o2.id && a.status === "active").length === 1, "同じ内容で保存し直しても何もしない (何度実行しても同じ)");
  await store.mutate((d2) => { r3 = AS.saveOrderAttribution(d2, admin.id, { orderId: o2.id, receivedStoreId: "tamana", workStoreId: "tamana", workKind: "normal", taxCategory: "unset", reason: "取り消し" }, now, `${M}-25`); });
  const sum = store.getDb().salesAdjustments.filter((a) => a.orderId === o2.id).reduce((a, x) => a + x.amount, 0);
  ok(r3.changed && !AT.activeInternalOrder(store.getDb(), o2.id) && sum === 0, "受注店舗 = 施工店舗に戻すと内部受注を取り消す (逆の行で合計 0)");
}

summary();
