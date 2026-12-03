/**
 * コンパスの最終の売上明細の取込・FAX 欄の携帯電話・現金出納帳の行のつなぎ (お客様のご連絡 2026-12-03) のテスト
 *   node scripts/tests/sales/cutover.test.mjs   (npm run test:sales)
 * 1. 新しい並びの CSV (引用符の中のカンマ・改行・消費税・担当者の見出し) と、以前の並びと同じ指紋
 * 2. 消費税の額から税込・税抜を決める / 携帯電話の番号 / 先頭の 0 の抜けた番号
 * 3. 取込 (sales-cutover.ts): 新システムに登録済み = 番号だけ・コンパスだけ = 登録・2006 年 4 月より前 = 取り込まない・ずれていた金額と施工場所と建物名・
 *    登録済みのお客様は空の項目だけ・仮のお客様・統合したお客様・2 回目は何もしない
 * 4. FAX 欄の携帯電話 (fax-mobile.ts)  5. 現金出納帳の行 (cash-link.ts)  6. /api/cron/data-fix と画面の取込
 * データは架空。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-cutover-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "cutover-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-cutover",
  CRON_SECRET: "test-cron-secret",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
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

const L = await imp("lib/sales-ledger.ts");
const C = await imp("lib/sales-cutover.ts");
const F = await imp("lib/fax-mobile.ts");
const K = await imp("lib/cash-link.ts");

const NEW_HEAD = "伝票№,売上日,引上日,得意先コード,得意先名,得意先媒体名,売上媒体名,取引停止,TELNO,FAXNO,携帯電話,住所,施工場所,得意先区分,品目,商品コード,商品名,数量,単価,金額,消費税,見積担当コード,見積担当名,寸法担当コード,寸法担当名,引上担当コード,引上担当名,納入担当コード,納入担当名";
const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const row = (o) => NEW_HEAD.split(",").map((h) => q(o[h] ?? "")).join(",");
const base = (no, extra = {}) => ({ "伝票№": no, 売上日: "2030/11/20", 引上日: "2030/11/18", 得意先区分: "個人", 品目: "畳", 商品コード: 1, 商品名: "表替え", 数量: 2, 単価: 5000, 金額: 10000, 消費税: 909, ...extra });
const OLD_HEAD = "伝票№,売上日,引上日,得意先コード,得意先名,得意先媒体名,TELNO,FAXNO,携帯電話,住所,施工場所,得意先区分,品目,商品コード,商品名,数量,単価,金額";

/* ================================================================== */
section("1. 新しい並びの CSV");
{
  const a = base(900, { 得意先コード: 70, 得意先名: "架空　一郎", TELNO: "096-000-0001", FAXNO: "096-000-0002", 携帯電話: "090-0000-0003", 住所: "架空市みほん1-2", 施工場所: "みほん様邸, 101号\n現場", 商品名: "表替え, 特上", 引上担当コード: 5, 引上担当名: "担当　太郎", 納入担当コード: 6, 納入担当名: "担当　次郎" });
  const csv = ["売上明細", NEW_HEAD, row(a), row({ ...a, 品目: "諸経費", 商品名: "諸経費", 数量: 1, 単価: 3000, 金額: 3000, 消費税: 273 })].join("\r\n");
  const p = L.parseSalesCsv(csv);
  const s = p.slips[0];
  eq([p.slips.length, p.rows, p.skipped.length], [1, 2, 0], "引用符の中の改行・カンマで行・列がずれない");
  eq([s.tel, s.fax, s.mobile, s.address, s.site], ["096-000-0001", "096-000-0002", "090-0000-0003", "架空市みほん1-2", "みほん様邸,101号,現場"], "電話・FAX・携帯・住所・施工場所 (見出しの名前で読む)");
  eq([s.lines.map((l) => [l.productName, l.qty, l.amount]), s.tax], [[["表替え,特上", 2, 10000], ["諸経費", 1, 3000]], 1182], "明細と消費税");
  eq(s.staff.map((x) => x?.name ?? null), [null, null, "担当 太郎", "担当 次郎"], "担当者の組の位置");
  const simple = base(901, { 得意先コード: 71, 得意先名: "見本　花子", TELNO: "096-000-0005", 住所: "架空市みほん3", 引上担当コード: 5, 引上担当名: "担当　太郎" });
  const now = L.parseSalesCsv([NEW_HEAD, row(simple)].join("\n")).slips[0];
  const old = L.parseSalesCsv([OLD_HEAD, `901,2030/11/20,2030/11/18,71,見本　花子,,096-000-0005,,,架空市みほん3,,個人,畳,1,表替え,2,5000,10000,,,,,5,担当　太郎,,`].join("\n")).slips[0];
  eq(now.fingerprint, old.fingerprint, "内容の同じ伝票は以前の CSV と同じ指紋 (消費税は指紋に入れない)");
  eq([L.normalizeSlip(now).tax, L.normalizeSlip(now).fingerprint], [909, now.fingerprint], "サーバーで受け取っても消費税を残し、指紋は同じ");
}

/* ================================================================== */
section("2. 税込・税抜と電話番号");
{
  const s = (amount, tax, date = "2030-11-20") => ({ date, lines: [{ amount }], tax });
  eq([L.slipTaxIncluded(s(11000, 1000)), L.slipTaxIncluded(s(10000, 1000)), L.slipTaxIncluded(s(10000, 500)), L.slipTaxIncluded(s(10000, undefined)), L.slipTaxIncluded(s(0, 0))], [true, false, undefined, undefined, undefined], "消費税の額から 税込 / 税抜 / 決めない");
  eq(["090-1234-5678", "080 1234 5678", "060-1234-5678", "096-123-4567", "0968-12-3456", ""].map(L.isMobileNumber), [true, true, true, false, false, false], "携帯電話の番号 (固定電話は除く)");
  eq(["9012345678", "090-1234-5678", "096-123-4567"].map(L.slipPhone), ["09012345678", "090-1234-5678", "096-123-4567"], "先頭の 0 が抜けた携帯電話だけ補う");
}

/* ================================================================== */
section("3. 取込 (sales-cutover.ts)");
const T = "2030-01-01T00:00:00.000Z";
const cust = (id, code, name, extra = {}) => ({ id, code, name, kana: "", phone: "", postalCode: "", address: "", area: "", storeId: "tamana", type: "individual", preferredChannel: "phone", tags: [], notes: "", createdAt: T, updatedAt: T, ...extra });
const imported = (no, s, customerId, inclusive, extra = {}) => ({ id: `o_s${no}`, number: `S-${no}`, customerId, storeId: "tamana", title: "畳", category: "tatami", total: L.slipGross(s), status: "paid", contractDate: s.date, salesDate: s.date, completedAt: s.date, siteAddress: s.site || s.address, workerIds: [], progressNotes: [{ id: `pn_s${no}_${s.fingerprint}`, at: T, userId: "u", kind: "complete", body: L.slipNoteBody(s, inclusive) }], createdBy: "u", createdAt: T, updatedAt: T, source: "import", ...extra });
const one = (o) => L.parseSalesCsv([NEW_HEAD, row(o)].join("\n")).slips[0];
const oldOf = (line) => L.parseSalesCsv([OLD_HEAD, line].join("\n")).slips[0];

// 以前の CSV (引用符なし): 700 は金額がずれていた・701 は施工場所と建物名が欠けていた
const p700 = oldOf("700,2030/10/01,2030/10/01,10,架空　一郎,,096-000-0010,,,架空市みほん10,,個人,畳,1,表替え,1,1000,1000");
const n700 = one(base(700, { 売上日: "2030/10/01", 引上日: "2030/10/01", 得意先コード: 10, 得意先名: "架空　一郎", TELNO: "096-000-0010", 住所: "架空市みほん10", 商品名: "表替え", 数量: 5, 単価: 1000, 金額: 5000, 消費税: 455 }));
const p701 = oldOf("701,2030/10/02,2030/10/02,11,見本　花子,,096-000-0011,,,架空市みほん11,,個人,畳,1,表替え,2,5000,10000");
const n701 = one(base(701, { 売上日: "2030/10/02", 引上日: "2030/10/02", 得意先コード: 11, 得意先名: "見本　花子", TELNO: "096-000-0011", 携帯電話: "080-0000-0011", 住所: "架空市みほん11 みほんビル202", 施工場所: "みほん現場" }));
const p702 = oldOf("702,2030/10/03,2030/10/03,11,見本　花子,,096-000-0011,,,架空市みほん11,,個人,畳,1,表替え,1,1000,1000");
const n702 = one(base(702, { 売上日: "2030/10/03", 引上日: "2030/10/03", 得意先コード: 11, 得意先名: "見本　花子", TELNO: "096-000-0011", 携帯電話: "080-0000-0011", 住所: "架空市みほん11 みほんビル202", 数量: 9, 単価: 1000, 金額: 9000, 消費税: 818 }));
const linkSlip = one(base(800, { 得意先コード: 12, 得意先名: "例　次郎", TELNO: "090-0000-0012", 住所: "架空市みほん12", 金額: 22000, 単価: 11000, 消費税: 2000 }));
const exSlip = one(base(801, { 得意先コード: 13, 得意先名: "株式会社　例示", TELNO: "096-000-0013", FAXNO: "090-0000-9013", 住所: "架空市みほん13", 得意先区分: "旅館", 金額: 10000, 消費税: 1000 }));
const knownSlip = one(base(802, { 得意先コード: 10, 得意先名: "架空　一郎 (古いお名前)", TELNO: "096-000-9999", 住所: "架空市よそ1", 得意先媒体名: "チラシ" }));
const phSlip = one(base(803, { 得意先コード: 14, 得意先名: "仮名　三郎", TELNO: "9000000014", 住所: "架空市みほん町14-1" }));
const mergedSlip = one(base(804, { 得意先コード: 15, 得意先名: "統合　会社", 住所: "架空市みほん15" }));
const beforeSlip = one(base(5, { 売上日: "2006/03/31", 引上日: "", 得意先コード: 16, 得意先名: "昔　四郎", 消費税: 476 }));
const input = { slips: [n700, n701, n702, linkSlip, exSlip, knownSlip, phSlip, mergedSlip, beforeSlip], previous: [p700, p701, p702] };
const makeDb = () => ({
  stores: [{ id: "tamana", name: "玉名店", shortName: "玉名店", code: "T" }, { id: "nishi", name: "西店", shortName: "西店", code: "N" }, { id: "hq", name: "本部", shortName: "本部", code: "H", kind: "hq" }],
  users: [],
  salesAreas: [],
  customers: [
    cust("c_s10", "T-10", "架空 一郎", { phone: "096-000-0010", address: "架空市みほん10", notes: "社員が書いたメモ" }),
    cust("c_s11", "T-11", "見本 花子", { phone: "096-000-0011", address: "架空市みほん11" }),
    cust("cust_new", "C-1", "例 次郎", { phone: "090-0000-0012", address: "架空市みほん12" }),
    cust("cust_ph", "C-2", "仮名", { address: "架空市みほん", area: "みほん", tags: ["予定表から登録"], notes: "予定表 (スプレッドシート) から移行して登録しました。電話番号・住所は未登録です (予定表には地区とお名前だけ)。" }),
    cust("cust_kept", "C-3", "統合 会社", { phone: "096-000-0015", address: "架空市みほん15" }),
  ],
  orders: [
    imported(700, p700, "c_s10", true),
    imported(701, p701, "c_s11", true),
    imported(702, p702, "c_s11", true, { total: 1234 }), // 人が金額を直した受注
    { id: "o_sys", number: "O-2030-1", customerId: "cust_new", storeId: "nishi", title: "畳", category: "tatami", total: 22000, status: "paid", contractDate: "2030-11-10", salesDate: "2030-11-21", workerIds: [], progressNotes: [], createdBy: "u", createdAt: T, updatedAt: T },
  ],
  quotes: [],
  inquiries: [{ id: "inq1", number: "INQ-1", customerId: "c_s10", status: "in_progress", storeId: "tamana" }],
  schedule: [
    { id: "ev1", customerId: "cust_ph", date: "2030-11-19", kind: "pickup", title: "(みほん) 仮名 引き取り", storeId: "nishi", source: "import", assigneeIds: [] },
    { id: "ev2", customerId: "c_s10", date: "2030-11-18", kind: "pickup", title: "(みほん) 架空 引き取り", storeId: "nishi", source: "import", assigneeIds: [] },
  ],
  auditLogs: [{ id: "al1", entity: "customer", action: "delete", entityId: "c_s15", changes: [{ field: "mergeInto", before: null, after: "cust_kept" }] }],
});
const run = (db, inp = input) => {
  const audits = [];
  let n = 0;
  const r = C.applyCutover(db, inp, { now: "2030-12-03T03:00:00.000Z", userId: "system", newId: (p) => `${p}_${++n}`, audit: (e) => audits.push(e) });
  return { r, audits };
};
{
  const db = makeDb();
  const plan = C.planCutover(db, input);
  eq(plan.before.map((b) => b.no), ["5"], "コンパスの使い始め (2006-04-01) より前の伝票は取り込まない");
  eq(plan.links.map((l) => [l.no, l.orderNumber]), [["800", "O-2030-1"]], "新システムの同じお客様・同じ金額の受注は、番号だけを残す");
  eq(plan.creates.map((c) => [c.no, c.customerId ?? "", c.storeId, c.promote]), [["801", "", "hq", false], ["802", "c_s10", "nishi", false], ["803", "cust_ph", "nishi", true], ["804", "cust_kept", "tamana", false]], "コンパスだけの売上: 得意先コード・統合先・予定表の仮のお客様・新しいお客様");
  eq(plan.creates.find((c) => c.no === "802").openInquiries, ["INQ-1"], "対応中の問い合わせを知らせる");
  eq([plan.creates[0].total, plan.creates[0].inclusive], [11000, false], "税抜の伝票は税込に換算して登録");
  eq(plan.orderFixes.map((f) => [f.no, f.changes.map((c) => c.field)]), [["700", ["total"]], ["701", ["siteAddress"]], ["702", ["siteAddress"]]], "ずれていた金額・施工場所を直す");
  ok(plan.left.some((l) => l.no === "702" && l.reason.includes("金額はそのまま")), "人が直した金額は変えない");
  eq(plan.customerFixes.map((f) => [f.code, f.changes.map((c) => c.field)]), [["T-11", ["address", "contacts"]]], "建物名と抜けていた携帯電話");
  const before = JSON.parse(JSON.stringify(db));
  const { r, audits } = run(db);
  eq([r.linked, r.created, r.customersCreated.length, r.promoted, r.orderFixes, r.notesOnly, r.customerFixes], [1, 4, 1, 1, 3, 0, 1], "書き込みの件数");
  const o = (id) => db.orders.find((x) => x.id === id);
  const c = (id) => db.customers.find((x) => x.id === id);
  eq([o("o_s700").total, o("o_s700").amounts.tatami, o("o_s702").total, o("o_s701").siteAddress], [5000, 5000, 1234, "みほん現場"], "金額と施工場所 (人が直した金額はそのまま)");
  const sys = before.orders.find((x) => x.id === "o_sys");
  eq({ ...o("o_sys"), progressNotes: [] }, sys, "新システムの受注は経過メモのほかは変わらない (金額・売上日・お客様・店舗)");
  ok(o("o_sys").progressNotes.length === 1 && o("o_sys").progressNotes[0].id === `pn_s800_${linkSlip.fingerprint}` && !/明細 \(|担当者欄/.test(o("o_sys").progressNotes[0].body), "伝票の番号だけ (明細・担当者欄は書かない = 集計は新システムの記録のまま)");
  eq([o("o_s801").customerId, o("o_s801").total, o("o_s801").status, o("o_s801").salesDate, o("o_s801").source], ["c_s13", 11000, "paid", "2030-11-20", "import"], "新しいお客様の売上");
  eq([c("c_s13").type, c("c_s13").phone, c("c_s13").notes.includes("携帯: 090-0000-9013"), /FAX/.test(c("c_s13").notes)], ["corporate", "096-000-0013", true, false], "新しいお客様: 旅館は法人・FAX 欄の携帯は携帯として");
  const was10 = before.customers.find((x) => x.id === "c_s10");
  eq([c("c_s10").name, c("c_s10").phone, c("c_s10").address, c("c_s10").notes, c("c_s10").tags], [was10.name, was10.phone, was10.address, was10.notes, was10.tags], "登録済みのお客様の名前・電話・住所・メモ・タグは変えない");
  eq([c("cust_ph").name, c("cust_ph").phone, c("cust_ph").address, c("cust_ph").tags, c("cust_ph").notes.includes("未登録")], ["仮名 三郎", "09000000014", "架空市みほん町14-1", ["旧コード:T-14"], false], "予定表の仮のお客様を伝票の内容で正式な登録に (先頭の 0 を補う・「未登録」の文を外す)");
  eq([o("o_s804").customerId, c("c_s15"), c("cust_kept").tags], ["cust_kept", undefined, ["旧コード:T-15"]], "統合したお客様は統合先に登録 (消したお客様を作り直さない)");
  eq([c("c_s11").address, c("c_s11").contacts?.map((x) => [x.relation, x.phone])], ["架空市みほん11 みほんビル202", [["携帯電話", "080-0000-0011"]]], "建物名と携帯電話を足す");
  ok(audits.some((a) => a.entityId === "o_s801" && a.action === "create") && audits.some((a) => a.entityId === "o_s700" && a.changes?.[0]?.before === 1000) && audits.some((a) => a.entityId === "cust_kept" && a.changes?.[0]?.field === "tags"), "記録ごとの変更履歴");
  const p2 = C.planCutover(db, input);
  eq([p2.links.length, p2.creates.length, p2.orderFixes.length, p2.notesOnly, p2.customerFixes.length, p2.same], [0, 0, 0, 0, 0, 8], "2 回目は何もしない");
  ok(C.cutoverCsv(db, plan).split("\r\n").some((l) => l.startsWith('"取り込まない')), "一覧の CSV");
  // 指定した店舗・お客様
  const db3 = makeDb();
  const p3 = C.planCutover(db3, { ...input, stores: { 801: "nishi" }, customers: { 13: "c_s11" } });
  eq([p3.creates[0].storeId, p3.creates[0].storeHow, p3.creates[0].customerId], ["nishi", "確認した店舗", "c_s11"], "人が確かめた店舗・お客様を使う");
  // 以前の取込と内容が合わない伝票は触らない
  const db4 = makeDb();
  db4.orders[0].progressNotes[0].id = "pn_s700_other";
  ok(C.planCutover(db4, input).left.some((l) => l.no === "700"), "以前の取込の内容と合わない伝票はそのまま");
}

/* ================================================================== */
section("4. FAX 欄の携帯電話 (fax-mobile.ts)");
const faxDb = () => ({
  customers: [
    cust("f1", "T-1", "架空 一", { phone: "096-000-0001", notes: "【販売管理ソフト】FAX: 090-0000-0001 / 得意先コード: 1\n社員のメモ" }),
    cust("f2", "T-2", "架空 二", { phone: "", notes: "【販売管理ソフト】FAX: 080-0000-0002 / 得意先コード: 2" }),
    cust("f3", "T-3", "架空 三", { phone: "096-000-0003", notes: "【販売管理ソフト】携帯: 090-0000-0003 / FAX: 096-000-0033 / 得意先コード: 3" }),
    cust("f4", "T-4", "架空 四", { phone: "090-0000-0004", notes: "【販売管理ソフト】FAX: 090-0000-0004 / 得意先コード: 4" }),
  ],
});
{
  const db = faxDb();
  const plan = F.planFaxMobile(db, { "T-1": { relation: "妻", name: "花子" } });
  eq(plan.map((f) => [f.code, f.how, f.relation]), [["T-1", "contact", "妻"], ["T-2", "phone", "携帯電話"], ["T-4", "already", "携帯電話"]], "FAX 欄が携帯電話のお客様だけ (固定電話の FAX は変えない)");
  const audits = [];
  eq(F.applyFaxMobile(db, plan, { now: T, newId: (p) => `${p}_1`, audit: (e) => audits.push(e) }), 3, "書き込み");
  const c = (id) => db.customers.find((x) => x.id === id);
  eq([c("f1").phone, c("f1").contacts, c("f1").notes], ["096-000-0001", [{ id: "cc_1", relation: "妻", name: "花子", phone: "090-0000-0001" }], "【販売管理ソフト】得意先コード: 1\n社員のメモ"], "ほかの電話番号に登録し、FAX の記載を外す (社員のメモは残す)");
  eq([c("f2").phone, c("f2").contacts], ["080-0000-0002", undefined], "主の電話が空なら主の電話に");
  eq([c("f3").notes, c("f4").contacts], [faxDb().customers[2].notes, undefined], "固定電話の FAX はそのまま・登録済みの番号は重ねない");
  eq([audits.length, audits[0].changes.map((x) => x.field)], [3, ["notes", "contacts"]], "お客様ごとの変更履歴");
  eq(F.planFaxMobile(db).length, 0, "2 回目は何もしない");
}

/* ================================================================== */
section("5. 現金出納帳の行を入金の記録につなぐ (cash-link.ts)");
const cashDb = () => ({
  customers: [cust("c1", "T-1", "株式会社 架空")],
  invoices: [{ id: "i1", number: "INV-1", customerId: "c1", storeId: "tamana", total: 9900, paidAmount: 9900, status: "paid" }],
  payments: [{ id: "p1", invoiceId: "i1", date: "2030-12-01", amount: 9900, method: "cash", depositedAt: T, recordedBy: "u", createdAt: T }],
  cashEntries: [
    { id: "k1", number: "CASH-1", storeId: "tamana", date: "2030-12-01", direction: "in", amount: 9900, account: "売掛金回収 (現金入金)", description: "店頭でのお支払い", source: "manual", recordedBy: "u", createdAt: T, updatedAt: T },
    { id: "k2", number: "CASH-2", storeId: "nishi", date: "2030-12-01", direction: "in", amount: 9900, account: "売掛金回収 (現金入金)", description: "", source: "manual", recordedBy: "u", createdAt: T, updatedAt: T },
  ],
});
{
  const db = cashDb();
  eq(K.planCashLink(db, { invoice: "INV-1", cashLine: "CASH-2" }).ok, false, "店舗の違う行は断る");
  const bad = cashDb();
  bad.payments[0].amount = 5000;
  eq(K.planCashLink(bad, { invoice: "INV-1", cashLine: "CASH-1" }).ok, false, "金額の合う現金の入金がなければ断る");
  const audits = [];
  const r = K.applyCashLink(db, { invoice: "INV-1", cashLine: "CASH-1" }, { now: "2030-12-03T00:00:00.000Z", audit: (e) => audits.push(e) });
  const k = db.cashEntries[0];
  eq([r.ok, k.source, k.sourceId, k.counterparty, k.description], [true, "payment", "p1", "株式会社 架空", "INV-1 の入金 (店頭でのお支払い)"], "行が入金の行になる");
  eq([k.number, k.date, k.amount, db.cashEntries.length, db.payments.length, db.invoices[0].paidAmount], ["CASH-1", "2030-12-01", 9900, 2, 1, 9900], "番号・日付・金額・行の数・入金額は変わらない");
  ok(audits.length === 1 && audits[0].entity === "cash", "変更履歴");
  eq(K.applyCashLink(db, { invoice: "INV-1", cashLine: "CASH-1" }, { now: T, audit: () => {} }).ok, false, "2 回目は断る");
}

/* ================================================================== */
section("6. 開発担当用の手直し (/api/cron/data-fix) と画面の取込");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = (qs, body, auth = "Bearer test-cron-secret") => route.POST(new Request(`http://test.local/api/cron/data-fix?task=${qs}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  await store.mutate((d) => {
    const x = makeDb();
    d.customers.push(...x.customers, ...faxDb().customers, cust("c1", "T-9001", "株式会社 架空"));
    d.orders.push(...x.orders);
    d.schedule.push(...x.schedule);
    d.auditLogs.push({ ...x.auditLogs[0], at: T, userId: "u", entityLabel: "", summary: "" });
    const y = cashDb();
    d.invoices.push(...y.invoices.map((i) => ({ ...i, items: [], issueDate: "2030-12-01", dueDate: "2030-12-31" })));
    d.payments.push(...y.payments);
    d.cashEntries.push(...y.cashEntries);
  });
  eq((await call("sales-cutover", input, "Bearer wrong")).status, 401, "鍵が違えば断る");
  eq((await call("sales-cutover", { slips: "x" })).status, 400, "本文が読めなければ断る");
  eq((await call("sales-cutover", { ...input, stores: { 801: "なし" } })).status, 400, "ない店舗の指定は断る");
  const orders0 = store.getDb().orders.length;
  let j = await (await call("sales-cutover", input)).json();
  eq([j.applied, j.links, j.creates, j.before, j.amountFixes, store.getDb().orders.length], [false, 1, 4, 1, 1, orders0], "確認だけでは書き込まない");
  ok((await (await call("sales-cutover&csv=1", input)).text()).includes("伝票№"), "一覧の CSV");
  j = await (await call("sales-cutover&apply=1", input)).json();
  eq([j.applied, j.result.created, store.getDb().orders.length], [true, 4, orders0 + 4], "書き込み");
  j = await (await call("sales-cutover&apply=1", input)).json();
  eq([j.applied, j.creates, j.links], [false, 0, 0], "2 回目は何も書かない");
  j = await (await call("fax-mobile", { hints: { "T-1": { relation: "妻" } } })).json();
  eq([j.applied, j.count], [false, 3], "FAX 欄の携帯電話: 確認");
  j = await (await call("fax-mobile&apply=1", { hints: { "T-1": { relation: "妻" } } })).json();
  eq([j.applied, j.count, store.getDb().customers.find((x) => x.id === "f1").contacts[0].relation], [true, 3, "妻"], "FAX 欄の携帯電話: 書き込み");
  j = await (await call("cash-link&invoice=INV-1&cash=CASH-1")).json();
  eq([j.ok, j.applied], [true, false], "現金出納帳の行: 確認");
  j = await (await call("cash-link&invoice=INV-1&cash=CASH-1&apply=1")).json();
  eq([j.applied, store.getDb().cashEntries.find((x) => x.id === "k1").source], [true, "payment"], "現金出納帳の行: 書き込み");
  ok(store.getDb().auditLogs.some((a) => a.entity === "cash" && a.entityId === "k1") && store.getDb().auditLogs.some((a) => a.entityId === "o_s801"), "変更履歴");
}

/* ================================================================== */
section("7. 過去の売上の消費税の直し (slip-tax.ts。お客様のご連絡 2026-12-03「■9」)");
{
  const X = await imp("lib/slip-tax.ts");
  const store = await imp("lib/db/store.ts");
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = async (qs, body) => {
    const r = await route.POST(new Request(`http://test.local/api/cron/data-fix?task=${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-secret", "content-type": "application/json" }, body: JSON.stringify(body) }));
    return { status: r.status, text: await r.text() };
  };
  const at = (no, date, amount, tax) => one(base(no, { 売上日: date.replaceAll("-", "/"), 引上日: "", 得意先コード: 1, 得意先名: "架空　税", 数量: 1, 単価: amount, 金額: amount, 消費税: tax }));
  // 税込の金額に 5% を加えて登録していた / 税抜なのに税込で登録していた / 正しい / 決まらない / 台帳とまとめた / 人が直した / 請求書がある
  const over = at(9001, "2010-05-10", 10500, 500);
  const under = at(9002, "2022-05-10", 10000, 1000);
  const good = at(9003, "2022-05-11", 11000, 1000);
  const unknown = at(9004, "2010-05-12", 10000, undefined);
  const onLedger = at(9005, "2010-05-13", 10500, 500);
  const edited = at(9006, "2010-05-14", 10500, 500);
  const billed = at(9007, "2010-05-15", 10500, 500);
  const slips = [over, under, good, unknown, onLedger, edited, billed, at(9999, "2010-05-16", 1050, 50)];
  const ord = (no, s, inclusive, extra = {}) => imported(no, s, "c_s10", inclusive, { total: Math.round(L.slipGross(s) * (inclusive ? 1 : 1 + L.taxRate(s.date))), ...extra });
  const before = (o) => structuredClone(o);
  await store.mutate((d) => {
    d.orders.push(
      ord(9001, over, false),
      ord(9002, under, true),
      ord(9003, good, true),
      ord(9004, unknown, false),
      { ...ord(9005, onLedger, false), id: "o_ledger9005", number: "O-9005" },
      ord(9006, edited, false, { total: 12345 }),
      ord(9007, billed, false),
    );
    d.invoices.push({ id: "inv_tax", number: "INV-TAX", orderId: "o_s9007", customerId: "c_s10", storeId: "tamana", status: "issued", total: 11025, paidAmount: 0, issueDate: "2030-12-01", dueDate: "2030-12-31", items: [], createdAt: T, updatedAt: T });
  });
  const o = (no) => store.getDb().orders.find((x) => x.id === `o_s${no}`);
  const was = Object.fromEntries([9003, 9004, 9006, 9007].map((n) => [n, before(o(n))]));
  eq((await call("slip-tax", { slips: "x" })).status, 400, "本文が読めなければ断る");
  let j = JSON.parse((await call("slip-tax", { slips })).text);
  eq([j.applied, j.rows, j.net, j.same, j.undecided, j.ledger, j.missing, j.leftCount], [false, 2, 10500 - 11025 + 1000, 1, 1, 1, 1, 2], "確認だけ: 直す 2 件・そのままの理由ごとの件数");
  eq([o(9001).total, j.years["2010"], j.years["2022"]], [11025, { n: 1, net: -525 }, { n: 1, net: 1000 }], "確認だけでは書き込まない・年ごとの差額");
  const csv = (await call("slip-tax&csv=1", { slips })).text;
  ok(csv.includes("9001") && csv.includes("11025") && csv.includes("10500") && !csv.includes("9003"), "一覧の CSV (修正前・修正後)");
  j = JSON.parse((await call("slip-tax&apply=1&limit=1", { slips })).text);
  eq([j.applied, j.result.orders, j.result.rest], [true, 1, 1], "limit の件数ずつ書き込む (続きはもう一度)");
  j = JSON.parse((await call("slip-tax&apply=1", { slips })).text);
  eq([j.result.orders, j.result.rest, o(9001).total, o(9001).amounts.tatami, o(9002).total, o(9002).amounts.tatami], [1, 0, 10500, 10500, 11000, 11000], "税込の伝票に加えていた消費税を外す・税抜の伝票に消費税を加える");
  ok(o(9001).progressNotes[0].body.includes("明細 (税込)") && o(9002).progressNotes[0].body.includes("明細 (税抜)") && o(9001).progressNotes[0].id === `pn_s9001_${over.fingerprint}`, "経過メモの書き方をそろえる (伝票の番号・控えはそのまま)");
  for (const n of [9003, 9004, 9006, 9007]) eq(o(n), was[n], `変えない: ${n}`);
  eq(store.getDb().orders.find((x) => x.id === "o_ledger9005").total, 11025, "売上台帳とまとめた売上は台帳の金額のまま");
  const log = store.getDb().auditLogs.filter((a) => a.entityId === "o_s9001").at(-1);
  eq(log.changes, [{ field: "total", before: 11025, after: 10500 }], "受注ごとの変更履歴 (変更前・変更後)");
  j = JSON.parse((await call("slip-tax&apply=1", { slips })).text);
  eq([j.applied, j.rows], [false, 0], "2 回目は何も書かない");
  eq(X.planSlipTax(store.getDb(), [under]).same, 1, "直したあとは「正しい」");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
