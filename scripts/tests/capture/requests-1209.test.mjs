/**
 * お客様のご要望 2026-12-09 (②〜⑦) のテスト
 *   node scripts/tests/capture/requests-1209.test.mjs   (npm run test:capture)
 * ⑤ 手書き見積書の 2 パターン (src/lib/quote-patterns.ts・quote-split.ts・ocr.ts の pattern)
 * ④ 材料発注の画面の原本・図面 (src/lib/material-orders/print-sheet.ts の caseFiles)
 * ⑥ 図面の番号 (src/lib/annotate-numbers.ts)
 * ⑦ 会議の URL (src/lib/meeting-url.ts)
 * ② 店舗あての依頼 (src/lib/inquiry-requests.ts の createInquiryRequest)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-1209-"));
for (const k of Object.keys(process.env)) if (/^(OPENAI_|ANTHROPIC_|AI_)/.test(k)) delete process.env[k];
Object.assign(process.env, { DATA_BACKEND: "json", DATA_FILE_NAME: "requests-1209-test-db.json", DB_SNAPSHOT: "off", ICHIJOYA_DATA_DB: "off", CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"), TZ: "Asia/Tokyo" });
process.chdir(work);
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, moduleCache: true });
const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
let failCount = 0;
const ok = (cond, label) => {
  if (cond) pass++;
  else {
    failCount++;
    console.error("  ✗", label);
  }
};
const eq = (a, b, label) => ok(JSON.stringify(a) === JSON.stringify(b), `${label}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);

const { quotePatterns, lineAmount, patternText } = await imp("lib/quote-patterns.ts");
const { quoteSplitPlan, applyQuoteSplit, sameSheetQuotes } = await imp("lib/quote-split.ts");
const { normalizeExtracted } = await imp("lib/ai/ocr.ts");
const { caseFiles, caseFileLabel } = await imp("lib/material-orders/print-sheet.ts");
const { nextNumberOf, numberRadius, NUMBER_COLORS, NUMBER_SIZES } = await imp("lib/annotate-numbers.ts");
const { meetingLinks, meetingLinksOf, eventMeetingLinks } = await imp("lib/meeting-url.ts");
const { createInquiryRequest } = await imp("lib/inquiry-requests.ts");

/* ---------------- ⑤ パターン ---------------- */
// 高崎 様の見積書 (表替えの場合 430,000 円 / 新調の場合 670,000 円) と同じ並び (お名前・金額は架空の例と同じ形)
const L = (name, spec, qty, unitPrice, unit = "畳") => ({ name, spec, qty, unitPrice, amount: Math.round(qty * unitPrice), unit });
const sheet = [
  L("畳表替え", "さくら", 16, 19800),
  L("へり", "コンフォート102", 16, 1100),
  L("マイトスタット敷き込み", "防虫シート", 16, 2200),
  L("障子張替え", "ストライク 雲竜 幅広", 6, 8360, "枚"),
  L("障子張替え", "ストライク 雲竜 大", 4, 4400, "枚"),
  L("諸経費", "", 1, 3300, "式"),
  L("値引き", "", 1, -10660, "式"),
  L("畳新調", "さくら オールボード", 16, 35200),
  L("へり", "コンフォート102", 16, 1100),
  L("マイトスタット敷き込み", "防虫シート", 16, 2200),
  L("障子張替え", "ストライク 雲竜 幅広", 6, 8360, "枚"),
  L("障子張替え", "ストライク 雲竜 大", 4, 4400, "枚"),
  L("値引き", "", 1, -17060, "式"),
  L("諸経費", "", 1, 3300, "式"),
];
{
  const r = quotePatterns(sheet, { written: [670000] });
  eq(r.patterns.length, 2, "⑤ 並びから 2 パターン");
  ok(r.auto, "⑤ 並びからの推定は auto");
  eq(r.patterns.map((p) => p.total), [430000, 670000], "⑤ パターンごとの合計 (足し合わせない)");
  eq(r.patterns[0].indexes, [0, 1, 2, 3, 4, 5, 6], "⑤ パターン1 は値引きの行まで");
  eq(patternText(r.patterns[1]), "パターン2 (670,000円)", "⑤ 画面の文");
  // 書かれた合計がすべての行の合計と同じなら 1 つの見積
  eq(quotePatterns(sheet, { written: [1100000] }).patterns.length, 0, "⑤ 書かれた合計 = 全部の合計なら分けない");
  // 1 パターンだけの見積 (途中に処分費・値引きがあっても、同じ品名を繰り返さなければ分けない)
  const single = [L("畳表替え", "さくら", 6, 19800), L("古畳 処分費", "", 6, 1100), L("値引き", "", 1, -5000, "式"), L("襖張替え", "しずか", 4, 5500, "枚"), L("障子張替え", "", 2, 4400, "枚")];
  eq(quotePatterns(single).patterns.length, 0, "⑤ 別の工事を続けて書いただけは分けない");
  eq(quotePatterns(sheet.slice(0, 7)).patterns.length, 0, "⑤ 1 パターンだけ");
  // AI がパターンの名前を書いたとき (名前のない行は直前の行のパターン)
  const labeled = [{ ...sheet[0], pattern: "A案" }, sheet[1], { ...sheet[7], pattern: "B" }, { ...sheet[8], pattern: "Ｂ案" }, { ...sheet[13], pattern: "" }];
  const lb = quotePatterns(labeled);
  ok(!lb.auto && lb.patterns.length === 2, "⑤ AI のパターンの名前で分ける");
  eq(lb.patterns.map((p) => p.indexes), [[0, 1], [2, 3, 4]], "⑤ 名前のない行は直前のパターン・Ｂ案 = B");
  eq(lineAmount({ qty: 2, unitPrice: 1000 }), 2000, "⑤ 金額のない行は数量 × 単価");
  // 読み取りの pattern を残す
  const { extracted } = normalizeExtracted("handwritten_quote", { items: [{ name: "畳表替え", qty: 6, unitPrice: 1000, amount: 6000, pattern: "A" }, { name: "畳新調", qty: 6, unitPrice: 2000, amount: 12000, pattern: "" }] }, []);
  eq(extracted.items.map((i) => i.pattern), ["A", undefined], "⑤ OCR の明細に pattern を残す");
}

// 登録済みの合算した見積を分ける
{
  const items = sheet.map((x, i) => ({ id: `it${i}`, ...x, spec: x.spec || undefined }));
  const db = {
    quotes: [{ id: "q_1", number: "Q-2026-0164", version: 1, customerId: "c_1", inquiryId: "inq_1", storeId: "tamana", title: "畳表替え・新調、障子張替え", category: "tatami", items, subtotal: 1100000, discount: 0, tax: 100000, total: 1100000, status: "sent", validUntil: "2026-12-31", createdBy: "u_a", source: "ocr", documentId: "doc_1", taxIncluded: true, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z" }],
    orders: [],
    approvals: [],
    documents: [{ id: "doc_1", kind: "handwritten_quote", status: "confirmed", linkedType: "quote", linkedId: "q_1", extracted: { subtotal: 670000, items: sheet } }],
    auditLogs: [],
    attachments: [],
  };
  const q = db.quotes[0];
  const plan = quoteSplitPlan(db, q);
  ok(!plan.blocker && plan.split.patterns.length === 2, `⑤ 合算した見積は分けられる (${plan.blocker ?? ""})`);
  const r = applyQuoteSplit(db, { id: "u_b" }, q);
  ok(!r.error && r.created.length === 1, "⑤ 新しい見積 1 件");
  eq([q.total, r.created[0].total], [430000, 670000], "⑤ 分けたあとの合計");
  eq([q.version, q.revisions?.length, q.revisions?.[0]?.total], [2, 1, 1100000], "⑤ 元の見積は版を上げて分ける前を残す");
  eq([r.created[0].number, r.created[0].status, r.created[0].inquiryId, r.created[0].documentId], ["Q-2026-0165", "sent", "inq_1", "doc_1"], "⑤ 新しい見積は同じ案件・同じ状態・番号は次");
  ok(r.created[0].taxIncluded === true && r.created[0].tax === Math.floor(670000 - 670000 / 1.1), "⑤ 内税の消費税");
  eq(db.documents[0].extracted._patternQuotes, { 1: "q_1", 2: r.created[0].id }, "⑤ 取込書類にパターンと見積を残す");
  eq(sameSheetQuotes(db, q).map((x) => x.id), [r.created[0].id], "⑤ 同じ用紙の別パターン");
  ok(db.auditLogs.length === 2, "⑤ 変更履歴 2 件");
  ok(quoteSplitPlan(db, q).split.patterns.length < 2, "⑤ 分けたあとは分けない");
  // 受注にした見積は分けない
  const q2 = { ...structuredClone(db.quotes[0]), id: "q_9", items, total: 1100000, discount: 0 };
  const db2 = { ...db, quotes: [q2], orders: [{ id: "o_1", quoteId: "q_9", status: "confirmed" }], documents: [] };
  ok(quoteSplitPlan(db2, q2).blocker === "受注にした見積は分けられません。", "⑤ 受注にした見積は分けない");
}

/* ---------------- ④ 材料発注の原本・図面 ---------------- */
{
  const att = (id, parentType, parentId, storageKey, extra = {}) => ({ id, parentType, parentId, storageKey, storeId: "koshi", kind: "photo", fileName: `${id}.jpg`, contentType: "image/jpeg", size: 1, uploadedBy: "u", uploadedAt: "2026-12-01T00:00:00Z", ...extra });
  const db = {
    quotes: [{ id: "q_1", documentId: "doc_1", inquiryId: "inq_1" }, { id: "q_2", documentId: "doc_1" }],
    attachments: [
      att("a_orig", "quote", "q_1", "document/2026-12/a_orig.jpg"), // 見積を登録して見積に付け替わった原本
      att("a_plan", "quote", "q_1", "quote/2026-12/a_plan.jpg", { category: "site_plan" }),
      att("a_free", "order", "o_1", "order/2026-12/a_free.jpg"), // 種類を選ばずに登録した写真
      att("a_mark", "quote", "q_1", "quote/2026-12/a_mark.jpg", { derivedFrom: "a_plan" }),
      att("a_before", "order", "o_1", "order/2026-12/a_before.jpg", { category: "before" }),
      att("a_inq", "inquiry", "inq_1", "inquiry/2026-12/a_inq.jpg", { category: "measure" }),
      att("a_memo", "inquiry", "inq_1", "document/2026-12/a_memo.jpg"), // 受付メモ (問い合わせの原本) は見積の原本ではない
    ],
  };
  const r = caseFiles(db, db.quotes[0], { id: "o_1" });
  eq(r.originals.map((a) => a.id), ["a_orig"], "④ 見積に付け替わった手書き見積書の原本");
  eq(r.drawings.map((a) => a.id).sort(), ["a_free", "a_inq", "a_mark", "a_plan"], "④ 図面・採寸図・種類なしの写真・書き込み (施工前は除く)");
  eq(caseFiles(db, db.quotes[1], undefined).originals.map((a) => a.id), ["a_orig"], "④ 同じ用紙の別パターンの見積も同じ原本");
  eq([caseFileLabel(db.attachments[1]), caseFileLabel(db.attachments[2]), caseFileLabel(db.attachments[3])], ["現場図面", "写真", "書き込み"], "④ ボタンの名前");
}

/* ---------------- ⑥ 図面の番号 ---------------- */
{
  eq(NUMBER_COLORS.map((c) => c.label), ["赤", "青", "緑"], "⑥ 番号の色は赤・青・緑");
  const red = NUMBER_COLORS[0].id;
  const blue = NUMBER_COLORS[1].id;
  const ops = [{ kind: "number", color: red }, { kind: "number", color: red }, { kind: "line", color: blue }, { kind: "number", color: blue }];
  eq([nextNumberOf(ops, red), nextNumberOf(ops, blue), nextNumberOf(ops, NUMBER_COLORS[2].id)], [3, 2, 1], "⑥ 色ごとに 1 から");
  eq(NUMBER_SIZES.map((z) => z.label), ["小", "中", "大", "特大"], "⑥ 数字の大きさ");
  ok(numberRadius(2400, "s") < numberRadius(2400, "m") && numberRadius(2400, "l") < numberRadius(2400, "xl"), "⑥ 大きさの順");
  ok(numberRadius(200, "s") === 10, "⑥ 小さすぎない");
}

/* ---------------- ⑦ 会議の URL ---------------- */
{
  const zoom = "https://us05web.zoom.us/j/84411964995?pwd=abcDEF.1";
  eq(meetingLinks(`予定表の「光子」の欄\r\n${zoom}`), [{ url: zoom, service: "Zoom" }], "⑦ メモの Zoom の URL");
  eq(meetingLinks("https://meet.google.com/abc-defg-hij 参加は8時").map((l) => l.service), ["Google Meet"], "⑦ Google Meet");
  eq(meetingLinks("https://example.com/page と javascript:alert(1)"), [], "⑦ 会議でない URL・javascript は出さない");
  const ev = (id, store, extra = {}) => ({ id, date: "2026-12-08", startTime: "08:00", kind: "meeting", title: "ズーム", storeId: store, ...extra });
  const day = [ev("e_hq", "hq", { memo: `予定表の「光子」の欄\n${zoom}` }), ev("e_koshi", "koshi"), ev("e_other", "chuo", { startTime: "13:00" }), { ...ev("e_pick", "koshi"), kind: "pickup", title: "（植木）田中" }];
  eq(meetingLinksOf(day[0], day).links.length, 1, "⑦ URL のある予定");
  const shared = meetingLinksOf(day[1], day);
  ok(shared.links[0]?.url === zoom && shared.from === "e_hq", "⑦ 移行した店舗の会議の予定は同じ時刻の会議の URL");
  eq(meetingLinksOf(day[2], day).links, [], "⑦ 時刻が違う会議には使わない");
  eq(meetingLinksOf(day[3], day).links, [], "⑦ 会議でない予定には使わない");
  eq(eventMeetingLinks({ memo: undefined, location: zoom }).length, 1, "⑦ 場所に書いた URL も");
}

/* ---------------- ② 店舗あての依頼 ---------------- */
{
  const users = [
    { id: "u_m", name: "店長", role: "store_manager", storeId: "tamana", active: true },
    { id: "u_s", name: "スタッフ", role: "store_staff", storeId: "tamana", active: true },
    { id: "u_h", name: "本部", role: "hq_staff", storeId: "hq", active: true },
  ];
  const db = { users, stores: [{ id: "tamana", name: "玉名店", managerUserId: "u_m" }], customers: [], threads: [], messages: [], auditLogs: [] };
  const inquiry = { id: "inq_1", number: "INQ-2026-0001", summary: "網戸3枚", contactName: "山田", storeId: "tamana" };
  const toStore = createInquiryRequest(db, { inquiry, requestedBy: "u_h", storeId: "tamana", purpose: "contact", note: "折返し" });
  eq([toStore.assigneeStoreId, toStore.assigneeIds], ["tamana", ["u_m", "u_s"]], "② 店舗あて = 店長・スタッフ全員");
  const toPerson = createInquiryRequest(db, { inquiry, requestedBy: "u_h", storeId: "tamana", assignee: users[0], purpose: "contact", note: "折返し" });
  eq([toPerson.assigneeStoreId, toPerson.assigneeIds], [undefined, ["u_m"]], "② 担当者だけ");
  // 問合せ登録の画面が依頼先を送る (actions/reception.ts の handoffTo)
  const src = fs.readFileSync(path.join(root, "src/lib/actions/reception.ts"), "utf8");
  ok(/str\(formData, "handoffTo"\) === "store"/.test(src) && /assignee: toStore \? undefined : assignee/.test(src), "② 問合せ登録の引き継ぎは店舗あてにできる");
  const ui = fs.readFileSync(path.join(root, "src/components/reception/ReceptionReview.tsx"), "utf8");
  ok(/name="handoffTo" value="store"/.test(ui) && /assigneePicked !== null \|\| \(ownerOf && assignee === ownerOf\) \? "person" : "store"/.test(ui), "② 担当者を手で選んでいなければ店舗が初期値");
}

console.log(`requests-1209: ${pass} passed, ${failCount} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (failCount) process.exit(1);
