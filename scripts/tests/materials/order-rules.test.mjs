// 実行: npm run test:materials (または node scripts/tests/materials/order-rules.test.mjs)
// 発注の決まり (お客様のご回答 2026-12-08「■3」): ② 現場名「〇〇邸」・③ 納品先のきまり・④ 材料発注から複数の案件をまとめた発注書・
// ⑤ 店舗ごとの在庫品一覧・⑥ 商品ごとの発注単位と発注先の学習
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-order-rules-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "order-rules-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-order-rules",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];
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
    return { msg: null, err: null, url: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), url: u.pathname };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else if (v !== undefined && v !== null) fd.set(k, String(v));
  }
  return fd;
};

const store = await imp("lib/db/store.ts");
const P = await imp("lib/material-orders/plan.ts");
const ST = await imp("lib/material-orders/stock-list.ts");
const OM = await imp("lib/material-orders/order-memory.ts");
const D = await imp("lib/purchase-delivery.ts");
const A = await imp("lib/actions/material-orders.ts");
const R = await imp("lib/actions/order-rules.ts");
const PA = await imp("lib/actions/purchase-orders.ts");
const LINK = await imp("lib/material-orders/po-link.ts");
const PO = await imp("lib/purchase-orders.ts");
const PERM = await imp("lib/auth/permissions.ts");
const db = () => store.getDb();
const today = new Date().toISOString().slice(0, 10);

const staff = db().users.find((u) => u.active && u.role === "store_staff");
const S = staff.storeId;
const otherStore = db().stores.find((s) => s.id !== S && s.kind !== "hq").id;
const staffOther = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === otherStore);
const manager = db().users.find((u) => u.active && u.role === "store_manager");
const now = new Date().toISOString();
const quote = (id, cust, items) => ({ id, number: `Q-2031-${id}`, version: 1, customerId: cust, storeId: S, title: "架空の工事", category: "fusuma", items, subtotal: 0, discount: 0, tax: 0, total: 0, taxIncluded: true, status: "accepted", createdBy: staff.id, createdAt: now, updatedAt: now, orderId: `o_${id}` });
const order = (id, cust, site) => ({ id: `o_${id}`, number: `O-2031-${id}`, quoteId: id, customerId: cust, storeId: S, title: "架空の工事", category: "fusuma", contractDate: today, total: 0, status: "scheduled", workerIds: [], siteAddress: site, progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now });
await store.mutate((x) => {
  x.customers.push({ id: "c_or1", code: "C-99981", name: "架空 一郎", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町1-1", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.customers.push({ id: "c_or2", code: "C-99982", name: "架空 次郎", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町2-2", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.customers.push({ id: "c_or3", code: "C-99983", name: "架空工務店株式会社", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町3-3", storeId: S, type: "corporate", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.quotes.push(
    quote("q_or1", "c_or1", [
      { id: "a1", name: "襖", spec: "両面 のぞみ177", qty: 2, unit: "枚", unitPrice: 5000, amount: 10000 },
      { id: "a2", name: "襖", spec: "引手 S-186", qty: 4, unit: "個", unitPrice: 300, amount: 1200 },
      { id: "a3", name: "障子 張替え", qty: 3, unit: "枚", unitPrice: 2000, amount: 6000 },
      { id: "a4", name: "網戸 張替え", qty: 2, unit: "枚", unitPrice: 2500, amount: 5000 },
      { id: "a5", name: "オーダーカーテン", spec: "FT-1234 遮光", qty: 2, unit: "窓", unitPrice: 30000, amount: 60000 },
      { id: "a6", name: "カーテンレール 取付", qty: 2, unit: "本", unitPrice: 5000, amount: 10000 },
      { id: "a7", name: "襖 張替 のぞみ160 引手込み", qty: 1, unit: "枚", unitPrice: 5000, amount: 5000 },
    ]),
  );
  x.orders.push(order("q_or1", "c_or1", "熊本県架空市架空町1-1"));
  x.quotes.push(quote("q_or2", "c_or2", [{ id: "b1", name: "襖", spec: "片面 のぞみ177", qty: 3, unit: "枚", unitPrice: 5000, amount: 15000 }]));
  x.orders.push(order("q_or2", "c_or2", ""));
  x.quotes.push(quote("q_or3", "c_or3", [{ id: "d1", name: "サッシ工事 材工一式", qty: 1, unit: "式", unitPrice: 100000, amount: 100000 }]));
  x.orders.push(order("q_or3", "c_or3", "熊本県架空市架空町3-3"));
  x.suppliers.push({ id: "sup_sato", name: "架空 佐藤商店", kind: "supplier", fax: "0961112222", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_tsubomi", name: "つぼみ内装", kind: "partner", fax: "0963334444", postalCode: "861-0000", address: "熊本県架空市内装町5", active: true, createdAt: now, updatedAt: now });
  x.materialOrders = [];
});

section("② 発注書の現場名は「〇〇邸」(名字だけ。法人は名前のまま)");
{
  const o1 = db().orders.find((o) => o.id === "o_q_or1");
  const o3 = db().orders.find((o) => o.id === "o_q_or3");
  eq(PO.siteLabel(db(), o1, false), "架空邸", "個人のお客様 = 名字 + 邸");
  ok(PO.siteLabel(db(), o1, true).startsWith("架空邸　架空 一郎 様　熊本県架空市架空町1-1"), "お客様の情報を載せるときも現場名は「〇〇邸」+ 氏名・住所");
  eq(PO.siteLabel(db(), o3, false), "架空工務店株式会社", "法人のお客様は名前のまま");
}

section("⑤ 店舗ごとの在庫品一覧 (障子紙・網戸の網・引手を出し、一覧にある材料は在庫使用)");
{
  const auto = P.autoMaterials({ id: "o_q_or1" }, db().quotes.find((q) => q.id === "q_or1"));
  eq(
    auto.map((a) => [a.category, a.name, a.code ?? "", a.qtyAuto]),
    [
      ["fusuma", "襖紙 のぞみ", "のぞみ177", 4],
      ["hikite", "引手 S-186", "S-186", 4],
      ["shoji", "障子紙", "", 3],
      ["amido", "網戸の網", "", 2],
      ["curtain", "オーダーカーテン", "FT-1234", 2],
      ["curtain", "カーテンレール 取付", "", 2],
      ["fusuma", "襖紙 のぞみ", "のぞみ160", 1],
    ],
    "障子紙 (障子の枚数)・網戸の網・引手 (品番) も出す。「引手込み」の襖は襖紙だけ",
  );
  const rows = P.materialRows(db(), today, { orderIds: ["o_q_or1"] });
  eq(rows.filter((r) => r.status === "stock").map((r) => [r.category, r.stockItem]), [["hikite", "引手"], ["shoji", "障子紙"], ["amido", "網戸の網"]], "まだ保存していない店舗は既定の一覧 (障子紙・網戸の網・引手) で在庫使用");
  ok(!rows.some((r) => r.category === "fusuma" && r.stockItem), "襖紙の「引手込み」は引手の在庫品に当てない (区分が違う)");
  // 店舗の一覧: 引手は S-186 だけ在庫、のぞみ177 は在庫
  const items = ST.parseStockText("品目名\t区分\n引手 S-186\t引手\tブロンズ\nのぞみ177\n障子紙\n網戸の網\n引手 S-186\t引手", (() => { let n = 0; return () => `t${++n}`; })());
  eq(items.map((i) => [i.name, i.category ?? "", i.note ?? ""]), [["引手 S-186", "hikite", "ブロンズ"], ["のぞみ177", "fusuma", ""], ["障子紙", "shoji", ""], ["網戸の網", "amido", ""]], "貼り付け: 見出しを外し・区分を読み (なければ推し量る)・同じ品目は 1 つ");
  const r1 = await act(staff, () => R.saveStockList(form({ storeId: S, items: JSON.stringify(items) })));
  ok(/在庫品一覧を保存/.test(r1.msg ?? ""), `自店舗の一覧を保存 (${r1.msg ?? r1.err})`);
  const r2 = await act(staffOther, () => R.saveStockList(form({ storeId: S, items: "[]" })));
  ok(Boolean(r2.err), "ほかの店舗の店舗スタッフはその店舗の一覧を変えられない");
  ok(PERM.canEditStockList(manager, S) && PERM.canEditStockList(manager, otherStore), "店長は全店舗の一覧を変えられる");
  const after = P.materialRows(db(), today, { orderIds: ["o_q_or1"] });
  eq(after.find((r) => r.key === "auto:o_q_or1:a1:0")?.status, "stock", "一覧の「のぞみ177」→ 襖紙 のぞみ177 は在庫使用");
  eq(after.find((r) => r.key === "auto:o_q_or1:a7:0")?.status, "unordered", "のぞみ160 は一覧にないので未発注");
  eq(after.find((r) => r.key === "auto:o_q_or1:a2:0")?.stockItem, "引手 S-186", "引手 S-186 は一覧の「引手 S-186」で在庫使用");
  ok(!after.some((r) => r.urgent && r.status === "stock"), "在庫使用は「急ぎ」にしない");
  // 在庫がなくなったら発注の対象に戻す
  const r3 = await act(staff, () => A.setMaterialStatus(form({ key: "auto:o_q_or1:a2:0", status: "unordered", returnTo: "/material-orders" })));
  ok(/未発注/.test(r3.msg ?? ""), `「在庫がないので発注する」= 未発注 (${r3.msg ?? r3.err})`);
  eq(P.materialRows(db(), today, { orderIds: ["o_q_or1"] }).find((r) => r.key === "auto:o_q_or1:a2:0")?.status, "unordered", "保存した行は一覧より優先 (未発注のまま)");
  // 別の店舗はまだ既定の一覧
  eq(ST.stockListOf(db(), otherStore).saved, false, "ほかの店舗は既定の一覧のまま");
}

section("③ 納品先のきまり (基本は発注した店舗・カーテンの生地はつぼみ内装・材工一式は納品なし)");
{
  const rules = D.readDeliveryRules(db()).rules;
  const ctx = { store: { place: "合志店", address: "熊本県合志市1" }, sites: [{ number: "O-1", address: "熊本県架空市架空町1-1" }], addressOfName: D.supplierAddressLookup(db()) };
  const curtain = D.deliveryFor(rules, "sup_sato", [{ name: "オーダーカーテン", code: "FT-1234" }], ctx);
  eq([curtain.mode, curtain.place, curtain.address], ["place", "つぼみ内装", "〒861-0000 熊本県架空市内装町5"], "カーテンの生地 → つぼみ内装 (住所は仕入先の登録から。仕入先に関係なく)");
  eq(D.deliveryFor(rules, "sup_sato", [{ name: "カーテンレール 取付" }], ctx).mode, "store", "カーテンレールは店舗");
  eq(D.deliveryFor(rules, "sup_sato", [{ name: "サッシ工事 材工一式" }], ctx).place, D.NO_DELIVERY_PLACE, "材工一式 → 納品なし");
  eq(D.deliveryFor(rules, "sup_sato", [{ name: "フローリング材" }], ctx).place, "合志店", "どれにも当たらない → 発注した店舗");
  const siteRule = [{ id: "r1", label: "材木は現場", words: "", supplierId: "sup_sato", mode: "site" }];
  eq(D.deliveryFor(siteRule, "sup_sato", [{ name: "フローリング材" }], ctx).place, "現場入れ (O-1)", "仕入先のきまり (現場入れ・案件 1 つ)");
  ok(/2 つ以上/.test(D.deliveryFor(siteRule, "sup_sato", [{ name: "x" }], { ...ctx, sites: [...ctx.sites, { number: "O-2", address: "y" }] }).reason), "案件が 2 つ以上なら現場直送にせず店舗 (理由つき)");
  const r1 = await act(staff, () => R.saveDeliveryRules(form({ rules: JSON.stringify(rules) })));
  ok(Boolean(r1.err), "店舗スタッフはきまりを変えられない");
  const r2 = await act(manager, () => R.saveDeliveryRules(form({ rules: JSON.stringify([...rules, { id: "r9", label: "", words: "", mode: "site" }]) })));
  ok(Boolean(r2.err), "言葉も仕入先もないきまりは断る");
  const r3 = await act(manager, () => R.saveDeliveryRules(form({ rules: JSON.stringify(rules) })));
  ok(!r3.err && D.readDeliveryRules(db()).saved, `店長は保存できる (${r3.msg ?? r3.err})`);
}

section("④ 材料発注から発注書 (複数の案件を 1 枚に・明細ごとに案件・納品先ごとに分ける)");
{
  const keys = ["auto:o_q_or1:a7:0", "auto:o_q_or2:b1:0", "auto:o_q_or1:a5:0", "auto:o_q_or1:a2:0"];
  const plan = [
    { key: keys[0], supplierId: "sup_sato", qty: "1", unit: "枚", delivery: "store" },
    { key: keys[1], supplierId: "sup_sato", qty: "3", unit: "枚", delivery: "store" },
    { key: keys[2], supplierId: "sup_sato", qty: "2", unit: "窓", delivery: `place:default-curtain` },
    { key: keys[3], supplierId: "sup_sato", qty: "4", unit: "個", delivery: "site" },
  ];
  const before = db().purchaseOrders.length;
  const r = await act(staff, () => A.createPurchaseOrdersFromMaterials(form({ plan: JSON.stringify(plan), key: keys, returnTo: "/material-orders" })));
  ok(/3 枚/.test(r.msg ?? ""), `発注書を 3 枚 (店舗入れ / つぼみ内装 / 現場入れ) (${r.msg ?? r.err})`);
  const pos = db().purchaseOrders.slice(before);
  const storePo = pos.find((p) => p.lines.length === 2);
  eq(storePo && [storePo.status, storePo.supplierId, storePo.storeId, storePo.orderIds.sort(), storePo.lines.map((l) => [l.orderNumber, l.code, l.qty, l.materialKey])], ["draft", "sup_sato", S, ["o_q_or1", "o_q_or2"], [["O-2031-q_or1", "のぞみ160", 1, keys[0]], ["O-2031-q_or2", "のぞみ177", 3, keys[1]]]], "2 つの案件を 1 枚に (明細ごとに受注番号と材料の印)");
  eq(pos.map((p) => p.deliveryPlace).sort(), [db().stores.find((s) => s.id === S).name, "つぼみ内装", "現場入れ 架空邸 (O-2031-q_or1)"].sort(), "納品先ごとに別の発注書");
  const rows = P.materialRows(db(), today, { orderIds: ["o_q_or1", "o_q_or2"] });
  const r0 = rows.find((x) => x.key === keys[0]);
  eq([r0?.status, r0?.purchaseOrders.length, r0?.supplierName], ["unordered", 1, "架空 佐藤商店"], "作っただけ (下書き) では未発注のまま・発注書へのつながりと発注先");
  const again = await act(staff, () => A.createPurchaseOrdersFromMaterials(form({ plan: JSON.stringify([plan[0]]), key: [keys[0]], returnTo: "/material-orders" })));
  ok(/すでに発注書/.test(again.err ?? ""), "同じ材料を 2 枚目の発注書に入れない");
  const noSup = await act(staff, () => A.createPurchaseOrdersFromMaterials(form({ plan: JSON.stringify([{ ...plan[0], key: "auto:o_q_or1:a6:0", supplierId: "" }]), key: ["auto:o_q_or1:a6:0"], returnTo: "/material-orders" })));
  ok(/仕入先/.test(noSup.err ?? ""), "仕入先がなければ作らない");
  // 発行で単位と発注先を覚える (下書きは覚えない)
  ok(!Object.keys(OM.readOrderMemory(db())).length, "下書きでは覚えない");
  const iss = await act(staff, () => PA.issuePurchaseOrder(storePo.id));
  ok(!iss.err, `発行 (${iss.msg ?? iss.err})`);
  const mem = OM.memoryOf(OM.readOrderMemory(db()), { code: "のぞみ177", name: "襖紙 のぞみ" });
  eq([mem?.unit, mem?.supplierId, mem?.lastQty, mem?.count], ["枚", "sup_sato", 3, 1], "⑥ 発行した明細から 単位・発注先・数量を覚える");
  // 送ったら発注済み
  await store.mutate((x) => {
    const p = x.purchaseOrders.find((q) => q.id === storePo.id);
    p.status = "sent";
    p.sentAt = new Date().toISOString();
    LINK.onPurchaseOrderSent(x, p, staff.id, p.sentAt);
  });
  const sent = P.materialRows(db(), today, { orderIds: ["o_q_or1", "o_q_or2"] }).filter((x) => x.key === keys[0] || x.key === keys[1]);
  eq(sent.map((x) => [x.status, x.orderedBy]), [["ordered", staff.id], ["ordered", staff.id]], "発注書を送ると材料は「発注済み」(発注者 = 送った人)");
  eq(OM.memoryOf(OM.readOrderMemory(db()), { code: "のぞみ177", name: "" })?.count, 1, "同じ発注書の送信で回数を重ねない");
  // 取り消すと未発注に戻る
  const c = await act(staff, () => PA.cancelPurchaseOrder(storePo.id, form({ reason: "数量の誤り" })));
  ok(/2 件を未発注に戻しました/.test(c.msg ?? ""), `取り消すと材料を未発注に戻す (${c.msg ?? c.err})`);
  eq(P.materialRows(db(), today, { orderIds: ["o_q_or2"] }).find((x) => x.key === keys[1])?.status, "unordered", "未発注に戻った");
}

section("⑥ 覚えた単位 (人が決めた単位は発注で変えない)");
{
  const map = OM.readOrderMemory(db());
  const key = OM.productKey({ code: "のぞみ177", name: "x" });
  const r1 = await act(staff, () => R.saveOrderMemoryEntry(form({ key, unit: "本" })));
  ok(Boolean(r1.err), "店舗スタッフは単位を直せない");
  const r2 = await act(manager, () => R.saveOrderMemoryEntry(form({ key, unit: "本" })));
  ok(!r2.err && OM.readOrderMemory(db())[key].fixed, `店長が単位を「本」に決めた (${r2.msg ?? r2.err})`);
  await store.mutate((x) => {
    OM.learnFromPurchaseOrder(x, { id: "po_tmp", status: "issued", supplierId: "sup_sato", lines: [{ id: "l", name: "襖紙", code: "のぞみ177", qty: 5, unit: "枚" }] }, staff.id, new Date().toISOString());
  });
  const m = OM.readOrderMemory(db())[key];
  eq([m.unit, m.lastQty, m.count], ["本", 5, 2], "決めた単位のまま・数量と回数は覚える");
  ok(Object.keys(map).length >= 1, "商品のキーは品番から");
  eq(OM.productKey({ name: "障子紙 雲竜" }), "n:障子紙雲竜", "品番のない商品は名前 (空白なし)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
