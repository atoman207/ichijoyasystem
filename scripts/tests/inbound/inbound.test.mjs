/**
 * 外部から届いたメッセージの通知のテスト (お客様のご要望 2026-11-26「Slack・LINE・メールのメッセージをシステムの通知に」)
 *   node scripts/tests/inbound/inbound.test.mjs   (npm run test:inbound)
 * - src/lib/inbound/feed.ts: 通知の一覧 (1 件にまとめる・古いものを消す・見られる人・ベルの行)
 * - src/lib/notify/inbound.ts: LINE (1 対 1・グループ)・Chatwork の受信が通知になる
 * - src/lib/inbound/slack.ts: 署名・Slack の書式・ボットや編集を数えない・チャンネルの店舗・名前の取得
 * - src/lib/inbound/mail-record.ts・mail.ts: メールの記録と、偽物の IMAP サーバーでの受信 (読み取り専用 = EXAMINE・BODY.PEEK、
 *   2 回目は新しいメールだけ、日本語 (ISO-2022-JP) のメール、自分の送信・メールマガジン)
 * - src/lib/inbound/senders.ts・web-form.ts: 登録した差出人のメールだけを表示する・登録のない差出人は件数だけ・自社のドメインのなりすまし・
 *   一覧の貼り付けの読み取り・ホームページのお問い合わせのメール → 問合せ登録の確認待ち (お客様のご質問 2026-12-10「■15」)
 * データは一時フォルダーの JSON (サンプルデータ)。外部 (LINE・Slack・メールサーバー) には接続しない
 */
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-inbound-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|SLACK_|INBOUND_MAIL|MAIL_FROM|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "inbound-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  CHAT_DB_PATH: path.join(work, "chat.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-inbound",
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

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const F = await imp("lib/inbound/feed.ts");
const P = await imp("lib/auth/permissions.ts");

const stores = db().stores.filter((s) => s.kind !== "hq");
const [s1, s2] = stores;
const customer = db().customers.find((c) => c.storeId === s1.id);
const supplier = db().suppliers[0];
const order = db().orders.find((o) => o.storeId === s2.id) ?? db().orders[0];
await store.mutate((d) => {
  const c = d.customers.find((x) => x.id === customer.id);
  c.email = "yamada.customer@example.test";
  c.lineId = "U0000000000000000000000000000c001";
  if (supplier) {
    const s = d.suppliers.find((x) => x.id === supplier.id);
    s.email = "sales@supplier.example.test";
    s.chatworkRoomId = "998877";
  }
});
const user = (role, storeId, id = `u_${role}_${storeId}`) => ({ id, name: role, email: `${id}@example.test`, role, storeId, title: "", active: true });

/* ================================================================== */
section("通知の一覧 (feed.ts)");
{
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  await store.mutate((d) => {
    ok(F.addInbound(d, { id: "t_1", channel: "line", at: iso(1000), from: "A", text: "x".repeat(900), storeId: s1.id }), "1 件目を足す");
    ok(!F.addInbound(d, { id: "t_1", channel: "line", at: iso(1000), from: "A", text: "again", storeId: s1.id }), "同じ ID はもう一度足さない (再送)");
    F.addInbound(d, { id: "t_old", channel: "email", at: iso(40 * 86_400_000), from: "古い", text: "old", storeId: "hq" });
  });
  const items = F.inboundItems(db());
  ok(items.some((i) => i.id === "t_1") && !items.some((i) => i.id === "t_old"), "30 日より前のものは残さない");
  ok(items.find((i) => i.id === "t_1").text.length <= 600 && items.find((i) => i.id === "t_1").text.endsWith("…"), "本文は先頭 600 文字まで");
  const many = Array.from({ length: 520 }, (_, i) => ({ id: `m${i}`, channel: "line", at: iso(i * 1000), from: "x", text: "y", storeId: "hq" }));
  eq(F.trimInbound(many, now).length, F.INBOUND_MAX_ITEMS, "500 件まで (古いものから消す)");
  eq(F.inboundLine({ from: "山田 様", subject: "見積の件", text: "よろしく\nお願いします" }), "山田 様: 見積の件 — よろしく お願いします", "ベルの 1 行: 送り主・件名・本文");
  eq(F.inboundListHref("email"), "/notices/inbound?channel=email", "一覧の画面 (経路ごと)");
}

section("見られる人 (permissions.ts の canSeeInboundMessage)");
{
  ok(P.canSeeInboundMessage(user("admin", s1.id), "hq") && P.canSeeInboundMessage(user("admin", s1.id), s2.id), "管理者: すべて");
  ok(P.canSeeInboundMessage(user("hq_staff", "hq"), s2.id) && P.canSeeInboundMessage(user("hq_staff", "hq"), "hq"), "本部スタッフ: すべて");
  ok(P.canSeeInboundMessage(user("store_manager", s1.id), s1.id) && !P.canSeeInboundMessage(user("store_manager", s1.id), s2.id), "店長: 自店舗だけ");
  ok(P.canSeeInboundMessage(user("store_staff", s1.id), s1.id) && !P.canSeeInboundMessage(user("store_staff", s1.id), "hq"), "店舗スタッフ: 自店舗だけ (お店の決まらないものは見ない)");
  ok(!P.canSeeInboundMessage({ ...user("admin", s1.id), active: false }, s1.id), "無効のアカウントは見ない");
}

/* ================================================================== */
section("LINE・Chatwork の受信が通知になる (notify/inbound.ts)");
const IN = await imp("lib/notify/inbound.ts");
{
  const t = Date.now();
  const r = await store.mutate((d) =>
    IN.recordLineEvents(d, [
      { type: "message", timestamp: t, source: { type: "user", userId: customer.lineId ?? "U0000000000000000000000000000c001" }, message: { id: "70001", type: "text", text: "明日の訪問は 10 時でお願いします" } },
      { type: "message", timestamp: t + 1, source: { type: "user", userId: "U0000000000000000000000000000ffff" }, message: { id: "70002", type: "text", text: "畳の張替えの見積をお願いしたいです" } },
      { type: "message", timestamp: t + 2, source: { type: "user", userId: "U0000000000000000000000000000ffff" }, message: { id: "70003", type: "image" } },
    ]),
  );
  ok(r.recorded === 3, `LINE 3 件を受信 (${r.recorded})`);
  const it = (id) => F.inboundItems(db()).find((i) => i.id === id);
  const a = it("line_70001");
  eq([a?.channel, a?.from, a?.storeId, a?.href, a?.ref], ["line", `${customer.name} 様`, customer.storeId, `/notices/inbound/line/${encodeURIComponent(customer.lineId ?? "U0000000000000000000000000000c001")}`, "お客様"], "登録済みのお客様の LINE → そのお客様の店舗に知らせる・やり取りの画面");
  const b = it("line_70002");
  ok(b && b.from === "LINE のお客様 (未登録)" && b.href === "/notices/inbound/line/U0000000000000000000000000000ffff" && /確認待ち/.test(b.ref ?? ""), "未登録の相手 → 問合せ登録の確認待ち・やり取りの画面");
  ok(!db().inquiries.some((i) => i.id === "inq_line_70002"), "未登録の LINE は問い合わせを自動で作らない");
  ok(db().documents.some((d) => d.id === "doc_line_U0000000000000000000000000000ffff" && d.kind === "reception" && d.status === "extracted"), "未登録の LINE は確認待ちの受付に入る");
  const c = it("line_70003");
  ok(c && c.text === "[画像]" && c.href === b.href && /確認待ち/.test(c.ref ?? ""), "続きのメッセージ (画像) → 同じやり取り・本文は [画像]");
  const talks = F.groupInboundTalks(F.inboundItems(db()).filter((i) => i.channel === "line" && i.party !== "supplier"));
  const unreg = talks.find((row) => row.kind === "talk" && row.talk.key === "U0000000000000000000000000000ffff");
  ok(unreg && unreg.kind === "talk" && unreg.talk.items.length >= 2, "同じお客様の LINE は一つの会話にまとめる");
  ok(!talks.some((row) => row.kind === "item" && (row.item.id === "line_70002" || row.item.id === "line_70003")), "まとめた LINE はメッセージごとに並べない");

  // グループ (店舗別・ひも付け前)
  const gid = "C" + "a".repeat(32);
  await store.mutate((d) => IN.recordLineEvents(d, [{ type: "join", timestamp: t, source: { type: "group", groupId: gid } }]));
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === "line_groups");
    const g = row.value.groups.find((x) => x.id === gid);
    g.purpose = "store";
    g.storeId = s2.id;
    g.label = "店舗グループ";
  });
  await store.mutate((d) => IN.recordLineEvents(d, [{ type: "message", timestamp: t + 5, source: { type: "group", groupId: gid, userId: "Uzz" }, message: { id: "70010", type: "text", text: "今日の納品は終わりました" } }]));
  const g1 = it("line_70010");
  eq([g1?.storeId, g1?.fromDetail, g1?.from], [s2.id, "店舗グループ", "グループのメンバー"], "店舗別グループ → その店舗に知らせる (グループ名つき)");

  // 案件にひも付けたグループ
  const gid2 = "C" + "b".repeat(32);
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === "line_groups");
    row.value.groups.push({ id: gid2, kind: "group", label: "現場グループ", orderId: order.id, status: "joined", joinedAt: new Date(t).toISOString(), messageCount: 0, pending: [] });
  });
  await store.mutate((d) => IN.recordLineEvents(d, [{ type: "message", timestamp: t + 6, source: { type: "group", groupId: gid2, userId: "Uyy" }, message: { id: "70011", type: "text", text: "材料が届きました" } }]));
  const g2 = it("line_70011");
  eq([g2?.storeId, g2?.href, g2?.ref], [order.storeId, `/orders/${order.id}`, `案件 ${order.number}`], "案件のグループ → 案件の店舗・案件の画面");
  // ひも付けたときに保留を移す (notify = false) は通知を増やさない
  const before = F.inboundItems(db()).length;
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === "line_groups");
    const g = row.value.groups.find((x) => x.id === gid2);
    IN.recordLineGroupMessage(d, g, { id: "70099", at: new Date(t).toISOString(), type: "text", text: "前のメッセージ" }, false, false);
  });
  eq(F.inboundItems(db()).length, before, "保留のメッセージを案件に移すときは通知を増やさない");

  if (supplier) {
    const res = await store.mutate((d) => IN.recordChatworkEvent(d, { webhook_event_type: "message_created", webhook_event: { message_id: "555", room_id: "998877", account_id: "1", body: "納期は来週の火曜です", send_time: Math.floor(t / 1000) } }));
    const cw = it("cw_555");
    // 発注のない仕入先は本部・管理者に知らせる。開く画面は発注のトーク (全社員が見られる。お客様のご要望 2026-12-09)
    eq([res, cw?.channel, cw?.from, cw?.storeId, cw?.href, cw?.party], ["recorded", "chatwork", supplier.name, "hq", `/purchase-orders/talk/${supplier.id}`, "supplier"], "Chatwork の投稿 → 本部・管理者に知らせる・発注のトーク");
  }

  // 見る人ごと・ベルの行
  const mgr1 = user("store_manager", s1.id);
  const mgr2 = user("store_manager", s2.id);
  const seen1 = F.inboundForUser(db(), mgr1, { days: 7 }).map((i) => i.id);
  ok(seen1.includes("line_70001") && !seen1.includes("line_70010") && !seen1.includes("cw_555"), "店長 (お客様の店舗): お客様の LINE だけ (ほかの店舗・本部あては見ない)");
  const seen2 = F.inboundForUser(db(), mgr2, { days: 7 }).map((i) => i.id);
  ok(seen2.includes("line_70010") && seen2.includes("line_70011") && !seen2.includes("line_70001"), "店長 (ほかの店舗): 自店舗のグループ・案件だけ");
  const groups = F.inboundBellGroups(F.inboundForUser(db(), user("admin", s1.id), { days: 7 }));
  ok(groups.some((g) => g.channel === "line" && g.items.length >= 5) && (!supplier || groups.some((g) => g.channel === "chatwork")), "管理者のベル: 経路ごとに 1 行 (LINE・Chatwork)");
}

/* ================================================================== */
section("Slack (inbound/slack.ts)");
const SL = await imp("lib/inbound/slack.ts");
{
  const secret = "test-slack-signing";
  const body = JSON.stringify({ type: "event_callback" });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  ok(SL.verifySlackSignature(secret, body, ts, sig), "署名が合う");
  ok(!SL.verifySlackSignature(secret, body + " ", ts, sig), "本文が違えば断る");
  ok(!SL.verifySlackSignature("other", body, ts, sig), "鍵が違えば断る");
  ok(!SL.verifySlackSignature(secret, body, String(Number(ts) - 600), `v0=${createHmac("sha256", secret).update(`v0:${Number(ts) - 600}:${body}`).digest("hex")}`), "5 分より古い要求は断る (やり直しの攻撃)");
  eq(SL.slackPlainText("<@U01ABC> 確認お願いします <https://example.test/a|見積> &amp; <#C01XYZ|general> <!here>", { U01ABC: "亀井" }), "@亀井 確認お願いします 見積 & #general @here", "Slack の書式 → 読める文字");

  const base = Math.floor(Date.now() / 1000);
  const T = (n) => `${base + n}.000100`;
  const sid = (ch, n) => `slack_${ch}_${base + n}_000100`;
  const ev = (over) => ({ type: "event_callback", event_id: "Ev1", authorizations: [{ user_id: "UBOT", is_bot: true }], event: { type: "message", channel: "C0SLACK1", channel_type: "channel", user: "U01ABC", text: "店舗の在庫を確認してください", ts: T(0), ...over } });
  let r = await store.mutate((d) => SL.recordSlackEvent(d, ev({})));
  ok(r.recorded && r.user === "U01ABC" && r.channel === "C0SLACK1", "チャンネルのメッセージを記録し、名前を取得する ID を返す");
  const it = F.inboundItems(db()).find((i) => i.id === sid("C0SLACK1", 0));
  eq([it?.channel, it?.from, it?.fromDetail, it?.storeId], ["slack", "Slack のユーザー", "Slack のチャンネル", "hq"], "店舗を決めていないチャンネル → 本部・管理者");
  r = await store.mutate((d) => SL.recordSlackEvent(d, ev({})));
  ok(!r.recorded, "同じメッセージ (再送) は 1 件");
  for (const [over, label] of [[{ subtype: "message_changed", ts: T(1) }, "編集"], [{ bot_id: "B1", ts: T(2) }, "ボットの投稿"], [{ user: "UBOT", ts: T(3) }, "このアプリ自身の投稿"], [{ subtype: "channel_join", ts: T(4) }, "参加の知らせ"]]) {
    r = await store.mutate((d) => SL.recordSlackEvent(d, ev(over)));
    ok(!r.recorded, `${label} は通知にしない`);
  }
  r = await store.mutate((d) => SL.recordSlackEvent(d, ev({ subtype: "file_share", ts: T(5), files: [{ name: "現場.jpg" }] })));
  ok(r.recorded && F.inboundItems(db()).find((i) => i.id === sid("C0SLACK1", 5))?.text.includes("[ファイル] 現場.jpg"), "ファイルの共有は通知する (ファイル名つき)");
  // チャンネルの店舗を決める → その店舗に知らせる
  await store.mutate((d) => d.settings.push({ id: F.INBOUND_SETTINGS_ID, value: { slackStores: { C0SLACK1: s1.id } }, updatedBy: "t", updatedAt: new Date().toISOString() }));
  await store.mutate((d) => SL.recordSlackEvent(d, ev({ ts: T(6) })));
  eq(F.inboundItems(db()).find((i) => i.id === sid("C0SLACK1", 6))?.storeId, s1.id, "店舗を決めたチャンネル → その店舗");
  await store.mutate((d) => SL.recordSlackEvent(d, ev({ channel: "D0DM1", channel_type: "im", ts: T(7) })));
  eq(F.inboundItems(db()).find((i) => i.id === sid("D0DM1", 7))?.fromDetail, "DM", "DM は「DM」・本部・管理者");
  ok(F.slackSeenChannels(db()).C0SLACK1?.count >= 3 && !F.slackSeenChannels(db()).D0DM1, "届いたチャンネルの一覧 (設定で店舗を決める。DM は除く)");
  await store.mutate((d) => F.setSlackNames(d, { users: { U01ABC: "亀井" }, channels: { C0SLACK1: "現場連絡" } }));
  const named = F.inboundItems(db()).find((i) => i.id === sid("C0SLACK1", 0));
  eq([named?.from, named?.fromDetail, F.slackSeenChannels(db()).C0SLACK1?.name], ["亀井", "#現場連絡", "現場連絡"], "名前が分かったら送り主・チャンネル名を直す");

  // 名前の取得 (偽物の Slack API)
  const api = net.createServer((sock) => {
    sock.once("data", (buf) => {
      const line = buf.toString().split("\r\n")[0];
      const bodyJson = line.includes("users.info") ? { ok: true, user: { profile: { display_name: "平島" } } } : line.includes("conversations.info") ? { ok: true, channel: { name: "本部連絡" } } : { ok: false };
      const b = JSON.stringify(bodyJson);
      sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\nConnection: close\r\n\r\n${b}`);
    });
  });
  await new Promise((res) => api.listen(0, "127.0.0.1", res));
  process.env.SLACK_API_BASE = `http://127.0.0.1:${api.address().port}`;
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  const names = await SL.fetchSlackNames({ users: ["U02"], channels: ["C02"] });
  eq(names, { users: { U02: "平島" }, channels: { C02: "本部連絡" } }, "SLACK_BOT_TOKEN があれば送り主・チャンネルの名前を取得");
  delete process.env.SLACK_BOT_TOKEN;
  eq(await SL.fetchSlackNames({ users: ["U02"], channels: [] }), { users: {}, channels: {} }, "SLACK_BOT_TOKEN がなければ取得しない");
  api.close();
}

/* ================================================================== */
section("メールの記録 (mail-record.ts)");
const MR = await imp("lib/inbound/mail-record.ts");
const S = await imp("lib/inbound/senders.ts");
{
  ok(MR.isBulkMail({ listUnsubscribe: true }) && MR.isBulkMail({ precedence: "bulk" }) && MR.isBulkMail({ autoSubmitted: "auto-generated" }) && !MR.isBulkMail({ autoSubmitted: "no" }) && !MR.isBulkMail({}), "自動送信・メールマガジンの見分け");
  eq(MR.mailBodyText("ご連絡ありがとうございます。\n\n> 前のメール\n> 引用\n\n2026年11月25日 10:00 一畳屋 <info@example.test>:\n古い本文"), "ご連絡ありがとうございます。", "引用・前のメールの全文を外す");
  eq(MR.mailBodyText("本文\n-----Original Message-----\nFrom: x"), "本文", "Original Message 以下を外す");
  const at = new Date().toISOString();
  let r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "Yamada.Customer@example.test", fromName: "山田", subject: "見積について", text: "見積書を確認しました" }, { id: "mail_1_1", at }));
  const log = db().commLogs.find((c) => c.id === "cl_mail_1_1");
  const item = F.inboundItems(db()).find((i) => i.id === "mail_1_1");
  ok(r === "recorded" && log?.customerId === customer.id && log?.channel === "email" && log?.direction === "inbound", "お客様のメール → やりとり履歴 (受信) にも残す (アドレスの大文字小文字は区別しない)");
  eq([item?.from, item?.storeId, item?.href, item?.subject], [`${customer.name} 様`, customer.storeId, `/customers/${customer.id}`, "見積について"], "お客様のメール → その店舗に知らせる・お客様の画面");
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "yamada.customer@example.test", subject: "見積について", text: "x" }, { id: "mail_1_1", at }));
  eq(r, "duplicate", "同じメールは 1 件");
  if (supplier) {
    await store.mutate((d) => MR.recordMail(d, { fromAddress: "sales@supplier.example.test", subject: "納期", text: "来週です" }, { id: "mail_1_2", at }));
    const si = F.inboundItems(db()).find((i) => i.id === "mail_1_2");
    eq([si?.from, si?.storeId, Boolean(db().commLogs.find((c) => c.id === "cl_mail_1_2")?.supplierId)], [supplier.name, "hq", true], "取引先のメール → 本部・管理者・やりとり履歴");
  }
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "unknown@example.test", fromName: "知らない人", subject: "お問い合わせ", text: "和室の工事をお願いしたい" }, { id: "mail_1_3", at }));
  const seen1 = S.seenSenders(db()).find((x) => x.address === "unknown@example.test");
  ok(r === "unregistered" && !F.inboundItems(db()).some((i) => i.id === "mail_1_3") && !db().commLogs.some((c) => c.id === "cl_mail_1_3") && !db().inquiries.some((i) => (i.detail ?? "").includes("和室の工事をお願いしたい")), "登録のない差出人のメールは記録しない (通知・やりとり履歴・問い合わせを作らない)");
  eq([seen1?.count, seen1?.name, seen1?.subject], [1, "知らない人", "お問い合わせ"], "登録のない差出人は「最近届いた、登録のない差出人」に件数・名前・件名だけを数える");
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "yamada.customer@example.test", subject: "セール", text: "広告", listUnsubscribe: true }, { id: "mail_1_4", at }));
  const bk = F.inboundItems(db()).find((i) => i.id === "mail_1_4");
  ok(bk?.bulk === true && !db().commLogs.some((c) => c.id === "cl_mail_1_4"), "メールマガジンは bulk (ベルに出さない・履歴に残さない)");
  ok(!F.inboundForUser(db(), user("admin", s1.id), { days: 7 }).some((i) => i.id === "mail_1_4") && F.inboundForUser(db(), user("admin", s1.id), { days: 7, includeBulk: true }).some((i) => i.id === "mail_1_4"), "一覧では「自動送信も表示」で見られる");
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "info@example.test", subject: "控え", text: "x" }, { id: "mail_1_5", at, selfAddresses: ["INFO@example.test"] }));
  eq(r, "self", "自分のアドレスからのメールは記録しない");
}

/* ================================================================== */
section("メールを表示する差出人 (senders.ts。お客様のご質問 2026-12-10「■15」)");
{
  // 一覧の貼り付け: お客様の一覧と同じ書き方 (名前は架空)
  const paste = S.parseSenderPaste(["サンプル実業　中之島　tanaka_h@sample-jitsugyo.example", "サンプル建設　西田　nishida <nishida@sample-kensetsu.example>", "みどり市工事等競争入札参加keiyaku@city.midori.example", "株式会社サンプル <info@sample.example>", "株式会社サンプル 営業 <info@sample.example>", "＠sample-group.example", "読めない行"].join("\n"));
  eq(paste.rows.map((x) => [x.address, x.name]), [["tanaka_h@sample-jitsugyo.example", "サンプル実業 中之島"], ["nishida@sample-kensetsu.example", "サンプル建設 西田"], ["keiyaku@city.midori.example", "みどり市工事等競争入札参加"], ["info@sample.example", "株式会社サンプル 営業"], ["@sample-group.example", "@sample-group.example"]], "貼り付けた一覧を読む (全角の空白・< >・名前とつながったアドレス・同じアドレスは 1 件・ドメイン)");
  eq(paste.bad, ["読めない行"], "アドレスのない行は読めない行として返す");
  const list = [{ address: "kosugi-f+thread100@park.example" }, { address: "@sample-group.example" }, { address: "info@sample.example" }];
  eq([S.mailSenderOf(list, "INFO@sample.example")?.address, S.mailSenderOf(list, "kosugi-f+thread999@park.example")?.address, S.mailSenderOf(list, "taro@sample-group.example")?.address, S.mailSenderOf(list, "other@park.example")], ["info@sample.example", "kosugi-f+thread100@park.example", "@sample-group.example", undefined], "アドレス (大文字小文字)・「+」の番号違い・ドメインで当てる (ドメインを登録していない会社のほかのアドレスには当てない)");
  const own = S.ownDomainsOf(["info@ichijoya-sample.example", "一畳屋 <info@ichijoya-sample.example>", "imapuser"]);
  eq(own, ["ichijoya-sample.example"], "自社のドメイン (メールボックス・送信元のアドレスから)");
  ok(S.isWebFormMail({ fromAddress: "form@ichijoya-sample.example", subject: "【一畳屋】ホームページからお問い合わせ" }, own, "none"), "ホームページのお問い合わせのフォームのメール (同じサーバーから届くので送信元の確認の結果なし)");
  ok(!S.isWebFormMail({ fromAddress: "form@ichijoya-sample.example", subject: "【一畳屋】ホームページからお問い合わせ" }, own, "fail"), "自社のドメインを名乗る偽のメールはフォームのメールにしない");
  ok(!S.isWebFormMail({ fromAddress: "form@other.example", subject: "ホームページからお問い合わせ" }, own, "pass") && !S.isWebFormMail({ fromAddress: "support@ichijoya-sample.example", subject: "【警告】異常な通信" }, own, "none"), "ほかのドメイン・件名の違うメールはフォームのメールにしない");

  const at = new Date().toISOString();
  const pubAddr = "keiyaku@city.midori.example";
  const supAddr = "nishida@sample-kensetsu.example";
  await store.mutate((d) => {
    S.writeMailSenders(d, [
      { address: pubAddr, name: "みどり市 工事契約課", kind: "public", addedBy: "t", addedAt: at },
      { address: "@bank.example", name: "サンプル銀行", kind: "finance", storeId: s2.id, addedBy: "t", addedAt: at },
      ...(supplier ? [{ address: supAddr, name: "サンプル建設 西田", kind: "supplier", supplierId: supplier.id, addedBy: "t", addedAt: at }] : []),
      { address: "maeda@sample-kenchiku.example", name: "サンプル建築 前田", kind: "supplier", addedBy: "t", addedAt: at },
    ], "t");
  });
  let r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "Keiyaku@City.Midori.example", fromName: "みどり市", subject: "入札のお知らせ", text: "来月の入札について" }, { id: "mail_2_1", at }));
  let it = F.inboundItems(db()).find((i) => i.id === "mail_2_1");
  eq([r, it?.from, it?.storeId, it?.party, it?.ref, Boolean(db().commLogs.find((c) => c.id === "cl_mail_2_1"))], ["recorded", "みどり市 工事契約課", "hq", "other", "行政・公的機関", false], "一覧の差出人 (行政) → 関係先・本部・管理者に知らせる (やりとり履歴には残さない)");
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "tanto@bank.example", subject: "お振込のご案内", text: "x" }, { id: "mail_2_2", at }));
  it = F.inboundItems(db()).find((i) => i.id === "mail_2_2");
  eq([it?.from, it?.storeId, it?.ref], ["サンプル銀行", s2.id, "金融機関"], "ドメインで登録した差出人 → 決めた店舗に知らせる");
  ok(F.inboundForUser(db(), user("store_staff", s2.id), { days: 7 }).some((i) => i.id === "mail_2_2") && !F.inboundForUser(db(), user("store_staff", s1.id), { days: 7 }).some((i) => i.id === "mail_2_2"), "知らせる店舗の社員だけが見られる");
  if (supplier) {
    await store.mutate((d) => MR.recordMail(d, { fromAddress: supAddr, subject: "現場の件", text: "明日伺います" }, { id: "mail_2_3", at }));
    it = F.inboundItems(db()).find((i) => i.id === "mail_2_3");
    eq([it?.from, it?.party, it?.href, db().commLogs.find((c) => c.id === "cl_mail_2_3")?.supplierId], [supplier.name, "supplier", `/purchase-orders/talk/${supplier.id}`, supplier.id], "仕入先につないだ差出人 → 仕入先のメール (発注のトーク・やりとり履歴)");
    r = await store.mutate((d) => MR.recordMail(d, { fromAddress: supAddr, subject: "現場の件 2", text: "x" }, { id: "mail_2_3b", at, suppliersOnly: true }));
    eq(r, "recorded", "通知がオフでも、仕入先につないだ差出人のメールは記録する");
    r = await store.mutate((d) => MR.recordMail(d, { fromAddress: pubAddr, subject: "x", text: "x" }, { id: "mail_2_3c", at, suppliersOnly: true }));
    eq(r, "skipped", "通知がオフのときは、仕入先でない一覧の差出人は記録しない");
  }
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "maeda@sample-kenchiku.example", subject: "見積の件", text: "x" }, { id: "mail_2_4", at }));
  it = F.inboundItems(db()).find((i) => i.id === "mail_2_4");
  eq([it?.from, it?.party, it?.ref, it?.href], ["サンプル建築 前田", "supplier", "仕入先・協力業者", undefined], "仕入先マスタにない協力業者 (一覧の種類 = 仕入先・協力業者) → 仕入先・協力業者として表示");
  // お客様の先方の担当者のメール
  await store.mutate((d) => {
    const c = d.customers.find((x) => x.id === customer.id);
    c.contacts = [...(c.contacts ?? []), { id: "pc_t1", person: true, name: "担当 花子", email: "hanako.tanto@example.test" }];
  });
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "hanako.tanto@example.test", subject: "日程", text: "x" }, { id: "mail_2_5", at }));
  eq(F.inboundItems(db()).find((i) => i.id === "mail_2_5")?.party, "customer", "お客様の先方の担当者のメール → お客様のメール");
  // 自社のドメインのなりすまし (外から届き SPF が通らない) は記録しない・数えない。同じサーバーから届いた社員のメールは表示する
  const ownD = ["example.test"];
  const failAuth = { result: "fail", reason: "SPF: softfail" };
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "support@example.test", subject: "【警告】異常な通信", text: "x" }, { id: "mail_2_6", at, auth: failAuth, ownDomains: ownD }));
  ok(r === "forged" && !F.inboundItems(db()).some((i) => i.id === "mail_2_6") && !S.seenSenders(db()).some((x) => x.address === "support@example.test"), "自社のドメインを名乗る偽のメールは記録しない (登録のない差出人にも数えない)");
  const staffUser = db().users.find((u) => u.active);
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: staffUser.email, subject: "写真", text: "x" }, { id: "mail_2_7", at, auth: failAuth, ownDomains: [staffUser.email.split("@")[1]] }));
  eq(r, "forged", "社員のアドレスでも、外から届いて送信元の確認に通らなければなりすまし");
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: staffUser.email, subject: "写真", text: "x" }, { id: "mail_2_8", at, auth: { result: "none", reason: "" }, ownDomains: [staffUser.email.split("@")[1]] }));
  eq([r, F.inboundItems(db()).find((i) => i.id === "mail_2_8")?.ref], ["recorded", "社員"], "社員のメール (同じサーバーから届いた) は表示する");
  // 転送などで送信元を確かめられない登録した差出人のメール: 表示して印を出す (隠さない)
  await store.mutate((d) => MR.recordMail(d, { fromAddress: pubAddr, subject: "Fwd: 原稿", text: "x" }, { id: "mail_2_9", at, auth: { result: "fail", reason: "DMARC: fail", dmarcFail: true }, ownDomains: ownD }));
  eq(F.inboundItems(db()).find((i) => i.id === "mail_2_9")?.unverified, true, "送信元を確かめられない登録した差出人のメールは、表示して「送信元を確認できません」の印");
  // 一斉送信の登録のない差出人は数えない。同じ差出人は件数を足す
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "news@ads.example", subject: "セール", text: "x", listUnsubscribe: true }, { id: "mail_2_10", at }));
  ok(!S.seenSenders(db()).some((x) => x.address === "news@ads.example"), "一斉送信 (メールマガジン) の登録のない差出人は数えない");
  await store.mutate((d) => MR.recordMail(d, { fromAddress: "unknown@example.test", subject: "2 通目", text: "x" }, { id: "mail_2_11", at }));
  eq(S.seenSenders(db()).find((x) => x.address === "unknown@example.test")?.count, 2, "同じ登録のない差出人は件数を足す");
  // 登録すると「最近届いた、登録のない差出人」から外れ、次のメールから表示する
  await store.mutate((d) => {
    S.writeMailSenders(d, [...S.mailSenders(d), { address: "unknown@example.test", name: "知らない人", kind: "other", addedBy: "t", addedAt: at }], "t");
    S.dropSeenSenders(d, ["unknown@example.test"]);
  });
  r = await store.mutate((d) => MR.recordMail(d, { fromAddress: "unknown@example.test", subject: "3 通目", text: "x" }, { id: "mail_2_12", at }));
  ok(r === "recorded" && !S.seenSenders(db()).some((x) => x.address === "unknown@example.test"), "登録した差出人は次のメールから表示し、登録のない差出人の一覧から外す");
  const bells = F.inboundBellGroups(F.inboundForUser(db(), user("admin", s1.id), { days: 7 }));
  ok(bells.some((g) => g.party === "other" && g.channel === "email") && bells.some((g) => g.party === "supplier" && g.channel === "email"), "ベルはお客様・仕入先・関係先を別の行にする");
}

/* ================================================================== */
section("メールの受信 (mail.ts。偽物の IMAP サーバー)");
{
  const require = createRequire(path.join(root, "package.json"));
  const Encoding = require("encoding-japanese");
  const now = new Date();
  const imapDate = (d) => {
    const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
    return `${String(d.getUTCDate()).padStart(2, "0")}-${m}-${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)} +0000`;
  };
  const jis = (s) => Buffer.from(Encoding.convert(Encoding.stringToCode(s), { to: "JIS", from: "UNICODE" }));
  const b64 = (buf) => buf.toString("base64");
  const msg = (from, subjectRaw, extraHeaders, bodyBuf, charset = "UTF-8", cte = "8bit") =>
    Buffer.concat([Buffer.from(`From: ${from}\r\nTo: info@example.test\r\nSubject: ${subjectRaw}\r\nDate: ${now.toUTCString()}\r\nMessage-ID: <${Math.random()}@example.test>\r\nMIME-Version: 1.0\r\n${extraHeaders}Content-Type: text/plain; charset=${charset}\r\nContent-Transfer-Encoding: ${cte}\r\n\r\n`), bodyBuf, Buffer.from("\r\n")]);
  const messages = [
    { uid: 11, date: now, raw: msg(`=?ISO-2022-JP?B?${b64(jis("山田"))}?= <yamada.customer@example.test>`, `=?ISO-2022-JP?B?${b64(jis("日程の件"))}?=`, "", jis("来週の水曜日にお願いします。"), "ISO-2022-JP", "7bit") },
    { uid: 12, date: now, raw: msg("News <news@shop.example.test>", "Sale", "List-Unsubscribe: <mailto:u@shop.example.test>\r\n", Buffer.from("広告です")) },
    { uid: 13, date: now, raw: msg("一畳屋 <info@example.test>", "控え", "", Buffer.from("自分の送信")) },
  ];
  const commands = [];
  let uidValidity = 777;
  /** Xserver のように、読み取り専用で開いたときに UIDNEXT を返さないサーバー */
  let omitUidNext = false;
  /** 迷惑メールのフォルダ (\Junk)。junkOn のときだけ LIST に出す */
  const junkMessages = [{ uid: 3, date: now, raw: msg("Old <old.spam@example.test>", "old", "", Buffer.from("以前の迷惑メール")) }];
  let junkOn = false;
  const junkUidValidity = 555;
  /** 1 通まるごとの読み直し (添付ファイルの取り出し) に失敗させるメール ("j<UID>" = 迷惑メールのフォルダ / "i<UID>" = 受信箱) */
  const failFull = new Set();
  /** メールソフトで作ったフォルダ (名前 → UIDVALIDITY とメール) */
  const extra = {};
  const extraOf = (args) => Object.entries(extra).find(([n]) => args.replace(/"/g, "").startsWith(n))?.[1];
  const boxIsJunk = (args) => /^"?Junk"?(\s|$)/i.test(args.trim());
  const server = net.createServer((sock) => {
    let buf = "";
    let selected = false;
    let junkSelected = false;
    let box;
    const cur = () => (box ? box.messages : junkSelected ? junkMessages : messages);
    const send = (s) => sock.write(s);
    send("* OK [CAPABILITY IMAP4rev1] fake imap ready\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const m = line.match(/^(\S+) (\S+)(?: (.*))?$/);
        if (!m) continue;
        const [, tag, cmdRaw, args = ""] = m;
        const cmd = cmdRaw.toUpperCase();
        commands.push(`${cmd} ${args}`);
        if (cmd === "CAPABILITY") send(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        else if (cmd === "LOGIN") send(/"?imapuser"? "?imappass"?/.test(args) ? `${tag} OK [CAPABILITY IMAP4rev1] logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] bad\r\n`);
        else if (cmd === "LIST" && /"" ""\s*$/.test(args)) send(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
        else if (cmd === "LIST") send(`* LIST (\\HasNoChildren) "/" INBOX\r\n${junkOn ? `* LIST (\\HasNoChildren \\Junk) "/" Junk\r\n` : ""}${Object.entries(extra).map(([n, x]) => `* LIST (\\HasNoChildren${x.flag ? ` ${x.flag}` : ""}) "/" "${n}"\r\n`).join("")}${tag} OK done\r\n`);
        else if (cmd === "EXAMINE" || cmd === "SELECT") {
          selected = true;
          box = extraOf(args);
          junkSelected = !box && boxIsJunk(args);
          const list = cur();
          const max = Math.max(0, ...list.map((x) => x.uid));
          send(`* FLAGS (\\Seen \\Answered)\r\n* ${list.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${box ? box.uv : junkSelected ? junkUidValidity : uidValidity}] ok\r\n${omitUidNext ? "" : `* OK [UIDNEXT ${max + 1}] ok\r\n`}${tag} OK [${cmd === "EXAMINE" ? "READ-ONLY" : "READ-WRITE"}] done\r\n`);
        } else if (cmd === "STATUS") {
          const ex = extraOf(args);
          const junk = !ex && boxIsJunk(args);
          const list = ex ? ex.messages : junk ? junkMessages : messages;
          const max = Math.max(0, ...list.map((x) => x.uid));
          send(`* STATUS ${junk ? "Junk" : "INBOX"} (MESSAGES ${list.length} UIDNEXT ${max + 1} UIDVALIDITY ${ex ? ex.uv : junk ? junkUidValidity : uidValidity})\r\n${tag} OK done\r\n`);
        } else if (cmd === "UID" && /^SEARCH/i.test(args)) {
          const list = cur();
          const um = args.match(/UID (\d+):\*/i);
          const found = um ? list.filter((x) => x.uid >= Number(um[1])) : list;
          send(`* SEARCH ${found.map((x) => x.uid).join(" ")}\r\n${tag} OK done\r\n`);
        } else if (cmd === "UID" && /^FETCH/i.test(args)) {
          const set = args.split(" ")[1];
          const want = new Set(set.split(",").map(Number));
          if (!/INTERNALDATE/i.test(args) && cur().some((x) => want.has(x.uid) && failFull.has(`${junkSelected ? "j" : "i"}${x.uid}`))) {
            send(`${tag} NO read failed\r\n`);
            continue;
          }
          for (const [idx, x] of cur().entries()) {
            if (!want.has(x.uid)) continue;
            sock.write(`* ${idx + 1} FETCH (UID ${x.uid} INTERNALDATE "${imapDate(x.date)}" BODY[]<0> {${x.raw.length}}\r\n`);
            sock.write(x.raw);
            sock.write(")\r\n");
          }
          send(`${tag} OK done\r\n`);
        } else if (cmd === "LOGOUT") {
          send(`* BYE bye\r\n${tag} OK done\r\n`);
          sock.end();
        } else send(`${tag} OK done\r\n`);
      }
    });
    sock.on("error", () => {});
    void selected;
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  Object.assign(process.env, { INBOUND_MAIL_HOST: "127.0.0.1", INBOUND_MAIL_PORT: String(server.address().port), INBOUND_MAIL_USER: "imapuser", INBOUND_MAIL_PASSWORD: "imappass", INBOUND_MAIL_SECURE: "false", MAIL_FROM: "一畳屋 <info@example.test>" });
  const M = await imp("lib/inbound/mail.ts");
  eq(M.inboundMailConfig()?.source, "INBOUND_MAIL_*", "接続先は INBOUND_MAIL_* (なければ SMTP_*)");
  // 協力業者様の見積書の取り込み (inbound_settings.quoteMail) は既定でオン: 通知がオフでも読むが、メールは記録しない
  ok(F.quoteMailOn(F.inboundSettings(db())), "見積書のメールの取り込みは既定でオン");
  // 経理のメール (PayPay の決済のお知らせ・仕入先の請求書。inbound_settings.financeMail) も既定でオン
  ok(F.financeMailOn(F.inboundSettings(db())), "経理のメールの取り込みは既定でオン");
  // ホームページのお問い合わせのメール (inbound_settings.formMail) も既定でオン
  ok(F.formMailOn(F.inboundSettings(db())), "ホームページのお問い合わせのメールの取り込みは既定でオン");
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === F.INBOUND_SETTINGS_ID);
    row.value = { ...row.value, quoteMail: false, financeMail: false, formMail: false };
  });
  let r = await M.pollInboundMail({ force: true });
  eq(r.skipped, "disabled", "通知・見積書・経理・ホームページのお問い合わせのメールの取り込みがすべてオフなら読まない");
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === F.INBOUND_SETTINGS_ID);
    row.value = { ...row.value, quoteMail: true };
  });
  const feedBefore = F.inboundItems(db()).length;
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && r.baseline && (r.recorded ?? 0) === 0 && F.inboundItems(db()).length === feedBefore, `見積書の取り込みだけのときは、メールを記録・通知しない (${JSON.stringify(r)})`);
  // 起点を戻して、通知をオンにしたときの最初の 1 回を確かめる
  await store.mutate((d) => {
    F.feedRow(d).mail = {};
    const row = d.settings.find((s) => s.id === F.INBOUND_SETTINGS_ID);
    row.value = { ...row.value, mailEnabled: true, formMail: true };
  });
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && r.baseline && r.recorded === 1, `最初の 1 回: 直近 24 時間を読む (お客様 1 通。登録のない差出人のメールマガジン・自分の送信は除く) (${JSON.stringify(r)})`);
  const jp = F.inboundItems(db()).find((i) => i.id === "mail_777_11");
  eq([jp?.subject, jp?.text, jp?.from, jp?.storeId], ["日程の件", "来週の水曜日にお願いします。", `${customer.name} 様`, customer.storeId], "日本語 (ISO-2022-JP) の件名・本文を読み、お客様の店舗に知らせる");
  ok(!F.inboundItems(db()).some((i) => i.id === "mail_777_12") && !F.inboundItems(db()).some((i) => i.id === "mail_777_13"), "登録のない差出人のメールマガジン・自分の送信は記録しない");
  ok(commands.some((c) => c.startsWith("EXAMINE")) && !commands.some((c) => c.startsWith("SELECT")), "メールボックスは読み取り専用で開く (EXAMINE)");
  ok(commands.filter((c) => /FETCH/i.test(c)).every((c) => /BODY\.PEEK\[\]/i.test(c)), "本文は BODY.PEEK で読む (未読のまま)");
  ok(!commands.some((c) => /^(STORE|EXPUNGE|COPY|MOVE|DELETE)\b/i.test(c) || /^UID (STORE|EXPUNGE|COPY|MOVE)/i.test(c)), "フラグの変更・削除・移動をしない");
  eq(F.inboundMailState(db()).lastUid, 13, "読んだところまで進める (UID 13)");

  messages.push({ uid: 14, date: new Date(), raw: msg("Unknown <someone@example.test>", "Hello", "", Buffer.from("はじめまして")) });
  commands.length = 0;
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && !r.baseline && !r.recorded && r.ignored === 1 && !F.inboundItems(db()).some((i) => i.id === "mail_777_14") && S.seenSenders(db()).some((x) => x.address === "someone@example.test"), `2 回目: 新しいメールだけ (登録のない差出人は表示せず、件数だけ数える) (${JSON.stringify(r)})`);
  ok(commands.some((c) => /SEARCH UID 14:\*/i.test(c)), "2 回目は前回より新しい UID だけを探す");

  // 決済会社を名乗るメール: 会社のメールサーバーの送信元の確認 (Authentication-Results) で、なりすましを記録しない (inbound/mail-auth.ts)
  {
    const CM = await imp("lib/cashless/model.ts");
    const EV = await imp("lib/evidence/evidence.ts");
    await store.mutate((d) => {
      const row = d.settings.find((s) => s.id === F.INBOUND_SETTINGS_ID);
      row.value = { ...row.value, financeMail: true };
    });
    const ar = (v) => `Authentication-Results: ${v}\r\n`;
    const pay = (amount, no) => Buffer.from(`みどり畳 玉名店\n\n端末ID 05-TestTamana001\n\n決済が完了しました\n\n${amount}円\n\n取引番号\n\n${no}\n\n決済日時\n\n2026年12月03日10時00分\n`);
    const subj = (no) => `=?UTF-8?B?${b64(Buffer.from(`【PayPay】取引が完了しました (取引番号：${no})`))}?=`;
    // 偽のメール: 会社のサーバーの結果は dmarc=fail。その下に偽の「pass」を書いても使わない
    messages.push({ uid: 15, date: new Date(), raw: msg("PayPay <noreply@paypay.ne.jp>", subj("09000000000000000915"), ar("mx1.xserver.jp; dkim=none; spf=none smtp.mailfrom=noreply@paypay.ne.jp; dmarc=fail header.from=paypay.ne.jp") + ar("mx1.xserver.jp; dkim=pass header.d=paypay.ne.jp"), pay(5500, "09000000000000000915")) });
    messages.push({ uid: 16, date: new Date(), raw: msg("info@paypay-corp.co.jp", subj("09000000000000000916"), ar("mx1.xserver.jp; dkim=pass header.d=paypay-corp.co.jp header.s=s1 header.b=x; spf=pass smtp.mailfrom=b@from-ap.paypay-corp.co.jp"), pay(7700, "09000000000000000916")) });
    messages.push({ uid: 17, date: new Date(), raw: msg(`=?UTF-8?B?${b64(Buffer.from("タイムズペイ"))}?= <noreply@timespay.jp>`, `=?UTF-8?B?${b64(Buffer.from("【タイムズペイ】お振込みのお知らせ"))}?=`, ar("mx1.xserver.jp; dkim=pass header.d=timespay.jp header.s=s1 header.b=y; spf=pass smtp.mailfrom=noreply@timespay.jp"), Buffer.from("お振込みのお知らせです。")) });
    r = await M.pollInboundMail({ force: true });
    const txns = CM.cashlessTxns(db());
    ok(r.ok && !txns.some((t) => t.txnNo === "09000000000000000915") && CM.cashlessImports(db()).some((i) => i.id === "cim_rejected_mail_777_15"), `なりすましの PayPay のメールは取引にしない (${JSON.stringify(r)})`);
    const real = txns.find((t) => t.txnNo === "09000000000000000916");
    ok(real && !CM.isUnsureTxn(real), "送信元を確かめた PayPay のメールは、これまでどおり取引にする");
    const tp = EV.evidenceDocs(db()).find((d) => d.kind === "settlement_statement" && d.counterparty === "タイムズペイ");
    ok(tp && tp.title === "【タイムズペイ】お振込みのお知らせ", "タイムズペイのお知らせは証憑に保存する");
  }
  // ホームページのお問い合わせのフォーム・自社のドメインのなりすまし・一覧の差出人 (お客様のご質問 2026-12-10「■15」)
  {
    const ar = (v) => `Authentication-Results: ${v}\r\n`;
    const u8 = (t) => `=?UTF-8?B?${b64(Buffer.from(t))}?=`;
    messages.push({ uid: 18, date: new Date(), raw: msg("form@example.test", u8("【一畳屋】ホームページからお問い合わせ"), "Reply-To: sample.okyaku@example.org\r\nX-Mailer: PHPMailer 6.5.3\r\n", Buffer.from("------------------------------\n■お問い合わせ内容\n------------------------------\n■氏名\n見本 花子\n\n■お問い合わせ内容\n和室 6 畳の表替えの見積をお願いします。\n\n■メールアドレス\nsample.okyaku@example.org\n\n■電話番号\n090-0000-1234\n")) });
    messages.push({ uid: 19, date: new Date(), raw: msg("support@example.test", u8("【警告】お使いの端末で異常な通信を検知しました"), ar("sv708.xserver.jp; dkim=none; spf=softfail smtp.mailfrom=support@example.test; dmarc=none"), Buffer.from("リンクを開いてください")) });
    messages.push({ uid: 20, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("入札のお知らせ"), ar("sv708.xserver.jp; dkim=pass header.d=city.midori.example; spf=pass smtp.mailfrom=keiyaku@city.midori.example; dmarc=pass header.from=city.midori.example"), Buffer.from("来月の入札について")) });
    const RC = await imp("lib/reception.ts");
    r = await M.pollInboundMail({ force: true });
    const doc = db().documents.find((d) => d.id === "doc_mail_777_18");
    const meta = doc ? RC.receptionMetaOf(doc) : undefined;
    ok(r.ok && r.forms === 1 && doc?.kind === "reception" && RC.isPendingReception(doc) && meta?.source === "mail" && meta?.channel === "web" && /和室 6 畳の表替え/.test(meta?.text ?? ""), `ホームページのお問い合わせのメール → 問合せ登録の確認待ち (入り方 = メール・入口 = ホームページ) (${JSON.stringify(r)})`);
    eq(RC.receptionFieldsOf(doc ?? {}).phone, "090-0000-1234", "フォームの電話番号を読み取る (AI なしは言葉の規則)");
    const fi = F.inboundItems(db()).find((i) => i.id === "mail_777_18");
    ok(fi?.href === "/inquiries/reception/doc_mail_777_18" && !db().commLogs.some((c) => c.id === "cl_mail_777_18"), "届いたメッセージには問合せ登録の確認待ちへのリンク (同じメールを重ねて記録しない)");
    ok(!F.inboundItems(db()).some((i) => i.id === "mail_777_19") && !S.seenSenders(db()).some((x) => x.address === "support@example.test"), "自社のドメインを名乗る偽のメール (SPF softfail) は表示しない・数えない");
    eq(F.inboundItems(db()).find((i) => i.id === "mail_777_20")?.party, "other", "一覧の差出人 (送信元を確かめたメール) は関係先として表示する");
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && !r.forms && db().documents.filter((d) => d.id === "doc_mail_777_18").length === 1, "同じフォームのメールは 1 件だけ");
  }
  // 迷惑メールのフォルダ (お客様のご要望 2026-12-11「■15」): 登録した差出人のメールだけを拾い、「迷惑メールフォルダに届きました」の印
  {
    junkOn = true;
    commands.length = 0;
    r = await M.pollInboundMail({ force: true });
    const js = F.inboundMailState(db()).junk;
    ok(r.ok && js?.mailbox === "Junk" && js.lastUid === 3 && !F.inboundItems(db()).some((i) => i.id.startsWith("mailj_")), `迷惑メールのフォルダは最初の 1 回は読んだところを決めるだけ (以前のメールは拾わない) (${JSON.stringify(js)})`);
    const u8 = (t) => `=?UTF-8?B?${b64(Buffer.from(t))}?=`;
    junkMessages.push({ uid: 4, date: new Date(), raw: msg(`${u8("山田")} <yamada.customer@example.test>`, u8("[SPAM] 工事の日程について"), "", Buffer.from("来週の木曜日でお願いします。")) });
    junkMessages.push({ uid: 5, date: new Date(), raw: msg("Spammer <promo@spam.example.test>", u8("[SPAM] 今だけの特別なご案内"), "", Buffer.from("ご案内")) });
    // メールソフトで受信箱から迷惑メールに移した同じメール (同じ差出人・同じ受け取った日時) は重ねない
    junkMessages.push({ uid: 6, date: now, raw: messages.find((x) => x.uid === 11).raw });
    commands.length = 0;
    r = await M.pollInboundMail({ force: true });
    const jm = F.inboundItems(db()).find((i) => i.id === "mailj_555_4");
    ok(r.ok && jm?.junk === true && jm.subject === "工事の日程について" && jm.storeId === customer.storeId, `迷惑メールのフォルダのお客様のメールを拾う ([SPAM] は件名から外し、印を付ける) (${JSON.stringify(r)} ${JSON.stringify(jm)})`);
    ok(!F.inboundItems(db()).some((i) => i.id === "mailj_555_5") && !S.seenSenders(db()).some((x) => x.address === "promo@spam.example.test"), "迷惑メールのフォルダの登録のない差出人は、表示も「登録のない差出人」の一覧への記録もしない");
    ok(!F.inboundItems(db()).some((i) => i.id === "mailj_555_6"), "受信箱で記録済みの同じメールは重ねない");
    eq(F.inboundMailState(db()).junk?.lastUid, 6, "迷惑メールのフォルダも読んだところまで進める");
    ok(commands.some((c) => /^EXAMINE "?Junk/i.test(c)) && !commands.some((c) => /^SELECT/i.test(c) || /^(UID )?(STORE|EXPUNGE|COPY|MOVE)\b/i.test(c)), "迷惑メールのフォルダも読み取り専用 (移動・削除・フラグの変更をしない)");
    // 受信箱の [SPAM] の件名 (Xserver の「件名に [SPAM] を付ける」) も印を付ける
    const MR = await imp("lib/inbound/mail-record.ts");
    await store.mutate((d) => MR.recordMail(d, { fromAddress: "yamada.customer@example.test", subject: "[SPAM] 見積書の件", text: "x" }, { id: "mail_1_spam", at: new Date().toISOString() }));
    const sp = F.inboundItems(db()).find((i) => i.id === "mail_1_spam");
    ok(sp?.junk === true && sp.subject === "見積書の件", "件名の [SPAM] は外して、迷惑メールの印を付ける");
  }
  // 迷惑メールのフォルダの仕上げ (2026-12-11 の点検): 受信箱 ⇄ 迷惑メールの移動・なりすまし・1 回の上限・読めない添付ファイル
  {
    const MR = await imp("lib/inbound/mail-record.ts");
    const ar = (v) => `Authentication-Results: ${v}\r\n`;
    const u8 = (t) => `=?UTF-8?B?${b64(Buffer.from(t))}?=`;
    // 迷惑メールの印の外し方 (1 回だけ)・同じメールの印
    eq(["[meiwaku] 日程", "【迷惑メール】 日程", "***SPAM*** 日程", "[SPAM][SPAM] 日程", "日程 [SPAM]"].map((t) => MR.stripSpamTag(t).subject), ["日程", "日程", "日程", "[SPAM] 日程", "日程 [SPAM]"], "迷惑メールの印は件名の先頭から 1 回だけ外す");
    const at0 = "2026-12-11T01:00:00.000Z";
    eq(M.mailIdentity("<ABC@x.example>", { fromAddress: "a@x.example", subject: "s" }, at0), M.mailIdentity("abc@x.example", { fromAddress: "b@y.example", subject: "t" }, "2026-12-12T00:00:00.000Z"), "Message-ID が同じなら同じメール (< > と大文字小文字は区別しない)");
    eq(M.mailIdentity(undefined, { fromAddress: "A@x.example", subject: "[SPAM] 見積" }, at0), M.mailIdentity("", { fromAddress: "a@x.example", subject: "見積" }, at0), "Message-ID がなければ差出人・受け取った日時・件名 (迷惑メールの印を除く)");
    ok(M.mailIdentity(undefined, { fromAddress: "a@x.example", subject: "見積" }, at0) !== M.mailIdentity(undefined, { fromAddress: "a@x.example", subject: "見積" }, "2026-12-11T01:00:01.000Z"), "受け取った日時が違えば別のメール");
    await store.mutate((d) => F.rememberSeenMails(d, Array.from({ length: F.SEEN_MAILS_MAX + 50 }, (_, i) => `k${i}`)));
    const seenNow = F.inboundMailState(db()).seen ?? [];
    ok(seenNow.length === F.SEEN_MAILS_MAX && seenNow.at(-1) === `k${F.SEEN_MAILS_MAX + 49}` && !seenNow.includes("k0"), "覚えておく印は新しいものから決まった数だけ");
    await store.mutate((d) => {
      F.feedRow(d).mail.seen = [];
    });

    // 1) 迷惑メールのフォルダで拾ったメール → メールソフトで受信箱に戻した (迷惑メールではない) → 通知・問合せ登録を重ねない
    const back = msg(`${u8("山田")} <yamada.customer@example.test>`, u8("【迷惑メール】 畳の色について"), "", Buffer.from("色見本を見せてください。"));
    const formRaw = msg("form@example.test", u8("[SPAM] 【一畳屋】ホームページからお問い合わせ"), "", Buffer.from("■氏名\n見本 次郎\n\n■お問い合わせ内容\n襖 4 枚の張替えをお願いします。\n\n■電話番号\n090-0000-5678\n"));
    junkMessages.push({ uid: 7, date: new Date(Date.now() - 60_000), raw: back });
    junkMessages.push({ uid: 8, date: new Date(Date.now() - 50_000), raw: formRaw });
    r = await M.pollInboundMail({ force: true });
    const j7 = F.inboundItems(db()).find((i) => i.id === "mailj_555_7");
    ok(j7?.junk === true && j7.subject === "畳の色について", `迷惑メールのフォルダのメールの「【迷惑メール】」も件名から外す (${JSON.stringify(j7)})`);
    const fItem = F.inboundItems(db()).find((i) => i.id === "mailj_555_8");
    ok(db().documents.some((d) => d.id === "doc_mailj_555_8") && fItem?.junk === true && fItem.href === "/inquiries/reception/doc_mailj_555_8", `迷惑メールのフォルダのホームページのお問い合わせ → 問合せ登録の確認待ち・一覧に迷惑メールの印 (${JSON.stringify(fItem)})`);
    messages.push({ uid: 21, date: new Date(), raw: back });
    messages.push({ uid: 22, date: new Date(), raw: formRaw });
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && !r.forms && !F.inboundItems(db()).some((i) => i.id === "mail_777_21" || i.id === "mail_777_22") && !db().documents.some((d) => d.id === "doc_mail_777_22") && db().documents.filter((d) => d.kind === "reception" && d.extracted?._mailKey === db().documents.find((x) => x.id === "doc_mailj_555_8")?.extracted?._mailKey).length === 1, `迷惑メールのフォルダから受信箱に戻したメールは重ねない (通知・問合せ登録) (${JSON.stringify(r)})`);
    eq(F.inboundMailState(db()).lastUid, 22, "受信箱は重ねなかったメールも読んだところまで進める");

    // 2) なりすまし: DMARC に失敗した迷惑メールは拾わない / 送信元を確かめられない迷惑メールは一覧にだけ (やりとり履歴・プッシュ通知なし)
    junkMessages.push({ uid: 9, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("[SPAM] 振込先変更のお知らせ"), ar("mx1.xserver.jp; dkim=none; spf=fail smtp.mailfrom=keiyaku@city.midori.example; dmarc=fail header.from=city.midori.example"), Buffer.from("新しい口座に振り込んでください")) });
    junkMessages.push({ uid: 10, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("[SPAM] 入札の日程"), ar("mx1.xserver.jp; dkim=none; spf=none smtp.mailfrom=keiyaku@city.midori.example"), Buffer.from("来月の入札の日程です")) });
    if (supplier) junkMessages.push({ uid: 11, date: new Date(), raw: msg("Sales <sales@supplier.example.test>", u8("[SPAM] 納期のご連絡"), ar("mx1.xserver.jp; dkim=none; spf=none smtp.mailfrom=sales@supplier.example.test"), Buffer.from("来週の納品です")) });
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && !F.inboundItems(db()).some((i) => i.id === "mailj_555_9"), `DMARC に失敗した迷惑メール (登録した差出人を名乗るなりすまし) は拾わない (${JSON.stringify(r)})`);
    const j10 = F.inboundItems(db()).find((i) => i.id === "mailj_555_10");
    ok(j10?.junk === true && j10.unverified === true, `送信元を確かめられない迷惑メールは「送信元を確認できません」の印つきで一覧にだけ出す (${JSON.stringify(j10)})`);
    if (supplier) {
      const j11 = F.inboundItems(db()).find((i) => i.id === "mailj_555_11");
      ok(j11?.unverified === true && !j11.toUserIds && !db().commLogs.some((c) => c.id === "cl_mailj_555_11"), "送信元を確かめられない仕入先の迷惑メールは、やりとり履歴に残さない");
    }

    // 3) 1 回の上限 (経理のメール 10 通) を超えたら、残りから先は次の回 (あとのメールも飛ばさない)
    const payAuth = ar("mx1.xserver.jp; dkim=pass header.d=paypay-corp.co.jp header.s=s1 header.b=x; spf=pass smtp.mailfrom=b@from-ap.paypay-corp.co.jp");
    const pay = (amount, no) => Buffer.from(`みどり畳 玉名店\n\n端末ID 05-TestTamana001\n\n決済が完了しました\n\n${amount}円\n\n取引番号\n\n${no}\n\n決済日時\n\n2026年12月03日11時00分\n`);
    for (let k = 0; k < 11; k++) {
      const no = `0900000000000000${String(1200 + k)}`;
      junkMessages.push({ uid: 12 + k, date: new Date(), raw: msg("info@paypay-corp.co.jp", u8(`【PayPay】取引が完了しました (取引番号：${no})`), payAuth, pay(1100 + k, no)) });
    }
    junkMessages.push({ uid: 23, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("[SPAM] 現場説明会"), ar("sv708.xserver.jp; dkim=pass header.d=city.midori.example; spf=pass smtp.mailfrom=keiyaku@city.midori.example; dmarc=pass header.from=city.midori.example"), Buffer.from("現場説明会のご案内")) });
    r = await M.pollInboundMail({ force: true });
    const CM = await imp("lib/cashless/model.ts");
    const payTxns = () => CM.cashlessTxns(db()).filter((t) => /^090000000000000012\d\d$/.test(t.txnNo ?? ""));
    ok(r.ok && payTxns().length === 10 && F.inboundMailState(db()).junk?.lastUid === 21 && !F.inboundItems(db()).some((i) => i.id === "mailj_555_23"), `経理のメールが 1 回の上限を超えたら、そこから先は次の回 (${payTxns().length} 件・読んだところ ${F.inboundMailState(db()).junk?.lastUid})`);
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && payTxns().length === 11 && F.inboundMailState(db()).junk?.lastUid === 23 && F.inboundItems(db()).some((i) => i.id === "mailj_555_23"), `次の回に残りを読む (${payTxns().length} 件)`);

    // 4) 添付ファイルを読めなかったメールは次の回に読み直す (3 回読めなければ先へ進む)
    const tpAuth = ar("mx1.xserver.jp; dkim=pass header.d=timespay.jp header.s=s1 header.b=y; spf=pass smtp.mailfrom=noreply@timespay.jp");
    junkMessages.push({ uid: 24, date: new Date(), raw: msg(`${u8("タイムズペイ")} <noreply@timespay.jp>`, u8("[SPAM] 【タイムズペイ】お振込みのお知らせ (12月分)"), tpAuth, Buffer.from("12 月のお振込みのお知らせです。")) });
    junkMessages.push({ uid: 25, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("落札のお知らせ"), ar("sv708.xserver.jp; dkim=pass header.d=city.midori.example; spf=pass smtp.mailfrom=keiyaku@city.midori.example; dmarc=pass header.from=city.midori.example"), Buffer.from("落札のお知らせです")) });
    failFull.add("j24");
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && F.inboundMailState(db()).junk?.lastUid === 23 && F.inboundMailState(db()).junk?.retry?.uid === 24 && !F.inboundItems(db()).some((i) => i.id === "mailj_555_25"), `添付ファイルを読めなかったメールから先は次の回 (${JSON.stringify(F.inboundMailState(db()).junk)})`);
    failFull.delete("j24");
    const EV = await imp("lib/evidence/evidence.ts");
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && F.inboundMailState(db()).junk?.lastUid === 25 && !F.inboundMailState(db()).junk?.retry && EV.evidenceDocs(db()).some((d) => d.kind === "settlement_statement" && /12月分/.test(d.title ?? "")) && F.inboundItems(db()).some((i) => i.id === "mailj_555_25"), `次の回に読み直して取り込む (${JSON.stringify(F.inboundMailState(db()).junk)})`);
    junkMessages.push({ uid: 26, date: new Date(), raw: msg(`${u8("タイムズペイ")} <noreply@timespay.jp>`, u8("【タイムズペイ】お振込みのお知らせ (1月分)"), tpAuth, Buffer.from("1 月のお振込みのお知らせです。")) });
    junkMessages.push({ uid: 27, date: new Date(), raw: msg(`${u8("みどり市")} <keiyaku@city.midori.example>`, u8("契約のお知らせ"), ar("sv708.xserver.jp; dkim=pass header.d=city.midori.example; spf=pass smtp.mailfrom=keiyaku@city.midori.example; dmarc=pass header.from=city.midori.example"), Buffer.from("契約のお知らせです")) });
    failFull.add("j26");
    for (let k = 0; k < 2; k++) await M.pollInboundMail({ force: true });
    eq([F.inboundMailState(db()).junk?.lastUid, F.inboundMailState(db()).junk?.retry?.n], [25, 2], "読めないあいだは同じメールから読み直す");
    r = await M.pollInboundMail({ force: true });
    ok(r.ok && F.inboundMailState(db()).junk?.lastUid === 27 && F.inboundItems(db()).some((i) => i.id === "mailj_555_27"), `3 回読めなければ先へ進む (あとのメールは止めない) (${JSON.stringify(F.inboundMailState(db()).junk)})`);
    failFull.delete("j26");
  }
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && r.recorded === 0, "新しいメールがなければ 0 通");
  r = await M.pollInboundMail({});
  eq(r.skipped, "throttled", "画面の読み込みからは 2 分に 1 回まで");

  /* ---- 登録のない差出人の見分けと、メールソフトで分けたフォルダ (お客様のご要望 2026-12-14「■2」) ---- */
  {
    const T = await imp("lib/inbound/triage.ts");
    const V = await imp("lib/inbound/mail-view.ts");
    const u8 = (t) => `=?UTF-8?B?${b64(Buffer.from(t))}?=`;
    const MA = await imp("lib/inbound/mail-access.ts");
    const admin = db().users.find((u) => u.role === "admin");
    const staffU = db().users.find((u) => u.role === "store_staff" && u.active);
    const cls = (x) => T.classifyMail(db(), x).triage;
    eq(cls({ fromAddress: "tanaka@school-a.ed.jp", fromName: "田中", subject: "Re: 障子張り替えの見積もりについて" }), "check", "学校からの見積のメール = 業務のメールの可能性");
    eq(cls({ fromAddress: "sr@maker.example.com", subject: "中村 様邸／一畳屋 様" }), "check", "件名に様邸・一畳屋");
    eq(cls({ fromAddress: "info@relay.example.com", subject: "FW: 【周知依頼】熊本県のセミナーについて" }), "check", "周知依頼はセミナーの言葉があっても業務");
    eq(cls({ fromAddress: "seminar@consul.example.jp", subject: "【人事WEBセミナー】賃金制度の改定実務" }), "other", "セミナーの案内 = 広告");
    eq(cls({ fromAddress: "x@card.example.com", subject: "アカウントのログインについて", auth: "fail" }), "suspect", "送信元を確認できないアカウントのお知らせ = 迷惑メールの疑い");
    eq(cls({ fromAddress: "a@spam.example.cn", subject: "ご注文の確認" }), "suspect", "海外のドメイン = 迷惑メールの疑い");
    eq(cls({ fromAddress: "a@zz-mail.example", fromName: "協\u200C会けんぽ", subject: "再確認" }), "suspect", "見えない文字 = 迷惑メールの疑い");
    eq(cls({ fromAddress: "boss@outlook.com", fromName: admin.name, subject: "【社内連絡】見積の件" }), "suspect", "社員の名前を名乗る登録のないアドレス = なりすましの疑い");
    eq(cls({ fromAddress: "partner@school-a.ed.jp", subject: "見積の件", dmarcFail: true, auth: "fail" }), "suspect", "DMARC に失敗したメールは業務の言葉があっても疑い");
    ok(!T.classifyMail(db(), { fromAddress: "someone@gmail.com", subject: "こんにちは" }).strong, "フリーメールのドメインが同じでも根拠にしない");

    await store.mutate((d) => d.settings.forEach((x) => { if (x.id === "mail_sender_seen") x.value = { list: [] }; }));
    const pass = (dom) => `Authentication-Results: sv708.xserver.jp; dkim=pass header.d=${dom}; spf=pass smtp.mailfrom=a@${dom}; dmarc=pass header.from=${dom}\r\n`;
    // 最初の 1 回: いまあるフォルダは起点を決めるだけ
    extra["Torihiki"] = { uv: 901, messages: [{ uid: 1, date: now, raw: msg("old@partner-a.example <old@partner-a.example>", u8("以前の納品の件"), "", Buffer.from("以前")) }] };
    extra["Sent"] = { uv: 902, flag: "\\Sent", messages: [] };
    extra["Koukoku-spam"] = { uv: 903, messages: [] };
    commands.length = 0;
    await store.mutate((d) => { const row = d.settings.find((x) => x.id === F.INBOUND_FEED_ID); delete row.value.mail.folders; });
    let r2 = await M.pollInboundMail({ force: true });
    const fs1 = F.inboundMailState(db()).folders ?? {};
    ok(r2.ok && fs1.Torihiki?.lastUid === 1 && fs1["Koukoku-spam"]?.lastUid === 0 && !("Sent" in fs1), `メールソフトのフォルダは最初の 1 回は読んだところを決めるだけ・送信済みは読まない (${JSON.stringify(fs1)})`);
    ok(!S.seenSenders(db()).length, "以前のメールは数えない");
    // 仕分けのルールで移ったメール: 登録した差出人 → 届いたメッセージ / 登録のない差出人 → メールの確認
    extra.Torihiki.messages.push({ uid: 2, date: new Date(), raw: msg(`${u8("山田")} <yamada.customer@example.test>`, u8("フォルダに分けたメール"), "", Buffer.from("日程の件です")) });
    extra.Torihiki.messages.push({ uid: 3, date: new Date(), raw: msg(`${u8("佐々木")} <sasaki@partner-b.example>`, u8("ご連絡"), "", Buffer.from("お世話になっております。")) });
    extra.Torihiki.messages.push({ uid: 4, date: new Date(Date.now() - 10 * 86400_000), raw: msg("z <z@partner-c.example>", u8("整理しただけの以前の納品"), "", Buffer.from("以前")) });
    extra["Koukoku-spam"].messages.push({ uid: 1, date: new Date(), raw: msg("ad <ad@ads-b.example>", u8("見積もり無料"), "", Buffer.from("広告")) });
    messages.push({ uid: 40, date: new Date(), raw: msg(`${u8("田中")} <tanaka@school-b.ed.jp>`, u8("障子張り替えの見積もりについて"), pass("school-b.ed.jp"), Buffer.from("見積をお願いします。")) });
    messages.push({ uid: 41, date: new Date(), raw: msg("seminar <seminar@consul-b.example>", u8("無料セミナーのご案内"), "", Buffer.from("ご案内")) });
    r2 = await M.pollInboundMail({ force: true });
    const fid = `mailf_${M.folderTag("Torihiki")}_901`;
    ok(r2.ok && F.inboundItems(db()).some((i) => i.id === `${fid}_2` && !i.junk), `フォルダに分けたお客様のメールを届いたメッセージに出す (${JSON.stringify(r2)})`);
    const seen = S.seenSenders(db());
    const row = (a) => seen.find((x) => x.address === a);
    ok(row("sasaki@partner-b.example")?.triage === "check" && row("sasaki@partner-b.example").mails[0].id === `${fid}_3`, "フォルダに分けた登録のない差出人は「業務のメールの可能性」");
    ok(!row("z@partner-c.example"), "以前のメールをフォルダに整理しただけでは数えない");
    ok(!row("ad@ads-b.example"), "名前に spam のあるフォルダの登録のない差出人は並べない");
    ok(row("tanaka@school-b.ed.jp")?.triage === "check" && row("seminar@consul-b.example")?.triage === "other", "受信箱の登録のない差出人を見分ける");
    eq(S.mailsToCheck(db()).map((x) => x.address).sort().join(","), "sasaki@partner-b.example,tanaka@school-b.ed.jp", "ベルに出すのは業務のメールの可能性だけ");
    ok(!commands.some((c) => /^SELECT/i.test(c) || /^(UID )?(STORE|EXPUNGE|COPY|MOVE|APPEND)\b/i.test(c)), "フォルダも読み取り専用");
    commands.length = 0;
    await M.pollInboundMail({ force: true });
    ok(!commands.some((c) => /^EXAMINE "?Torihiki/i.test(c)), "新しいメールのないフォルダは開かない");
    // 受信箱で読んだ登録のない差出人のメールを、人がフォルダに移した: 件数は増やさず、番号を直す
    const moved = messages.find((x) => x.uid === 41);
    extra.Torihiki.messages.push({ uid: 5, date: moved.date, raw: moved.raw });
    await M.pollInboundMail({ force: true });
    const sem = S.seenSenders(db()).find((x) => x.address === "seminar@consul-b.example");
    ok(sem?.count === 1 && sem.mails.length === 1 && sem.mails[0].id === `${fid}_5`, `受信箱で数えたメールをフォルダに移しても 1 通のまま (${JSON.stringify(sem)})`);
    // あとから作ったフォルダは 2 日以内のメールから読む
    extra["Atarashii"] = { uv: 904, messages: [{ uid: 1, date: new Date(), raw: msg(`${u8("山田")} <yamada.customer@example.test>`, u8("新しいフォルダのメール"), "", Buffer.from("よろしくお願いします")) }] };
    await M.pollInboundMail({ force: true });
    ok(F.inboundItems(db()).some((i) => i.subject === "新しいフォルダのメール"), "あとから作ったフォルダのメールも読む");

    // 全文と添付ファイル (メールボックスから読む)・見られる人
    const tid = `mail_${uidValidity}_40`;
    ok(MA.mailAccess(db(), admin, tid)?.waiting && !MA.mailAccess(db(), staffU, tid), "登録のない差出人のメールの全文は本部・管理者だけ");
    let full = await V.loadMailMessage(tid, { fromAddress: "tanaka@school-b.ed.jp", at: row("tanaka@school-b.ed.jp").mails[0].at });
    ok(full.ok && /見積をお願いします/.test(full.mail.text) && full.mail.auth.result === "pass", `全文を読む (${JSON.stringify(full.ok ? full.mail.auth : full)})`);
    const gone = await V.loadMailMessage(`mail_${uidValidity}_999`, { fromAddress: "nobody@example.test", at: new Date(0).toISOString() });
    ok(!gone.ok && /見つかりません/.test(gone.error), "見つからないメールは分かる言葉で断る");
    // メールソフトで移したメール: 差出人と受け取った日時で探す
    const mv = { uid: 6, date: new Date(Math.floor(Date.now() / 1000) * 1000 - 3600_000), raw: msg("mover <mover@partner-d.example>", u8("移したメール"), "", Buffer.from("移しました本文")) };
    extra.Torihiki.messages.push(mv);
    full = await V.loadMailMessage("mail_777_5000", { fromAddress: "mover@partner-d.example", at: mv.date.toISOString() });
    ok(full.ok && /移しました本文/.test(full.mail.text), `受信箱からフォルダに移したメールも読む (${JSON.stringify(full.ok || full.error)})`);

    // 操作: 登録すると届いていたメールも入る・問い合わせとして登録・今後表示しない
    const AI = await imp("lib/actions/inbound.ts");
    const run = async (user, fn, values) => {
      globalThis.__testUser = user;
      const fd = new FormData();
      for (const [k, v] of Object.entries(values)) fd.append(k, v);
      try { await fn(fd); return ""; } catch (e) { return decodeURIComponent(String(e.url ?? e.digest ?? e.message)); }
    };
    let res = await run(staffU, AI.blockMailSender, { address: "seminar@consul-b.example" });
    ok(/本部・管理者/.test(res), `店舗スタッフは振り分けられない (${res})`);
    res = await run(admin, AI.saveMailSender, { address: "sasaki@partner-b.example", name: "佐々木", kind: "business" });
    ok(/届いていたメール 1 通/.test(res) && F.inboundItems(db()).some((i) => i.id === `${fid}_3` && i.party === "other") && !S.seenSenders(db()).some((x) => x.address === "sasaki@partner-b.example"), `登録すると、届いていたメールも表示する (${res})`);
    res = await run(admin, AI.blockMailSender, { address: "seminar@consul-b.example" });
    messages.push({ uid: 42, date: new Date(), raw: msg("seminar <seminar@consul-b.example>", u8("工事のご案内"), "", Buffer.from("ご案内")) });
    await M.pollInboundMail({ force: true });
    ok(S.blockedSenders(db()).length === 1 && !S.seenSenders(db()).some((x) => x.address === "seminar@consul-b.example"), `今後表示しない差出人は並べない (${res})`);
    res = await run(admin, AI.receptionFromMail, { id: tid });
    const doc = db().documents.find((d) => d.id === `doc_${tid}`);
    ok(doc?.kind === "reception" && doc.extracted._channel === "email" && /reception/.test(res) && !S.seenSenders(db()).some((x) => x.address === "tanaka@school-b.ed.jp"), `問い合わせとして登録 = 問合せ登録の確認待ち (${res})`);
    res = await run(admin, AI.unblockMailSender, { address: "seminar@consul-b.example" });
    ok(!S.blockedSenders(db()).length, "今後表示しないを取り消せる");
    for (const k of Object.keys(extra)) delete extra[k];
  }

  // UIDVALIDITY が変わった → 起点を作り直す (同じメールを別の ID で二重に知らせないよう、直近 24 時間の 20 通までに限る)
  uidValidity = 888;
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && r.baseline, "UIDVALIDITY が変わったら起点を作り直す");

  // Xserver のように EXAMINE で UIDNEXT を返さないサーバー: STATUS の値で読んだところを残す (2026-12-01 の本番)
  omitUidNext = true;
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && typeof F.inboundMailState(db()).lastUid === "number" && commands.some((c) => c.startsWith("STATUS")), `UIDNEXT を返さないサーバーでも読んだところ (lastUid) を残す (${F.inboundMailState(db()).lastUid})`);
  r = await M.pollInboundMail({ force: true });
  ok(r.ok && !r.baseline, "次の回は「最初の 1 回」を繰り返さない");
  omitUidNext = false;

  process.env.INBOUND_MAIL_PASSWORD = "wrong";
  r = await M.pollInboundMail({ force: true });
  ok(!r.ok && /ログインできませんでした/.test(r.error ?? "") && /ログインできませんでした/.test(F.inboundMailState(db()).lastError ?? ""), `ログインの失敗は分かる言葉で残す (${r.error})`);
  server.close();
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
process.exit(0);
