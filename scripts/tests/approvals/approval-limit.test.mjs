/**
 * 見積・受注・契約の承認のテスト: 見積・受注の登録は誰でも承認不要 (お客様の決定 2026-12-01「■4」)、確定のあとの金額の変更は
 * 金額にかかわらず担当店舗の店長 (お客様の決定 2026-11-29「承認金額の上限は設けず、管理者による承認も不要」)
 *   node scripts/tests/approvals/approval-limit.test.mjs   (npm run test:approvals)
 * 1. 店舗スタッフ・店長・管理者の見積・受注の登録 → 承認なしで確定 (承認の記録は「承認不要のため承認を省略」・変更履歴に登録した内容) /
 *    確定のあとの金額の変更 → 担当店舗の店長
 * 2. 設定 → 承認ルールで基準額を決めたとき (例 50 万円) は、その額以上の金額の変更は管理者。0 に戻すと上限なし。登録は基準額にかかわらず承認なし
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-approval-limit-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "approval-limit-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-approval-limit",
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
      return { path: u.pathname, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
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

const store = await imp("lib/db/store.ts");
const AR = await imp("lib/approval-rules.ts");
const P = await imp("lib/auth/permissions.ts");
const QA = await imp("lib/actions/quotes.ts");
const AP = await imp("lib/actions/approvals.ts");
const SO = await imp("lib/actions/settings-ops.ts");
const C = await imp("lib/constants.ts");
await store.syncDb();
const db = () => store.getDb();
const koshi = db().stores.find((s) => s.id === "koshi");
const admin = db().users.find((u) => u.role === "admin" && u.active);
const manager = db().users.find((u) => u.active && u.role === "store_manager" && u.storeId === "koshi");
const staff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
ok(koshi && admin && manager && staff, "サンプルデータ: 合志店の店長・社員と管理者");
const now = new Date().toISOString();
await store.mutate((d) => {
  const base = { kana: "", type: "individual", phone: "", postalCode: "", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
  d.customers.push({ ...base, id: "cust_al1", code: "C-AL1", name: "承認 一郎", address: "熊本県テスト市かがみ町1-2", storeId: "koshi" });
  d.customers.push({ ...base, id: "cust_al2", code: "C-AL2", name: "本部 次郎", address: "熊本県テスト市かがみ町3-4", storeId: "hq" });
});
const items = JSON.stringify([{ name: "リフォーム工事", spec: "和室一式", qty: 1, unit: "式", unitPrice: 2_000_000 }]);
const quoteFrom = (r) => (r.path?.startsWith("/quotes/") ? db().quotes.find((q) => q.id === r.path.split("/")[2]) : undefined);
const approvalOf = (type, targetId) => db().approvals.filter((a) => a.type === type && a.targetId === targetId).at(-1);

/* ================================================================== */
section("1. 見積・受注の登録は誰でも承認不要 (お客様の決定 2026-12-01「■4」)");
{
  eq([C.APPROVAL_RULES.quoteAdminThreshold, AR.approvalSettings(db()).quoteAdminThreshold, AR.quoteNeedsAdmin(db(), 100_000_000)], [0, 0, false], "既定の基準額は 0 (上限なし)・1 億円でも金額で管理者にならない");
  ok(AR.quoteApprovalText(db()).includes("金額にかかわらず担当店舗の店長"), "画面の案内の文 (確定のあとの変更)");
  eq([P.skipsApproval(staff, "quote"), P.skipsApproval(staff, "order"), P.skipsApproval(manager, "quote"), P.skipsApproval(admin, "order")], [true, true, true, true], "見積・受注の登録は全員が承認なし");
  // 店舗スタッフの 200 万円の見積 → その場で確定 (承認の記録は「承認不要のため承認を省略」)
  let r = await act(staff, () => QA.createQuote(form({ customerId: "cust_al1", title: "和室リフォーム", items, intent: "submit" })));
  const q = quoteFrom(r);
  const ap = q && approvalOf("quote", q.id);
  eq([r.err, q?.status, ap?.status, ap?.decidedBy, ap?.decisionComment], [null, "approved", "approved", staff.id, "見積の登録は承認不要のため承認を省略"], `店舗スタッフの 200 万円の見積 → 承認なしで確定 (${r.msg ?? r.err})`);
  ok(r.msg?.includes("確定しました") && !r.msg?.includes("申請"), "画面の知らせは「確定しました」(承認の申請ではない)");
  ok(!db().approvals.some((a) => a.status === "pending" && a.targetId === q.id), "承認待ちの申請は作らない (店長への承認依頼・お知らせなし)");
  const logs = db().auditLogs.filter((l) => l.entity === "quote" && l.entityId === q.id);
  ok(logs.some((l) => l.action === "create" && l.changes?.some((c) => c.field === "total" && c.after === 2_200_000)) && logs.some((l) => l.summary.startsWith("見積を確定 (承認不要")) && !logs.some((l) => l.summary === "見積を承認"), "変更履歴: 登録した内容 (合計など) と「見積を確定 (承認不要)」を残し、「承認」の行は重ねない");
  // 店舗スタッフが受注にする → 承認なしで契約を確定
  r = await act(staff, () => QA.convertQuoteToOrder(q.id, form({})));
  const o = db().orders.find((x) => x.quoteId === q.id);
  const oap = o && approvalOf("order", o.id);
  eq([r.err, o?.status, oap?.status, oap?.decisionComment, db().quotes.find((x) => x.id === q.id).status], [null, "confirmed", "approved", "受注の登録は承認不要のため承認を省略", "accepted"], `店舗スタッフの受注の登録 → 承認なしで契約を確定 (${r.msg ?? r.err})`);
  ok(o.progressNotes.some((n) => n.body.includes("契約を確定しました (承認は不要です)")) && !o.progressNotes.some((n) => n.body.includes("契約承認を申請")), "受注の経過メモも「承認は不要」");
  ok(db().auditLogs.some((l) => l.entity === "order" && l.entityId === o.id && l.action === "create" && l.summary.includes("承認不要") && l.changes?.some((c) => c.field === "total")), "受注の登録も変更履歴に登録した内容 (契約金額など) を残す");
  // 店長・本部の案件の見積も承認なし
  r = await act(manager, () => QA.createQuote(form({ customerId: "cust_al1", title: "店長の大きな見積", items, intent: "submit" })));
  const mq = quoteFrom(r);
  eq([r.err, mq?.status, approvalOf("quote", mq?.id)?.status], [null, "approved", "approved"], `店長の見積も承認なしで確定 (${r.msg ?? r.err})`);
  r = await act(admin, () => QA.createQuote(form({ customerId: "cust_al2", title: "本部の見積", items, intent: "submit", storeId: "hq" })));
  const hq = quoteFrom(r);
  eq([r.err, hq?.status], [null, "approved"], `本部の案件の見積も承認なしで確定 (${r.msg ?? r.err})`);
  eq(P.approverRole(db().users, "hq", AR.quoteNeedsAdmin(db(), 2_000_000), staff.id), "admin", "本部の案件の変更の承認者は管理者 (今までどおり)");
  // 確定のあとの金額の変更 (差額が 1 万円を超える) は、これまでどおり店舗スタッフは担当店舗の店長の承認
  const more = JSON.stringify([{ name: "リフォーム工事", spec: "和室一式", qty: 1, unit: "式", unitPrice: 2_100_000 }]);
  r = await act(staff, () => QA.updateQuote(mq.id, form({ title: "店長の大きな見積", items: more, reason: "工事の範囲を広げた", taxMode: "excluded" })));
  const amend = approvalOf("quote_amend", mq.id);
  eq([r.err, amend?.status, amend?.requiredRole], [null, "pending", "store_manager"], `確定のあとの金額の変更は店長の承認 (今までどおり) (${r.msg ?? r.err})`);
  r = await act(manager, () => AP.decideApproval(amend.id, "approved", form({ comment: "" })));
  eq([r.err, db().quotes.find((x) => x.id === mq.id).version], [null, 2], `店長が承認 → 第 2 版 (${r.msg ?? r.err})`);
}

/* ================================================================== */
section("2. 基準額を決めたとき (設定 → 承認ルール): 確定のあとの金額の変更だけに使う");
{
  const save = (quote) => act(admin, () => SO.updateApprovalSettings(form({ quoteAdminThreshold: quote, expenseAdminThreshold: 50000, smallChangeLimit: 10000, noticeHq: "on" })));
  let r = await save(500000);
  eq([r.err, AR.approvalSettings(db()).quoteAdminThreshold, AR.approvalSettings(db()).customerChange], [null, 500000, false], "基準額 50 万円を保存できる (顧客の重要情報の承認はオフのまま)");
  r = await act(staff, () => QA.createQuote(form({ customerId: "cust_al1", title: "基準額以上", items, intent: "submit" })));
  const big = quoteFrom(r);
  eq([big?.status, approvalOf("quote", big?.id)?.status], ["approved", "approved"], "基準額以上の見積でも登録は承認なし");
  const more = JSON.stringify([{ name: "リフォーム工事", spec: "和室一式", qty: 1, unit: "式", unitPrice: 2_100_000 }]);
  r = await act(staff, () => QA.updateQuote(big.id, form({ title: "基準額以上", items: more, reason: "追加", taxMode: "excluded" })));
  eq(approvalOf("quote_amend", big.id)?.requiredRole, "admin", "基準額以上の金額の変更は管理者 (基準額を決めたときだけ)");
  r = await save(0);
  eq([r.err, AR.approvalSettings(db()).quoteAdminThreshold], [null, 0], "0 (上限なし) に戻せる");
  r = await act(staff, () => QA.createQuote(form({ customerId: "cust_al1", title: "上限なしに戻した", items, intent: "submit" })));
  const back = quoteFrom(r);
  r = await act(staff, () => QA.updateQuote(back.id, form({ title: "上限なしに戻した", items: more, reason: "追加", taxMode: "excluded" })));
  eq(approvalOf("quote_amend", back.id)?.requiredRole, "store_manager", "0 に戻すと金額の変更は金額にかかわらず店長");
  r = await save(5000);
  ok(r.err?.includes("0 (上限なし)"), "1 万円未満 (0 以外) は断る");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
fs.rmSync(work, { recursive: true, force: true });
