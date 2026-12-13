/**
 * 請求書の受信箱: まとめてスキャンした PDF の取り込みと読み取り・Web 帳票のお知らせ (お客様のご要望 2026-12-13) のテスト
 *   node scripts/tests/finance/bills-bulk.test.mjs   (npm run test:finance)
 * 和暦の年の読み違いの直し (date-fix.ts)・ページの分け方の決まり (page-split.ts)・帳票の印と再送のお知らせ・「帳票」だけのお知らせ・
 * 8 MB ずつの送信 (upload.ts)・文字のない PDF を AI でページごとに見分けて分け、向きを直し、ページの画像で読む (モックの OpenAI)
 * データはこのファイルの中の架空の記録だけ (会社名・番号・アドレスはすべて作ったもの)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bills-bulk-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bills-bulk-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bills-bulk",
  CRON_SECRET: "test-cron-bills-bulk",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "next/server": path.join(root, "node_modules/next/server.js"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
const imp = (p) => jiti.import(path.join(root, "src", p));
const req = createRequire(path.join(root, "package.json"));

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

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const FIX = await imp("lib/bills/date-fix.ts");
const PS = await imp("lib/bills/page-split.ts");
const KIND = await imp("lib/bills/mail-kind.ts");
const MAIL = await imp("lib/bills/mail.ts");
const INBOX = await imp("lib/bills/inbox.ts");
const INTAKE = await imp("lib/bills/intake.ts");
const UP = await imp("lib/bills/upload.ts");
const REREAD = await imp("lib/bills/reread.ts");
const STORAGE = await imp("lib/storage.ts");
const EV = await imp("lib/evidence/evidence.ts");

const at = "2026-12-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
const sup = (id, name, email, o = {}) => ({ id, name, email, category: "材料", paymentTerms: "月末締め 翌月末払い", closingDay: 31, kind: "supplier", active: true, createdAt: at, updatedAt: at, ...o });
const SUPPLIERS = [
  sup("s1", "みなと建材株式会社", "keiri@minato-kenzai.example"),
  sup("s7", "いけ商事", "", { payProfile: { billSenders: ["keiri@ike-shoji.example"] } }),
  sup("s8", "つばさ内装", "tsubasa@tsubasa-naisou.example", { kind: "partner" }),
];
await store.mutate((x) => {
  for (const t of TABLES) x[t.collection] = [];
  x.settings = [];
  x.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("hq", "本部・ショールーム", "本部", "hq")];
  x.users = [admin, mgr];
  x.suppliers = SUPPLIERS.map((s) => ({ ...s }));
});
const db = () => store.getDb();
const docOf = (id) => db().documents.find((d) => d.id === id);

/* ---------------- 架空の PDF ---------------- */
const { PDFDocument, rgb } = req("pdf-lib");
const fontkit = req("@pdf-lib/fontkit");
const fontBytes = fs.readFileSync(path.join(root, "src/assets/fonts/NotoSansJP-Regular.ttf"));
async function makePdf(pages) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(fontBytes, { subset: true });
  for (const lines of pages) {
    const page = doc.addPage([595, 842]);
    lines.forEach((t, i) => page.drawText(t, { x: 60, y: 780 - i * 28, size: 14, font, color: rgb(0, 0, 0) }));
  }
  return Buffer.from(await doc.save());
}
/** 文字のない PDF (スキャンの代わり。線だけ) */
async function makeScan(n) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) {
    const page = doc.addPage([595, 842]);
    page.drawRectangle({ x: 60 + i * 10, y: 600, width: 300, height: 120, borderColor: rgb(0, 0, 0), borderWidth: 2 });
  }
  return Buffer.from(await doc.save());
}

/* =============================================================== */
section("和暦の年の読み違いを受け取った日から直す (fixBillDate)");
{
  const ref = "2026-12-12T09:49:00.000Z";
  const f = (d, o = {}) => FIX.fixBillDate(d, ref, { label: "請求日", ...o });
  eq([f("1996-12-10").date, f("1996-12-10").fixed], ["2026-12-10", true], "1996 年 (平成 8 年と読んだ「8年」) → 2026 年 (令和 8 年)");
  eq(f("2018-12-10").date, "2026-12-10", "2018 年 → 同じ月日のいちばん近い年");
  eq(f("2016-11-30").date, "2026-11-30", "「R.08.11.30」を 2016 年と読んだ → 2026 年");
  eq(f("2020-11-30").date, "2026-11-30", "2020 年 → 2026 年");
  eq([f("2026-11-30").date, f("2026-11-30").fixed, f("2026-11-30").warning], ["2026-11-30", undefined, undefined], "受け取った日に近い日付は変えない");
  const far = f("2026-03-01");
  ok(far.date === "2026-03-01" && !far.fixed && /離れています/.test(far.warning ?? ""), "同じ年で離れた日付は変えずに確かめてもらう");
  ok(/和暦の年の読み違い/.test(f("1996-12-10").warning ?? ""), "直したことを知らせる");
  eq(FIX.fixBillDate("1996-12-31", ref, { label: "支払期限", ahead: 120 }).date, "2026-12-31", "支払期限も直す");
  eq(f("2026-02-30").date, "2026-02-30", "読めない日付はそのまま");
}

section("スキャンした PDF のページの分け方の決まり (groupPages)");
{
  const P = (page, kind, o = {}) => ({ page, kind, rotation: 0, startsNew: kind === "first", ...o });
  // 同じ請求元・同じ日付の 3 通 (工事名と金額が別)。以前は 1 通にまとめていた
  eq(PS.groupPages([P(1, "first", { issuer: "株式会社 Aビルド" }), P(2, "first", { issuer: "Aビルド" }), P(3, "first", { issuer: "(株)Aビルド" })], 3).ranges, [[1, 1], [2, 2], [3, 3]], "同じ請求元でも別の請求書は別々に");
  // 請求書 + 別紙の精算書 + 修理明細書 (タイトルに「請求書」があっても添付)
  eq(PS.groupPages([P(1, "first", { issuer: "B自動車" }), P(2, "attachment", { issuer: "B自動車", startsNew: false }), P(3, "attachment", { issuer: "B自動車" })], 3).ranges, [[1, 3]], "別紙の明細書・精算書は同じ請求書");
  // 1/3・2/3・3/3 (請求元の読み違いがあってもページ番号が先)
  const g = PS.groupPages([P(1, "first", { issuer: "C商事", mark: [1, 3], rotation: 90 }), P(2, "continued", { issuer: "Cしょうじ株式会社", mark: [2, 3], rotation: 90 }), P(3, "first", { issuer: "C商事", mark: [3, 3], rotation: 270 })], 3);
  eq(g.ranges, [[1, 3]], "ページ番号 2/3・3/3 は続き");
  eq(g.rotations, [90, 90, 270], "ページごとの回転を返す");
  // 送付状 + 請求書・白紙の裏・請求元が変わる
  const g2 = PS.groupPages([P(1, "first", { issuer: "D材木" }), P(2, "blank", { startsNew: true }), P(3, "cover_letter", { issuer: "E建材" }), P(4, "first", { issuer: "E建材" }), P(5, "continued", { issuer: "F工業", startsNew: false }), P(6, "other", { issuer: "D材木", startsNew: false })], 6);
  eq(g2.ranges, [[1, 2], [3, 4], [5, 5], [6, 6]], "白紙は前の請求書・送付状は次の請求書と 1 通・請求元が変われば分ける");
  eq(PS.groupPages([], 2).ranges, [[1, 2]], "答えのないページは前の請求書に含める");
  eq([PS.parsePageMark("2/3"), PS.parsePageMark("Page. 3 / 4"), PS.parsePageMark("No.002"), PS.parsePageMark("3/2"), PS.parsePageMark("")], [[2, 3], [3, 4], [2, 0], undefined, undefined], "ページ番号の読み方");
  eq([PS.normRotation(-90), PS.normRotation(450), PS.normRotation("180"), PS.normRotation("x")], [270, 90, 180, 0], "回転の角度をそろえる");
  ok(!PS.differentIssuer("株式会社Aビルド", "Aビルド一級建築士事務所") && PS.differentIssuer("みなと建材", "ひかり資材") && !PS.differentIssuer("", "ひかり資材"), "請求元が違うかの判定 (読めなければ違うとは言わない)");
}

section("Web 帳票の「帳票ご確認のお願い」(「請求」と書かないお知らせ) と同じ帳票の再送");
{
  const text = "(株)一畳屋様\n以下の帳票が、まだダウンロードされていません。\nWeb帳票サービスへログインし、帳票をご確認ください。\nWeb帳票サービス ログインURL\nhttps://chohyo.example-bank.jp/ike/mypage/\n【ダウンロードされていない帳票】\n◆ 1件目\n[帳票No] R01000526_000007076\n[発行日] 2026/12/01\n[帳票ファイル名] 01_000007076_R01000526_000007076.pdf";
  const like = (from, subject = "【Web帳票サービス】帳票ご確認のお願い") => ({ fromAddress: from, subject, text, fileNames: [], bulk: false });
  eq(KIND.billMailKind(like("keiri@ike-shoji.example"), SUPPLIERS), "bill_notice", "登録した送信元からの「帳票ご確認のお願い」はお知らせ");
  eq(KIND.billMailKind(like("keiri@ike-shoji.example", "【Web帳票サービス】帳票公開のご案内"), SUPPLIERS), "bill_notice", "「帳票公開のご案内」もお知らせ");
  eq(KIND.billMailKind(like("x@rbtest.eco-serv.jp", "【◯◯ Web帳票サービス】帳票公開のご案内"), SUPPLIERS), "bill_notice", "楽楽明細のドメインからもお知らせ");
  eq(KIND.billMailKind(like("alert@unknown-sender.example"), SUPPLIERS), undefined, "登録のない差出人の「帳票」だけのメールはお知らせにしない (なりすまし対策)");
  eq(KIND.billMailKind(like("tsubasa@tsubasa-naisou.example"), SUPPLIERS), undefined, "協力業者は対象外");
  eq(KIND.noticeDocKeys(text), ["R01000526_000007076", "01_000007076_R01000526_000007076"], "帳票の印 (帳票No・帳票ファイル名)");
  eq(KIND.noticeDocKeys("請求書番号: INV-2026-11\n請求番号：A1234"), ["INV-2026-11", "A1234"], "請求書番号も帳票の印");
  const job = (n, day) => ({ kind: "bill_notice", sourceKey: `mail_9_${n}`, receivedAt: `2026-12-${day}T00:00:00.000Z`, fromAddress: "keiri@ike-shoji.example", fromName: "", subject: n === 1 ? "【Web帳票サービス】帳票公開のご案内" : "【Web帳票サービス】帳票ご確認のお願い", text, links: [], files: [], supplierId: "s7" });
  await MAIL.intakeBillMail(job(1, "01"));
  await MAIL.intakeBillMail(job(2, "05"));
  await MAIL.intakeBillMail(job(3, "09"));
  await MAIL.intakeBillMail(job(3, "09"));
  const list = INBOX.billNotices(db()).filter((x) => x.fromAddress === "keiri@ike-shoji.example");
  eq(list.length, 1, "同じ帳票の再送は 1 件にまとめる (取得が必要な一覧に重ねない)");
  eq(list[0].reminders?.map((r) => r.sourceKey), ["mail_9_3", "mail_9_2"], "再送のお知らせを記録する (新しい順・同じメールは 1 回)");
  ok(list[0].supplierId === "s7" && list[0].status === "open" && list[0].docKeys?.includes("R01000526_000007076"), "仕入先と帳票の印");
  eq(EV.evidenceDocs(db()).filter((e) => e.kind === "bill_notice").length, 1, "再送のお知らせは証憑を増やさない");
  ok(INBOX.noticeOfSource(db(), "mail_9_2")?.id === list[0].id, "再送のメールも記録済みとして見つかる (見直しで二重にしない)");
  // 別の帳票は別のお知らせ
  await MAIL.intakeBillMail({ ...job(4, "13"), text: text.replace(/000007076/g, "000007999") });
  eq(INBOX.billNotices(db()).filter((x) => x.fromAddress === "keiri@ike-shoji.example").length, 2, "別の帳票は別のお知らせ");
}

section("大きなファイルを 8 MB ずつ送る (receivePart)");
{
  const pdf = await makePdf([["請求書", "請求書番号: Z-1", "みなと建材株式会社", "御請求金額 1,100円"], ["請求書", "請求書番号: Z-2", "みなと建材株式会社", "御請求金額 2,200円"]]);
  const n = 3;
  const size = Math.ceil(pdf.length / n);
  const id = "abcdef0123456789abcd";
  const part = (i, o = {}) => ({ uploadId: id, index: i, total: n, size: pdf.length, name: "まとめてスキャン.pdf", chunk: pdf.subarray(i * size, Math.min(pdf.length, (i + 1) * size)), storeId: "", ...o });
  let r = await UP.receivePart(admin, db(), part(0, { uploadId: "../x" }));
  ok(r.status === 400, "送信の印が正しくなければ断る");
  r = await UP.receivePart(admin, db(), part(0, { size: 200 * 1024 * 1024 }));
  ok(r.status === 413 && /150 MB/.test(r.body.error ?? ""), "150 MB より大きなファイルは断る");
  r = await UP.receivePart(admin, db(), part(0));
  ok(r.body.ok && r.body.received === 1, "1 つ目のかけらを受け取る");
  r = await UP.receivePart(admin, db(), part(0));
  ok(r.body.ok, "同じかけらの送り直しは受け取ったことにする");
  r = await UP.receivePart(admin, db(), part(1));
  r = await UP.receivePart(admin, db(), part(2));
  ok(r.body.ok && r.body.ids?.length === 2, `最後のかけらでつないで取り込む (${r.body.ids?.length ?? r.body.error} 通)`);
  const ev = EV.findEvidence(db(), INBOX.billMeta(docOf(r.body.ids[0])).evidenceId);
  ok(ev.files.length === 1 && ev.files[0].size === pdf.length, "元のファイルのまま証憑に保存");
  const left = fs.existsSync(path.join(STORAGE.storageDir(), "imports/bills-upload/u_admin", id));
  ok(!left, "つないだあとはかけらを消す");
  // 1 つ足りない
  const id2 = "abcdef0123456789abce";
  await UP.receivePart(admin, db(), part(0, { uploadId: id2 }));
  r = await UP.receivePart(admin, db(), part(2, { uploadId: id2 }));
  ok(r.status === 400 && /届いていません/.test(r.body.error ?? ""), "かけらが足りなければ断る");
  // 大きなファイルの上限 (メール・FAX は 15 MB のまま)
  ok(INTAKE.BILL_UPLOAD_MAX === 150 * 1024 * 1024 && INTAKE.BILL_FILE_MAX === 15 * 1024 * 1024 && INTAKE.BILL_MAX_PAGES === 300, "画面からは 150 MB・300 ページ、メール・FAX は 15 MB");
}

section("文字のない PDF を AI でページごとに見分けて分け、向きを直し、ページの画像で読む (モックの OpenAI)");
{
  const http = req("node:http");
  const bodies = [];
  const server = http.createServer((rq, rs) => {
    let raw = "";
    rq.on("data", (c) => (raw += c));
    rq.on("end", () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const name = body.response_format?.json_schema?.name;
      const user = body.messages.find((m) => m.role === "user");
      const texts = (Array.isArray(user.content) ? user.content : []).filter((p) => p.type === "text").map((p) => p.text);
      let data;
      if (name === "ichijoya_bill_pages") {
        const pages = texts.map((t) => /^ページ (\d+):$/.exec(t)).filter(Boolean).map((m) => Number(m[1]));
        const ans = {
          1: { kind: "first", rotation: 90, issuer: "株式会社Aビルド", pageMark: "", startsNewInvoice: true },
          2: { kind: "first", rotation: 0, issuer: "Aビルド", pageMark: "1/2", startsNewInvoice: true },
          3: { kind: "continued", rotation: 180, issuer: "Aビルド", pageMark: "2/2", startsNewInvoice: false },
          4: { kind: "blank", rotation: 0, issuer: "", pageMark: "", startsNewInvoice: false },
        };
        data = { pages: pages.map((p) => ({ page: p, subject: "", amount: "", ...ans[p] })) };
      } else {
        data = { confidence: 0.95, warnings: [], supplier: "株式会社Aビルド", invoiceNumber: "", invoiceDate: "1996-12-10", dueDate: "", registrationNumber: "", supplierPostalCode: "", supplierAddress: "", supplierPhone: "", supplierFax: "", supplierEmail: "", bankName: "", bankBranch: "", bankAccountType: "", bankAccountNumber: "", bankAccountHolder: "", items: [], subtotal: 33000, taxAmount: 3300, amount: 36300, note: "" };
      }
      rs.writeHead(200, { "content-type": "application/json" });
      rs.end(JSON.stringify({ id: "c", model: "gpt-4.1", choices: [{ message: { role: "assistant", content: JSON.stringify(data) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
    });
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  Object.assign(process.env, { OPENAI_API_KEY: "sk-test-mock", OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, OPENAI_MODEL: "gpt-4.1" });
  try {
    const scan = await makeScan(4);
    const r = await INTAKE.intakeBill({ via: "upload", receivedAt: "2026-12-12T09:49:00.000Z", files: [{ name: "スキャン 4 ページ.pdf", bytes: scan }], userId: "u_admin" });
    const m0 = INBOX.billMeta(docOf(r.ids[0]));
    ok(r.ids.length === 1 && m0.split === "unclear" && m0.totalPages === 4 && !m0.text, "文字のない PDF は 1 通のまま (AI で分ける)");
    const rr = await INTAKE.readBillDoc(r.ids[0], "u_admin");
    ok(rr.queued && rr.ids.length === 2, `AI の答えで 2 通に分け、順に読み取る (${rr.ids.length} 通)`);
    const pageCalls = bodies.filter((b) => b.response_format?.json_schema?.name === "ichijoya_bill_pages");
    ok(pageCalls.length === 1 && pageCalls[0].messages[1].content.filter((p) => p.type === "image_url").length === 4, "ページの見分けは 4 枚の画像を 1 回で");
    for (let i = 0; i < 100 && INTAKE.billQueueLength() > 0; i++) await new Promise((res) => setTimeout(res, 100));
    eq(INTAKE.billQueueLength(), 0, "読み取りの順番待ちが終わる");
    const parts = rr.ids.map(docOf);
    eq(parts.map((d) => INBOX.billMeta(d).pages), [[1, 1], [2, 4]], "ページの範囲 (白紙は前の請求書)");
    ok(parts.every((d) => INBOX.billMeta(d).split === "ai" && INBOX.billMeta(d).pagesChecked), "AI で分けた・もう一度は聞かない");
    eq(parts.map((d) => INBOX.billMeta(d).rotatedPages ?? 0), [1, 1], "正しい向きに回したページの数");
    const bytesOf = async (d) => STORAGE.readObject(db().attachments.find((a) => a.parentId === d.id).storageKey);
    const p1 = await PDFDocument.load(await bytesOf(parts[0]));
    const p2 = await PDFDocument.load(await bytesOf(parts[1]));
    eq([p1.getPage(0).getRotation().angle, p2.getPages().map((p) => p.getRotation().angle)], [90, [0, 180, 0]], "分けた PDF のページを回す");
    const ev = EV.findEvidence(db(), m0.evidenceId);
    const orig = await PDFDocument.load((await STORAGE.readObject(ev.files[0].key)));
    ok(orig.getPages().every((p) => p.getRotation().angle === 0), "証憑の元のファイルは回さない");
    const reads = bodies.filter((b) => b.response_format?.json_schema?.name === "ichijoya_supplier_invoice");
    ok(reads.length === 2 && reads.every((b) => !b.messages[1].content.some((p) => p.type === "file")), "スキャンは PDF のまま渡さない");
    eq(reads.map((b) => b.messages[1].content.filter((p) => p.type === "image_url").length).sort(), [1, 3], "ページの画像で読む (1 ページと 3 ページ)");
    ok(reads.some((b) => JSON.stringify(b).includes("3 ページの書類です")), "何ページかの請求書はページ数を伝える");
    const d1 = docOf(rr.ids[0]);
    ok(d1.status === "extracted" && d1.extracted.invoiceDate === "2026-12-10" && d1.extracted.amount === 36300, `請求日の和暦の読み違いを直す (${d1.extracted.invoiceDate})`);
    ok((d1.extracted._warnings ?? []).some((w) => /1996-12-10/.test(w) && /2026-12-10/.test(w)), "直したことを確かめる注意に出す");
    ok(db().auditLogs.some((a) => /2 通: 1 \/ 2-4・2 ページを正しい向きに回しました/.test(a.summary)), "変更履歴に分け方と向きを残す");
    // 読み直し (12/12 の請求書の読み直し): 1 通に戻してから AI が見分け直す
    const before = bodies.length;
    const plan = await REREAD.rereadBills({ since: "2026-12-12", until: "2026-12-12", apply: false, userId: "system" });
    eq(plan.rows.map((x) => [x.action, x.pages, x.docs.length]), [["resplit", 4, 2]], "読み直しの一覧 (スキャンの元は 1 通に戻して分け直す)");
    const done = await REREAD.rereadBills({ since: "2026-12-12", until: "2026-12-12", apply: true, userId: "system" });
    for (let i = 0; i < 100 && INTAKE.billQueueLength() > 0; i++) await new Promise((res) => setTimeout(res, 100));
    const again = INBOX.billDocs(db()).filter((d) => INBOX.billMeta(d).origSha === m0.origSha);
    ok(done.queued.length === 1 && again.length === 2 && again.every((d) => d.status === "extracted") && bodies.length > before, `読み直して同じ 2 通に分け直す (${again.length} 通)`);
    // 登録済みの元は読み直さない
    await store.mutate((x) => {
      const d = x.documents.find((y) => y.id === again[0].id);
      d.status = "confirmed";
      d.linkedType = "purchase";
      d.linkedId = "p_x";
    });
    const plan2 = await REREAD.rereadBills({ since: "2026-12-12", until: "2026-12-12", apply: false, userId: "system" });
    eq(plan2.rows.map((x) => x.action), ["skip"], "登録済みの請求書のある元は読み直さない");
    // 文字のある PDF は今までどおり PDF のまま読む
    const textPdf = await makePdf([["請求書", "請求書番号: T-9", "みなと建材株式会社", "御請求金額 9,900円"]]);
    const r3 = await INTAKE.intakeBill({ via: "upload", receivedAt: "2026-12-12T09:49:00.000Z", files: [{ name: "文字あり.pdf", bytes: textPdf }], userId: "u_admin" });
    const n0 = bodies.length;
    await INTAKE.readBillDoc(r3.ids[0], "u_admin");
    const last = bodies.slice(n0);
    ok(last.length === 1 && last[0].messages[1].content.some((p) => p.type === "file") && !last.some((b) => b.response_format?.json_schema?.name === "ichijoya_bill_pages"), "文字のある PDF はページを見分けず PDF のまま読む");
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    await new Promise((res) => server.close(res));
  }
}

console.log(`\n${pass} 件 OK${fails.length ? ` / ${fails.length} 件 NG` : ""}`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  NG:", f);
  process.exit(1);
}
