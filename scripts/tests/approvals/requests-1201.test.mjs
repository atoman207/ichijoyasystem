/**
 * お客様のご要望 2026-12-01 (15:34) のテスト
 *   node scripts/tests/approvals/requests-1201.test.mjs   (npm run test:approvals)
 * ■1 ほかの画面から予定表へ移るときは該当店舗の週の表示 (msg-link.ts・case-flow.ts の「予定を見る」・予定表の検索)
 * ■2 予定表の初期表示: 本部・管理者は合志店 (店舗の並びの最初)、社員ごとの指定 (本部など) が優先 (schedule-default.ts・設定の画面・手直しの道具)
 * ■3 予定表の日付は選んだらすぐ表示 (AutoApplyForm。画面の部品なのでコードの確かめ)
 * ■4 見積・受注・顧客の登録と顧客情報の変更は承認不要。顧客の重要情報の変更は 店舗スタッフ → 担当店舗の店長・本部・管理者、
 *    店長 → 本部・管理者 に社内連絡で知らせ、本部・管理者の変更は知らせない。登録・変更は変更前と変更後を変更履歴に残す
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-requests-1201-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "requests-1201-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  CHAT_DB_PATH: path.join(work, "chat.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-requests-1201",
  CRON_SECRET: "test-cron-secret-1201",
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
    await fn();
    return { path: null, msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, search: u.search, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  return fd;
};
const src = (p) => fs.readFileSync(path.join(root, p), "utf8");

const store = await imp("lib/db/store.ts");
const P = await imp("lib/auth/permissions.ts");
const AR = await imp("lib/approval-rules.ts");
const CA = await imp("lib/actions/customers.ts");
const CN = await imp("lib/customer-change-notice.ts");
const OS = await imp("lib/ops-settings.ts");
const SD = await imp("lib/schedule-default.ts");
const SDA = await imp("lib/actions/schedule-default.ts");
const L = await imp("lib/msg-link.ts");
await store.syncDb();
const db = () => store.getDb();
const user = (id) => db().users.find((u) => u.id === id);
const admin = db().users.find((u) => u.active && u.role === "admin");
const hqStaff = db().users.find((u) => u.active && u.role === "hq_staff");
const koshiManager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const chuoManager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === "chuo");
const koshiStaff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
ok(admin && hqStaff && koshiManager && chuoManager && koshiStaff, "サンプルデータ: 管理者・本部スタッフ・合志店と中央店の店長・合志店の社員");
const now = new Date().toISOString();
await store.mutate((d) => {
  const base = { kana: "", type: "individual", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
  d.customers.push({ ...base, id: "c_r1", code: "C-R1", name: "例題 一郎", phone: "090-1201-0001", address: "熊本県テスト市かがみ町1-2", storeId: "koshi" });
  d.customers.push({ ...base, id: "c_r2", code: "C-R2", name: "例題 次郎", phone: "090-1201-0002", address: "熊本県テスト市かがみ町3-4", storeId: "koshi" });
  d.customers.push({ ...base, id: "c_r3", code: "C-R3", name: "例題 三郎", phone: "", address: "熊本県テスト市かがみ町5-6", storeId: "koshi" });
});
const cust = (id) => db().customers.find((c) => c.id === id);
const editForm = (c, over) => form({ name: c.name, kana: c.kana ?? "", type: c.type, phone: c.phone ?? "", email: c.email ?? "", address: c.address, postalCode: c.postalCode ?? "", storeId: c.storeId, assignedUserId: c.assignedUserId ?? "", preferredChannel: c.preferredChannel ?? "phone", tags: (c.tags ?? []).join(","), notes: c.notes ?? "", ...over });
const noticeOf = (customerId) => db().threads.find((t) => t.kind === "notice" && t.relatedType === "customer" && t.relatedId === customerId);
const noticeMessages = (customerId) => {
  const t = noticeOf(customerId);
  return t ? db().messages.filter((m) => m.threadId === t.id) : [];
};

/* ================================================================== */
section("■4-1 顧客の登録: 承認・お知らせなし、登録した内容を変更履歴に");
{
  eq([OS.opsSettings(db()).customerCreators, OS.userCanCreateCustomer(db(), koshiStaff)], ["all", true], "顧客の新規登録は初期設定で全員 (店舗スタッフも)");
  const threads0 = db().threads.length;
  const r = await act(koshiStaff, () => CA.createCustomer(form({ name: "登録 花子", kana: "とうろく はなこ", phone: "090-1201-0099", address: "熊本県テスト市みほん町9-9", storeId: "koshi", type: "individual", confirmDuplicate: "1" })));
  const c = db().customers.find((x) => x.name === "登録 花子");
  ok(!r.err && c, `店舗スタッフが顧客を登録できる (${r.msg ?? r.err})`);
  const log = db().auditLogs.find((l) => l.entity === "customer" && l.entityId === c?.id && l.action === "create");
  ok(log?.userId === koshiStaff.id && log.changes?.some((x) => x.field === "phone" && x.after === "090-1201-0099") && log.changes?.some((x) => x.field === "name" && x.before === null), "変更履歴: 誰が・いつ・登録した内容 (変更前は空)");
  eq([db().threads.length, db().approvals.some((a) => a.targetId === c?.id)], [threads0, false], "顧客の登録はお知らせ・承認なし");
}

/* ================================================================== */
section("■4-2 顧客情報の変更: 承認なし・変更前と変更後を記録・お知らせの宛先");
{
  eq(AR.approvalSettings(db()).customerChange, false, "顧客の重要情報の承認は既定でオフ");
  // 店舗スタッフが電話番号を変える → すぐ反映・担当店舗の店長・本部・管理者に知らせる
  let r = await act(koshiStaff, () => CA.updateCustomer("c_r1", editForm(cust("c_r1"), { phone: "090-1201-1111", changeReason: "現場でお客様に確認" })));
  eq([r.err, cust("c_r1").phone, db().approvals.some((a) => a.type === "customer_change" && a.targetId === "c_r1")], [null, "090-1201-1111", false], `店舗スタッフの電話番号の変更はすぐ反映 (承認なし) (${r.msg ?? r.err})`);
  ok(r.msg?.includes("担当店舗の店長・本部・管理者にお知らせしました"), "画面の知らせ: 担当店舗の店長・本部・管理者に知らせた");
  const upd = db().auditLogs.filter((l) => l.entity === "customer" && l.entityId === "c_r1" && l.action === "update").at(-1);
  ok(upd?.userId === koshiStaff.id && upd.changes?.some((x) => x.field === "phone" && x.before === "090-1201-0001" && x.after === "090-1201-1111"), "変更履歴: 変更前と変更後");
  const m1 = noticeMessages("c_r1").at(-1);
  const want = [koshiManager.id, ...db().users.filter((u) => u.active && (u.role === "admin" || u.role === "hq_staff")).map((u) => u.id)].sort();
  eq([...(m1?.mentions ?? [])].sort(), [...new Set(want)].sort(), "宛先: 合志店の店長 + 本部スタッフ + 管理者 (変更した本人は除く)");
  ok(m1?.userId === koshiStaff.id && m1.body.includes("電話: 090-1201-0001 → 090-1201-1111") && m1.body.includes("理由: 現場でお客様に確認"), "お知らせの本文: 変更前 → 変更後・理由");
  ok(!m1?.mentions.includes(chuoManager.id), "ほかの店舗の店長には知らせない");
  const t1 = noticeOf("c_r1");
  ok(t1?.title.startsWith(CN.CUSTOMER_NOTICE_PREFIX) && t1.storeId === "koshi", "社内連絡の件名「【顧客情報の変更】…」・お客様の店舗");
  // もう一度変えると同じスレッドに続ける
  r = await act(koshiStaff, () => CA.updateCustomer("c_r1", editForm(cust("c_r1"), { address: "熊本県テスト市かがみ町1-3" })));
  eq([noticeMessages("c_r1").length, db().threads.filter((t) => t.relatedType === "customer" && t.relatedId === "c_r1").length], [2, 1], "同じお客様のお知らせは同じ社内連絡に続ける");
  // 店長が変更 → 本部・管理者だけ (店長は除く)
  r = await act(chuoManager, () => CA.updateCustomer("c_r2", editForm(cust("c_r2"), { phone: "090-1201-2222" })));
  const m2 = noticeMessages("c_r2").at(-1);
  const hqAdmins = db().users.filter((u) => u.active && (u.role === "admin" || u.role === "hq_staff")).map((u) => u.id).sort();
  eq([r.err, cust("c_r2").phone, [...(m2?.mentions ?? [])].sort()], [null, "090-1201-2222", hqAdmins], `店長の変更 → 本部・管理者に知らせる (担当店舗の店長には知らせない) (${r.msg ?? r.err})`);
  ok(r.msg?.includes("本部・管理者にお知らせしました"), "画面の知らせ: 本部・管理者");
  // 本部・管理者の変更 → 知らせない (承認もなし)。変更履歴は残す
  const before3 = noticeMessages("c_r2").length;
  r = await act(admin, () => CA.updateCustomer("c_r2", editForm(cust("c_r2"), { phone: "090-1201-3333" })));
  eq([r.err, cust("c_r2").phone, noticeMessages("c_r2").length], [null, "090-1201-3333", before3], `管理者の変更は知らせない (${r.msg ?? r.err})`);
  ok(db().auditLogs.some((l) => l.entity === "customer" && l.entityId === "c_r2" && l.userId === admin.id && l.changes?.some((x) => x.field === "phone" && x.after === "090-1201-3333")), "管理者の変更も変更履歴に残る (権限に関係なく)");
  r = await act(hqStaff, () => CA.updateCustomer("c_r2", editForm(cust("c_r2"), { phone: "090-1201-4444" })));
  eq([r.err, cust("c_r2").phone, noticeMessages("c_r2").length], [null, "090-1201-4444", before3], `本部スタッフの変更も知らせない・承認なし (${r.msg ?? r.err})`);
  // 空の項目に入れる (追記) とメモだけの変更は知らせない
  r = await act(koshiStaff, () => CA.updateCustomer("c_r3", editForm(cust("c_r3"), { phone: "090-1201-5555" })));
  eq([r.err, cust("c_r3").phone, noticeMessages("c_r3").length], [null, "090-1201-5555", 0], `空の電話番号に入れる (追記) は知らせない (${r.msg ?? r.err})`);
  r = await act(koshiStaff, () => CA.updateCustomer("c_r3", editForm(cust("c_r3"), { notes: "駐車場は裏" })));
  eq([r.err, cust("c_r3").notes, noticeMessages("c_r3").length], [null, "駐車場は裏", 0], "重要な情報でない項目 (メモ) の変更は知らせない");
  // 宛先の決まり (純粋な関数)
  const names = (list) => list.map((u) => u.id).sort();
  eq(names(CN.customerChangeRecipients(db(), koshiStaff, "chuo")), [chuoManager.id, ...hqAdmins].sort(), "ほかの店舗のお客様を変えたときは、そのお客様の店舗の店長");
  eq([CN.customerChangeRecipients(db(), admin, "koshi").length, CN.customerChangeRecipients(db(), hqStaff, "koshi").length], [0, 0], "本部・管理者の変更は宛先なし");
  eq([CN.customerNoticeAudience(db(), koshiStaff), CN.customerNoticeAudience(db(), koshiManager), CN.customerNoticeAudience(db(), admin)], ["担当店舗の店長・本部・管理者", "本部・管理者", undefined], "編集の画面の案内の宛先");
  // 設定で承認を必要にしたとき (今までの動き): 店舗スタッフの重要な情報の変更は承認の申請
  await store.mutate((d) => {
    d.settings.push({ id: AR.APPROVAL_SETTINGS_ID, value: { customerChange: true }, updatedAt: now });
  });
  r = await act(koshiStaff, () => CA.updateCustomer("c_r1", editForm(cust("c_r1"), { phone: "090-1201-6666" })));
  const pend = db().approvals.find((a) => a.type === "customer_change" && a.targetId === "c_r1" && a.status === "pending");
  eq([cust("c_r1").phone, pend?.requiredRole], ["090-1201-1111", "store_manager"], `設定で承認を必要にしたときは承認の申請 (今までどおり) (${r.msg ?? r.err})`);
  await store.mutate((d) => {
    d.settings = d.settings.filter((s) => s.id !== AR.APPROVAL_SETTINGS_ID);
    d.approvals = d.approvals.filter((a) => a.id !== pend?.id);
  });
}

/* ================================================================== */
section("■4-3 画面の言葉 (承認の申請の言葉が残っていない)");
{
  ok(src("src/app/(app)/quotes/new/page.tsx").includes("見積の登録は承認不要です"), "見積の作成の画面の案内");
  ok(!src("src/app/(app)/quotes/[id]/page.tsx").includes("管理者・店長の見積"), "見積の画面: 「管理者・店長の見積」の案内をやめた");
  ok(src("src/app/(app)/customers/[id]/edit/page.tsx").includes("noticeNote"), "顧客の編集の画面: お知らせの案内");
  ok(src("src/lib/chatbot/sources.ts").includes("見積の登録 (確定)・受注 (契約) の登録・顧客の登録・顧客情報の変更は、誰でも承認なし"), "チャットボットの資料「承認の仕組み」も直した");
}

/* ================================================================== */
section("■1 ほかの画面から予定表へ: 該当店舗の週の表示");
{
  eq(L.scheduleWeekHref("2026-12-08", "nishi", "ev_x"), "/schedule?view=week&date=2026-12-08&store=nishi&hl=ev_x", "週の表示・店舗・目印");
  const SF = await imp("lib/schedule-find.ts");
  eq(SF.scheduleHref({ id: "ev_y", date: "2026-12-09", storeId: "tamana" }), "/schedule?view=week&date=2026-12-09&store=tamana&hl=ev_y&qe=ev_y", "予定表の検索の結果も週の表示 (予定の小さな画面を開く)");
  // 問い合わせの登録のあとの「予定を見る」(案件の流れ)
  const CF = await imp("lib/case-flow.ts");
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const day = new Date(Date.parse(`${today}T00:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_r1", number: "INQ-2026-1201", customerId: "c_r1", storeId: "chuo", channel: "phone", category: "tatami", summary: "畳の見積", detail: "", status: "in_progress", receivedAt: now, createdBy: koshiStaff.id, createdAt: now, updatedAt: now, media: "web" });
    d.schedule.push({ id: "ev_r1", title: "（かがみ町）例題 見積", kind: "survey", date: day, storeId: "chuo", assigneeIds: [chuoManager.id], inquiryId: "inq_r1", customerId: "c_r1", source: "manual", createdBy: koshiStaff.id, createdAt: now, updatedAt: now });
  });
  const flow = CF.caseFlow(db(), { inquiryId: "inq_r1" }, new Date());
  eq([flow.next?.button, flow.next?.href], ["予定を見る", `/schedule?view=week&date=${day}&store=chuo&hl=ev_r1`], "「予定を見る」は該当店舗 (中央店) の週の予定表・予定に目印");
  const step = flow.steps.find((s) => s.key === "schedule");
  eq(step?.href, `/schedule?view=week&date=${day}&store=chuo&hl=ev_r1`, "案件の流れの「日程」も同じ");
  ok(src("src/components/schedule/CaseSchedule.tsx").includes("eventWeekHref(e)"), "案件の予定の一覧の「○○の予定表で見る」も週の表示");
  ok(src("src/app/(app)/page.tsx").includes("scheduleWeekHref(today)") && !src("src/app/(app)/page.tsx").includes("view=day&date=${today}"), "ホームの「予定表」も週の表示");
  ok(src("src/app/(app)/schedule/[id]/page.tsx").includes("const back = eventWeekHref(e);"), "予定の画面の「予定表」へ戻るも週の表示・予定の店舗");
  ok(src("src/components/schedule/CalendarViews.tsx").includes("data-hl=") && src("src/app/(app)/schedule/page.tsx").includes("<ScrollToMark id={highlightId} />"), "予定表は目印の予定に枠を付けて見える位置へ");
}

/* ================================================================== */
section("■2 予定表の初期表示の店舗");
{
  const fake = (role, storeId, id = `u_${role}_${storeId}`) => ({ id, role, storeId, name: "x", email: `${id}@ichijoya.example`, active: true });
  eq([SD.defaultScheduleStore(db(), fake("admin", "hq")), SD.defaultScheduleStore(db(), fake("hq_staff", "hq")), SD.defaultScheduleStore(db(), fake("admin", "nishi"))], ["koshi", "koshi", "koshi"], "本部・管理者 → 合志店 (所属の店舗にかかわらず)");
  eq([SD.defaultScheduleStore(db(), fake("store_staff", "tamana")), SD.defaultScheduleStore(db(), fake("store_manager", "chuo"))], ["tamana", "chuo"], "店舗の社員・店長 → 所属の店舗 (今までどおり)");
  // 画面で社員ごとに指定 (管理者だけ)
  let r = await act(koshiStaff, () => SDA.updateScheduleDefault(form({ hq: "", [`u.${admin.id}`]: "hq" })));
  ok(r.err?.includes("管理者"), "初期表示の店舗の設定は管理者だけ");
  r = await act(admin, () => SDA.updateScheduleDefault(form({ hq: "", [`u.${hqStaff.id}`]: "hq", [`u.${koshiStaff.id}`]: "" })));
  eq([r.err, SD.defaultScheduleStore(db(), hqStaff), SD.defaultScheduleStore(db(), admin)], [null, "hq", "koshi"], `社員ごとの指定 (本部) が優先・ほかの本部・管理者は合志店 (${r.msg ?? r.err})`);
  const log = db().auditLogs.filter((l) => l.entity === "settings" && l.entityId === SD.SCHEDULE_DEFAULT_ID).at(-1);
  ok(log?.userId === admin.id && log.changes?.some((c) => c.after === "本部・ショールーム" && String(c.field).includes(hqStaff.name)), "変更履歴: 誰の初期表示を何に変えたか");
  r = await act(admin, () => SDA.updateScheduleDefault(form({ hq: "nishi", [`u.${hqStaff.id}`]: "hq" })));
  eq([SD.defaultScheduleStore(db(), admin), SD.defaultScheduleStore(db(), hqStaff), SD.defaultScheduleStore(db(), koshiStaff)], ["nishi", "hq", "koshi"], "本部・管理者の既定も変えられる (店舗の社員は所属のまま)");
  r = await act(admin, () => SDA.updateScheduleDefault(form({ hq: "nishi", [`u.${hqStaff.id}`]: "hq" })));
  ok(r.msg?.includes("変更はありませんでした"), "同じ内容なら変えない");
  r = await act(admin, () => SDA.updateScheduleDefault(form({ hq: "gone" })));
  ok(r.err?.includes("見つかりません"), "ない店舗は断る");
  // 本番の手直しの道具 (data-fix の schedule-default・customer-creators)
  const R = await imp("app/api/cron/data-fix/route.ts");
  const call = async (q, body) => {
    const res = await R.POST(new Request(`http://127.0.0.1/api/cron/data-fix?${q}`, { method: "POST", headers: { authorization: "Bearer test-cron-secret-1201", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  let x = await call("task=schedule-default", { hq: "", users: { [admin.id]: "hq" } });
  eq([x.status, x.body.applied, SD.defaultScheduleStore(db(), admin)], [200, false, "nishi"], "手直しの道具: 確認だけでは書かない");
  x = await call("task=schedule-default&apply=1", { hq: "", users: { [admin.id]: "hq" } });
  eq([x.status, x.body.applied, SD.defaultScheduleStore(db(), admin), SD.defaultScheduleStore(db(), hqStaff), SD.scheduleDefaultSettings(db()).hq], [200, true, "hq", "hq", undefined], "手直しの道具: 書いた社員だけ置き換え (ほかの社員の指定は残る)・hq を空にすると既定 (合志店)");
  x = await call("task=schedule-default&apply=1", { users: { u_nobody: "hq" } });
  eq(x.status, 400, "手直しの道具: いない社員は断る");
  await store.mutate((d) => {
    const row = d.settings.find((s) => s.id === OS.OPS_SETTINGS_ID);
    if (row) row.value = { customerCreators: "office_and_managers" };
    else d.settings.push({ id: OS.OPS_SETTINGS_ID, value: { customerCreators: "office_and_managers" }, updatedAt: now });
  });
  eq(OS.userCanCreateCustomer(db(), koshiStaff), false, "(本番と同じ) 以前に「事務担当・本部・管理者 + 店長」を保存していると店舗スタッフは登録できない");
  x = await call("task=customer-creators&mode=all");
  eq([x.status, x.body.applied, x.body.saved], [200, false, "office_and_managers"], "手直しの道具: 確認だけ");
  x = await call("task=customer-creators&mode=all&apply=1");
  eq([x.status, x.body.applied, OS.opsSettings(db()).customerCreators, OS.userCanCreateCustomer(db(), koshiStaff)], [200, true, "all", true], "手直しの道具: 全員にする");
  ok(db().auditLogs.some((l) => l.entity === "settings" && l.entityId === OS.OPS_SETTINGS_ID && l.summary.includes("全員")), "手直しも変更履歴に残る");
  x = await call("task=customer-creators&mode=all&apply=1");
  eq(x.body.applied, false, "同じ設定なら書かない");
}

/* ================================================================== */
section("■3 予定表の日付は選んだらすぐ表示 (「表示」を押さない)");
{
  const page = src("src/app/(app)/schedule/page.tsx");
  const comp = src("src/components/schedule/AutoApplyForm.tsx");
  ok(page.includes('<AutoApplyForm action="/schedule"') && page.includes('<button type="submit" className="sr-only">'), "予定表の絞り込みは選んだらすぐ表示 (「表示」のボタンは画面に出さない)");
  ok(comp.includes("router.push") && comp.includes("setTimeout(go, 1200)") && comp.includes(">= 2000") && comp.includes("<= 2099"), "カレンダーで選んだらすぐ・キーボードで打っているあいだは打ち終わってから・2000〜2099 年の日付だけ");
  ok(/if \(day && day\.value && !okDate\(day\.value\)\) return;/.test(comp) && /clearTimeout\(timer\.current\);\s*timer\.current = undefined;\s*if \(!okDate\(el\.value\)\) return;/.test(comp), "打っている途中の日付 (「202701-08-21」など) では移らず、待っていた移動も取りやめる (ブラウザーで確かめた不具合の再発防止)");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
