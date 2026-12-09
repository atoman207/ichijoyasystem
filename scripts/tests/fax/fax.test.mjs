// 実行: npm run test:fax (または node scripts/tests/fax/fax.test.mjs)
// FAX の受信の運用 (お客様のご要望 2026-12-08「■8」) と発注書以外の FAX の送信 (「■9」):
// 店舗の FAX 番号で店舗を決める・店舗の社員全員が見る・誰か 1 人の「対応済み」で全員の未対応から消える・
// 判別できない FAX は本部・管理者が振り分ける・発注書への回答と見積書だけプッシュ通知・広告は知らせない・
// 任意の PDF・写真・帳票をまとめて FAX で送る (送信・FAX 機の記録・再送・自社の番号は断る・二重送信なし)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { PDFDocument } from "pdf-lib";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-fax-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_|PUSH_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "fax-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  SESSION_SECRET: "test-secret-for-fax",
  TZ: "Asia/Tokyo",
});
fs.symlinkSync(path.join(root, "src"), path.join(work, "src")); // 帳票のフォント (src/assets/fonts) を作業フォルダーから読む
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
    await fn();
    return { msg: null, err: null, url: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), url: u.pathname };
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

const store = await imp("lib/db/store.ts");
const L = await imp("lib/fax/lines.ts");
const ATT = await imp("lib/fax/attention.ts");
const IN = await imp("lib/fax/inbound.ts");
const OUT = await imp("lib/fax/outbound.ts");
const GEN = await imp("lib/fax/general.ts");
const NOTI = await imp("lib/fax/notify.ts");
const SAVE = await imp("lib/fax/lines-save.ts");
const A = await imp("lib/actions/fax.ts");
const PERM = await imp("lib/auth/permissions.ts");
const storage = await imp("lib/storage.ts");
const db = () => store.getDb();
const fx = (id) => db().faxMessages.find((f) => f.id === id);

// 架空の番号 (店舗の FAX 番号はコードに書かない)
const stores = db().stores;
const A1 = stores.find((s) => s.kind !== "hq").id;
const B1 = stores.find((s) => s.kind !== "hq" && s.id !== A1).id;
const nameA = stores.find((s) => s.id === A1).name;
const nameB = stores.find((s) => s.id === B1).name;
const staffA = db().users.filter((u) => u.active && u.storeId === A1 && u.role !== "admin" && u.role !== "hq_staff");
const staffB = db().users.find((u) => u.active && u.storeId === B1 && (u.role === "store_staff" || u.role === "store_manager"));
const hq = db().users.find((u) => u.active && u.role === "hq_staff") ?? db().users.find((u) => u.active && u.role === "admin");
const admin = db().users.find((u) => u.active && u.role === "admin");
ok(staffA.length >= 2 && staffB && hq && admin, "サンプルの社員 (店舗 A に 2 人以上・店舗 B・本部・管理者) がいる");
const a1 = staffA[0];
const a2 = staffA[1];

section("店舗の FAX 番号 (1 行「店舗, 番号」・書かれた区切りのまま・重複と誤りは断る)");
{
  const parsed = L.parseFaxLines(`${nameA}, 0968-11-2233\n${nameB}, 096-999-1111\n本社, 096-999-2222\n# メモ\n`, stores);
  eq(parsed.errors, [], "誤りなし");
  eq(parsed.lines.map((l) => [l.storeId, l.number, l.written]), [[A1, "0968112233", "0968-11-2233"], [B1, "0969991111", "096-999-1111"], ["hq", "0969992222", "096-999-2222"]], "店舗・数字・書かれた形 (本社 = 本部)");
  const bad = L.parseFaxLines(`${nameA}, 123\nどこか, 096-999-3333\n${nameB}, 0968-11-2233\n${nameA}, 0968112233`, stores);
  eq(bad.errors.length, 3, "番号の誤り・店舗なし・同じ番号の 2 行目を断る");
  const msg = await SAVE.writeFaxLines(admin.id, parsed.lines);
  ok(/3 件/.test(msg), "保存した");
  eq(L.storeOfLine(db(), "0968-11-2233"), A1, "届いた番号 → 店舗");
  eq(L.storeOfLine(db(), "+81-96-999-1111"), B1, "+81 の番号も");
  eq(L.storeOfLine(db(), "0960000000"), undefined, "一覧にない番号は決めない");
  eq(L.lineLabel(L.faxLines(db())[0]), "0968-11-2233", "市外局番 4 桁の区切りのまま表示");
  ok(L.ownFaxNumbers(db()).has("0969992222"), "自社の番号に本部の番号も入る");
  eq(await SAVE.writeFaxLines(admin.id, parsed.lines), "変更はありませんでした", "同じ内容は書かない");
}

section("書類に書かれた宛先から店舗 (1 店舗だけ当たるとき)");
{
  eq(L.storeFromAddressee(stores, `株式会社一畳屋 ${nameA} 御中`), A1, "〇〇店 御中");
  eq(L.storeFromAddressee(stores, "一畳屋 本社 御中"), "hq", "本社 = 本部");
  eq(L.storeFromAddressee(stores, `${nameA}・${nameB} 御中`), undefined, "2 店舗の名前なら決めない");
  eq(L.storeFromAddressee(stores, "株式会社一畳屋 御中"), undefined, "店舗の名前がなければ決めない");
}

section("受信: 届いた番号の店舗あて (店舗の社員全員が見る・他店舗と不要は見えない)");
const pdf = async (text = "FAX") => {
  const d = await PDFDocument.create();
  d.addPage([595, 842]).drawText(text);
  return Buffer.from(await d.save());
};
const toA = (await IN.receiveFax({ provider: "mock", providerId: "in-1", from: "0965551234", to: "0968-11-2233", receivedAt: new Date().toISOString(), bytes: await pdf(), userId: "system" })).fax;
{
  eq([toA.storeId, toA.storeBy, toA.triage], [A1, "line", "review"], "店舗 A の番号 → 店舗 A (未登録の番号なので要確認)");
  ok(PERM.canViewFax(a1, toA) && PERM.canViewFax(a2, toA), "店舗 A の社員 2 人とも見られる (要確認でも)");
  ok(!PERM.canViewFax(staffB, toA), "店舗 B の社員は見られない");
  ok(PERM.canViewFax(hq, toA), "本部は全店舗の FAX を見られる");
  eq(fx(toA.id).localNumber, "0968112233", "届いた番号を残す");
}
const unknown = (await IN.receiveFax({ provider: "mock", providerId: "in-2", from: "0965559876", to: "0960000000", receivedAt: new Date().toISOString(), bytes: await pdf(), userId: "system" })).fax;
{
  ok(ATT.isUnrouted(unknown), "番号で決まらない FAX は振り分け待ち (本部)");
  ok(!PERM.canViewFax(a1, unknown), "振り分け待ちの FAX は店舗の社員には見えない");
}

section("未対応の通知: 店舗の社員全員 → 誰か 1 人が対応済みで全員から消える・広告と AI の判定待ちは知らせない");
{
  // AI の判定のあと (業務関連)
  await store.mutate((x) => {
    const a = x.faxMessages.find((f) => f.id === toA.id);
    a.aiPending = false;
    a.ai = { label: "business", confidence: 0.9, reason: "", poNumbers: [], orderNumbers: [], provider: "test", at: new Date().toISOString() };
    const u = x.faxMessages.find((f) => f.id === unknown.id);
    u.aiPending = false;
    u.ai = { label: "business", confidence: 0.9, reason: "", poNumbers: [], orderNumbers: [], provider: "test", at: new Date().toISOString() };
  });
  eq(ATT.faxAttention(db(), a1).store.map((f) => f.id), [toA.id], "社員 1 の未対応に入る");
  eq(ATT.faxAttention(db(), a2).store.map((f) => f.id), [toA.id], "社員 2 の未対応にも入る");
  eq(ATT.faxAttention(db(), staffB).store.length, 0, "店舗 B には出ない");
  eq(ATT.faxAttention(db(), hq).sort.map((f) => f.id), [unknown.id], "振り分け待ちは本部・管理者に出る");
  eq(ATT.faxAttention(db(), a1).sort.length, 0, "振り分け待ちは店舗の社員には出ない");
  const r = await act(a1, () => A.checkFax(toA.id, form({})));
  ok(!r.err && /対応済み/.test(r.msg ?? ""), "社員 1 が対応済みにした");
  eq(ATT.faxAttention(db(), a2).store.length, 0, "社員 2 の未対応からも消えた");
  eq(fx(toA.id).checkedBy, a1.id, "誰が対応したかを残す");
  const again = await act(a2, () => A.checkFax(toA.id, form({})));
  ok(/すでに対応済み/.test(again.err ?? ""), "2 人目は「すでに対応済み」");
  const back = await act(a2, () => A.uncheckFax(toA.id, form({})));
  ok(!back.err, "未対応に戻せる");
  eq(ATT.faxAttention(db(), a1).store.map((f) => f.id), [toA.id], "未対応に戻すとまた全員に出る");
  await act(a2, () => A.checkFax(toA.id, form({})));
  // 広告は知らせない
  const ad = (await IN.receiveFax({ provider: "mock", providerId: "in-ad", from: "0965550000", to: "0968112233", receivedAt: new Date().toISOString(), bytes: await pdf(), userId: "system" })).fax;
  eq(ATT.faxAttention(db(), a1).store.length, 0, "AI の判定待ちは知らせない");
  await store.mutate((x) => {
    const a = x.faxMessages.find((f) => f.id === ad.id);
    a.aiPending = false;
    a.ai = { label: "ad", confidence: 0.95, reason: "", poNumbers: [], orderNumbers: [], provider: "test", at: new Date().toISOString() };
  });
  eq(ATT.faxAttention(db(), a1).store.length, 0, "広告・営業の FAX は知らせない");
  ok(PERM.canViewFax(a1, fx(ad.id)), "広告も店舗の社員は一覧で見られる");
}

section("振り分け: 本部・管理者だけ。振り分けた店舗の社員全員の未対応に入る");
{
  const deny = await act(a1, () => A.assignFaxStore(unknown.id, form({ storeId: A1 })));
  ok(Boolean(deny.err), "店舗の社員は振り分けられない");
  const r = await act(hq, () => A.assignFaxStore(unknown.id, form({ storeId: B1 })));
  ok(!r.err && r.msg.includes(nameB), "本部が店舗 B に振り分けた");
  eq([fx(unknown.id).storeId, fx(unknown.id).storeBy], [B1, "manual"], "店舗と決め方 (手で振り分け)");
  ok(!ATT.isUnrouted(fx(unknown.id)), "振り分け待ちから外れた");
  eq(ATT.faxAttention(db(), staffB).store.map((f) => f.id), [unknown.id], "店舗 B の社員の未対応に入った");
  eq(ATT.faxAttention(db(), hq).sort.length, 0, "本部の振り分け待ちは 0");
  ok(db().auditLogs.some((l) => l.entityId === unknown.id && /振り分け/.test(l.summary)), "変更履歴に残る");
}

section("プッシュ通知: 発注書への回答・見積書だけ・同じ店舗に二度送らない・振り分けたら振り分けた店舗へ");
{
  const now = new Date().toISOString();
  await store.mutate((x) => {
    x.suppliers.push({ id: "sup_fx1", name: "架空 建材", kind: "supplier", fax: "0961112222", active: true, createdAt: now, updatedAt: now });
    x.purchaseOrders.push({ id: "po_fx1", number: "PO-2031-0001", supplierId: "sup_fx1", storeId: A1, status: "sent", version: 1, issuedOn: now.slice(0, 10), lines: [{ id: "l1", name: "架空の材料", qty: 1, unit: "本" }], orderIds: [], createdBy: a1.id, createdAt: now, updatedAt: now });
  });
  const reply = (await IN.receiveFax({ provider: "mock", providerId: "in-po", from: "0961112222", to: "0968112233", receivedAt: now, bytes: await pdf("PO-2031-0001"), text: "発注番号 PO-2031-0001 受注確認", userId: "system" })).fax;
  await IN.analyzeAndLink(reply.id);
  const r1 = fx(reply.id);
  eq([r1.purchaseOrderId, r1.storeId], ["po_fx1", A1], "発注番号で発注書にひも付き、発注書の店舗あて");
  // 発注書にひも付いた回答は、AI の判定 (AI のキーがない検証では unknown) にかかわらず、ひも付けた時点で知らせる
  ok(fx(reply.id).events.some((e) => e.kind === "notify" && e.storeId === A1), "ひも付けた時点で店舗 A へ知らせた (記録を残す)");
  const plan = ATT.faxPushPlan(db(), { ...fx(reply.id), events: [] });
  ok(plan && plan.kind === "po_reply" && plan.scope === A1, "発注書への回答は店舗 A へ知らせる");
  // お客様のご要望 2026-12-09「仕入先からの返信については、発注した社員のみに通知」
  eq(plan?.userIds, [a1.id], "宛先 = 発注した社員だけ (店舗 A のほかの社員・店舗 B には送らない)");
  ok(plan?.body.startsWith("発注した社員あて"), "本文に「発注した社員あて」");
  // 発注した社員が退職などで無効なら、これまでどおり店舗の社員全員
  const gone = ATT.faxPushPlan({ ...db(), users: db().users.map((u) => (u.id === a1.id ? { ...u, active: false } : u)) }, { ...fx(reply.id), events: [] });
  ok(gone && staffA.slice(1).every((u) => gone.userIds.includes(u.id)) && !gone.userIds.includes(staffB.id), "発注した社員がいなければ店舗 A の社員全員 (店舗 B は含まない)");
  ok(plan && plan.title.includes("PO-2031-0001") && plan.url === `/fax/${reply.id}`, "通知の文と開く画面");
  eq(await NOTI.notifyFax(reply.id), null, "同じ店舗には二度送らない");
  // 見積書 (振り分け待ち → 本部・管理者へ → 振り分けたら店舗へ)
  const quote = (await IN.receiveFax({ provider: "mock", providerId: "in-q", from: "0965557777", to: "0960000000", receivedAt: now, bytes: await pdf(), userId: "system" })).fax;
  await store.mutate((x) => {
    const q = x.faxMessages.find((f) => f.id === quote.id);
    q.aiPending = false;
    q.ai = { label: "business", confidence: 0.9, reason: "", documentType: "御見積書", summary: "クロス工事の見積", poNumbers: [], orderNumbers: [], provider: "test", at: now };
  });
  const p2 = ATT.faxPushPlan(db(), fx(quote.id));
  ok(p2 && p2.kind === "quote" && p2.scope === "sort" && p2.userIds.includes(hq.id) && !p2.userIds.includes(a1.id), "店舗の分からない見積書は本部・管理者へ");
  await NOTI.notifyFax(quote.id);
  await act(hq, () => A.assignFaxStore(quote.id, form({ storeId: A1 })));
  ok(fx(quote.id).events.some((e) => e.kind === "notify" && e.storeId === A1), "振り分けたら店舗 A の社員へ改めて知らせた");
  // ほかの FAX は知らせない
  eq(ATT.faxPushPlan(db(), fx(toA.id)), null, "発注書の回答・見積書でない FAX はプッシュ通知しない");
  eq(ATT.faxPushKind({ ...fx(quote.id), ai: { ...fx(quote.id).ai, label: "ad" } }), undefined, "広告はプッシュ通知しない");
  eq(ATT.faxPushPlan(db(), { ...fx(quote.id), events: [], checkedAt: now }), null, "対応済みの FAX は知らせない");
}

section("書類の宛先 (AI の読み取り) で店舗を決める");
{
  const u = (await IN.receiveFax({ provider: "mock", providerId: "in-addr", from: "", to: "", receivedAt: new Date().toISOString(), bytes: await pdf(), userId: "system" })).fax;
  ok(ATT.isUnrouted(u), "番号なし → 振り分け待ち");
  // AI の結果を入れて、ひも付けの処理 (autoLink のあとの宛先の判別) と同じ決まりを確かめる
  const hit = L.storeFromAddressee(db().stores, `一畳屋 ${nameB} 御中`);
  eq(hit, B1, "宛先の店舗名から店舗 B");
}

section("■9 発注書以外の FAX の送信 (PDF・写真・帳票をまとめる)");
{
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwH4QZYAwAP0sF+yA3LhsAAAAASUVORK5CYII=", "base64");
  const st1 = await GEN.stageFaxFile(a1, await pdf("doc"), "会合の出欠.pdf");
  const st2 = await GEN.stageFaxFile(a1, png, "写真.png");
  eq([st1.pages, st2.contentType], [1, "image/png"], "預けた (PDF 1 ページ・写真)");
  let refused = "";
  try {
    await GEN.stageFaxFile(a1, Buffer.from("hello"), "x.txt");
  } catch (e) {
    refused = e.message;
  }
  ok(/PDF・JPEG・PNG/.test(refused), "PDF・写真以外は預からない");
  const composed = await GEN.composeFaxPdf([
    { name: "a.pdf", bytes: await pdf(), contentType: "application/pdf" },
    { name: "b.png", bytes: png, contentType: "image/png" },
  ]);
  eq(composed.pages, 2, "PDF のページ + 写真 1 枚 = 2 ページ");
  const doc = await PDFDocument.load(composed.bytes);
  const [w, h] = [doc.getPage(1).getWidth(), doc.getPage(1).getHeight()];
  ok(Math.round(w) === 842 && Math.round(h) === 595, "横長の写真は A4 横に収める");

  // 未接続: 送信は断り、FAX 機の記録はできる
  delete process.env.FAX_PROVIDER;
  const base = { to: "096-555-4321", toName: "架空工業 御中", subject: "栄工業団地 会合の出欠", storeId: A1, orderIds: [], staged: [{ id: st1.id, name: st1.name }, { id: st2.id, name: st2.name }], docs: [], key: "k-1", mode: "send" };
  let offErr = "";
  try {
    await GEN.sendGeneralFax(a1, base);
  } catch (e) {
    offErr = e.message;
  }
  ok(/未接続/.test(offErr), "FAX サービスが未接続なら送信は断る");
  const man = await GEN.sendGeneralFax(a1, { ...base, mode: "manual" });
  eq([man.status, man.provider, man.pages, man.storeId, man.subject, man.purchaseOrderId], ["manual", "manual", 2, A1, "栄工業団地 会合の出欠", undefined], "FAX 機の記録 (まとめた PDF 2 ページ・件名・店舗 A)");
  eq(man.localNumber, "0968112233", "送信元は店舗 A の番号");
  ok((await storage.readObject(man.fileKey))?.length > 100, "まとめた PDF を保存");
  ok(!(await storage.readObject(`fax/staging/${a1.id}/${st1.id}`)), "預けたファイルは消した");
  const dup = await GEN.sendGeneralFax(a1, { ...base, mode: "manual" });
  eq(dup.id, man.id, "同じ操作キーの 2 回目は同じ記録 (二重にしない)");
  ok(PERM.canViewFax(a2, man) && !PERM.canViewFax(staffB, man), "送った FAX は店舗 A の社員が見られる (店舗 B は見えない)");

  // 接続 (模擬): 送信 → 処理中、自社の番号は断る、失敗の再送
  process.env.FAX_PROVIDER = "mock";
  const st3 = await GEN.stageFaxFile(a1, await pdf("reply"), "回答.pdf");
  const sent = await GEN.sendGeneralFax(a1, { ...base, key: "k-2", staged: [{ id: st3.id, name: st3.name }] });
  eq([sent.status, sent.provider, sent.attempts], ["sending", "mock", 1], "FAX サービスへ依頼した (処理中)");
  const st4 = await GEN.stageFaxFile(a1, await pdf(), "x.pdf");
  let own = "";
  try {
    await GEN.sendGeneralFax(a1, { ...base, to: "096-999-1111", key: "k-3", staged: [{ id: st4.id, name: "x.pdf" }] });
  } catch (e) {
    own = e.message;
  }
  ok(/自社/.test(own), "店舗の FAX 番号には送らない");
  let other = "";
  try {
    await GEN.sendGeneralFax(a1, { ...base, storeId: B1, key: "k-4", staged: [{ id: st4.id, name: "x.pdf" }] });
  } catch (e) {
    other = e.message;
  }
  ok(/店舗/.test(other), "店舗の社員はほかの店舗の名前で送れない");
  let stolen = "";
  try {
    await GEN.sendGeneralFax(staffB, { ...base, storeId: B1, key: "k-5", staged: [{ id: st4.id, name: "x.pdf" }] });
  } catch (e) {
    stolen = e.message;
  }
  ok(/見つかりません/.test(stolen), "ほかの人が預けたファイルは使えない");
  const failed = await GEN.sendGeneralFax(a1, { ...base, to: "096-555-0000", key: "k-6", staged: [{ id: st4.id, name: "x.pdf" }] });
  eq(failed.status, "failed", "送信の失敗 (模擬: 使われていない番号)");
  ok(OUT.canRetryFax(db(), a2, failed) && !OUT.canRetryFax(db(), staffB, failed), "再送できるのは送った店舗の社員 (ほかの店舗は不可)");
  const retried = await OUT.retryFaxSend(a2, failed.id, false);
  ok(retried.attempts === 2, "発注書のない FAX も再送できる (送った内容のまま)");

  // 画面の操作 (確認のチェックがないと送らない)
  const st5 = await GEN.stageFaxFile(a1, await pdf(), "y.pdf");
  const noConfirm = await act(a1, () => A.sendFaxDocument(form({ to: "0965554321", files: `${st5.id}|y.pdf`, key: "k-7", mode: "manual", storeId: A1 })));
  ok(/確認のチェック/.test(noConfirm.err ?? ""), "送信先の確認のチェックがなければ断る");
  const ok1 = await act(a1, () => A.sendFaxDocument(form({ to: "0965554321", toName: "架空 御中", files: `${st5.id}|y.pdf`, key: "k-8", mode: "manual", storeId: B1, confirmTo: "on" })));
  ok(!ok1.err && ok1.url?.startsWith("/fax/fax_"), "画面から送った (FAX の画面へ)");
  const made = db().faxMessages.find((f) => f.idempotencyKey === "k-8");
  eq(made?.storeId, A1, "店舗の社員が選んだほかの店舗は使わず、自分の店舗");

  // 帳票 (見積書) を添える: 画面の PDF と同じ内容・出力の記録 (FAX で送信)
  const q = db().quotes.find((x) => !x.deleted);
  if (q) {
    const before = (db().docOutputs ?? []).length;
    const withDoc = await GEN.sendGeneralFax(admin, { ...base, storeId: q.storeId, key: "k-9", staged: [], docs: [{ kind: "quote", id: q.id }], mode: "manual" });
    ok(withDoc.pages >= 1, "見積書を FAX の PDF にした");
    ok((db().docOutputs ?? []).length === before + 1 && db().docOutputs.at(-1).via === "fax", "帳票の出力の記録 (FAX で送信)");
  } else ok(true, "サンプルに見積がないため帳票の確認を省略");
  eq(GEN.parseDocTargets("q:abc,i:def,x:zzz,q:abc"), [{ kind: "quote", id: "abc" }, { kind: "invoice", id: "def" }], "帳票の指定を読む (知らない種類と重複は外す)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
process.exit(0);
