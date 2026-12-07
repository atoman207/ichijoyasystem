/**
 * 経理の第 2 段階: 銀行の入出金明細の PDF・写真の取込 (文字のある PDF・AI の読み取りの確かめ・口座の振り分け) のテスト
 *   node scripts/tests/finance/bank-pdf.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (銀行・口座・名前・金額はすべて架空)。AI は呼ばない (bankReaderHooks.reader で代わりを渡す)。
 * source/ (お預かりした資料。リポジトリにない) があるときだけ、その中の PDF の読み取りも確かめる (中身は表示しない・AI に送らない)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bank-pdf-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bank-pdf-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  MAP_RENDER_CACHE_DIR: path.join(work, "render-cache"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bank-pdf",
  CRON_SECRET: "test-cron-bank-pdf",
  TZ: "Asia/Tokyo",
});
// AI のキー (どの名前でも) を外す: このテストは本物の AI を呼ばない
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_)/.test(k) || /(OPEN_?AI|OPEN_?API|ANTHROPIC|CLAUDE).*KEY$/i.test(k)) delete process.env[k];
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
const req = createRequire(path.join(root, "package.json"));
const { PDFDocument } = req("pdf-lib");
const fontkit = req("@pdf-lib/fontkit");
const FONT = fs.readFileSync(path.join(root, "src/assets/fonts/NotoSansJP-Regular.ttf"));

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
/** 比べるときはオブジェクトの項目の順を問わない */
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const eq = (a, b, msg) => ok(canon(a) === canon(b), canon(a) === canon(b) ? msg : `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
const section = (t) => console.log(`\n■ ${t}`);
async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    await fn();
    return { msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), sp: u.searchParams };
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
const upload = (fields, files) => {
  const fd = form(fields);
  for (const [name, buf] of files) fd.append("files", new File([buf], name));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const P = await imp("lib/bank/parse.ts");
const PDF = await imp("lib/bank/pdf.ts");
const L = await imp("lib/bank/lines.ts");
const EV = await imp("lib/evidence/evidence.ts");
const AIB = await imp("lib/ai/bank-statement.ts");
const A = await imp("lib/actions/bank.ts");

const at = "2026-09-01T00:00:00.000Z";
const office = { id: "u_office", name: "u_office", kana: "", role: "hq_staff", storeId: "hq", active: true, email: "u_office@example.test", createdAt: at, updatedAt: at };
const st = (id, name, kind = "store") => ({ id, code: id, name, shortName: name, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
async function reset() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店"), st("hq", "本部", "hq")];
  db.users = [office];
  await store.mutate((d) => {
    for (const k of Object.keys(d)) delete d[k];
    Object.assign(d, db);
  });
}
const db = () => store.getDb();
const yen = (n) => n.toLocaleString("en-US");

/* ---------------- 架空の明細の PDF (文字のある PDF) ---------------- */

/**
 * blocks: 口座ごと { bank, branchCode, number, period, rows: [{ date, desc, kana?, out?, in?, bal }], total?: { out, in }, perPage }
 * 見出しの言葉は字の間を空ける (「お 支 払 額」)・金額は右寄せ・摘要の下にカナ・口座の値は欄の名前の下 (表計算から保存した明細表の形)
 */
async function statementPdf(blocks) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(FONT, { subset: true });
  for (const b of blocks) {
    const per = b.perPage ?? 6;
    const chunks = [];
    for (let i = 0; i < b.rows.length; i += per) chunks.push(b.rows.slice(i, i + per));
    if (!chunks.length) chunks.push([]);
    chunks.forEach((rows, ci) => {
      const page = doc.addPage([842, 595]);
      const t = (s, x, y, size = 10) => page.drawText(s, { x, y: 595 - y, size, font });
      const r = (s, right, y, size = 10) => t(s, right - font.widthOfTextAtSize(s, size), y, size);
      t("普通預金お取引明細表", 330, 40, 14);
      t(b.period[0], 300, 60);
      if (ci === 0) {
        t("架空商事 様", 40, 80);
        t(b.bank, 600, 80);
        t("店番号", 43, 110);
        t("口座番号", 151, 110);
        t("口座残高", 300, 110);
        t(b.branchCode, 51, 125);
        t(b.number, 154, 125);
        t(yen(b.rows.at(-1)?.bal ?? 0), 300, 125);
      }
      t("年 月 日", 36, 150);
      t("摘   要", 222, 150);
      t("お 支 払 額", 418, 150);
      t("ご 入 金 額", 562, 150);
      t("残     高", 718, 150);
      let y = 172;
      for (const row of rows) {
        t(row.date, 32, y);
        t(row.desc, 103, y);
        if (row.out !== undefined) r(yen(row.out), 470, y);
        if (row.in !== undefined) r(yen(row.in), 615, y);
        r(yen(row.bal), 790, y);
        if (row.kana) t(row.kana, 103, y + 14);
        y += 32;
      }
      if (ci === chunks.length - 1 && b.total) {
        t("＊＊＊ お取引合計額 ＊＊＊", 103, y + 6);
        r(yen(b.total.out), 470, y + 6);
        r(yen(b.total.in), 615, y + 6);
      }
    });
  }
  return Buffer.from(await doc.save());
}

/** 文字のない PDF (スキャン・文字の読めない印刷の代わり。罫線だけ) */
async function blankPdf(pages) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([595, 842]);
    for (let y = 100; y < 800; y += 30) page.drawRectangle({ x: 40, y, width: 515, height: 1 });
  }
  return Buffer.from(await doc.save());
}

const tsvOf = (buf) => execFileSync("pdftotext", ["-tsv", "-q", "-", "-"], { input: buf }).toString("utf8");

const ROWS_A = [
  { date: "2026-10-02", desc: "振込", kana: "ｶｸｳ ﾀﾛｳ", in: 50000, bal: 150000 },
  { date: "2026-10-05", desc: "口座振替", kana: "ｶｸｳﾃﾞﾝﾘﾖｸ", out: 12345, bal: 137655 },
  { date: "2026-10-07", desc: "ATM", out: 30000, bal: 107655 },
  { date: "2026-10-10", desc: "振込", kana: "ﾐﾄﾞﾘ ｺｳﾑﾃﾝ", in: 220000, bal: 327655 },
  { date: "2026-10-15", desc: "手数料", out: 440, bal: 327215 },
  { date: "2026-10-20", desc: "振込", kana: "ｱｵﾊﾞ ﾊﾅｺ", in: 33000, bal: 360215 },
  { date: "2026-10-25", desc: "返済", kana: "ｶｸｳｶｼﾂｹ", out: 60000, bal: 300215 },
  { date: "2026-10-31", desc: "利息", in: 3, bal: 300218 },
];
const sum = (rows, k) => rows.reduce((a, r) => a + (r[k] ?? 0), 0);
const ROWS_B = [
  { date: "2026-10-03", desc: "振込", kana: "ｶｸｳ ｼﾖｳｼﾞ", in: 80000, bal: 580000 },
  { date: "2026-10-12", desc: "振替", out: 100000, bal: 480000 },
];
const blockA = { bank: "みどり銀行", branchCode: "123", number: "0001234", period: ["2026年10月1日から2026年10月31日まで"], rows: ROWS_A, total: { out: sum(ROWS_A, "out"), in: sum(ROWS_A, "in") }, perPage: 5 };
const blockB = { bank: "みどり銀行", branchCode: "123", number: "0005678", period: ["2026年10月1日から2026年10月31日まで"], rows: ROWS_B, total: { out: sum(ROWS_B, "out"), in: sum(ROWS_B, "in") } };

section("1. 文字のある PDF (単語の位置で列を決める)");
{
  const pdf = await statementPdf([blockA, blockB]);
  const { pages, words } = P.parsePdfTsv(tsvOf(pdf));
  eq(pages, 3, "ページの数 (口座 A が 2 ページ・口座 B が 1 ページ)");
  ok(words.length > 50 && words.every((w) => w.page >= 1 && w.h > 0), "単語と位置を読む");
  const parts = P.pdfTextStatements(words, { refDate: "2026-12-05" });
  eq(parts.length, 2, "口座ごとに分ける (口座番号が変わったら別の口座)");
  const [a, b] = parts;
  eq([a.errors, b.errors], [[], []], "誤りなし (残高がつながる・合計の行と合う)");
  eq(a.account, { branchCode: "123", last4: "1234", bankName: "みどり銀行", type: "ordinary" }, "口座の欄: 銀行名・店番号・口座番号の下 4 桁・科目 (欄の名前の下の値)");
  ok(!JSON.stringify(parts).includes("0001234"), "口座番号の全部は持たない");
  eq(a.lines.length, ROWS_A.length, "2 ページにまたがる明細をすべて読む (2 ページ目は見出しだけ)");
  eq(a.lines.map((l) => [l.date, l.dir, l.amount, l.balance]), ROWS_A.map((r) => [r.date, r.in ? "in" : "out", r.in ?? r.out, r.bal]), "日付・入出金・金額・残高 (右寄せの金額を正しい列に)");
  eq([a.lines[0].description, a.lines[0].payer, a.lines[2].payer], ["振込", "ｶｸｳ ﾀﾛｳ", undefined], "摘要の下のカナ = 振込依頼人名・支払先");
  eq([a.opening, a.from, a.to], [100000, "2026-10-01", "2026-10-31"], "前の残高 (最初の行から計算)・期間");
  eq([b.account?.last4, b.lines.length, b.part], ["5678", 2, "2 件目の口座"], "2 つ目の口座");
  ok(!a.lines.some((l) => /合計/.test(l.description)), "合計の行は明細にしない");

  // 列の読み違い・抜け: 残高がつながらない・合計が合わない → 取り込まない
  const broken = await statementPdf([{ ...blockA, rows: ROWS_A.map((r, i) => (i === 3 ? { ...r, bal: r.bal + 1000 } : r)) }]);
  const pb = P.pdfTextStatements(P.parsePdfTsv(tsvOf(broken)).words, { refDate: "2026-12-05" });
  ok(pb[0].errors.some((e) => /残高がつながらない行があります: 1 ページ 4 行目/.test(e)), `残高がつながらない行を示す (${pb[0].errors[0]})`);
  const total = await statementPdf([{ ...blockA, total: { out: blockA.total.out + 1, in: blockA.total.in } }]);
  const pt = P.pdfTextStatements(P.parsePdfTsv(tsvOf(total)).words, { refDate: "2026-12-05" });
  ok(pt[0].errors.some((e) => /合計の行.*合いません/.test(e)), `合計の行と合わない (${pt[0].errors[0]})`);

  // 新しい順に並んだ明細は古い順に並べ直す
  const desc = await statementPdf([{ ...blockA, rows: [...ROWS_A].reverse(), perPage: 10 }]);
  const pd = P.pdfTextStatements(P.parsePdfTsv(tsvOf(desc)).words, { refDate: "2026-12-05" });
  eq([pd[0].errors, pd[0].lines[0].date, pd[0].opening], [[], "2026-10-02", 100000], "新しい順の明細を並べ直す");

  // 見出しのない PDF (明細でない書類) → AI の設定がなければ断る
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(FONT, { subset: true });
  doc.addPage([595, 842]).drawText("お知らせ 来月から 窓口の 受付時間が 変わります。 架空の 文書で 明細の 表は ありません。", { x: 40, y: 700, size: 10, font });
  const memo = Buffer.from(await doc.save());
  const r = await PDF.readBankDocument("notice.pdf", memo, { refDate: "2026-12-05" });
  ok(/見出し.*見つかりません/.test(r.parts[0].errors[0] ?? ""), `見出しのない PDF は断る (${r.parts[0].errors[0]})`);
  const rr = await PDF.readBankDocument("broken.pdf", Buffer.from("%PDF-1.4 broken"), { refDate: "2026-12-05" });
  ok(/PDF を読めませんでした.*CSV/.test(rr.parts[0].errors[0] ?? ""), "壊れた PDF は断る");
}

section("2. AI の読み取りの確かめ (AI は読むだけ・計算はここで)");
const row = (date, content, w, d, bal, counterparty = "") => ({ date, time: "", content, counterparty, withdrawal: w, deposit: d, balance: bal });
const sec = (o) => ({ continued: false, bankName: "", branchName: "", accountType: "", accountNumber: "", holder: "", periodFrom: "", periodTo: "", statedCount: null, statedOutTotal: null, statedInTotal: null, rows: [], ...o });
const headA = { bankName: "みどり銀行", branchName: "本店", accountType: "普通", accountNumber: "0001234", holder: "カ）カクウシヨウジ", periodFrom: "2026-10-01", periodTo: "2026-10-31" };
const headB = { bankName: "みどり銀行", branchName: "本店", accountType: "当座", accountNumber: "0005678", holder: "カ）カクウシヨウジ", periodFrom: "2026-10-01", periodTo: "2026-10-31" };
const pagesOk = () => [
  { page: 1, note: "", sections: [sec({ ...headA, statedCount: 4, statedOutTotal: 12440, statedInTotal: 50000, rows: [row("2026-10-02", "振込", null, 50000, 150000, "ｶｸｳ ﾀﾛｳ"), row("2026-10-05", "口座振替", 12000, null, 138000, "ｶｸｳﾃﾞﾝﾘﾖｸ")] })] },
  { page: 2, note: "", sections: [sec({ continued: true, rows: [row("2026-10-15", "手数料", 440, null, 137560), row("2026-10-31", "利息", null, null, null)] })] },
];
{
  const clean = (pages) => pages.map((p) => P.cleanAiBankPage(p, p.page));
  // 2 ページ目の最後の行 (金額・残高なし) は読み取れない行
  let parts = P.aiBankStatements(clean(pagesOk()), "2026-12-05");
  ok(parts.length === 1 && /読み取れない行があります: 2 ページ 2 行目 \(金額が読めません\)/.test(parts[0].errors[0] ?? ""), `読めない行を示す (${parts[0].errors[0]})`);
  const good = pagesOk();
  good[1].sections[0].rows.pop();
  good[0].sections[0].statedCount = 3;
  parts = P.aiBankStatements(clean(good), "2026-12-05");
  eq([parts.length, parts[0].errors, parts[0].lines.length, parts[0].opening, parts[0].from, parts[0].to], [1, [], 3, 100000, "2026-10-01", "2026-10-31"], "続きのページを同じ口座にまとめる・前の残高 = 残高 − 入金 + 出金");
  eq(parts[0].account, { bankName: "みどり銀行", branchName: "本店", type: "ordinary", last4: "1234", holder: "カ)カクウシヨウジ" }, "口座: 口座番号は下 4 桁だけ (文字は NFKC でそろえる)");
  ok(!JSON.stringify(parts).includes("0001234"), "口座番号の全部は持たない");
  eq([parts[0].lines[0].description, parts[0].lines[0].payer], ["振込", "カクウ タロウ"], "摘要と相手の名前 (半角カナは全角に。読み直しても同じ印になる)");

  // 文字の数・円の記号・マイナスの金額も整える
  const cp = P.cleanAiBankPage({ sections: [{ ...sec(headA), rows: [{ date: "2026/10/02", time: "", content: "振込", counterparty: "", withdrawal: null, deposit: "５０,０００円", balance: "150,000" }, { date: "2026-10-05", content: "振替", withdrawal: -12000, deposit: null, balance: 138000 }] }], note: "" }, 1);
  eq(cp.sections[0].rows.map((r) => [r.deposit, r.withdrawal, r.balance]), [[50000, null, 150000], [null, 12000, 138000]], "AI の答えの金額を整える (全角・カンマ・円・マイナス)");
  eq(P.cleanAiBankPage(null, 3), { page: 3, note: "", sections: [] }, "形の合わない答えは空");

  // 残高がつながらない → どの行か
  const brk = pagesOk();
  brk[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 137000)];
  brk[0].sections[0].statedCount = null;
  parts = P.aiBankStatements(clean(brk), "2026-12-05");
  ok(parts[0].errors.some((e) => /残高がつながらない行があります: 2 ページ 1 行目.*137,560/.test(e)), `残高がつながらない行と計算の値 (${parts[0].errors.join(" / ")})`);

  // 照会件数・合計が合わない
  const cnt = pagesOk();
  cnt[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 137560)];
  cnt[0].sections[0].statedCount = 5;
  cnt[0].sections[0].statedOutTotal = 12000;
  parts = P.aiBankStatements(clean(cnt), "2026-12-05");
  ok(parts[0].errors.some((e) => /照会件数 \(5 件\) と、読み取った明細 \(3 行\)/.test(e)), "照会件数と行の数");
  ok(parts[0].errors.some((e) => /お支払金額合計 \(¥12,000\) と、読み取った出金の合計 \(¥12,440\)/.test(e)), "お支払金額合計と出金の合計");

  // 新しい順に印字した明細
  const rev = [{ page: 1, note: "", sections: [sec({ ...headA, statedCount: 3, rows: [row("2026-10-15", "手数料", 440, null, 137560), row("2026-10-05", "口座振替", 12000, null, 138000), row("2026-10-02", "振込", null, 50000, 150000)] })] }];
  parts = P.aiBankStatements(clean(rev), "2026-12-05");
  eq([parts[0].errors, parts[0].lines.map((l) => l.date), parts[0].opening], [[], ["2026-10-02", "2026-10-05", "2026-10-15"], 100000], "新しい順の明細を並べ直す");

  // 1 つの PDF に 2 つの口座 (2 ページ目の途中から別の口座)
  const two = pagesOk();
  two[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 137560)];
  two[0].sections[0].statedCount = 3;
  two[1].sections.push(sec({ ...headB, statedCount: 1, statedInTotal: 80000, statedOutTotal: 0, rows: [row("2026-10-03", "振込", null, 80000, 580000, "ｶｸｳ ｼﾖｳｼﾞ")] }));
  parts = P.aiBankStatements(clean(two), "2026-12-05");
  eq(parts.map((p) => [p.part, p.account?.last4, p.account?.type, p.lines.length, p.errors.length]), [["1 件目の口座", "1234", "ordinary", 3, 0], ["2 件目の口座", "5678", "current", 1, 0]], "口座の欄で別の口座に分ける");

  // 書いてある通りの和暦・年のない日付
  const wa = [{ page: 1, note: "", sections: [sec({ ...headA, periodFrom: "令和8年10月1日", periodTo: "令和8年10月31日", rows: [row("10/02", "振込", null, 50000, 150000)] })] }];
  parts = P.aiBankStatements(clean(wa), "2026-12-05");
  eq([parts[0].from, parts[0].to, parts[0].lines[0].date], ["2026-10-01", "2026-10-31", "2026-10-02"], "和暦の期間・年のない日付は期間の年");

  // 読み取りの形 (JSON Schema): すべての項目が required・additionalProperties: false・null を許す項目は 16 個まで
  let anyOf = 0;
  const walk = (s, where) => {
    if (!s || typeof s !== "object") return;
    if (Array.isArray(s.anyOf)) anyOf += 1;
    if (s.type === "object") {
      ok(s.additionalProperties === false, `${where}: additionalProperties: false`);
      eq([...s.required].sort(), Object.keys(s.properties).sort(), `${where}: すべての項目が required`);
      for (const [k, v] of Object.entries(s.properties)) walk(v, `${where}.${k}`);
    }
    if (s.type === "array") walk(s.items, `${where}[]`);
  };
  walk(AIB.BANK_STATEMENT_SCHEMA, "schema");
  ok(anyOf > 0 && anyOf <= 16, `null を許す項目 ${anyOf} 個 (16 個まで)`);
  const panel = fs.readFileSync(path.join(root, "src/components/chatbot/QualityPanel.tsx"), "utf8");
  ok(/bank_statement: "銀行の入出金明細の読取"/.test(panel), "品質・費用の画面に呼び出しの種類 (bank_statement)");
  ok(/kind: "bank_statement"/.test(fs.readFileSync(path.join(root, "src/lib/ai/bank-statement.ts"), "utf8")), "AI の呼び出しは withAiContext の kind = bank_statement");
}

section("3. 口座の振り分け (routePart)");
const regA = { id: "acc_a", bank: "みどり銀行", branch: "本店", type: "ordinary", last4: "1234", bankCode: "0999", branchCode: "123", active: true };
const regB = { id: "acc_b", bank: "みどり銀行", branch: "本店", type: "current", last4: "5678", active: true };
const regC = { id: "acc_c", bank: "あおば信用金庫", branch: "駅前支店", type: "ordinary", last4: "9999", active: false };
const regD = { id: "acc_d", bank: "あおば信用金庫", branch: "東支店", type: "ordinary", active: true };
const regE = { id: "acc_e", bank: "あおば信用金庫", branch: "西支店", type: "ordinary", active: true };
{
  const all = [regA, regB, regC];
  eq(P.routePart(undefined, regA, all), { accountId: "acc_a" }, "口座の情報がない → 選んだ口座");
  eq(P.routePart({ last4: "1234", bankName: "みどり銀行" }, regA, all), { accountId: "acc_a" }, "選んだ口座に合う → 選んだ口座");
  eq(P.routePart({ last4: "5678", bankName: "みどり銀行", type: "current" }, regA, all), { accountId: "acc_b" }, "ほかの登録した口座に合う → その口座");
  eq(P.routePart({ last4: "5678" }, regB, all), { accountId: "acc_b" }, "選んだ口座がその口座");
  const un = P.routePart({ last4: "9999", bankName: "あおば信用金庫" }, regA, all);
  ok(/この口座 \(あおば信用金庫・\*\*\*\*9999\) は登録されていません。口座のタブで登録してから/.test(un.error ?? ""), `使わない口座・登録のない口座は断る (${un.error})`);
  ok(/違う口座/.test(P.routePart({ last4: "4321" }, regA, all).error ?? ""), "下 4 桁の違う口座は断る");
  eq(P.routePart({ bankName: "ﾐﾄﾞﾘｷﾞﾝｺｳ", bankCode: "0999", branchCode: "123", last4: "1234" }, regA, all), { accountId: "acc_a" }, "カナの銀行名 (全銀協) と漢字の登録は比べない・コードで合わせる");
  eq(P.routePart({ bankName: "みどり銀行", branchName: "本店", last4: "1234", type: "current" }, regA, all), { accountId: "acc_a" }, "科目の書き方が違っても下 4 桁が合えば同じ口座");
  eq(P.routePart({ bankName: "あおば信用金庫", branchName: "東支店" }, regA, [regA, regD, regE]), { accountId: "acc_d" }, "下 4 桁がなくても銀行・支店の名前で決まる");
  ok(/当てはまる登録が 2 つ/.test(P.routePart({ bankName: "あおば信金" }, regA, [regA, regD, regE]).error ?? ""), "当てはまる口座が 2 つ以上なら断る (下 4 桁の登録を案内)");
  eq(P.accountText({ bankName: "みどり銀行", branchName: "本店", last4: "1234" }), "みどり銀行・本店・****1234", "知らせの口座の書き方");
}

section("4. 取込 (PDF・写真 → AI の代わり → 口座ごとに取り込む)");
{
  await reset();
  // AI の設定がない → 文字の読めない PDF・写真は断る
  let r = await act(office, () => A.saveBankAccount(form({ bank: "みどり銀行", branch: "本店", type: "ordinary", last4: "1234", bankCode: "0999", branchCode: "123", nickname: "メイン" })));
  ok(!r.err, `口座 A を登録 (${r.msg ?? r.err})`);
  r = await act(office, () => A.saveBankAccount(form({ bank: "みどり銀行", branch: "本店", type: "current", last4: "5678" })));
  ok(!r.err, `口座 B を登録 (${r.msg ?? r.err})`);
  const [accA, accB] = L.bankAccounts(db().settings);
  const scan = await blankPdf(2);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan.pdf", scan]])));
  ok(/AI の設定が必要です/.test(r.err ?? ""), `AI の設定がない (${r.err})`);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["photo.heic", Buffer.from("....ftypheic....")]])));
  ok(/HEIC の写真は読めません/.test(r.err ?? ""), "HEIC の写真は断る");
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["note.docx", Buffer.from("x")]])));
  ok(/PDF・写真/.test(r.err ?? ""), "明細でない種類のファイルは断る");

  // AI の代わり (ページ番号ごとに決まった答え)
  const calls = [];
  let answers = {};
  PDF.bankReaderHooks.reader = async (p) => {
    calls.push({ page: p.page, pageCount: p.pageCount, mediaType: p.mediaType, png: Buffer.from(p.base64, "base64").subarray(1, 4).toString("latin1"), userId: p.userId });
    return answers[p.page];
  };
  const two = pagesOk();
  two[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 137560)];
  two[0].sections[0].statedCount = 3;
  two[1].sections.push(sec({ ...headB, statedCount: 1, rows: [row("2026-10-03", "振込", null, 80000, 580000, "ｶｸｳ ｼﾖｳｼﾞ")] }));
  answers = { 1: two[0], 2: two[1] };
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan.pdf", scan]])));
  ok(/AI で読み取り/.test(r.msg ?? "") && /新しい明細 4 行/.test(r.msg ?? ""), `AI で読み取って取り込む (${r.msg ?? r.err})`);
  ok(/口座ごと: .*\*\*\*\*1234 3 行、.*\*\*\*\*5678 1 行/.test(r.msg ?? ""), "どの口座に何行取り込んだか");
  // ページは並べて読む (同時に 2 つまで) ので、呼ばれた順は決まらない。結果はページの順にそろえる (pdf.ts の pool)
  eq(calls.map((c) => [c.page, c.pageCount, c.mediaType, c.png, c.userId]).sort((a, b) => a[0] - b[0]), [[1, 2, "image/png", "PNG", "u_office"], [2, 2, "image/png", "PNG", "u_office"]], "ページを画像 (PNG) にして 1 ページずつ読む");
  eq([L.bankLines(db().settings, { accountId: accA.id }).length, L.bankLines(db().settings, { accountId: accB.id }).length], [3, 1], "口座ごとに保存");
  const imps = L.bankImports(db().settings);
  eq([imps.length, new Set(imps.map((x) => x.accountId)).size, imps.every((x) => x.fileName === "scan.pdf"), new Set(imps.map((x) => x.evidenceId)).size], [2, 2, true, 1], "取込の記録は口座ごと・元のファイル (証憑) は 1 つ");
  const ev = EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement");
  eq([ev.length, ev[0]?.files.length, ev[0]?.refs.length], [1, 1, 2], "証憑は 1 件 (取込 2 つにひも付け)");
  ok(!JSON.stringify(db().settings).includes("0001234") && !JSON.stringify(db().settings).includes("0005678"), "口座番号の全部は保存しない");

  // 同じファイルをもう一度 → 増えない
  calls.length = 0;
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan.pdf", scan]])));
  ok(/新しい明細 0 行.*取込済みの 4 行/.test(r.msg ?? ""), `もう一度: 増えない (${r.msg ?? r.err})`);
  eq(EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length, 1, "証憑も二重にならない");

  // 同じ明細を CSV で (摘要の書き方が違っても、日付・金額・残高が同じなら同じ明細)
  const csv = ["日付,摘要,お引出し,お預入れ,残高", "2026/10/02,振込 ｶｸｳ ﾀﾛｳ ｻﾏ,,50000,150000", "2026/10/05,ﾌﾘｶｴ ｶｸｳﾃﾞﾝﾘﾖｸ,12000,,138000", "2026/10/20,振込 ｱｵﾊﾞ,,1000,138560"].join("\n");
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["meisai.csv", Buffer.from(csv)]])));
  ok(/新しい明細 1 行.*取込済みの 2 行/.test(r.msg ?? ""), `PDF・写真で取り込んだ明細と CSV の同じ明細は二重にしない (${r.msg ?? r.err})`);

  // 登録していない口座が入っている → ファイルごと取り込まない
  const bad = pagesOk();
  bad[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 137560)];
  bad[0].sections[0].statedCount = 3;
  bad[1].sections.push(sec({ ...headB, accountNumber: "0009999", rows: [row("2026-10-03", "振込", null, 80000, 580000)] }));
  answers = { 1: bad[0], 2: bad[1] };
  const before = L.bankLines(db().settings).length;
  const evBefore = EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length;
  const scan2 = await blankPdf(2);
  const scan2b = Buffer.concat([scan2, Buffer.from("\n% 2\n")]);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan2.pdf", scan2b]])));
  ok(/2 件目の口座: 選んだ口座と違う口座の明細です。この口座 \(みどり銀行・本店・\*\*\*\*9999\) は登録されていません/.test(r.err ?? ""), `登録していない口座 (${r.err})`);
  eq([L.bankLines(db().settings).length, EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length], [before, evBefore], "何も書かない (明細・証憑)");

  // 確かめが合わない → 取り込まない・撮り直し / CSV を案内
  const brk = pagesOk();
  brk[1].sections[0].rows = [row("2026-10-15", "手数料", 440, null, 999)];
  brk[0].sections[0].statedCount = null;
  answers = { 1: brk[0], 2: brk[1] };
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan3.pdf", Buffer.concat([scan2, Buffer.from("\n% 3\n")])]])));
  ok(/残高がつながらない行があります: 2 ページ 1 行目/.test(r.err ?? "") && /撮り直す.*CSV/.test(r.err ?? ""), `確かめが合わない (${r.err})`);
  eq(L.bankLines(db().settings).length, before, "何も書かない");

  // AI の失敗
  PDF.bankReaderHooks.reader = async () => {
    throw new Error("接続できません");
  };
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["scan4.pdf", Buffer.concat([scan2, Buffer.from("\n% 4\n")])]])));
  ok(/AI の読み取りに失敗しました/.test(r.err ?? ""), `AI の失敗 (${r.err})`);

  // 写真 (口座の欄が写っていない) → 選んだ口座
  PDF.bankReaderHooks.reader = async (p) => {
    calls.push({ mediaType: p.mediaType, pageCount: p.pageCount });
    return { note: "", sections: [sec({ continued: true, rows: [row("2026-11-02", "振込", null, 5000, 142560, "ｶｸｳ ﾂｷﾞｺ"), row("2026-11-04", "ATM", 2000, null, 140560)] })] };
  };
  calls.length = 0;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["IMG_0001.JPG", jpeg]])));
  ok(/新しい明細 2 行/.test(r.msg ?? "") && !/口座ごと/.test(r.msg ?? ""), `写真を選んだ口座に取り込む (${r.msg ?? r.err})`);
  eq(calls, [{ mediaType: "image/jpeg", pageCount: 1 }], "写真はそのまま 1 枚で読む");
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(Math.ceil(3.8 * 1024 * 1024), 1)]);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["big.jpg", big]])));
  ok(/写真が大きすぎます/.test(r.err ?? ""), "大きすぎる写真は断る");
  PDF.bankReaderHooks.reader = undefined;

  // 文字のある PDF (AI を使わない) の取込: 口座 B だけの PDF を口座 A を選んで取り込む → 口座 B へ
  const pdfB = await statementPdf([{ ...blockB, rows: [{ date: "2026-11-05", desc: "振込", kana: "ｶｸｳ", in: 1000, bal: 581000 }], total: { out: 0, in: 1000 } }]);
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["torihiki.pdf", pdfB]])));
  ok(/torihiki\.pdf: 新しい明細 1 行/.test(r.msg ?? "") && /口座ごと: .*\*\*\*\*5678 1 行/.test(r.msg ?? "") && !/AI/.test(r.msg ?? ""), `文字のある PDF を口座の欄で振り分ける (${r.msg ?? r.err})`);
  eq(r.sp?.get("account"), accB.id, "取り込んだ口座の合わない明細へ");
  eq(L.bankLines(db().settings, { accountId: accB.id }).length, 2, "口座 B に保存");
}

section("5. 画面の言葉");
{
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  for (const f of ["src/lib/bank/pdf.ts", "src/lib/bank/parse.ts", "src/lib/ai/bank-statement.ts", "src/app/(app)/finance/bank/tab-other.tsx"]) {
    const bad = strip(fs.readFileSync(path.join(root, f), "utf8")).match(/テスト|試験|サンプル|デモ|npm|お客様のご要望|source\//g);
    ok(!bad, `${path.basename(f)}: 画面の言葉 (${bad?.join("・") ?? "問題なし"})`);
  }
  const card = fs.readFileSync(path.join(root, "src/app/(app)/finance/bank/tab-other.tsx"), "utf8");
  ok(/accept="[^"]*\.pdf[^"]*\.jpg[^"]*\.png/.test(card), "取込の欄で PDF・写真を選べる");
}

section("6. お預かりした PDF (source/ があるときだけ。中身は表示しない・AI に送らない)");
{
  const dir = path.join(root, "source/03_売上・実績/税理士送付/通帳・出納帳");
  const pdfs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.pdf$/i.test(f)).map((f) => path.join(dir, f)) : [];
  if (!pdfs.length) console.log("  (source/ がないため省略)");
  for (const file of pdfs) {
    const bytes = fs.readFileSync(file);
    const { pages, words } = P.parsePdfTsv(tsvOf(bytes));
    const garbled = PDF_GARBLED(words);
    const name = `PDF ${pdfs.indexOf(file) + 1}`;
    if (!garbled) {
      // 文字の読み取りに失敗しても AI には回さない (AI の代わりは断るだけ)
      const r = await PDF.readBankDocument(path.basename(file), bytes, { refDate: "2026-12-05", reader: async () => { throw new Error("AI には送らない"); } });
      ok(r.via === "pdf_text" && r.parts.length >= 1 && r.parts.every((p) => !p.errors.length && p.lines.length && p.account?.last4), `${name}: 文字のある PDF → 明細 ${r.parts.map((p) => p.lines.length).join("・")} 行 (残高がつながる・合計と合う・口座の下 4 桁)`);
      continue;
    }
    // 文字の読めない PDF: ページを画像にでき、AI の代わり (架空の答え) で口座ごとに分かれる
    const seen = [];
    const fake = async (p) => {
      seen.push([p.page, Buffer.from(p.base64, "base64").subarray(1, 4).toString("latin1")]);
      const n = p.page;
      const bal = 100000 * n;
      const head = n % 2 === 1 ? { ...headA, accountNumber: `00000${n}${n}${n}${n}`.slice(-7), statedCount: 2, statedOutTotal: 100, statedInTotal: 1000 } : { continued: true };
      return { note: "", sections: [sec({ ...head, rows: n % 2 === 1 ? [row("2026-09-02", "振込", null, 1000, bal + 1000), row("2026-09-03", "手数料", 100, null, bal + 900)] : [] })] };
    };
    const r = await PDF.readBankDocument(path.basename(file), bytes, { refDate: "2026-12-05", reader: fake });
    ok(pages > 1 && seen.length === pages && seen.every(([, png]) => png === "PNG"), `${name}: 文字の読めない PDF → ${pages} ページをすべて画像にして読む`);
    const odd = Math.ceil(pages / 2);
    ok(r.via === "ai" && r.parts.length === odd && r.parts.every((p) => !p.errors.length && p.lines.length === 2), `${name}: 口座の欄ごとに分ける (架空の答え ${odd} 口座)`);
  }
}

function PDF_GARBLED(words) {
  const text = words.map((w) => w.text).join(" ");
  const visible = text.replace(/\s/g, "");
  const ctrl = (visible.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g) ?? []).length;
  return words.length < 10 || (visible.length >= 40 && ctrl / visible.length > 0.01);
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
