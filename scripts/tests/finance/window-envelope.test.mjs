/**
 * 窓付き封筒に合わせた請求書・納品書の印字位置 (お客様のご要望 2026-12-03) のテスト
 *   node scripts/tests/finance/window-envelope.test.mjs   (npm run test:finance)
 * 1. 窓の計算 (src/lib/pdf/window-envelope.ts): 3 つ折りの紙が封筒の中のどこに寄っても見えるところ・見えうるところ
 * 2. 宛名の行の分け方 (長い住所・長いお名前・敬称・建物名)
 * 3. PDF: 宛名の文字がすべて窓に入る・窓から見えうるところに宛名のほかのものがない (請求書・納品書・見積書 = 2026-12-07「■4」)・印刷の倍率
 * 名前・住所は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";
import { PDFDocument } from "pdf-lib";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-window-test-"));
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, { DATA_BACKEND: "json", DATA_FILE_NAME: "window-test-db.json", FILE_STORAGE_DIR: path.join(work, "uploads"), DB_SNAPSHOT: "off", ICHIJOYA_DATA_DB: "off", CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"), TZ: "Asia/Tokyo" });
process.chdir(work);
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") } });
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
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg}\n      ${JSON.stringify(a)}\n   ≠  ${JSON.stringify(b)}`);
const section = (t) => console.log(`\n${t}`);

const W = await imp("lib/pdf/window-envelope.ts");
const RN = await imp("lib/pdf/render.ts");
const E = W.WINDOW_ENVELOPE;

/* ================================================================== */
section("1. 窓の計算");
{
  eq([E.width, E.height, E.window.width, E.window.height], [235, 120, 90, 45], "長形3号 120 × 235mm・窓 45 × 90mm");
  eq(W.windowVisible, { left: 24, top: 12, right: 89, bottom: 36 }, "紙が左右 25mm・上下 21mm 動いても必ず見えるところ");
  ok(W.windowSafe.left >= 24 && W.windowSafe.right <= 89 && W.windowSafe.top >= 12 && W.windowSafe.bottom <= 36, "宛名を書くところは、必ず見えるところの中");
  ok(W.windowSafe.left >= 24.6 && W.windowSafe.top >= 13.4, "写真での実測 (左 24.6mm・上 13.4mm) でも窓の中");
  ok(W.windowReach.right >= 24.6 + 90 && W.windowReach.bottom >= 13.4 + 45, "見えうるところは、実測の窓も含む");
}

/* ================================================================== */
section("2. 宛名の行の分け方");
{
  const pt = (mm) => (mm * 72) / 25.4;
  const box = { width: pt(W.windowSafe.right - W.windowSafe.left), height: pt(W.windowSafe.bottom - W.windowSafe.top) };
  const lay = (a) => W.layoutAddress(a, box, W.approxMeasure);
  const a = lay({ zip: "〒862-0000", address: "熊本市中央区架空本町12-83", name: "㈱架空ハウス", honorific: "御中" });
  eq([a.preset === W.ADDRESS_PRESETS[0], a.address.length, a.name.length], [true, 1, 1], "ふつうの宛名は一番大きい文字で 1 行ずつ");
  const b = lay({ zip: "〒869-0000", address: "菊池郡架空町大字架空1234-5 架空マンション壱番館 1203号室", name: "架空 花子", honorific: "様" });
  eq(b.address, ["菊池郡架空町大字架空1234-5", "架空マンション壱番館 1203号室"], "建物名の前の空白で分ける");
  eq(lay({ zip: "〒862-0000", address: "熊本市中央区架空本町12-83 架空ビル 201", name: "架空 花子", honorific: "様" }).address, ["熊本市中央区架空本町12-83", "架空ビル 201"], "建物名と部屋番号を離さない");
  const c = lay({ zip: "〒830-0000", address: "福岡県架空市架空町大字長い住所の町名がつづく町1234番地56 架空ビルディング南館 12階 総務部経理課", name: "医療法人社団架空会 架空総合リハビリテーション病院 事務部", honorific: "御中" });
  const j = (x) => x.join("").replace(/[ 　]/g, "");
  ok(c.height <= box.height && j(c.address).endsWith("総務部経理課") && j(c.name).endsWith("事務部"), "長い住所・お名前は文字を小さくして省かずに収める");
  const d = lay({ name: "架空", honorific: "様" });
  eq([d.zip, d.address, d.name], [undefined, [], ["架空"]], "住所の登録がなければお名前だけ");
  for (const n of [8, 12, 13, 14, 15, 18, 22, 26]) {
    const name = "架".repeat(n);
    const l = lay({ zip: "〒862-0000", address: "熊本市中央区架空本町12-83", name, honorific: "御中" });
    const tail = W.approxMeasure.width("御中", W.honorificSize(l.preset), false) + l.preset.name * 0.6;
    ok(l.name.join("") === name && l.name.every((x, i) => W.approxMeasure.width(x, l.preset.name, true) + (i === l.name.length - 1 ? tail : 0) <= box.width + 0.01), `${n} 文字のお名前と敬称が枠の幅に入る`);
  }
}

/* ================================================================== */
section("3. PDF");
const company = { name: "株式会社架空畳店", postalCode: "861-0000", address: "熊本県架空市架空町1-2-3", tel: "096-000-0000", fax: "096-000-0001", email: "info@example.com", website: "https://example.com", registrationNumber: "T1234567890123", store: { name: "架空店", postalCode: "861-0000", address: "熊本県架空市架空町1-2-3", phone: "096-000-0000" }, bankAccounts: [{ bank: "架空銀行", branch: "架空支店", type: "普通", number: "1234567", holder: "株式会社架空畳店" }] };
const base = { number: "INV-2031-0001", issuedOn: "2031-12-03", dueDate: "2032-01-31", transactionDate: "2031-12-02", customerName: "㈱架空ハウス", honorific: "御中", customerAddress: "熊本市中央区架空本町12-83", customerPostal: "862-0000", siteAddress: "架空市架空123-4", title: "畳表替え・襖張替え", orderNumber: "O-2031-0001", items: [{ name: "畳表替え", qty: 6, unit: "畳", unitPrice: 9000, amount: 54000 }], subtotal: 54000, discount: 0, tax: 5400, total: 59400, company };
const cases = {
  ふつうの請求書: base,
  "長い住所・訂正版": { ...base, customerName: "架空 花子", honorific: "様", customerAddress: "菊池郡架空町大字架空1234-5 架空マンション壱番館 1203号室", corrected: true },
  "まとめ請求・長い社名": { ...base, customerName: "医療法人社団架空会 架空総合リハビリテーション病院 事務部", customerAddress: "福岡県架空市架空町大字長い住所の町名がつづく町1234番地56 架空ビルディング南館 12階 総務部経理課", transactionDate: undefined, transactionPeriod: { from: "2031-11-21", to: "2031-12-20" }, title: "畳表替え・襖張替え・障子張替え・網戸張替えほか 12 月分の工事一式" },
  住所なし: { ...base, customerName: "架空", honorific: "様", customerAddress: undefined, customerPostal: undefined },
  納品書: { ...base, delivery: true, dueDate: undefined, number: "O-2031-0001" },
};
/** 見積書も郵送するため同じ窓の位置 (お客様のご要望 2026-12-07「■4」) */
const quoteBase = { number: "Q-2031-0001", version: 1, issuedOn: "2031-12-03", validUntil: "2032-01-02", customerName: "架空 花子", honorific: "様", customerAddress: "架空市架空1-2", customerPostal: "861-0000", siteAddress: "架空市架空123-4", title: "畳表替え", items: base.items, subtotal: 54000, discount: 0, tax: 5400, total: 59400, company, staffName: "架空 太郎" };
const quoteCases = {
  見積書: quoteBase,
  "見積書・第2版・下書き・長い住所": { ...quoteBase, version: 2, draft: true, customerName: "医療法人社団架空会 架空総合リハビリテーション病院 事務部", honorific: "御中", customerAddress: "福岡県架空市架空町大字長い住所の町名がつづく町1234番地56 架空ビルディング南館 12階 総務部経理課" },
  "見積書・住所なし": { ...quoteBase, customerName: "架空", customerAddress: undefined, customerPostal: undefined },
};
let tools = true;
try {
  execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
  execFileSync("pdftoppm", ["-v"], { stdio: "ignore" });
} catch {
  tools = false;
}
const MM = 25.4 / 72;
/** 1 ページ目の言葉と位置 (mm) */
const words = (file) =>
  [...execFileSync("pdftotext", ["-bbox", "-l", "1", file, "-"]).toString().matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map((m) => ({ x0: m[1] * MM, y0: m[2] * MM, x1: m[3] * MM, y1: m[4] * MM, text: m[5] }));
/** 1 ページ目で色のついた点 (mm) の範囲 */
function ink(file) {
  const dpi = 72;
  execFileSync("pdftoppm", ["-gray", "-r", String(dpi), "-l", "1", "-singlefile", file, file.replace(/\.pdf$/, "")]);
  const buf = fs.readFileSync(file.replace(/\.pdf$/, ".pgm"));
  const head = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(buf.subarray(0, 40).toString("latin1"));
  const w = Number(head[1]);
  const h = Number(head[2]);
  const at = head[0].length;
  const out = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (buf[at + y * w + x] < 200) out.push([((x + 0.5) * 25.4) / dpi, ((y + 0.5) * 25.4) / dpi]);
  return out;
}
if (!tools) console.log("  (pdftotext・pdftoppm がないため PDF の確かめは省略)");
else {
  let n = 0;
  const all = [...Object.entries(cases).map(([l, d]) => [l, d, "invoice"]), ...Object.entries(quoteCases).map(([l, d]) => [l, d, "quote"])];
  for (const [label, data, kind] of all) {
    const f = path.join(work, `w${++n}.pdf`);
    const bytes = kind === "quote" ? await RN.renderQuotePdf(data) : await RN.renderInvoicePdf(data);
    fs.writeFileSync(f, bytes);
    const dots = ink(f);
    const reach = dots.filter(([x, y]) => x < W.windowReach.right && y < W.windowReach.bottom);
    ok(reach.length > 0 && reach.every(([x, y]) => x >= W.windowSafe.left - 0.3 && x <= W.windowSafe.right + 0.3 && y >= W.windowSafe.top - 0.3 && y <= W.windowSafe.bottom + 0.3), `${label}: 窓から見えうるところには宛名だけ・宛名は必ず見える枠の中`);
    let all = true;
    for (const dx of [0, 12, 25]) for (const dy of [0, 10, 21]) if (!reach.every(([x, y]) => x + dx >= E.window.left && x + dx <= E.window.left + 90 && y + dy >= E.window.top && y + dy <= E.window.top + 45)) all = false;
    ok(all, `${label}: 紙が封筒の中のどこに寄っても宛名の全体が窓から見える`);
    const addr = words(f).filter((x) => x.x1 <= W.windowReach.right && x.y1 <= W.windowReach.bottom).map((x) => x.text).join("");
    const j = (x) => (x ?? "").replace(/[ 　]/g, "");
    eq(addr, `${data.customerAddress && data.customerPostal ? `〒${data.customerPostal}` : ""}${j(data.customerAddress)}${j(data.customerName)}${data.honorific}`, `${label}: 郵便番号 → 住所 → お名前・敬称を省かずに印字`);
    const doc = await PDFDocument.load(bytes);
    eq([doc.getPageCount(), doc.catalog.getViewerPreferences()?.getPrintScaling()], [1, "None"], `${label}: 1 ページ・印刷の倍率の初期値は実際のサイズ`);
  }
  const qw = words(path.join(work, "w6.pdf"));
  const t = qw.filter((x) => /^[御見積書]+$/.test(x.text) && x.y0 < W.windowReach.bottom);
  ok(t.length > 0 && t.every((x) => x.x0 > W.windowReach.right), "見積書の表題は請求書と同じに右上 (窓から見えない)");
  const amt = qw.find((x) => x.text.includes("59,400"));
  ok(amt && amt.y0 > W.windowReach.bottom, "見積書の金額は窓の下 (窓から見えない)");
  ok(qw.some((x) => x.text.includes("太郎") && x.x0 > W.windowReach.right), "見積書の担当者は会社の欄 (右) に載せる");
  const DP = await imp("lib/doc-print.ts");
  const merged = await PDFDocument.load(await DP.mergePdfs([fs.readFileSync(path.join(work, "w1.pdf")), fs.readFileSync(path.join(work, "w5.pdf"))]));
  eq([merged.getPageCount(), merged.catalog.getViewerPreferences()?.getPrintScaling()], [2, "None"], "まとめて印刷の PDF も印刷の倍率の初期値は実際のサイズ");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${pass} 件 OK / ${fails.length} 件 NG`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
