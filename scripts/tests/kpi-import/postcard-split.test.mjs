/**
 * 何枚か並べて撮影・スキャンしたアンケートはがきを、1 枚ずつに分けて読み取る (お客様のご要望 2026-12-13) と、
 * 画像の読み取りのモデル (最新の gpt-6.3-astra・文章とは別に覚える予備のモデル) のテスト
 *   node scripts/tests/kpi-import/postcard-split.test.mjs   (npm run test:kpi-import)
 * 1. はがきの範囲の整え方 (src/lib/postcard-layout.ts: 捨てる・重なり・並び・切り出し・向き・No. の照合)
 * 2. 一覧の中の同じはがき (markListDuplicates)
 * 3. AI のモデル (src/lib/ai/provider.ts): 画像・PDF は gpt-6.3-astra + detail "original"、文章は gpt-6.1-terra、
 *    予備に切り替えても文章と画像で別々に覚える・"original" を断られたら "high"・OPENAI_VISION_MODEL
 * 4. 画面の流れ (src/lib/actions/survey-bulk.ts): 分ける → 1 枚ずつ読む → 注意 (No. の違い・端が切れた) → 一時保存を消す。
 *    区切りの失敗・PDF のページ
 * AI はモックのサーバー (本物の OpenAI に接続しない)。データは一時フォルダーの JSON。はがきの画像は図形で作った架空のもの
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const require = createRequire(path.join(root, "package.json"));
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-postcard-split-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|AI_PROVIDER|AI_EFFORT|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "postcard-split-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  MAP_RENDER_CACHE_DIR: path.join(work, "map-render"),
  SESSION_SECRET: "test-secret-for-postcard-split",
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

const L = await imp("lib/postcard-layout.ts");

section("1. はがきの範囲の整え方");
{
  const b = (left, top, right, bottom, extra = {}) => ({ left, top, right, bottom, up: "top", cut: false, no: "", ...extra });
  const r = L.cleanCardBoxes([
    b(520, 40, 980, 480, { no: "14002" }),
    b(20, 500, 480, 960, { no: "14003" }),
    b(30, 30, 490, 470, { no: "14001" }),
    b(525, 45, 975, 470), // 2 枚目とほとんど重なる (同じはがきを 2 回) → 捨てる
    b(10, 10, 30, 30), // 小さすぎる
    { left: "x", top: 1, right: 2, bottom: 3 }, // 読めない
  ]);
  eq(r.boxes.map((x) => x.no), ["14001", "14002", "14003"], "形の整った範囲だけ残し、上の段から左から並べる");
  eq(r.dropped, 3, "捨てた数 (重なり・小さすぎる・読めない)");
  const odd = L.cleanCardBoxes([b(1200, -50, 480, 520, { up: "sideways" })]).boxes[0];
  eq([odd?.left, odd?.right, odd?.top, odd?.bottom, odd?.up], [480, 1000, 0, 520, "top"], "左右が逆・はみ出した範囲は直す・向きが分からなければ上");
  eq(L.cleanCardBoxes([b(30, 30, 490, 470, { no: " 14001 " })]).boxes[0].no, "14001", "No. の空白を外す");
  // 並び: 少し傾いて置いた 2 段 × 3 列 (中心の高さが少しずつ違う)
  const grid = L.cleanCardBoxes([b(700, 520, 980, 980), b(10, 40, 300, 480), b(360, 60, 650, 500), b(690, 30, 990, 470), b(20, 530, 300, 970), b(350, 510, 640, 960)]).boxes;
  eq(grid.map((x) => x.left), [10, 360, 690, 20, 350, 700], "上の段から順に、同じ段は左から (少し傾いていても同じ段)");
  eq(L.cleanCardBoxes("x").boxes, [], "配列でない答えは空");
  // 切り出し
  eq(L.cropRect(b(100, 200, 600, 900), 2000, 1000, 0.06), { left: 140, top: 158, width: 1120, height: 784 }, "画素にして、はがきの幅・高さの 6% 広げる");
  eq(L.cropRect(b(0, 0, 1000, 1000), 800, 600), { left: 0, top: 0, width: 800, height: 600 }, "画像の外には出さない");
  eq(["top", "right", "bottom", "left"].map(L.uprightRotation), [0, 270, 180, 90], "上の辺の向き → まっすぐにする回転");
  eq([L.postcardNoMismatch("14001", "No.14001"), L.postcardNoMismatch("14001", "14007"), L.postcardNoMismatch("", "14007"), L.postcardNoMismatch("14", "14007"), L.postcardNoMismatch("Ｔ６９８", "T698")], [false, true, false, false, false], "No. の照合 (全角・No. は同じ。どちらかが読めなければ比べない)");
}

section("2. 一覧の中の同じはがき");
{
  const SB = await imp("lib/survey-bulk.ts");
  const row = (docId, postcardNo, status = "ready", storeId = "koshi", scores) => ({ docId, postcardNo, status, storeId, scores, reasons: [] });
  const out = SB.markListDuplicates([row("d1", "14001"), row("d2", "１４００１"), row("d3", "14002"), row("d4", "14001", "duplicate"), row("d5", "14001", "ready", "tamana"), row("d6", undefined)]);
  eq(out.map((r) => r.status), ["duplicate", "duplicate", "ready", "duplicate", "ready", "ready"], "同じ店舗・同じ No. で記入内容も同じ 2 枚は二重 (登録済み・ほかの店舗・No. なしは比べない)");
  ok(out[0].reasons[0].includes("記入内容も同じ"), "理由を先頭に出す");
  const diff = SB.markListDuplicates([row("a", "14001", "ready", "koshi", [5, 5, 5, 5]), row("b", "14001", "ready", "koshi", [3, 3, 3, 3])]);
  eq(diff.map((r) => r.status), ["check", "check"], "同じ番号でも記入内容が違えば見比べて登録できる");
}

/* ---------------- モックの OpenAI ---------------- */
const requests = [];
let reply = () => ({ status: 500, body: { error: { message: "no handler" } } });
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      /* */
    }
    const images = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url");
    const rec = { model: body.model, schema: body.response_format?.json_schema?.name, details: images.map((p) => p.image_url.detail), effort: body.reasoning_effort };
    requests.push(rec);
    const r = reply(rec, body);
    res.writeHead(r.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(r.body ?? { model: body.model, choices: [{ message: { content: JSON.stringify(r.json) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const aiOn = () => Object.assign(process.env, { OPENAI_API_KEY: "sk-test-mock", OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` });
const P = await imp("lib/ai/provider.ts");

section("3. AI のモデル");
{
  aiOn();
  const img = { type: "image", mediaType: "image/png", base64: (await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).png().toBuffer()).toString("base64") };
  const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
  const ask = () => P.generateJson({ system: "s", parts: [img, { type: "text", text: "t" }], schema, schemaName: "t", maxTokens: 100 });
  reply = () => ({ json: { a: "ok" } });
  requests.length = 0;
  let r = await ask();
  eq([r.model, requests[0].model, requests[0].details, requests[0].effort], ["gpt-6.3-astra", "gpt-6.3-astra", ["original"], "low"], "画像の読み取りは最新の gpt-6.3-astra・画像は縮小せずに読む (detail original)");
  requests.length = 0;
  await P.generateText({ system: "s", messages: [{ role: "user", content: "こんにちは" }] }).catch(() => undefined);
  eq(requests[0]?.model, "gpt-6.1-terra", "文章だけの依頼は今までどおり gpt-6.1-terra");
  eq([P.aiStatus().visionModel, P.aiStatus().model], ["gpt-6.3-astra", "gpt-6.1-terra"], "接続の状態に、画像の読み取りのモデルも出す");
  // 最新のモデルが使えないキー → 予備のモデル。文章の予備と画像の予備は別々に覚える
  reply = (rec) => (rec.model === "gpt-6.3-astra" ? { status: 404, body: { error: { message: "The model `gpt-6.3-astra` does not exist", code: "model_not_found" } } } : rec.model === "gpt-6.1-terra" && !rec.details.length ? { status: 404, body: { error: { message: "model not found", code: "model_not_found" } } } : { json: { a: "ok" } });
  requests.length = 0;
  r = await ask();
  eq([r.model, requests.map((q) => q.model)], ["gpt-6.2-astra", ["gpt-6.3-astra", "gpt-6.2-astra"]], "gpt-6.3-astra が使えなければ gpt-6.2-astra");
  requests.length = 0;
  await P.generateText({ system: "s", messages: [{ role: "user", content: "t" }] }).catch(() => undefined);
  eq(requests.map((q) => q.model), ["gpt-6.1-terra", "gpt-4.1"], "文章の予備 (gpt-4.1) に切り替わっても…");
  requests.length = 0;
  r = await ask();
  eq(requests.map((q) => q.model), ["gpt-6.2-astra"], "…画像の読み取りは gpt-4.1 にならない (覚えた画像の予備のモデルから)");
  // detail "original" を断られたら、同じモデルで "high"
  reply = (rec) => (rec.details.includes("original") ? { status: 400, body: { error: { message: "Invalid value for 'detail': 'original' is not supported for this model." } } } : { json: { a: "ok" } });
  requests.length = 0;
  process.env.OPENAI_VISION_MODEL = "gpt-6.1-terra";
  r = await ask();
  eq([r.model, requests.map((q) => `${q.model}:${q.details[0]}`)], ["gpt-6.1-terra", ["gpt-6.1-terra:original", "gpt-6.1-terra:high"]], "OPENAI_VISION_MODEL で決めたモデル・original を断られたら high で読み直す");
  delete process.env.OPENAI_VISION_MODEL;
  // gpt-4.1 は original に対応しない → はじめから high
  process.env.OPENAI_MODEL = "gpt-4.1";
  reply = () => ({ json: { a: "ok" } });
  requests.length = 0;
  await ask();
  eq(requests.map((q) => `${q.model}:${q.details[0]}`), ["gpt-4.1:high"], "OPENAI_MODEL を決めていれば画像もそのモデル (gpt-4.1 は detail high)");
  delete process.env.OPENAI_MODEL;
  // 「接続を確認」で覚えた予備のモデルを忘れ、最新のモデルから試し直す
  requests.length = 0;
  await P.testConnection();
  requests.length = 0;
  await ask();
  eq(requests.map((q) => q.model), ["gpt-6.3-astra"], "「接続を確認」のあとは最新の gpt-6.3-astra から (環境変数で決めたモデルは覚えない)");
}

/* ---------------- 画面の流れ ---------------- */
section("4. 何枚か並べた写真 → 1 枚ずつ読む");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const now = new Date().toISOString();
await store.mutate((x) => {
  x.users.push({ id: "u_ps_admin", name: "試験 管理者", email: "u_ps_admin@example.test", role: "admin", title: "admin", storeId: x.stores.find((s) => s.kind === "hq")?.id ?? S, active: true, createdAt: now, updatedAt: now });
});
const admin = db().users.find((u) => u.id === "u_ps_admin");
const A = await imp("lib/actions/survey-bulk.ts");
const SB = await imp("lib/survey-bulk.ts");
const storage = await imp("lib/storage.ts");
const UP = await imp("lib/survey-bulk-upload.ts");
const as = async (fn) => {
  globalThis.__testUser = admin;
  try {
    return await fn();
  } finally {
    globalThis.__testUser = undefined;
  }
};
/** 灰色の机に白いはがき (上の辺に黒い帯 = 向きの目印) を並べた写真 */
async function photo(width, height, cards) {
  const comps = [];
  for (const c of cards) {
    const w = c.right - c.left;
    const h = c.bottom - c.top;
    const band = c.up === "right" ? { left: w - 30, top: 0, width: 30, height: h } : { left: 0, top: 0, width: w, height: 30 };
    const card = await sharp({ create: { width: w, height: h, channels: 3, background: "#fafafa" } })
      .composite([{ input: await sharp({ create: { width: band.width, height: band.height, channels: 3, background: "#111" } }).png().toBuffer(), left: band.left, top: band.top }])
      .png()
      .toBuffer();
    comps.push({ input: card, left: c.left, top: c.top });
  }
  return sharp({ create: { width, height, channels: 3, background: "#9a9a9a" } }).composite(comps).jpeg({ quality: 90 }).toBuffer();
}
const W = 2400;
const H = 1600;
const px = [
  { left: 120, top: 100, right: 760, bottom: 1500, up: "top" },
  { left: 880, top: 100, right: 1520, bottom: 1500, up: "top" },
  { left: 1600, top: 400, right: 2300, bottom: 900, up: "right" }, // 横向きに置いたはがき
];
const norm = (c) => ({ left: Math.round((c.left / W) * 1000), top: Math.round((c.top / H) * 1000), right: Math.round((c.right / W) * 1000), bottom: Math.round((c.bottom / H) * 1000), up: c.up, cut: false });
async function upload(name, bytes, ext, pages = 1) {
  const key = `pc${randomBytes(8).toString("hex")}`;
  await storage.putObject(UP.postcardUploadKey(admin.id, key, ext), bytes);
  await storage.putObject(UP.postcardUploadKey(admin.id, key, "json"), Buffer.from(JSON.stringify({ name, ext, pages, storeId: S, at: now })));
  return key;
}
const reading = (no) => ({ postcardNo: no, orderNumber: "", answeredOn: "2031-05-20", phoneScore: 5, salesScore: 4, craftsmanScore: 5, finishScore: 5, priorityList: ["対応"], priorityOther: "", mediaList: ["チラシ"], mediaOther: "", wouldUseAgain: "はい", comment: "", salesName: "", craftsmanName: "", commentTags: [], commentTone: "neutral", confidence: 0.95, warnings: [] });
const userDir = path.join(work, "uploads", "imports", "postcards", admin.id);
{
  aiOn();
  const key = await upload("並べた写真.jpg", await photo(W, H, px), "jpg");
  const nos = ["14001", "14002", "14003"];
  let readN = 0;
  const readSizes = [];
  reply = (rec, body) => {
    if (rec.schema === "postcard_layout") return { json: { count: 3, cards: px.map((c, i) => ({ ...norm(c), no: nos[i] })), warnings: [] } };
    if (rec.schema === "ichijoya_survey_postcard") {
      const url = body.messages[1].content.find((p) => p.type === "image_url").image_url.url;
      readSizes.push(url.length);
      const text = body.messages[1].content.find((p) => p.type === "text").text;
      ok(text.includes("1 枚分を切り出した"), `${readN + 1} 枚目: 切り出したはがきだと AI に伝える`);
      readN += 1;
      // 3 枚目は、区切りのときに見た No. と違う No. を読んだことにする
      return { json: reading(readN === 3 ? "14009" : nos[readN - 1]) };
    }
    return { status: 500, body: { error: { message: "unexpected" } } };
  };
  requests.length = 0;
  const sp = await as(() => A.splitPostcardPage(key, 1));
  eq([sp.ok, sp.cards], [true, 3], "3 枚に分ける");
  ok(sp.message.includes("3 枚のはがき"), "分けた枚数を知らせる");
  const lay = requests.find((q) => q.schema === "postcard_layout");
  eq([lay?.model, lay?.details], ["gpt-6.3-astra", ["original"]], "区切りも画像の読み取りのモデル (gpt-6.3-astra)");
  const files = fs.readdirSync(userDir).filter((f) => f.startsWith(key)).sort();
  eq(files, [`${key}.jpg`, `${key}.json`, `${key}.p1.json`, `${key}.p1c1.jpg`, `${key}.p1c2.jpg`, `${key}.p1c3.jpg`], "分けた画像を一時保存に置く");
  const m1 = await sharp(path.join(userDir, `${key}.p1c1.jpg`)).metadata();
  const m3 = await sharp(path.join(userDir, `${key}.p1c3.jpg`)).metadata();
  ok(m1.width >= 640 && m1.width <= 640 * 1.13 && m1.height >= 1400 && m1.height <= 1400 * 1.13, `元の大きさのまま少し広めに切り出す (${m1.width}×${m1.height})`);
  ok(m3.height > m3.width, `横向きに置いたはがきは縦 (まっすぐ) に回す (${m3.width}×${m3.height})`);
  const { data: top } = await sharp(path.join(userDir, `${key}.p1c3.jpg`)).extract({ left: Math.round(m3.width * 0.3), top: Math.round(m3.height * 0.08), width: Math.round(m3.width * 0.4), height: 8 }).greyscale().raw().toBuffer({ resolveWithObject: true });
  ok(top.reduce((a, v) => a + v, 0) / top.length < 90, "回したあと、目印の帯 (はがきの上の辺) が上に来る");
  // 同じページを分け直しても (画面の読み込み直し) 失敗しない
  const again = await as(() => A.splitPostcardPage(key, 1));
  eq([again.ok, again.cards], [true, 3], "同じページを分け直せる (前の結果を置き換える)");
  // 1 枚ずつ読む
  const ids = [];
  for (let c = 1; c <= 3; c++) {
    const r = await as(() => A.readPostcardPage(key, 1, c));
    ok(r.ok && !r.failed && r.docId, `${c} 枚目を読み取る`);
    ids.push(r.docId);
  }
  const docs = ids.map((id) => db().documents.find((d) => d.id === id));
  eq(docs.map((d) => d.fileName), ["並べた写真 (1／3).jpg", "並べた写真 (2／3).jpg", "並べた写真 (3／3).jpg"], "ファイル名に何枚目か");
  eq(docs.map((d) => d.extracted._split?.card), [1, 2, 3], "どの写真の何枚目かを残す");
  eq(docs.map((d) => d.extracted.postcardNo), ["14001", "14002", "14009"], "1 枚ずつ読んだ値");
  ok(docs.every((d) => db().attachments.some((a) => a.parentType === "document" && a.parentId === d.id && a.contentType === "image/jpeg")), "切り出した はがきの画像を取込書類の写真に残す");
  ok(docs[2].extracted._aiWarnings[0]?.includes("No.14003 に見えたはがきを、No.14009"), "区切りで見た No. と読んだ No. が違えば注意");
  eq([docs[0].extracted._aiWarnings.length, SB.postcardRow(db(), admin, docs[2]).status], [0, "check"], "違わなければ注意なし・違えば要確認");
  eq(fs.readdirSync(userDir).filter((f) => f.startsWith(key)).sort(), [`${key}.jpg`, `${key}.json`, `${key}.p1.json`], "読んだ はがきの画像は一時保存から消す");
  await as(() => A.cancelPostcardUpload(key));
  eq(fs.readdirSync(userDir).filter((f) => f.startsWith(key)), [], "終わったら一時保存をすべて消す");
  const r = await as(() => A.readPostcardPage(key, 1, 1));
  eq(r.ok, false, "消したあとは読めない");
}

section("5. 区切りの失敗・見つからない・切れたはがき・PDF");
{
  // AI が失敗 → 全体を 1 枚として読む (注意つき)
  const key = await upload("失敗.jpg", await photo(W, H, px.slice(0, 1)), "jpg");
  reply = (rec) => (rec.schema === "postcard_layout" ? { status: 400, body: { error: { message: "bad request" } } } : { json: reading("14100") });
  let sp = await as(() => A.splitPostcardPage(key, 1));
  eq([sp.ok, sp.cards], [true, 0], "区切りに失敗したら分けない (全体を 1 枚として読む)");
  ok(sp.message.includes("全体を 1 枚"), "そのことを知らせる");
  let r = await as(() => A.readPostcardPage(key, 1));
  let d = db().documents.find((x) => x.id === r.docId);
  ok(d.extracted._aiWarnings[0]?.includes("区切りを確かめられなかった"), "読み取ったはがきにも注意を付ける");
  eq(SB.postcardRow(db(), admin, d).status, "check", "要確認になる");
  await as(() => A.cancelPostcardUpload(key));
  // はがきが見つからない
  const k2 = await upload("机.jpg", await photo(W, H, []), "jpg");
  reply = (rec) => (rec.schema === "postcard_layout" ? { json: { count: 0, cards: [], warnings: [] } } : { json: reading("") });
  sp = await as(() => A.splitPostcardPage(k2, 1));
  eq([sp.cards, sp.message.includes("見つかりませんでした")], [0, true], "はがきが見つからなければ知らせる");
  await as(() => A.cancelPostcardUpload(k2));
  // 端が切れたはがき・枚数が合わない
  const k3 = await upload("切れた.jpg", await photo(W, H, px.slice(0, 2)), "jpg");
  reply = (rec) => (rec.schema === "postcard_layout" ? { json: { count: 3, cards: [{ ...norm(px[0]), no: "" }, { ...norm(px[1]), cut: true, no: "" }], warnings: [] } } : { json: reading("14201") });
  sp = await as(() => A.splitPostcardPage(k3, 1));
  eq(sp.cards, 2, "見つかった 2 枚に分ける");
  r = await as(() => A.readPostcardPage(k3, 1, 2));
  d = db().documents.find((x) => x.id === r.docId);
  ok(d.extracted._aiWarnings[0]?.includes("端が写真の外"), "端が切れたはがきは注意");
  ok(d.extracted._aiWarnings.some((w) => w.includes("3 枚に見えますが、2 枚に分けました")), "枚数が合わなければ注意");
  await as(() => A.cancelPostcardUpload(k3));
  // PDF (複合機で 1 ページに 2 枚並べてスキャン)
  const pdf = await PDFDocument.create();
  const pg = pdf.addPage([842, 595]);
  const jpg = await pdf.embedJpg(await photo(W, H, px.slice(0, 2)));
  pg.drawImage(jpg, { x: 0, y: 0, width: 842, height: 595 });
  const k4 = await upload("スキャン.pdf", Buffer.from(await pdf.save()), "pdf", 1);
  reply = (rec) => (rec.schema === "postcard_layout" ? { json: { count: 2, cards: px.slice(0, 2).map((c) => ({ ...norm(c), no: "" })), warnings: [] } } : { json: reading("14301") });
  sp = await as(() => A.splitPostcardPage(k4, 1));
  eq(sp.cards, 2, "PDF のページも 2 枚に分ける");
  const m = await sharp(path.join(userDir, `${k4}.p1c1.jpg`)).metadata();
  ok(m.width > 700, `PDF のページは大きな画像にしてから分ける (はがき 1 枚の幅 ${m.width}px)`);
  r = await as(() => A.readPostcardPage(k4, 1, 1));
  eq(db().documents.find((x) => x.id === r.docId)?.fileName, "スキャン (1／2).jpg", "PDF から分けたはがきも 1 枚ずつ取込書類に");
  await as(() => A.cancelPostcardUpload(k4));
  // AI のキーがない → 分けない (メッセージなし。今までどおり全体を 1 枚として読む)
  delete process.env.OPENAI_API_KEY;
  const k5 = await upload("キーなし.jpg", await photo(W, H, px.slice(0, 1)), "jpg");
  sp = await as(() => A.splitPostcardPage(k5, 1));
  eq([sp.ok, sp.cards, sp.message], [true, 0, ""], "AI のキーがなければ分けない");
  await as(() => A.cancelPostcardUpload(k5));
  eq(fs.readdirSync(userDir), [], "一時保存は残らない");
}

server.close();
fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
