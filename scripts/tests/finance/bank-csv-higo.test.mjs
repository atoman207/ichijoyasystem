/**
 * 経理の第 2 段階: 肥後銀行のインターネットバンキングで保存した入出金明細の CSV (見出しなし・1 列目が区分) の取込と、
 * 開発担当の初めの設定 (/api/cron/data-fix?task=bank-setup) のテスト
 *   node scripts/tests/finance/bank-csv-higo.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ (銀行・支店・口座番号・名前・金額はすべて架空)。ファイルは Shift_JIS で作る。
 * 1. 読み取り (引用符あり・なし・空白で埋めた金額・入金 / 出金 / 手数料・空いた欄の名前・名前のカンマ・合計の行・複数の口座)
 * 2. 確かめ (残高のつながりの切れ目・向きの読み違い・合計の違い・両方の欄が金額)
 * 3. 画面の取込 (振り分け・二重にしない・登録のない口座は断る・入金と照合は作らない)
 * 4. 初めの設定 (確認 → 取込 → 2 回目は何も変えない・登録のない口座のファイルは断る・同じ銀行・下 4 桁の違う登録は止める)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-bank-higo-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "bank-higo-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  MAP_RENDER_CACHE_DIR: path.join(work, "render-cache"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-bank-higo",
  CRON_SECRET: "test-cron-bank-higo",
  TZ: "Asia/Tokyo",
});
// AI のキー (どの名前でも) を外す: このテストは AI を呼ばない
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
const iconv = req("iconv-lite");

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
const L = await imp("lib/bank/lines.ts");
const EV = await imp("lib/evidence/evidence.ts");
const A = await imp("lib/actions/bank.ts");
const DF = await imp("app/api/cron/data-fix/route.ts");

const at = "2026-09-01T00:00:00.000Z";
const office = { id: "u_office", name: "u_office", kana: "", role: "hq_staff", storeId: "hq", active: true, email: "u_office@example.test", createdAt: at, updatedAt: at };
const st = (id, name, kind = "store") => ({ id, code: id, name, shortName: name, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
async function reset() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店"), st("hq", "本部", "hq")];
  db.users = [office];
  // 照合の候補になりうる記録 (取込で入金・照合を作らないことの確かめ)
  db.customers = [{ id: "c_1", code: "C-1", name: "青空建設", type: "corporate", storeId: "koshi", createdAt: at, updatedAt: at }];
  db.invoices = [{ id: "inv_1", number: "INV-1", customerId: "c_1", storeId: "koshi", issueDate: "2026-10-31", dueDate: "2026-11-30", items: [], subtotal: 109091, tax: 10909, total: 120000, paidAmount: 0, status: "issued", createdAt: at, updatedAt: at }];
  await store.mutate((d) => {
    for (const k of Object.keys(d)) delete d[k];
    Object.assign(d, db);
  });
}
const db = () => store.getDb();

/* ---------------- 架空の CSV (肥後銀行のインターネットバンキングの形) ---------------- */

const money = (n, pad) => `"${pad ? "   " : ""}\\${n.toLocaleString("en-US")}"`;
/**
 * 1 = 口座 (照会日・支店名・預金種目・口座番号・名義)、2 = 明細 (日付・時刻・摘要・お支払・お預り・残高)、8 = 合計。
 * 入金の行はお支払の欄に、出金の行はお預りの欄に相手の名前 (なければ空)。quoted = 文字の欄にも引用符 (金額はいつも引用符)
 */
function higoCsv(blocks, { quoted = true, pad = false } = {}) {
  const t = (v) => (quoted ? `"${v}"` : v);
  const out = [];
  for (const b of blocks) {
    out.push([t("1"), t(b.asOf ?? "20261201"), t(b.branch), t(b.type ?? "普通"), t(b.number), t(b.holder), ""].join(","));
    let bal = b.opening;
    let sumOut = 0;
    let sumIn = 0;
    for (const r of b.rows) {
      if (r.out) {
        bal -= r.out;
        sumOut += r.out;
      } else {
        bal += r.in;
        sumIn += r.in;
      }
      const balance = r.balance ?? bal;
      const colA = r.out ? money(r.out, pad) : t(r.name ?? "");
      const colB = r.in ? money(r.in, pad) : t(r.name ?? "");
      out.push([t("2"), t(r.date), t(r.time ?? "9時5分3秒"), t(r.desc), r.colA ?? colA, r.colB ?? colB, money(balance, pad)].join(","));
    }
    if (b.trailer !== false) out.push([t("8"), money(b.trailer?.out ?? sumOut, pad), money(b.trailer?.in ?? sumIn, pad)].join(","));
  }
  return out.join("\r\n") + "\r\n";
}
const sjis = (text) => iconv.encode(text, "Shift_JIS");

/** 口座 A (普通・下 4 桁 4567) */
const blockA = (over = {}) => ({
  branch: "ひのくに支店　　　",
  number: "1234567",
  holder: "ｶ)ﾐﾄﾞﾘﾀﾀﾐ",
  opening: 500000,
  rows: [
    { date: "2026年11月2日", desc: "振込　　　　", in: 120000, name: "ｱｵｿﾞﾗｹﾝｾﾂ(ｶ" },
    { date: "2026年11月5日", time: "13時40分0秒", desc: "振込　　　　", out: 33000, name: "ﾐﾄﾞﾘｻﾞｲﾓｸ(ｶ" },
    { date: "2026年11月5日", time: "13時40分0秒", desc: "振込手数料　", out: 440 },
    { date: "2026年11月20日", desc: "口座振替　　", out: 12345, name: "ｶﾞｽﾀﾞｲ" },
    { date: "2026年11月30日", desc: "利息　　　　", in: 3 },
  ],
  ...over,
});
/** 口座 B (当座・口座番号は空白で埋めた 6 桁・下 4 桁 5432) */
const blockB = (over = {}) => ({
  branch: "くまもと中央支店",
  type: "当座",
  number: "  765432",
  holder: "ｶ)ﾐﾄﾞﾘﾀﾀﾐ",
  opening: 1000000,
  rows: [
    { date: "2026年11月10日", desc: "振込", in: 55000, name: "ﾔﾏﾀﾞ ﾀﾛｳ" },
    { date: "2026年11月15日", desc: "振込", out: 200000, name: "ｶ)ﾋﾉｸﾆｺｳｷﾞﾖｳ" },
  ],
  ...over,
});
/** 登録のない口座 (下 4 桁 9999) */
const blockC = () => ({ branch: "ひのくに支店", number: "0009999", holder: "ﾍﾞﾂﾉｶｲｼﾔ", opening: 10000, rows: [{ date: "2026年11月4日", desc: "振込", in: 5000, name: "ｱｲｳ" }] });

const parse = (text, name = "meisai.csv") => P.parseBankFile(name, new Uint8Array(sjis(text)), { refDate: "2026-12-05" });

section("1. 読み取り (区分つきの CSV)");
{
  const quoted = parse(higoCsv([blockA()]));
  const plain = parse(higoCsv([blockA()], { quoted: false }));
  const padded = parse(higoCsv([blockA()], { pad: true }));
  ok(quoted.length === 1 && quoted[0].reader === "record_csv" && quoted[0].format === "table", "Shift_JIS の CSV を区分つきの CSV として読む");
  eq(quoted[0].errors, [], "誤りなし");
  eq(quoted[0].warnings, [], "注意なし");
  eq(quoted[0].account, { branchName: "ひのくに支店", type: "ordinary", last4: "4567", holder: "ｶ)ﾐﾄﾞﾘﾀﾀﾐ" }, "口座: 支店・種類・口座番号の下 4 桁・名義");
  eq(
    quoted[0].lines.map((l) => [l.date, l.dir, l.amount, l.description, l.payer ?? null, l.balance]),
    [
      ["2026-11-02", "in", 120000, "振込", "ｱｵｿﾞﾗｹﾝｾﾂ(ｶ", 620000],
      ["2026-11-05", "out", 33000, "振込", "ﾐﾄﾞﾘｻﾞｲﾓｸ(ｶ", 587000],
      ["2026-11-05", "out", 440, "振込手数料", null, 586560],
      ["2026-11-20", "out", 12345, "口座振替", "ｶﾞｽﾀﾞｲ", 574215],
      ["2026-11-30", "in", 3, "利息", null, 574218],
    ],
    "入金 (お支払の欄に名前)・出金 (お預りの欄に名前)・手数料 (名前なし)・利息",
  );
  eq([quoted[0].from, quoted[0].to, quoted[0].opening], ["2026-11-02", "2026-11-30", 500000], "期間と最初の残高");
  const strip = (s) => s.map((x) => ({ ...x, lines: x.lines.map((l) => Object.fromEntries(Object.entries(l).filter(([k]) => k !== "row"))) }));
  eq(strip(plain), strip(quoted), "文字の欄に引用符のないファイルも同じに読む");
  eq(strip(padded), strip(quoted), "金額の前に空白のあるファイルも同じに読む");

  // 名前にカンマ (引用符のないファイルでは欄が増える)
  const comma = parse(higoCsv([blockB({ rows: [{ date: "2026年11月10日", desc: "振込", in: 55000, name: "ﾔﾏﾀﾞ,ﾀﾛｳ" }, { date: "2026年11月15日", desc: "振込", out: 200000, name: "ｱｲ,ｳｴ" }] })], { quoted: false }));
  eq(comma[0].errors, [], "名前のカンマで欄が増えても誤りなし");
  eq(comma[0].lines.map((l) => [l.dir, l.amount, l.payer]), [["in", 55000, "ﾔﾏﾀﾞ,ﾀﾛｳ"], ["out", 200000, "ｱｲ,ｳｴ"]], "名前のカンマで欄が増えても金額と名前を読む");
  eq(comma[0].account.type, "current", "当座");
  eq(comma[0].account.last4, "5432", "空白で埋めた口座番号の下 4 桁");

  // 1 つのファイルに 2 つの口座
  const two = parse(higoCsv([blockA(), blockB()]));
  eq(two.map((s) => [s.part, s.account.last4, s.lines.length, s.errors.length]), [["1 件目の口座", "4567", 5, 0], ["2 件目の口座", "5432", 2, 0]], "口座の行ごとに分ける");

  // 合計の行がない → 注意 (取り込みはする)
  const noTrailer = parse(higoCsv([blockA({ trailer: false })]));
  ok(noTrailer[0].errors.length === 0 && noTrailer[0].warnings.some((w) => /合計の行 \(区分 8\) がありません/.test(w)), "合計の行がなければ注意");

  // 見出しのある CSV は今までの表の読み取り
  const table = P.parseBankFile("normal.csv", new Uint8Array(sjis("日付,摘要,お引出し,お預入れ,残高\r\n2026/11/02,振込 ｱｲｳ,,1000,11000\r\n")), { refDate: "2026-12-05" });
  ok(table.length === 1 && !table[0].reader && table[0].lines.length === 1 && table[0].lines[0].dir === "in", "見出しのある CSV は今までどおり表として読む");
  ok(!P.looksRecordCsv([["日付", "摘要"], ["2026/11/02", "振込"]]), "見出しのある表は区分つきの CSV とみなさない");
  ok(!P.looksRecordCsv([["1", "abc", "x", "y", "z"]]), "1 列目が 1 でも照会日がなければ区分つきの CSV とみなさない");
}

section("2. 確かめ (残高のつながり・向き・合計)");
{
  // 行が抜けた (手数料の行がない)
  const a = blockA();
  const missing = blockA({ rows: a.rows.filter((r) => r.desc !== "振込手数料　").map((r) => ({ ...r })) });
  // 抜けた行の残高のまま (銀行のファイルの途中が欠けた形): 口座振替の残高 = 手数料の後の残高から
  missing.rows[2].balance = 574215;
  missing.rows[3].balance = 574218;
  missing.trailer = { out: 33000 + 12345, in: 120003 };
  const r1 = parse(higoCsv([missing]));
  ok(r1[0].errors.some((e) => /残高がつながらない行があります/.test(e)), `残高のつながりの切れ目は誤り (${r1[0].errors.join(" / ")})`);

  // 出金の額をお預りの欄に書いた行 (向きの読み違い)
  const flipped = blockA();
  flipped.rows[1] = { ...flipped.rows[1], colA: '"ﾐﾄﾞﾘｻﾞｲﾓｸ(ｶ"', colB: money(33000) };
  const r2 = parse(higoCsv([flipped]));
  ok(r2[0].errors.some((e) => /入出金の向きが残高と合わない行があります/.test(e)), `向きが残高と合わない行は誤り (${r2[0].errors.join(" / ")})`);

  // 合計の行が明細と合わない
  const r3 = parse(higoCsv([blockA({ trailer: { out: 1, in: 120003 } })]));
  ok(r3[0].errors.some((e) => /合計の行 .* と、明細の合計 .* が合いません/.test(e)), "合計の行が明細と合わなければ誤り");

  // 両方の欄が円記号つきの金額
  const both = blockA();
  both.rows[1] = { ...both.rows[1], colA: money(33000), colB: money(33000) };
  const r4 = parse(higoCsv([both]));
  ok(r4[0].errors.some((e) => /両方の欄が金額に見える/.test(e)), "お支払・お預りの両方が金額の行は誤り");

  // 区分の前に明細
  const r5 = P.recordCsvStatements([["2", "2026年11月2日", "9時0分0秒", "振込", "", "\\1,000", "\\1,000"], ["1", "20261201", "ひのくに支店", "普通", "1234567", "ｶ)ﾐﾄﾞﾘﾀﾀﾐ"]]);
  ok(r5[0].errors.some((e) => /口座の行 \(区分 1\) の前に明細があります/.test(e)), "口座の行より前の明細は誤り");
}

section("3. 画面の取込 (振り分け・二重にしない・登録のない口座は断る・入金と照合は作らない)");
{
  await reset();
  let r = await act(office, () => A.saveBankAccount(form({ bank: "ひのくに銀行", branch: "ひのくに支店", type: "ordinary", last4: "4567", bankCode: "0999", branchCode: "101", nickname: "メイン" })));
  ok(!r.err, `口座 A を登録 (${r.msg ?? r.err})`);
  r = await act(office, () => A.saveBankAccount(form({ bank: "ひのくに銀行", branch: "くまもと中央支店", type: "current", last4: "5432" })));
  ok(!r.err, `口座 B を登録 (${r.msg ?? r.err})`);
  const [accA, accB] = L.bankAccounts(db().settings);
  const payments0 = db().payments.length;
  const invoice0 = JSON.stringify(db().invoices);

  const fileA = sjis(higoCsv([blockA()]));
  const fileB = sjis(higoCsv([blockB()], { quoted: false }));
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["nyushukkin_a.csv", fileA]])));
  ok(/新しい明細 5 行/.test(r.msg ?? ""), `口座 A のファイルを取り込む (${r.msg ?? r.err})`);
  // 選んだ口座と違う口座のファイル → ファイルの口座 (B) に振り分ける
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["nyushukkin_b.csv", fileB]])));
  ok(/新しい明細 2 行/.test(r.msg ?? "") && /口座ごと: .*\*\*\*\*5432 2 行/.test(r.msg ?? ""), `口座 B のファイルは口座 B へ (${r.msg ?? r.err})`);
  eq([L.bankLines(db().settings, { accountId: accA.id }).length, L.bankLines(db().settings, { accountId: accB.id }).length], [5, 2], "口座ごとの明細の行");
  const la = L.bankLines(db().settings, { accountId: accA.id });
  eq(la.map((l) => [l.date, l.dir, l.amount, l.payer ?? null, l.balance]).slice(0, 2), [["2026-11-02", "in", 120000, "ｱｵｿﾞﾗｹﾝｾﾂ(ｶ", 620000], ["2026-11-05", "out", 33000, "ﾐﾄﾞﾘｻﾞｲﾓｸ(ｶ", 587000]], "明細の行に名前・残高");
  ok(L.bankImports(db().settings).every((x) => x.evidenceId), "取込の記録に元のファイル (証憑)");
  eq(EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length, 2, "元のファイルは証憑として 2 件");

  // 同じファイルをもう一度 + 2 つの口座の入ったファイル → 二重にしない
  r = await act(office, () => A.importBankFiles(upload({ accountId: accB.id }, [["again_a.csv", fileA], ["both.csv", sjis(higoCsv([blockA(), blockB()]))]])));
  ok(/again_a\.csv: 新しい明細 0 行/.test(r.msg ?? "") && /both\.csv: 新しい明細 0 行/.test(r.msg ?? ""), `取込済みの明細は二重にしない (${r.msg ?? r.err})`);
  eq([L.bankLines(db().settings, { accountId: accA.id }).length, L.bankLines(db().settings, { accountId: accB.id }).length], [5, 2], "明細の行は増えない");

  // 登録のない口座のファイル → 断る (書かない)
  const imports0 = L.bankImports(db().settings).length;
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["other.csv", sjis(higoCsv([blockC()]))]])));
  ok(/取り込めませんでした/.test(r.err ?? "") && /登録/.test(r.err ?? ""), `登録のない口座の明細は断る (${r.err})`);
  eq(L.bankImports(db().settings).length, imports0, "断ったファイルの取込の記録は残さない");

  // 残高のつながらないファイルは取り込まない
  const broken = blockA({ rows: [{ date: "2026年12月1日", desc: "振込", in: 1000, name: "ｱｲｳ" }, { date: "2026年12月2日", desc: "振込", in: 2000, name: "ｱｲｳ", balance: 999 }], opening: 574218 });
  r = await act(office, () => A.importBankFiles(upload({ accountId: accA.id }, [["broken.csv", sjis(higoCsv([broken]))]])));
  ok(/残高がつながらない/.test(r.err ?? ""), `残高のつながらないファイルは取り込まない (${r.err})`);

  // 取込は入金・照合を作らない
  eq(db().payments.length, payments0, "入金の記録は増えない");
  ok(JSON.stringify(db().invoices) === invoice0, "請求書は変わらない");
  ok(L.bankLines(db().settings, {}).every((l) => !l.match), "明細の行は照合していない (人が選ぶまで)");
}

section("4. 初めの設定 (data-fix task=bank-setup)");
{
  await reset();
  const post = async (q, body) => {
    const res = await DF.POST(new Request(`http://test.local/api/cron/data-fix?task=bank-setup${q}`, { method: "POST", headers: { authorization: "Bearer test-cron-bank-higo", "content-type": "application/json" }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const b64 = (text) => sjis(text).toString("base64");
  const accounts = [
    { bank: "ひのくに銀行", branch: "ひのくに支店", type: "ordinary", last4: "4567", bankCode: "0999", branchCode: "101", nickname: "メイン", storeId: "hq" },
    { bank: "ひのくに銀行", branch: "くまもと中央支店", type: "current", last4: "5432" },
  ];
  const files = [
    { name: "nyushukkin_a.csv", base64: b64(higoCsv([blockA()])) },
    { name: "nyushukkin_b.csv", base64: b64(higoCsv([blockB()], { quoted: false })) },
    { name: "both.csv", base64: b64(higoCsv([blockA(), blockB()])) },
  ];
  const spec = { accounts, files };
  const payments0 = db().payments.length;
  const settings0 = JSON.stringify(db().settings);

  // 認証
  const unauth = await DF.POST(new Request("http://test.local/api/cron/data-fix?task=bank-setup", { method: "POST", body: JSON.stringify(spec) }));
  ok(unauth.status === 401 || unauth.status === 403, `鍵がなければ断る (${unauth.status})`);
  eq((await post("", {})).status, 400, "本文がなければ 400");

  // 確認 (書かない)
  let r = await post("", spec);
  eq([r.status, r.body.ok, r.body.applied, r.body.problems], [200, true, false, []], "確認: 問題なし・書かない");
  eq(r.body.accounts.map((a) => a.action), ["add", "add"], "確認: 2 つの口座を足す");
  eq(r.body.files.map((f) => [f.kind, f.added, f.duplicates, f.unchanged]), [["インターネットバンキングの CSV (区分つき)", 5, 0, false], ["インターネットバンキングの CSV (区分つき)", 2, 0, false], ["インターネットバンキングの CSV (区分つき)", 0, 7, false]], "確認: ファイルの形・新しい明細・同じ本文の前のファイルの明細は取込済み");
  eq(r.body.files[0].accounts.map((a) => [a.label.includes("これから登録"), a.from, a.to, a.lines, a.totalIn, a.totalOut, a.opening, a.closing, a.warnings]), [[true, "2026-11-02", "2026-11-30", 5, 120003, 45785, 500000, 574218, []]], "確認: 口座ごとの期間・行・入出金の合計・最初と最後の残高");
  ok(JSON.stringify(db().settings) === settings0, "確認では何も書かない");

  // 取込
  r = await post("&apply=1", spec);
  eq([r.status, r.body.ok, r.body.applied, r.body.result.added.length], [200, true, true, 2], "取込: 口座を 2 つ登録");
  eq(r.body.result.files.map((f) => [f.name, f.added, f.duplicates, Boolean(f.error)]), [["nyushukkin_a.csv", 5, 0, false], ["nyushukkin_b.csv", 2, 0, false], ["both.csv", 0, 7, false]], "取込: ファイルごとの新しい明細");
  const accs = L.bankAccounts(db().settings);
  eq(accs.map((a) => [a.bank, a.branch, a.type, a.last4, a.bankCode ?? null, a.storeId ?? null, a.active, a.createdBy]), [["ひのくに銀行", "ひのくに支店", "ordinary", "4567", "0999", "hq", true, "system"], ["ひのくに銀行", "くまもと中央支店", "current", "5432", null, null, true, "system"]], "登録した口座 (画面の登録と同じ項目)");
  eq([L.bankLines(db().settings, { accountId: accs[0].id }).length, L.bankLines(db().settings, { accountId: accs[1].id }).length], [5, 2], "口座ごとの明細の行");
  eq(EV.evidenceDocs(db()).filter((d) => d.kind === "bank_statement").length, 3, "元のファイルは証憑 (3 件)");
  ok(db().auditLogs.some((x) => x.action === "create" && /口座/.test(x.summary ?? "")) && db().auditLogs.some((x) => x.action === "import"), "口座の登録と取込を変更履歴に残す");
  eq(db().payments.length, payments0, "入金の記録は増えない");
  ok(L.bankLines(db().settings, {}).every((l) => !l.match), "照合はしない");

  // 2 回目は何も変えない
  const settings1 = JSON.stringify(db().settings);
  const audits1 = db().auditLogs.length;
  r = await post("", spec);
  eq([r.body.problems, r.body.accounts.map((a) => a.action), r.body.files.map((f) => [f.added, f.unchanged])], [[], ["registered", "registered"], [[0, true], [0, true], [0, true]]], "2 回目の確認: 登録済み・取込済み");
  r = await post("&apply=1", spec);
  eq([r.body.applied, r.body.result.added.length, r.body.result.files.map((f) => f.unchanged ?? false)], [true, 0, [true, true, true]], "2 回目の取込: 何もしない");
  ok(JSON.stringify(db().settings) === settings1, "2 回目は設定 (口座・明細・取込の記録) が変わらない");
  eq(db().auditLogs.length, audits1, "2 回目は変更履歴も増えない");

  // 登録のない口座のファイルは断る (問題があれば何も書かない)
  r = await post("&apply=1", { files: [{ name: "other.csv", base64: b64(higoCsv([blockC()])) }, { name: "a2.csv", base64: b64(higoCsv([blockA({ rows: [{ date: "2026年12月1日", desc: "振込", in: 1000, name: "ｱｲｳ" }], opening: 574218 })])) }] });
  ok(r.body.applied === false && r.body.problems.some((p) => /other\.csv: .*登録/.test(p)), `登録のない口座のファイルは断る (${r.body.problems.join(" / ")})`);
  ok(JSON.stringify(db().settings) === settings1, "問題があれば、ほかのファイルも取り込まない");

  // 同じ銀行・下 4 桁で支店の違う登録 → 止める
  r = await post("&apply=1", { accounts: [{ bank: "ひのくに銀行", branch: "べつの支店", type: "ordinary", last4: "4567" }] });
  eq([r.body.applied, r.body.accounts.map((a) => a.action)], [false, ["conflict"]], "同じ銀行・下 4 桁で支店の違う口座は足さない");
  // 呼び名だけ違う → 登録済み (変えない) と知らせる
  r = await post("", { accounts: [{ ...accounts[1], nickname: "べつの呼び名" }] });
  eq([r.body.accounts[0].action, r.body.accounts[0].differs], ["registered", ["呼び名"]], "登録済みの口座と違う項目は知らせるだけ");
  // 口座の項目の誤り
  r = await post("", { accounts: [{ bank: "", type: "ordinary", last4: "12" }] });
  ok(r.body.problems.length > 0 && r.body.accounts[0].action === "invalid", "口座の項目の誤りは問題");
  // AI で読む写真は扱わない
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  r = await post("", { files: [{ name: "photo.png", base64: png.toString("base64") }] });
  ok(r.body.problems.some((p) => /画面 \(銀行の入出金明細 → 明細の取込\) から/.test(p)), `写真は画面から (${r.body.problems.join(" / ")})`);
  ok(JSON.stringify(db().settings) === settings1, "確認・断った取込では何も変わらない");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} 件失敗\n - ${fails.join("\n - ")}` : `\nすべて通りました (${pass})`);
process.exit(fails.length ? 1 : 0);
