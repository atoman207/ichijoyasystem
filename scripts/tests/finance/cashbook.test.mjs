/**
 * 現金出納帳の勘定科目・摘要のマスターと金種表 (お客様のご要望 2026-12-01「■2 現金出納帳」) のテスト
 *   node scripts/tests/finance/cashbook.test.mjs   (npm run test:finance)
 * 科目を選ぶと摘要の候補が出る・マスターの登録 / 追加 / 変更 / 削除・既定の科目は名前を変えない・会計データの仕訳・
 * 金種表の並び (2,000円札は一番右下)・一致 / 不一致の判定・日ごとの帳簿の残高
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import path from "node:path";
import { createJiti } from "jiti";

process.env.TZ = "Asia/Tokyo";
const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, moduleCache: true });
const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
const fails = [];
const ok = (cond, msg) => (cond ? (pass++, console.log("  ✓", msg)) : (fails.push(msg), console.log("  ✗", msg)));
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}${JSON.stringify(a) === JSON.stringify(b) ? "" : ` (実際: ${JSON.stringify(a)} / 期待: ${JSON.stringify(b)})`}`);

const CA = await imp("lib/cash-accounts.ts");
const CC = await imp("lib/cash-count.ts");
const AC = await imp("lib/accounting.ts");
const { TABLES } = await imp("lib/db/schema.ts");
const K = await imp("lib/constants.ts");

console.log("\n■ 1. 既定のマスター");
const def = CA.defaultCashAccounts();
ok(def.in[0].name === "小口現金補充", "入金の科目の先頭は小口現金補充 (以前の画面の初期値と同じ)");
ok(K.CASH_IN_ACCOUNTS.every((n) => def.in.some((a) => a.name === n && a.builtin)), "入金の既定の科目がすべてある");
ok([...K.CASH_OUT_ACCOUNTS, ...K.EXPENSE_ACCOUNTS].every((n) => def.out.some((a) => a.name === n && a.builtin)), "出金の既定の科目 (経費の科目を含む) がすべてある");
ok(def.out.find((a) => a.name === "車両費 (ガソリン代)").descriptions.includes("ガソリン代"), "科目ごとの摘要の候補がある");
eq(CA.cashAccountsOf([]).in.map((a) => a.name), def.in.map((a) => a.name), "設定がなければ既定");

console.log("\n■ 2. マスターの保存 (追加・変更・削除・表示しない・並び)");
let n = 0;
const newId = () => `acc_test${String(++n).padStart(4, "0")}`;
const input = {
  in: [{ id: "new_1", name: "前受金 (商品券の販売)", descriptions: ["自社商品券の販売", " 自社商品券の販売 ", "", "店頭で販売"] }, ...def.in],
  out: def.out.map((a) => (a.name === "消耗品費" ? { ...a, descriptions: ["コピー用紙", "ゴミ袋"] } : a.name === "新聞図書費" ? { ...a, hidden: true } : a)).concat([{ id: "new_2", name: "研修費", descriptions: ["講習会の参加費"] }]),
};
const saved = CA.cleanCashAccounts(input, { newId, prev: def });
eq(saved.errors, [], "エラーなし");
const m = saved.master;
ok(m.in[0].name === "前受金 (商品券の販売)" && /^acc_test/.test(m.in[0].id) && !m.in[0].builtin, "追加した科目に ID を付ける (画面の仮の ID は使わない)");
eq(m.in[0].descriptions, ["自社商品券の販売", "店頭で販売"], "摘要は空白をそろえ、空・重複を除く");
eq(m.out.find((a) => a.name === "消耗品費").descriptions, ["コピー用紙", "ゴミ袋"], "既定の科目の摘要を変えられる");
ok(m.out.find((a) => a.name === "新聞図書費").hidden === true, "既定の科目を「記帳で選べる」から外せる");
eq(m.known, { in: ["前受金 (商品券の販売)"], out: ["研修費"] }, "追加した科目の名前を覚える (会計データ用)");

// 既定の科目の名前は変えない・消さない
const renamed = CA.cleanCashAccounts({ in: m.in.map((a) => (a.name === "銀行引出" ? { ...a, name: "銀行からの引出し" } : a)).filter((a) => a.name !== "雑収入"), out: m.out }, { newId, prev: m }).master;
ok(renamed.in.some((a) => a.name === "銀行引出") && !renamed.in.some((a) => a.name === "銀行からの引出し"), "既定の科目の名前は変わらない");
ok(renamed.in.some((a) => a.name === "雑収入" && a.builtin), "既定の科目は消しても末尾に戻る");

// 追加した科目は名前を変えられ、消せる。前の名前は会計データのために残る
const id1 = m.in[0].id;
const renamed2 = CA.cleanCashAccounts({ in: m.in.map((a) => (a.id === id1 ? { ...a, name: "前受金" } : a)), out: m.out.filter((a) => a.name !== "研修費") }, { newId, prev: m }).master;
ok(renamed2.in.find((a) => a.id === id1).name === "前受金", "追加した科目の名前を変えられる");
ok(!renamed2.out.some((a) => a.name === "研修費"), "追加した科目を削除できる");
eq(renamed2.known, { in: ["前受金 (商品券の販売)", "前受金"], out: ["研修費"] }, "以前の名前・削除した科目の名前も残る");
ok(CA.describeMasterChange(m, renamed2).some((l) => l.includes("「前受金 (商品券の販売)」→「前受金」")) && CA.describeMasterChange(m, renamed2).some((l) => l.includes("「研修費」を削除")), "変更履歴の要約");
eq(CA.describeMasterChange(m, m), [], "変更がなければ要約なし");

// 名前の重複・既定の科目と同じ名前は断る
eq(CA.cleanCashAccounts({ in: [{ id: "x", name: "雑収入" }, ...def.in], out: def.out }, { newId }).errors.length, 1, "既定の科目と同じ名前の追加は断る");
eq(CA.cleanCashAccounts({ in: [...def.in, { id: "a", name: "預り金" }, { id: "b", name: "預り金" }], out: def.out }, { newId }).errors.length, 1, "同じ名前の科目が 2 つあれば断る");

console.log("\n■ 3. 記帳の選択肢と摘要の候補");
const choicesOut = CA.accountChoices(m, "out");
ok(!choicesOut.some((a) => a.name === "新聞図書費"), "表示しない科目は選択肢に出ない");
ok(CA.accountChoices(m, "out", "新聞図書費")[0].name === "新聞図書費", "修正する行の科目は表示しない科目でも選べる");
ok(CA.isSelectableAccount(m, "out", "研修費") && !CA.isSelectableAccount(m, "out", "新聞図書費") && CA.isSelectableAccount(m, "out", "新聞図書費", "新聞図書費"), "選べる科目の判定 (サーバーの確かめ)");
ok(!CA.isSelectableAccount(m, "in", "研修費"), "出金の科目は入金では選べない");
const entries = [
  { storeId: "koshi", direction: "out", account: "消耗品費", description: "コピー用紙", source: "manual", date: "2031-12-01", createdAt: "2031-12-01T01:00:00Z" },
  { storeId: "koshi", direction: "out", account: "消耗品費", description: "電池", source: "manual", date: "2031-12-03", createdAt: "2031-12-03T01:00:00Z" },
  { storeId: "koshi", direction: "out", account: "消耗品費", description: "電池", source: "manual", date: "2031-12-02", createdAt: "2031-12-02T01:00:00Z" },
  { storeId: "koshi", direction: "out", account: "消耗品費", description: "蛍光灯", source: "expense", date: "2031-12-04", createdAt: "2031-12-04T01:00:00Z" },
  { storeId: "chuo", direction: "out", account: "消耗品費", description: "ほかの店舗の摘要", source: "manual", date: "2031-12-05", createdAt: "2031-12-05T01:00:00Z" },
];
eq(CA.recentDescriptions(entries, "koshi", "out", m), { 消耗品費: ["電池"] }, "最近の摘要: この店舗の手入力の行だけ・マスターにあるものと重複は除く");

console.log("\n■ 4. 会計データの仕訳");
const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
db.stores = [{ id: "koshi", name: "合志店" }];
db.settings = [{ id: CA.CASH_ACCOUNTS_ID, value: renamed2 }];
const cash = (id, direction, account) => ({ id, number: id, storeId: "koshi", date: "2031-12-10", direction, amount: 1000, account, description: "", source: "manual", recordedBy: "u1", createdAt: "2031-12-10T00:00:00Z", updatedAt: "2031-12-10T00:00:00Z" });
db.cashEntries = [cash("c1", "in", "前受金"), cash("c2", "in", "前受金 (商品券の販売)"), cash("c3", "out", "研修費"), cash("c4", "out", "銀行預入"), cash("c5", "out", "消耗品費"), cash("c6", "in", "雑収入"), cash("c7", "out", "どこにもない科目")];
const rows = AC.buildJournal(db, { from: "2031-12-01", to: "2031-12-31", kinds: ["cash"] });
const by = Object.fromEntries(rows.map((r) => [r.ref, [r.debit.account, r.credit.account]]));
const s = AC.accountingSettings(db);
eq(by.c1, [s.cash, "前受金"], "追加した入金の科目は貸方に科目名");
eq(by.c2, [s.cash, "前受金 (商品券の販売)"], "名前を変える前の行も科目名のまま");
eq(by.c3, ["研修費", s.cash], "削除した出金の科目の行も借方に科目名");
eq(by.c4, [s.bank, s.cash], "既定の科目 (銀行預入) はこれまでどおり");
eq(by.c5, ["消耗品費", s.cash], "経費の科目はこれまでどおり");
eq(by.c6, [s.cash, s.miscIncome], "雑収入はこれまでどおり");
eq(by.c7, [s.suspenseOut, s.cash], "マスターにない科目はこれまでどおり仮払");

console.log("\n■ 5. 金種表");
eq([...CC.DENOMINATION_INPUT_ORDER].sort((a, b) => b - a), [...CC.DENOMINATIONS], "入力欄はすべての金種");
eq(CC.DENOMINATION_INPUT_ORDER.at(-1), 2000, "2,000円札は最後 (5 列でも 2 列でも一番右下)");
eq(CC.DENOMINATION_INPUT_ORDER.length % 5, 0, "5 列でちょうど埋まる (最後の欄が右端)");
eq(CC.DENOMINATION_INPUT_ORDER.length % 2, 0, "2 列でもちょうど埋まる");
eq([CC.countOf("１２"), CC.countOf("3枚"), CC.countOf("1,000"), CC.countOf("-2"), CC.countOf("abc"), CC.countOf("")], [12, 3, 1000, 0, 0, 0], "枚数の読み取り (全角・「枚」・カンマ)");
eq(CC.countVerdict(15000, 15000), { state: "match", diff: 0 }, "一致");
eq(CC.countVerdict(14000, 15000), { state: "short", diff: -1000 }, "現金が少ない");
eq(CC.countVerdict(15500, 15000), { state: "over", diff: 500 }, "現金が多い");
const deltas = [["2031-11-30", 10000], ["2031-12-01", 5000], ["2031-12-03", -2000]];
eq([CC.bookOn(deltas, "2031-11-29"), CC.bookOn(deltas, "2031-12-01"), CC.bookOn(deltas, "2031-12-02"), CC.bookOn(deltas, "2031-12-31")], [0, 15000, 15000, 13000], "数えた日までの帳簿の残高");
eq(CC.countTotal(CC.parseCounts((k) => ({ d10000: "1", d2000: "２", d1: "3枚" })[k] ?? "")), 14003, "保存の読み取りも同じ (2,000円札を含む)");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
