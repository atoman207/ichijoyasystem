/**
 * 移行した受注 (売上台帳・販売管理ソフトの明細) の畳の材料原価の自動計算と、決まった原価 (ミニ畳など)・設定の data-fix のテスト
 * お客様の決定 2026-12-05: 11 月から移行した受注も明細で自動計算 (移行した畳原価は使わない)・ミニ畳などは 1 つあたりの原価
 *   node scripts/tests/mgmt/tatami-migrated.test.mjs   (npm run test:mgmt)
 * 1. 移行した明細 1 行の読み方 (床の明細 = 新調・裏返し・畳縁・防虫加工・処分や採寸の費用)
 * 2. 決まった原価 (品名の言葉 × 1 つあたりの原価。新システムの受注も)
 * 3. 自動計算を始める月 (それより前は移行した畳原価・その月からは明細で計算) → 元帳・材料移動の畳原価・店舗別損益
 * 4. 設定の data-fix (task=tatami-defaults: 確認 → apply=1 → 2 回目は何もしない) と画面の保存
 * 5. 原価の行 (人が入れた材料の使用) が優先・月次確定で固定
 * 材料の名前・単価・原価はすべて架空の値 (お客様の原価をリポジトリに書かない)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-tatami-migrated-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "tatami-migrated-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-tatami-migrated",
  CRON_SECRET: "test-cron-tatami-migrated",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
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
async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    await fn();
    return { msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
  return fd;
};

const store = await imp("lib/db/store.ts");
const C = await imp("lib/mgmt/costing.ts");
const TA = await imp("lib/mgmt/tatami-auto.ts");
const TD = await imp("lib/mgmt/tatami-defaults.ts");
const LG = await imp("lib/mgmt/ledger.ts");
const P = await imp("lib/mgmt/pnl.ts");
const FZ = await imp("lib/mgmt/freeze.ts");
const MS = await imp("lib/accountant/material-sheet.ts");
const FACTS = await imp("lib/assistant/facts.ts");
const FL = await imp("lib/field-labels.ts");
const A = await imp("lib/actions/mgmt.ts");

await store.syncDb();
const admin = store.getDb().users.find((u) => u.role === "admin" && u.active !== false);
const now = new Date().toISOString();
let seq = 0;
const nid = (p) => `${p}_tm${++seq}`;
const mat = (code, name, kind, extra = {}) => ({ id: `mat_${code}`, code, name, kind, unit: "枚", itemCategory: "tatami", active: true, createdAt: now, updatedAt: now, ...extra });
const omoteA = mat("TM-OM-A", "あおば", "omote");
const omoteB = mat("TM-OM-B", "ひかり", "omote");
const heriY = mat("TM-HE-Y", "ゆり縁", "heri");
const heriS = mat("TM-HE-S", "星", "heri");
const dokoK = mat("TM-DK-K", "テスト建材床 本間", "doko", { spec: "建材床", thickness: 55, size: "honma" });
const dokoW = mat("TM-DK-W", "テストわら床 本間", "doko", { spec: "わら床", thickness: 55, size: "honma" });
const mite = mat("TM-MITE", "マイトスタット", "sub");
const PRICES = [[omoteA, 3000], [omoteB, 4000], [heriY, 150], [heriS, 300], [dokoK, 3200], [dokoW, 6000], [mite, 250]];
await store.mutate((d) => {
  for (const [m] of PRICES) d.materials.push(m);
  for (const [m, c] of PRICES) C.setMaterialCost(d, { materialId: m.id, unitCost: c, kind: "standard", validFrom: "2030-01-01" }, admin.id, nid("mc"), now);
});
const SUB = 100; // 副資材 (既定のルール 1 枚 100 円)

/* ================================================================== */
section("1. 移行した明細 1 行の読み方");
{
  const idx = TA.brandIndex(store.getDb());
  const info = (name, qty = 6) => {
    const r = TA.ledgerLineInfo(idx, name, qty);
    return typeof r === "object" ? (r.kind === "tatami" ? `tatami:${r.tatami}` : r.kind) : r;
  };
  eq([TA.ledgerItemName("畳 あおば"), TA.ledgerItemName("畳"), TA.ledgerItemName("襖 張替え")], ["あおば", "畳", "襖 張替え"], "品名の頭の「畳」を外して読む");
  eq(info("あおば"), "tatami:omote", "畳表の銘柄だけの行 = 表替え");
  eq(info("ひかり ワラ床"), "tatami:new", "同じ行に床の言葉 = 新調");
  eq(info("裏返し"), "tatami:ura", "裏返し");
  eq([info("畳縁"), info("畳縁 星")], ["heri", "heri"], "「畳縁」は縁の行 (銘柄がなくても)");
  eq([info("防虫加工"), info("防虫マイトスタット敷き込み")], ["mite", "mite"], "防虫加工 = マイトスタット");
  eq([info("建材床"), info("古床処分")], ["doko", "doko_fee"], "床だけの行 = 新調の印 (処分の費用は材料なし)");
  eq([info("床下収納部屋 採寸費", 1), info("畳乾燥(畳とセット)")], ["none", "none"], "床下・採寸費・乾燥は材料を使わない");
  eq(info("和紙表"), "unknown", "材料マスタにない畳表は分からない (要確認の一覧)");
  eq(info("あおば", 0), "none", "数量 0 は数えない");
}

/* ================================================================== */
section("2. 移行した明細の計算 (材料構成なし・既定の縁なし)");
const DATE = "2031-08-01";
const LL = (key, product, qty, itemCategory = "tatami") => ({ key, label: product, qty, itemCategory, ledger: true });
const plan = (lines) => C.planUsage(store.getDb(), lines, DATE, {}, {});
const part = (r, key) => r.usages.find((u) => u.lineKey === key);
{
  const a = plan([LL("i0", "畳 あおば", 6), LL("i1", "畳 畳縁", 6), LL("i2", "畳 防虫加工", 6)]);
  eq([part(a, "i0:omote").amount, part(a, "i0:sub").amount, part(a, "i2:mite").amount], [18000, 6 * SUB, 1500], "表替え: 畳表 3,000 × 6・副資材・マイトスタット 250 × 6");
  ok(part(a, "i1:heri")?.needsReview && part(a, "i0:heri") === undefined, "「畳縁」の行は縁 (既定の縁がなければ要確認)・畳の行では縁を数えない");
  eq(part(a, "i0:doko"), undefined, "床の明細がなければ表替え (畳床なし)");

  const b = plan([LL("i0", "畳 ひかり", 4), LL("i1", "畳 建材床", 4), LL("i2", "畳 畳縁 星", 4)]);
  const dk = part(b, "i0:doko");
  eq([part(b, "i0:omote").amount, dk?.materialId, dk?.amount, part(b, "i2:heri").amount], [16000, dokoK.id, 12800, 1200], "床の明細のある受注は新調: 畳表 + 畳床 (床の明細の「建材」) + 縁の行の銘柄");
  eq(b.usages.filter((u) => u.lineKey.startsWith("i1:")).length, 0, "床だけの行そのものは材料なし (二重にしない)");

  const c = plan([LL("i0", "畳 あおば", 3), LL("i1", "畳 古床処分", 3)]);
  ok(part(c, "i0:doko") && c.usages.every((u) => !u.lineKey.startsWith("i1:")), "「古床処分」のある受注も新調 (処分の行は材料なし)");

  const d = plan([LL("i0", "畳 あおば", 6), LL("i1", "畳 ひかり ワラ床", 6)]);
  eq([part(d, "i0:doko"), part(d, "i1:doko")?.materialId], [undefined, dokoW.id], "床が銘柄と同じ行なら、その行だけ新調 (ほかの行は表替えのまま)");

  const e = plan([LL("i0", "畳 裏返し", 6), LL("i1", "畳 畳縁", 6)]);
  eq([part(e, "i0:omote"), part(e, "i0:sub").amount, Boolean(part(e, "i1:heri"))], [undefined, 6 * SUB, true], "裏返し = 縁 + 副資材 (畳表なし)");

  eq(plan([LL("i0", "畳 和紙表", 4)]).unmatched.length, 1, "分からない畳表は要確認の一覧");
  const f = plan([LL("i0", "畳 床下収納部屋 採寸費", 1), LL("i1", "畳 畳乾燥(畳とセット)", 6)]);
  eq([f.usages.length, f.unmatched.length], [0, 0], "採寸費・乾燥だけの受注は材料なし (要確認にもしない)");
  eq(plan([LL("i0", "畳 建材床", 2)]).unmatched.length, 1, "床だけで畳の行がない受注は分からない (要確認)");
}

/* ================================================================== */
section("3. 決まった原価 (ミニ畳など)");
{
  const p = TA.parseFixedCosts("ミニ畳 = 700\nコースター=80\n# メモ\nおかしい行\n畳 = -1");
  eq([p.fixed.map((f) => [f.word, f.unitCost]), p.bad.length], [[["ミニ畳", 700], ["コースター", 80]], 2], "1 行に「言葉 = 原価」・# はメモ・読めない行と負の原価は誤り");
  eq(TA.findFixedCost([{ word: "畳", unitCost: 1 }, { word: "ミニ畳", unitCost: 700 }], "ミニ畳 体験")?.word, "ミニ畳", "一番長い言葉で決める");
  ok(!C.costingReady({ boms: [], materials: [], materialCosts: [], settings: [] }) && C.costingReady({ boms: [], materials: [], materialCosts: [], settings: [{ id: TA.TATAMI_DEFAULTS_ID, value: { fixed: [{ word: "ミニ畳", unitCost: 1 }] } }] }), "材料の単価がなくても決まった原価があれば計算する");
  const fromJson = (fixed) => TD.tatamiDefaultsPatchFromJson({ materials: [] }, { fixed });
  eq([fromJson(["ミニ畳 = 700", "コースター = 80"]).patch.fixed, fromJson([{ word: "ミニ畳", unitCost: 700 }]).patch.fixed?.length, fromJson("ミニ畳 = 700").errors], [[{ word: "ミニ畳", unitCost: 700 }, { word: "コースター", unitCost: 80 }], 1, []], "data-fix の fixed は 文の配列・{ word, unitCost } の配列・文 のどれでも");
  await store.mutate((d) => TD.saveTatamiDefaults(d, { fixed: p.fixed }, admin.id, now));
  const r = plan([LL("i0", "自社商品&小売 ミニ畳", 3, "own"), LL("i1", "畳 コースター", 5)]);
  eq([part(r, "i0:fixed")?.amount, part(r, "i0:fixed")?.itemCategory, part(r, "i1:fixed")?.amount], [2100, "tatami", 400], "数量 × 原価を畳の材料費に (自社商品の明細でも)");
  const n = C.planUsage(store.getDb(), [{ key: "q1", label: "ミニ畳 体験", name: "ミニ畳 体験", qty: 2, unit: "個", itemCategory: "other" }], DATE, {}, {});
  eq(part(n, "q1:fixed")?.amount, 1400, "新システムの見積の明細も同じ");
}

/* ================================================================== */
section("4. 自動計算を始める月 → 元帳・材料移動の畳原価・店舗別損益");
const M = "2031-08";
const cust = { id: nid("cust"), code: "C-TM1", name: "架空 畳子", kana: "カクウ タタミコ", type: "individual", phone: "", postalCode: "", address: "熊本県合志市テスト町1", storeId: "koshi", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
const memo = (body) => [{ id: nid("pn"), at: now, by: admin.id, body: `売上台帳より取込\n明細 (税込): ${body}` }];
const mig = (id, storeId, salesDate, body, extra = {}) => ({ id, number: `OR-2031-${id}`, customerId: cust.id, storeId, title: "畳", category: "tatami", contractDate: salesDate, salesDate, total: 50000, status: "paid", workerIds: [], siteAddress: "", progressNotes: memo(body), source: "import", createdBy: admin.id, createdAt: now, updatedAt: now, ...extra });
const O0 = mig("o_tm0", "koshi", "2031-07-25", "畳 あおば 6×¥8,800=¥52,800", { tatamiCost: 5000 });
const O1 = mig("o_tm1", "koshi", `${M}-05`, "畳 あおば 6×¥8,800=¥52,800 / 畳 畳縁 6×¥0=¥0 / 畳 防虫加工 6×¥1,100=¥6,600", { tatamiCost: 9999 });
const O2 = mig("o_tm2", "chuo", `${M}-10`, "畳 ひかり 4×¥11,000=¥44,000 / 畳 建材床 4×¥5,500=¥22,000 / 畳 畳縁 星 4×¥0=¥0");
const O3 = mig("o_tm3", "koshi", `${M}-12`, "畳 裏返し 6×¥4,400=¥26,400 / 畳 畳縁 6×¥0=¥0");
const O4 = mig("o_tm4", "koshi", `${M}-20`, "自社商品&小売 ミニ畳 3×¥2,200=¥6,600 / 畳 和紙表 4×¥9,900=¥39,600");
const Q5 = { id: "q_tm5", number: "QT-2031-TM5", version: 1, customerId: cust.id, storeId: "koshi", title: "ミニ畳 体験", category: "other", items: [{ id: "q_tm5_1", name: "ミニ畳 体験", spec: "", qty: 2, unit: "個", unitPrice: 3000, amount: 6000 }], subtotal: 6000, discount: 0, tax: 600, total: 6600, status: "accepted", validUntil: `${M}-30`, createdBy: admin.id, source: "manual", orderId: "o_tm5", createdAt: now, updatedAt: now };
const O5 = { id: "o_tm5", number: "OR-2031-TM5", customerId: cust.id, storeId: "koshi", title: "ミニ畳 体験", category: "other", contractDate: `${M}-01`, salesDate: `${M}-22`, total: 6600, status: "completed", workerIds: [], siteAddress: "", progressNotes: [], createdBy: admin.id, createdAt: now, updatedAt: now, quoteId: Q5.id };
await store.mutate((d) => {
  d.customers.push(cust);
  d.quotes.push(Q5);
  for (const o of [O0, O1, O2, O3, O4, O5]) d.orders.push(o);
});
const route = await imp("app/api/cron/data-fix/route.ts");
const call = (qs, body) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=tatami-defaults${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-tatami-migrated", "content-type": "application/json" }, body: JSON.stringify(body) }));
const ledgerOf = (month, o) => LG.baseLedger(store.getDb(), `${month}-01`, `${month}-31`).filter((r) => r.metric === "material" && (r.source.id === o.id || r.source.id.startsWith(`${o.id}:`) || (r.source.kind === "usage" && r.source.label.includes(o.number))));
const sum = (rows) => rows.reduce((a, r) => a + r.amount, 0);
const blocks = () => Object.fromEntries(MS.materialBlocks(store.getDb(), M, () => true).map((b) => [b.store.id, b.tatami.auto]));
{
  eq(TA.migratedFromOf(TA.tatamiCostDefaults(store.getDb())), "2026-11", "既定は 2026-11 から");
  ok(TA.autoCostsOrder({}, O0) && !TA.usesLegacyTatamiCost({}, O0), "既定では 2031 年の移行した受注は自動計算 (移行した畳原価を使わない)");
  let j = await (await call("", { migratedFrom: M })).json();
  eq([j.applied, j.changes.map((c) => [c.field, c.before, c.after])], [false, [["migratedFrom", "2026-11", M]]], "data-fix の確認: 変わる項目");
  ok(store.getDb().settings.find((s) => s.id === TA.TATAMI_DEFAULTS_ID).value.migratedFrom === undefined, "確認では書き込まない");
  j = await (await call("&apply=1", { migratedFrom: M })).json();
  eq(j.applied, true, "data-fix の apply=1 で保存");
  const d = TA.tatamiCostDefaults(store.getDb());
  ok(!TA.autoCostsOrder(d, O0) && TA.usesLegacyTatamiCost(d, O0) && TA.autoCostsOrder(d, O1) && !TA.usesLegacyTatamiCost(d, O1), "始める月より前は移行した畳原価、その月からは自動計算");
  ok(TA.autoCostsOrder(d, O5), "新システムの受注はいつも自動計算");

  const r0 = ledgerOf("2031-07", O0);
  eq(r0.map((r) => [r.source.kind, r.amount]), [["tatami_cost", 5000]], "前の月: 売上台帳の畳原価のまま (今の単価で書き換えない)");
  const r1 = ledgerOf(M, O1);
  ok(r1.every((r) => r.source.kind === "usage_auto") && !r1.some((r) => r.amount === 9999), "始める月から: 売上台帳の畳原価 (9,999) を使わず明細で計算");
  eq(sum(r1), 18000 + 6 * SUB + 1500, "受注 1 = 畳表 + 副資材 + マイトスタット (縁は既定がないので要確認の 0 円の行)");
  ok(r1.some((r) => r.amount === 0 && /要確認/.test(r.source.label)), "決まらない縁は要確認の行で残す");
  eq(sum(ledgerOf(M, O2)), 16000 + 12800 + 1200 + 4 * SUB, "受注 2 (新調) = 畳表 + 畳床 + 縁 + 副資材");
  ok(ledgerOf(M, O2).every((r) => r.storeId === "chuo" && r.date === `${M}-10`), "施工店舗に売上日で計上");
  eq(sum(ledgerOf(M, O4)), 2100, "受注 4 = ミニ畳の決まった原価 (分からない畳表は 0 円の要確認)");
  eq(sum(ledgerOf(M, O5)), 1400, "新システムの受注の決まった原価");
  eq(blocks(), { ...blocks(), koshi: 20100 + 6 * SUB + 2100 + 1400, chuo: 30400 }, "材料移動の資料の畳原価 (合志店・中央店)");
  const pnl = P.storePnl(store.getDb(), `${M}-01`, `${M}-31`);
  eq(pnl.stores.find((s) => s.storeId === "chuo").material, 30400, "店舗別損益の材料費にも入る");

  const facts = FACTS.salesFacts(store.getDb()).byId;
  const words = C.unresolvedTatamiWords(store.getDb(), `${M}-01`, 30, (id) => facts.get(id));
  ok(words.some((w) => w.label === "畳 和紙表" && w.orders.some((o) => o.id === O4.id)), "決まらない明細の一覧に移行した受注の明細も出る");
  ok(!C.unresolvedTatamiWords(store.getDb(), `${M}-01`, 30).some((w) => w.orders.some((o) => o.id === O4.id)), "明細 (facts) を渡さなければ移行した受注は入れない");
}

/* ================================================================== */
section("5. 設定の data-fix (既定の縁・畳床を名前で・確認の数字・2 回目は何もしない)");
{
  const body = { heriId: "ゆり縁", dokoId: "テストわら床 本間", aliases: [{ from: "わし表", to: "あおば" }] };
  let j = await (await call("", body)).json();
  const st = Object.fromEntries(j.preview.stores.map((s) => [s.storeId, [s.before, s.after]]));
  eq([j.month, st.koshi, st.chuo], [M, [24200, 24200 + 900 + 900], [30400, 30400]], "確認: 店舗ごとの畳原価の 今 → 変えたあと (縁の既定で受注 1・3 の縁 150 × 6)");
  eq([j.preview.status.before.byOrigin.migrated, j.preview.status.after.byOrigin.migrated].map((b) => [b.full, b.partial]), [[1, 3], [3, 1]], "確認: 移行した受注の計算の状態 (すべて決まった / 一部。縁の既定で 3 件がすべて決まる)");
  eq(j.preview.status.after.byOrigin.system.full, 1, "新システムの受注 (ミニ畳) も数える");
  eq(j.changes.map((c) => c.field), ["heriId", "dokoId", "aliases"], "変わる項目 (名前で残す)");
  j = await (await call("&apply=1", body)).json();
  ok(j.applied && store.getDb().auditLogs.some((a) => a.entityId === TA.TATAMI_DEFAULTS_ID && a.changes?.some((c) => c.field === "heriId" && c.after === "ゆり縁")), "apply=1 で保存・変更履歴");
  eq(blocks().koshi, 26000, "保存のあとの合志店の畳原価");
  const audits = store.getDb().auditLogs.filter((a) => a.entityId === TA.TATAMI_DEFAULTS_ID).length;
  j = await (await call("&apply=1", body)).json();
  eq([j.applied, j.changes.length, store.getDb().auditLogs.filter((a) => a.entityId === TA.TATAMI_DEFAULTS_ID).length], [false, 0, audits], "2 回目は何もしない (変更履歴も増えない)");
  j = await (await call("&apply=1", { heriId: "ないもの", migratedFrom: "2031-13" })).json();
  ok(!j.applied && j.errors.length === 2 && TA.tatamiCostDefaults(store.getDb()).heriId === heriY.id, `誤りがあれば書かない (${j.errors.join(" / ")})`);
  j = await (await call("&apply=1", { aliases: "わし表 = ないもの" })).json();
  ok(!j.applied && /材料マスタにありません/.test(j.errors.join("")), "読み替えの行き先が材料マスタにない");
  j = await (await call("&month=2031-07", {})).json();
  eq([j.month, j.preview.total.before], ["2031-07", 5000], "month で確認する月を選べる (前の月は移行した畳原価)");
  eq((await call("", [1])).status, 400, "読めない本文は断る");
}

/* ================================================================== */
section("6. 画面の保存 (管理会計 → 材料・単価の「畳の材料原価の自動計算」)");
{
  const base = { heriId: heriY.id, dokoId: dokoW.id, aliases: "わし表 = あおば", migratedFrom: M };
  let r = await act(admin, () => A.saveTatamiCostDefaults(form({ ...base, fixed: "ミニ畳 = 700\nコースター = 80" })));
  ok(r.msg && /変わっていません/.test(r.msg), `同じ内容なら変えない (${r.msg})`);
  r = await act(admin, () => A.saveTatamiCostDefaults(form({ ...base, fixed: "ミニ畳 = 700\nおかしい" })));
  ok(r.err && /決まった原価/.test(r.err), "読めない決まった原価は断る");
  r = await act(admin, () => A.saveTatamiCostDefaults(form({ ...base, fixed: "ミニ畳 = 700", migratedFrom: "2031-8" })));
  ok(r.err && /2026-11/.test(r.err), "月の形の誤りは断る");
  r = await act(admin, () => A.saveTatamiCostDefaults(form({ ...base, fixed: "ミニ畳 = 750\nコースター = 80" })));
  ok(r.msg && /決まった原価 2 件/.test(r.msg) && TA.tatamiCostDefaults(store.getDb()).fixed[0].unitCost === 750, "決まった原価を変える");
  r = await act(admin, () => A.saveTatamiCostDefaults(form({ heriId: heriY.id, dokoId: dokoW.id })));
  ok(TA.tatamiCostDefaults(store.getDb()).fixed?.length === 2 && TA.tatamiCostDefaults(store.getDb()).migratedFrom === M, "欄のない以前の画面から送っても決まった原価・始める月は今のまま");
  eq([FL.fieldLabel("setting", "fixed"), FL.fieldLabel("setting", "migratedFrom")], ["決まった原価 (畳の材料原価)", "移行した受注を自動計算にする月 (畳の材料原価)"], "変更履歴の項目名");
  await act(admin, () => A.saveTatamiCostDefaults(form({ ...base, fixed: "ミニ畳 = 700\nコースター = 80" })));
}

/* ================================================================== */
section("7. 原価の行が優先・月次確定で固定");
{
  await store.mutate((d) => {
    const o = d.orders.find((x) => x.id === O3.id);
    C.recordUsages(d, o, "koshi", "actual", [{ lineKey: "x", materialKind: "sub", itemCategory: "tatami", qty: 1, unitCost: 1234, amount: 1234, productLabel: "手で入れた材料" }], { userId: admin.id, now, date: o.salesDate, source: "manual", makeId: () => nid("mu") });
  });
  const r3 = ledgerOf(M, O3);
  eq([r3.map((r) => r.source.kind), sum(r3)], [["usage"], 1234], "人が入れた材料の使用があれば自動計算しない");
  const before = blocks();
  eq(before.koshi, 26000 - (900 + 6 * SUB) + 1234, "材料移動の畳原価もその額");
  let fz;
  await store.mutate((d) => {
    fz = FZ.freezeMonth(d, M, { userId: admin.id, now, makeId: () => nid("mu") });
    d.periodCloses.push({ id: M, month: M, status: "closed", history: [{ action: "close", by: admin.id, at: now }], updatedAt: now });
  });
  eq(fz.orders, 4, "確定のときに自動計算の受注 (移行した受注 3 件 + 新システム 1 件) を原価の行として保存 (人が入れた受注は除く)");
  await store.mutate((d) => {
    C.setMaterialCost(d, { materialId: omoteA.id, unitCost: 9000, kind: "standard", validFrom: `${M}-01` }, admin.id, nid("mc"), now);
    TD.saveTatamiDefaults(d, { fixed: [{ word: "ミニ畳", unitCost: 5 }] }, admin.id, now);
  });
  eq(blocks(), before, "確定した月の畳原価は単価・決まった原価を変えても変わらない");
  let fz0;
  await store.mutate((d) => {
    fz0 = FZ.freezeMonth(d, "2031-07", { userId: admin.id, now, makeId: () => nid("mu") });
  });
  eq([fz0.orders, sum(ledgerOf("2031-07", O0))], [0, 5000], "前の月 (移行した畳原価) は確定でも原価の行を作らない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
