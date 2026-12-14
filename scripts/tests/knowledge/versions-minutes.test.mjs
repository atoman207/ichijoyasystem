/**
 * 社内資料の版の履歴・マニュアル・覚書・議事録のテスト (2026-12-11)
 *   node scripts/tests/knowledge/versions-minutes.test.mjs   (npm run test:knowledge)
 * 1. 版の履歴: 保存のたびに前の内容を残す・同じ内容は残さない・50 版まで・戻す・違い
 * 2. 資料庫から登録した資料を画面で直す → 資料を読み直しても上書き・削除しない・「資料の内容に戻す」
 * 3. 資料を選んで登録 (data-fix の knowledge-promote): 扱いに関係なく登録・節の名前で選ぶ・分類と見られる人・確認 → apply=1・何度でも同じ
 * 4. 以前の議事録の取り込み: 見出しの会議ごと・まとめの形 (日付：)・続きの部分・書き方の注意は取り込まない
 * 5. 探す: 議事録の一覧 (年・種類・言葉・該当箇所)・マニュアルの目次と検索・色を付ける
 * 6. 議事録の画面の操作 (作る・直す・部分の増減・削除・取り込み)
 * 7. 権限・権限一覧・AI の SQL の範囲
 * データはすべて架空 (一時フォルダーの JSON と資料庫)。外部には接続しない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-knowledge-1211-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "knowledge-1211-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  ICHIJOYA_MATERIALS_DB_PATH: path.join(work, "materials.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-1211",
  APP_BASE_URL: "https://example.test",
  AI_VOICE: "off",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|WEB_PUSH|VAPID|PUSH_)/.test(k)) delete process.env[k];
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

const V = await imp("lib/knowledge-versions.ts");
const MN = await imp("lib/minutes.ts");
const KM = await imp("lib/knowledge-manual.ts");
const TF = await imp("lib/text-find.ts");
const M = await imp("lib/registry/materials-db.ts");
const B = await imp("lib/registry/build.ts");
const C = await imp("lib/registry/classify.ts");
const P = await imp("lib/registry/promote.ts");
const PERM = await imp("lib/auth/permissions.ts");
const PT = await imp("lib/auth/permission-table.ts");
const MODEL = await imp("lib/datastore/model.ts");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();

const admin = db().users.find((u) => u.role === "admin" && u.active);
const hq = db().users.find((u) => u.role === "hq_staff" && u.active);
const mgr = db().users.find((u) => u.role === "store_manager" && u.active);
const staff = db().users.find((u) => u.role === "store_staff" && u.active);
const now = "2026-12-11T01:00:00.000Z";
let seq = 0;
const nid = () => `t_${++seq}`;

async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    await fn();
    return { msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj, multi = {}) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) fd.set(k, String(v));
  for (const [k, list] of Object.entries(multi)) for (const v of list) fd.append(k, String(v));
  return fd;
};

/* ================================================================== */
section("1. 版の履歴 (保存のたびに前の内容・同じ内容は残さない・50 版まで・戻す・違い)");
{
  const d = { knowledgeVersions: [] };
  const e = { id: "kn_v1", title: "旅費規定", body: "日当 3,000 円", category: "社内ルール", tags: [], source: "manual", active: true, createdBy: admin.id, createdAt: now, updatedAt: now, visibility: "all" };
  const ctx = (reason, userId = mgr.id) => ({ userId, now: "2026-12-11T02:00:00.000Z", newId: nid, reason });
  ok(V.changeKnowledge(d, e, { body: "日当 3,500 円" }, ctx("edit")), "内容を変えると true");
  eq(d.knowledgeVersions.map((v) => [v.version, v.body, v.reason, v.savedBy, v.replacedBy]), [[1, "日当 3,000 円", "edit", admin.id, mgr.id]], "変える前の内容を版 1 に (保存した人 = 前の作成者・置き換えた人)");
  eq([e.updatedBy, e.updatedAt], [mgr.id, "2026-12-11T02:00:00.000Z"], "更新した人・日時を書く");
  ok(!V.changeKnowledge(d, e, { body: "日当 3,500 円" }, ctx("edit")), "同じ内容なら何もしない");
  eq(V.recordVersion(d, V.snapshotOf(e), { ...e, outline: { book: "x", section: "y", order: 1, part: 1, parts: 1 } }, ctx("promote")), null, "マニュアルの中の場所 (outline) だけの変わりは版にしない");
  eq(V.recordVersion(d, V.snapshotOf(e), e, { ...ctx("edit"), enabled: false }), null, "版の表がないあいだ (enabled = false) は残さない");
  for (let i = 0; i < 55; i++) V.changeKnowledge(d, e, { body: `日当 ${4000 + i} 円` }, ctx("edit"));
  const vs = V.versionsOf(d, e.id);
  eq([vs.length, vs[0].version, vs[vs.length - 1].version], [50, 56, 7], `古い版は ${V.KNOWLEDGE_VERSION_MAX} 版まで (新しい順)`);
  const v1 = { ...vs[vs.length - 1] };
  ok(V.restoreVersion(d, e, v1, { userId: admin.id, now: "2026-12-11T03:00:00.000Z", newId: nid }), "以前の版に戻す");
  eq([e.body, V.versionsOf(d, e.id)[0].reason, V.versionsOf(d, e.id)[0].body], [v1.body, "restore", "日当 4054 円"], "戻す前の内容も版に残る (理由 = 以前の版に戻す)");
  const pair = V.versionPair(V.versionsOf(d, e.id), e, V.versionsOf(d, e.id)[0].version);
  ok(pair && pair.toLabel.includes("今") && pair.from.body === "日当 4054 円", "いちばん新しい版の相手は今の内容");
  eq(V.fieldChanges({ ...e, title: "旅費規程" }, e).map((c) => c.label), ["タイトル"], "項目の違い (タイトル)");
}

/* ================================================================== */
section("2. 資料庫の資料: 画面で直すと読み直しで上書きしない・資料の内容に戻す");
const mdb = M.openMaterials();
const putDoc = (id, rel, sections, extra = {}) => {
  const cls = { ...C.classifyPath(rel, "spreadsheet"), ...extra };
  const { doc, chunks } = B.buildDoc({ id, origin: "client", folder: rel.split("/")[0], folderLabel: rel.split("/")[0], path: rel.split("/").slice(1).join("/"), name: rel.split("/").pop(), ext: "xlsx", kind: "spreadsheet", sha1: id, sections }, cls);
  M.upsertDoc(mdb, doc, chunks);
};
const long = (w) => `${w}について。`.repeat(8);
putDoc("d_kmanual", "01_社内ルール・マニュアル/社内総合マニュアル.xlsx", [
  { title: "【共通】01：経営理念", text: long("経営理念") },
  { title: "【共通】02：電話の受け方", text: long("電話の受け方 お客様の名前") },
  { title: "【事務】11：請求書の締め", text: long("請求書は 20 日締め") },
  { title: "個人管理表", text: long("個人の管理") },
], { action: "materials" });
putDoc(
  "d_kmin",
  "07_議事録・会議/議事録.xlsx",
  [
    { title: "議事録 (はじめに)", text: "※書き方の注意: 見出しに日付を書く" },
    { title: "全体会議　2026.7.1", text: `全体会議　2026.7.1\n${"年末の配達は 28 日まで。".repeat(6)}` },
    { title: "店長会議 2026.9.2", text: `店長会議 2026.9.2\n${"チラシ 2,000 部を来週配る。".repeat(6)}` },
  ],
  { action: "materials" },
);
{
  const store0 = db();
  const before = store0.knowledge.length;
  // 扱いが「資料庫だけ」の資料は、選ばなければ社内資料にしない
  const r0 = P.promoteFromMaterials({ knowledge: store0.knowledge.map((k) => ({ ...k })) }, mdb, { userId: admin.id, now, newId: nid });
  eq(r0.added, 0, "扱いが資料庫だけの資料は、選ばなければ登録しない");
  ok(before === store0.knowledge.length, "(確認だけ・書かない)");
}

/* ================================================================== */
section("3. 資料を選んで登録 (data-fix の knowledge-promote)");
const DF = await imp("lib/data-fix/knowledge-1211.ts");
const call = async (q, body) => {
  const res = await DF.knowledgePromoteFix(new URL(`http://test.local/api/cron/data-fix?${q}`), new Request("http://test.local/api/cron/data-fix", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
  return res.json();
};
const request = {
  docs: [
    { doc: "社内総合マニュアル", exclude: ["個人管理"], category: "社内ルール", visibility: "all" },
    { doc: "議事録", minutes: true },
  ],
};
{
  let j = await call("task=knowledge-promote", request);
  ok(j.ok && !j.applied, "確認だけ (書かない)");
  const man = j.docs.find((d) => d.doc.id === "d_kmanual");
  const min = j.docs.find((d) => d.doc.id === "d_kmin");
  eq([man.entries, man.doc.action, man.categories], [3, "materials", { 社内ルール: 3 }], "扱いが資料庫だけでも選んだ資料は登録 (除く節は外す・分類は指定どおり)");
  ok(man.sections.every((s) => !s.name.includes("個人管理")), "除く節は登録しない");
  eq([min.entries, min.minutes.meetings, min.minutes.skipped.length], [2, 2, 1], "議事録は会議ごと (書き方の注意は取り込まない)");
  eq(j.totals.added, 5, "合計の追加の数");
  eq(db().knowledge.filter((k) => k.sourceRef?.startsWith("material:d_k")).length, 0, "確認だけでは何も書かない");

  const bad = await call("task=knowledge-promote", { docs: [{ doc: "社内総合マニュアル", sections: ["存在しない節"] }, { doc: "どこにもない資料" }] });
  ok(!bad.ok && bad.problems.some((p) => p.includes("存在しない節")) && bad.problems.some((p) => p.includes("どこにもない資料")), "当たらない節・資料は問題として返し、書かない");
  const bad2 = await call("task=knowledge-promote&apply=1", { docs: [{ doc: "社内総合マニュアル", sections: ["存在しない節"] }] });
  eq([bad2.applied, db().knowledge.filter((k) => k.sourceRef?.startsWith("material:d_k")).length], [false, 0], "問題があれば apply=1 でも書かない");

  j = await call("task=knowledge-promote&apply=1", request);
  eq([j.applied, j.result.added, j.result.updated, j.result.removed], [true, 5, 0, 0], "apply=1 で登録");
  const mine = db().knowledge.filter((k) => k.sourceRef?.startsWith("material:d_k"));
  eq(mine.length, 5, "社内資料 5 件");
  ok(mine.filter((k) => k.outline).every((k) => k.outline.book === "社内総合マニュアル" && k.visibility === "all" && k.reviewDue), "マニュアルの場所 (outline)・見られる人・次に確かめる日");
  const meets = mine.filter((k) => k.meeting);
  eq(meets.map((k) => [k.meeting.name, k.recordDate, k.category]).sort(), [["全体会議", "2026-07-01", "議事録・決定事項"], ["店長会議", "2026-09-02", "議事録・決定事項"]], "議事録は会議名・日付つき (分類 議事録・決定事項)");
  const sel = P.knowledgeSelectionOf(db());
  ok(sel.docs.d_kmanual?.exclude?.[0] === "個人管理" && sel.docs.d_kmin?.minutes === true, "指定を settings の knowledge_selection に残す");
  const at = sel.docs.d_kmanual.at;

  j = await call("task=knowledge-promote&apply=1", request);
  eq([j.result.added, j.result.updated, j.result.removed, P.knowledgeSelectionOf(db()).docs.d_kmanual.at], [0, 0, 0, at], "もう一度実行しても同じ (指定の日時も変えない)");
  ok(M.getDoc(mdb, "d_kmanual").knowledgeIds.length === 3, "資料庫の knowledge_ids をそろえる");
}

/* ---- 2 の続き: 画面で直す → 読み直しで残す ---- */
section("2b. 画面で直した資料は資料の読み直しで上書き・削除しない");
{
  const KA = await imp("lib/actions/knowledge.ts");
  const e = db().knowledge.find((k) => k.outline?.section.includes("電話の受け方"));
  let r = await act(mgr, () => KA.saveManualPart(e.id, form({ title: e.title, body: `${e.body}\n追記: 3 回以内に出る`, returnTo: "/knowledge/manual" })));
  ok(r.msg && !r.err, "マニュアルの画面で部分を直す (店長)");
  const e2 = db().knowledge.find((k) => k.id === e.id);
  ok(e2.editedAt && e2.body.includes("追記"), "画面で直した印 (editedAt)");
  eq(V.versionsOf(db(), e.id).map((v) => v.reason), ["edit"], "直す前の内容を版に残す");
  r = await act(staff, () => KA.saveManualPart(e.id, form({ title: e.title, body: "x" })));
  ok(r.err, "店舗スタッフは直せない");

  const RP = await imp("lib/registry/promote-run.ts");
  // 資料の節の文が変わっても、直した資料は上書きしない
  putDoc("d_kmanual", "01_社内ルール・マニュアル/社内総合マニュアル.xlsx", [
    { title: "【共通】01：経営理念", text: long("新しい経営理念") },
    { title: "【共通】02：電話の受け方", text: long("新しい電話の受け方") },
    { title: "【事務】11：請求書の締め", text: long("請求書は 20 日締め") },
    { title: "個人管理表", text: long("個人の管理") },
  ], { action: "materials" });
  let x = await RP.runPromote(admin.id, mdb, { docIds: ["d_kmanual"], label: "テスト" });
  eq([x.updated, x.kept], [1, 1], "直していない部分は更新・直した部分は残す");
  ok(db().knowledge.find((k) => k.id === e.id).body.includes("追記"), "直した内容のまま");
  ok(V.versionsOf(db(), db().knowledge.find((k) => k.outline?.section.includes("経営理念")).id)[0].reason === "promote", "資料で更新した部分も前の内容を版に残す");
  // 節がなくなっても直した資料は消さない
  putDoc("d_kmanual", "01_社内ルール・マニュアル/社内総合マニュアル.xlsx", [{ title: "【共通】01：経営理念", text: long("新しい経営理念") }, { title: "【事務】11：請求書の締め", text: long("請求書は 20 日締め") }], { action: "materials" });
  x = await RP.runPromote(admin.id, mdb, { docIds: ["d_kmanual"], label: "テスト" });
  ok(x.kept === 1 && db().knowledge.some((k) => k.id === e.id), "資料から節がなくなっても、直した資料は消さない");
  // 資料の内容に戻す
  putDoc("d_kmanual", "01_社内ルール・マニュアル/社内総合マニュアル.xlsx", [
    { title: "【共通】01：経営理念", text: long("新しい経営理念") },
    { title: "【共通】02：電話の受け方", text: long("新しい電話の受け方") },
    { title: "【事務】11：請求書の締め", text: long("請求書は 20 日締め") },
  ], { action: "materials" });
  r = await act(mgr, () => KA.releaseKnowledgeEdit(e.id, form({ returnTo: `/knowledge/${e.id}` })));
  const e3 = db().knowledge.find((k) => k.id === e.id);
  ok(r.msg && !e3.editedAt && e3.body.includes("新しい電話の受け方"), "「資料の内容に戻す」で印を外し、資料の内容にする");
  ok(V.versionsOf(db(), e.id).some((v) => v.body.includes("追記")), "直した内容は版の履歴に残る");
  // 以前の版に戻す (戻すと画面で直した扱い)
  const vEdit = V.versionsOf(db(), e.id).find((v) => v.body.includes("追記"));
  r = await act(mgr, () => KA.restoreKnowledgeVersion(e.id, form({ version: vEdit.version, returnTo: `/knowledge/${e.id}` })));
  const e4 = db().knowledge.find((k) => k.id === e.id);
  ok(r.msg && e4.body.includes("追記") && e4.editedAt, "以前の版に戻す (戻した資料は読み直しで上書きしない)");
  r = await act(staff, () => KA.restoreKnowledgeVersion(e.id, form({ version: 1 })));
  ok(r.err, "店舗スタッフは版を戻せない");
  // 画面で削除した資料は読み直しで登録し直さない
  const gone = db().knowledge.find((k) => k.outline?.section.includes("請求書の締め"));
  r = await act(admin, () => KA.deleteKnowledge(gone.id));
  ok(r.msg && !db().knowledge.some((k) => k.id === gone.id), "削除");
  eq(V.versionsOf(db(), gone.id).map((v) => v.reason), ["delete"], "削除した内容も版に残す");
  x = await RP.runPromote(admin.id, mdb, { docIds: ["d_kmanual"], label: "テスト" });
  ok(x.added === 0 && !db().knowledge.some((k) => k.sourceRef === gone.sourceRef), "画面で削除した資料は、読み直しても登録し直さない");
}

/* ================================================================== */
section("4. 以前の議事録の取り込み (会議ごとにまとめる)");
{
  const c = (seq, section, body, part = 1, visibility = "manager") => ({ seq, section, part, body, visibility });
  const g = MN.groupMinutesChunks([
    c(0, "議事録 (はじめに)", "※書き方の注意: 見出しに会議名と日付を書く"),
    c(1, "全体会議　2026.7.1", "全体会議　2026.7.1\n年末の配達の段取り"),
    c(2, "全体会議　2026.7.1", "続き: 配達は 28 日まで", 2, "hq"),
    c(3, "研修 2025.1.14～1.16 本部・ショールーム", "新人研修の内容"),
    c(4, "まとめ (はじめに)", "07-01 店舗会議: 価格改定"),
    c(5, "日付： 2026-07-01", "参加者: 合志店 全員\n決定事項\n表替えの価格を 9,900 円にする\n\nアクションアイテム\n・チラシを作る［担当：店長、期限：2026-07-15］"),
    c(6, "宿題", "・在庫を数える［担当：事務］\n07-08 店長会議: 年末の段取り"),
    c(7, "日付： 2026-07-08", "参加者: 店長 4 名\n年末は 28 日まで"),
  ]);
  eq(g.meetings.map((m) => [m.name, m.date, m.endDate ?? null, m.kind]), [
    ["全体会議", "2026-07-01", null, "general"],
    ["研修", "2025-01-14", "2025-01-16", "training"],
    ["店舗会議（価格改定）", "2026-07-01", null, "store"],
    ["店長会議（年末の段取り）", "2026-07-08", null, "managers"],
  ], "見出しの会議名・日付 (期間)・種類、まとめの形の会議名は前の節の終わり・(はじめに)");
  const g1 = g.meetings[0];
  ok(g1.text.includes("年末の配達の段取り") && g1.text.includes("28 日まで") && !g1.text.startsWith("全体会議"), "続きの部分をつなぐ (見出しの行は本文から外す)");
  eq(g1.visibility, "hq", "部分のうち狭いほうの見られる人");
  eq(g.meetings[1].place, "本部・ショールーム", "見出しの日付の後ろは場所");
  const s1 = g.meetings[2];
  eq([s1.attendees, s1.decisions], ["合志店 全員", "・表替えの価格を 9,900 円にする"], "まとめの形: 参加者・決定事項を取り出す");
  eq(s1.tasks, [{ task: "チラシを作る", owner: "店長", due: "2026-07-15" }, { task: "在庫を数える", owner: "事務" }], "宿題 (担当・期限) を取り出す・次の会議までの節はつなぐ");
  ok(!s1.text.includes("07-08 店長会議"), "次の会議の見出しの行は前の会議から外す");
  eq(g.skipped.map((s) => s.seq), [0], "書き方の注意だけの節は取り込まない");

  // 長い会議は部分に分ける
  const parts = MN.minutesParts({ name: "全体会議", date: "2026-07-01", kind: "general", decisions: "・A", tasks: [{ task: "B" }], text: "あ".repeat(100).concat("\n").repeat(120) }, "mt_x");
  ok(parts.length === 2 && parts.every((p) => p.body.length <= MN.MINUTES_ENTRY_MAX), `長い会議は ${MN.MINUTES_ENTRY_MAX} 文字までに分ける`);
  eq([parts[0].title, parts[1].title, parts[0].meeting.decisions, parts[1].meeting.decisions ?? null], ["議事録「全体会議　2026.7.1」 (1/2)", "議事録「全体会議　2026.7.1」 (2/2)", "・A", null], "タイトル・決定事項は最初の部分だけ");
  ok(parts[0].body.startsWith("会議名: 全体会議\n日付: 2026年7月1日\n種類: 全体会議") && parts[0].body.includes("■ 宿題 (担当・期限)\n・B"), "本文の頭に項目 (AI アシスタントが読む)");
  eq([MN.meetingKindOf("合志店 店舗会議"), MN.meetingKindOf("10月DM"), MN.parseDateText("2026年7月1日"), MN.meetingDateLabel("2026-01-28", "2026-01-30")], ["store", "other", "2026-07-01", "2026.1.28～30"], "種類・日付の読み方");
}

/* ================================================================== */
section("5. 探す (議事録の一覧・マニュアル・色を付ける)");
{
  const all = MN.meetingsOf(db().knowledge);
  eq(all.map((m) => m.name), ["店長会議", "全体会議"], "議事録は会議ごと (新しい順)");
  let hits = MN.searchMeetings(all, { q: "チラシ 来週" });
  ok(hits.length === 1 && hits[0].meeting.name === "店長会議" && hits[0].snippet.includes("チラシ") && hits[0].hits >= 2, "言葉で探す (すべての言葉・該当箇所・当たった数)");
  eq(MN.searchMeetings(all, { year: 2026, kind: "general" }).map((h) => h.meeting.name), ["全体会議"], "年・種類で絞る");
  eq(MN.searchMeetings(all, { year: 2025 }).length, 0, "ほかの年は出さない");
  eq(MN.meetingYears(all), [2026], "年の選択肢");
  const books = KM.manualBooks(db().knowledge);
  eq(books.map((b) => [b.name, b.sections.map((s) => s.name)]), [["社内総合マニュアル", ["【共通】01：経営理念", "【共通】02：電話の受け方"]]], "マニュアルの目次 (資料 → 節。議事録は入れない)");
  eq(books[0].groups, ["【共通】"], "【共通】【事務】はタブ");
  const mh = KM.searchManual(books, "電話");
  ok(mh.length === 1 && mh[0].section.name.includes("電話") && mh[0].snippet.includes("電話"), "マニュアルの中を探す");
  eq(TF.highlightSegments("年末の配達と年末の段取り", ["年末"]).filter((s) => s.hit).length, 2, "当たった箇所に色を付ける");
  eq(TF.findTerms("　チラシ  ﾁﾗｼ "), ["チラシ"], "全角半角・空白の違いを無視して言葉に分ける");
}

/* ================================================================== */
section("6. 議事録の画面の操作 (作る・直す・部分の増減・削除・取り込み)");
{
  const MA = await imp("lib/actions/minutes.ts");
  const A = await imp("lib/actions/knowledge.ts");
  const base = { name: "合志店 店舗会議", date: "2026-12-10", kind: "auto", place: "合志店", attendees: "店長、職人一", agenda: "・年末の段取り", decisions: "・28 日まで配達", text: "話し合った内容", visibility: "all" };
  let r = await act(staff, () => MA.createMinutes(form(base)));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店舗スタッフは議事録を作れない");
  r = await act(mgr, () => MA.createMinutes(form(base)));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店長も議事録を作れない (お客様の決定 2026-12-14: 編集は管理者と本部のみ)");
  r = await act(hq, () => MA.createMinutes(form({ ...base, name: "" })));
  ok(r.err && /会議名/.test(r.err), "会議名は必須");
  r = await act(hq, () => MA.createMinutes(form(base, { taskText: ["チラシを配る", ""], taskOwner: ["職人一", ""], taskDue: ["2026-12-20", ""] })));
  ok(r.msg && /^\/minutes\/kn_/.test(r.path), "本部スタッフが議事録を作る");
  const id = r.path.split("/").pop();
  let m = MN.meetingsOf(db().knowledge.filter((k) => k.meeting?.key === db().knowledge.find((x) => x.id === id).meeting.key))[0];
  eq([m.kind, m.tasks, m.entries[0].category, m.entries[0].tags, m.entries[0].ownerId], ["store", [{ task: "チラシを配る", owner: "職人一", due: "2026-12-20" }], "議事録・決定事項", ["議事録", "店舗会議"], hq.id], "種類は会議名から・宿題・分類・タグ・担当者");
  ok(db().auditLogs.some((l) => l.entityId === id && l.action === "create" && l.changes?.some((c) => c.field === "meetingName")), "変更履歴 (項目ごと)");

  r = await act(hq, () => MA.updateMinutes(id, form({ ...base, decisions: "・27 日まで配達", text: "い".repeat(100).concat("\n").repeat(120) })));
  m = MN.meetingsOf(db().knowledge.filter((k) => k.meeting?.key === m.key))[0];
  ok(r.msg && m.entries.length === 2 && m.decisions === "・27 日まで配達", "直す (長くなれば部分を足す)");
  eq(V.versionsOf(db(), id).map((v) => v.reason), ["minutes"], "直す前の内容を版に残す");
  ok(db().auditLogs.some((l) => l.entityId === id && l.action === "update" && l.changes?.some((c) => c.field === "decisions" && c.before === "・28 日まで配達")), "変更履歴に変更前・変更後");
  const second = m.entries[1].id;
  r = await act(hq, () => MA.updateMinutes(id, form({ ...base, text: "短く" })));
  m = MN.meetingsOf(db().knowledge.filter((k) => k.meeting?.key === m.key))[0];
  ok(r.msg && m.entries.length === 1 && !db().knowledge.some((k) => k.id === second), "短くすれば余った部分を消す");
  eq(V.versionsOf(db(), second).map((v) => v.reason), ["delete"], "消した部分も版に残す");
  r = await act(hq, () => MA.updateMinutes(id, form({ ...base, text: "短く" })));
  ok(r.err && /変更はありません/.test(r.err), "同じ内容は保存しない");
  for (const [who, label] of [[staff, "店舗スタッフ"], [mgr, "店長"]]) {
    r = await act(who, () => MA.updateMinutes(id, form({ ...base, text: "x" })));
    ok(r.err && /本部スタッフ・管理者/.test(r.err), `${label}は直せない`);
    r = await act(who, () => MA.deleteMinutes(id));
    ok(r.err && db().knowledge.some((k) => k.id === id), `${label}は削除できない`);
  }
  // 社内資料の画面からも、店長は議事録を変えられない
  r = await act(mgr, () => A.deleteKnowledge(id));
  ok(r.err && /議事録を直せるのは/.test(r.err) && db().knowledge.some((k) => k.id === id), "社内資料の画面からも店長は議事録を削除できない");
  r = await act(mgr, () => A.bulkUpdateKnowledge(form({ ids: id, op: "visibility", value_visibility: "manager" })));
  eq(db().knowledge.find((k) => k.id === id).visibility, "all", "まとめての変更でも議事録は変わらない");

  // 資料庫から取り込んだ議事録を直す → 出典を残し、読み直しで上書きしない
  const imported = MN.meetingsOf(db().knowledge).find((x) => x.name === "全体会議");
  r = await act(hq, () => MA.updateMinutes(imported.id, form({ name: "全体会議", date: imported.date, kind: "auto", decisions: "・28 日まで", text: imported.text, visibility: imported.visibility })));
  const ie = db().knowledge.find((k) => k.id === imported.id);
  ok(r.msg && ie.editedAt && /出典: クライアント資料/.test(ie.body) && ie.meeting.decisions === "・28 日まで", "取り込んだ議事録を直す (出典を残す・画面で直した印)");
  const RP = await imp("lib/registry/promote-run.ts");
  const x = await RP.runPromote(admin.id, mdb, { docIds: ["d_kmin"], label: "テスト" });
  ok(x.kept === 1 && db().knowledge.find((k) => k.id === imported.id).meeting.decisions === "・28 日まで", "資料を読み直しても直した議事録は上書きしない");

  r = await act(hq, () => MA.deleteMinutes(id));
  ok(r.msg && !db().knowledge.some((k) => k.id === id), "議事録を削除 (版に残す)");
  ok(V.versionsOf(db(), id).some((v) => v.reason === "delete"), "削除した内容は版に残る");

  // 取り込み (画面): 本部・管理者だけ・何度でも同じ
  putDoc("d_kmin2", "07_議事録・会議/店長会議の議事録.xlsx", [{ title: "店長会議　2026.11.5", text: `店長会議　2026.11.5\n${"年末年始の休みを決める。".repeat(5)}` }], { action: "materials" });
  r = await act(mgr, () => MA.importMinutes(form({ doc: "d_kmin2" })));
  ok(r.err && /本部スタッフ・管理者/.test(r.err), "店長は取り込めない");
  r = await act(hq, () => MA.importMinutes(form({ doc: "d_kmin2", visibility: "manager" })));
  ok(r.msg && /追加 1/.test(r.msg), "本部スタッフが取り込む");
  const got = db().knowledge.find((k) => k.sourceRef?.startsWith("material:d_kmin2#"));
  eq([got?.meeting?.name, got?.visibility, P.knowledgeSelectionOf(db()).docs.d_kmin2?.minutes], ["店長会議", "manager", true], "会議ごとの議事録・見られる人・指定を残す");
  r = await act(hq, () => MA.importMinutes(form({ doc: "d_kmin2", visibility: "manager" })));
  ok(r.msg && /追加 0・更新 0・削除 0/.test(r.msg), "もう一度取り込んでも同じ");
  const pv = P.previewPromote(db(), mdb, "d_kmin2", { minutes: true });
  eq([pv.minutes.meetings, pv.drafts.length], [1, 1], "取り込む前の確認 (会議の数・社内資料の数)");

  // 長い議事録のファイル・日付の書き方・右のセルに書き込みのある見出し (お客様のご連絡 2026-12-14「■8」)
  const E = await imp("lib/registry/extract.ts");
  const C = await imp("lib/registry/classify.ts");
  const rule = C.classifyPath("07_議事録・会議/議事録.xlsx", "spreadsheet").sheets;
  const long = [["全体会議　2026.1.6", "", "", "参考: 近くの看板　1/15"], ["", "議題の話"], ...Array.from({ length: 4000 }, (_, i) => ["", `話し合いの行 ${i} 来月の段取りを決める`]), ["全体会議　2023.1/5"], ["", "正月の会議"], ["2021.7.2 全体会議"], ["", "夏の会議"], ["", "", "2024.3.13使用開始 (見出しではない)"], ["全体会議　2020.9.28"], ["", "いちばん古い会議"]];
  const text = E.rowsToText(long, rule.maxChars, rule.splitByDate);
  ok(text.includes("いちばん古い会議") && !E.rowsToText(long).includes("いちばん古い会議"), "議事録のシートは最後まで読む (ほかの表は今までの上限)");
  const B = await imp("lib/registry/build.ts");
  const secs = B.splitByDateHeadings({ title: "議事録", text });
  eq(secs.map((x) => [x.recordDate, MN.parseMeetingHeading(x.title)?.name]), [["2026-01-06", "全体会議"], ["2023-01-05", "全体会議"], ["2021-07-02", "全体会議"], ["2020-09-28", "全体会議"]], "「2023.1/5」「2021.7.2 全体会議」・右のセルに書き込みのある見出しも会議にする");
  eq(MN.parseMeetingHeading("クレーム研修 2025.9.19 →研修参照").note, "→研修参照", "見出しの後ろの「→」は今までどおり本文へ");

  // 資料に会議が増えて番号がずれても、会議名と日付で同じ社内資料を直す (画面で直した議事録・別の会議を壊さない)
  const sheet = (list) => list.map(([title, t]) => ({ title, text: `${title}\n${t}` }));
  const old = [["全体会議　2025.3.3", "三月の話。".repeat(8)], ["店長会議　2024.2.2", "二月の話。".repeat(8)]];
  putDoc("d_kmin3", "07_議事録・会議/昔の議事録.xlsx", sheet(old), { action: "materials" });
  await act(hq, () => MA.importMinutes(form({ doc: "d_kmin3", visibility: "all" })));
  const by = (name, date) => db().knowledge.find((k) => k.meeting?.name === name && k.meeting?.date === date);
  const a1 = by("全体会議", "2025-03-03").id;
  const b1 = by("店長会議", "2024-02-02").id;
  eq(by("店長会議", "2024-02-02").visibility, "all", "全員を選べば、資料庫の扱いが店長以上でも全社員が見られる");
  await act(hq, () => MA.updateMinutes(b1, form({ name: "店長会議", date: "2024-02-02", kind: "auto", text: "画面で直した文", visibility: "all" })));
  putDoc("d_kmin3", "07_議事録・会議/昔の議事録.xlsx", sheet([["全体会議　2026.3.3", "新しい会議。".repeat(8)], old[0], ["全体会議　2024.6.6", "間の会議。".repeat(8)], old[1], ["全体会議　2020.9.9", "古い会議。".repeat(8)]]), { action: "materials" });
  r = await act(hq, () => MA.importMinutes(form({ doc: "d_kmin3", visibility: "all" })));
  const d3 = db().knowledge.filter((k) => k.sourceRef?.startsWith("material:d_kmin3#"));
  ok(/追加 3/.test(r.msg ?? "") && d3.length === 5 && new Set(d3.map((k) => k.meeting.key)).size === 5, `増えた会議だけを足す (${r.msg ?? r.err})`);
  ok(by("全体会議", "2025-03-03").id === a1 && by("店長会議", "2024-02-02").id === b1 && /画面で直した文/.test(by("店長会議", "2024-02-02").body), "前からの会議は同じ社内資料のまま・画面で直した内容も残る");
  r = await act(hq, () => MA.importMinutes(form({ doc: "d_kmin3", visibility: "all" })));
  ok(/追加 0・更新 0・削除 0/.test(r.msg ?? ""), "もう一度取り込んでも同じ");
  // 新しい版のファイルを別の資料として追加しても、登録済みの会議は二重にしない
  putDoc("d_kmin4", "07_議事録・会議/議事録の新しい版.xlsx", sheet([["全体会議　2026.12.1", "十二月の会議。".repeat(8)], old[0]]), { action: "materials" });
  const pv4 = P.previewPromote(db(), mdb, "d_kmin4", { minutes: true, visibility: "all", widen: true });
  eq([pv4.counts.added, pv4.counts.skipped], [1, 1], "別の資料で登録済みの会議は足さない");
  // 削除した会議は、番号が変わっても取り込み直さない
  await act(hq, () => MA.deleteMinutes(by("全体会議", "2024-06-06").id));
  putDoc("d_kmin3", "07_議事録・会議/昔の議事録.xlsx", sheet([["全体会議　2026.4.4", "四月の会議。".repeat(8)], ["全体会議　2026.3.3", "新しい会議。".repeat(8)], old[0], ["全体会議　2024.6.6", "間の会議。".repeat(8)], old[1], ["全体会議　2020.9.9", "古い会議。".repeat(8)]]), { action: "materials" });
  await act(hq, () => MA.importMinutes(form({ doc: "d_kmin3", visibility: "all" })));
  ok(!by("全体会議", "2024-06-06") && by("全体会議", "2026-04-04") && by("全体会議", "2026-03-03"), "画面で削除した会議だけを取り込まない");
}

/* ================================================================== */
section("7. 権限・権限一覧・AI の SQL の範囲");
{
  const hqOnly = { visibility: "hq", createdBy: mgr.id };
  eq([PERM.canViewMinutes(staff, { visibility: "all" }), PERM.canViewMinutes(staff, { visibility: "manager" }), PERM.canViewMinutes(mgr, { visibility: "manager" })], [true, false, true], "議事録を見られるのは見られる人の範囲");
  eq([PERM.canCreateMinutes(staff), PERM.canCreateMinutes(mgr), PERM.canCreateMinutes(hq), PERM.canCreateMinutes(admin)], [false, false, true, true], "作れるのは本部スタッフ・管理者");
  eq([PERM.canEditMinutes(mgr, hqOnly), PERM.canEditMinutes(hq, hqOnly), PERM.canEditMinutes(staff, { visibility: "all", createdBy: staff.id }), PERM.canEditMinutes(mgr, { visibility: "all", createdBy: mgr.id })], [false, true, false, false], "直せるのは本部スタッフ・管理者");
  eq([PERM.canImportMinutes(mgr), PERM.canImportMinutes(hq), PERM.canImportMinutes(admin)], [false, true, true], "取り込みは本部スタッフ・管理者");
  eq([PERM.canRestoreKnowledgeVersion(staff, { visibility: "all" }), PERM.canRestoreKnowledgeVersion(mgr, { visibility: "hq" }), PERM.canRestoreKnowledgeVersion(hq, { visibility: "hq" })], [false, false, true], "版を戻せるのは見られる編集者");
  ok(PERM.canViewKnowledgeVersions(staff, { visibility: "all" }) && !PERM.canViewKnowledgeVersions(staff, { visibility: "manager" }), "版の履歴を見られるのは資料と同じ範囲");
  const rows = JSON.stringify(PT.PERMISSION_TABLE ?? PT);
  ok(/議事録/.test(rows) && /版/.test(rows), "権限一覧に議事録・版の行");
  const sql = MODEL.scopeStatements(staff).join("\n");
  ok(/create temp view knowledge_versions as select \* from main\.knowledge_versions where \(visibility is null or visibility in \('all'\)\) and knowledge_id in/.test(sql), "AI の SQL: 店舗スタッフの版は見られる資料の版だけ");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
