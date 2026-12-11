/**
 * 資料・写真のファイル名の変更・削除・ドラッグ＆ドロップのテスト (お客様のご要望 2026-11-30
 * 「取り込み後にファイル名の変更や削除ができるように」「パソコンの資料・画像をドラッグ＆ドロップで取り込めるように」)
 *   node scripts/tests/cases/attachments.test.mjs   (npm run test:cases)
 * - src/lib/attachment-name.ts: 名前の整え方 (拡張子は元のまま)・ドロップしたファイルの種類の確かめ
 * - src/lib/attachments.ts: canRemoveAttachment・canEditAttachmentInfo (店長はほかの店舗の案件も)
 * - src/lib/actions/attachments.ts: updateAttachmentInfo (変更履歴)・deleteAttachment
 * データは一時フォルダーの JSON (サンプルデータ)。AI・外部への送信は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-attachments-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "attachments-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-attachments",
  CRON_SECRET: "test-cron-attachments",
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
    const value = await fn();
    return { value, msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  return fd;
};

const N = await imp("lib/attachment-name.ts");

section("1. ファイル名の整え方 (拡張子は元のまま)");
{
  eq(N.cleanAttachmentName("施工前 和室", "IMG_1234.JPG"), "施工前 和室.jpg", "拡張子を書かなければ元の拡張子を足す (小文字)");
  eq(N.cleanAttachmentName("施工前.jpg", "IMG_1234.jpg"), "施工前.jpg", "同じ拡張子を書いても二重にしない");
  eq(N.cleanAttachmentName("施工前.jpeg", "IMG_1234.jpg"), "施工前.jpg", "jpeg と jpg は同じ種類");
  eq(N.cleanAttachmentName("見積.pdf", "photo.jpg"), "見積.pdf.jpg", "違う拡張子は名前の一部として残し、元の拡張子を足す (中身の種類は変わらない)");
  eq(N.cleanAttachmentName('  図面/1階:和室*"6畳"?<>|  ', "drawing.pdf"), "図面1階和室6畳.pdf", "使えない文字を外し、前後の空白を除く");
  eq(N.cleanAttachmentName("a\u0000b\tc   d", "x.png"), "ab c d.png", "制御文字を外し、空白はまとめる");
  eq(N.cleanAttachmentName("   ", "x.png"), null, "空なら null");
  eq(N.cleanAttachmentName(".jpg", "x.jpg"), null, "拡張子だけなら null");
  eq(N.cleanAttachmentName("...隠し", "x.pdf"), "隠し.pdf", "先頭の点は外す");
  const long = N.cleanAttachmentName("あ".repeat(300), "x.xlsx");
  ok(long.length === N.ATTACHMENT_NAME_MAX && long.endsWith(".xlsx"), "長い名前は上限まで (拡張子は残す)");
  eq(N.cleanAttachmentName("メモ", "README"), "メモ", "元に拡張子がなければそのまま");
  eq([N.stemOf("施工前.jpg"), N.extOf("施工前.JPG"), N.stemOf("README"), N.extOf("README")], ["施工前", "jpg", "README", ""], "入力欄の初期値 (拡張子を除いた名前)");
  eq(N.cleanAttachmentCaption("  和室6畳  "), "和室6畳", "メモの前後の空白を除く");
  eq(N.cleanAttachmentCaption("   "), undefined, "空のメモはなし");
}

section("2. ドラッグ＆ドロップしたファイルの種類");
{
  const ACCEPT = "image/*,.heic,.heif,.pdf,.xlsx,.xls,.docx,.doc,.pptx,.ppt,.csv,.txt";
  ok(N.matchesAccept({ name: "施工前.JPG", type: "image/jpeg" }, ACCEPT), "JPEG の写真");
  ok(N.matchesAccept({ name: "写真.jpg", type: "" }, ACCEPT), "種類が空でも拡張子が画像なら写真");
  ok(N.matchesAccept({ name: "図面.PDF", type: "application/pdf" }, ACCEPT), "PDF");
  ok(N.matchesAccept({ name: "見積.xlsx", type: "" }, ACCEPT), "Excel (種類が空)");
  ok(!N.matchesAccept({ name: "setup.exe", type: "application/x-msdownload" }, ACCEPT), "受け付けない種類");
  ok(!N.matchesAccept({ name: "現場の写真", type: "" }, ACCEPT), "フォルダー (拡張子も種類もない) は受け付けない");
  ok(!N.matchesAccept({ name: "図面.pdf", type: "application/pdf" }, "image/*"), "写真だけの欄 (整理整頓) は PDF を受け付けない");
  ok(N.matchesAccept({ name: "x.bin", type: "" }, ""), "accept が空ならすべて");
}

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const stores = db().stores.filter((s) => s.kind === "store");
const S = stores[0].id;
const S2 = stores[1].id;
const now = new Date().toISOString();
await store.mutate((x) => {
  const mk = (id, role, storeId) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId, active: true, createdAt: now, updatedAt: now });
  mk("u_at_admin", "admin", "hq");
  mk("u_at_mgr2", "store_manager", S2);
  mk("u_at_staff", "store_staff", S);
  mk("u_at_staff_b", "store_staff", S);
  mk("u_at_other", "store_staff", S2);
  x.customers.push({ id: "c_at_1", code: "C-99901", name: "架空 太郎", kana: "カクウ タロウ", phone: "", postalCode: "", address: "", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.orders.push({ id: "o_at_1", number: "O-2026-9901", customerId: "c_at_1", storeId: S, title: "表替え", category: "tatami", total: 1, status: "confirmed", progressNotes: [], workerIds: [], createdBy: "u_at_staff", createdAt: now, updatedAt: now });
  const att = (id, extra) => ({ id, parentType: "order", parentId: "o_at_1", customerId: "c_at_1", storeId: S, kind: "photo", fileName: "IMG_0001.JPG", contentType: "image/jpeg", size: 1, storageKey: `order/2026-11/${id}.jpg`, uploadedBy: "u_at_staff", uploadedAt: now, ...extra });
  x.attachments.push(att("att_at_1", { caption: "施工前" }));
  x.attachments.push(att("att_at_2", { kind: "file", fileName: "現場図面.pdf", contentType: "application/pdf" }));
  x.attachments.push(att("att_at_3", { fileName: "IMG_0003.jpg" }));
  x.attachments.push(att("att_at_4", { fileName: "IMG_0004.jpg", uploadedBy: "u_at_staff_b" }));
});
const u = (id) => db().users.find((x) => x.id === id);
const A = await imp("lib/attachments.ts");
const ACT = await imp("lib/actions/attachments.ts");
const a = (id) => db().attachments.find((x) => x.id === id);

section("3. 名前の変更・削除ができる人");
{
  const can = (uid, id) => [A.canEditAttachmentInfo(u(uid), db(), a(id)), A.canRemoveAttachment(u(uid), db(), a(id))];
  eq(can("u_at_staff", "att_at_1"), [true, true], "登録した本人: 名前の変更・削除");
  eq(can("u_at_staff_b", "att_at_1"), [true, false], "同じ店舗の社員 (登録した人ではない): 名前の変更だけ");
  eq(can("u_at_other", "att_at_1"), [true, false], "ほかの店舗の店舗スタッフ: 名前の変更だけ (2026-12-01: 全社員が全店舗の案件を変更できる。削除は登録した本人・店長・管理者)");
  eq(A.canEditAttachmentInfo({ ...u("u_at_other"), active: false }, db(), a("att_at_1")), false, "無効のアカウントは変更できない");
  eq(can("u_at_mgr2", "att_at_1"), [true, true], "ほかの店舗の店長: 案件を変更できるので両方 (2026-11-23 の決定)");
  eq(can("u_at_admin", "att_at_1"), [true, true], "管理者: 両方");
  const view = A.toView(db(), u("u_at_staff_b"), a("att_at_1"));
  eq([view.canEdit, view.canDelete], [true, false], "画面に渡す形にも canEdit・canDelete");
}

section("4. ファイル名・メモの変更 (updateAttachmentInfo)");
{
  const logs0 = db().auditLogs.length;
  const r1 = await act(u("u_at_staff_b"), () => ACT.updateAttachmentInfo("att_at_1", { fileName: "施工前 和室6畳", caption: "南側" }));
  eq(r1.value, { ok: true, fileName: "施工前 和室6畳.jpg" }, "拡張子を足して保存し、保存した名前を返す");
  eq([a("att_at_1").fileName, a("att_at_1").caption, a("att_at_1").contentType], ["施工前 和室6畳.jpg", "南側", "image/jpeg"], "名前とメモが変わり、種類はそのまま");
  const log = db().auditLogs.at(-1);
  ok(db().auditLogs.length === logs0 + 1 && log.action === "update" && log.entity === "order" && log.entityId === "o_at_1", "変更履歴は受注の記録に 1 件");
  eq(log.changes, [{ field: "fileName", before: "IMG_0001.JPG", after: "施工前 和室6畳.jpg" }, { field: "caption", before: "施工前", after: "南側" }], "変更履歴に変更前・変更後");
  ok(/名前を変更 \(IMG_0001\.JPG → 施工前 和室6畳\.jpg\)/.test(log.summary), "変更履歴の要約");

  const r2 = await act(u("u_at_staff"), () => ACT.updateAttachmentInfo("att_at_1", { fileName: "施工前 和室6畳.jpg", caption: "南側" }));
  ok(r2.value.ok && db().auditLogs.length === logs0 + 1, "変わっていなければ変更履歴を残さない");

  const r3 = await act(u("u_at_staff"), () => ACT.updateAttachmentInfo("att_at_1", { fileName: "施工前 和室6畳", caption: "" }));
  ok(r3.value.ok && a("att_at_1").caption === undefined && db().auditLogs.at(-1).summary.includes("メモを変更"), "メモを空にすると消える (名前は同じ)");

  const r4 = await act(u("u_at_staff"), () => ACT.updateAttachmentInfo("att_at_2", { fileName: "  ", caption: "" }));
  ok(!r4.value.ok && /入力/.test(r4.value.error) && a("att_at_2").fileName === "現場図面.pdf", "空の名前は断る");

  const r5 = await act(u("u_at_other"), () => ACT.updateAttachmentInfo("att_at_2", { fileName: "2階 現場図面" }));
  ok(r5.value.ok && a("att_at_2").fileName === "2階 現場図面.pdf" && db().auditLogs.at(-1).userId === "u_at_other", "ほかの店舗の店舗スタッフも変更できる (変更履歴に変えた人が残る)");

  const r6 = await act(u("u_at_staff"), () => ACT.updateAttachmentInfo("att_none", { fileName: "x" }));
  ok(!r6.value.ok && /見つかりません/.test(r6.value.error), "削除されたファイルは知らせる");

  const r7 = await act(u("u_at_mgr2"), () => ACT.updateAttachmentInfo("att_at_2", { fileName: "1階 現場図面" }));
  ok(r7.value.ok && a("att_at_2").fileName === "1階 現場図面.pdf" && a("att_at_2").caption === undefined, "ほかの店舗の店長も変更できる (メモを送らなければメモはそのまま)");
}

section("5. 削除 (deleteAttachment)");
{
  const r1 = await act(u("u_at_staff_b"), () => ACT.deleteAttachment("att_at_3", form({ returnTo: "/orders/o_at_1" })));
  ok(a("att_at_3") && /登録した本人・店長・管理者/.test(r1.err ?? ""), "登録した人でない店舗スタッフは削除できない");
  const r2 = await act(u("u_at_mgr2"), () => ACT.deleteAttachment("att_at_3", form({ returnTo: "/orders/o_at_1" })));
  ok(!a("att_at_3") && /削除しました/.test(r2.msg ?? ""), "ほかの店舗の店長は削除できる");
  ok(db().auditLogs.at(-1).action === "delete" && db().auditLogs.at(-1).summary.includes("IMG_0003.jpg"), "削除も変更履歴に残す");
  const r3 = await act(u("u_at_staff_b"), () => ACT.deleteAttachment("att_at_4", form({ returnTo: "/orders/o_at_1" })));
  ok(!a("att_at_4") && /削除しました/.test(r3.msg ?? ""), "登録した本人は削除できる");
}

section("6. 写真の向きを 90 度単位で回して保存 (rotateAttachment。お客様のご要望 2026-12-11「■9」)");
{
  const sharp = (await import("sharp")).default;
  const storage = await imp("lib/storage.ts");
  const R = await imp("lib/attachment-rotate.ts");
  // 横 300 × 縦 200 の写真 (左半分が赤・右半分が青)
  const px = Buffer.alloc(300 * 200 * 3);
  for (let y = 0; y < 200; y++) for (let x = 0; x < 300; x++) px.set(x < 150 ? [255, 0, 0] : [0, 0, 255], (y * 300 + x) * 3);
  const jpg = await sharp(px, { raw: { width: 300, height: 200, channels: 3 } }).jpeg().toBuffer();
  await storage.putObject("order/2026-12/att_at_5.jpg", jpg);
  await storage.putObject("order/2026-12/att_at_5_thumb.jpg", jpg);
  await store.mutate((x) => {
    x.attachments.push({ id: "att_at_5", parentType: "order", parentId: "o_at_1", customerId: "c_at_1", storeId: S, kind: "photo", fileName: "IMG_0005.jpg", contentType: "image/jpeg", size: jpg.length, storageKey: "order/2026-12/att_at_5.jpg", thumbKey: "order/2026-12/att_at_5_thumb.jpg", width: 300, height: 200, uploadedBy: "u_at_staff", uploadedAt: now });
    x.attachments.push({ id: "att_at_6", parentType: "order", parentId: "o_at_1", customerId: "c_at_1", storeId: S, kind: "photo", fileName: "anim.gif", contentType: "image/gif", size: 1, storageKey: "order/2026-12/att_at_6.gif", uploadedBy: "u_at_staff", uploadedAt: now });
  });
  eq([R.rotationCount("order/2026-12/att_at_5.jpg"), R.rotationCount("order/2026-12/att_at_5_r3.jpg"), R.rotationCount("order/2026-12/att_at_5_r4-9f3a.jpg")], [0, 3, 4], "保存の回数はキーの _r<回数> (以前の印なしのキーも読む)");
  eq(R.rotatedKeys("order/2026-12/att_at_5_r1-ab12.jpg", "att_at_5", "cd34"), { key: "order/2026-12/att_at_5_r2-cd34.jpg", thumbKey: "order/2026-12/att_at_5_r2-cd34_thumb.jpg", rev: 2 }, "回した写真は新しいキー (同じフォルダー・同じ拡張子・保存ごとに違う印)");
  eq(R.originalKeys({ id: "att_at_5", storageKey: "order/2026-12/att_at_5_r2-cd34.jpg" }), ["order/2026-12/att_at_5.jpg", "order/2026-12/att_at_5_thumb.jpg"], "登録したときのファイルの場所");
  eq(R.originalKeys({ id: "att_at_5", storageKey: "order/2026-12/att_at_5.jpg" }), [], "回していない写真は登録したときのファイルのまま");
  const v0 = A.toView(db(), u("u_at_staff_b"), a("att_at_5"));
  eq([v0.canRotate, v0.rev], [true, 0], "名前を変更できる社員は向きを変えられる (画面の版は 0)");
  eq(A.toView(db(), u("u_at_staff"), a("att_at_6")).canRotate, false, "GIF は回せない");

  const logs0 = db().auditLogs.length;
  const r1 = await act(u("u_at_staff_b"), () => ACT.rotateAttachment("att_at_5", 1));
  const x1 = a("att_at_5");
  ok(r1.value.ok && r1.value.rev === 1, "右に 90 度で保存できる (版 1)");
  ok(x1.width === 200 && x1.height === 300 && /^order\/2026-12\/att_at_5_r1-[a-z0-9]+\.jpg$/.test(x1.storageKey) && x1.thumbKey === x1.storageKey.replace(/\.jpg$/, "_thumb.jpg"), `縦と横が入れ替わり、本体と縮小画像は新しいキー (${x1.storageKey})`);
  const body1 = await storage.readObject(x1.storageKey);
  const meta1 = await sharp(body1).metadata();
  eq([meta1.width, meta1.height, meta1.format], [200, 300, "jpeg"], "保存した画像そのものが回っている (JPEG のまま)");
  // stats() は元の画像の値なので、切り出した画像を作ってから調べる
  const part = async (left, top) => (await sharp(await sharp(body1).extract({ left, top, width: 100, height: 60 }).toBuffer()).stats()).channels.map((c) => c.mean);
  const [topPx, bottomPx] = [await part(50, 20), await part(50, 220)];
  ok(topPx[0] > 200 && topPx[2] < 80 && bottomPx[2] > 200 && bottomPx[0] < 80, "右に 90 度: 左にあった赤が上・右にあった青が下になる");
  ok(x1.size === body1.length, "大きさ (バイト数) も新しい画像の値");
  ok((await storage.readObject("order/2026-12/att_at_5.jpg")) !== null && (await storage.readObject("order/2026-12/att_at_5_thumb.jpg")) !== null, "登録したときの写真は消さずに残す");
  const thumb1 = await sharp(await storage.readObject(x1.thumbKey)).metadata();
  ok(thumb1.height > thumb1.width, "縮小画像も作り直す (縦長)");
  const log = db().auditLogs.at(-1);
  ok(db().auditLogs.length === logs0 + 1 && log.userId === "u_at_staff_b" && /写真の向きを変更 \(IMG_0005\.jpg・右に 90 度\)/.test(log.summary) && log.changes[0].field === "rotation", "変更履歴に残す (誰が・どの写真を・どちらに)");
  eq(A.toView(db(), u("u_at_staff_b"), a("att_at_5")).rev, 1, "画面の版が変わる (URL の ?v= で読み直す)");

  // ほかの人が先に回した写真を、古い画面 (版 0) から回すと断る (回した向きを重ねない)
  const [k1, t1] = [x1.storageKey, x1.thumbKey];
  const rStale = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_at_5", 1, 0));
  ok(!rStale.value.ok && /ほかの人/.test(rStale.value.error) && a("att_at_5").storageKey === k1, "画面の版が古いときは断る");
  const r2 = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_at_5", 3, 1));
  const k2 = a("att_at_5").storageKey;
  const meta2 = await sharp(await storage.readObject(k2)).metadata();
  ok(r2.value.ok && r2.value.rev === 2 && /_r2-[a-z0-9]+\.jpg$/.test(k2) && meta2.width === 300 && meta2.height === 200, "左に 90 度で元の向きに戻せる (版 2)");
  ok((await storage.readObject(k1)) === null && (await storage.readObject(t1)) === null, "途中の向きのファイルは消す");
  ok((await storage.readObject("order/2026-12/att_at_5.jpg")) !== null, "登録したときの写真は残したまま");
  const r3 = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_at_5", 4));
  ok(!r3.value.ok && /変わっていません/.test(r3.value.error) && a("att_at_5").storageKey === k2, "1 周 (360 度) は何もしない");
  const r4 = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_at_6", 1));
  ok(!r4.value.ok && /回転できません/.test(r4.value.error), "GIF は断る");
  const r5 = await act({ ...u("u_at_other"), active: false }, () => ACT.rotateAttachment("att_at_5", 1));
  ok(!r5.value.ok && a("att_at_5").storageKey === k2, "変更できない人は断る");
  // 壊れた画像 (途中で切れた JPEG) は回さない
  await storage.putObject("order/2026-12/att_at_7.jpg", jpg.subarray(0, Math.floor(jpg.length / 2)));
  await store.mutate((x) => {
    x.attachments.push({ id: "att_at_7", parentType: "order", parentId: "o_at_1", customerId: "c_at_1", storeId: S, kind: "photo", fileName: "broken.jpg", contentType: "image/jpeg", size: 1, storageKey: "order/2026-12/att_at_7.jpg", uploadedBy: "u_at_staff", uploadedAt: now });
  });
  const r7 = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_at_7", 1));
  ok(!r7.value.ok && /読み取れません/.test(r7.value.error) && a("att_at_7").storageKey === "order/2026-12/att_at_7.jpg", "途中で切れた画像は回さない (写真はそのまま)");
  // 経費・仕入請求書の写真 (領収書・請求書 = 証憑) は受け取ったままにする
  const ev = { id: "att_at_8", parentType: "expense", parentId: "exp_none", storeId: S, kind: "photo", fileName: "receipt.jpg", contentType: "image/jpeg", size: 1, storageKey: "expense/2026-12/att_at_8.jpg", uploadedBy: "u_at_staff", uploadedAt: now };
  ok(!A.canRotateAttachment(u("u_at_staff"), db(), ev), "経費の領収書の写真は回さない");
  ok(!A.canRotateAttachment(u("u_at_staff"), db(), { ...ev, parentType: "purchase" }), "仕入請求書の写真は回さない");
  // 写真を削除すると、登録したときのファイルも一緒に消す
  const keepKey = a("att_at_5").storageKey;
  await act(u("u_at_staff"), () => ACT.deleteAttachment("att_at_5", form({ returnTo: "/orders/o_at_1" })));
  ok(!a("att_at_5") && (await storage.readObject(keepKey)) === null && (await storage.readObject("order/2026-12/att_at_5.jpg")) === null, "写真を削除すると、回した写真も登録したときの写真も消す");
  const r6 = await act(u("u_at_staff"), () => ACT.rotateAttachment("att_none", 1));
  ok(!r6.value.ok && /見つかりません/.test(r6.value.error), "削除された写真は知らせる");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
fs.rmSync(work, { recursive: true, force: true });
