// 実行: npm run test:materials (または node scripts/tests/materials/sales-category.test.mjs)
// 売上区分 (お客様のご要望 2026-12-08「発注書の様式と売上区分について」): 障子の新調 = リフォーム・網戸の新調 = 襖、発注書の明細の区分 (自動・選択・発行の確かめ・PDF)、
// 材料発注から作る発注書の区分、仕入先の請求書の明細の発注番号・区分 → 材料費の区分・店舗・勘定科目
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-sales-category-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "sales-category-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-sales-category",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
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
const LK = await imp("lib/line-kind.ts");
const SC = await imp("lib/sales-category.ts");
const CAT = await imp("lib/mgmt/categories.ts");
const P = await imp("lib/material-orders/plan.ts");
const OM = await imp("lib/material-orders/order-memory.ts");
const A = await imp("lib/actions/material-orders.ts");
const PA = await imp("lib/actions/purchase-orders.ts");
const PO = await imp("lib/purchase-orders.ts");
const RN = await imp("lib/pdf/render.ts");
const PL = await imp("lib/mgmt/purchase-lines.ts");
const LEARN = await imp("lib/bills/learn.ts");
const db = () => store.getDb();
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

section("障子の新調はリフォーム・網戸の新調は襖 (見積の明細の品目の自動選択)");
{
  eq(LK.autoItemCategory("障子 新調", ""), "reform", "障子 新調 → リフォーム");
  eq(LK.autoItemCategory("障子", "新調 組子"), "reform", "品名「障子」・仕様「新調」→ リフォーム");
  eq(LK.autoItemCategory("障子戸 製作", ""), "reform", "障子戸 製作 → リフォーム");
  eq(LK.autoItemCategory("障子 張替え", ""), "fusuma", "障子 張替え → 襖 (今までどおり)");
  eq(LK.autoItemCategory("障子紙", "新品"), "fusuma", "障子紙 → 襖");
  eq(LK.autoItemCategory("網戸 新調", ""), "fusuma", "網戸 新調 → 襖 (採寸・設置を当社で行う)");
  eq(LK.autoItemCategory("網戸 張替え", ""), "fusuma", "網戸 張替え → 襖");
  eq(LK.autoItemCategory("襖 新調", "鳥の子"), "fusuma", "襖 新調 → 襖");
  eq(CAT.lineItemCategory({ name: "障子 新調" }, undefined, "shoji"), "reform", "見積の種別が障子でも、障子の新調の明細はリフォームとして計上");
  eq(CAT.lineItemCategory({ name: "障子 張替え" }, undefined, "shoji"), "fusuma", "障子の張替えは襖");
  eq(CAT.lineItemCategory({ name: "障子 新調", itemCategory: "fusuma" }, undefined, "shoji"), "fusuma", "明細で選んだ品目が優先");
  eq(CAT.lineItemCategory({ name: "障子 新調" }, { category: "shoji", mgmtCategory: "own" }, "shoji"), "own", "商品マスタに登録した品目が優先");
  eq(CAT.lineItemCategory({ name: "障子 新調" }, { category: "shoji" }, "shoji"), "reform", "商品の種別 (障子) より障子の新調が先");
  eq(CAT.lineItemCategory({}, undefined, "amido"), "fusuma", "網戸の種別は襖");
}

section("品名・区分の欄の読み取り");
{
  eq(SC.textSalesCategory("カーテンレール", "シングル 2m"), "curtain", "カーテンレール → カーテン");
  eq(SC.textSalesCategory("ロールスクリーン", ""), "curtain", "ロールスクリーン → カーテン");
  eq(SC.textSalesCategory("ブラインド", "アルミ"), "curtain", "ブラインド → カーテン");
  eq(SC.textSalesCategory("ミニ畳", "体験用"), "own", "ミニ畳 → 自社商品");
  eq(SC.textSalesCategory("送料", ""), "misc", "送料 → 諸経費");
  eq(SC.textSalesCategory("襖紙 のぞみ", "のぞみ177"), "fusuma", "襖紙 → 襖");
  eq(SC.textSalesCategory("クロス", "SP7566"), "reform", "クロス → リフォーム");
  eq(SC.textSalesCategory("謎の部品", ""), undefined, "分からない品名は決めない");
  eq(SC.writtenSalesCategory("襖"), "fusuma", "区分「襖」");
  eq(SC.writtenSalesCategory("区分：カーテン"), "curtain", "区分「区分：カーテン」");
  eq(SC.writtenSalesCategory("【リフォーム】"), "reform", "区分「【リフォーム】」");
  eq(SC.writtenSalesCategory("フスマ"), "fusuma", "区分「フスマ」");
  eq(SC.writtenSalesCategory("自社商品"), "own", "区分「自社商品」");
  eq(SC.writtenSalesCategory("畳・襖"), undefined, "2 つの区分が書かれていたら決めない");
  eq(SC.poNumbersIn("ＰＯ－２０２６－１２ 襖紙"), ["PO-2026-0012"], "全角の発注番号を読む");
  eq(SC.poNumbersIn("発注No.PO-2031-0105 / PO 2031-7"), ["PO-2031-0105", "PO-2031-0007"], "複数の発注番号");
  eq(SC.salesCategoryAccount("fusuma"), "襖材料", "襖 → 襖材料");
  eq(SC.salesCategoryAccount("reform", true), "リフォーム外注", "協力業者のリフォーム → リフォーム外注");
  eq(SC.salesCategoryAccount("misc"), undefined, "諸経費は科目を決めない");
}

// 架空のデータ
const staff = db().users.find((u) => u.active && u.role === "store_staff");
const S = staff.storeId;
const otherStore = db().stores.find((s) => s.id !== S && s.kind !== "hq").id;
const quote = (id, cust, category, items) => ({ id, number: `Q-2031-${id}`, version: 1, customerId: cust, storeId: S, title: "架空の工事", category, items, subtotal: 0, discount: 0, tax: 0, total: 0, taxIncluded: true, status: "accepted", createdBy: staff.id, createdAt: now, updatedAt: now, orderId: `o_${id}` });
const order = (id, cust, category, storeId = S) => ({ id: `o_${id}`, number: `O-2031-${id}`, quoteId: id, customerId: cust, storeId, title: "架空の工事", category, contractDate: today, total: 0, status: "scheduled", workerIds: [], siteAddress: "熊本県架空市架空町1-1", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now });
await store.mutate((x) => {
  x.customers.push({ id: "c_sc1", code: "C-99971", name: "架空 三郎", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町1-1", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.quotes.push(
    quote("q_sc1", "c_sc1", "shoji", [
      { id: "s1", name: "障子 新調", spec: "", qty: 2, unit: "枚", unitPrice: 30000, amount: 60000 },
      { id: "s2", name: "網戸 新調", spec: "", qty: 3, unit: "枚", unitPrice: 15000, amount: 45000 },
      { id: "s3", name: "襖", spec: "片面 のぞみ177", qty: 2, unit: "枚", unitPrice: 5000, amount: 10000 },
      { id: "s4", name: "オーダーカーテン", spec: "FT-1234", qty: 1, unit: "窓", unitPrice: 30000, amount: 30000 },
    ]),
  );
  x.orders.push(order("q_sc1", "c_sc1", "shoji"));
  x.quotes.push(quote("q_sc2", "c_sc1", "fusuma", [{ id: "t1", name: "襖", spec: "片面 みやこ310", qty: 4, unit: "枚", unitPrice: 5000, amount: 20000 }]));
  x.orders.push(order("q_sc2", "c_sc1", "fusuma", otherStore));
  x.suppliers.push({ id: "sup_sc", name: "架空 建具商会", kind: "supplier", fax: "0961115555", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_sc2", name: "架空 別の商店", kind: "supplier", fax: "0961116666", active: true, createdAt: now, updatedAt: now });
  x.materialOrders = x.materialOrders ?? [];
});

section("材料発注の行の売上区分 (案件の見積の明細から)");
{
  const rows = P.materialRows(db(), today, { orderIds: ["o_q_sc1"] });
  const by = Object.fromEntries(rows.map((r) => [r.lineId, r.salesCategory]));
  eq(by.s1, "reform", "障子の新調の材料 → リフォーム");
  eq(by.s2, "fusuma", "網戸の新調の材料 → 襖");
  eq(by.s3, "fusuma", "襖紙 → 襖");
  eq(by.s4, "curtain", "カーテン → カーテン");
  eq(SC.materialSalesCategory("shoji", "障子 (新調)"), "reform", "手入力の障子 (新調) → リフォーム");
  eq(SC.materialSalesCategory("amido", "網戸 (新調)"), "fusuma", "手入力の網戸 (新調) → 襖");
  eq(SC.materialSalesCategory("cloth", "クロス"), "reform", "クロス → リフォーム");
}

section("材料発注 → 発注書 (明細に売上区分)");
let poMat;
{
  const keys = ["auto:o_q_sc1:s1:0", "auto:o_q_sc1:s3:0", "auto:o_q_sc1:s4:0"];
  const plan = [
    { key: keys[0], supplierId: "sup_sc", qty: "2", unit: "枚", delivery: "store", category: "" },
    { key: keys[1], supplierId: "sup_sc", qty: "1", unit: "枚", delivery: "store", category: "fusuma" },
    { key: keys[2], supplierId: "sup_sc", qty: "1", unit: "窓", delivery: "store", category: "own" },
  ];
  const bad = await act(staff, () => A.createPurchaseOrdersFromMaterials(form({ plan: JSON.stringify([{ ...plan[1], category: "nonsense" }]), key: [keys[1]], returnTo: "/material-orders" })));
  ok(bad.err?.includes("売上区分を選び直して"), "存在しない区分は断る");
  const r = await act(staff, () => A.createPurchaseOrdersFromMaterials(form({ plan: JSON.stringify(plan), key: keys, returnTo: "/material-orders" })));
  ok(r.msg?.includes("発注書を 1 枚作りました"), "1 枚の発注書にまとまる");
  poMat = db().purchaseOrders.find((p) => p.lines.some((l) => l.materialKey === keys[0]));
  eq(poMat.lines.map((l) => l.itemCategory), ["reform", "fusuma", "own"], "空の区分は自動 (障子の新調 = リフォーム)、選んだ区分はそのまま (カーテンを手で自社商品に)");
}

section("発注書の作成: 区分の自動・選択・発行の確かめ");
{
  const lines = (extra) => JSON.stringify([{ name: "襖紙 のぞみ", code: "のぞみ177", qty: "2", unit: "枚", orderId: "o_q_sc1", ...extra }, { name: "謎の部品", qty: "1", unit: "個" }]);
  const base = { supplierId: "sup_sc", issuedOn: today, deliveryPlace: "店舗", storeId: S };
  const issue = await act(staff, () => PA.savePurchaseOrder(null, form({ ...base, intent: "issue", lines: lines({}) })));
  ok(issue.err?.includes("2 行目の売上区分"), "区分の決まらない明細があると発行しない (行番号を知らせる)");
  const badCat = await act(staff, () => PA.savePurchaseOrder(null, form({ ...base, intent: "draft", lines: JSON.stringify([{ name: "襖紙", qty: "1", unit: "枚", itemCategory: "zzz" }]) })));
  ok(badCat.err?.includes("売上区分を選び直して"), "存在しない区分は断る");
  const draft = await act(staff, () => PA.savePurchaseOrder(null, form({ ...base, intent: "draft", lines: lines({}) })));
  ok(draft.msg?.includes("下書きで保存"), "下書きは区分がなくても保存できる");
  const po = db().purchaseOrders.find((p) => p.supplierId === "sup_sc" && p.status === "draft" && p.lines.some((l) => l.name === "謎の部品"));
  eq(po.lines.map((l) => l.itemCategory ?? ""), ["fusuma", ""], "自動で決まる明細は区分を入れる (案件の見積の同じ品番 = 襖)");
  const iss = await act(staff, () => PA.issuePurchaseOrder(po.id));
  ok(iss.err?.includes("2 行目の売上区分"), "下書きの発行も区分を確かめる");
  // 以前の明細 (区分を持たない) を開いて同じ内容で保存しても「変更なし」(訂正版にしない)
  await store.mutate((x) => {
    const p = x.purchaseOrders.find((q) => q.id === po.id);
    p.lines = [p.lines[0]];
    delete p.lines[0].itemCategory;
    p.orderIds = ["o_q_sc1"];
  });
  const same = db().purchaseOrders.find((p) => p.id === po.id);
  const resend = JSON.stringify(same.lines.map((l) => ({ ...l, qty: String(l.qty), itemCategory: PO.lineCategoryOf(db(), l) })));
  const noop = await act(staff, () => PA.savePurchaseOrder(po.id, form({ ...base, deliveryPlace: same.deliveryPlace, deliveryAddress: same.deliveryAddress ?? "", intent: "draft", lines: resend })));
  ok(noop.msg?.includes("変更はありませんでした"), "区分のない以前の明細は自動の区分で比べる (開いて保存しただけで変更にしない)");
  const ok2 = await act(staff, () => PA.issuePurchaseOrder(po.id));
  ok(ok2.msg?.includes("発行しました"), "区分が決まれば発行できる");
  eq(db().purchaseOrders.find((p) => p.id === po.id).lines[0].itemCategory, "fusuma", "発行のときに自動の区分を明細に残す");
  const mem = OM.memoryOf(OM.readOrderMemory(db()), { code: "のぞみ177", name: "襖紙 のぞみ" });
  eq(mem?.category, "fusuma", "発注した区分を覚える (案件のない発注の初期値)");
  eq(PO.poLineCategory(db(), { name: "襖紙 のぞみ", code: "のぞみ177" }), "fusuma", "案件のない同じ商品は品名・前回の区分から");
}

section("発注書の PDF (区分の列とご請求のお願い)");
{
  const data = PO.purchaseOrderPdfData(db(), poMat);
  eq(data.lines.map((l) => l.category), ["リフォーム", "襖", "自社商品"], "PDF の明細に区分 (短い呼び名)");
  const bytes = await RN.renderPurchaseOrderPdf(data);
  if (process.env.PO_PDF_OUT) fs.writeFileSync(process.env.PO_PDF_OUT, bytes); // 見た目の確認用 (PO_PDF_OUT=<ファイル>)
  ok(bytes.length > 1000 && Buffer.from(bytes.slice(0, 5)).toString() === "%PDF-", "発注書の PDF を作れる");
}

section("仕入先の請求書: 明細の発注番号・区分 → 材料費の区分・案件・店舗");
const admin = db().users.find((u) => u.active && u.role === "admin");
const poNum = poMat.number;
const pu = (id, items, extracted) => ({
  purchase: { id, number: `AP-2031-${id}`, supplierId: "sup_sc", storeId: "hq", invoiceDate: today, dueDate: today, amount: items.reduce((a, i) => a + i.amount, 0), taxAmount: 0, description: "架空", status: "received", source: "ocr", registeredBy: admin.id, createdAt: now, updatedAt: now, items, account: "仕入高", documentId: `doc_${id}` },
  doc: { id: `doc_${id}`, kind: "supplier_invoice", status: "confirmed", extracted: { items: extracted }, uploadedBy: admin.id, createdAt: now, updatedAt: now },
});
{
  const a = pu(
    "sc1",
    [
      { id: "i1", name: "障子 (新調)", qty: 2, unit: "枚", unitPrice: 20000, amount: 40000 },
      { id: "i2", name: "クロス", qty: 10, unit: "m", unitPrice: 300, amount: 3000 },
      { id: "i3", name: "襖紙 のぞみ", qty: 1, unit: "枚", unitPrice: 1500, amount: 1500 },
      { id: "i4", name: "オーダーカーテン", qty: 1, unit: "窓", unitPrice: 9000, amount: 9000 },
    ],
    [
      { name: "障子 (新調)", poNumber: poNum },
      { name: "クロス", category: "リフォーム" },
      { name: "襖紙 のぞみ", poNumber: poNum, category: "襖" },
      { name: "オーダーカーテン", poNumber: poNum, category: "カーテン" },
    ],
  );
  await store.mutate((d) => {
    d.documents.push(a.doc);
    d.purchases.push(a.purchase);
    PL.upsertLineAllocs(d, PL.buildLineAllocs(d, a.purchase, now));
  });
  const rows = db().purchaseLineAllocs.filter((x) => x.purchaseId === "sc1").sort((x, y) => x.lineNo - y.lineNo);
  eq(rows[0].ocr.poText, poNum, "請求書の発注番号を明細の読み取りに残す");
  eq([rows[0].ai.itemCategory, rows[0].ai.orderId, rows[0].ai.storeId], ["reform", "o_q_sc1", S], "発注番号 → 発注書の明細の区分 (障子の新調 = リフォーム)・案件・案件の店舗");
  ok(rows[0].ai.reason.includes(poNum), "理由に発注番号");
  eq(rows[1].ai.itemCategory, "reform", "クロス (使い道で変わる材料) も区分の欄が書かれていれば案件なしで決まる");
  ok(!rows[1].ai.reason.includes("案件が必要"), "区分が書かれていれば「案件が必要」の要確認にしない");
  eq(rows[2].ai.itemCategory, "fusuma", "区分の欄と発注書の区分が同じ (襖)");
  eq(rows[3].ai.itemCategory, "curtain", "請求書の区分 (カーテン) を一番の根拠にする");
  ok(rows[3].ai.needsReview && rows[3].ai.reason.includes("区分 (カーテン) と発注書"), "請求書の区分と発注書の区分 (自社商品) が違えば要確認");
}
{
  const b = pu("sc2", [{ id: "j1", name: "襖紙", qty: 1, unit: "枚", unitPrice: 1000, amount: 1000 }], [{ name: "襖紙", poNumber: "PO-2031-9999" }]);
  await store.mutate((d) => {
    d.documents.push(b.doc);
    d.purchases.push(b.purchase);
    PL.upsertLineAllocs(d, PL.buildLineAllocs(d, b.purchase, now));
  });
  const row = db().purchaseLineAllocs.find((x) => x.purchaseId === "sc2");
  ok(row.ai.needsReview && row.ai.reason.includes("PO-2031-9999 の発注書が見つかりません"), "見つからない発注番号は要確認");
  const other = PL.poOfInvoiceLine(db(), "sup_sc2", { name: "障子 (新調)", poText: poNum });
  ok(!other.po && other.problem?.includes("別の仕入先"), "別の仕入先の発注番号は使わない");
}

section("請求書の受信箱: 振り分け (店舗 × 科目) の初期値");
{
  const s1 = LEARN.suggestFor(db(), "sup_sc", [
    { name: "障子 (新調)", poNumber: poNum, amount: 40000 },
    { name: "襖紙 のぞみ", poNumber: poNum, category: "襖", amount: 1500 },
  ], 45150);
  eq(s1?.splits?.map((x) => [x.storeId, x.account]), [[S, "リフォーム材料"], [S, "襖材料"]], "発注番号・区分から 店舗 × 科目 に分ける");
  eq(s1.splits.reduce((a, x) => a + x.amount, 0), 45150, "内訳の合計は請求額");
  ok(s1.reason.includes(poNum), "説明に発注番号");
  const s2 = LEARN.suggestFor(db(), "sup_sc", [{ name: "襖紙", category: "襖", storeName: db().stores.find((x) => x.id === otherStore).name, amount: 1000 }], 1100);
  eq([s2?.storeId, s2?.account, s2?.splits], [otherStore, "襖材料", undefined], "1 行でも区分と店舗名がそろえばその振り分け");
  const s3 = LEARN.suggestFor(db(), "sup_sc", [{ name: "襖紙", amount: 1000 }], 1100);
  ok(!s3 || s3.account !== "襖材料" || !s3.reason.includes("区分"), "区分・発注番号のない明細は今までどおり (前回の振り分け)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log(fails.map((f) => ` - ${f}`).join("\n"));
  process.exitCode = 1;
}
