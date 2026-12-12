/**
 * 資料・写真のフォルダのテスト (お客様のご要望 2026-12-13「■6」: 「資料・写真」の中に任意のフォルダを作り、資料・写真をフォルダごとに整理・管理する)
 *   node scripts/tests/cases/attachment-folders.test.mjs   (npm run test:cases)
 * 1. 名前 (src/lib/attachment-folder-name.ts): 整え方・使えない名前・同じフォルダの見分け・並び
 * 2. フォルダの台帳 (src/lib/attachment-folders.ts): 作る・まとめて出す・名前の変更 (同じ名前はまとめる)・削除 (ファイルは未分類に戻す)
 * 3. 操作 (src/lib/actions/attachment-folders.ts): 作る・名前を変える・削除・移す (1 件・まとめて・新しいフォルダ)・権限・変更履歴
 * 4. 登録 (/api/attachments の folder)・画面に渡す形 (toView の folder・canMove)
 * データは一時フォルダーの JSON (サンプルデータ)。AI・外部への送信は使わない。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-folders-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "folders-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-folders",
  CRON_SECRET: "test-cron-folders",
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
async function act(user, fn) {
  globalThis.__testUser = user;
  try {
    return await fn();
  } finally {
    globalThis.__testUser = undefined;
  }
}

/* ================================================================== */
section("1. フォルダの名前");
const N = await imp("lib/attachment-folder-name.ts");
{
  eq(N.cleanFolderName("  図面   (和室) "), { name: "図面 (和室)" }, "前後の空白を外し、続く空白は 1 つ");
  eq(N.cleanFolderName("施工前/後"), { name: "施工前 後" }, "/ は使えないので空白に");
  eq(N.cleanFolderName("契約書　原本"), { name: "契約書 原本" }, "全角の空白も 1 つの空白");
  ok(/入力/.test(N.cleanFolderName("   ").error ?? ""), "空の名前は断る");
  ok(/30 文字/.test(N.cleanFolderName("あ".repeat(31)).error ?? ""), "31 文字以上は断る");
  ok(/使えません/.test(N.cleanFolderName("未分類").error ?? "") && /使えません/.test(N.cleanFolderName("すべて").error ?? ""), "「未分類」「すべて」は使えない (絞り込みの名前)");
  ok(N.sameFolder("ＡＢＣ図面", "abc図面") && !N.sameFolder("図面", "図面2") && !N.sameFolder("", ""), "全角・半角・大文字小文字の違いは同じフォルダ");
  const sorted = N.sortFolders([{ name: "図面10" }, { name: "図面2" }, { name: "図面1" }]).map((x) => x.name);
  eq(sorted, ["図面1", "図面2", "図面10"], "名前の順 (数字は数の順: 図面2 は 図面10 より前)");
}

/* ================================================================== */
section("2. フォルダの台帳");
const F = await imp("lib/attachment-folders.ts");
{
  const db = { settings: [], attachments: [
    { id: "a1", parentType: "order", parentId: "o1", folder: "図面" },
    { id: "a2", parentType: "order", parentId: "o1" },
    { id: "a3", parentType: "quote", parentId: "q1", folder: "ずめん" },
    { id: "a4", parentType: "inquiry", parentId: "i9", folder: "図面" },
  ] };
  const o1 = { type: "order", id: "o1" };
  const q1 = { type: "quote", id: "q1" };
  eq(F.addFolder(db, o1, "契約書", "u1", "T1"), { created: true, name: "契約書" }, "フォルダを作る");
  eq(F.addFolder(db, o1, "契約書", "u1", "T2"), { created: false, name: "契約書" }, "同じ名前は作らない");
  eq(db.settings.map((s) => s.id), ["attachment_folders:order:o1"], "作ったフォルダは記録ごとの settings の行 (表は増やさない)");
  eq(F.folderSummary(db, [o1, q1], db.attachments.filter((a) => a.id !== "a4")), [{ name: "ずめん", count: 1 }, { name: "契約書", count: 0 }, { name: "図面", count: 1 }], "画面に出すフォルダ: 作ったフォルダ (空も) + ファイルのフォルダ、件数つき");
  eq(F.parseParentRef("order:o1"), o1, "記録の指定「種類:ID」");
  eq([F.parseParentRef("expense:e1"), F.parseParentRef("order:a b")], [null, null], "経費・正しくない指定は読まない");
  const r = F.renameFolder(db, [o1, q1], "図面", "現場図面", "u1", "T3");
  eq([r.files, db.attachments.find((a) => a.id === "a1").folder, db.attachments.find((a) => a.id === "a4").folder], [1, "現場図面", "図面"], "名前の変更は画面の記録のファイルだけ (ほかの案件の同じ名前は変えない)");
  F.addFolder(db, o1, "写真", "u1", "T4");
  const m = F.renameFolder(db, [o1], "写真", "契約書", "u1", "T5");
  eq([m.merged, F.registeredFolders(db, o1).map((f) => f.name)], [true, ["契約書"]], "新しい名前のフォルダがあればまとめる (同じ名前を 2 つ作らない)");
  const d = F.removeFolder(db, [o1, q1], "現場図面", "u1", "T6");
  eq([d.files, "folder" in db.attachments.find((a) => a.id === "a1")], [1, false], "フォルダの削除: 中のファイルは消さずに未分類に戻す");
  ok(db.attachments.length === 4, "ファイルは 1 つも消えない");
  F.removeFolder(db, [o1], "契約書", "u1", "T7");
  eq(db.settings.length, 0, "フォルダがなくなった記録の settings の行は消す");
  ok(F.usesFolders("order") && F.usesFolders("customer") && !F.usesFolders("expense") && !F.usesFolders("purchase") && !F.usesFolders("document"), "フォルダを使えるのは顧客・問い合わせ・見積・受注");
}

/* ================================================================== */
section("3. 操作 (サンプルデータ)");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const stores = db().stores.filter((s) => s.kind === "store");
const S = stores[0].id;
const S2 = stores[1].id;
const now = new Date().toISOString();
await store.mutate((x) => {
  const mk = (id, role, storeId, active = true) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId, active, createdAt: now, updatedAt: now });
  mk("u_fd_admin", "admin", "hq");
  mk("u_fd_staff", "store_staff", S);
  mk("u_fd_other", "store_staff", S2);
  // 無効のアカウント (ほかの店舗。ログインもできない)
  mk("u_fd_gone", "store_staff", S2, false);
  x.customers.push({ id: "c_fd", code: "C-99911", name: "架空 花子", kana: "カクウ ハナコ", phone: "", postalCode: "", address: "", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.quotes.push({ id: "q_fd", number: "Q-2026-9911", version: 1, customerId: "c_fd", storeId: S, title: "畳", category: "tatami", items: [], subtotal: 0, discount: 0, tax: 0, total: 0, status: "approved", createdBy: "u_fd_staff", createdAt: now, updatedAt: now });
  x.orders.push({ id: "o_fd", number: "O-2026-9911", quoteId: "q_fd", customerId: "c_fd", storeId: S, title: "畳", category: "tatami", total: 1, status: "confirmed", progressNotes: [], workerIds: [], createdBy: "u_fd_staff", createdAt: now, updatedAt: now });
  const att = (id, extra) => ({ id, parentType: "order", parentId: "o_fd", customerId: "c_fd", storeId: S, kind: "photo", fileName: `${id}.jpg`, contentType: "image/jpeg", size: 1, storageKey: `order/2026-12/${id}.jpg`, uploadedBy: "u_fd_staff", uploadedAt: now, ...extra });
  x.attachments.push(att("att_fd_1"), att("att_fd_2", { kind: "file", fileName: "図面.pdf", contentType: "application/pdf" }), att("att_fd_3", { parentType: "quote", parentId: "q_fd" }));
  x.expenses.push({ id: "exp_fd", number: "EXP-9911", storeId: S, date: now.slice(0, 10), vendor: "架空", amount: 100, account: "消耗品費", paymentMethod: "cash", status: "approved", submittedBy: "u_fd_staff", createdAt: now, updatedAt: now });
  x.attachments.push({ id: "att_fd_exp", parentType: "expense", parentId: "exp_fd", storeId: S, kind: "photo", fileName: "レシート.jpg", contentType: "image/jpeg", size: 1, storageKey: "expense/2026-12/att_fd_exp.jpg", uploadedBy: "u_fd_staff", uploadedAt: now });
});
const u = (id) => db().users.find((x) => x.id === id);
const a = (id) => db().attachments.find((x) => x.id === id);
const FA = await imp("lib/actions/attachment-folders.ts");
const A = await imp("lib/attachments.ts");
{
  const c1 = await act(u("u_fd_staff"), () => FA.createAttachmentFolder({ parent: "order:o_fd", name: " 現場図面 " }));
  eq([c1.ok, c1.name, F.registeredFolders(db(), { type: "order", id: "o_fd" }).map((f) => f.name)], [true, "現場図面", ["現場図面"]], "フォルダを作る (名前を整える)");
  ok(db().auditLogs.some((l) => l.entity === "order" && l.entityId === "o_fd" && /フォルダ「現場図面」を作成/.test(l.summary)), "変更履歴に残る");
  const c2 = await act(u("u_fd_staff"), () => FA.createAttachmentFolder({ parent: "order:o_fd", name: "現場図面" }));
  ok(c2.ok && /すでにあります/.test(c2.message ?? ""), "同じ名前はもう一度作らない");
  const c3 = await act(u("u_fd_staff"), () => FA.createAttachmentFolder({ parent: "order:o_fd", name: "未分類" }));
  ok(!c3.ok && /使えません/.test(c3.error ?? ""), "使えない名前は断る");
  const c4 = await act(u("u_fd_staff"), () => FA.createAttachmentFolder({ parent: "expense:exp_fd", name: "領収書" }));
  ok(!c4.ok, "経費の証憑にはフォルダを作らない");
  const c5 = await act(u("u_fd_other"), () => FA.createAttachmentFolder({ parent: "order:o_fd", name: "契約書" }));
  ok(c5.ok, "ほかの店舗の社員も案件のフォルダを作れる (全社員が全店舗の案件を変更できる決まり)");

  // 移す
  const m1 = await act(u("u_fd_staff"), () => FA.moveAttachmentsToFolder({ ids: ["att_fd_2"], folder: "現場図面", parent: "order:o_fd" }));
  eq([m1.ok, a("att_fd_2").folder], [true, "現場図面"], "1 件をフォルダへ移す");
  const m2 = await act(u("u_fd_staff"), () => FA.moveAttachmentsToFolder({ ids: ["att_fd_1", "att_fd_3"], folder: "施工前の写真", parent: "order:o_fd" }));
  eq([m2.ok, a("att_fd_1").folder, a("att_fd_3").folder], [true, "施工前の写真", "施工前の写真"], "まとめて移す (受注と見積のファイル)・新しいフォルダ");
  ok(F.registeredFolders(db(), { type: "order", id: "o_fd" }).some((f) => f.name === "施工前の写真"), "新しい名前のフォルダは登録先の記録にも作る (全部移しても残る)");
  ok(db().auditLogs.filter((l) => /施工前の写真」に移動/.test(l.summary)).length === 2, "移動は記録ごとに変更履歴 (受注・見積)");
  const m3 = await act(u("u_fd_staff"), () => FA.moveAttachmentsToFolder({ ids: ["att_fd_1", "att_fd_exp"], folder: "現場図面", parent: "order:o_fd" }));
  ok(!m3.ok && a("att_fd_1").folder === "施工前の写真", "移せないファイル (経費のレシート) が混じると何も変えない");
  const m4 = await act(u("u_fd_gone"), () => FA.moveAttachmentsToFolder({ ids: ["att_fd_1"], folder: "", parent: "order:o_fd" }).catch((e) => ({ ok: false, error: String(e) })));
  ok(!m4.ok && a("att_fd_1").folder === "施工前の写真", "無効のアカウントは移せない");
  const m5 = await act(u("u_fd_staff"), () => FA.moveAttachmentsToFolder({ ids: ["att_fd_1"], folder: "", parent: "order:o_fd" }));
  ok(m5.ok && !("folder" in a("att_fd_1")), "未分類に戻す (folder = 空)");

  // 名前の変更・削除 (画面に出している記録すべて)
  const scope = ["order:o_fd", "quote:q_fd", "inquiry:none"];
  const r1 = await act(u("u_fd_staff"), () => FA.renameAttachmentFolder({ scope, from: "施工前の写真", to: "施工前" }));
  eq([r1.ok, a("att_fd_3").folder, F.registeredFolders(db(), { type: "order", id: "o_fd" }).some((f) => f.name === "施工前")], [true, "施工前", true], "名前を変えると、フォルダとファイル (見積のファイルも) の名前が変わる");
  const r2 = await act(u("u_fd_staff"), () => FA.renameAttachmentFolder({ scope, from: "施工前", to: "現場図面" }));
  ok(r2.ok && /まとめました/.test(r2.message ?? "") && a("att_fd_3").folder === "現場図面", "同じ名前のフォルダに変えるとまとめる");
  const r3 = await act(u("u_fd_staff"), () => FA.renameAttachmentFolder({ scope, from: "ないフォルダ", to: "x" }));
  ok(!r3.ok && /見つかりません/.test(r3.error ?? ""), "ないフォルダは変えない");
  const d1 = await act(u("u_fd_staff"), () => FA.deleteAttachmentFolder({ scope, name: "現場図面" }));
  ok(d1.ok && /未分類/.test(d1.message ?? "") && !a("att_fd_2").folder && !a("att_fd_3").folder && db().attachments.some((x) => x.id === "att_fd_2"), "フォルダを削除しても、中のファイルは消さずに未分類に戻す");
  ok(db().auditLogs.some((l) => /フォルダ「現場図面」を削除/.test(l.summary) && l.changes?.some((c) => c.field === "attachmentFolder")), "削除も変更履歴に残る");

  // 登録 (/api/attachments の folder)
  const R = await imp("app/api/attachments/route.ts");
  const upload = async (user, fields) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    fd.set("file", new File([Buffer.from("%PDF-1.4 test")], "見積の控え.pdf", { type: "application/pdf" }));
    globalThis.__testUser = user;
    try {
      const res = await R.POST(new Request("http://test.local/api/attachments", { method: "POST", body: fd }));
      return { status: res.status, body: await res.json() };
    } finally {
      globalThis.__testUser = undefined;
    }
  };
  const up1 = await upload(u("u_fd_staff"), { parentType: "order", parentId: "o_fd", folder: " 契約書 " });
  eq([up1.status, a(up1.body.id)?.folder], [200, "契約書"], "選んでいたフォルダに登録される");
  ok(db().auditLogs.some((l) => /フォルダ「契約書」/.test(l.summary)), "登録の変更履歴にフォルダ");
  const up2 = await upload(u("u_fd_staff"), { parentType: "order", parentId: "o_fd", folder: "未分類" });
  ok(up2.status === 400, "使えないフォルダの名前は断る");
  const up3 = await upload(u("u_fd_staff"), { parentType: "expense", parentId: "exp_fd", folder: "契約書" });
  ok(up3.status === 200 && !a(up3.body.id)?.folder, "経費の証憑はフォルダに入れない (未分類のまま)");
  const up4 = await upload(u("u_fd_staff"), { parentType: "order", parentId: "o_fd" });
  ok(up4.status === 200 && !a(up4.body.id)?.folder, "フォルダを選んでいなければ未分類");

  // 画面に渡す形
  const v1 = A.toView(db(), u("u_fd_staff"), a(up1.body.id));
  eq([v1.folder, v1.canMove], ["契約書", true], "画面に渡す形にフォルダと「移せる」");
  eq(A.toView(db(), u("u_fd_staff"), a("att_fd_exp")).canMove, false, "経費のレシートは移せない");
  eq(A.toView(db(), u("u_fd_gone"), a(up1.body.id)).canMove, false, "無効のアカウントは移せない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
