// 実行: npm run test:materials (または node scripts/tests/materials/curtain-sewing.test.mjs)
// カーテンの生地の発注とつぼみ内装への縫製の発注 (お客様のご要望 2026-12-21「■5」):
// 生地の発注先は変えられる / ① 生地の発注書から続けて縫製原票 / ② 生地だけ先に発注 → 採寸のあとに縫製原票。どちらも同じ案件にひも付く。名前・番号はすべて架空
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-curtain-sewing-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "curtain-sewing-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-curtain-sewing",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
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
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  return fd;
};

const store = await imp("lib/db/store.ts");
const CS = await imp("lib/curtain-sewing.ts");
const PA = await imp("lib/actions/purchase-orders.ts");
const OR = await imp("lib/actions/order-rules.ts");
const ED = await imp("components/fax/editor-data.ts");
const db = () => store.getDb();
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

const staff = db().users.find((u) => u.active && u.role === "store_staff");
const S = staff.storeId;
const manager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === S) ?? db().users.find((u) => u.active && u.role === "admin");
await store.mutate((x) => {
  x.purchaseOrders = x.purchaseOrders.filter((p) => !p.lines.some((l) => l.itemCategory === "curtain") && p.formSheet?.kind !== "curtain");
  for (const n of [1, 2]) {
    x.customers.push({ id: `c_cs${n}`, code: `C-9998${n}`, name: `架空 カーテン${n}`, kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町1", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
    x.orders.push({ id: `o_cs${n}`, number: `O-2031-cs${n}`, customerId: `c_cs${n}`, storeId: S, title: "カーテン", category: "curtain", contractDate: today, total: 0, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now });
  }
  x.suppliers.push({ id: "sup_csf", name: "架空生地商会", kind: "supplier", fax: "0963330000", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_csf2", name: "架空ファブリック", kind: "supplier", fax: "0963330001", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_css", name: "架空縫製", kind: "partner", fax: "0964440000", active: true, createdAt: now, updatedAt: now });
});

const fabricLines = (orderId) => JSON.stringify([
  { name: "オーダーカーテン", code: "LS77777", qty: "12", unit: "m", orderId, itemCategory: "curtain" },
  { name: "カーテンレール", qty: "2", unit: "本", orderId, itemCategory: "curtain" },
]);
const savePo = (supplierId, orderId, extra = {}) => act(staff, () => PA.savePurchaseOrder(null, form({ supplierId, issuedOn: today, deliveryPlace: "店舗", storeId: S, lines: fabricLines(orderId), intent: "draft", formSheet: JSON.stringify({ kind: "standard" }), ...extra })));

section("生地の発注先は選んだとおり (既定の発注先から変えられる)");
let fabric1;
{
  const r = await savePo("sup_csf2", "o_cs1");
  ok(!r.err, `生地の発注書を保存 (${r.msg ?? r.err})`);
  fabric1 = db().purchaseOrders.find((p) => p.orderIds.includes("o_cs1"));
  eq(fabric1.supplierId, "sup_csf2", "生地の発注先を変えて保存できる");
  ok(CS.isFabricPo(fabric1), "区分がカーテンの明細がある通常の発注書 = 生地の発注書");
}

section("縫製の発注先: 設定 → 前回カーテン縫製原票を送った発注先");
{
  eq(CS.sewingSupplierId(db()), undefined, "設定も前回の縫製原票もなければ未定 (画面で選ぶ)");
  const deny = await act(staff, () => OR.saveCurtainSewingSupplier(form({ supplierId: "sup_css" })));
  ok(deny.err?.includes("権限"), "店舗スタッフは縫製の発注先の設定を変えられない");
  const r = await act(manager, () => OR.saveCurtainSewingSupplier(form({ supplierId: "sup_css" })));
  ok(r.msg?.includes("保存しました"), `店長が設定 (${r.msg ?? r.err})`);
  eq(CS.sewingSupplierId(db()), "sup_css", "設定した縫製の発注先");
  ok(db().auditLogs.some((a) => a.entityId === CS.CURTAIN_SEWING_ID), "変更履歴に残す");
}

section("① 生地の発注書から続けて縫製原票: 案件・店舗・生地を引き継ぐ");
let sewing1;
{
  eq(CS.pendingSewing(db()).map((p) => p.fabric.id), [fabric1.id], "縫製の発注がまだの生地");
  eq(CS.sewingHref(fabric1.id), `/purchase-orders/new?form=curtain&fabric=${fabric1.id}`, "縫製原票を作る画面");
  const d = ED.editorData(db(), staff, { fabricPoId: fabric1.id });
  eq([d.initial.form, d.initial.supplierId, d.initial.storeId], ["curtain", "sup_css", S], "様式 = 縫製原票・発注先 = 縫製の発注先・店舗 = 生地の発注書の店舗");
  eq(d.initial.lines.map((l) => [l.name, l.code, l.qty, l.orderId]), [["オーダーカーテン", "LS77777", "12", "o_cs1"], ["カーテンレール", undefined, "2", "o_cs1"]], "生地の明細と案件を引き継ぐ");
  eq(d.orders.map((o) => o.id), ["o_cs1"], "案件 (受注) を引き継ぐ");
  eq([d.initial.fabricPoIds, d.initial.fabricPos.map((f) => f.number)], [[fabric1.id], [fabric1.number]], "生地の発注書を残す");
  const lines = JSON.stringify(d.initial.lines);
  const r = await act(staff, () => PA.savePurchaseOrder(null, form({ supplierId: d.initial.supplierId, issuedOn: today, deliveryPlace: "店舗", storeId: S, lines, intent: "draft", formSheet: JSON.stringify({ kind: "curtain", curtain: { rows: [{ item: "LS77777", w: "1800", h: "2000", sides: "両" }] }, fabricPoIds: [fabric1.id, "po_nothing"] }) })));
  ok(!r.err, `縫製原票を保存 (${r.msg ?? r.err})`);
  sewing1 = db().purchaseOrders.find((p) => p.formSheet?.kind === "curtain");
  eq(sewing1.formSheet.fabricPoIds, [fabric1.id], "引き継いだ生地の発注書を保存 (ない発注書は外す)");
  eq(sewing1.orderIds, ["o_cs1"], "同じ案件にひも付く");
  eq(CS.sewingOrdersFor(db(), fabric1).map((p) => p.id), [sewing1.id], "生地の発注書から縫製原票をたどれる");
  eq(CS.pendingSewing(db()).length, 0, "縫製を発注した生地は「まだ」に出ない");
}

section("② 生地だけ先に発注 → 採寸のあとに縫製原票");
{
  const r = await savePo("sup_csf", "o_cs2");
  ok(!r.err, "生地だけ先に発注");
  const fabric2 = db().purchaseOrders.find((p) => p.orderIds.includes("o_cs2") && CS.isFabricPo(p));
  eq(CS.pendingSewing(db(), { orderId: "o_cs2" }).map((p) => p.fabric.id), [fabric2.id], "受注の画面に「縫製の発注がまだ」");
  eq(CS.pendingSewing(db(), { orderId: "o_cs1" }).length, 0, "ほかの案件には出ない");
  ok(CS.pendingSewing(db())[0].fabrics.includes("LS77777 12m"), "生地の品番と数量を出す");
  // 生地の発注書を選ばずに作った同じ案件の縫製原票 (以前の作り方) も縫製の発注として数える
  await store.mutate((x) => {
    x.purchaseOrders.push({ ...sewing1, id: "po_cs_old", number: "PO-2031-cs9", orderIds: ["o_cs2"], lines: sewing1.lines.map((l) => ({ ...l, orderId: "o_cs2" })), formSheet: { kind: "curtain", curtain: { rows: [] } } });
  });
  eq(CS.pendingSewing(db(), { orderId: "o_cs2" }).length, 0, "同じ案件の縫製原票があれば「まだ」に出ない");
  await store.mutate((x) => {
    x.purchaseOrders.find((p) => p.id === "po_cs_old").status = "cancelled";
  });
  eq(CS.pendingSewing(db(), { orderId: "o_cs2" }).length, 1, "取り消した縫製原票は数えない");
  await store.mutate((x) => {
    x.purchaseOrders.find((p) => p.id === fabric2.id).status = "cancelled";
  });
  eq(CS.pendingSewing(db(), { orderId: "o_cs2" }).length, 0, "取り消した生地の発注書は出さない");
}

section("縫製の発注先の設定がないときは前回の縫製原票の発注先");
{
  await act(manager, () => OR.saveCurtainSewingSupplier(form({ supplierId: "" })));
  eq(CS.readCurtainSewing(db()).supplierId, undefined, "設定を外す");
  eq(CS.sewingSupplierId(db()), "sup_css", "前回カーテン縫製原票を送った発注先");
  await store.mutate((x) => {
    x.suppliers.find((s) => s.id === "sup_css").active = false;
  });
  eq(CS.sewingSupplierId(db()), undefined, "取引を終えた発注先は使わない");
  await store.mutate((x) => {
    x.suppliers.push({ id: "sup_cst", name: "つぼみ内装", kind: "partner", fax: "0965550000", active: true, createdAt: now, updatedAt: now });
  });
  eq(CS.sewingSupplierId(db()), "sup_cst", "どちらもなければ、納品先のきまりの「カーテンの生地」の届け先 (既定 = つぼみ内装) の仕入先");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
