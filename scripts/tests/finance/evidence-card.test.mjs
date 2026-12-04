/**
 * 経理の第 2・3 段階の土台のテスト: 明細のファイルの読み取り (statements/read.ts)・証憑の保存と検索 (evidence/)・会社のカードの利用明細 (company-card/)
 *   node scripts/tests/finance/evidence-card.test.mjs   (npm run test:finance)
 * データはこのファイルの中の架空の記録だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-evidence-card-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "evidence-card-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-evidence-card",
  CRON_SECRET: "test-cron-evidence-card",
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
const form = (obj, files = []) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else if (v !== undefined && v !== null) fd.set(k, String(v));
  }
  for (const [k, name, buf] of files) fd.append(k, new File([buf], name));
  return fd;
};

const { TABLES } = await imp("lib/db/schema.ts");
const store = await imp("lib/db/store.ts");
const RD = await imp("lib/statements/read.ts");
const EV = await imp("lib/evidence/evidence.ts");
const EVS = await imp("lib/evidence/store.ts");
const CC = await imp("lib/company-card/card.ts");
const PERM = await imp("lib/auth/permissions.ts");
const ACC = await imp("lib/accounting.ts");
const A_CC = await imp("lib/actions/company-card.ts");
const A_EV = await imp("lib/actions/evidence.ts");
const XW = await imp("lib/xlsx-write.ts");

const at = "2031-01-01T00:00:00.000Z";
const u = (id, role, storeId) => ({ id, name: id, kana: id, role, storeId, active: true, email: `${id}@example.test`, createdAt: at, updatedAt: at });
const admin = u("u_admin", "admin", "hq");
const office = u("u_office", "hq_staff", "hq");
const mgr = u("u_mgr", "store_manager", "koshi");
const staff = u("u_staff", "store_staff", "koshi");
const st = (id, name, shortName, kind = "store") => ({ id, code: id, name, shortName, kind, color: "#14a39a", address: "", phone: "", postalCode: "" });
function makeDb() {
  const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
  db.settings = [];
  db.stores = [st("koshi", "合志店", "合志"), st("chuo", "中央店", "中央"), st("nishi", "西店", "西"), st("tamana", "玉名店", "玉名"), st("hq", "本部・ショールーム", "本部", "hq")];
  db.users = [admin, office, mgr, staff];
  return db;
}
async function resetDb(fill) {
  await store.mutate((x) => {
    const d = makeDb();
    if (fill) fill(d);
    for (const k of Object.keys(x)) if (!(k in d)) delete x[k];
    for (const k of Object.keys(d)) x[k] = d[k];
  });
}

/* ---------------- 1. 明細のファイルの読み取り ---------------- */
section("1. 明細のファイルの読み取り (CSV・Shift_JIS・Excel・金額・日付・名前)");
{
  eq([RD.parseYen("1,234"), RD.parseYen("△500"), RD.parseYen("▲1,000円"), RD.parseYen("(300)"), RD.parseYen("￥２，５００"), RD.parseYen("-80"), RD.parseYen(""), RD.parseYen("abc")], [1234, -500, -1000, -300, 2500, -80, undefined, undefined], "金額 (カンマ・△▲・かっこ・全角・円)");
  eq(
    [RD.parseDate("2031/11/05"), RD.parseDate("2031-1-5"), RD.parseDate("20311105"), RD.parseDate("R13.11.05"), RD.parseDate("令和13年11月5日"), RD.parseDate("11/05", { refDate: "2031-11-28" }), RD.parseDate("12/30", { refDate: "2032-01-10" }), RD.parseDate(47427), RD.parseDate("2031/02/30")],
    ["2031-11-05", "2031-01-05", "2031-11-05", "2031-11-05", "2031-11-05", "2031-11-05", "2031-12-30", "2029-11-05", undefined],
    "日付 (区切り・和暦・年のない日付は基準の日の年、年をまたぐときは前の年・Excel の日付・ない日)",
  );
  eq(RD.parseDateTime("2031/11/05 13:04:59"), { date: "2031-11-05", time: "13:04" }, "日時");
  eq([RD.nameKey("ｶ)ﾐﾅﾄｺｳﾑﾃﾝ"), RD.nameKey("株式会社 みなと工務店")].map((x) => x.length > 0), [true, true], "名前のキー");
  ok(RD.nameScore("株式会社みなと工務店", "ミナト工務店") >= 0.85, "株式会社・ひらがな / カタカナの違いは同じ名前");
  eq(RD.nameScore("みなと工務店", "あおば商店"), 0, "違う名前は 0");
  const csv = "利用日,利用店名,利用金額,備考\n2031/11/02,ホームセンターあおば,3300,\n2031/11/03,ガソリンスタンドみなと,5500,\n合計,,8800,\n";
  const t1 = RD.readStatementFile("a.csv", iconv.encode(csv, "Shift_JIS"));
  eq(t1[0].rows[1], ["2031/11/02", "ホームセンターあおば", "3300", ""], "Shift_JIS の CSV を読む");
  const t2 = RD.readStatementFile("a.csv", Buffer.from("﻿" + csv, "utf8"));
  eq(t2[0].rows[2][1], "ガソリンスタンドみなと", "UTF-8 (BOM つき) の CSV を読む");
  const xl = XW.writeXlsx([{ name: "明細", rows: [["カードご利用明細"], [], ["ご利用日", "ご利用店名", "ご利用金額"], ["2031/11/02", "ホームセンターあおば", 3300]] }]);
  const t3 = RD.readStatementFile("a.xlsx", Buffer.from(xl));
  const found = RD.findColumns(t3[0].rows, { date: ["ご利用日"], merchant: ["ご利用店名"], amount: ["ご利用金額", /金額/] }, { required: ["date", "merchant", "amount"] });
  eq([found?.headerRow, found?.cols], [2, { date: 0, merchant: 1, amount: 2 }], "Excel の表の見出しの行を探す (上に題名・空の行)");
  eq(RD.findColumns([["a", "b"]], { date: ["日付"] }, { required: ["date"] }), undefined, "見出しがなければ undefined");
}

/* ---------------- 2. 証憑 ---------------- */
section("2. 証憑の保存・重複・訂正・削除・検索");
{
  const db = makeDb();
  const f = (n, s) => ({ key: `evidence/2031-11/x/${n}`, name: `${n}.pdf`, type: "application/pdf", size: 10, sha256: s });
  const base = { month: "2031-11", kind: "supplier_invoice", source: "mail", receivedAt: "2031-11-05T01:00:00.000Z" };
  const a = EV.addEvidence(db, { ...base, id: "evd_a", title: "請求書 A", date: "2031-10-31", amount: 33000, counterparty: "あおば商店", files: [f(1, "h1")], sourceRef: "mail:1" }, "u_admin", at);
  ok(a.created && db.settings.some((s) => s.id === "evidence:2031-11"), "受け取った月の settings の行に記録");
  const again = EV.addEvidence(db, { ...base, id: "evd_b", title: "請求書 A (再送)", files: [f(1, "h1")], refs: [{ type: "purchase", id: "pi1" }] }, "u_admin", at);
  ok(!again.created && again.doc.id === "evd_a" && again.doc.refs.length === 1, "同じ中身のファイルは 1 件 (ひも付けだけ足す)");
  const bySrc = EV.addEvidence(db, { ...base, id: "evd_c", title: "別のファイル", files: [f(2, "h2")], sourceRef: "mail:1" }, "u_admin", at);
  ok(!bySrc.created, "同じ元 (メールの番号) は 1 件");
  const other = EV.addEvidence(db, { ...base, kind: "receipt", id: "evd_d", title: "領収書", date: "2031-11-02", amount: 5500, counterparty: "みなと燃料", files: [f(3, "h3")], storeId: "koshi" }, "u_admin", at);
  ok(other.created, "別のファイルは別の証憑");
  eq(EV.updateEvidence(db, "evd_a", { amount: 34000 }, "u_admin", "", at), "訂正の理由を入れてください。", "訂正は理由が必須");
  eq(EV.updateEvidence(db, "evd_a", { amount: 34000, counterparty: "あおば商店" }, "u_admin", "請求書の訂正版", at), undefined, "訂正");
  const doc = EV.findEvidence(db, "evd_a");
  eq([doc.amount, doc.history.at(-1).action, doc.history.at(-1).reason, doc.history.at(-1).changes], [34000, "update", "請求書の訂正版", [{ field: "amount", before: 33000, after: 34000 }]], "訂正の前の値・理由を履歴に残す (変わらない項目は残さない)");
  ok(/理由/.test(EV.deleteEvidence(db, "evd_a", "u_admin", "", at) ?? ""), "削除は理由が必須");
  eq(EV.deleteEvidence(db, "evd_a", "u_admin", "二重に受け取った", at), undefined, "削除の扱い");
  const docs = EV.evidenceDocs(db);
  eq(docs.length, 2, "削除の扱いでも記録は残る");
  eq(EV.searchEvidence(docs, {}).map((d) => d.id), ["evd_d"], "削除の扱いのものは既定の検索に出ない");
  eq(EV.searchEvidence(docs, { includeDeleted: true }).length, 2, "「削除の扱いにしたものも」で出る");
  eq(EV.restoreEvidence(db, "evd_a", "u_admin", "", at), undefined, "元に戻す");
  const all = EV.evidenceDocs(db);
  eq(EV.searchEvidence(all, { from: "2031-10-01", to: "2031-10-31" }).map((d) => d.id), ["evd_a"], "取引の年月日で探す");
  eq(EV.searchEvidence(all, { min: 5000, max: 6000 }).map((d) => d.id), ["evd_d"], "取引の金額で探す");
  eq(EV.searchEvidence(all, { counterparty: "アオバ" }).map((d) => d.id), ["evd_a"], "取引先で探す (カタカナ・ひらがなの違い)");
  eq(EV.evidenceOf(db, { type: "purchase", id: "pi1" }).map((d) => d.id), ["evd_a"], "記録から証憑を引く");
  ok(PERM.canViewEvidence(office) && PERM.canViewEvidence(mgr, "koshi") && !PERM.canViewEvidence(mgr, "chuo") && !PERM.canViewEvidence(mgr) && !PERM.canViewEvidence(staff, "koshi"), "見られるのは本部・管理者と、自店舗の証憑の店長");
  ok(PERM.canEditEvidence(office) && !PERM.canEditEvidence(mgr), "登録・訂正・削除は本部スタッフ・管理者");
}

section("2b. 証憑の登録・訂正・削除の操作 (ファイルは消さない)");
{
  await resetDb();
  const pdf = Buffer.from("%PDF-1.4\n%架空の請求書\n");
  let r = await act(mgr, () => A_EV.registerEvidence(form({ kind: "supplier_invoice", date: "2031-11-01", amount: "11,000", counterparty: "あおば商店" }, [["files", "請求書.pdf", pdf]])));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は登録できない");
  r = await act(office, () => A_EV.registerEvidence(form({ kind: "supplier_invoice", date: "2031-11-01", amount: "11,000" }, [["files", "請求書.pdf", pdf]])));
  ok(/取引先/.test(r.err ?? ""), "取引先は必須");
  r = await act(office, () => A_EV.registerEvidence(form({ kind: "supplier_invoice", date: "2031-11-01", amount: "11,000", counterparty: "あおば商店" }, [["files", "請求書.pdf", pdf]])));
  const docs = EV.evidenceDocs(store.getDb());
  ok(/登録しました/.test(r.msg ?? "") && docs.length === 1, "登録");
  const d = docs[0];
  eq([d.amount, d.date, d.files[0].type, d.files[0].sha256.length], [11000, "2031-11-01", "application/pdf", 64], "金額・日付・ファイルの種類と SHA-256");
  const bytes = await EVS.readEvidenceFile(d, 0);
  ok(bytes && bytes.bytes.equals(pdf), "ファイルは元のまま保存");
  r = await act(office, () => A_EV.registerEvidence(form({ kind: "supplier_invoice", date: "2031-11-01", amount: "11000", counterparty: "あおば商店" }, [["files", "同じ.pdf", pdf]])));
  ok(/すでにあります/.test(r.msg ?? "") && EV.evidenceDocs(store.getDb()).length === 1, "同じファイルは 2 件にしない");
  r = await act(office, () => A_EV.correctEvidence(d.id, form({ title: "", kind: "supplier_invoice", date: "2031-11-02", amount: "12100", counterparty: "あおば商店", storeId: "" })));
  ok(/理由/.test(r.err ?? ""), "訂正は理由が必須");
  r = await act(office, () => A_EV.correctEvidence(d.id, form({ title: "", kind: "supplier_invoice", date: "2031-11-02", amount: "12100", counterparty: "あおば商店", storeId: "", reason: "日付の誤り" })));
  const d2 = EV.findEvidence(store.getDb(), d.id);
  eq([d2.title, d2.date, d2.amount, d2.history.length], [d.title, "2031-11-02", 12100, 2], "訂正 (件名の空欄は今のまま)");
  ok(store.getDb().auditLogs.some((a) => a.entity === "evidence" && a.action === "update" && a.changes?.some((c) => c.field === "date")), "変更履歴にも訂正の前後");
  r = await act(office, () => A_EV.removeEvidence(d.id, form({ reason: "取り違え" })));
  const d3 = EV.findEvidence(store.getDb(), d.id);
  ok(d3.deleted && fs.existsSync(path.join(work, "uploads", d3.files[0].key)), "削除の扱いでもファイルは残る");
}

/* ---------------- 3. 会社のカードの利用明細 ---------------- */
section("3. 会社のカードの利用明細の読み取り・学習・突き合わせ");
{
  const csv = [
    "ご利用日,ご利用店名,ご利用金額,カード番号,ご利用者,備考",
    "11/02,ホームセンターあおば,3300,1234-56XX-XXXX-9876,本部,",
    "11/03,ガソリンスタンドみなと,5500,****9876,本部,",
    "11/03,ガソリンスタンドみなと,5500,****9876,本部,",
    "11/10,ホームセンターあおば,-1100,****9876,本部,返品",
    "11/12,ネット通販みどり,0,****9876,本部,",
    ",,,,,",
    "ご請求合計,,13200,,,",
  ].join("\n");
  const r = CC.parseCardStatement(RD.readStatementFile("card.csv", iconv.encode(csv, "Shift_JIS")), { refDate: "2031-11-28" });
  eq(r.lines.map((l) => [l.date, l.merchant, l.amount, l.card]), [["2031-11-02", "ホームセンターあおば", 3300, "****9876"], ["2031-11-03", "ガソリンスタンドみなと", 5500, "****9876"], ["2031-11-03", "ガソリンスタンドみなと", 5500, "****9876"], ["2031-11-10", "ホームセンターあおば", -1100, "****9876"]], "行 (合計・0 円は除く・カードの番号は下 4 桁だけ・返品はマイナス)");
  ok(new Set(r.lines.map((l) => l.id)).size === 4, "同じ日・同じ金額の 2 回の利用も別の行");
  const r2 = CC.parseCardStatement(RD.readStatementFile("card.csv", Buffer.from(csv)), { refDate: "2031-11-28" });
  eq(r2.lines.map((l) => l.id), r.lines.map((l) => l.id), "同じ明細を読み直すと同じ ID (2 回取り込まない)");
  ok(/見出し/.test(CC.parseCardStatement([{ name: "x", rows: [["a", "b"], ["1", "2"]] }]).errors[0]), "見出しのない表は理由を返す");
  eq([CC.taxOf(11000), CC.taxOf(10800, true), CC.taxOf(-1100), CC.taxOf(0)], [1000, 800, -100, 0], "消費税の目安 (返品はマイナス)");

  const db = makeDb();
  db.settings.push({ id: CC.CARD_SETTINGS_ID, value: { cards: [{ label: "本部のカード", last4: "9876", storeId: "chuo" }] }, updatedAt: at });
  db.expenses = [{ id: "e1", number: "EXP-1", storeId: "nishi", submittedBy: "u_staff", date: "2031-11-04", vendor: "ガソリンスタンドみなと", amount: 5500, taxAmount: 500, account: "車両費 (ガソリン代)", paymentMethod: "card", description: "", status: "paid", source: "manual", documentId: "doc1", createdAt: at, updatedAt: at }];
  const lines = r.lines.map((l) => ({ ...l, importedAt: at, importedBy: "u_admin", status: "open" }));
  const s1 = CC.suggestCardLine(db, lines[0], lines);
  eq([s1.storeId, s1.account ? true : false], ["chuo", true], "初めての利用先: カードのふだんの店舗 + 言葉の科目");
  const s2 = CC.suggestCardLine(db, lines[1], lines);
  eq([s2.storeId, s2.account], ["nishi", "車両費 (ガソリン代)"], "法人カードの経費に同じ支払先があればその店舗・科目");
  const learned = [...lines.slice(0, 3), { ...lines[0], id: "prev", date: "2031-10-02", status: "registered", parts: [{ storeId: "tamana", account: "消耗品費", amount: 3300, taxAmount: 300 }], handledAt: "2031-10-30T00:00:00.000Z" }];
  const s3 = CC.suggestCardLine(db, lines[0], learned);
  eq([s3.storeId, s3.account], ["tamana", "消耗品費"], "前に振り分けた同じ利用先を覚える");
  eq(CC.matchingExpenses(db, lines[1], new Set()).map((e) => e.id), ["e1"], "同じ金額・3 日以内の法人カードの経費 = 同じ買い物の候補");
  eq(CC.matchingExpenses(db, lines[1], new Set(["e1"])).length, 0, "ほかの行と結んだ経費は候補にしない");
  eq(CC.matchingExpenses(db, { ...lines[1], date: "2031-11-08" }, new Set()).length, 0, "4 日以上離れていれば候補にしない");
  const S = new Set(["koshi", "chuo"]);
  const A = new Set(["消耗品費", "車両費 (ガソリン代)"]);
  ok(/合いません/.test(CC.partsProblem({ amount: 3300 }, [{ storeId: "koshi", account: "消耗品費", amount: 3000, taxAmount: 0 }], S, A) ?? ""), "分けた合計が合わなければ断る");
  ok(/店舗/.test(CC.partsProblem({ amount: 3300 }, [{ storeId: "", account: "消耗品費", amount: 3300, taxAmount: 0 }], S, A) ?? ""), "店舗は必須");
  eq(CC.partsProblem({ amount: 3300 }, [{ storeId: "koshi", account: "消耗品費", amount: 2200, taxAmount: 0 }, { storeId: "chuo", account: "車両費 (ガソリン代)", amount: 1100, taxAmount: 0 }], S, A), undefined, "分けた合計 = 利用金額");
}

section("3b. 取込・まとめて登録・分けて登録・結ぶ・対象外・戻す (操作)");
{
  await resetDb((d) => {
    d.expenses = [{ id: "e1", number: "EXP-2031-0001", storeId: "nishi", submittedBy: "u_staff", date: "2031-11-04", vendor: "ガソリンスタンドみなと", amount: 5500, taxAmount: 500, account: "車両費 (ガソリン代)", paymentMethod: "card", description: "", status: "paid", source: "manual", documentId: "doc1", createdAt: at, updatedAt: at }];
  });
  const csv = "ご利用日,ご利用店名,ご利用金額\n2031/11/02,ホームセンターあおば,3300\n2031/11/03,ガソリンスタンドみなと,5500\n2031/11/05,文具のみどり,2200\n2031/11/06,年会費,1100\n";
  const file = iconv.encode(csv, "Shift_JIS");
  let r = await act(mgr, () => A_CC.importCardStatement(form({}, [["files", "11月.csv", file]])));
  ok(/本部スタッフ・管理者/.test(r.err ?? ""), "店長は取り込めない");
  r = await act(office, () => A_CC.importCardStatement(form({}, [["files", "メモ.csv", Buffer.from("a,b\n1,2\n")]])));
  ok(/見出し/.test(r.err ?? "") && CC.cardLines(store.getDb()).length === 0, "読めないファイルは何も取り込まない");
  r = await act(office, () => A_CC.importCardStatement(form({}, [["files", "11月.csv", file]])));
  let lines = CC.cardLines(store.getDb());
  ok(/新しい行 4 行/.test(r.msg ?? "") && /1 行は登録済みの経費と同じ/.test(r.msg ?? ""), `取込 (${r.msg})`);
  eq(lines.map((l) => l.status), ["open", "linked", "open", "open"], "同じ買い物の経費 (レシートから登録済み) は自動で結ぶ");
  const ev = EV.evidenceDocs(store.getDb()).filter((d) => d.kind === "card_statement");
  eq([ev.length, ev[0].refs.length, ev[0].amount], [1, 4, 12100], "元のファイルは証憑 (利用明細) として保存");
  r = await act(office, () => A_CC.importCardStatement(form({}, [["files", "11月 (2回目).csv", file]])));
  ok(/新しい行 0 行/.test(r.msg ?? "") && CC.cardLines(store.getDb()).length === 4, "同じ明細をもう一度取り込んでも増えない");
  eq(EV.evidenceDocs(store.getDb()).filter((d) => d.kind === "card_statement").length, 1, "同じファイルの証憑も 1 件");

  const [l1, , l3, l4] = lines;
  r = await act(office, () => A_CC.registerCardLines(form({ line: [l1.id, l3.id], [`store_${l1.id}`]: "koshi", [`account_${l1.id}`]: "消耗品費", [`store_${l3.id}`]: "", [`account_${l3.id}`]: "消耗品費" })));
  ok(/店舗/.test(r.err ?? "") && store.getDb().expenses.length === 1 && CC.cardLines(store.getDb()).every((l) => l.status !== "registered"), "1 行でも店舗がなければ何も登録しない");
  r = await act(office, () => A_CC.registerCardLines(form({ line: [l1.id], [`store_${l1.id}`]: "koshi", [`account_${l1.id}`]: "消耗品費" })));
  let db = store.getDb();
  const e = db.expenses.find((x) => x.vendor === "ホームセンターあおば");
  eq([e?.storeId, e?.account, e?.amount, e?.taxAmount, e?.paymentMethod, e?.status, e?.paidAt], ["koshi", "消耗品費", 3300, 300, "card", "paid", "2031-11-02"], "経費 (法人カード・精算済み) を作る");
  const j = ACC.buildJournal(db, { from: "2031-11-01", to: "2031-11-30", kinds: ["expense"] }).filter((x) => x.sourceId === e.id || x.ref === e.number || JSON.stringify(x).includes(e.number));
  ok(j.length >= 1 && j.every((x) => x.credit.account === "未払金"), "会計データは 借方 科目 / 貸方 未払金 (今までの法人カードの経費と同じ)");
  r = await act(office, () => A_CC.registerCardLineSplit(l3.id, form({ p1_store: "koshi", p1_account: "消耗品費", p1_amount: "1,200", p2_store: "tamana", p2_account: "新聞図書費", p2_amount: "900" })));
  ok(/合いません/.test(r.err ?? ""), "分けた合計が合わなければ断る");
  r = await act(office, () => A_CC.registerCardLineSplit(l3.id, form({ p1_store: "koshi", p1_account: "消耗品費", p1_amount: "1,200", p2_store: "tamana", p2_account: "新聞図書費", p2_amount: "1000" })));
  db = store.getDb();
  const split = db.expenses.filter((x) => x.vendor === "文具のみどり");
  eq(split.map((x) => [x.storeId, x.account, x.amount]), [["koshi", "消耗品費", 1200], ["tamana", "新聞図書費", 1000]], `店舗・科目に分けて登録 (${r.err ?? r.msg})`);
  r = await act(office, () => A_CC.ignoreCardLine(l4.id, form({})));
  ok(/理由/.test(r.err ?? ""), "対象外は理由が必須");
  r = await act(office, () => A_CC.ignoreCardLine(l4.id, form({ note: "年会費は別に仕訳" })));
  lines = CC.cardLines(store.getDb());
  eq(lines.map((l) => l.status), ["registered", "linked", "registered", "ignored"], "状態");
  const sum = CC.cardMonths(store.getDb())[0];
  eq([sum.total, sum.registered + sum.linked + sum.ignored + sum.open, sum.openCount, sum.noReceipt], [12100, 12100, 0, 2], "月のまとめ (明細の合計 = 登録 + 結んだ + 対象外 + 振り分け待ち・領収書のない登録)");
  r = await act(office, () => A_CC.addCardReceipt(l1.id, form({}, [["file", "レシート.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")]])));
  ok(CC.findCardLine(store.getDb(), l1.id).receiptEvidenceIds?.length === 1 && CC.cardMonths(store.getDb())[0].noReceipt === 1, `行に領収書を保存 (${r.err ?? r.msg})`);
  r = await act(office, () => A_CC.addCardReceipt(l1.id, form({}, [["file", "メモ.txt", Buffer.from("文字だけ")]])));
  ok(/写真/.test(r.err ?? ""), "写真・PDF でないファイルは断る");
  r = await act(office, () => A_CC.reopenCardLine(l3.id, form({})));
  ok(/理由/.test(r.err ?? ""), "戻すのは理由が必須");
  r = await act(office, () => A_CC.reopenCardLine(l3.id, form({ reason: "店舗の誤り" })));
  db = store.getDb();
  ok(!db.expenses.some((x) => x.vendor === "文具のみどり") && CC.findCardLine(db, l3.id).status === "open", "登録した経費を消して振り分け待ちに戻す");
  ok(db.auditLogs.some((a) => a.entity === "expense" && a.action === "delete" && a.changes?.[0]?.field === "deletedRecord"), "消した経費は変更履歴に残す");
  r = await act(office, () => A_CC.reopenCardLine(lines[1].id, form({ reason: "別の買い物" })));
  ok(db.expenses.some((x) => x.id === "e1") && CC.findCardLine(store.getDb(), lines[1].id).status === "open", "結んだ経費は消さずに結びだけ外す");
  r = await act(office, () => A_CC.linkCardLine(lines[1].id, form({ expenseId: "e1" })));
  ok(CC.findCardLine(store.getDb(), lines[1].id).status === "linked", "手で結び直す");
  r = await act(office, () => A_CC.linkCardLine(l3.id, form({ expenseId: "e1" })));
  ok(/ほかの行/.test(r.err ?? ""), "1 つの経費を 2 つの行に結ばない");
  r = await act(office, () => A_CC.saveCardSettings(form({ cards: "本部のカード, 1234-5678-9012-9876, 本部, 中央店\n店舗のカード,1111,,存在しない店" })));
  ok(/見つかりません/.test(r.err ?? ""), "知らない店舗は断る");
  r = await act(office, () => A_CC.saveCardSettings(form({ cards: "本部のカード, 1234-5678-9012-9876, 本部, 中央店" })));
  eq(CC.cardConfig(store.getDb()).cards, [{ label: "本部のカード", last4: "9876", holder: "本部", storeId: "chuo" }], "カードの設定 (番号は下 4 桁だけ)");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
