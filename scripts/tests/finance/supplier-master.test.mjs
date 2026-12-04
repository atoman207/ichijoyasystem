/**
 * 仕入先のマスター登録と材料移動の品目・単価 (お客様のご回答 2026-12-04) のテスト
 *   node scripts/tests/finance/supplier-master.test.mjs   (npm run test:finance)
 * 1. 計画: 別の名前 (支払予定表) → 同じ取引先・登録しない名前・計上の区分 (買掛金・未払金)・表にない支払先 (口座振替)
 * 2. 書き込み: 2 回目は何もしない・人が選んだ区分は変えない
 * 3. 開発担当用の手直し (/api/cron/data-fix?task=supplier-master・material-items)
 * データはこのファイルの中の架空の仕入先だけ
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-supmaster-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "supmaster-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-supmaster",
  CRON_SECRET: "test-cron-supmaster",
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

const SM = await imp("lib/payables/supplier-master.ts");
const line = (row, code, name, account, bill) => ({ row, code, name, storeRaw: "合志", account, months: { "2031-09": { bill, pay: 0, balance: bill } } });
const file = {
  kind: "ledger",
  ledgerSheet: "13.9",
  suppliers: [
    { code: "1", name: "架空商店", site: 1, feeBearer: "theirs", fee: 165, nonInvoice: false },
    { code: "2", name: "見本内装", site: 1, feeBearer: "ours", fee: 165, nonInvoice: false },
    { code: "3", name: "例示新聞", site: 2, feeBearer: "ours", fee: 495, nonInvoice: false },
    { code: "4", name: "インテリア サンプル", site: 1, feeBearer: "ours", fee: 165, nonInvoice: true },
  ],
  lines: [line(5, "1", "架空商店", "畳材料", 1000), line(6, "2", "見本内装", "リフォーム外注", 2000), line(7, "3", "例示新聞", "未払金", 3000), line(8, "4", "インテリア サンプル", "修繕費", 4000)],
  months: ["2031-09"],
  plan: [
    { name: "架空商店", group: "tatami", order: 1 },
    { name: "登録しない商店", group: "tatami", order: 2 },
    { name: "見本内装", group: "reform", order: 1 },
    { name: "例示新聞", group: "ad", order: 1 },
    { name: "インテリアSAMPLE", group: "other", order: 3 },
  ],
  planSheet: "2031.10",
  problems: [],
};
const spec = {
  file,
  aliases: { インテリアSAMPLE: "4" },
  exclude: ["登録しない商店"],
  book: { "1": "payable", "2": "payable", "4": "accrued" },
  extra: [{ name: "顧問の先生", category: "顧問料", payMethod: "debit", bookAs: "accrued", notes: "口座振替" }],
};
const TODAY = "2031-12-04";

/* ================================================================== */
section("1. 計画 (supplier-master.ts)");
{
  const db = { suppliers: [], purchases: [], stores: [{ id: "koshi", name: "合志店", shortName: "合志", kind: "store" }] };
  const p = SM.planSupplierMaster(db, spec, TODAY);
  eq(p.problems, [], "注意なし (登録しない名前・別の名前は表の仕入先に当たる)");
  eq(p.rows.map((r) => [r.code, r.action, r.bookAs, r.planGroup, r.planOrder]), [["1", "create", "payable", "tatami", 1], ["2", "create", "payable", "reform", 1], ["3", "create", "accrued", "ad", 1], ["4", "create", "accrued", "other", 3]], "計上の区分 (指定・科目が未払金だけの仕入先は未払金) と支払予定表の欄・並び (別の名前もその仕入先)");
  eq(p.rows.find((r) => r.code === "4").notes, "支払予定表では「インテリアSAMPLE」", "別の名前をメモに");
  eq([p.rows.find((r) => r.code === "4").nonInvoice, p.rows.find((r) => r.code === "3").paymentTerms], [true, "月末締め 翌々月末払い"], "非インボイス・支払条件は表のまま");
  eq(p.extra.map((x) => [x.name, x.action]), [["顧問の先生", "create"]], "表にない支払先");
  const bad = SM.planSupplierMaster(db, { ...spec, aliases: { 別名: "99" }, book: { "98": "payable", "1": "kaikake" } }, TODAY);
  eq([bad.problems.length, bad.problems.some((x) => x.includes("99")), bad.problems.some((x) => x.includes("98")), bad.problems.some((x) => x.includes("kaikake")), bad.problems.some((x) => x.includes("インテリアSAMPLE"))], [4, true, true, true, true], "表にないコード・分からない区分・当たらない支払予定表の名前を知らせる");
}

/* ================================================================== */
section("2. 書き込み");
{
  const db = { suppliers: [{ id: "sup_old", name: "見本内装", kind: "partner", category: "リフォーム外注", paymentTerms: "", closingDay: 31, payMethod: "bulk_transfer", payProfile: { bookAs: "expense" }, active: true, createdAt: "", updatedAt: "" }], purchases: [], stores: [] };
  let n = 0;
  const w = SM.applySupplierMaster(db, SM.planSupplierMaster(db, spec, TODAY), spec, () => `sup_${++n}`, "2031-12-04T00:00:00.000Z");
  eq([w.created.length, w.filled.length], [4, 1], "新しい仕入先 3 社 + 表にない支払先 1 件・登録済みの 1 社は空の項目だけ");
  const by = (code) => db.suppliers.find((s) => s.payProfile?.code === code);
  eq([by("1").payProfile.bookAs, by("3").payProfile.bookAs, by("4").payProfile.bookAs, by("4").notes], ["payable", "accrued", "accrued", "支払予定表では「インテリアSAMPLE」"], "区分とメモ");
  eq([db.suppliers.find((s) => s.id === "sup_old").payProfile.bookAs, db.suppliers.find((s) => s.id === "sup_old").payProfile.code], ["expense", "2"], "人が選んだ区分は変えない (取引先コードは入れる)");
  const extra = db.suppliers.find((s) => s.name === "顧問の先生");
  eq([extra.payMethod, extra.payProfile.bookAs, extra.category, extra.payProfile.code], ["debit", "accrued", "顧問料", undefined], "口座振替の支払先 (取引先コードなし)");
  ok(!db.suppliers.some((s) => s.name === "登録しない商店"), "登録しない名前は登録しない");
  const again = SM.planSupplierMaster(db, spec, TODAY);
  eq([again.rows.filter((r) => r.action !== "same").length, again.extra.filter((x) => x.action === "create").length], [0, 0], "2 回目は何もしない");
}

/* ================================================================== */
section("3. 開発担当用の手直し (/api/cron/data-fix)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = (task, qs, body) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=${task}${qs}`, { method: "POST", headers: { authorization: "Bearer test-cron-supmaster", "content-type": "application/json" }, body: JSON.stringify(body) }));
  const before = store.getDb().suppliers.length;
  let j = await (await call("supplier-master", "", spec)).json();
  eq([j.applied, j.create, j.extra.length, j.book], [false, 4, 1, { payable: 2, accrued: 2 }], "確認だけ");
  eq(store.getDb().suppliers.length, before, "確認では書き込まない");
  j = await (await call("supplier-master", "&apply=1", spec)).json();
  eq([j.applied, j.result.created], [true, 5], "書き込み");
  ok(store.getDb().auditLogs.filter((a) => a.entity === "supplier" && a.action === "create").length >= 5 && store.getDb().auditLogs.some((a) => a.entityId === "supplier-master"), "仕入先ごとの変更履歴とまとめ");
  j = await (await call("supplier-master", "&apply=1", spec)).json();
  eq(j.result.created + j.result.filled, 0, "2 回目は何もしない");
  eq((await call("supplier-master", "", { x: 1 })).status, 400, "読めない本文は断る");

  const text = "その他\t自社商品・ミニ畳（製造品）\t\t300\t\n襖材料\t見本の襖紙\t\t1088\t（架空）\nその他\t販促費・タオル\t\t183.2\t税別";
  j = await (await call("material-items", "", { text })).json();
  eq([j.applied, j.items.length, j.bad], [false, 3, []], "材料移動の品目: 確認だけ");
  j = await (await call("material-items", "&apply=1", { text })).json();
  ok(j.applied, "材料移動の品目: 書き込み");
  const M = await imp("lib/accountant/material-sheet.ts");
  eq(M.materialItems(store.getDb().settings).map((x) => [x.section, x.name, x.price]), [["その他", "自社商品・ミニ畳（製造品）", "300"], ["襖材料", "見本の襖紙", "1088"], ["その他", "販促費・タオル", "183.2"]], "品目と単価の一覧 (画面の「品目と単価の一覧」と同じ)");
  ok(store.getDb().auditLogs.some((a) => a.entityId === "material_sheet_items"), "変更履歴");
  j = await (await call("material-items", "&apply=1", { text })).json();
  eq([j.applied, j.same], [false, true], "同じ内容は書かない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
