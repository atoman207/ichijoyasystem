/**
 * 仕入先の連絡先 (FAX・電話・登録番号など) をお預かりした請求書から入れる (お客様のご依頼 2026-12-08) のテスト
 *   node scripts/tests/finance/supplier-contacts.test.mjs   (npm run test:finance)
 * 1. 登録番号の検査用数字
 * 2. FAX 番号の表示 (書かれた区切りのまま。4 桁の市外局番を 3 桁で区切らない)・発注書の送信先
 * 3. 計画: 空の項目だけ・違う値は知らせる・自社の番号・ほかの仕入先と同じ番号・携帯電話の FAX・見つからない仕入先
 * 4. 開発担当用の手直し (/api/cron/data-fix?task=supplier-contacts): 確認 → 書き込み → 2 回目は何もしない
 * 5. お客様のご確認のあと (2026-12-09): 確かめた値の置き換え (replace)・古いメモの行を外す (noteDrop)・新しい仕入先の登録 (create)
 * データはこのファイルの中の架空の仕入先・番号だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-supcontacts-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "supcontacts-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-supcontacts",
  CRON_SECRET: "test-cron-supcontacts",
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



const SC = await imp("lib/payables/supplier-contacts.ts");
const FN = await imp("lib/fax/numbers.ts");
const PO = await imp("lib/purchase-orders.ts");

/** 架空の登録番号を作る (12 桁から検査用数字を計算) */
const makeReg = (body12) => {
  const d = body12.split("").reverse().map(Number);
  const sum = d.reduce((a, x, i) => a + x * (i % 2 === 0 ? 1 : 2), 0);
  return `T${9 - (sum % 9)}${body12}`;
};

/* ================================================================== */
section("1. 登録番号の検査用数字");
{
  const r = makeReg("999900001234");
  ok(SC.registrationCheckOk(r), "計算どおりの番号は正しい");
  const wrong = `T${(Number(r[1]) % 9) + 1}${r.slice(2)}`;
  ok(!SC.registrationCheckOk(wrong), "検査用数字の違う番号は誤り");
  ok(!SC.registrationCheckOk("T123"), "桁の足りない番号は誤り");
}

/* ================================================================== */
section("2. FAX 番号の表示");
{
  eq(FN.fmtFax("0999-12-3456"), "0999-12-3456", "4 桁の市外局番は書かれた区切りのまま");
  eq(FN.fmtFax("(099)912-3456"), "099-912-3456", "括弧の市外局番はハイフンに");
  eq(FN.fmtFax("０９９９ー１２ー３４５６"), "0999-12-3456", "全角も");
  eq(FN.fmtFax("0999123456"), "099-912-3456", "数字だけの番号はこれまでの区切り方");
  eq(FN.fmtFax("099-912-345"), "099912345", "形の違う番号はそのまま (数字だけ)");
  const db = { suppliers: [{ id: "s1", name: "見本", fax: "0999-12-3456" }] };
  eq(PO.poFaxText(db, { supplierId: "s1" }), "0999-12-3456", "発注書の送信先は仕入先の番号の区切りのまま");
  eq(PO.poFaxText(db, { supplierId: "s1", faxTo: "0998-55-1111" }), "0998-55-1111", "発注書で指定した番号が先");
  eq(PO.poFaxTo(db, { supplierId: "s1" }), "0999123456", "送信に使う番号は数字だけ");
}

/* ================================================================== */
section("3. 計画");
const sup = (id, name, extra = {}) => ({ id, name, category: "未分類", kind: "supplier", active: true, paymentTerms: "", closingDay: 31, ...extra });
const REG_A = makeReg("999900001111");
const REG_B = makeReg("999900002222");
const baseDb = () => ({
  suppliers: [
    sup("a", "見本商店", { payProfile: { code: "901" } }),
    sup("b", "株式会社例示建材", { payProfile: { code: "902" }, phone: "0999-11-0000" }),
    sup("c", "例示内装", { payProfile: { code: "903" }, fax: "0999-22-0001", registrationNumber: REG_B }),
  ],
  stores: [{ id: "koshi", name: "見本店", phone: "0999-00-1111" }],
  settings: [],
  faxNumbers: [{ id: "n1", number: "0999330001", kind: "blocked", label: "広告" }],
});
{
  const db = baseDb();
  const p = SC.planSupplierContacts(db, {
    suppliers: [
      { supplier: "901", fax: "0999-12-3456", phone: "0999-12-3450", registrationNumber: REG_A, postalCode: "〒999-0001", address: "見本県見本市1-2-3", contactName: "見本 一郎", source: "見本の請求書", note: "FAX は本社" },
      { supplier: "例示建材", phone: "0999-11-9999", fax: "0999-44-0002", source: "見本の請求書" },
    ],
    ownNumbers: ["0999-00-2222"],
  });
  eq(p.problems, [], "問題なし");
  eq(p.rows[0].fills.map((f) => [f.field, f.value]), [["fax", "0999-12-3456"], ["phone", "0999-12-3450"], ["registrationNumber", REG_A], ["postalCode", "999-0001"], ["address", "見本県見本市1-2-3"], ["contactName", "見本 一郎"]], "空の項目を入れる (郵便番号は 123-4567)");
  eq(p.rows[0].noteAdd, "FAX は本社", "メモに足す文");
  eq(p.rows[1].supplierId, "b", "法人格を除いた名前で仕入先を探す");
  eq([p.rows[1].fills.map((f) => f.field), p.rows[1].differs.map((d) => [d.field, d.current, d.given])], [["fax"], [["phone", "0999-11-0000", "0999-11-9999"]]], "登録済みの電話は変えずに知らせる");
}
{
  const db = baseDb();
  const p = SC.planSupplierContacts(db, {
    suppliers: [
      { supplier: "901", fax: "0999-00-1111", source: "x" },
      { supplier: "902", fax: "0999-00-2222", source: "x" },
      { supplier: "903", fax: "0999-22-0001", registrationNumber: REG_B, source: "x" },
    ],
    ownNumbers: ["0999-00-2222"],
  });
  ok(p.problems.some((x) => /見本商店: FAX 0999-00-1111 は一畳屋の番号/.test(x)), "店舗の電話番号は断る");
  ok(p.problems.some((x) => /例示建材: FAX 0999-00-2222 は一畳屋の番号/.test(x)), "本文の自社の番号も断る");
  eq([p.rows[2].same, p.rows[2].fills], [["fax", "registrationNumber"], []], "同じ値は何もしない");
}
{
  const db = baseDb();
  const wrongReg = `T${(Number(REG_A[1]) % 9) + 1}${REG_A.slice(2)}`;
  const p = SC.planSupplierContacts(db, {
    suppliers: [
      { supplier: "901", fax: "0999-22-0001", registrationNumber: REG_B, source: "x" },
      { supplier: "902", fax: "090-1234-5678", registrationNumber: wrongReg, source: "x" },
      { supplier: "見つからない商店", fax: "0999-55-0003", source: "x" },
      { supplier: "903", fax: "0999-33-0001", source: "" },
    ],
  });
  ok(p.problems.some((x) => /FAX 0999-22-0001 は「例示内装」に登録/.test(x)), "ほかの仕入先と同じ FAX は断る");
  ok(p.problems.some((x) => /登録番号 .* は「例示内装」に登録/.test(x)), "ほかの仕入先と同じ登録番号は断る");
  ok(p.problems.some((x) => /携帯電話/.test(x)), "携帯電話の番号は FAX にしない");
  ok(p.problems.some((x) => /検査用数字が合いません/.test(x)), "検査用数字の合わない登録番号は断る");
  ok(p.problems.some((x) => /「見つからない商店」が見つかりません/.test(x)), "見つからない仕入先");
  ok(p.problems.some((x) => /不要な番号|広告/.test(x)), "不要な番号の台帳にある FAX は断る");
  ok(p.problems.some((x) => /source/.test(x)), "読み取った資料が空なら断る");
}

/* ================================================================== */
section("4. 開発担当用の手直し (/api/cron/data-fix?task=supplier-contacts)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = (qs, body) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=supplier-contacts${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-supcontacts", "content-type": "application/json" }, body: JSON.stringify(body) }));
  await store.mutate((db) => {
    db.suppliers.push(sup("t1", "見本商店ABC", { payProfile: { code: "9901" } }), sup("t2", "例示建材XYZ", { payProfile: { code: "9902" }, phone: "0999-11-0000" }));
  });
  const spec = { suppliers: [{ supplier: "9901", fax: "0999-12-3456", registrationNumber: REG_A, source: "見本の請求書" }, { supplier: "9902", phone: "0999-11-9999", fax: "0999-44-0002", source: "見本の請求書" }] };
  let j = await (await call("", spec)).json();
  eq([j.applied, j.problems, j.fill, j.fields, j.differs.length], [false, [], 2, 3, 1], "確認だけ (2 社・3 項目・違う電話 1 件)");
  ok(!store.getDb().suppliers.find((s) => s.id === "t1").fax, "確認では書き込まない");
  j = await (await call("&apply=1", spec)).json();
  const t1 = store.getDb().suppliers.find((s) => s.id === "t1");
  const t2 = store.getDb().suppliers.find((s) => s.id === "t2");
  eq([j.applied, j.result.filled, t1.fax, t1.registrationNumber, t2.fax, t2.phone], [true, 2, "0999-12-3456", REG_A, "0999-44-0002", "0999-11-0000"], "書き込み (登録済みの電話は変えない)");
  const audit = store.getDb().auditLogs.find((a) => a.entity === "supplier" && a.entityId === "t1");
  ok(audit && /お預かりした資料から連絡先を登録/.test(audit.summary) && audit.changes?.some((c) => c.field === "fax" && c.after === "0999-12-3456"), "変更履歴 (変更前・変更後)");
  j = await (await call("&apply=1", spec)).json();
  eq([j.applied, j.result.filled], [true, 0], "2 回目は何もしない");
  j = await (await call("&apply=1", { suppliers: [{ supplier: "9902", fax: "0999-12-3456", source: "x" }] })).json();
  eq([j.applied, j.problems.length > 0], [false, true], "問題があれば書き込まない");
  j = await (await call("", {})).json();
  ok(j.error, "本文がなければ断る");
  const create = { suppliers: [], create: [{ name: "見本ルーフ", category: "リフォーム外注", kind: "partner", payMethod: "bulk_transfer", fax: "0999-88-0001", source: "見本の請求書" }] };
  j = await (await call("", create)).json();
  eq([j.applied, j.created], [false, [{ name: "見本ルーフ", action: "create" }]], "新しい仕入先の確認");
  j = await (await call("&apply=1", create)).json();
  const made = store.getDb().suppliers.find((s) => s.name === "見本ルーフ");
  ok(j.applied && j.result.created === 1 && made?.fax === "0999-88-0001" && store.getDb().auditLogs.some((a) => a.action === "create" && a.entityId === made.id), "新しい仕入先を登録 (変更履歴)");
  j = await (await call("&apply=1", create)).json();
  eq([j.result.created, store.getDb().suppliers.filter((s) => s.name === "見本ルーフ").length], [0, 1], "2 回目は作らない");
}

/* ================================================================== */
section("5. 置き換え・メモの行を外す・新しい仕入先 (2026-12-09)");
{
  const db = baseDb();
  db.suppliers[2].notes = "登録番号は手書きで未登録\n請求書の担当者: 見本様";
  const REG_C = makeReg("999900003333");
  const BANK = { bankCode: "0999", bankName: "ﾐﾎﾝ", branchCode: "123", branchName: "ﾎﾝﾃﾝ", type: "1", number: "0123456", holder: "ﾐﾎﾝﾃﾞﾝｷ" };
  const spec = {
    suppliers: [
      { supplier: "903", fax: "0999-66-0009", replace: ["fax"], source: "お客様のご確認", noteDrop: ["手書きで未登録"], note: "発注書に先方の担当者名は印字しない" },
      { supplier: "902", phone: "0999-11-9999", source: "x" },
    ],
    create: [
      { name: "見本電機", kana: "みほんでんき", kind: "partner", category: "修繕費", payMethod: "bulk_transfer", feeBearer: "ours", fee: 165, registrationNumber: REG_C, fax: "0999-77-0001", phone: "0999-77-0000", bank: BANK, source: "見本の請求書" },
      { name: "株式会社見本商店", category: "修繕費", payMethod: "transfer", source: "x" },
    ],
  };
  const p = SC.planSupplierContacts(db, spec);
  eq(p.problems, [], "問題なし");
  eq(p.rows[0].replaces.map((r) => [r.field, r.current, r.value]), [["fax", "0999-22-0001", "0999-66-0009"]], "確かめた FAX は置き換える");
  eq(p.rows[1].replaces.length + p.rows[1].differs.length, 1, "replace のない項目は今までどおり知らせるだけ");
  eq(p.rows[0].noteDrops, ["登録番号は手書きで未登録"], "古いメモの行");
  eq([p.created[0].action, p.created[0].values.kana, p.created[0].values.payProfile.fee, p.created[0].values.closingDay, p.created[0].values.payMonthOffset], ["create", "ミホンデンキ", 165, 31, 1], "新しい仕入先 (フリガナはカタカナ・月末締め翌月末払い)");
  eq([p.created[1].action, p.created[1].supplierId], ["exists", "a"], "同じ名前の仕入先があれば作らない");
  const w = SC.applySupplierContacts(db, p, "2026-12-09T00:00:00Z");
  eq([db.suppliers[2].fax, db.suppliers[2].notes], ["0999-66-0009", "請求書の担当者: 見本様\n発注書に先方の担当者名は印字しない"], "書き込み (置き換え・メモ)");
  ok(w[0].changes.some((c) => c.field === "fax" && c.before === "0999-22-0001"), "変更前の値を残す");
  let n = 0;
  const made = SC.applyNewSuppliers(db, p, () => `new${++n}`, "2026-12-09T00:00:00Z");
  eq([made.length, made[0].id, made[0].registrationNumber, made[0].payProfile.bank.number], [1, "new1", REG_C, "0123456"], "新しい仕入先を登録");
  const again = SC.planSupplierContacts(db, spec);
  eq([again.created[0].action, again.rows[0].replaces.length, again.rows[0].noteDrops.length, again.rows[0].noteAdd], ["exists", 0, 0, undefined], "2 回目は何もしない");
  const bad = SC.planSupplierContacts(baseDb(), {
    suppliers: [],
    create: [
      { name: "例示A", category: "存在しない科目", payMethod: "bulk_transfer", fax: "0999-22-0001", source: "x" },
      { name: "例示B", category: "修繕費", payMethod: "bulk_transfer", nonInvoice: true, registrationNumber: REG_C, bank: { ...BANK, branchCode: "12" }, source: "x" },
    ],
  });
  ok(bad.problems.some((x) => /科目/.test(x)), "仕入の科目にない科目は断る");
  ok(bad.problems.some((x) => /例示A: FAX 0999-22-0001 は「例示内装」/.test(x)), "新しい仕入先もほかの仕入先と同じ FAX は断る");
  ok(bad.problems.some((x) => /非インボイスなのに登録番号/.test(x)), "非インボイスと登録番号の食い違い");
  ok(bad.problems.some((x) => /支店コード/.test(x)), "口座の形を確かめる");
  const db2 = baseDb();
  const pc = SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", category: "リフォーム外注", source: "お客様のご確認" }, { supplier: "902", category: "ない科目", source: "x" }] });
  ok(pc.problems.some((x) => /ない科目/.test(x)), "仕入の科目にない科目は断る");
  const pc2 = SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", category: "リフォーム外注", source: "お客様のご確認" }] });
  eq(pc2.rows[0].category, { current: "未分類", value: "リフォーム外注" }, "いつもの科目を変える");
  const wc = SC.applySupplierContacts(db2, pc2, "2026-12-09T00:00:00Z");
  eq([db2.suppliers[0].category, wc[0].changes[0]], ["リフォーム外注", { field: "category", before: "未分類", after: "リフォーム外注" }], "科目の変更 (変更前・変更後)");
  eq(SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", category: "リフォーム外注", source: "x" }] }).rows[0].category, undefined, "2 回目は何もしない");
  // 銀行の受取人マスタの手数料区分の写し (お客様が銀行で当方負担に変えた。2026-12-09)
  db2.suppliers[0].payProfile = { ...db2.suppliers[0].payProfile, feeBearer: "ours", bankFeeBearer: "theirs" };
  ok(SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", bankFeeBearer: "both", source: "x" }] }).problems.some((x) => /手数料区分/.test(x)), "手数料区分は ours か theirs");
  const pb = SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", bankFeeBearer: "ours", source: "お客様のご連絡 (銀行の受取人マスタを変更)" }] });
  eq(pb.rows[0].bankFeeBearer, { current: "theirs", value: "ours" }, "銀行の手数料区分の写しを変える");
  const wb = SC.applySupplierContacts(db2, pb, "2026-12-09T00:00:00Z");
  eq([db2.suppliers[0].payProfile.bankFeeBearer, db2.suppliers[0].payProfile.code, wb[0].changes[0]], ["ours", "901", { field: "payProfile.bankFeeBearer", before: "先方負担", after: "当方負担" }], "写しだけを変える (ほかの項目は残す)");
  eq(SC.planSupplierContacts(db2, { suppliers: [{ supplier: "901", bankFeeBearer: "ours", source: "x" }] }).rows[0].bankFeeBearer, undefined, "2 回目は何もしない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
