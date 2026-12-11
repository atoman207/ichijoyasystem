/**
 * 共有の表の取込 (開発担当の手直し task = shared-table-import) のテスト:
 * 確認だけ → 取込 → もう一度送っても同じ・同じ名前の別の表があれば止める・担当者の確かめ・最後の行 (lastRow)・2 つ目のシートは同じ表に足す
 *   node scripts/tests/shared-tables/data-fix.test.mjs   (npm run test:shared-tables)
 * データはすべて架空 (その場で作った CSV)
 */
import { eq, finish, imp, ok, section } from "./harness.mjs";

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const FIX = await imp("lib/data-fix/shared-tables-1211.ts");

const admin = db().users.find((u) => u.role === "admin" && u.active);
const staff = db().users.find((u) => u.role === "store_staff" && u.active);
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

const equipCsv = ["業者,内容,請求金額,請求日", "架空設備,照明の交換,50000,2026/4/1", ",運賃,3000,", "架空工業,看板,120000,2026/5/10", ",合計,173000,", "", "※ 下は別の控え", "架空商会,メモ,1,"].join("\n");
const moreCsv = ["業者,内容,請求金額,請求日", "架空電機,エアコン,80000,2026/6/1"].join("\n");

const body = (extra = {}) => ({
  owner: admin.id,
  files: [
    { name: "設備.csv", base64: b64(equipCsv) },
    { name: "追加.csv", base64: b64(moreCsv) },
  ],
  tables: [
    { name: "設備の購入 (テスト)", description: "設備の記録", file: "設備.csv", sheets: [{ sheet: "設備", settings: { headerRow: 1, lastRow: 5, columns: { c0: { fillDown: true } } } }] },
    { name: "設備の購入 2 (テスト)", file: "追加.csv", sheets: [{ sheet: "追加" }] },
  ],
  ...extra,
});
const call = async (b, apply = false) => {
  const res = await FIX.sharedTableImportFix(new URL(`http://test.local/api/cron/data-fix?task=shared-table-import${apply ? "&apply=1" : ""}`), new Request("http://test.local/", { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } }));
  return { status: res.status, json: await res.json() };
};
const tablesNamed = (name) => (db().sharedTables ?? []).filter((t) => t.name === name && !t.deletedAt);

section("1. 確認だけ (書かない)");
{
  const before = (db().sharedTables ?? []).length;
  const r = await call(body());
  ok(r.json.ok && r.json.applied === false, "確認だけ (apply なし) は書かない");
  eq((db().sharedTables ?? []).length, before, "表は増えない");
  const t = r.json.tables.find((x) => x.name === "設備の購入 (テスト)");
  eq([t.status, t.sheets[0].rows, t.sheets[0].stoppedAt?.row], ["新しく取り込む", 3, 6], "最後の行 (5 行目) までの 3 行 (合計の行は除く)・6 行目から先は取り込まない");
  ok(t.sheets[0].columns.some((c) => c.name === "請求金額" && c.type === "money"), "列の種類の推定 (金額)");
}

section("2. 断る場合 (何も書かない)");
{
  let r = await call(body({ owner: staff.id }), true);
  ok(!r.json.ok && r.json.applied === false && r.json.problems.some((p) => /表を作れません/.test(p)), "表を作れない社員は担当者にできない");
  r = await call(body({ owner: "u_nobody" }), true);
  ok(!r.json.ok && r.json.problems.some((p) => /owner/.test(p)), "見つからない担当者");
  r = await call({ ...body(), tables: [{ name: "x", file: "設備.csv", sheets: [{ sheet: "ない" }] }] }, true);
  ok(!r.json.ok && r.json.problems.some((p) => /シート「ない」/.test(p)), "ないシートは知らせる");
  r = await call({ ...body(), tables: [{ name: "x", file: "ない.csv", sheets: [{ sheet: "ない" }] }] }, true);
  ok(!r.json.ok && r.json.problems.some((p) => /files にありません/.test(p)), "ないファイルは知らせる");
  eq(tablesNamed("設備の購入 (テスト)").length, 0, "断ったときは表を作らない");
}

section("3. 取込");
{
  const r = await call(body(), true);
  ok(r.json.ok && r.json.applied === true && r.json.created.length === 2, "2 つの表を取り込む");
  const [t] = tablesNamed("設備の購入 (テスト)");
  ok(t && t.ownerId === admin.id && t.description === "設備の記録", "担当者・説明");
  const rows = db().sharedRows.filter((x) => x.tableId === t.id);
  eq(rows.length, 3, "行は 3 行");
  const gyosha = t.columns.find((c) => c.name === "業者").id;
  eq(rows.map((x) => x.cells[gyosha]), ["架空設備", "架空設備", "架空工業"], "空欄は上の行と同じ (列の指定)");
  ok(t.imports.length === 1 && t.imports[0].fileName === "設備.csv" && t.imports[0].fileKey, "取込の記録と元のファイルの控え");
  ok(db().auditLogs.some((a) => a.entity === "shared_table" && /スプレッドシートの表を共有の表に取込/.test(a.summary ?? "")), "変更履歴 (まとめ)");
}

section("4. もう一度送っても同じ");
{
  const n = db().sharedRows.length;
  const r = await call(body(), true);
  ok(r.json.ok && r.json.applied === false && r.json.tables.every((x) => x.status === "取込済み (取り込まない)"), "取込済みの表は取り込まない");
  eq(db().sharedRows.length, n, "行は増えない");
}

section("5. 同じ名前の別の表があれば止める");
{
  const r = await call({ ...body(), tables: [{ name: "設備の購入 (テスト)", file: "追加.csv", sheets: [{ sheet: "追加" }] }] }, true);
  ok(!r.json.ok && r.json.problems.some((p) => /同じ名前の表がすでにあります/.test(p)), "同じ名前で取込の記録が違う表は止める");
  eq(tablesNamed("設備の購入 (テスト)").length, 1, "表は増えない");
}

section("6. 2 つ目のシートは同じ表に足す");
{
  const r = await call({ ...body(), tables: [{ name: "設備のまとめ (テスト)", file: "設備.csv", sheets: [{ sheet: "設備", settings: { headerRow: 1, lastRow: 5 } }] }, { name: "x", file: "追加.csv", sheets: [] }] });
  ok(!r.json.ok && r.json.problems.some((p) => /取り込むシート/.test(p)), "シートのない表は知らせる");
  const files = [{ name: "設備.csv", base64: b64(equipCsv) }, { name: "追加.csv", base64: b64(moreCsv) }];
  // 1 つのファイルのシートを 2 回 (同じ列) 足す
  const r2 = await call({ owner: admin.id, files, tables: [{ name: "設備のまとめ (テスト)", file: "設備.csv", sheets: [{ sheet: "設備", settings: { headerRow: 1, lastRow: 2 } }, { sheet: "設備", settings: { headerRow: 1, lastRow: 4 } }] }] }, true);
  ok(r2.json.ok && r2.json.applied, "取り込む");
  const [t] = tablesNamed("設備のまとめ (テスト)");
  eq([db().sharedRows.filter((x) => x.tableId === t.id).length, t.columns.length, t.imports.length], [1 + 3, 4, 2], "2 つ目のシートの行は同じ列に足す (列は増えない)");
}

finish();
