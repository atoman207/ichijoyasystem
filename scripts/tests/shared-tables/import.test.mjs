/**
 * 共有の表の取込のテスト: Excel (結合した見出し・2 段の見出し・日付の書式・〃・空行・注記・合計・見出しの繰り返し)・CSV・TSV、
 * 取り込む・取込の取り消し・既存の表への取込、ファイルの控え、画面の操作 (Server Action)
 *   node scripts/tests/shared-tables/import.test.mjs   (npm run test:shared-tables)
 * データはすべて架空 (その場で作った .xlsx・CSV)
 */
import { emptyDb, eq, finish, imp, ok, section, throwsLike, userOf } from "./harness.mjs";

const IM = await imp("lib/shared-tables/import.ts");
const RS = await imp("lib/shared-tables/read-sheet.ts");
const OPS = await imp("lib/shared-tables/ops.ts");
const XW = await imp("lib/xlsx-write.ts");

const admin = userOf("u_admin");
const mgrK = userOf("u_mgr_k");
const staffK = userOf("u_staff_k");
const ctxOf = (db) => ({ users: db.users.filter((u) => u.active !== false), stores: db.stores });

/* ---------------- .xlsx をその場で作る (インラインの文字・数値の書式・結合) ---------------- */

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colName = (c) => XW.colName(c);

/** rows: 行番号 → [セル]。セル = 文字 / { n: 数, s: 書式の番号 } / null */
function sheetXml(rows, merges = []) {
  const lines = [];
  for (const [r, cells] of Object.entries(rows)) {
    const cs = cells
      .map((v, c) => {
        if (v === null || v === undefined || v === "") return "";
        const ref = `${colName(c)}${r}`;
        if (typeof v === "object") return `<c r="${ref}"${v.s ? ` s="${v.s}"` : ""}><v>${v.n}</v></c>`;
        if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
        return `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
      })
      .join("");
    lines.push(`<row r="${r}">${cs}</row>`);
  }
  const mc = merges.length ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${lines.join("")}</sheetData>${mc}</worksheet>`;
}

function makeXlsx(sheets) {
  const wb = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`;
  // 書式: 0 = 標準・1 = 年月日 (組み込み 14)・2 = 月日だけ (m/d)
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="176" formatCode="m/d"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="176"/></cellXfs></styleSheet>`;
  const files = [
    { name: "xl/workbook.xml", data: Buffer.from(wb) },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(rels) },
    { name: "xl/styles.xml", data: Buffer.from(styles) },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(s.rows, s.merges)) })),
  ];
  return XW.makeZip(files);
}

/** オイル交換の予定表の形 (タイトル・結合した見出し・年号 / 年 / 月日に分けた日付・〃・注記・合計・同じ見出しの別の表) */
const oilBook = () =>
  makeXlsx([
    {
      name: "R8年度",
      rows: {
        1: ["車両 オイル交換予定表"],
        3: ["店名", "車番", "使用者", "車検満了日", "", "", "走行距離", "交換日", "費用"],
        4: ["合志店", "熊本 1", "合志 職人", "R", "8", "12/10", "１２，０００", { n: 46000, s: 1 }, "5,000"],
        5: ["", "熊本 2", "〃", "R", "9", "3/1", "8000", { n: 46100, s: 2 }, "同上"],
        7: ["中央店", "熊本 3", "中央 職人", "H", "31", "4/30", "abc", "令和8年1月5日", "3000"],
        8: ["※ 交換は 5,000km ごと"],
        9: ["合計", "", "", "", "", "", "20000", "", "13000"],
        11: ["店名", "車番", "使用者", "車検満了日", "", "", "走行距離", "交換日", "費用"],
        12: ["合志店", "熊本 9", "合志 職人", "R", "8", "1/1", "100", "", "1000"],
      },
      merges: ["D3:F3", "D11:F11"],
    },
    { name: "メモ", rows: { 1: ["空のシートではない"] } },
  ]);

/* ================================================================== */
section("1. Excel の読み取り (結合・日付の書式・シート)");
const grids = RS.gridsFromFile("車両.xlsx", oilBook());
const g = grids[0];
{
  eq(grids.map((x) => x.sheet), ["R8年度", "メモ"], "シートの名前と並び");
  eq(g.rows[3][7], "2025-12-09", "年月日の書式のセルは日付の文字");
  eq([g.rows[4][7], g.isoDates["5,7"]], ["3/19", "2026-03-19"], "月日だけの書式のセルは表示どおり + 本当の日付を控える");
  ok(g.merges.some((m) => m.r1 === 3 && m.c1 === 3 && m.c2 === 5), "結合したセル (D3:F3)");
  eq(g.rows[3][6], "１２，０００", "文字のセルはそのまま");
}

/* ================================================================== */
section("2. 取込の計画 (見出し・まとめた列・〃・空欄は上と同じ・推定・読めない値)");
const db0 = emptyDb();
const plan = IM.planImport(g, { baseYear: 2026, columns: { c6: { type: "number" } } }, ctxOf(db0));
{
  eq([plan.headerRow, plan.headerRows], [3, 1], "見出しの行 (タイトルの下の 3 行目)");
  ok(plan.headerCandidates.includes(3), "見出しの候補");
  const col = (name) => plan.columns.find((c) => c.name === name);
  eq(plan.columns.map((c) => c.name), ["店名", "車番", "使用者", "車検満了日", "走行距離", "交換日", "費用"], "列の名前");
  eq([col("車検満了日").key, col("車検満了日").letters, col("車検満了日").type], ["c3_5", "D〜F", "date"], "見出しを結合した 3 列 (年号・年・月日) は 1 つの日付の列");
  eq([col("店名").type, col("店名").fillDown, col("店名").fillSuggested], ["store", true, true], "左の空欄の多い列 (店名) は店舗・「空欄は上の行と同じ」");
  eq(col("使用者").type, "user", "社員の名前の列は社員 (〃 は上の行と同じ)");
  eq([col("交換日").type, col("費用").type, col("走行距離").type, col("走行距離").guessed], ["date", "money", "number", "text"], "日付・金額・指定した数値 (推定は文字)");
  eq(plan.rows.map((r) => r.row), [4, 5, 7], "取り込む行 (表計算の行の番号)");
  eq(plan.skipped, { blank: 2, notes: 1, totals: 1, headers: 0 }, "空の行・※ の注記・合計の行は取り込まない");
  eq(plan.stoppedAt?.row, 11, "見出しの繰り返し (別の表) から先は取り込まない");
  ok(plan.notes.some((n) => /「〃」「同上」の 2 か所/.test(n)), "〃・同上を上の行の値にしたことを知らせる");
  const cells = (row) => Object.fromEntries(plan.columns.map((c) => [c.name, plan.rows.find((r) => r.row === row).cells[c.key]]));
  eq(cells(4), { 店名: "koshi", 車番: "熊本 1", 使用者: "u_staff_k", 車検満了日: "2026-12-10", 走行距離: 12000, 交換日: "2025-12-09", 費用: 5000 }, "4 行目の値 (全角の数字・和暦の 3 列)");
  eq(cells(5), { 店名: "koshi", 車番: "熊本 2", 使用者: "u_staff_k", 車検満了日: "2027-03-01", 走行距離: 8000, 交換日: "2026-03-19", 費用: 5000 }, "5 行目 (空欄の店名・〃・同上は上の行・月日の書式は本当の年)");
  eq(cells(7), { 店名: "chuo", 車番: "熊本 3", 使用者: "u_staff_c", 車検満了日: "2019-04-30", 走行距離: null, 交換日: "2026-01-05", 費用: 3000 }, "7 行目 (H31・令和8年1月5日)");
  eq(plan.rejected.length, 1, "読めなかった値は 1 件");
  ok(plan.rejected[0].row === 7 && plan.rejected[0].column === "走行距離" && plan.rejected[0].value === "abc" && plan.rejected[0].reason, "読めなかった値の行・列・理由");
  eq(col("走行距離").rejected, 1, "列ごとの読めなかった数");

  const p2 = IM.planImport(g, { baseYear: 2026, stopAtRepeat: false }, ctxOf(db0));
  eq([p2.rows.map((r) => r.row), p2.skipped.headers], [[4, 5, 7, 12], 1], "「見出しの繰り返しで止める」を外すと、見出しの行を除いて続きも取り込む");
  const p3 = IM.planImport(g, { baseYear: 2026, columns: { c0: { fillDown: false }, c1: { skip: true }, c8: { name: "オイル代" } } }, ctxOf(db0));
  eq([p3.rows.find((r) => r.row === 5).cells.c0, "c1" in p3.rows[0].cells, p3.columns.find((c) => c.key === "c8").name], [null, false, "オイル代"], "列ごとの指定 (空欄は空欄のまま・取り込まない列・列の名前)");
  const p4 = IM.planImport(g, { baseYear: 2026, stopAtRepeat: false, lastRow: 7 }, ctxOf(db0));
  eq([p4.rows.map((r) => r.row), p4.stoppedAt?.row], [[4, 5, 7], 8], "取り込む最後の行 (lastRow) から先は取り込まない");
  // 縦に結合した区分の中の空いた行 (区分の値しかない行) は空の行 (2026-12-12: SNS 管理表の 88・95 行目が「その他」だけの行として入っていた)
  const mg = RS.gridsFromFile("区分.xlsx", makeXlsx([{ name: "企画", rows: { 1: ["区分", "企画", "メモ"], 2: ["その他", "案 1", "a"], 3: ["", "", ""], 4: ["", "案 2", "b"], 5: ["料理", "案 3", "c"] }, merges: ["A2:A4"] }]))[0];
  const pm = IM.planImport(mg, { baseYear: 2026, headerRow: 1 }, ctxOf(db0));
  eq([pm.rows.map((r) => r.row), pm.rows.find((r) => r.row === 4)?.cells.c0, pm.skipped.blank], [[2, 4, 5], "その他", 1], "結合した区分の中の空いた行は取り込まず、続きの行は区分の値を持つ");
  const p5 = IM.planImport(g, { baseYear: 2026, stopAtRepeat: false, lastRow: 999 }, ctxOf(db0));
  eq([p5.rows.map((r) => r.row), p5.stoppedAt], [[4, 5, 7, 12], undefined], "最後の行が表より後なら最後まで");
}

/* ================================================================== */
section("3. 2 段の見出し (結合したグループの見出し + その下の見出し)");
{
  const g2 = {
    sheet: "点検",
    width: 5,
    merges: [IM.parseRange("A1:A2"), IM.parseRange("B1:C1"), IM.parseRange("D1:E1")],
    rows: [
      ["車番", "点検", "", "保険", ""],
      ["", "前回", "次回", "会社", "満期"],
      ["熊本 1", "2026/4/1", "2026/10/1", "架空保険", "2027/3/31"],
      ["熊本 2", "2026/5/1", "2026/11/1", "架空保険", "2027/4/30"],
      ["熊本 3", "2026/6/1", "2026/12/1", "架空共済", "2027/5/31"],
    ],
  };
  const p = IM.planImport(g2, { baseYear: 2026 }, ctxOf(db0));
  eq([p.headerRow, p.headerRows], [1, 2], "2 段の見出しを見分ける");
  eq(p.columns.map((c) => c.name), ["車番", "点検 前回", "点検 次回", "保険 会社", "保険 満期"], "列の名前は「グループ 見出し」");
  eq(p.columns.map((c) => c.type), ["text", "date", "date", "text", "date"], "日付の列");
  eq(p.rows.length, 3, "データの行");
  const one = IM.planImport(g2, { baseYear: 2026, headerRows: 1 }, ctxOf(db0));
  eq(one.columns.map((c) => c.name).slice(0, 3), ["車番", "点検", "保険"], "1 段に選び直すと結合した列をまとめる");
}

/* ================================================================== */
section("4. CSV・TSV・読めないファイル");
{
  const csv = Buffer.from("﻿店名,車番,費用\n合志店,熊本 1,1000\n同上,熊本 2,\"1,500\"\n,熊本 3,2000\n", "utf8");
  const [cg] = RS.gridsFromFile("車両.csv", csv);
  eq(cg.sheet, "車両", "CSV はファイル名をシートの名前に");
  const p = IM.planImport(cg, { baseYear: 2026 }, ctxOf(db0));
  eq(p.rows.map((r) => [r.cells.c0, r.cells.c2]), [["koshi", 1000], ["koshi", 1500], ["koshi", 2000]], "同上・空欄は上の行と同じ・引用符のカンマ");
  eq(p.columns.find((c) => c.key === "c2").type, "money", "費用は金額");
  const tg = RS.gridFromCsvText("内容\t日付\t済\nA\t12/1\t済\nB\t12/2\t未\nC\t12/3\t済\n", "タブ区切り");
  const tp = IM.planImport(tg, { baseYear: 2027 }, ctxOf(db0));
  eq(tp.columns.map((c) => c.type), ["text", "date", "check"], "TSV (タブ区切り)・チェックの列");
  eq(tp.rows.map((r) => r.cells.c1), ["2027-12-01", "2027-12-02", "2027-12-03"], "年のない日付は選んだ年");
  ok(tp.columns.find((c) => c.key === "c1").noted === 3 && /年の記載がない/.test(tp.columns.find((c) => c.key === "c1").note), "年を補ったことを知らせる");
  throwsLike(() => RS.gridsFromFile("古い.xls", Buffer.from("not a zip file at all")), /\.xls/, "Excel 97-2003 の形式は断る (保存し直す案内)");
  throwsLike(() => RS.gridsFromFile("空.csv", Buffer.alloc(0)), /空/, "空のファイルは断る");
  throwsLike(() => RS.gridsFromXlsx(Buffer.from("PK broken")), /Excel のファイルを読めません/, "壊れた .xlsx は断る");
  eq(IM.headerCandidates({ sheet: "x", width: 2, merges: [], rows: [["1", "2"], ["3", "4"]] }), [1], "見出しのない表は 1 行目を候補に");
}

/* ================================================================== */
section("5. 取り込む・取込の取り消し・既存の表への取込");
{
  const db = emptyDb();
  throwsLike(() => OPS.applyImport(db, staffK, { plan, name: "車両", file: { name: "車両.xlsx", source: "file" } }), /店長・本部・管理者/, "店舗スタッフは取込で表を作れない");
  const r = OPS.applyImport(db, mgrK, { plan, name: "オイル交換予定表", description: "R8 年度", file: { name: "車両.xlsx", key: "shared-tables/imports/sti_x/source.xlsx", source: "file" } });
  const t = r.table;
  eq([r.rows, t.columns.length, t.ownerId], [3, 7, mgrK.id], "新しい表 (列 7・行 3・担当者は取り込んだ人)");
  eq(t.columns.map((c) => c.type), ["store", "text", "user", "date", "number", "date", "money"], "列の種類");
  const rows = OPS.liveRowsOf(db, t.id);
  eq(rows.map((x) => x.importRef.row), [4, 5, 7], "行に元の行の番号");
  ok(rows.every((x) => x.importRef.file === "車両.xlsx" && x.importRef.sheet === "R8年度" && x.importRef.importId === r.importId), "行に元のファイル・シート");
  eq(rows.map((x) => x.storeId), [undefined, undefined, undefined], "店舗の列を「行の店舗」に選ぶまでは行の店舗なし");
  const imp1 = t.imports[0];
  eq([imp1.fileName, imp1.fileKey, imp1.sheet, imp1.headerRow, imp1.rows, imp1.rejected], ["車両.xlsx", "shared-tables/imports/sti_x/source.xlsx", "R8年度", 3, 3, 1], "取込の記録 (元のファイルの控え・読めなかった値の数)");
  ok(db.auditLogs.some((l) => l.action === "import" && l.entityId === t.id && l.changes?.length), "変更履歴 (取込)");
  throwsLike(() => OPS.applyImport(db, mgrK, { plan, name: "オイル交換予定表", file: { name: "車両.xlsx", source: "file" } }), /同じ名前/, "同じ名前の表は作らない");

  // 取り込んだあと 1 行を直してから取り消す → 直していない行は消え、直した行は削除 (元に戻せる)
  const kmCol = t.columns.find((c) => c.name === "走行距離").id;
  OPS.saveCells(db, mgrK, t.id, [{ rowId: rows[2].id, version: rows[2].version, cells: { [kmCol]: "15000" } }]);
  const u = OPS.undoImport(db, mgrK, t.id, r.importId);
  eq(u, { removed: 2, deleted: 1 }, "取込の取り消し (直した行は削除にして残す)");
  eq(OPS.liveRowsOf(db, t.id).length, 0, "取り消したあとの行は 0");
  ok(db.sharedRows.some((x) => x.tableId === t.id && x.deletedAt && x.cells[kmCol] === 15000), "直した行は削除済みとして残る");
  ok(t.imports[0].undoneAt && t.imports[0].undoneBy === mgrK.id, "取込の記録に取り消した人");
  throwsLike(() => OPS.undoImport(db, mgrK, t.id, r.importId), /もう取り消して/, "二度は取り消せない");

  // 既存の表に取り込む (同じ名前の列に入れ、ない列は足す)
  const ex = OPS.createTable(db, admin, { name: "車両情報", columns: [{ name: "車番", type: "text" }, { name: "費用", type: "money", required: true }] });
  const csv = RS.gridFromCsvText("車番,費用,メモ\n熊本 5,1000,オイル\n熊本 6,2000,タイヤ\n熊本 7,3000,ワイパー\n", "追加");
  const p = IM.planImport(csv, { baseYear: 2026 }, { ...ctxOf(db), target: ex.columns });
  const byName = (n) => p.columns.find((c) => c.name === n);
  eq([byName("車番").target, byName("費用").target, byName("メモ").target], [ex.columns[0].id, ex.columns[1].id, "new"], "同じ名前の列に対応 (ない列は足す)");
  const r2 = OPS.applyImport(db, admin, { plan: p, tableId: ex.id, file: { name: "追加.csv", source: "file" } });
  eq([r2.rows, ex.columns.map((c) => c.name)], [3, ["車番", "費用", "メモ"]], "既存の表に行と列を足す");
  eq(OPS.liveRowsOf(db, ex.id).map((x) => x.seq), [1, 2, 3], "行の番号");
  const bad = IM.planImport(RS.gridFromCsvText("車番,費用\n熊本 8,\n熊本 9,500\n熊本 10,abc\n", "x"), { baseYear: 2026 }, { ...ctxOf(db), target: ex.columns });
  eq([bad.rows.map((x) => x.row), bad.rejectedRows.map((x) => x.row)], [[3], [2, 4]], "必ず入れる列が空・読めない行は取り込まない (理由つき)");
  ok(bad.rejectedRows.every((x) => /費用/.test(x.reason)), "取り込まない理由に列の名前");
  throwsLike(() => OPS.applyImport(db, mgrK, { plan: p, tableId: ex.id, file: { name: "追加.csv", source: "file" } }), /担当者|管理/, "表の担当者・管理者でなければ既存の表に取り込めない");
}

/* ================================================================== */
section("6. ファイルの控えと確認の内容 (import-stage)");
{
  const ST = await imp("lib/shared-tables/import-stage.ts");
  const storage = await imp("lib/storage.ts");
  const db = emptyDb();
  const bytes = oilBook();
  const { stage, grids: sg } = await ST.stageImport(mgrK, "車両.xlsx", bytes, "file");
  ok(/^sti_/.test(stage.id) && stage.by === mgrK.id, "控えの ID と選んだ人");
  ok(Buffer.compare(await storage.readObject(stage.key), bytes) === 0, "元のファイルをそのまま控える");
  const again = await ST.loadStage(mgrK, stage.id);
  eq(again.grids.map((x) => x.sheet), sg.map((x) => x.sheet), "控えから読み直せる");
  let refused = "";
  try {
    await ST.loadStage(staffK, stage.id);
  } catch (e) {
    refused = e.message;
  }
  ok(/ほかの人/.test(refused), "ほかの人が選んだファイルは読めない");
  const settings = ST.cleanSettings({ headerRow: 3, baseYear: 1800, columns: { c6: { type: "number" }, "bad key": { skip: true } } }, 2026);
  eq([settings.headerRow, settings.baseYear, Object.keys(settings.columns)], [3, 2026, ["c6"]], "画面からの指定を確かめる (ありえない年・列の印は使わない)");
  const { grid, plan: p } = ST.buildPlan(db, again.grids, "R8年度", settings);
  const pv = ST.previewOf(db, stage, again.grids, grid, p);
  eq([pv.plan.rowCount, pv.plan.rejectedCount, pv.sample.length, pv.sheets.map((s) => s.name)], [3, 1, 3, ["R8年度", "メモ"]], "確認の内容 (取り込める行・読めなかった値・見本・シート)");
  eq(pv.sample[0].cells.c0, "合志店", "見本は表示の文字 (店舗の名前)");
  ok(pv.headerOptions.some((h) => h.row === 3 && /店名/.test(h.text)), "見出しの行の選び直しの候補");
  const g2 = await ST.stageImport(mgrK, "共有.csv", Buffer.from("名前,値\nA,1\nB,2\n"), "google");
  eq(g2.grids[0].sheet, "共有", "Google スプレッドシート (CSV にしたもの)");
}

/* ================================================================== */
section("7. 画面の操作 (Server Action)");
{
  const store = await imp("lib/db/store.ts");
  await store.syncDb();
  const db = () => store.getDb();
  const A = await imp("lib/actions/shared-tables.ts");
  const ST = await imp("lib/shared-tables/import-stage.ts");
  const mgr = db().users.find((u) => u.role === "store_manager" && u.active);
  const staff = db().users.find((u) => u.role === "store_staff" && u.active && u.storeId === mgr.storeId) ?? db().users.find((u) => u.role === "store_staff" && u.active);
  const as = async (user, fn) => {
    globalThis.__testUser = user;
    try {
      return await fn();
    } catch (e) {
      if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
        const u = new URL(e.url, "http://test.local");
        return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
      }
      throw e;
    } finally {
      globalThis.__testUser = undefined;
    }
  };
  const fd = new FormData();
  fd.set("name", "店舗の設備の点検");
  fd.set("columns", "設備名\n点検日");
  fd.set("viewLevel", "all");
  fd.set("editLevel", "all");
  let r = await as(staff, () => A.createSharedTable(fd));
  ok(r.err && /店長・本部・管理者/.test(r.err), "店舗スタッフは表を作れない (知らせつきで戻る)");
  r = await as(mgr, () => A.createSharedTable(fd));
  const t = db().sharedTables.find((x) => x.name === "店舗の設備の点検");
  ok(r.msg && t && r.path === `/tables/${t.id}/settings`, "店長は表を作れる (設定の画面へ)");
  const [c1, c2] = t.columns.map((c) => c.id);
  const cols = await as(mgr, () => A.saveSharedColumns(t.id, [{ id: c1, name: "設備名", type: "text", required: true }, { id: c2, name: "点検日", type: "date" }]));
  ok(cols.ok && t.columns[1].type === "date", "列の種類・入力のきまりを変える (表の担当者)");
  const colsByStaff = await as(staff, () => A.saveSharedColumns(t.id, [{ id: c1, name: "設備名", type: "text" }]));
  ok(!colsByStaff.ok && colsByStaff.error, "担当者でない店舗スタッフは列を変えられない");
  const add = await as(staff, () => A.addSharedRows(t.id, [{ [c1]: "冷蔵庫", [c2]: "R8.12.1" }]));
  ok(add.ok && add.data?.length === 1, "全員が編集できる表には店舗スタッフも行を足せる");
  const row = db().sharedRows.find((x) => x.tableId === t.id);
  eq(row.cells[c2], "2026-12-01", "列のきまりはサーバーで確かめる (和暦 → 日付)");
  const first = await as(mgr, () => A.saveSharedCells(t.id, [{ rowId: row.id, version: 1, cells: { [c1]: "冷凍庫" } }]));
  ok(first.ok && db().sharedRows.find((x) => x.id === row.id).version === 2, "セルを保存すると行の版が上がる");
  const late = await as(staff, () => A.saveSharedCells(t.id, [{ rowId: row.id, version: 1, cells: { [c1]: "製氷機" } }]));
  ok(!late.ok && late.conflict?.rowId === row.id && late.conflict.row && /先に/.test(late.error), "先にほかの人が変えた行は断り、今の内容を返す");
  eq(db().sharedRows.find((x) => x.id === row.id).cells[c1], "冷凍庫", "断った編集は保存しない");
  const bad = await as(staff, () => A.addSharedRows(t.id, [{ [c1]: "棚", [c2]: "2026-02-30" }]));
  ok(!bad.ok && /日付/.test(bad.error), "ありえない日付は断る");
  const noName = await as(staff, () => A.addSharedRows(t.id, [{ [c2]: "2026-02-03" }]));
  ok(!noName.ok && /設備名/.test(noName.error), "必ず入れる列が空の行は断る");

  const { stage } = await ST.stageImport(mgr, "車両.xlsx", oilBook(), "file");
  const imported = await as(mgr, () => A.applySharedImport({ stageId: stage.id, sheet: "R8年度", settings: { headerRow: 3, baseYear: 2026 }, name: "オイル交換 (取込)" }));
  ok(imported.ok && imported.data?.rows === 3, "控えたファイルから計画を作り直して取り込む");
  const other = await as(staff, () => A.applySharedImport({ stageId: stage.id, name: "ほかの人の取込" }));
  ok(!other.ok && /ほかの人/.test(other.error), "ほかの人が選んだファイルは取り込めない");
  const t2 = db().sharedTables.find((x) => x.id === imported.data.tableId);
  const undoFd = new FormData();
  undoFd.set("tableId", t2.id);
  undoFd.set("importId", t2.imports[0].id);
  r = await as(mgr, () => A.undoSharedImport(undoFd));
  ok(r.msg && /消した行 3 行/.test(r.msg) && !db().sharedRows.some((x) => x.tableId === t2.id), "取込の取り消し (画面のボタン)");
}

finish();
