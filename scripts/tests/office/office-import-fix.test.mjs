// 実行: npm run test:office (または node scripts/tests/office/office-import-fix.test.mjs)
// 開発担当の手直し task = office-import (事務改善シート・慶弔リストを事務の画面と同じ取込で登録): 確認だけ → 取込 → もう一度送っても同じ、
// 担当者の確かめ・kind の確かめ。データはすべて架空 (その場で作った .xlsx)
import path from "node:path";
import { createRequire } from "node:module";
import { imp, ok, eq, section, summary, root } from "./harness.mjs";

const XLSX = createRequire(import.meta.url)(path.join(root, "node_modules/xlsx"));
const store = await imp("lib/db/store.ts");
const FIX = await imp("lib/data-fix/office-1212.ts");

const db = () => store.getDb();
const admin = db().users.find((u) => u.active && u.role === "admin");
const staff = db().users.find((u) => u.active && u.role === "store_staff");

const xlsxB64 = (aoa, name) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }).toString("base64");
};
const kaizen = xlsxB64(
  [
    ["事務改善シート"],
    ["年", "月日", "担当", "項目", "内容", "⇒", "原因", "具体的改善策"],
    [2025, "1/15", "架空", "伝票の確認", "原価の入力漏れ", "", "照らし合わせ不足", "毎朝確かめる"],
    ["", "2/3", "架空", "請求書", "宛名の誤り", "", "確認不足", "二人で確かめる"],
    ["", "", "", "", "", "", "", ""],
  ],
  "事務改善シート",
);
const keicho = xlsxB64(
  [
    ["慶弔リスト"],
    ["年月日", "内容", "名前", "関係", "金額", "担当（参列者）", "備考"],
    ["2024.1.15", "通夜・葬儀", "架空 太郎（喪主）", "取引先のご祖父様", "5,000円", "架空", ""],
    ["2024.3.2", "結婚祝い", "架空 花子", "社員", "10,000円", "架空", ""],
  ],
  "シート1",
);
const body = (extra = {}) => ({
  owner: admin.id,
  files: [
    { kind: "kaizen", name: "事務改善シート.xlsx", base64: kaizen },
    { kind: "keicho", name: "慶弔リスト.xlsx", base64: keicho },
  ],
  ...extra,
});
const call = async (b, apply = false) => {
  const res = await FIX.officeImportFix(new URL(`http://test.local/api/cron/data-fix?task=office-import${apply ? "&apply=1" : ""}`), new Request("http://test.local/", { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } }));
  return { status: res.status, json: await res.json() };
};
const counts = () => [db().officeImprovements.length, db().condolences.length];

section("1. 確認だけ (書かない)");
{
  const before = counts();
  const r = await call(body());
  ok(r.json.ok && !r.json.applied, "確認は ok・書かない");
  eq(r.json.files.map((f) => f.counts.create), [2, 2], "新規の件数 (事務改善 2・慶弔 2)");
  eq(counts(), before, "件数は変わらない");
}

section("2. 取込 → もう一度送っても同じ");
{
  const before = counts();
  const r = await call(body(), true);
  ok(r.json.ok && r.json.applied, "取り込んだ");
  eq(counts(), [before[0] + 2, before[1] + 2], "事務改善 2 件・慶弔 2 件が増えた");
  const row = db().officeImprovements.find((x) => x.content === "宛名の誤り");
  ok(row && row.year === 2025 && row.source === "import" && row.createdBy === admin.id, "年は上の行から・取込の印・取り込んだ人");
  const c = db().condolences.find((x) => x.kind === "結婚祝い");
  ok(c && c.amount === 10000 && c.date === "2024-03-02", "金額と年月日を読んだ");
  const again = await call(body(), true);
  ok(again.json.ok && !again.json.applied, "2 回目は書かない");
  eq(again.json.files.map((f) => f.counts.duplicate), [2, 2], "すべて登録済み");
  eq(counts(), [before[0] + 2, before[1] + 2], "件数は変わらない");
}

section("3. 断るとき");
{
  const r1 = await call(body({ owner: "nobody@example.test" }), true);
  ok(!r1.json.ok && !r1.json.applied && r1.json.problems.some((p) => p.includes("owner")), "担当者が見つからなければ書かない");
  const r2 = await call(body({ owner: staff.id }), true);
  ok(!r2.json.ok && r2.json.problems.some((p) => p.includes("登録できません")), "事務担当でない店舗スタッフは取り込めない");
  const r3 = await call({ owner: admin.id, files: [{ kind: "other", name: "x.xlsx", base64: kaizen }] });
  ok(!r3.json.ok && r3.json.problems.some((p) => p.includes("kind")), "kind の誤り");
}

summary();
