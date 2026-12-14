// 実行: npm run test:inbound (または node scripts/tests/inbound/mail-compose.test.mjs)
// システムから送る通常のメール (お客様のご質問 2026-12-11「■14」): 宛先の読み取り・返信の件名と引用・添付の確かめ・送信 (偽物のメールサービス)・
// お客様のやりとり履歴・登録のない相手の返信を表示する登録・返信できる人。名前・アドレスはすべて架空
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-mail-compose-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_|MAIL_)/.test(k)) delete process.env[k];

// メールサービスの偽物 (Resend の形)。宛先に fail を含むと 500
const sent = [];
const mailServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body || "{}");
    if ((j.to ?? []).some((a) => a.includes("fail"))) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "rejected" }));
      return;
    }
    sent.push({ path: req.url, auth: req.headers.authorization, body: j });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: `re_${sent.length}` }));
  });
});
await new Promise((r) => mailServer.listen(0, "127.0.0.1", r));
const mailBase = `http://127.0.0.1:${mailServer.address().port}`;

Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "mail-compose-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  SESSION_SECRET: "test-secret-for-mail-compose",
  APP_BASE_URL: "https://example.test",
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
async function as(user, fn) {
  globalThis.__testUser = user;
  try {
    return await fn();
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj, files = []) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, String(v));
  for (const f of files) fd.append("files", f);
  return fd;
};

const store = await imp("lib/db/store.ts");
const C = await imp("lib/mail-compose.ts");
const A = await imp("lib/actions/mail.ts");
const FEED = await imp("lib/inbound/feed.ts");
const SND = await imp("lib/inbound/senders.ts");
const db = () => store.getDb();
const now = new Date().toISOString();

section("宛先の読み取り");
{
  const r = C.parseMailRecipients("架空 太郎 <Taro@Example.test>、jiro@example.test; jiro@example.test\nnot-mail");
  eq(r.list, ["taro@example.test", "jiro@example.test"], "名前つき・読点・セミコロン・改行で区切り、小文字にして重ねない");
  eq(r.bad, ["not-mail"], "形の正しくない宛先を知らせる");
  ok(C.parseMailRecipients("a@x.test,b@x.test,c@x.test,d@x.test,e@x.test,f@x.test").tooMany, "6 件は多すぎる");
  eq(C.parseMailRecipients("ｙａｍａｄａ＠ｅｘａｍｐｌｅ．ｔｅｓｔ").list, ["yamada@example.test"], "全角で書いたアドレスも読む");
  eq(C.parseMailRecipients("").list, [], "空");
}

section("返信の件名と引用・署名・添付");
{
  eq(C.replySubject("見積の件"), "Re: 見積の件", "Re: を付ける");
  eq(C.replySubject("RE: 見積の件"), "RE: 見積の件", "すでに RE: ならそのまま");
  eq(C.replySubject("Re：見積の件"), "Re：見積の件", "全角のコロンもそのまま");
  const q = C.replyQuote({ from: "架空工務店", fromDetail: "info@kakuu-koumuten.example.test", at: "2026-12-10T01:30:00.000Z", subject: "日程の件", text: "お世話になります。\n来週はいかがでしょうか。" });
  ok(q.includes("架空工務店 <info@kakuu-koumuten.example.test>") && q.includes("件名: 日程の件") && q.includes("> 来週はいかがでしょうか。"), "元のメールを > で引用する");
  const sig = C.mailSignature({ company: "株式会社一畳屋", store: "架空店", name: "架空 一郎", phone: "096-000-0000", email: "info@example.test" });
  eq(sig.split("\n"), ["--", "株式会社一畳屋 架空店", "架空 一郎", "TEL 096-000-0000", "info@example.test"], "署名");
  eq(C.cleanMailFileName("../図面/a:b?.pdf"), "ab.pdf", "ファイル名の場所と使えない文字を外す");
  eq(C.cleanMailFileName(""), "添付", "空の名前");
  ok(C.mailFilesProblem(Array.from({ length: 6 }, (_, i) => ({ name: `${i}.pdf`, size: 10 })))?.includes("5 つ"), "6 つは多すぎる");
  ok(C.mailFilesProblem([{ name: "a.pdf", size: 5 * 1024 * 1024 }])?.includes("4 MB"), "合計 4 MB まで");
  eq(C.mailFilesProblem([{ name: "a.pdf", size: 1000 }]), undefined, "小さなファイルは送れる");
}

section("差出人に登録する宛先 (replyRegisterPlan)");
{
  const known = (a) => a === "known@example.test";
  const p = C.replyRegisterPlan(["staff@ichijoya.example.test", "known@example.test", "A@x.test", "a@x.test", "b@x.test", "c@x.test"], { ownDomains: ["Ichijoya.example.test"], known, room: 2 });
  eq(p, { add: ["a@x.test", "b@x.test"], own: ["staff@ichijoya.example.test"], full: ["c@x.test"] }, "自社のドメインと登録済みは登録しない・同じアドレスは 1 回・上限を超えた分は登録できない分として返す");
  eq(C.replyRegisterPlan(["a@x.test"], { ownDomains: [], known: () => false, room: -3 }), { add: [], own: [], full: ["a@x.test"] }, "空きがなければ登録しない");
}

const staffA = db().users.find((u) => u.active && u.role === "store_staff");
const S = staffA.storeId;
const staffB = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId !== S);
await store.mutate((x) => {
  x.customers.push({ id: "c_mc1", code: "C-99971", name: "架空 花子", kana: "", phone: "", postalCode: "", address: "熊本県架空市架空町1-1", storeId: S, type: "individual", preferredChannel: "email", firstContactChannel: "email", tags: [], notes: "", email: "hanako@example.test", createdAt: now, updatedAt: now });
  x.settings.push({ id: SND.MAIL_SENDER_SEEN_ID, value: { list: [{ address: "new-partner@example.test", firstAt: now, lastAt: now, count: 1 }] }, updatedBy: "system", updatedAt: now });
  FEED.addInbound(x, { id: "mail_77_1", channel: "email", at: now, from: "架空工務店", fromDetail: "info@kakuu-koumuten.example.test", subject: "日程の件", text: "来週はいかがでしょうか。", storeId: S, party: "other" });
});

section("送信の設定がないとき");
{
  const r = await as(staffA, () => A.sendOrdinaryMail(form({ to: "hanako@example.test", subject: "件名", body: "本文" })));
  ok(!r.ok && r.error.includes("送信設定"), "設定がなければ送らずに知らせる");
  eq(sent.length, 0, "何も送らない");
}

Object.assign(process.env, { RESEND_API_KEY: "test-key", RESEND_API_BASE: mailBase, MAIL_FROM: "一畳屋 <info@ichijoya-mail.example.test>" });

section("入力の確かめ");
{
  const bad = await as(staffA, () => A.sendOrdinaryMail(form({ to: "hanako@example", subject: "件名", body: "本文" })));
  ok(!bad.ok && bad.error.includes("形が正しくない"), "形の正しくない宛先は断る");
  const noSub = await as(staffA, () => A.sendOrdinaryMail(form({ to: "hanako@example.test", subject: " ", body: "本文" })));
  ok(!noSub.ok && noSub.error.includes("件名"), "件名は必須");
  const noBody = await as(staffA, () => A.sendOrdinaryMail(form({ to: "hanako@example.test", subject: "件名", body: "  \n " })));
  ok(!noBody.ok && noBody.error.includes("本文"), "本文は必須");
  const big = await as(staffA, () => A.sendOrdinaryMail(form({ to: "hanako@example.test", subject: "件名", body: "本文" }, [new File([new Uint8Array(4 * 1024 * 1024 + 10)], "big.pdf", { type: "application/pdf" })])));
  ok(!big.ok && big.error.includes("4 MB"), "添付が大きすぎれば断る");
  eq(sent.length, 0, "どれも送らない");
}

section("送信 (お客様と登録のない相手・添付つき)");
{
  const r = await as(staffA, () =>
    A.sendOrdinaryMail(form({ to: "hanako@example.test, new-partner@example.test", subject: "畳の色の件\n(ご確認)", body: "架空 花子 様\n\n見本の写真をお送りします。", registerReply: "on" }, [new File(["%PDF-1.4 test"], "見本/色.pdf", { type: "application/pdf" })])),
  );
  ok(r.ok && r.message.includes("架空 花子 (hanako@example.test)") && r.message.includes("new-partner@example.test") && r.message.includes("届いたメッセージ"), `結果の知らせ (${r.ok ? r.message : r.error})`);
  eq(sent.length, 2, "宛先ごとに 1 通ずつ");
  eq(sent.map((s) => s.body.to), [["hanako@example.test"], ["new-partner@example.test"]], "ほかの宛先は相手に見えない");
  eq(sent[0].body.subject, "畳の色の件 (ご確認)", "件名の改行は空白にする");
  eq(sent[0].body.from, "一畳屋 <info@ichijoya-mail.example.test>", "送信元は会社のメール");
  eq(sent[0].body.attachments?.map((a) => [a.filename, Buffer.from(a.content, "base64").toString()]), [["色.pdf", "%PDF-1.4 test"]], "添付を送る");
  const ds = db().deliveries.filter((d) => d.purpose === "message" && d.channel === "email");
  eq(ds.map((d) => [d.recipient, d.status, d.userId === staffA.id]), [["hanako@example.test", "sent", true], ["new-partner@example.test", "sent", true]], "送信履歴に残す");
  const log = db().commLogs.find((c) => c.customerId === "c_mc1" && c.channel === "email");
  ok(log && log.direction === "outbound" && log.subject === "畳の色の件 (ご確認)" && log.body.includes("(添付: 色.pdf)") && log.deliveryId === ds[0].id && log.storeId === S, "お客様のやりとり履歴に残す");
  const reg = SND.mailSenders(db()).find((x) => x.address === "new-partner@example.test");
  ok(reg && reg.kind === "other" && reg.storeId === S && reg.addedBy === staffA.id, "登録のない相手は返信を表示するため差出人に登録 (送った人の店舗)");
  ok(!SND.seenSenders(db()).some((x) => x.address === "new-partner@example.test"), "「最近届いた登録のない差出人」から外す");
  ok(!SND.mailSenders(db()).some((x) => x.address === "hanako@example.test"), "お客様は差出人に登録しない (お客様のメールはもともと表示する)");
  ok(db().auditLogs.some((a) => a.entity === "delivery" && a.action === "send" && a.summary.includes("畳の色の件")), "変更履歴に送信を残す");
}

section("差出人に登録しない・送れなかった宛先");
{
  sent.length = 0;
  const r = await as(staffA, () => A.sendOrdinaryMail(form({ to: "other@example.test, fail@example.test", subject: "件名", body: "本文" })));
  ok(r.ok && r.message.includes("fail@example.test には送れませんでした"), "一部の宛先に送れなかったことを知らせる");
  eq(r.ok ? r.failed : undefined, ["fail@example.test"], "送れなかった宛先を返す (画面は宛先の欄をその宛先だけにする)");
  ok(!SND.mailSenders(db()).some((x) => x.address === "other@example.test"), "チェックを外せば差出人に登録しない");
  const all = await as(staffA, () => A.sendOrdinaryMail(form({ to: "fail@example.test", subject: "件名", body: "本文" })));
  ok(!all.ok && all.error.startsWith("送信できませんでした"), "どこにも送れなければエラー (入力は画面に残る)");
}

section("送ったメール: 一覧・案件から・内容と添付 (お客様のご要望 2026-12-14「■11」)");
{
  const SM = await imp("lib/sent-mails.ts");
  const ST = await imp("lib/storage.ts");
  const admin = db().users.find((u) => u.active && u.role === "admin");
  const first = db().deliveries.find((d) => d.subject === "畳の色の件 (ご確認)" && d.recipient === "hanako@example.test");
  eq((await ST.readObject(SM.sentAttachmentKey(first.id, 0)))?.toString(), "%PDF-1.4 test", "添付ファイルを送ったときのまま残す");
  await store.mutate((x) => {
    x.inquiries.push({ id: "inq_mc1", number: "INQ-99971", receivedAt: now, channel: "phone", storeId: S, customerId: "c_mc1", contactName: "架空 花子", category: "tatami", summary: "畳", detail: "", status: "new", urgency: "normal", createdAt: now, updatedAt: now });
    x.quotes.push({ id: "q_mc1", number: "Q-99971", version: 1, inquiryId: "inq_mc1", customerId: "c_mc1", storeId: S, title: "畳表替え", category: "tatami", items: [], subtotal: 0, discount: 0, taxRate: 0.1, tax: 0, total: 0, status: "approved", createdBy: staffA.id, createdAt: now, updatedAt: now, history: [] });
  });
  sent.length = 0;
  const bad = await as(staffA, () => A.sendOrdinaryMail(form({ to: "a@b.example.test", subject: "件名", body: "本文", caseId: "nothing" })));
  ok(!bad.ok && bad.error.includes("案件が見つかりません") && sent.length === 0, "ない案件には付けない (送らない)");
  const r = await as(staffA, () => A.sendOrdinaryMail(form({ to: "genba@maker.example.test", subject: "寸法の確認", body: "寸法をご確認ください。", caseId: "inq_mc1" })));
  ok(r.ok, `案件からメールを送る (${r.ok ? r.message : r.error})`);
  const d = db().deliveries.find((x) => x.subject === "寸法の確認");
  eq([d.relatedType, d.relatedId], ["quote", "q_mc1"], "送信履歴を案件の今の記録につなぐ");
  const log = db().commLogs.find((c) => c.deliveryId === d.id);
  ok(log?.customerId === "c_mc1" && log.relatedId === "q_mc1" && log.contactName === "genba@maker.example.test", "案件のやりとりにも残す (宛先が登録のないアドレスでも)");
  await store.mutate((x) => {
    const base = { channel: "email", body: "本文", status: "sent", createdAt: now, userId: admin.id };
    x.deliveries.push({ ...base, id: "dlv_n", recipient: "x@example.test", subject: "社内通知", purpose: "notify" });
    x.deliveries.push({ ...base, id: "dlv_labor", recipient: "office@labor.example.test", subject: "勤務表", attachments: ["勤務表.xlsx"], purpose: "document" });
    x.deliveries.push({ ...base, id: "dlv_q", recipient: "hanako@example.test", subject: "お見積書", attachments: ["御見積書.pdf"], purpose: "document", relatedType: "quote", relatedId: "q_mc1" });
  });
  const subj = (u, f) => SM.sentMails(db(), u, f).map((x) => x.d.subject);
  ok(!subj(admin).includes("社内通知") && subj(admin).includes("勤務表"), "社内の自動の通知は出さない・本部と管理者はすべて見られる");
  ok(!subj(staffB).includes("勤務表"), "労務士への勤務表などは店舗の社員に見せない");
  ok(subj(staffB).includes("お見積書"), "案件を見られる社員は、ほかの人が送った案件のメールも見られる");
  eq(SM.sentMailsOfCase(db(), staffA, new Set(["inq_mc1", "q_mc1"])).map((x) => x.d.subject).sort(), ["お見積書", "寸法の確認"].sort(), "案件のメールだけを並べる");
  eq(SM.sentMails(db(), admin, { kind: "quote" }).map((x) => x.d.id), ["dlv_q"], "種類で絞り込む");
  eq(SM.sentMails(db(), admin, { q: "架空花子 寸法" }).length, 1, "お名前と件名の言葉を組み合わせて探せる");
  eq(SM.sentMails(db(), admin, { q: "寸法の確認" })[0]?.ref?.href, "/quotes/q_mc1", "検索と案件へのリンク");
  ok(subj(staffA, { mine: true }).every((x) => x !== "お見積書"), "自分が送ったメールだけ");
}

section("自社のアドレス・一覧の上限");
{
  sent.length = 0;
  const own = await as(staffA, () => A.sendOrdinaryMail(form({ to: "someone@ichijoya-mail.example.test", subject: "社内の連絡", body: "本文", registerReply: "on" })));
  ok(own.ok && sent.length === 1, "自社のドメイン (送信元と同じ) にも送れる");
  ok(!SND.mailSenders(db()).some((x) => x.address === "someone@ichijoya-mail.example.test"), "自社のドメインのアドレスは差出人に登録しない");
  const before = SND.mailSenders(db()).length;
  const filler = Array.from({ length: SND.MAIL_SENDERS_MAX - before }, (_, i) => ({ address: `filler${i}@filler.example.test`, name: `filler${i}`, kind: "other", addedBy: "system", addedAt: now }));
  await store.mutate((x) => SND.writeMailSenders(x, [...SND.mailSenders(x), ...filler], "system"));
  eq(SND.mailSenders(db()).length, SND.MAIL_SENDERS_MAX, "一覧を上限まで埋める");
  const full = await as(staffA, () => A.sendOrdinaryMail(form({ to: "brand-new@partner.example.test", subject: "件名", body: "本文", registerReply: "on" })));
  ok(full.ok && full.message.includes("上限") && full.message.includes("brand-new@partner.example.test"), `上限で登録できなかったことを知らせる (${full.ok ? full.message : full.error})`);
  ok(!SND.mailSenders(db()).some((x) => x.address === "brand-new@partner.example.test"), "上限を超えて登録しない");
  await store.mutate((x) => SND.writeMailSenders(x, SND.mailSenders(x).filter((s) => !s.address.endsWith("@filler.example.test")), "system"));
}

section("届いたメールへの返信");
{
  sent.length = 0;
  const other = await as(staffB, () => A.sendOrdinaryMail(form({ to: "info@kakuu-koumuten.example.test", subject: "Re: 日程の件", body: "本文", replyId: "mail_77_1" })));
  ok(!other.ok && other.error.includes("元のメール"), "元のメールを見られない社員は返信できない");
  eq(sent.length, 0, "送らない");
  const mine = await as(staffA, () => A.sendOrdinaryMail(form({ to: "info@kakuu-koumuten.example.test", subject: "Re: 日程の件", body: "来週の水曜日はいかがでしょうか。", replyId: "mail_77_1", registerReply: "on" })));
  ok(mine.ok && sent.length === 1 && sent[0].body.to[0] === "info@kakuu-koumuten.example.test", "届いた店舗の社員は返信できる");
  ok(db().auditLogs.some((a) => a.entity === "delivery" && a.summary.includes("届いたメールへの返信")), "返信であることを変更履歴に残す");
}

mailServer.close();
console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
