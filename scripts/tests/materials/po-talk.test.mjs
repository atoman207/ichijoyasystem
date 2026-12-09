// 実行: npm run test:materials (または node scripts/tests/materials/po-talk.test.mjs)
// 仕入先・協力業者とのやりとり (お客様のご要望 2026-12-09「■1 LINE・メールでの発注」):
// ① 連携番号で仕入先様の LINE (公式アカウントとの 1 対 1) を仕入先に登録 ② 仕入先様からの返信は発注した社員だけに通知 (LINE・メール・FAX)
// ③ 発注のトーク (全社員が見る) ④ お客様と仕入先のメッセージを分けて表示 ⑤ 発注書のメール送信。名前・番号はすべて架空
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-po-talk-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_|MAIL_)/.test(k)) delete process.env[k];

// LINE の偽物 (push・reply・写真の取得)
const calls = [];
const lineServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ path: req.url, body: body ? JSON.parse(body) : undefined });
    if (req.url.includes("/content")) {
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
});
await new Promise((r) => lineServer.listen(0, "127.0.0.1", r));
const lineBase = `http://127.0.0.1:${lineServer.address().port}`;

Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "po-talk-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  SESSION_SECRET: "test-secret-for-po-talk",
  APP_BASE_URL: "https://example.test",
  LINE_CHANNEL_ACCESS_TOKEN: "test-token",
  LINE_API_BASE: lineBase,
  LINE_DATA_API_BASE: lineBase,
  TZ: "Asia/Tokyo",
});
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
const T = await imp("lib/supplier-talk.ts");
const IN = await imp("lib/notify/inbound.ts");
const FEED = await imp("lib/inbound/feed.ts");
const MR = await imp("lib/inbound/mail-record.ts");
const PA = await imp("lib/actions/purchase-orders.ts");
const TA = await imp("lib/actions/supplier-talk.ts");
const PM = await imp("lib/po-mail.ts");
const ATT = await imp("lib/fax/attention.ts");
const LAPI = await imp("lib/notify/line-api.ts");
const P = await imp("lib/auth/permissions.ts");
const db = () => store.getDb();
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

const staffA = db().users.find((u) => u.active && u.role === "store_staff");
const S = staffA.storeId;
const staffB = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId !== S);
const manager = db().users.find((u) => u.active && u.role === "store_manager") ?? db().users.find((u) => u.active && u.role === "admin");
const admin = db().users.find((u) => u.active && u.role === "admin");
const KOGA = `U${"c".repeat(32)}`;
const CUST_LINE = `U${"d".repeat(32)}`;
await store.mutate((x) => {
  x.customers.push({ id: "c_pt1", code: "C-99961", name: "架空 花子", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町8-8", storeId: S, type: "individual", preferredChannel: "line", firstContactChannel: "line", tags: [], notes: "", lineId: CUST_LINE, email: "hanako@example.test", createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_pt1", name: "架空畳材料", kind: "supplier", fax: "0963330000", email: "order@kakuu-tatami.example.test", contactName: "架空 一郎", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_pt2", name: "架空金物", kind: "supplier", active: true, createdAt: now, updatedAt: now });
});

section("① 連携番号 (src/lib/supplier-talk.ts)");
let code;
{
  const nums = T.poNumbersIn("ＰＯ－２０３１－０００７ 承りました / PO-2031-12 と po2031-0003");
  eq(nums, ["PO-2031-0007", "PO-2031-0012", "PO-2031-0003"], "本文の発注番号 (全角・桁の少ない番号・ハイフンなし)");
  const r = await act(staffA, () => TA.issueSupplierLinkCode("sup_pt1"));
  ok(r.err?.includes("店長・本部・管理者"), "店舗スタッフは連携番号を発行できない");
  const r2 = await act(manager, () => TA.issueSupplierLinkCode("sup_pt1"));
  code = T.activeLinkCode(db(), "sup_pt1")?.code;
  ok(Boolean(code) && /^\d{6}$/.test(code) && r2.msg?.includes(code), `店長が発行 (${r2.msg ?? r2.err})`);
  eq(T.matchLinkCode(db(), `一畳屋 ${code}`)?.supplierId, "sup_pt1", "「一畳屋 123456」も番号として読む");
  eq(T.matchLinkCode(db(), `連携番号：${code}です。`)?.supplierId, "sup_pt1", "「連携番号：123456です。」");
  eq(T.matchLinkCode(db(), `${code} 個の在庫はありますか？よろしくお願いします`), undefined, "長い文の中の数字は番号にしない");
  eq(T.matchLinkCode(db(), "000000"), undefined, "発行していない番号は番号にしない");
  eq(T.matchLinkCode(db(), code, Date.now() + 15 * 86_400_000), undefined, "14 日を過ぎた番号は使えない");
  const before = code;
  await store.mutate((x) => T.issueLinkCode(x, "sup_pt1", manager.id));
  code = T.activeLinkCode(db(), "sup_pt1").code;
  ok(code !== before && T.matchLinkCode(db(), before) === undefined, "発行し直すと前の番号は使えなくなる");
}

section("① LINE で番号が届く → 仕入先に登録 (問い合わせにしない・応答のメッセージ)");
{
  const res = await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now(), replyToken: "rt1", source: { type: "user", userId: KOGA }, message: { id: "m1", type: "text", text: code } }]));
  eq(db().suppliers.find((s) => s.id === "sup_pt1").lineId, KOGA, "仕入先の LINE に登録");
  ok(!db().inquiries.some((i) => i.id === "inq_line_m1"), "番号のメッセージで問い合わせを作らない");
  eq(res.replies, [{ token: "rt1", text: IN.LINK_DONE_REPLY }], "仕入先様に連携の完了を返す (応答のメッセージ)");
  const item = FEED.inboundItems(db()).find((i) => i.id === "line_m1");
  eq([item?.party, item?.toUserIds, item?.href], ["supplier", [manager.id], "/purchase-orders/talk/sup_pt1"], "番号を発行した社員に「連携が完了」と知らせる");
  ok(T.matchLinkCode(db(), code) === undefined, "使った番号は二度使えない");
  await LAPI.replyLine(res.replies);
  ok(calls.some((c) => c.path === "/v2/bot/message/reply" && c.body.replyToken === "rt1"), "LINE の応答 API で返す");
}

section("② 発注書を LINE で送る → 仕入先様の返信は発注した社員だけ");
let po;
{
  const lines = JSON.stringify([{ name: "畳表 架空", code: "T-1", qty: "10", unit: "枚", itemCategory: "tatami" }]);
  const r = await act(staffA, () => PA.savePurchaseOrder(null, form({ supplierId: "sup_pt1", issuedOn: today, deliveryPlace: "店舗入れ", storeId: S, lines, intent: "issue" })));
  ok(r.msg?.includes("発行しました"), `発注書を発行 (${r.msg ?? r.err})`);
  po = db().purchaseOrders.find((p) => p.supplierId === "sup_pt1");
  const s = await act(staffA, () => PA.sendPurchaseOrderByLine(po.id, form({ to: KOGA, confirm: "on" })));
  ok(s.msg?.includes("LINE で送信しました"), `LINE で送信 (${s.msg ?? s.err})`);
  const pushText = calls.filter((c) => c.path === "/v2/bot/message/push").at(-1)?.body?.messages?.[0]?.text ?? "";
  ok(pushText.includes("このトークにご返信"), "このトークへの返信をお願いする");

  const res = await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now() + 1000, source: { type: "user", userId: KOGA }, message: { id: "m2", type: "text", text: `${po.number} 承りました。12/20 納品予定です` } }]));
  const item = FEED.inboundItems(db()).find((i) => i.id === "line_m2");
  eq(item?.toUserIds, [staffA.id], "知らせる社員 = 発注した社員だけ");
  eq([item?.party, item?.ref, item?.href], ["supplier", `発注書 ${po.number} の返信`, "/purchase-orders/talk/sup_pt1"], "仕入先からの返信の印・発注書・発注のトーク");
  eq(res.pushes?.[0]?.userIds, [staffA.id], "プッシュ通知も発注した社員だけ");
  ok(FEED.inboundForUser(db(), staffA).some((i) => i.id === "line_m2"), "発注した社員のベルに出る");
  ok(!FEED.inboundForUser(db(), admin).some((i) => i.id === "line_m2"), "管理者のベルには出さない");
  ok(!staffB || !FEED.inboundForUser(db(), staffB).some((i) => i.id === "line_m2"), "ほかの店舗の社員のベルにも出さない");
  ok(db().commLogs.some((c) => c.id === "cl_line_m2" && c.supplierId === "sup_pt1"), "やりとりの記録に残す");

  await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now() + 2000, source: { type: "user", userId: KOGA }, message: { id: "m3", type: "text", text: "先日の分、1 枚追加できます" } }]));
  eq(FEED.inboundItems(db()).find((i) => i.id === "line_m3")?.toUserIds, [staffA.id], "発注番号がなくても、最近送った発注書の発注者に知らせる");

  const photo = await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now() + 3000, source: { type: "user", userId: KOGA }, message: { id: "m4", type: "image" } }]));
  eq(photo.talkFiles?.map((j) => [j.supplierId, j.logId]), [["sup_pt1", "cl_line_m4"]], "仕入先様の写真は発注のトークに保存する");
  const saved = await LAPI.saveTalkFiles(photo.talkFiles);
  const f = T.talkValue(db()).files?.cl_line_m4;
  ok(saved.saved === 1 && f?.key?.startsWith("supplier-talk/sup_pt1/") && fs.existsSync(path.join(work, "uploads", f.key)), "写真をこのサーバーに保存");
  ok(db().commLogs.find((c) => c.id === "cl_line_m4")?.body.includes("発注のトークに保存しました"), "やりとりの本文を「保存しました」に");
}

section("② 発注のない仕入先・お客様のメッセージ");
{
  await store.mutate((x) => {
    x.suppliers.find((s) => s.id === "sup_pt2").lineId = `U${"e".repeat(32)}`;
  });
  await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now(), source: { type: "user", userId: `U${"e".repeat(32)}` }, message: { id: "m5", type: "text", text: "年末の営業のお知らせです" } }]));
  const it = FEED.inboundItems(db()).find((i) => i.id === "line_m5");
  eq([it?.toUserIds, it?.storeId, it?.party], [undefined, "hq", "supplier"], "発注が見つからなければ、これまでどおり本部・管理者");
  ok(FEED.inboundForUser(db(), admin).some((i) => i.id === "line_m5"), "管理者に出る");
  await store.mutate((x) => IN.recordLineEvents(x, [{ type: "message", timestamp: Date.now(), source: { type: "user", userId: CUST_LINE }, message: { id: "m6", type: "text", text: "納品日を教えてください" } }]));
  eq(FEED.inboundItems(db()).find((i) => i.id === "line_m6")?.party, "customer", "お客様のメッセージは「お客様」");
  const groups = FEED.inboundBellGroups(FEED.inboundForUser(db(), admin));
  ok(groups.some((g) => g.channel === "line" && g.party === "supplier") && groups.some((g) => g.channel === "line" && !g.party), "ベルはお客様と仕入先を別の行にする");
  eq(FEED.inboundListHref("line", "supplier"), "/notices/inbound?channel=line&party=supplier", "一覧も相手で絞れる");
}

section("② メールの返信 (通知がオフでも仕入先のメールは記録)");
{
  const pushes = [];
  const skip = MR.recordMail(store.getDb(), { fromAddress: "hanako@example.test", subject: "質問", text: "こんにちは" }, { id: "mail_t_1", at: now, suppliersOnly: true, pushes });
  eq(skip, "skipped", "通知がオフのとき、お客様のメールは記録しない (今までどおり)");
  let rec;
  await store.mutate((x) => {
    rec = MR.recordMail(x, { fromAddress: "order@kakuu-tatami.example.test", fromName: "架空畳材料", subject: `Re: 【発注書】${po.number} 株式会社一畳屋`, text: "承知しました。" }, { id: "mail_t_2", at: new Date(Date.now() + 5000).toISOString(), suppliersOnly: true, pushes });
  });
  eq(rec, "recorded", "仕入先のメールは記録する");
  const it = FEED.inboundItems(db()).find((i) => i.id === "mail_t_2");
  eq([it?.toUserIds, it?.party, it?.href], [[staffA.id], "supplier", "/purchase-orders/talk/sup_pt1"], "メールの返信も発注した社員だけ");
  eq(pushes.map((p) => p.userIds), [[staffA.id]], "プッシュ通知の宛先");
  ok(db().commLogs.some((c) => c.id === "cl_mail_t_2" && c.supplierId === "sup_pt1" && c.channel === "email"), "やりとりの記録に残す");
}

section("② FAX の返信 (発注書への回答) のプッシュ通知は発注した社員だけ");
{
  const fax = { id: "fx_pt1", number: "FX-2031-9", direction: "inbound", status: "received", triage: "auto", remoteNumber: "0963330000", at: now, fileName: "a.pdf", contentType: "application/pdf", provider: "upload", orderIds: [], storeId: S, storeBy: "po", userId: "system", supplierId: "sup_pt1", purchaseOrderId: po.id, ai: { label: "business", summary: "納期回答", documentType: "注文請書" }, attempts: 0, events: [], createdAt: now, updatedAt: now };
  const plan = ATT.faxPushPlan(db(), fax);
  eq(plan?.userIds, [staffA.id], "発注した社員だけ");
  ok(plan?.body.startsWith("発注した社員あて"), "本文に「発注した社員あて」");
}

section("③ 発注のトーク: 全社員が見る・メッセージを送る");
{
  ok(P.canViewPurchaseOrder(staffB ?? manager, po) && P.canUseSupplierTalk(staffB ?? manager), "ほかの店舗の社員も発注書と発注のトークを見られる");
  ok(!staffB || !P.canEditPurchaseOrder(staffB, po), "変更・送信は自店舗の発注書だけ");
  const rows = T.supplierTalkRows(db(), "sup_pt1");
  ok(rows.some((r) => r.kind === "po" && r.channel === "line" && r.po?.number === po.number && r.userId === staffA.id), "発注書の送信 (誰が・どの発注書)");
  ok(rows.some((r) => r.kind === "in" && r.id === "cl_line_m2" && r.po?.number === po.number), "仕入先様の返信 (発注番号で発注書にひも付く)");
  ok(rows.some((r) => r.id === "cl_line_m4" && r.file?.key), "届いた写真");
  const u = staffB ?? manager;
  const r = await act(u, () => TA.sendSupplierTalk("sup_pt1", form({ to: "line", po: po.id, body: "納期を 1 日早められますか" })));
  ok(r.msg?.includes("送信しました"), `ほかの店舗の社員も送れる (${r.msg ?? r.err})`);
  const sent = calls.filter((c) => c.path === "/v2/bot/message/push").at(-1)?.body;
  ok(sent?.to === KOGA && sent.messages[0].text.includes(`【${po.number}】`) && sent.messages[0].text.includes(u.name), "LINE で送る (発注番号・送った社員の名前)");
  ok(T.supplierTalkRows(db(), "sup_pt1").some((x) => x.kind === "out" && x.userId === u.id && x.po?.number === po.number), "送ったメッセージもトークに残る");
  const memo = await act(staffA, () => TA.sendSupplierTalk("sup_pt1", form({ to: "memo", body: "電話で 12/20 着を確認" })));
  ok(memo.msg?.includes("記録しました"), "送らずに記録だけ残す");
  const bad = await act(staffA, () => TA.sendSupplierTalk("sup_pt2", form({ to: "email", body: "x" })));
  ok(bad.err?.includes("送り先を選んで"), "メールの登録がない仕入先にメールでは送れない");
  const list = T.talkSuppliers(db());
  ok(list[0] && ["sup_pt1", "sup_pt2"].includes(list[0].supplier.id) && list.some((x) => x.supplier.id === "sup_pt1" && x.orders === 1), "トークの一覧 (発注の件数)");
  const unlink = await act(staffA, () => TA.unlinkSupplierLine("sup_pt1", form({ confirm: "on" })));
  ok(unlink.err?.includes("店長・本部・管理者"), "LINE の登録を外せるのは店長以上");
}

section("⑤ 発注書をメールで送る");
{
  eq(PM.poMailSubject(db(), po).startsWith(`【発注書】${po.number}`), true, "件名に発注番号 (返信の照合に使う)");
  const t = PM.poMailText(db(), po, "急ぎでお願いします");
  ok(t.includes("架空畳材料 御中") && t.includes("架空 一郎 様") && t.includes("添付いたします") && t.includes("急ぎでお願いします") && t.includes("このメールへのご返信"), "本文 (宛名・担当者・添付・ひとこと・返信のお願い)");
  const noConfirm = await act(staffA, () => PA.sendPurchaseOrderByMail(po.id, form({ to: "order@kakuu-tatami.example.test" })));
  ok(noConfirm.err?.includes("確認のチェック"), "確認のチェックが要る");
  const badAddr = await act(staffA, () => PA.sendPurchaseOrderByMail(po.id, form({ to: "not-an-address", confirm: "on" })));
  ok(badAddr.err?.includes("形が正しくありません"), "メールアドレスの形を確かめる");
  const noSetting = await act(staffA, () => PA.sendPurchaseOrderByMail(po.id, form({ confirm: "on" })));
  ok(noSetting.err?.includes("メールの送信の設定がない"), "メールの設定がなければ送らずに知らせる (仕入先のメールアドレスが初期値)");
  const d = db().deliveries.find((x) => x.relatedType === "purchase_order" && x.relatedId === po.id && x.channel === "email");
  ok(d?.status === "skipped" && d.attachments?.[0]?.startsWith("発注書_"), "送信履歴に添付の PDF の名前");
  if (staffB) {
    const other = await act(staffB, () => PA.sendPurchaseOrderByMail(po.id, form({ confirm: "on" })));
    ok(other.err?.includes("権限がありません"), "ほかの店舗の発注書は送れない");
  }
}

console.log(`\n${pass} passed, ${fails.length} failed`);
lineServer.close();
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
