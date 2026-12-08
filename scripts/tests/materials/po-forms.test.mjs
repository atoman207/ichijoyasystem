// 実行: npm run test:materials (または node scripts/tests/materials/po-forms.test.mjs)
// 発注書の様式 (お客様のご要望 2026-12-09「カーテン縫製・その他の発注書について」):
// ① カーテン縫製原票 (自動で入る項目・寸法と縫製の仕様) ② フリーハンド用・建具注文表 (印刷 → 手書き → 撮影・スキャンして取り込み → FAX)
// ④ 店舗入れ / 現場入れ ⑤ LINE で送る、勤怠の打刻画面から役員を外す、請求額のお知らせの本文の請求額。名前・番号はすべて架空
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";
import { PDFDocument } from "pdf-lib";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-po-forms-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];

// LINE の送信の偽物 (Messaging API の push)
const pushed = [];
const lineServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    pushed.push(JSON.parse(body || "{}"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
});
await new Promise((r) => lineServer.listen(0, "127.0.0.1", r));

Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "po-forms-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-po-forms",
  APP_BASE_URL: "https://example.test",
  LINE_CHANNEL_ACCESS_TOKEN: "test-token",
  LINE_API_BASE: `http://127.0.0.1:${lineServer.address().port}`,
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
const pdfText = (bytes) => {
  const f = path.join(work, `t-${Math.random().toString(36).slice(2)}.pdf`);
  fs.writeFileSync(f, bytes);
  return execFileSync("pdftotext", ["-layout", f, "-"]).toString();
};
const pageSize = async (bytes) => {
  const d = await PDFDocument.load(bytes);
  const p = d.getPage(0).getSize();
  return { pages: d.getPageCount(), landscape: p.width > p.height };
};

const store = await imp("lib/db/store.ts");
const F = await imp("lib/po-form.ts");
const D = await imp("lib/purchase-delivery.ts");
const PA = await imp("lib/actions/purchase-orders.ts");
const PDF = await imp("lib/po-pdf.ts");
const SC = await imp("lib/po-scans.ts");
const LN = await imp("lib/po-line.ts");
const DL = await imp("lib/notify/doc-link.ts");
const T = await imp("lib/hr/timecard.ts");
const PB = await imp("lib/hr/punch-board.ts");
const NA = await imp("lib/bills/notice-amount.ts");
const db = () => store.getDb();
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

const staff = db().users.find((u) => u.active && u.role === "store_staff");
const S = staff.storeId;
await store.mutate((x) => {
  x.customers.push({ id: "c_pf1", code: "C-99971", name: "架空 太郎", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町7-7", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.quotes.push({ id: "q_pf1", number: "Q-2031-pf1", version: 1, customerId: "c_pf1", storeId: S, title: "カーテン", category: "curtain", items: [{ id: "i1", name: "オーダーカーテン", spec: "LS99999", qty: 2, unit: "窓", unitPrice: 30000, amount: 60000 }], subtotal: 0, discount: 0, tax: 0, total: 0, taxIncluded: true, status: "accepted", createdBy: staff.id, createdAt: now, updatedAt: now, orderId: "o_pf1" });
  x.orders.push({ id: "o_pf1", number: "O-2031-pf1", quoteId: "q_pf1", customerId: "c_pf1", storeId: S, title: "カーテン", category: "curtain", contractDate: today, total: 0, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: staff.id, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_pfa", name: "架空内装工業", kind: "partner", fax: "0961110000", phone: "0961110001", address: "熊本県架空市内装町1", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_pfb", name: "架空建具", kind: "partner", fax: "0962220000", lineId: `U${"a".repeat(32)}`, active: true, createdAt: now, updatedAt: now });
});

section("様式の整え方 (src/lib/po-form.ts)");
{
  eq(F.cleanFormSheet({ kind: "standard" }), undefined, "通常の発注書で何もなければ様式を保存しない (今までの発注書と同じ)");
  const c = F.cleanFormSheet({ kind: "curtain", curtain: { rows: [{ item: " LS99999 ", w: "1920", h: "1790", sides: "両", hook: "AJ B", permanent: "有" }, { item: "", w: "" }, { item: "X", sides: "左" }], tassels: "2", remarks: "タグ: 右\nウエイト有" } });
  eq(c.curtain.rows.length, 2, "何も書いていない行は外す");
  eq([c.curtain.rows[0].item, c.curtain.rows[0].sides, c.curtain.rows[1].sides], ["LS99999", "両", undefined], "両・片は両 / 片だけ");
  ok(c.curtain.remarks.includes("\n"), "縫製の備考は改行を残す");
  eq(F.curtainProblems(c), ["ロ の行の出来上り寸法 (巾・丈) を入れてください。"], "出来上り寸法のない行を知らせる (行の記号つき)");
  eq(F.curtainRowsFor(undefined, [{ name: "オーダーカーテン", code: "LS99999" }, { name: "レール" }]).map((r) => r.item), ["LS99999", "レール"], "縫製原票の行の初期値 = 明細の品番 (なければ品名)");
  const fh = F.cleanFormSheet({ kind: "freehand", subject: "アミ戸新調", body: "枠:\nネット:", curtain: { rows: [{ item: "x", w: "1", h: "1" }] } });
  eq([fh.kind, fh.subject, fh.curtain], ["freehand", "アミ戸新調", undefined], "フリーハンド: 件名・先に印字する文 (縫製の行は持たない)");
  ok(F.scanProblem(fh)?.includes("撮影・スキャンして取り込んで"), "手書きの様式は取り込むまで送れない");
  eq(F.cleanScans([{ key: "../etc/passwd", contentType: "application/pdf" }, { key: "purchase-orders/po_x/scan-a.pdf", contentType: "application/pdf", name: "a" }]).length, 1, "取り込みの場所は purchase-orders/ の中だけ");
  eq(F.lastFormFor([{ supplierId: "s1", status: "sent", createdAt: "2031-01-01", formSheet: { kind: "curtain" } }, { supplierId: "s1", status: "draft", createdAt: "2031-02-01", formSheet: { kind: "tategu" } }], "s1"), "curtain", "新しい発注書の様式 = その仕入先に前回送った様式 (下書きは数えない)");
}

section("④ 納品先: 店舗入れ (初期値) / 現場入れ");
{
  const ctx = { store: { place: "合志店", address: "熊本県架空市1" }, sites: [{ number: "O-1", address: "熊本県架空市2", name: "架空邸" }] };
  eq(D.deliveryFor(D.DEFAULT_DELIVERY_RULES, "sup_x", [{ name: "網戸新調" }], ctx).place, "合志店", "どのきまりにも当たらなければ店舗入れ");
  eq(D.deliveryFor(D.DEFAULT_DELIVERY_RULES, "sup_x", [{ name: "カーテン 生地" }], ctx).place, "つぼみ内装", "カーテンの生地を生地の仕入先へ = つぼみ内装へ (今までどおり)");
  const self = D.deliveryFor(D.DEFAULT_DELIVERY_RULES, "sup_tb", [{ name: "カーテン 縫製" }], { ...ctx, supplierName: "つぼみ内装工業" });
  eq([self.mode, self.place], ["store", "合志店"], "つぼみ内装への縫製の発注は、納品先がつぼみ内装にならず店舗入れ");
  eq(D.sitePlaceName({ number: "O-1", name: "架空邸" }), "現場入れ 架空邸 (O-1)", "現場入れの納品先の名前 (〇〇邸 + 受注番号)");
  eq(D.deliveryOfRule({ id: "r", label: "現場", words: "", supplierId: "s", mode: "site" }, ctx).place, "現場入れ 架空邸 (O-1)", "きまりで現場入れ");
}

section("① カーテン縫製原票: 保存 → 発行 → PDF (A4 横・自動で入る項目)");
let curtainPo;
{
  const lines = JSON.stringify([{ name: "オーダーカーテン", code: "LS99999", spec: "150", qty: "5", unit: "m", orderId: "o_pf1", itemCategory: "curtain" }]);
  const base = { supplierId: "sup_pfa", issuedOn: today, desiredDate: "2031-06-30", deliveryPlace: "合志店", storeId: S, lines };
  const noSize = await act(staff, () => PA.savePurchaseOrder(null, form({ ...base, intent: "issue", formSheet: JSON.stringify({ kind: "curtain", curtain: { rows: [{ item: "LS99999" }] } }) })));
  ok(noSize.err?.includes("出来上り寸法"), "寸法のない縫製原票は発行しない");
  const r = await act(staff, () => PA.savePurchaseOrder(null, form({ ...base, intent: "issue", formSheet: JSON.stringify({ kind: "curtain", curtain: { rows: [{ item: "LS99999", w: "1920", h: "1790", sides: "両", tassel: "1", pleat: "1.5", shin: "75", hook: "AJ B", permanent: "有", windows: "1", place: "1F 和室" }], tassels: "2", railM: "3.6", remarks: "タグ: 右" } }) })));
  ok(r.msg?.includes("発行しました"), `縫製原票を発行 (${r.msg ?? r.err})`);
  curtainPo = db().purchaseOrders.find((p) => p.supplierId === "sup_pfa");
  eq(curtainPo.formSheet.kind, "curtain", "様式を保存");
  const bytes = await PDF.purchaseOrderPdfBytes(db(), curtainPo);
  const sz = await pageSize(bytes);
  ok(sz.landscape, "A4 横");
  const t = pdfText(bytes);
  for (const [w, what] of [["縫 製 原 票", "表題"], [`一畳屋 ${db().stores.find((s) => s.id === S).name}`, "得意先名 = 一畳屋 + 発注店舗"], ["架空邸 (O-2031-pf1)", "現場名 = 〇〇邸 + 受注番号"], [staff.name, "係員 = 発注した社員"], ["LS99999", "品名 = 品番"], ["1920", "出来上り寸法"], ["AJ B", "フック"], ["3.6", "レール m 数"], [curtainPo.number, "発注番号"], ["架空内装工業", "宛先"]]) ok(t.includes(w), `${what} (${w})`);
  const dup = await act(staff, () => PA.duplicatePurchaseOrder(curtainPo.id));
  const copy = db().purchaseOrders.find((p) => p.copiedFrom === curtainPo.id);
  ok(!dup.err && copy?.formSheet?.kind === "curtain" && copy.formSheet.curtain.rows.length === 1, "複製すると様式と縫製の仕様も写る");
}

section("② フリーハンド用・建具注文表: 印刷用の用紙 → 取り込み → 送る PDF");
{
  const lines = JSON.stringify([{ name: "網戸新調 一式", qty: "1", unit: "式", orderId: "o_pf1", itemCategory: "fusuma" }]);
  const r = await act(staff, () => PA.savePurchaseOrder(null, form({ supplierId: "sup_pfb", issuedOn: today, deliveryPlace: "現場入れ 架空邸 (O-2031-pf1)", deliveryAddress: "熊本県架空市架空町7-7", storeId: S, lines, intent: "draft", formSheet: JSON.stringify({ kind: "tategu", subject: "網戸 張替え", body: "色 シルバー" }) })));
  ok(r.msg?.includes("下書きで保存"), "建具注文表を下書きで保存");
  let po = db().purchaseOrders.find((p) => p.supplierId === "sup_pfb");
  const blank = await PDF.purchaseOrderPdfBytes(db(), po);
  ok((await pageSize(blank)).landscape, "建具注文表の用紙は A4 横");
  const bt = pdfText(blank);
  ok(bt.includes("建 具 注 文 表") && bt.includes("架空建具") && bt.includes("架空邸 (O-2031-pf1)") && bt.includes(po.number) && bt.includes("面材") && !bt.includes("下書き"), "発注先・現場名・発注番号・項目を印字 (手書きの用紙に「下書き」の透かしを入れない)");
  const fax = await act(staff, () => PA.recordManualSend(po.id, form({ to: "0962220000", key: "k1", confirm: "on" })));
  ok(fax.err?.includes("撮影・スキャンして取り込んで"), "取り込む前は FAX (FAX 機の記録も) で送れない");
  // 取り込み: 写真 (PNG) と PDF 1 ページ
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await SC.addPoScan(staff, db(), po.id, png, "手書き.png");
  const one = await PDFDocument.create();
  one.addPage([595, 842]);
  await SC.addPoScan(staff, db(), po.id, Buffer.from(await one.save()), "スキャン.pdf");
  let bad = "";
  try {
    await SC.addPoScan(staff, db(), po.id, Buffer.from("not a file"), "x.txt");
  } catch (e) {
    bad = e.message;
  }
  ok(bad.includes("PDF・JPEG・PNG"), "PDF・写真でないファイルは断る");
  po = db().purchaseOrders.find((p) => p.id === po.id);
  eq(po.formSheet.scans.map((s) => s.name), ["手書き.png", "スキャン.pdf"], "取り込んだ順に残す");
  const sent = await PDF.purchaseOrderPdfBytes(db(), po);
  eq((await pageSize(sent)).pages, 2, "送る PDF = 取り込んだ発注書 (写真 1 枚 + PDF 1 ページ)");
  ok((await pageSize(await PDF.purchaseOrderPdfBytes(db(), po, { blank: true }))).landscape, "blank = 印刷用の用紙をもう一度");
  const fax2 = await act(staff, () => PA.recordManualSend(po.id, form({ to: "0962220000", key: "k2", confirm: "on" })));
  ok(fax2.msg?.includes("FAX 機で送信したことを記録"), `取り込んだら FAX (記録) で送れる (${fax2.msg ?? fax2.err})`);
  const f = db().faxMessages.find((x) => x.purchaseOrderId === po.id);
  ok(f && fs.statSync(path.join(work, "uploads", f.fileKey)).size > 0, "送った PDF を FAX の記録に残す");
  eq(db().purchaseOrders.find((p) => p.id === po.id).status, "sent", "発注書は送信済み");
  // 送ったあとに取り込み直す → 訂正版
  const r2 = await SC.addPoScan(staff, db(), po.id, png, "書き直し.png");
  ok(r2.bumped && db().purchaseOrders.find((p) => p.id === po.id).version === 2, "送ったあとに取り込むと訂正版 (第2版)");
  const rm = await act(staff, () => PA.removePurchaseOrderScan(po.id, form({ key: r2.scan.key })));
  ok(rm.msg?.includes("外しました"), "取り込んだ発注書を外せる");
  const fh = F.cleanFormSheet({ kind: "freehand", subject: "アミ戸新調", body: "アミ戸新調\n枠:\nネット:\nモヘア:" });
  const fpo = { ...po, id: "po_fh", formSheet: fh, status: "draft" };
  const fb = await PDF.purchaseOrderPdfBytes(db(), fpo);
  const ft = pdfText(fb);
  ok(!(await pageSize(fb)).landscape && ft.includes("発 注 書") && ft.includes("御中") && ft.includes("モヘア:") && ft.includes("送信枚数") && ft.includes(staff.name), "フリーハンド用は A4 縦 (送信先 御中・FAX 番号・件名・現場名・担当・送信枚数・先に印字する文)");
}

section("⑤ LINE で送る (仕入先に登録した LINE・仕入先のグループ)");
{
  const po = db().purchaseOrders.find((p) => p.supplierId === "sup_pfb");
  const targets = LN.poLineTargets(db(), po);
  eq(targets.map((t) => t.kind), ["user"], "送り先 = 仕入先に登録した LINE");
  eq(LN.poLineTargets(db(), { supplierId: "sup_pfa" }).length, 0, "LINE を登録していない仕入先には送り先がない");
  eq(LN.parsePoDocId(LN.poDocId({ id: "po_abc", version: 3 })), { poId: "po_abc", version: 3 }, "リンクの ID = 発注書 + 版");
  const bad = await act(staff, () => PA.sendPurchaseOrderByLine(po.id, form({ to: `U${"b".repeat(32)}`, confirm: "on" })));
  ok(bad.err?.includes("送り先を選んで"), "登録していない宛先には送らない");
  const r = await act(staff, () => PA.sendPurchaseOrderByLine(po.id, form({ to: targets[0].to, confirm: "on" })));
  ok(r.msg?.includes("LINE で送信しました"), `LINE で送信 (${r.msg ?? r.err})`);
  const text = pushed.at(-1)?.messages?.[0]?.text ?? "";
  ok(text.includes("架空建具 御中") && text.includes(po.number) && text.includes("架空邸 (O-2031-pf1)") && text.includes("https://example.test/api/doc/purchase_order/"), "本文 = 宛先・発注番号・現場名・PDF のリンク");
  const d = db().deliveries.find((x) => x.relatedType === "purchase_order" && x.relatedId === po.id);
  ok(d?.status === "sent" && d.channel === "line", "送信履歴に残す");
  const again = await act(staff, () => PA.sendPurchaseOrderByLine(po.id, form({ to: targets[0].to, confirm: "on" })));
  ok(again.err?.includes("すでに LINE で送っています"), "同じ版の二度目は「もう一度送る」を選んだときだけ");
  const url = new URL(text.match(/https:\/\/example\.test\/api\/doc\/purchase_order\/\S+/)[0]);
  const id = decodeURIComponent(url.pathname.split("/").pop());
  eq(DL.verifyDocLink("purchase_order", id, url.searchParams.get("exp"), url.searchParams.get("sig")), "ok", "リンクの署名");
  const route = await imp("app/api/doc/[kind]/[id]/route.ts");
  const res = await route.GET(new Request(url.toString()), { params: Promise.resolve({ kind: "purchase_order", id }) });
  eq([res.status, res.headers.get("content-type")], [200, "application/pdf"], "リンクで発注書の PDF が開く (ログインなし)");
  await store.mutate((x) => {
    x.purchaseOrders.find((p) => p.id === po.id).version += 1;
  });
  const old = await route.GET(new Request(url.toString()), { params: Promise.resolve({ kind: "purchase_order", id }) });
  eq(old.status, 410, "訂正したあとの古いリンクは開かない");
}

section("勤怠: 打刻画面に役員 (管理者) を出さない");
{
  const admin = db().users.find((u) => u.active && u.role === "admin");
  ok(!PB.punchBoardRows(db(), new Date()).some((r) => r.userId === admin.id || r.user?.id === admin.id), "管理者 (区分の設定なし = 役員) は打刻画面に出ない");
  ok(PB.punchBoardRows(db(), new Date()).length > 0, "ほかの社員は出る");
  await store.mutate((x) => {
    x.settings = x.settings.filter((s) => s.id !== T.ATTENDANCE_SETTINGS_ID);
    x.settings.push({ id: T.ATTENDANCE_SETTINGS_ID, value: { profiles: { [admin.id]: { category: "craft" } } }, updatedAt: now });
  });
  ok(T.punchEmployees(db()).some((u) => u.id === admin.id), "区分を社員にした管理者は出る (設定で変えられる)");
}

section("請求額のお知らせの本文 (口座振替の支払先)");
{
  const text = [
    "次回振替額は以下の通りでございます。",
    "ご請求番号 :0000-111-222",
    "ご請求年月 :2031 年 3 月",
    "ご利用期間 :2 月 1 日-2 月 28 日",
    "次回振替額 :12,345 円",
    "(うち消費税分 : 1,122 円)",
    "【内訳】(今回分) :12,345 円",
    "振替日 :2031 年 4 月 5 日",
    "[領収金額のお知らせ]",
    "領収金額 :9,999 円 (うち消費税等相当額 909 円)",
    "振替日 :2031 年 2 月 28 日",
  ].join("\n");
  const a = NA.readNoticeAmount(text);
  eq(a, { amount: 12345, tax: 1122, billNo: "0000-111-222", billMonth: "2031-03", period: "2月1日-2月28日", dueDate: "2031-04-05" }, "請求額・消費税・請求番号・年月・利用期間・振替日 (後ろの領収金額は読まない)");
  eq(NA.noticeInvoiceNo(a), "0000-111-222 2031-03", "仕入請求書の請求書番号 = 請求番号 + 年月 (二重の登録を防ぐ)");
  eq(NA.readNoticeAmount("請求書を発行しました。こちらからご確認ください https://example.test"), undefined, "金額のないお知らせは読まない");
  eq(NA.readNoticeAmount("ご請求金額：5,500円（税込）\nお支払期限：2031/05/31").dueDate, "2031-05-31", "ほかの書き方 (ご請求金額・お支払期限)");
}

section("お知らせの請求額から仕入請求書を登録 → お知らせは取得済み");
{
  const IN = await imp("lib/bills/inbox.ts");
  const PU = await imp("lib/actions/purchases.ts");
  const manager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === S) ?? db().users.find((u) => u.active && u.role === "admin");
  await store.mutate((x) => {
    IN.addNotice(x, { id: "bn_pf1", month: "2031-03", sourceKey: "mail_pf1", receivedAt: "2031-03-18T05:31:00.000Z", subject: "【架空回線ご請求額のお知らせ】", fromAddress: "billing@example.test", text: "次回振替額 :12,345 円\n(うち消費税分 : 1,122 円)\n振替日 :2031 年 4 月 5 日", links: [], supplierId: "sup_pfa", storeId: S, status: "open" }, "system", now);
  });
  const r = await act(manager, () => PU.createPurchase(form({ back: "/purchases/new?notice=bn_pf1", noticeId: "bn_pf1", supplierId: "sup_pfa", storeId: S, invoiceDate: "2031-03-18", dueDate: "2031-04-05", amount: "12345", taxAmount: "1122", account: "通信費", supplierInvoiceNo: "pf-2031-03", intent: "save" })));
  const n = IN.billNotices(db()).find((x) => x.id === "bn_pf1");
  ok(r.msg?.includes("登録しました") && n.status === "done" && Boolean(n.purchaseId), `登録すると取得済みになり、登録した仕入請求書を覚える (${r.msg ?? r.err})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
lineServer.close();
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
