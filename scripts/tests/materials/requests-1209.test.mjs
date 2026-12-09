// 実行: npm run test:materials (または node scripts/tests/materials/requests-1209.test.mjs)
// お客様のご要望 2026-12-09 夜 (■1 請求書から仕入先を登録・■2 全店共通在庫 / 店舗独自在庫・畳表と畳縁・材料ごとの発注先・
// ■4 区分 消耗品・販促・■6 チャンネルのアイコン = 名前の先頭の 1 文字)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-req1209-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "req1209-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-req1209",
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
const SD = await imp("lib/material-orders/supplier-defaults.ts");
const R = await imp("lib/actions/order-rules.ts");
const SC = await imp("lib/sales-category.ts");
const PL = await imp("lib/mgmt/purchase-lines.ts");
const CI = await imp("lib/chat/channel-initial.ts");
const NS = await imp("lib/bills/new-supplier.ts");
const XW = await imp("lib/xlsx-write.ts");
const db = () => store.getDb();
const now = new Date().toISOString();
const today = now.slice(0, 10);
const staff = db().users.find((u) => u.active && u.role === "store_staff");
const manager = db().users.find((u) => u.active && u.role === "store_manager");
const S = staff.storeId;

section("■6 チャンネルのアイコン (画像がなければ名前の先頭の 1 文字)");
eq(CI.channelInitial("整理整頓"), "整", "整理整頓 →「整」");
eq(CI.channelInitial("#【現場】合志"), "現", "先頭の記号・かっこは飛ばす");
eq(CI.channelInitial("abc"), "A", "英字は大文字");
eq(CI.channelInitial("　"), "", "空なら文字なし (# のアイコン)");
ok(CI.channelInitialColor("c_1") === CI.channelInitialColor("c_1") && CI.CHANNEL_INITIAL_COLORS.includes(CI.channelInitialColor("c_1")), "色はチャンネルごとに決まる");

section("■4 区分 消耗品・販促 (経費)");
ok(SC.SALES_CATEGORY_IDS.includes("consumable") && SC.SALES_CATEGORY_IDS.includes("promo"), "区分に 消耗品・販促");
eq([SC.isExpenseCategory("consumable"), SC.isExpenseCategory("promo"), SC.isExpenseCategory("tatami")], [true, true, false], "消耗品・販促は経費の区分");
eq([SC.salesCategoryAccount("consumable"), SC.salesCategoryAccount("promo")], ["消耗品費", "販売促進費"], "仕入の科目は 消耗品費・販売促進費");
eq([SC.writtenSalesCategory("消耗品"), SC.writtenSalesCategory("販促")], ["consumable", "promo"], "請求書に書かれた区分を読む");
ok(SC.textSalesCategory("ガムテープ") !== "consumable", "見積の明細を自動で消耗品にしない");

section("■2 全店共通在庫と店舗独自在庫");
{
  const all = ST.stockListOf(db(), ST.ALL_STORES_STOCK);
  ok(!all.saved && all.items.some((x) => x.name === "畳表") && all.items.some((x) => x.name === "化学表 100A"), "全店共通在庫の既定 = 畳表・化学表 100A (銀白)・畳縁・障子紙・網戸の網");
  const items = ST.stockItemsFor(db(), S);
  ok(items.some((x) => x.scope === "all" && x.name === "畳縁") && items.some((x) => x.scope === "store" && x.name === "引手"), "店舗の在庫 = 全店共通 + 店舗独自");
  const heri = items.find((x) => x.name === "畳縁");
  const withExcept = [...items.filter((x) => x !== heri), { ...heri, except: "紋縁 高麗" }];
  eq(ST.stockMatch(withExcept, { category: "tatami", name: "畳縁 アラベスク" })?.name, "畳縁", "畳縁は在庫");
  eq(ST.stockMatch(withExcept, { category: "tatami", name: "畳縁 紋縁 白" }), undefined, "除く言葉の縁は発注の対象");
  eq(ST.stockMatch(items, { category: "tatami", name: "化学表 清流 五八" }), undefined, "化学表 (清流) は受注ごとに発注");
  eq(ST.stockMatch(items, { category: "tatami", name: "化学表 100A 五八" })?.name, "化学表 100A", "銀白 100A は常時在庫");
  eq(ST.stockMatch(items, { category: "tatami", name: "畳表 きずな" })?.name, "畳表", "い草の畳表は在庫");
}
{
  const autos = P.autoMaterials({ id: "o_x" }, {
    items: [
      { id: "t1", name: "畳表替え", spec: "清流 / 縁 アラベスク", qty: 6, unit: "畳", unitPrice: 8000, amount: 48000 },
      { id: "t2", name: "畳表替え", spec: "銀白 100A", qty: 4.5, unit: "畳", unitPrice: 8000, amount: 36000 },
      { id: "t3", name: "畳 裏返し", qty: 2, unit: "畳", unitPrice: 4000, amount: 8000 },
    ],
  });
  const omote = autos.filter((a) => a.key.endsWith(":omote"));
  eq(omote.map((a) => [a.name.split(" ")[0], a.qtyAuto]), [["化学表", 6], ["化学表", 5]], "化学表の畳表の行 (半畳は 1 枚に切り上げ)・裏返しは畳表を出さない");
  ok(autos.some((a) => a.key === "auto:o_x:t1:heri" && /アラベスク/.test(a.name) && a.qtyAuto === 6), "畳の行の縁の銘柄から畳縁の行");
}
{
  // 「在庫使用」のボタン (店舗の一覧にない材料を在庫使用にする)
  const A = await imp("lib/actions/material-orders.ts");
  await store.mutate((x) => {
    x.customers.push({ id: "c_r9", code: "C-99991", name: "架空 九郎", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町9-9", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
    x.quotes.push({ id: "q_r9", number: "Q-2031-r9", version: 1, customerId: "c_r9", storeId: S, title: "架空", category: "fusuma", items: [{ id: "f1", name: "襖", spec: "両面 のぞみ177", qty: 2, unit: "枚", unitPrice: 5000, amount: 10000 }], subtotal: 0, discount: 0, tax: 0, total: 0, taxIncluded: true, status: "accepted", createdBy: staff.id, createdAt: now, updatedAt: now, orderId: "o_r9" });
    x.orders.push({ id: "o_r9", number: "O-2031-r9", quoteId: "q_r9", customerId: "c_r9", storeId: S, title: "架空", category: "fusuma", contractDate: today, total: 0, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now });
    x.materialOrders = x.materialOrders ?? [];
  });
  const row = P.materialRows(db(), today, { storeId: S }).find((r) => r.orderId === "o_r9" && r.category === "fusuma");
  eq(row?.status, "unordered", "襖紙は未発注");
  const r = await act(staff, () => A.setMaterialStatus(form({ key: row.key, status: "stock", returnTo: "/material-orders" })));
  ok(!r.err, `「在庫使用」にできる (${r.msg ?? r.err})`);
  eq(P.materialRows(db(), today, { storeId: S }).find((x) => x.key === row.key)?.status, "stock", "在庫使用は未発注に出ない");
}

section("■2 材料ごとの発注先 (Excel の取込・発注のときの初期値)");
await store.mutate((x) => {
  x.suppliers.push({ id: "sup_a", name: "架空襖紙株式会社", kind: "supplier", active: true, payProfile: { code: "901" }, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_b", name: "架空カーテン", kind: "supplier", active: true, createdAt: now, updatedAt: now });
});
{
  const bytes = XW.writeXlsx([{ name: "発注先", rows: [["品名", "品番", "発注先", "メモ"], ["のぞみ", "", "架空襖紙", ""], ["", "177", "901", "品番だけ"], ["カーテン", "", "架空カーテン", ""], ["縁 紋縁", "", "未登録の問屋", ""], ["カーテン", "", "架空襖紙(株)", "下の行が新しい"]] }]);
  const plan = SD.planSupplierDefaults("発注先.xlsx", bytes, db().suppliers, (() => { let i = 0; return () => `msd_t${i++}`; })());
  eq([plan.noHeader, plan.items.length, plan.unmatched.map((u) => u.supplier)], [false, 3, ["未登録の問屋"]], "見出しで列を決める・仕入先マスタにない発注先は取り込まない・同じ品目は下の行");
  eq(plan.items.find((x) => x.code === "177")?.supplierId, "sup_a", "取引先コードでも当たる");
  eq(plan.items.find((x) => x.name === "カーテン")?.supplierId, "sup_a", "同じ品目は新しい内容");
  const fd = new FormData();
  fd.set("file", new File([bytes], "発注先.xlsx"));
  fd.set("returnTo", "/material-orders/settings?tab=suppliers");
  const denied = await act(staff, () => R.importSupplierDefaults(fd));
  ok(Boolean(denied.err), "店舗スタッフは取り込めない");
  const res = await act(manager, () => R.importSupplierDefaults(fd));
  ok(/追加 3/.test(res.msg ?? "") && /未登録の問屋/.test(res.msg ?? ""), `店長が取り込む・当たらない発注先を知らせる (${res.msg ?? res.err})`);
  const items = SD.readSupplierDefaults(db()).items;
  eq(SD.supplierDefaultFor(items, { category: "fusuma", name: "のぞみ177", code: "177" })?.code, "177", "品番が同じ品目が先");
  eq(SD.supplierDefaultFor(items, { category: "fusuma", name: "のぞみ160" })?.name, "のぞみ", "品名の言葉で当たる");
  eq(SD.supplierDefaultFor(items, { category: "cloth", name: "SP-2201" }), undefined, "当たらない材料は前回の発注先・材料の行のまま");
  const again = await act(manager, () => R.importSupplierDefaults(fd));
  ok(/追加 0/.test(again.msg ?? ""), "何度取り込んでも増えない");
  const del = await act(manager, () => R.deleteSupplierDefault(form({ id: items[0].id, returnTo: "/material-orders/settings?tab=suppliers" })));
  ok(!del.err && SD.readSupplierDefaults(db()).items.length === 2, "1 品目ずつ消せる");
  const add = await act(manager, () => R.saveSupplierDefault(form({ name: "クロス", supplierId: "sup_b", returnTo: "/material-orders/settings?tab=suppliers" })));
  ok(!add.err && SD.supplierDefaultFor(SD.readSupplierDefaults(db()).items, { category: "cloth", name: "クロス SP-2201" })?.supplierId === "sup_b", "1 品目ずつ足せる");
}

section("■1 請求書から仕入先の初期値");
{
  const own = new Set();
  eq(NS.labeledNumber("TEL 096-111-2222 FAX 096-111-3333", "fax", own), "096-111-3333", "FAX の番号を読む");
  eq(NS.labeledNumber("TEL 096-111-2222 FAX 096-111-3333", "tel", own), "096-111-2222", "電話の番号を読む");
  eq([NS.accountTypeOf("当座"), NS.accountTypeOf("普通")], ["2", "1"], "預金の種類 (当座 2・普通 1)");
  const doc = { fileName: "請求書.pdf", uploadedAt: now, extracted: { supplier: "架空出田実業株式会社", registrationNumber: "T1234567890123", supplierAddress: "熊本県架空市1-2", supplierPhone: "096-555-1111", supplierFax: "096-555-2222", bankName: "架空銀行", bankBranch: "本店", bankAccountType: "普通", bankAccountNumber: "1234567", bankAccountHolder: "カ）イデタジツギョウ", items: [{ name: "畳表 きずな", qty: 10, unitPrice: 1000, amount: 10000 }] } };
  const d = NS.supplierDraftFromBill(db(), doc);
  eq([d.name, d.phone, d.fax, d.bankNumber, d.bankType], ["架空出田実業株式会社", "096-555-1111", "096-555-2222", "1234567", "1"], "名前・電話・FAX・口座を請求書から");
  ok(d.found.includes("FAX") && d.found.includes("口座番号"), "読み取れた項目を知らせる");
  const { input, problems } = NS.supplierInputFromForm((k) => ({ name: d.name, kind: "supplier", category: d.category, payMethod: "transfer", bankName: "架空銀行", bankNumber: "1234567", bankHolder: d.bankHolder }[k] ?? ""));
  ok(!problems.length && input.name === d.name && !input.bank && /架空銀行/.test(input.bankInfo ?? ""), "銀行・支店のコードがなければ口座は文で残す");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n" + fails.map((f) => ` - ${f}`).join("\n"));
  process.exit(1);
}
