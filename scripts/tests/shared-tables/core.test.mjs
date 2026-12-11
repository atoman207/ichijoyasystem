/**
 * 共有の表 (/tables) のテスト: 列と入力のきまり・同時の編集・変更の記録と元に戻す・権限 (自店舗の行だけ)・期限のお知らせ・書き出し・貼り付け・AI の範囲
 *   node scripts/tests/shared-tables/core.test.mjs   (npm run test:shared-tables)
 * データはすべて架空 (メモリの上の表)
 */
import { emptyDb, eq, finish, imp, ok, section, throwsLike, userOf } from "./harness.mjs";

const C = await imp("lib/shared-tables/columns.ts");
const OPS = await imp("lib/shared-tables/ops.ts");
const Q = await imp("lib/shared-tables/query.ts");
const V = await imp("lib/shared-tables/view.ts");
const R = await imp("lib/shared-tables/reminders.ts");
const EX = await imp("lib/shared-tables/export.ts");
const PA = await imp("lib/shared-tables/paste.ts");
const P = await imp("lib/auth/permissions.ts");
const X = await imp("lib/xlsx.ts");
const MODEL = await imp("lib/datastore/model.ts");
const TOOL = await imp("lib/assistant/shared-table-tool.ts");

const admin = userOf("u_admin");
const hq = userOf("u_hq");
const mgrK = userOf("u_mgr_k");
const staffK = userOf("u_staff_k");
const staffC = userOf("u_staff_c");
const ctx = { users: emptyDb().users, stores: emptyDb().stores, baseYear: 2026 };

/* ================================================================== */
section("1. 値の読み取り (全角・和暦・年のない日付・Excel の日付・選択肢の書き方の違い)");
{
  const num = { id: "n", name: "数", type: "number" };
  eq(C.parseInput(num, "１，２３４", ctx), { ok: true, value: 1234 }, "全角の数字とカンマ");
  ok(C.parseInput(num, "△500", ctx).ok && C.parseInput(num, "△500", ctx).value === -500, "△ はマイナス");
  const money = { id: "m", name: "金額", type: "money" };
  ok(C.parseInput(money, "¥12,800", ctx).value === 12800, "円の記号つきの金額");
  const date = { id: "d", name: "日付", type: "date" };
  eq(C.parseInput(date, "R8.12.10", ctx).value, "2026-12-10", "和暦 (R8.12.10)");
  eq(C.parseInput(date, "令和8年3月1日", ctx).value, "2026-03-01", "和暦 (令和8年3月1日)");
  eq(C.parseInput(date, "12/10", ctx).value, "2026-12-10", "年のない日付は基準の年");
  eq(C.parseInput(date, "2026/5/25", ctx).value, "2026-05-25", "年月日");
  eq(C.parseDateText("46000", { baseYear: 2026, serial: true }).value, "2025-12-09", "Excel の日付 (1900 年からの日数)");
  ok(!C.parseInput(date, "そのうち", ctx).ok, "日付でない文字は断る");
  const ch = { id: "c", name: "区分", type: "choice", choices: ["済", "未"], aliases: { "済み": "済" } };
  eq(C.parseInput(ch, "済み", ctx).value, "済", "選択肢の書き方の違い (読み替え)");
  ok(!C.parseInput(ch, "保留", ctx).ok, "選択肢にない値は断る");
  const chk = { id: "k", name: "済", type: "check" };
  eq([C.parseInput(chk, "〇", ctx).value, C.parseInput(chk, "", ctx).value], [true, false], "チェック (〇 = 入り)");
  const st = { id: "s", name: "店舗", type: "store" };
  eq(C.parseInput(st, "合志", ctx).value, "koshi", "店舗の名前 → 店舗");
  const us = { id: "u", name: "担当", type: "user" };
  eq(C.parseInput(us, "本部 花子", ctx).value, "u_hq", "社員の名前 → 社員");
  ok(!C.parseInput(us, "知らない人", ctx).ok, "社員にいない名前は断る");
  const url = { id: "w", name: "URL", type: "url" };
  ok(!C.parseInput(url, "javascript:alert(1)", ctx).ok, "http(s) でない URL は断る");
  ok(C.isDitto("〃") && C.isDitto("同上") && !C.isDitto("同じ日"), "「〃」「同上」");
}

/* ================================================================== */
section("2. 列と入力のきまり (サーバーで確かめる)");
{
  const db = emptyDb();
  throwsLike(() => OPS.createTable(db, staffK, { name: "表" }), /店長・本部・管理者/, "店舗スタッフは表を作れない");
  const t = OPS.createTable(db, mgrK, {
    name: "車両のオイル交換",
    columns: [
      { name: "車番", type: "text", required: true },
      { name: "走行距離", type: "number", min: 0, max: 999999 },
      { name: "交換予定日", type: "date" },
      { name: "区分", type: "choice", choices: "軽\n普通" },
    ],
  });
  ok(t.ownerId === mgrK.id && t.columns.length === 4, "表を作る (担当者 = 作った人)");
  ok(db.auditLogs.some((l) => l.entity === "shared_table" && l.action === "create" && l.changes?.length), "変更履歴 (changes つき)");
  throwsLike(() => OPS.cleanColumns([{ name: "A", type: "text" }, { name: "a", type: "text" }], []), /重なって/, "同じ名前の列は断る");
  throwsLike(() => OPS.cleanColumns([{ name: "区分", type: "choice", choices: "" }], []), /選択肢/, "選択肢のない選択肢の列は断る");
  throwsLike(() => OPS.cleanColumns([{ name: "数", type: "number", min: 10, max: 1 }], []), /下限が上限より大きく/, "下限 > 上限は断る");
  throwsLike(() => OPS.addRows(db, mgrK, t.id, [{ [t.columns[1].id]: "10" }]), /車番.*必ず/, "必ず入れる列が空なら断る");
  throwsLike(() => OPS.addRows(db, mgrK, t.id, [{ [t.columns[0].id]: "熊本 500", [t.columns[1].id]: "-5" }]), /0 以上/, "範囲の外の数は断る");
  throwsLike(() => OPS.addRows(db, mgrK, t.id, [{ [t.columns[0].id]: "熊本 500", [t.columns[3].id]: "大型" }]), /選択肢/, "選択肢にない値は断る");
  const [row] = OPS.addRows(db, staffK, t.id, [{ [t.columns[0].id]: "熊本 500", [t.columns[1].id]: "１２，０００", [t.columns[2].id]: "R8.12.10", [t.columns[3].id]: "軽" }]);
  eq([row.cells[t.columns[1].id], row.cells[t.columns[2].id], row.version, row.seq], [12000, "2026-12-10", 1, 1], "行を足す (全角の数・和暦をそろえて保存)");
  // 種類を変えると今の値を読み直す。読めない値があれば断る
  const cols = t.columns.map((c) => ({ ...c }));
  cols[0] = { ...cols[0], type: "number" };
  throwsLike(() => OPS.saveColumns(db, mgrK, t.id, cols), /読めません/, "今の値が読めない種類への変更は断る");
  throwsLike(() => OPS.saveColumns(db, staffK, t.id, t.columns), /担当者と管理者/, "列を変えられるのは表の担当者と管理者");
  // 列の削除と元に戻す (値は残る)
  OPS.saveColumns(db, mgrK, t.id, t.columns.filter((c) => c.name !== "区分"));
  ok(t.columns.length === 3 && t.removedColumns.length === 1 && row.cells[t.removedColumns[0].id] === "軽", "列を削除しても値は行に残る");
  OPS.restoreColumn(db, mgrK, t.id, t.removedColumns[0].id);
  ok(t.columns.some((c) => c.name === "区分") && !t.removedColumns.length, "削除した列を元に戻す");
}

/* ================================================================== */
section("3. 同時の編集 (版が違えば断る)");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "設備", columns: [{ name: "設備名", type: "text" }, { name: "台数", type: "number" }] });
  const [row] = OPS.addRows(db, admin, t.id, [{ [t.columns[0].id]: "掃除機", [t.columns[1].id]: "2" }]);
  const v = row.version;
  OPS.saveCells(db, mgrK, t.id, [{ rowId: row.id, version: v, cells: { [t.columns[1].id]: "3" } }]);
  ok(row.version === v + 1 && row.cells[t.columns[1].id] === 3, "保存すると版が 1 つ上がる");
  let conflict;
  try {
    OPS.saveCells(db, staffK, t.id, [{ rowId: row.id, version: v, cells: { [t.columns[1].id]: "5" } }]);
  } catch (e) {
    conflict = e;
  }
  ok(conflict instanceof OPS.SharedConflictError && conflict.rowId === row.id, "古い版での保存は断る (SharedConflictError)");
  ok(/1 行目は 合志 店長 さんが .* に先に変更しました/.test(conflict?.message ?? ""), "誰がいつ先に変えたかを知らせる");
  ok(row.cells[t.columns[1].id] === 3, "先の人の値は上書きされない");
}

/* ================================================================== */
section("4. 変更の記録・削除と元に戻す");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "SNS のネタ", columns: [{ name: "ネタ", type: "text" }, { name: "投稿日", type: "date" }] });
  const [row] = OPS.addRows(db, admin, t.id, [{ [t.columns[0].id]: "施工前後" }]);
  OPS.saveCells(db, staffK, t.id, [{ rowId: row.id, version: row.version, cells: { [t.columns[0].id]: "施工前後の写真", [t.columns[1].id]: "2026/12/20" } }]);
  const h = row.history.filter((x) => x.action === "update");
  eq(h.map((x) => [x.colName, x.before, x.after, x.by]), [["ネタ", "施工前後", "施工前後の写真", staffK.id], ["投稿日", null, "2026-12-20", staffK.id]], "セルごとの変更の記録 (変更前・変更後・誰)");
  const log = db.auditLogs.find((l) => l.entity === "shared_row" && l.action === "update");
  ok(log && log.changes.some((c) => c.field === "投稿日" && c.after === "2026/12/20"), "変更履歴 (changes つき)");
  OPS.deleteRows(db, staffK, t.id, [row.id]);
  ok(!OPS.liveRowsOf(db, t.id).length && row.deletedAt, "削除 (記録は残る)");
  OPS.restoreRows(db, mgrK, t.id, [row.id]);
  ok(OPS.liveRowsOf(db, t.id).length === 1 && !row.deletedAt && row.history.some((x) => x.action === "restore"), "削除した行を元に戻す");
  // 管理者のみの表は変更履歴の値を伏せる
  const secret = OPS.createTable(db, admin, { name: "管理者の表", columns: [{ name: "メモ", type: "text" }], viewLevel: "admin", editLevel: "admin" });
  OPS.addRows(db, admin, secret.id, [{ [secret.columns[0].id]: "秘密の値" }]);
  ok(!JSON.stringify(db.auditLogs).includes("秘密の値"), "管理者のみの表は変更履歴に値を残さない");
  // 表の削除と元に戻す
  OPS.deleteTable(db, admin, t.id);
  ok(!V.visibleTables(db, hq).some((x) => x.id === t.id) && V.visibleTables(db, admin, { deleted: true }).some((x) => x.id === t.id), "削除した表は一覧から消え、管理者は削除した表を見られる");
  throwsLike(() => OPS.restoreTable(db, hq, t.id), /管理者/, "表を元に戻せるのは管理者");
  OPS.restoreTable(db, admin, t.id);
  ok(!t.deletedAt, "表を元に戻す");
}

/* ================================================================== */
section("5. 権限 (見られる人・編集できる人・自店舗の行だけ)");
{
  const db = emptyDb();
  const t = OPS.createTable(db, hq, { name: "店舗の設備", columns: [{ name: "店舗", type: "store" }, { name: "設備名", type: "text" }] });
  OPS.savePermissions(db, hq, t.id, { viewLevel: "all", editLevel: "all", ownStoreRows: "1", storeCol: t.columns[0].id });
  const [rk, rc] = OPS.addRows(db, hq, t.id, [
    { [t.columns[0].id]: "合志", [t.columns[1].id]: "作業台" },
    { [t.columns[0].id]: "中央", [t.columns[1].id]: "裁断機" },
  ]);
  eq([rk.storeId, rc.storeId], ["koshi", "chuo"], "行の店舗 = 店舗の列");
  ok(P.canEditSharedRow(staffK, t, rk) && !P.canEditSharedRow(staffK, t, rc), "店舗スタッフは自店舗の行だけ編集できる");
  ok(P.canEditSharedRow(hq, t, rc) && P.canEditSharedRow(admin, t, rc), "本部・管理者は全部の行");
  throwsLike(() => OPS.saveCells(db, staffK, t.id, [{ rowId: rc.id, version: rc.version, cells: { [t.columns[1].id]: "変更" } }]), /ほかの店舗の行/, "ほかの店舗の行の変更はサーバーで断る");
  throwsLike(() => OPS.saveCells(db, staffK, t.id, [{ rowId: rk.id, version: rk.version, cells: { [t.columns[0].id]: "中央" } }]), /ほかの店舗の行にはできません/, "自店舗の行をほかの店舗にはできない");
  throwsLike(() => OPS.addRows(db, staffK, t.id, [{ [t.columns[0].id]: "中央", [t.columns[1].id]: "x" }]), /ほかの店舗の行は足せません/, "ほかの店舗の行は足せない");
  throwsLike(() => OPS.deleteRows(db, staffK, t.id, [rc.id]), /ほかの店舗/, "ほかの店舗の行は削除できない");
  OPS.saveCells(db, staffK, t.id, [{ rowId: rk.id, version: rk.version, cells: { [t.columns[1].id]: "作業台 (大)" } }]);
  ok(rk.cells[t.columns[1].id] === "作業台 (大)", "自店舗の行は変えられる");
  // 見られる人の段階
  const lv = (viewLevel, extra = {}) => ({ ownerId: "u_admin", viewLevel, viewStores: [], editLevel: viewLevel, editStores: [], ...extra });
  eq(["all", "manager", "hq", "admin"].map((l) => P.canViewSharedTable(staffK, lv(l))), [true, false, false, false], "店舗スタッフ: 全員の表だけ");
  eq(["all", "manager", "hq", "admin"].map((l) => P.canViewSharedTable(mgrK, lv(l))), [true, true, false, false], "店長: 店長以上まで");
  eq(["all", "manager", "hq", "admin"].map((l) => P.canViewSharedTable(hq, lv(l))), [true, true, true, false], "本部スタッフ: 本部以上まで (管理者のみの表は見ない)");
  ok(P.canViewSharedTable(staffK, lv("stores", { viewStores: ["koshi"] })) && !P.canViewSharedTable(staffC, lv("stores", { viewStores: ["koshi"] })) && P.canViewSharedTable(hq, lv("stores", { viewStores: ["koshi"] })), "特定の店舗 (本部・管理者は全店舗)");
  ok(P.canViewSharedTable(staffK, lv("admin", { ownerId: staffK.id })) && P.canManageSharedTable(staffK, { ownerId: staffK.id }), "表の担当者は段階にかかわらず見て設定できる");
  ok(!P.canEditSharedTable(staffK, { ...lv("all"), editLevel: "manager" }) && P.canEditSharedTable(mgrK, { ...lv("all"), editLevel: "manager" }), "編集できる人の段階");
  ok(!P.canViewSharedTable({ ...staffK, active: false }, lv("all")), "無効な社員は見られない");
  // 一覧・AI の SQL の範囲
  const secret = OPS.createTable(db, admin, { name: "管理者の表", columns: [{ name: "メモ", type: "text" }], viewLevel: "admin", editLevel: "admin" });
  ok(!V.visibleTables(db, hq).some((x) => x.id === secret.id) && V.visibleTables(db, admin).some((x) => x.id === secret.id), "管理者のみの表は本部スタッフの一覧に出ない");
  const staffScope = MODEL.scopeStatements(staffK).join("\n");
  ok(staffScope.includes("create temp view shared_tables") && staffScope.includes("view_level in ('all')") && staffScope.includes(`view_stores like '%"koshi"%'`), "AI の SQL: 店舗スタッフは見られる段階・自店舗の表だけ");
  ok(staffScope.includes("create temp view shared_rows") && staffScope.includes("deleted_at is null"), "AI の SQL: 行も見られる表の削除していない行だけ");
  const hqScope = MODEL.scopeStatements(hq).join("\n");
  ok(hqScope.includes("create temp view shared_tables") && !hqScope.includes("'admin')"), "AI の SQL: 本部スタッフも管理者のみの表は見ない");
  ok(!MODEL.scopeStatements(admin).some((s) => s.includes("shared_")), "AI の SQL: 管理者は覆わない");
}

/* ================================================================== */
section("6. お客様・案件の列 (閲覧の範囲どおり・顧客の画面のカード)");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "イベント", columns: [{ name: "内容", type: "text" }, { name: "お客様", type: "record" }] });
  const [row, gone] = OPS.addRows(db, admin, t.id, [
    { [t.columns[0].id]: "見学会", [t.columns[1].id]: { kind: "customer", id: "c_1" } },
    { [t.columns[0].id]: "相談会", [t.columns[1].id]: { kind: "case", id: "o_missing" } },
  ]);
  // 2026-12-01 から顧客情報は全社員が見られる (canLinkToCustomer = canEditCaseStore)。見られないもの = 見つからない記録
  const mine = V.tableRows(db, staffC, t).rows;
  ok(mine[0].text[t.columns[1].id].includes("架空 一郎") && mine[0].links[t.columns[1].id] === "/customers/c_1", "見られるお客様は名前とリンク (ほかの店舗の社員も)");
  ok(mine[1].text[t.columns[1].id] === "(見られないお客様・案件)" && !mine[1].links[t.columns[1].id] && mine[1].cells[t.columns[1].id].id === "" && gone.cells[t.columns[1].id].id === "o_missing", "見られない・見つからない案件は名前も ID も画面に渡さない");
  const rel = V.relatedRows(db, admin, { customerId: "c_1" });
  ok(rel.length === 1 && rel[0].rowId === row.id && rel[0].via === "お客様", "顧客の画面のカード (紐付いた行)");
}

/* ================================================================== */
section("7. 並べ替え・絞り込み・合計・表示の保存");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "経費の目安", columns: [{ name: "品目", type: "text" }, { name: "金額", type: "money" }, { name: "日付", type: "date" }] });
  OPS.addRows(db, admin, t.id, [
    { [t.columns[0].id]: "オイル", [t.columns[1].id]: "5000", [t.columns[2].id]: "2026/1/10" },
    { [t.columns[0].id]: "タイヤ", [t.columns[1].id]: "40000", [t.columns[2].id]: "2026/3/1" },
    { [t.columns[0].id]: "オイルフィルター", [t.columns[1].id]: "1500" },
  ]);
  const { rows } = V.tableRows(db, admin, t, { sort: [{ col: t.columns[1].id, dir: "desc" }], filters: [], search: "" });
  eq(rows.map((r) => r.text[t.columns[0].id]), ["タイヤ", "オイル", "オイルフィルター"], "金額の大きい順");
  const f = Q.applyQuery(rows, t.columns, { sort: [], filters: [{ col: t.columns[2].id, op: "empty" }] });
  eq(f.map((r) => r.text[t.columns[0].id]), ["オイルフィルター"], "空欄の絞り込み");
  const s = Q.applyQuery(rows, t.columns, { sort: [], filters: [], search: "オイル" });
  eq(s.length, 2, "検索");
  eq([Q.totalOf(t.columns[1], rows, "sum"), Q.totalOf(t.columns[1], rows, "count"), Q.totalOf(t.columns[1], rows, "avg")], ["¥46,500", "3 件", "¥15,500"], "合計・件数・平均");
  const view = OPS.saveView(db, staffK, t.id, { name: "高い順", sort: [{ col: t.columns[1].id, dir: "desc" }], totals: { [t.columns[1].id]: "sum" } });
  ok(!view.shared && V.viewQuery(t, view.id, staffK) && !V.viewQuery(t, view.id, mgrK), "自分だけの表示はほかの人には出ない");
  throwsLike(() => OPS.saveView(db, staffK, t.id, { name: "全員", shared: true }), /担当者と管理者/, "全員の表示は担当者と管理者だけ");
  const st = Q.stateParam({ sort: [{ col: "a", dir: "asc" }], filters: [{ col: "b", op: "contains", value: "日本語" }], search: "x", hidden: ["c"], totals: { d: "sum" } });
  eq(Q.parseStateParam(st), { sort: [{ col: "a", dir: "asc" }], filters: [{ col: "b", op: "contains", value: "日本語" }], search: "x", hidden: ["c"], totals: { d: "sum" } }, "画面の状態 (印刷・書き出しの URL) を読み戻せる");
}

/* ================================================================== */
section("8. 期限のお知らせ (前日と当日・1 行 1 日 1 回)");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "オイル交換", columns: [{ name: "車番", type: "text" }, { name: "予定日", type: "date" }, { name: "担当", type: "user" }, { name: "済", type: "check" }] });
  const [c0, c1, c2, c3] = t.columns.map((c) => c.id);
  OPS.addRows(db, admin, t.id, [
    { [c0]: "A", [c1]: "2026-12-11", [c2]: "u_staff_k" },
    { [c0]: "B", [c1]: "2026-12-12", [c2]: "u_mgr_k" },
    { [c0]: "C", [c1]: "2026-12-11", [c2]: "u_mgr_k", [c3]: "1" },
    { [c0]: "D", [c1]: "2026-12-13", [c2]: "u_staff_k" },
  ]);
  ok(!R.dueReminders(db, "2026-12-11").length, "期限のお知らせを設定していない表は知らせない");
  OPS.saveReminder(db, admin, t.id, { enabled: "1", dateCol: c1, personCol: c2, dayBefore: "1", doneCol: c3 });
  const due = R.dueReminders(db, "2026-12-11");
  eq(due.map((d) => [d.summary.split(" / ")[0], d.userId, d.when]).sort(), [["A", "u_staff_k", "today"], ["B", "u_mgr_k", "before"]], "当日の行と前日の行 (済みの行・先の行は知らせない)");
  eq(R.reminderText(due.find((d) => d.when === "before")).title, "明日 (12/12) が期限です: オイル交換", "お知らせの文");
  const first = R.unsentReminders(db, "2026-12-11");
  R.markReminders(db, first, "2026-12-11", "2026-12-11T00:00:00.000Z");
  ok(first.length === 2 && R.unsentReminders(db, "2026-12-11").length === 0, "同じ日は 2 回知らせない");
  eq(R.unsentReminders(db, "2026-12-12").map((d) => d.summary.split(" / ")[0]).sort(), ["B", "D"], "次の日は改めて知らせる (当日の行と翌日の行)");
  db.users.find((u) => u.id === "u_mgr_k").active = false;
  ok(!R.dueReminders(db, "2026-12-11").some((d) => d.userId === "u_mgr_k"), "無効な社員には知らせない");
  throwsLike(() => OPS.saveReminder(db, admin, t.id, { enabled: "1", dateCol: c0, personCol: c2 }), /日付/, "日付の列でなければ断る");
}

/* ================================================================== */
section("9. 書き出し (Excel・CSV) と貼り付け");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "イベント一覧", columns: [{ name: "名前", type: "text" }, { name: "参加数", type: "number" }, { name: "日付", type: "date" }] });
  OPS.addRows(db, admin, t.id, [
    { [t.columns[0].id]: "見学会, 春", [t.columns[1].id]: "12", [t.columns[2].id]: "2026/4/1" },
    { [t.columns[0].id]: "畳の日", [t.columns[1].id]: "30" },
  ]);
  const { columns, rows } = V.tableRows(db, admin, t);
  const csv = EX.exportCsv(columns, rows);
  ok(csv.startsWith("﻿") || csv.includes("名前"), "CSV の見出し");
  ok(csv.includes('"見学会, 春"') && csv.includes("2026/04/01"), "CSV の値 (カンマは引用符・日付)");
  const book = X.readXlsx(EX.exportXlsx(t, columns, rows, { [t.columns[1].id]: "sum" }));
  const sheet = book[0];
  eq([sheet.rows.get(1).get("A"), sheet.rows.get(2).get("A"), sheet.rows.get(3).get("B")], ["名前", "見学会, 春", "30"], "Excel の見出しと値");
  ok([...sheet.rows.values()].some((r) => [...r.values()].some((v) => String(v).includes("42"))), "Excel の合計の行");
  ok(/^イベント一覧_\d{8}\.xlsx$/.test(EX.exportFileName(t, "xlsx", "2026-12-11")), "ファイル名");
  // 貼り付け (Excel のコピー = タブ区切り・セルの中の改行は引用符)
  const grid = PA.parseClipboard('春の見学会\t15\n"畳の\n日"\t20\n新しい行\t5\n');
  eq(grid, [["春の見学会", "15"], ["畳の\n日", "20"], ["新しい行", "5"]], "クリップボードの読み取り");
  const plan = PA.planPaste(grid, { row: 0, col: 0 }, rows.map((r) => ({ id: r.id, canEdit: true })), columns);
  ok(plan.edits.length === 2 && plan.adds.length === 1, "既存の 2 行を変えて、はみ出した 1 行は新しい行");
}

/* ================================================================== */
section("10. AI アシスタントの道具 (見られる表だけ・読み取りだけ)");
{
  const db = emptyDb();
  const t = OPS.createTable(db, admin, { name: "車両情報", columns: [{ name: "店名", type: "store" }, { name: "車番", type: "text" }, { name: "走行距離", type: "number" }] });
  OPS.addRows(db, admin, t.id, [
    { [t.columns[0].id]: "合志", [t.columns[1].id]: "熊本 1", [t.columns[2].id]: "10000" },
    { [t.columns[0].id]: "中央", [t.columns[1].id]: "熊本 2", [t.columns[2].id]: "30000" },
  ]);
  const secret = OPS.createTable(db, admin, { name: "管理者の表", columns: [{ name: "メモ", type: "text" }], viewLevel: "admin", editLevel: "admin" });
  const list = TOOL.runSharedTablesTool(db, staffK, {});
  ok(list.text.includes("車両情報") && !list.text.includes(secret.name), "表の一覧は見られる表だけ");
  const r = TOOL.runSharedTablesTool(db, staffK, { table: "車両", where: { 店名: "合志" } });
  ok(r.text.includes("熊本 1") && !r.text.includes("熊本 2") && r.text.includes("走行距離 合計 10,000"), "列の値で絞って合計");
  ok(TOOL.runSharedTablesTool(db, staffK, { table: secret.id }).text.includes("見る権限がありません"), "見られない表は答えない");
}

finish();
