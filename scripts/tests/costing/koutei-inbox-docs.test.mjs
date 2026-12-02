/**
 * オプション機能「AI によるリフォーム見積の作成」の 工程表・届いた見積書・商品資料 のテスト
 *   node scripts/tests/costing/koutei-inbox-docs.test.mjs   (npm run test:costing に含む)
 * 1. 工程表: 休業日をよけた日程 (前の工程のあと・同じ日・待ち・開始日の指定)・予定表の区切り・お客様の書式 (18 日・同じ見出しの行)・区分の目安の案・AI の答えの直し
 * 2. 工程表の .xlsx (お客様の工程表と同じ並び)
 * 3. 画面の操作: 工程表を作る (AI なし) → 保存 → 受注で確定 → 予定表の予定・近隣挨拶文の工期 → 直して確定し直す
 * 4. 届いた見積書: 見積書のメール・LINE のファイルの見分け方・案件の候補 (番号・お名前・住所)・見る人・画面からの追加 → 案件に読み取る
 * 5. 商品資料: 品番のゆれ・メーカー・資料の種類・ページの写真と PDF・AI の答えの読み取り・社内のアドレスに繋がない・PDF の安全性・取り込み
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-koutei-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "koutei-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  MAP_RENDER_CACHE_DIR: path.join(work, "map-render"),
  SESSION_SECRET: "test-secret-for-koutei",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE|INBOUND_MAIL)/.test(k)) delete process.env[k];
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src/assets"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets/fonts"), path.join(work, "src/assets/fonts"));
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

const K = await imp("lib/costing/koutei.ts");
// 2031-12-01 は月曜。日曜と 12/03 (水) を休業日にする
const holidays = new Set(["2031-12-03"]);
const closed = (d) => holidays.has(d) || new Date(`${d}T00:00:00Z`).getUTCDay() === 0;
const T = (id, group, label, days, more = {}) => ({ id, group, label, days, mode: "after", ...more });

section("1. 工程表: 休業日をよけた日程・同じ日・待ち・開始日の指定");
{
  const st = {
    start: "2031-12-01",
    remarks: K.KOUTEI_REMARKS,
    tasks: [
      T("a", "解体工事", "解体・撤去", 2),
      T("b", "土間工事", "土間コンクリート", 2),
      T("c", "電気工事", "電気", 1, { mode: "with" }),
      T("d", "フェンス工事", "フェンス", 2, { lag: 2 }),
      T("e", "カーポート工事", "カーポート", 1, { ref: "b" }),
      T("f", "清掃", "", 1, { mode: "date", start: "2031-12-14" }),
    ],
  };
  const p = K.planKotei(st, closed);
  const by = Object.fromEntries(p.tasks.map((t) => [t.id, t]));
  eq(by.a.dates, ["2031-12-01", "2031-12-02"], "着工日から 2 日 (月・火)");
  eq(by.b.dates, ["2031-12-04", "2031-12-05"], "次の工程は休業日 (12/3) を飛ばして木・金");
  eq(by.c.dates, ["2031-12-04"], "「同じ日に始める」= 前の工程と同じ日");
  eq(by.d.dates, ["2031-12-09", "2031-12-10"], "待ち 2 日 (養生): 前の工程すべて (土間 12/5) のあと 12/6・12/8 をあけて 12/9 から (日曜は数えない)");
  eq(by.e.dates, ["2031-12-06"], "基準の工程を選ぶ (土間のあと)");
  eq(by.f.dates, ["2031-12-15"], "開始日を指定 (日曜なら次の作業日)");
  eq([p.start, p.end, p.workdays], ["2031-12-01", "2031-12-15", 8], "工期と作業日数 (休業日を除く・重なる日は 1 日)");
  const segs = K.eventSegments(K.planKotei({ ...st, tasks: [T("x", "内装工事", "床", 4)] }, closed));
  eq(segs.map((s) => [s.from, s.to]), [["2031-12-01", "2031-12-02"], ["2031-12-04", "2031-12-05"]], "予定表の予定は休業日で区切る (12/3 を挟む 4 日 → 2 つ)");
  const both = K.planKotei({ ...st, tasks: [T("y", "仮設", "足場", 3, { workOnClosed: true })] }, closed);
  eq(both.tasks[0].dates, ["2031-12-01", "2031-12-02", "2031-12-03"], "「休業日も作業する」の工程は休業日も数える");
  const bad = K.planKotei({ ...st, tasks: [T("p", "A", "", 1, { ref: "q" }), T("q", "B", "", 1)] }, closed);
  ok(bad.warnings.some((w) => w.includes("後ろ")), "後ろの工程を基準にしたら直前の工程にして知らせる");
}

section("1b. お客様の工程表の形 (18 日・同じ見出しは同じ行・重なれば次の行)");
{
  const st = {
    start: "2031-12-01",
    remarks: "",
    tasks: [T("k1", "ダイニングキッチン工事", "床・天井・壁", 2), T("k2", "ダイニングキッチン工事", "電気", 1, { mode: "with" }), T("k3", "ダイニングキッチン工事", "キッチン組", 1), T("k4", "玄関廊下工事", "床・壁", 20)],
  };
  const p = K.planKotei(st, closed);
  const pages = K.ganttPages(st, p, closed);
  ok(pages.length === 2 && pages[0].days.length === 18, `18 日ごとの枚 (${pages.length} 枚)`);
  eq(pages[0].days.slice(0, 3).map((d) => d.wd), ["月", "火", "水"], "曜日の行");
  ok(pages[0].days[2].closed && pages[0].days[6].closed, "休業日 (12/3・日曜) の印");
  const dk = pages[0].rows.filter((r) => r.group === "ダイニングキッチン工事");
  eq(dk.length, 2, "同じ見出しで日の重なる工程 (電気) は次の行");
  ok(dk[0].first && !dk[1].first, "見出しは 1 行目だけ");
  eq(dk[0].bars.map((b) => [b.label, b.col, b.span]), [["床・天井・壁", 0, 2], ["キッチン組", 3, 1]], "重ならない工程は同じ行に並ぶ (12/3 は休み)");
  const g = pages[0].rows.find((r) => r.group === "玄関廊下工事");
  ok(g.bars[0].cont === "right" && pages[1].rows.find((r) => r.group === "玄関廊下工事").bars[0].cont === "left", "次の枚に続く棒の印");
}

section("1c. 案: 区分ごとの目安 (AI なし)・AI の答えの直し");
{
  let n = 0;
  const nid = () => `t${++n}`;
  const items = [
    { id: "i1", name: "既存ブロック撤去", category: "demolition" },
    { id: "i2", name: "コンクリート土間", category: "earth" },
    { id: "i3", name: "片屋根カーポート", category: "product" },
    { id: "i4", name: "目隠しフェンス", category: "product" },
    { id: "i5", name: "諸経費", category: "overhead" },
  ];
  const d = K.ruleDraft(items, K.DEFAULT_KOUTEI_PRESETS, "2031-12-01", nid);
  eq(d.tasks.map((t) => t.group), ["解体・撤去工事", "土工事・土間工事", "商品の取付工事"], "区分の順 (解体 → 土間 → 商品)・諸経費は工程にしない");
  eq(d.tasks[2].lag, 3, "土間・コンクリートのあとは養生の日数をあける");
  eq(d.tasks[2].itemIds, ["i3", "i4"], "見積の項目をひも付ける");
  const ai = K.fromAiTasks([{ group: "解体工事", label: "撤去", days: 2.4, mode: "after", refIndex: null, lag: null, itemIds: ["i1", "zz"] }, { group: "土間工事", label: "", days: 99, mode: "with", refIndex: 5, lag: 3, itemIds: ["i2"] }], items, "2031-12-01", nid);
  eq(ai.state.tasks.map((t) => [t.days, t.mode, t.ref ?? null]), [[2, "after", null], [60, "with", null]], "日数は 1〜60 の整数・後ろの番号の基準は使わない");
  eq(ai.state.tasks[0].itemIds, ["i1"], "見積にない項目 ID は外す");
  ok(ai.warnings.some((w) => w.includes("片屋根カーポート")), "工程に入っていない見積の項目を知らせる (諸経費は除く)");
  const cl = K.cleanKotei({ start: "bad", tasks: [{ id: "a", group: "", days: "3", mode: "x", ref: "a" }, { id: "a" }] }, "2031-12-01");
  eq([cl.start, cl.tasks.length, cl.tasks[0].group, cl.tasks[0].days, cl.tasks[0].mode, cl.tasks[0].ref ?? null], ["2031-12-01", 1, "工事", 3, "after", null], "入力のそろえ方 (同じ ID・自分を基準・不正な値)");
}

section("2. 工程表の .xlsx (お客様の工程表と同じ並び)");
{
  const X = await imp("lib/costing/koutei-xlsx.ts");
  const R = await imp("lib/xlsx.ts");
  const st = { start: "2031-12-01", remarks: "※工程は多少変動の可能性有り", tasks: [T("a", "解体工事", "解体", 2), T("b", "土間工事", "土間", 3)] };
  const p = K.planKotei(st, closed);
  const buf = X.kouteiXlsx(K.ganttPages(st, p, closed), { customer: "見本", site: "合志市須屋1-2-3", orderNumber: "O-2031-0001", staff: "架空", remarks: st.remarks, company: "株式会社　一畳屋" });
  const sh = R.readXlsx(buf)[0];
  const cell = (r, c) => sh.rows.get(r)?.get(c) ?? "";
  eq([sh.name, cell(1, "A"), cell(2, "A"), cell(2, "D"), cell(3, "P")], ["工程表", "工　　　程　　　表", "見本様", "工事場所：合志市須屋1-2-3", "担当者　：　架空"], "1〜3 行目 (表題・お客様・工事場所・担当者)");
  eq([cell(4, "A"), cell(4, "B"), cell(4, "C"), cell(5, "B"), cell(5, "H")], ["工事", "12/1", "2", "月", "日"], "4・5 行目 = 日付・曜日 (B 列から 18 日)");
  eq([cell(6, "A"), cell(6, "B"), cell(7, "A"), cell(7, "E")], ["解体工事", "解体", "土間工事", "土間"], "6 行目から工程 (棒の文字は始まりの列)");
  ok(cell(24, "A") === "備考" && cell(24, "B").includes("変動"), "備考の欄");
  const styles = R.zipEntries(buf).get("xl/styles.xml").toString("utf8");
  ok(/patternType="solid"><fgColor rgb="FFDBEAFE"/.test(styles), "棒は塗りつぶし (xlsx-write の fill)");
}

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    const v = await fn();
    return { value: v };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), hash: u.hash };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const fd = (o) => {
  const f = new FormData();
  for (const [k2, v] of Object.entries(o)) f.set(k2, String(v));
  return f;
};
const staff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
const other = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId !== "koshi" && u.storeId !== "hq");
const admin = db().users.find((u) => u.active && u.role === "admin");
const cust = db().customers.find((c) => c.storeId === "koshi" && c.type !== "corporate" && c.address);

section("3. 画面の操作: 工程表を作る → 保存 → 受注で確定 → 予定表・近隣挨拶文 → 直して確定し直す");
{
  ok(staff && other && admin && cust, "サンプルデータ: 合志店の社員・ほかの店舗の社員・管理者・合志店のお客様");
  const AC = await imp("lib/actions/costing.ts");
  const A = await imp("lib/actions/koutei.ts");
  const KS = await imp("lib/costing/koutei-store.ts");
  const S = await imp("lib/costing/store.ts");
  const G = await imp("lib/greeting.ts");
  const made = await act(staff, () => AC.createCosting(fd({ customerId: cust.id, title: "外構工事 (工程表のテスト)" })));
  const cid = made.path?.split("/").pop();
  const items = [
    { id: "i1", category: "demolition", name: "既存ブロック撤去", qty: 1, unit: "式", lineIds: ["l1"], weight: "thin" },
    { id: "i2", category: "earth", name: "コンクリート土間", qty: 40, unit: "㎡", lineIds: ["l2"], weight: "thick" },
    { id: "i3", category: "product", name: "片屋根カーポート", qty: 1, unit: "基", lineIds: ["l3"], weight: "thin" },
  ];
  const lines = [
    { id: "l1", vendor: "解体", name: "既存ブロック撤去", amount: 80000 },
    { id: "l2", vendor: "外構", name: "コンクリート土間", amount: 600000, qty: 40, unit: "㎡" },
    { id: "l3", vendor: "外構", name: "片屋根カーポート", amount: 320000, maker: "LIXIL", partNo: "ＣＰ－１２３４ ＳＣ" },
  ];
  await act(staff, () => AC.saveCosting(cid, { lines, sources: [], items, basis: { kind: "margin", rate: 0.3 }, taxMode: "included" }, "保存"));
  const k = await act(staff, () => A.createKoutei(fd({ costingId: cid })));
  const kid = k.path?.split("/").pop();
  const sheet = KS.kouteiOf(db(), kid);
  ok(k.path?.startsWith("/quotes/koutei/") && sheet?.via === "rules" && sheet.state.tasks.length === 3, `計算の項目から工程表を作る (AI なし = 区分の目安。${k.msg ?? k.err})`);
  // ほかの店舗の社員も直せる (お客様の決定 2026-12-01: 全社員が全店舗の案件を扱える)。無効のアカウントは直せない
  const PERMS = await imp("lib/auth/permissions.ts");
  ok(PERMS.canEditCaseStore(other, staff.storeId) && !PERMS.canEditCaseStore({ ...other, active: false }, staff.storeId), "ほかの店舗の社員も工程表を直せる (無効のアカウントは不可)");
  const st = { ...sheet.state, start: "2031-12-01", tasks: sheet.state.tasks.map((t, i) => (i === 0 ? { ...t, days: 2 } : t)) };
  const saved = await act(staff, () => A.saveKoutei(kid, st, "着工日を 12/1 に", { site: "合志市須屋1-2-3" }));
  ok(saved.value?.ok && saved.value.data.versions.length === 2 && saved.value.data.site === "合志市須屋1-2-3", "保存 → 版が増える・工事場所");
  const noOrder = await act(staff, () => A.confirmKoutei(kid, fd({ orderId: "" })));
  ok(noOrder.err?.includes("受注"), "受注がないうちは確定できない");
  // 見積書に反映 → 受注にする (テストでは受注を直接足す)
  const rf = await act(staff, () => AC.reflectCosting(cid, fd({ title: "外構工事", intent: "save" })));
  const qid = rf.path?.split("/").pop();
  await store.mutate((d) => {
    const q = d.quotes.find((x) => x.id === qid);
    q.status = "accepted";
    d.orders.push({ id: "o_koutei_test", number: "O-2031-9001", quoteId: qid, customerId: cust.id, storeId: q.storeId, category: "reform", title: "外構工事", status: "scheduled", amount: q.total, createdBy: staff.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), contractDate: "2031-11-20", siteAddress: "合志市須屋1-2-3" });
  });
  await act(staff, () => A.saveKoutei(kid, { ...st }, "受注のあと", {}));
  const before = db().schedule.length;
  const cf = await act(staff, () => A.confirmKoutei(kid, fd({ orderId: "o_koutei_test" })));
  const evs = KS.kouteiEvents(db(), kid);
  const plan = KS.planOf(db(), KS.kouteiOf(db(), kid));
  const segs = K.eventSegments(plan);
  ok(cf.msg?.includes("確定") && evs.length === segs.length && db().schedule.length === before + segs.length, `確定 → 予定表に工程ごとの予定 (${evs.length} 件。${cf.msg ?? cf.err})`);
  ok(evs.every((e) => e.kind === "reform" && e.orderId === "o_koutei_test" && e.work && e.location === "合志市須屋1-2-3"), "予定 = 施工 (リフォーム)・受注・作業内容・現場の住所");
  const g = G.greetingDraft(db(), db().orders.find((o) => o.id === "o_koutei_test"), "2031-11-25", { name: "株式会社　テスト", postalCode: "", address: "", tel: "", services: "" });
  ok(g.dates.includes(`${Number(plan.start.slice(5, 7))}月${Number(plan.start.slice(8, 10))}日`) && g.lines.includes("解体"), `近隣挨拶文の工事予定日・内容になる (${g.dates})`);
  // 工程を 1 つ外して確定し直す → 予定を書き換え、なくなった工程の予定は消す
  const s2 = KS.kouteiOf(db(), kid).state;
  await act(staff, () => A.saveKoutei(kid, { ...s2, tasks: s2.tasks.slice(0, 2) }, "工程を減らす", {}));
  const cf2 = await act(staff, () => A.confirmKoutei(kid, fd({ orderId: "o_koutei_test" })));
  const evs2 = KS.kouteiEvents(db(), kid);
  ok(cf2.msg?.includes("削除") && evs2.length < evs.length && evs2.every((e) => evs.some((x) => x.id === e.id)), "確定し直す: 同じ予定を書き換え、外した工程の予定は消す");
  const del = await act(staff, () => A.deleteKoutei(kid));
  ok(del.path === `/quotes/costing/${cid}` && !KS.kouteiOf(db(), kid) && KS.kouteiEvents(db(), kid).length === evs2.length, "工程表を削除しても予定表の予定は残る");
  globalThis.__costingId = cid;
  globalThis.__quoteId = qid;
  void S;
}

section("4. 届いた見積書: 見分け方・案件の候補・見る人・画面から追加 → 案件に読み取る");
{
  const IB = await imp("lib/costing/inbox.ts");
  const sup = [{ email: "gaikou@example.jp" }];
  ok(IB.isQuoteMail({ subject: "御見積書の送付", fileNames: ["見積.pdf"] }, sup), "件名に「見積」+ PDF");
  ok(IB.isQuoteMail({ subject: "資料", text: "内訳を添付します", fileNames: ["a.jpg"] }, sup), "本文に「内訳」+ 写真");
  ok(IB.isQuoteMail({ subject: "ご連絡", fromAddress: "GAIKOU@example.jp", fileNames: ["001.pdf"] }, sup), "協力業者のアドレスからの PDF は言葉がなくても");
  ok(!IB.isQuoteMail({ subject: "御見積", fileNames: ["a.xlsx"] }, sup), "PDF・写真がなければ取り込まない");
  ok(!IB.isQuoteMail({ subject: "お見積りキャンペーン", fileNames: ["a.pdf"], bulk: true }, sup), "メールマガジンは取り込まない");
  ok(IB.isQuoteLineFile("御見積書_浜武様.pdf", { fromSupplier: false }) && !IB.isQuoteLineFile("LINE_123.jpg", { fromSupplier: false }) && IB.isQuoteLineFile("LINE_123.jpg", { fromSupplier: true }), "LINE: 業者からは写真も・ほかのグループは名前に「見積」のある PDF だけ");

  const d0 = db();
  const o = d0.orders.find((x) => x.id === "o_koutei_test");
  const c = d0.customers.find((x) => x.id === o.customerId);
  const today = "2031-11-25";
  const byNum = IB.inboxCandidates(d0, { text: `件名: ${o.number} 外構工事 御見積` }, today);
  ok(byNum[0]?.score >= 95 && byNum[0].reasons.some((r) => r.includes(o.number)), "本文の受注番号 → 有力な候補");
  const sur = c.name.split(/[\s　]+/)[0];
  const byName = IB.inboxCandidates(d0, { text: `${sur} 様邸 外構工事 内訳書 工事場所 合志市須屋1-2-3` }, today);
  const mine = byName.find((x) => d0.orders.some((oo) => oo.id === "o_koutei_test") && x.reasons.some((r) => r.includes("住所") || r.includes("名字") || r.includes("お名前")));
  ok(mine && mine.score >= 80, `名字 + 様邸 と 現場の住所 → 両方なら点数を足す (${mine?.score} · ${mine?.reasons.join("・")})`);
  const byAi = IB.inboxCandidates(d0, { text: "", siteAddress: "熊本県合志市須屋1-2-3" }, today);
  ok(byAi.some((x) => x.score >= 80), "AI が読んだ工事場所が案件の住所と同じ → 候補");
  ok(IB.inboxCandidates(d0, { text: "まったく関係のない文" }, today).length === 0, "手がかりがなければ候補なし");
  const hint = IB.inboxCandidates(d0, { text: "", caseHint: "o_koutei_test" }, today);
  ok(hint[0]?.score === 100, "LINE のグループ・FAX の案件番号の案件は 100");

  // 画面から追加 → 候補 → 案件に読み取る (AI なし = 読み取れない旨を残して計算を開く)
  const A = await imp("lib/actions/costing-inbox.ts");
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawText(`Mitsumori ${o.number}`, { x: 50, y: 780, size: 14, font: await pdf.embedFont(StandardFonts.Helvetica) });
  const bytes = Buffer.from(await pdf.save());
  const f = new FormData();
  f.append("files", new File([bytes], "mitsumori.pdf", { type: "application/pdf" }));
  f.set("from", "外構の業者");
  const up = await act(staff, () => A.uploadInboxFiles(f));
  const inId = (up.hash ?? "").replace("#", "");
  const item = IB.inboxItem(db(), inId);
  ok(item && item.via === "upload" && item.files.length === 1 && item.candidates[0]?.score >= 95, `画面から追加 → PDF の文字の受注番号で候補 (${up.msg ?? up.err})`);
  ok(IB.canSeeInboxItem(staff, db(), item) && IB.canSeeInboxItem(other, db(), item) && IB.canSeeInboxItem(admin, db(), item) && !IB.canSeeInboxItem({ ...other, active: false }, db(), item), "見る人: 全社員 (2026-12-01: 全社員が全店舗の案件の見積を作れる。無効のアカウントは見ない)");
  const evil = new FormData();
  evil.append("files", new File([Buffer.from("%PDF-1.4\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF")], "bad.pdf", { type: "application/pdf" }));
  const ev = await act(staff, () => A.uploadInboxFiles(evil));
  ok(ev.err?.includes("JavaScript"), "スクリプトの入った PDF は取り込まない");
  const as = await act(staff, () => A.assignInbox(inId, fd({ caseId: "o_koutei_test" })));
  const after = IB.inboxItem(db(), inId);
  ok(as.path === `/quotes/costing/${globalThis.__costingId}` && after.status === "assigned" && after.costingId === globalThis.__costingId, `案件の原価計算 (作成済み) に読み取る (${as.msg ?? as.err})`);
  const S = await imp("lib/costing/store.ts");
  const src = S.sheetOf(db(), globalThis.__costingId).state.sources.at(-1);
  ok(src && src.files[0].key.startsWith(`costing/${globalThis.__costingId}/`) && src.warnings.some((w) => w.includes("読み取れませんでした")), "ファイルは計算の場所に写す・AI なしは「読み取れませんでした」と残す");
  // 担当者の確かめ: 読み取れなかった見積 (合計を確かめられない) は、確かめるまで見積書に反映できない
  const RD = await imp("lib/costing/read.ts");
  const AC2 = await imp("lib/actions/costing.ts");
  ok(RD.sourceNeedsConfirm(src, S.sheetOf(db(), globalThis.__costingId).state.lines), "合計を確かめられない読み取りは「確かめが要る」");
  const blocked = await act(staff, () => AC2.reflectCosting(globalThis.__costingId, fd({ title: "外構工事", intent: "save" })));
  ok(blocked.err?.includes("確かめ"), `確かめていない読み取りがあると見積書に反映しない (${blocked.err})`);
  const cf = await act(staff, () => AC2.confirmCostingSource(globalThis.__costingId, src.id));
  const srcAfter = S.sheetOf(db(), globalThis.__costingId).state.sources.find((x) => x.id === src.id);
  ok(cf.value?.ok && srcAfter.confirmedAt && srcAfter.confirmedBy === staff.id && RD.unconfirmedSources(S.sheetOf(db(), globalThis.__costingId).state).length === 0, "「確かめました」を押すと、確かめた人と日時を残す");
  ok(S.sheetOf(db(), globalThis.__costingId).versions[0]?.note.includes("確かめました"), "確かめたことは版にも残る");
  const saveBack = await act(staff, () => AC2.saveCosting(globalThis.__costingId, { ...S.sheetOf(db(), globalThis.__costingId).state, sources: S.sheetOf(db(), globalThis.__costingId).state.sources.map((x) => ({ ...x, confirmedAt: undefined })) }, "画面から"));
  ok(saveBack.value?.ok && S.sheetOf(db(), globalThis.__costingId).state.sources.find((x) => x.id === src.id)?.confirmedAt, "確かめた記録は画面の保存では消せない (サーバーの記録を使う)");
  const okNow = await act(staff, () => AC2.reflectCosting(globalThis.__costingId, fd({ title: "外構工事", intent: "save", mode: "update" })));
  ok(!okNow.err?.includes("確かめ"), `確かめたあとは反映できる (${okNow.msg ?? okNow.err})`);
  ok((await imp("lib/auth/permissions.ts")).canUseCosting(other, staff.storeId), "ほかの店舗の社員も確かめられる (2026-12-01)");

  // 差出人の記録: 同じ差出人 (画面から追加の業者名) から次に届いた見積書は、前に読み取った案件を候補にする
  const p2 = await PDFDocument.create();
  p2.addPage([595, 842]).drawText("Mitsumori (no number)", { x: 50, y: 780, size: 14, font: await p2.embedFont(StandardFonts.Helvetica) });
  const f2 = new FormData();
  f2.append("files", new File([Buffer.from(await p2.save())], "scan_0002.pdf", { type: "application/pdf" }));
  f2.set("from", "外構の業者");
  const up2 = await act(staff, () => A.uploadInboxFiles(f2));
  const item2 = IB.inboxItem(db(), (up2.hash ?? "").replace("#", ""));
  const caseOf = (await imp("lib/case-group.ts")).buildCaseMap(db()).caseOf("o_koutei_test");
  ok(item2 && item2.senderKey === "n:外構の業者" && item2.candidates.some((x) => x.caseId === caseOf && x.reasons.some((r) => r.includes("同じ差出人"))), `番号・お名前がなくても、同じ差出人から前に届いた案件を候補にする (${JSON.stringify(item2?.candidates)})`);
  ok(IB.senderKeyOf({ supplierId: "sup_1", senderKey: "m:a@b.jp" }) === "s:sup_1" && IB.senderKeyOf({ senderKey: "m:a@b.jp" }) === "m:a@b.jp", "差出人の印: 協力業者の登録があればそれ・なければメールアドレスなど");
  ok(IB.isQuoteLineFile("scan_0001.pdf", { fromSupplier: false, siteGroup: true }) && !IB.isQuoteLineFile("IMG_0001.jpg", { fromSupplier: false, siteGroup: true }) && !IB.isQuoteLineFile("scan_0001.pdf", { fromSupplier: false }), "LINE: 案件にひも付けた現場のグループは名前に関わらず PDF (写真は除く)");
  ok(IB.hasQuoteWords("工事費内訳書") && IB.hasQuoteWords("御見積書") && !IB.hasQuoteWords("請求書"), "PDF の文字の「見積」「内訳」");

  // 1 つのファイルに別々の業者の見積書: 見積書ごとに分ける
  const CQ = await imp("lib/ai/contractor-quote.ts");
  const joined = CQ.joinQuotes([{ vendor: "外構の業者", lines: [{ name: "土間", amount: 100 }], subtotalExTax: 100 }, { vendor: "解体の業者", lines: [{ name: "解体", amount: 50 }], subtotalExTax: 50 }]);
  ok(RD.quotesOf(joined).length === 2 && RD.quotesOf(joined)[1].vendor === "解体の業者" && !("others" in RD.quotesOf(joined)[0]), "見積書ごとの読み取り → 1 つ目 + others");
  const AR = await imp("lib/costing/apply-read.ts");
  const before = S.sheetOf(db(), globalThis.__costingId).state.sources.length;
  await AR.appendRead(globalThis.__costingId, { data: joined, ai: "test", error: "" }, [{ name: "both.pdf", key: "x" }], staff.id);
  const st2 = S.sheetOf(db(), globalThis.__costingId).state;
  const added = st2.sources.slice(before);
  ok(added.length === 2 && added.every((x) => RD.sourceCheck(x, st2.lines).ok) && added[0].warnings.some((w) => w.includes("2 通")), "別々の業者の見積書は別々の「読み取った見積」に (それぞれの合計と照らし合わせ)");
  const wt = RD.normalizeContractorQuote({ vendor: "外構", taxBasis: "unknown", lines: [{ name: "土間", amount: 1200 }, { name: "諸経費", amount: 600 }], writtenTotal: 1800 }, { source: "sx", line: (i) => `lx${i}` }, { files: [], readAt: "2031-11-25T00:00:00Z", readBy: "u" });
  ok(wt.source.statedExTax === 1800 && RD.sourceCheck(wt.source, wt.lines).ok && wt.source.warnings.some((w) => w.includes("区別が書かれていません")), "税抜・税込の書かれていない合計: 明細の合計と同じなら税抜の合計として照らし合わせる");
  const wt2 = RD.normalizeContractorQuote({ vendor: "外構", taxBasis: "unknown", lines: [{ name: "土間", amount: 1200 }], writtenTotal: 1800 }, { source: "sy", line: (i) => `ly${i}` }, { files: [], readAt: "2031-11-25T00:00:00Z", readBy: "u" });
  ok(wt2.source.statedExTax === undefined && RD.sourceNeedsConfirm(wt2.source, wt2.lines), "合わなければ合計は決めず、確かめが要る");
  ok(RD.sourceNeedsConfirm(wt.source, wt.lines) && !RD.sourceNeedsConfirm({ ...wt.source, confirmedAt: "2031-11-25T01:00:00Z" }, wt.lines), "税抜・税込の書かれていない見積は、合計が合っていても「確かめました」まで反映しない (税込なら原価が 1 割多くなる)");
  const ex1 = RD.normalizeContractorQuote({ vendor: "解体", taxBasis: "excluded", lines: [{ name: "解体", amount: 1000 }], subtotalExTax: 1000, tax: 100, totalInclTax: 1100 }, { source: "sz", line: (i) => `lz${i}` }, { files: [], readAt: "2031-11-25T00:00:00Z", readBy: "u" });
  ok(!RD.sourceNeedsConfirm(ex1.source, ex1.lines), "税抜と書かれ、合計の合う見積は確かめなしで使える");
  const rc = IB.readCandidates(db(), { text: "", senderKey: undefined }, { vendor: "a", clientName: "", siteAddress: "", others: [{ vendor: "b", siteAddress: "熊本県合志市須屋1-2-3" }] }, today);
  ok(rc.some((x) => x.score >= 80), "2 通目の見積書の工事場所からも案件の候補を出す");

  const ig = await act(staff, () => A.setInboxIgnored(inId, fd({ ignore: "1", note: "重複" })));
  ok(IB.inboxItem(db(), inId).status === "ignored" && ig.msg, "対象外にする");
}

section("5. 商品資料: 品番・メーカー・ページの資料・AI の答え・安全な取得・取り込み");
{
  const P = await imp("lib/maker-docs/partno.ts");
  eq(P.partNoVariants("ＣＰ－１２３４ ＳＣ"), ["CP-1234 SC", "CP1234SC", "CP 1234 SC", "CP-1234", "CP1234"], "品番のゆれ (全角・ハイフン・空白・色の記号)");
  eq(P.findMaker("リクシル", P.DEFAULT_MAKERS)?.name, "LIXIL", "別名からメーカー");
  eq(P.findMaker("株式会社LIXIL", P.DEFAULT_MAKERS)?.domains, ["lixil.co.jp"], "株式会社つきでも");
  ok(P.hostIn("www.lixil.co.jp", ["lixil.co.jp"]) && P.hostIn("search.lixil.co.jp", ["lixil.co.jp"]) && !P.hostIn("lixil.co.jp.evil.com", ["lixil.co.jp"]), "公式サイトの判定 (サブドメインは可・似たドメインは不可)");
  eq([P.guessKind("カーポート 寸法図.pdf"), P.guessKind("施工説明書"), P.guessKind("x.jpg"), P.guessKind("総合カタログ.pdf")], ["drawing", "spec", "photo", "catalog"], "資料の種類の目安");
  const PG = await imp("lib/maker-docs/page.ts");
  const html = `<html><head><title>カーポートSC | LIXIL</title><meta property="og:image" content="/img/cp1234_main.jpg"></head><body>
    <img src="/common/logo.png" width="200"><img src="/img/CP-1234_side.jpg" alt="CP-1234 側面" width="600"><img src="/img/tiny.jpg" width="40">
    <a href="/pdf/CP1234_sunpo.pdf">寸法図 (PDF)</a><a href="https://cdn.example.com/cat.pdf">総合カタログ</a><a href="/page2.html">次へ</a></body></html>`;
  const as = PG.pageAssets(html, "https://www.lixil.co.jp/lineup/carport/sc/", ["CP-1234"]);
  ok(as.length === 4 && as[0].url.includes("CP1234_sunpo.pdf") && as[0].kind === "drawing", `ページの資料: 品番の入った寸法図が先 (${as.map((a) => a.kind).join("・")})`);
  ok(!as.some((a) => /logo|tiny/.test(a.url)) && as.some((a) => a.url === "https://www.lixil.co.jp/img/cp1234_main.jpg"), "ロゴ・小さな画像は除く・相対の URL を直す");
  eq(PG.pageTitle(html), "カーポートSC | LIXIL", "ページの名前");
  const SR = await imp("lib/maker-docs/search.ts");
  const parsed = SR.parseCandidates('見つかりました。\n```json\n[{"url":"https://www.lixil.co.jp/a","title":"商品","kind":"page","note":""},{"url":"javascript:alert(1)","title":"x"},{"url":"https://shop.example.com/b.pdf","title":"カタログ"}]\n```');
  eq(parsed.map((p) => p.url), ["https://www.lixil.co.jp/a", "https://shop.example.com/b.pdf"], "AI の答えの JSON (http(s) の URL だけ)");
  const merged = SR.mergeCandidates(parsed, [{ url: "https://www.lixil.co.jp/c.pdf", title: "仕様書" }, { url: "https://other.example.com/d", title: "他" }], P.findMaker("LIXIL", P.DEFAULT_MAKERS));
  eq(merged.map((m) => [m.host, m.official]), [["lixil.co.jp", true], ["lixil.co.jp", true], ["shop.example.com", false]], "公式サイトを先に・検索で見た公式のページも候補に");
  const F = await imp("lib/maker-docs/fetch.ts");
  for (const u of ["http://127.0.0.1/x.pdf", "http://10.0.0.5/", "http://localhost/", "ftp://example.com/a", "http://user:pw@example.com/", "http://example.com:8080/"]) {
    let msg = "";
    try {
      F.checkUrl(u);
    } catch (e) {
      msg = e.message;
    }
    ok(Boolean(msg), `繋がない URL: ${u} (${msg})`);
  }
  // 名前を引くと社内のアドレスになるホストも、接続の前に断る (このサーバーの中のテスト用のサーバー)
  let blocked = "";
  try {
    await F.safeFetch("http://localtest.me/", { maxBytes: 1000, timeoutMs: 5000 });
  } catch (e) {
    blocked = e.message;
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(blocked)) console.log("  - (名前を引けないため、名前が 127.0.0.1 を指すホストの確かめは省略)");
  else ok(blocked.includes("社内"), `名前が 127.0.0.1 を指すホストに繋がない (${blocked})`);
  eq(F.sniffDoc(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))?.type, "image/png", "中身から種類を決める (PNG)");
  ok(F.sniffDoc(Buffer.from("<html>")) === null, "HTML はファイルとして取り込まない");

  // ファイルから取り込む → 案件の資料 (受注) に登録・出典なし・提案資料に添える
  const A = await imp("lib/actions/maker-docs.ts");
  const MS = await imp("lib/maker-docs/store.ts");
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
  const f = new FormData();
  f.set("file", new File([png], "carport.png", { type: "image/png" }));
  f.set("maker", "LIXIL");
  f.set("partNo", "CP-1234");
  f.set("title", "カーポートの写真");
  const up = await act(staff, () => A.uploadMakerDoc(globalThis.__costingId, f));
  const docs = MS.makerDocsOf(db(), globalThis.__costingId).docs;
  const att = db().attachments.find((a) => a.id === docs[0]?.attachmentId);
  ok(up.value?.ok && docs.length === 1 && att && att.parentType === "order" && att.parentId === "o_koutei_test" && att.category === "doc", `取り込む → 案件 (受注) の資料に登録 (${up.value?.error ?? ""})`);
  ok(att.caption.includes("LIXIL") && att.caption.includes("取り込み") && docs[0].present === "unknown" && docs[0].sha256.length === 64, "説明に メーカー・取り込んだ日、利用条件 (未確認)・ハッシュを残す");
  const dup = await act(staff, () => A.uploadMakerDoc(globalThis.__costingId, f));
  ok(dup.value && !dup.value.ok && dup.value.error.includes("同じ資料"), "同じ資料は二重に取り込まない");
  const deny = await act(other, () => A.uploadMakerDoc(globalThis.__costingId, f));
  ok(deny.value && !deny.value.ok, "ほかの店舗の社員は取り込めない");
  const pr = await act(staff, () => A.updateMakerDoc(globalThis.__costingId, docs[0].id, { forProposal: true }));
  ok(pr.value?.ok && MS.proposalDocs(db(), [globalThis.__costingId]).length === 1, "提案資料に添える");
  const urlBad = await act(staff, () => A.importMakerDoc(globalThis.__costingId, { url: "http://192.168.1.1/a.pdf" }));
  ok(urlBad.value && !urlBad.value.ok && urlBad.value.error.includes("社内"), "社内のアドレスの URL は取り込まない");
  const noAi = await act(staff, () => A.searchMakerDocs(globalThis.__costingId, { maker: "LIXIL", partNo: "CP-1234" }));
  ok(noAi.value && !noAi.value.ok && noAi.value.error.includes("AI"), "AI がないときは検索できない旨 (URL・ファイルで取り込める)");
}

section("6. 届いた資料の振り分け・提案資料の PDF (見積書 + 工程表 + 商品資料)");
{
  const A = await imp("lib/actions/costing-inbox.ts");
  const IB = await imp("lib/costing/inbox.ts");
  const MS = await imp("lib/maker-docs/store.ts");
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const mk = async (t) => {
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]).drawText(t, { x: 50, y: 780, size: 14, font: await pdf.embedFont(StandardFonts.Helvetica) });
    return Buffer.from(await pdf.save());
  };
  // 見積書 + カタログ が一緒に届く → カタログを「商品資料・図面」にして案件に読み取る
  const f = new FormData();
  f.append("files", new File([await mk("Mitsumori 2")], "mitsumori2.pdf", { type: "application/pdf" }));
  f.append("files", new File([await mk("Catalog fence")], "fence-catalog.pdf", { type: "application/pdf" }));
  f.set("from", "フェンスの業者");
  const up = await act(staff, () => A.uploadInboxFiles(f));
  const inId = (up.hash ?? "").replace("#", "");
  const r1 = await act(staff, () => A.setInboxFileRole(inId, 1, "doc"));
  const it1 = IB.inboxItem(db(), inId);
  ok(r1.value?.ok && it1.files[1].role === "doc" && IB.quoteFilesOf(it1).length === 1 && IB.docFilesOf(it1).length === 1, `ファイルの扱いを「商品資料・図面」に (${r1.value?.error ?? ""})`);
  const deny = await act({ ...other, active: false }, () => A.setInboxFileRole(inId, 0, "doc"));
  ok(!deny.value?.ok, "見られない人は扱いを変えられない");
  const before = MS.makerDocsOf(db(), globalThis.__costingId).docs.length;
  const as = await act(staff, () => A.assignInbox(inId, fd({ caseId: "o_koutei_test" })));
  const docs = MS.makerDocsOf(db(), globalThis.__costingId).docs;
  const att = db().attachments.find((a) => a.id === docs[0]?.attachmentId);
  ok(as.msg?.includes("商品資料・図面 1 件") && docs.length === before + 1 && att?.category === "doc" && att.caption.includes("フェンスの業者") && IB.inboxItem(db(), inId).status === "assigned", `カタログは読み取らずに案件の資料に登録・見積書だけ読み取る (${as.msg ?? as.err})`);
  const S = await imp("lib/costing/store.ts");
  const srcs = S.sheetOf(db(), globalThis.__costingId).state.sources;
  ok(!srcs.some((x) => x.files.some((ff) => ff.name === "fence-catalog.pdf")), "カタログは「読み取った見積」に入らない");
  // 資料だけの受信
  const g = new FormData();
  g.append("files", new File([await mk("Drawing only")], "zumen.pdf", { type: "application/pdf" }));
  const up2 = await act(staff, () => A.uploadInboxFiles(g));
  const in2 = (up2.hash ?? "").replace("#", "");
  await act(staff, () => A.setInboxFileRole(in2, 0, "doc"));
  const noRead = await act(staff, () => A.aiReadInbox(in2));
  ok(noRead.err?.includes("見積書として読み取るファイルがありません"), "資料だけの受信は AI で読み取らない");
  const as2 = await act(staff, () => A.assignInbox(in2, fd({ caseId: "o_koutei_test" })));
  ok(as2.path === `/quotes/costing/${globalThis.__costingId}` && as2.hash === "#maker-docs" && IB.inboxItem(db(), in2).status === "assigned" && MS.makerDocsOf(db(), globalThis.__costingId).docs.length === before + 2, `資料だけ → 案件の資料に登録して商品資料の欄へ (${as2.msg ?? as2.err})`);

  // 提案資料の PDF
  const P = await imp("lib/proposal.ts");
  const key = P.proposalKey("q_1", { kouteiId: "kt_1", docIds: ["md_a", "md_b"] });
  eq(P.parseProposalKey(key), { quoteId: "q_1", choice: { kouteiId: "kt_1", docIds: ["md_a", "md_b"] } }, "リンクの ID: 見積・工程表・資料を 1 つの文字に");
  eq(P.parseProposalKey(P.proposalKey("q_1", { docIds: [] })), { quoteId: "q_1", choice: { docIds: [] } }, "工程表なし・資料なし");
  const KP = await imp("lib/pdf/koutei.ts");
  const st = { start: "2031-12-01", remarks: K.KOUTEI_REMARKS, tasks: [T("a", "解体工事", "解体・撤去", 2), T("b", "土間工事", "土間コンクリート", 3), T("c", "フェンス工事", "フェンス設置", 25)] };
  const pages = K.ganttPages(st, K.planKotei(st, closed), closed);
  const kb = await KP.renderKouteiPdf(pages, { customer: "見本", site: "熊本県合志市須屋1-2-3", staff: "担当", remarks: st.remarks, company: "株式会社　一畳屋" });
  const kd = await PDFDocument.load(kb);
  ok(pages.length >= 2 && kd.getPageCount() === pages.length, `工程表の PDF: 18 日ごとに 1 ページ (${kd.getPageCount()} ページ)`);
  const sheet = S.sheetOf(db(), globalThis.__costingId);
  const q = db().quotes.find((x) => x.id === sheet.quoteId) ?? db().quotes.find((x) => S.sheetsForQuote(db(), x.id).length);
  if (q) {
    const opts = P.proposalOptions(db(), q, staff);
    const all = await P.buildProposalPdf(db(), q, { kouteiId: opts.kouteis[0]?.id, docIds: opts.docs.map((d) => d.id) }, staff);
    const only = await P.buildProposalPdf(db(), q, { docIds: [] }, staff);
    const n = async (b) => (await PDFDocument.load(b.bytes)).getPageCount();
    ok(!("error" in all) && !("error" in only) && all.parts[0] === "見積書" && (await n(all)) > (await n(only)) && all.parts.some((x) => x.startsWith("商品資料")), `提案資料: 見積書 + ${all.parts.slice(1).join("・")} (${await n(all)} ページ / 見積書だけ ${await n(only)} ページ)`);
    const none = await P.buildProposalPdf(db(), q, { kouteiId: "kt_none", docIds: ["md_none"] }, staff);
    ok(!("error" in none) && (await n(none)) === (await n(only)), "選べない工程表・資料の ID は入らない (リンクを書き換えても増えない)");
  } else ok(false, "提案資料の見積が見つからない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
