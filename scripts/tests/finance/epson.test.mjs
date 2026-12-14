/**
 * エプソンの財務会計 ベーシック (Ver.26.10) の仕訳データ取込用の仕訳 (src/lib/accounting-epson.ts) のテスト
 * (お客様のご連絡 2026-12-03: 税理士事務所と共同でエプソンの会計ソフトを使い、連携は仕訳データの CSV 取り込み)
 *   node scripts/tests/finance/epson.test.mjs   (npm run test:finance)
 * 仕訳の行はこのファイルの中の架空の記録だけ (2031 年)。9 月の通帳の仕訳 (PayPay の入金と手数料・商品券・買掛金の支払) と同じ形
 */
import { imp, ok, eq, section, summary } from "../registry/harness.mjs";

const EP = await imp("lib/accounting-epson.ts");
const ACC = await imp("lib/accounting.ts");
const s = ACC.DEFAULT_ACCOUNTING;
const side = (account, tax, amount, dept, taxAmount) => ({ account, tax, amount, dept, taxAmount });
const row = (date, memo, debit, credit, kind = "receipt") => ({ date, kind, ref: "R", memo, debit, credit });

section("対応表の読み取り");
{
  const { map, errors } = EP.parseCodeTable("# 科目\n普通預金,131\n売掛金\t151\n売上高，511，売上\n未収入金 152\n\n地代家賃,81-1,\n不正");
  eq([...map.keys()], ["普通預金", "売掛金", "売上高", "未収入金"], "区切りは , ，、 タブ 空白。# の行と空の行は読まない");
  eq(map.get("売上高"), { code: "511", name: "売上" }, "3 つ目は会計ソフト側の科目名");
  eq(map.get("売掛金"), { code: "151", name: undefined }, "科目名が同じなら名前は持たない");
  eq(errors.length, 2, "コードが半角の英数字でない行・コードのない行は知らせる");
}

section("消費税コードと税率");
{
  eq(EP.epsonTax(side("売上高", s.taxSales, 11000, "合志店", 1000), s), { code: "02", rate: "10" }, "課税売上 = 02・10");
  eq(EP.epsonTax(side("消耗品費", s.taxPurchase, 1080, "合志店", 80), s), { code: "32", rate: "K8" }, "課税仕入で消費税 8% = 32・K8 (金額と消費税額から判定)");
  eq(EP.epsonTax(side("消耗品費", s.taxPurchase, 5500, "合志店", 500), s), { code: "32", rate: "10" }, "課税仕入 10% = 32・10");
  eq(EP.epsonTax(side("売掛金", s.taxNone, 5500, "合志店"), s), { code: "00", rate: "0" }, "対象外 = 00・0");
}

section("取込用の行 (9 月の通帳と同じ形の仕訳)");
const settings = EP.epsonSettingsFromText("普通預金,131\n支払手数料,741\n未収入金,152\n売掛金,151\n売上高,511\n買掛金,311", "合志店,1\n西店,4");
const rows = [
  // 9/2 PayPay: 銀行に 90,584 入金・手数料 2,016 (対象額 92,600)。振込 1 回ごと
  row("2031-09-02", "PayPay 入金", side("普通預金", s.taxNone, 90584, "合志店"), side("未収入金", s.taxNone, 90584, "合志店"), "settle"),
  row("2031-09-02", "支払手数料 PayPay", side("支払手数料", s.taxNone, 2016, "合志店"), side("未収入金", s.taxNone, 2016, "合志店"), "settle"),
  row("2031-09-10", "O-1 山田 様 畳表替え 西店の売上", side("売掛金", s.taxNone, 110000, "西店"), side("売上高", s.taxSales, 110000, "西店", 10000), "sales"),
  row("2031-09-30", "P-9 浦川商店 仕入の支払 (買掛金) 支払の摘要がとても長い場合の確認用の文章", side("買掛金", s.taxNone, 556600, "合志店"), side("普通預金", s.taxNone, 556600, "合志店"), "payment"),
  row("2031-09-30", "コード未登録", side("地代家賃", s.taxPurchase, 9900, "本部・ショールーム", 900), side("普通預金", s.taxNone, 9900, "本部・ショールーム"), "cash"),
];
const out = EP.epsonRows(rows, settings, s);
ok(out[0].length === 43 && out.every((r) => r.length === 43), "見出しも各行も 43 項目 (インボイス情報の列は付けない)");
eq(out[0].slice(0, 9), ["月種別", "種類", "形式", "作成方法", "付箋", "伝票日付", "伝票番号", "伝票摘要", "枝番"], "伝票の項目");
const col = (name) => out[0].indexOf(name);
const cell = (i, name) => out[i][col(name)];
eq([cell(1, "形式"), cell(1, "枝番"), cell(1, "伝票日付"), cell(1, "伝票番号"), cell(2, "伝票番号")], ["4", "0", "20310902", "1", "2"], "単一仕訳 (形式 4・枝番 0)・日付は西暦 8 桁・伝票番号は連番");
eq([cell(1, "借方科目"), cell(1, "借方科目名"), cell(1, "借方部門"), cell(1, "借方部門名"), cell(1, "借方金額"), cell(1, "借方消費税コード"), cell(1, "借方消費税税率")], ["131", "普通預金", "1", "合志店", "90584", "00", "0"], "借方: 科目コード・科目名・部門・金額 (銀行に入った額)・消費税");
eq([cell(1, "貸方科目"), cell(1, "貸方科目名"), cell(1, "貸方金額")], ["152", "未収入金", "90584"], "貸方: 未収入金 (振込 1 回ごと)");
eq([cell(2, "借方科目"), cell(2, "借方科目名"), cell(2, "貸方金額")], ["741", "支払手数料", "2016"], "決済会社の手数料も同じ振込の 1 行");
eq([cell(3, "貸方科目名"), cell(3, "貸方消費税コード"), cell(3, "貸方消費税税率"), cell(3, "貸方部門"), cell(3, "貸方金額")], ["売上高", "02", "10", "4", "110000"], "売上: 課税売上 02・10・部門は西店の 4");
eq(cell(3, "貸方科目"), "511", "売上高のコード");
eq([cell(5, "借方科目"), cell(5, "借方科目名"), cell(5, "借方部門"), cell(5, "借方部門名"), cell(5, "借方消費税コード")], ["", "地代家賃", "", "本部・ショールーム", "32"], "対応表にない科目・部門はコードを空にして名前だけ出す");
ok(out.slice(1).every((r) => r[col("借方金額")] === r[col("貸方金額")]), "借方と貸方の金額は同じ");
eq(out.slice(1).reduce((a, r) => a + Number(r[col("借方金額")]), 0), rows.reduce((a, r) => a + r.debit.amount, 0), "金額の合計は仕訳と同じ");

section("摘要の長さ");
{
  eq(EP.clipEpsonMemo("O-1 山田 様"), "O-1 山田 様", "短い摘要はそのまま");
  const long = "P-9 浦川商店 仕入の支払 (買掛金) 支払の摘要がとても長い場合の確認用の文章";
  const clipped = cell(4, "摘要");
  ok(clipped.length < long.length && long.startsWith(clipped), "長い摘要は先頭から切る");
  const width = [...clipped].reduce((a, ch) => a + (/[\u0020-\u007e\uff61-\uff9f]/.test(ch) ? 1 : 2), 0);
  ok(width <= 40, `全角 20 文字 (半角 40) 以内 (${width})`);
}

section("確認 (対応表にない科目・部門)");
{
  const p = EP.epsonProblems(rows, settings);
  eq(p.accounts.map((a) => a.name), ["地代家賃"], "対応表にない科目");
  eq(p.departments.map((d) => d.name), ["本部・ショールーム"], "対応表にない部門");
  eq(p.clippedMemos, 1, "短くした摘要の件数");
  eq(EP.usedAccounts(rows).includes("未収入金"), true, "画面に出す科目の一覧");
}

section("CSV (Shift_JIS・全項目を引用符で囲む・CRLF)");
{
  const bytes = EP.epsonCsv(out);
  ok(!(bytes[0] === 0xef && bytes[1] === 0xbb), "BOM なし (UTF-8 ではない)");
  const text = new TextDecoder("shift_jis").decode(bytes);
  ok(text.endsWith("\r\n") && text.split("\r\n").length === out.length + 1, "改行は CRLF・行の数");
  ok(text.startsWith('"月種別","種類","形式"') && /"普通預金"/.test(text), "1 行目は項目名・科目名は Shift_JIS で読める");
  ok(text.split("\r\n")[1].split('","').length === 43, "1 行 43 項目");
  const q = EP.epsonCsv([["a\"b", "x"]]);
  eq(new TextDecoder("shift_jis").decode(q), '"a""b","x"\r\n', "引用符は 2 つにする");
}

section("設定");
{
  const db = { settings: [], stores: [{ id: "koshi", name: "合志店" }, { id: "chuo", name: "中央店" }, { id: "hq", name: "本部・ショールーム" }, { id: "extra", name: "新店" }] };
  const d = EP.epsonSettings(db);
  eq([...d.departments.entries()].map(([k, v]) => [k, v.code]), [["合志店", "1"], ["中央店", "2"], ["本部・ショールーム", "5"]], "部門の初期値は出納帳の店番 (あとから足した店舗は空)");
  eq(d.accounts.size, 0, "科目の対応表は空 (税理士事務所の科目マスターのコードを入れる)");
  db.settings.push({ id: EP.EPSON_SETTINGS_ID, value: { accountsText: "現金,111", departmentsText: "" } });
  const e = EP.epsonSettings(db);
  eq([e.accounts.get("現金")?.code, e.departments.size], ["111", 0], "保存した対応表を使う (部門を空にして保存したら初期値に戻さない)");
}

section("科目マスターの読み込みと突き合わせ (accounting-epson-master.ts)");
{
  const M = await imp("lib/accounting-epson-master.ts");
  // エプソンから書き出したような一覧 (見出しの上に会社名の行・補助科目の列)。コードと名前は架空
  const master = M.readEpsonMasterTables([
    [["架空商事 科目一覧"], [], ["科目コード", "科目名", "補助コード", "正式科目名"], ["111", "現金", "", "現金"], ["131", "普通預金", "", "普通預金"], ["151", "売掛金", "", ""], ["152", "未収金", "", ""], ["511", "売上", "", ""], ["515", "売上値引及び戻り高", "", ""], ["741", "支払手数料", "", ""], ["811", "車両費", "", ""], ["X9", "", "", ""]],
    [["部門コード", "部門名"], ["10", "合志"], ["20", "中央"], ["50", "本部"]],
  ]);
  eq(master.accounts.map((m) => m.code), ["111", "131", "151", "152", "511", "515", "741", "811"], "見出しの行を探して コード と 名前 を読む (名前のない行は読まない)");
  const pdf = M.readEpsonMasterPdfLayout("  1 頁\n060400   株式会社   架空商事\nコード 正式科目名\n   100    現金                    現金        1\n   113    普通預金                    普通預金    1\n  1045    郵便振替                    郵便振替    2\n");
  eq(pdf.accounts.map((a) => [a.code, a.name]), [["100", "現金"], ["113", "普通預金"], ["1045", "郵便振替"]], "科目マスターの PDF の文字から コード と 正式科目名 を読む (会社コード・見出しは読まない)");
  eq(master.departments.length, 3, "部門の一覧は「部門」の見出しで分ける");
  eq(M.matchMasterName("普通預金", master.accounts), { code: "131", epsonName: "普通預金", guessed: false }, "名前が同じ = 推定ではない");
  eq(M.matchMasterName("売上高", master.accounts)?.code, "511", "売上高 = 売上 (呼び方の違い)");
  eq(M.matchMasterName("未収入金", master.accounts)?.code, "152", "未収入金 = 未収金");
  eq(M.matchMasterName("売上値引高", master.accounts)?.code, "515", "売上値引高 = 売上値引及び戻り高");
  eq(M.matchMasterName("車両経費", master.accounts)?.guessed, true, "車両経費 → 車両費 は推定として知らせる");
  eq(M.matchMasterName("地代家賃", master.accounts), undefined, "一覧にない科目は決めない");
  eq(M.matchDepartment("本部・ショールーム", master.departments)?.code, "50", "本部・ショールーム = 本部");
  const r = M.mergeEpsonMaster({ accountsText: "現金,999", departmentsText: "合志店,1" }, master, { accounts: ["現金", "普通預金", "売上高", "地代家賃"], departments: ["合志店", "中央店"] });
  ok(r.accountsText.split("\n")[0] === "現金,999", "すでに入っているコードは変えない");
  ok(r.accountsText.includes("売上高,511,売上"), "名前が違うときは 3 つ目に会計ソフトの名前");
  ok(r.accountsText.includes("# 地代家賃,"), "見つからない科目は # の行で残す");
  eq(EP.parseCodeTable(r.accountsText).errors, [], "作った文はそのまま保存できる (# の行は読まない)");
  eq(EP.parseCodeTable(r.accountsText).map.has("地代家賃"), false, "見つからない科目はコードなし");
  ok(r.departmentsText.includes("中央店,20") && r.departmentsText.startsWith("合志店,1"), "部門も足す (今の部門コードは変えない)");
  const again = M.mergeEpsonMaster({ accountsText: r.accountsText, departmentsText: r.departmentsText }, master, { accounts: ["現金", "普通預金", "売上高", "地代家賃"], departments: ["合志店", "中央店"] });
  eq(again.accountsText.split("\n").filter((l) => l.includes("地代家賃")).length, 1, "2 回読み込んでも # の行は重ならない");
  eq(M.matchMasterName("小口現金", master.accounts), undefined, "小口現金を現金に当てない (一覧の名前が短いときは決めない)");
  // 記入用の一覧 → 記入して読み込む
  const sheet = M.epsonCodeSheet(EP.epsonSettingsFromText("現金,111", ""), { accounts: ["現金", "地代家賃"], departments: ["合志店"] });
  eq(sheet[0], ["区分", "システムの名前", "コード", "エプソンの名前"], "記入用の一覧の見出し");
  sheet[2][2] = "821"; sheet[3][2] = "1";
  const filled = M.readEpsonMasterTables([sheet]);
  eq([M.matchMasterName("地代家賃", filled.accounts)?.code, M.matchDepartment("合志店", filled.departments)?.code], ["821", "1"], "記入した一覧を読み込むと、そのコードが入る");
}

summary();
