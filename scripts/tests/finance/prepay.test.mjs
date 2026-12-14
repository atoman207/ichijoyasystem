/**
 * お客様のご要望 2026-12-14「■10 前払いのお取引先 (作業・納品の前に請求書を発行して送るまでの流れ)」のテスト
 *   node scripts/tests/finance/prepay.test.mjs   (npm run test:finance)
 * 発行 (作業の担当・ポスティングを聞かない) → 送付 → 入金 (前受金) → 売上確定。先に全額の入金があっても売上確定ができる。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-prepay-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "prepay-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-prepay",
  CRON_SECRET: "test-cron-prepay",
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
    return { msg: null, err: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), sp: u.searchParams };
    }
    throw e;
  } finally {
    globalThis.__testUser = undefined;
  }
}
const form = (obj) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, String(x));
    else if (v !== undefined && v !== null) fd.set(k, String(v));
  }
  return fd;
};

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const now = new Date().toISOString();
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const day = (n) => {
  const d = new Date(`${today}T12:00:00+09:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
};
await store.mutate((x) => {
  for (const u of x.users) if (u.storeId === S && u.role === "store_manager") u.active = false;
  const mk = (id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
  mk("u_pp_mgr", "store_manager");
  mk("u_pp_staff", "store_staff");
  const mkCase = (k, cust = {}, ord = {}, q = {}) => {
    x.customers.push({ id: `c_pp_${k}`, code: `C-63${k}`, name: `架空 前払い ${k}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町7", storeId: S, type: "corporate", preferredChannel: "email", email: `${k}@example.test`, tags: [], assignedUserId: "u_pp_staff", createdAt: now, updatedAt: now, ...cust });
    x.quotes.push({ id: `q_pp_${k}`, number: `Q-2026-PP-${k}`, version: 1, customerId: `c_pp_${k}`, storeId: S, title: `表替え ${k}`, category: "tatami", items: [{ id: "qi_a", name: "畳表替え", spec: "", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 }], subtotal: 60000, discount: 0, tax: 6000, total: 66000, status: "accepted", createdBy: "u_pp_staff", createdAt: now, updatedAt: now, orderId: `o_pp_${k}`, ...q });
    x.orders.push({ id: `o_pp_${k}`, number: `O-2026-PP-${k}`, quoteId: `q_pp_${k}`, customerId: `c_pp_${k}`, storeId: S, title: `表替え ${k}`, category: "tatami", contractDate: today, total: 66000, status: "scheduled", workerIds: ["u_pp_staff"], progressNotes: [], scheduledStart: day(10), createdBy: "u_pp_staff", createdAt: now, updatedAt: now, ...ord });
  };
  mkCase("a", { billingTerms: { batch: false, closingDay: 31, payMonthOffset: 1, payDay: 31, prepay: true } });
  mkCase("b", {}, {}, { siteInfo: { paymentMethods: ["振込"] } });
  mkCase("c", {}, { siteInfo: { paymentMethods: ["前払い", "振込"] }, scheduledStart: undefined });
  mkCase("d");
  mkCase("e", { billingTerms: { batch: true, closingDay: 20, payMonthOffset: 1, payDay: 10, prepay: true } });
});
const PA = await imp("lib/actions/prepay.ts");
const P = await imp("lib/prepay.ts");
const PAY = await imp("lib/payments.ts");
const SA = await imp("lib/actions/sales.ts");
const OA = await imp("lib/actions/orders.ts");
const BT = await imp("lib/billing-today.ts");
const CA = await imp("lib/case-access.ts");
const CF = await imp("lib/case-flow.ts");
const DS = await imp("lib/doc-send.ts");
const IS = await imp("lib/invoice-send.ts");
const AC = await imp("lib/accounting.ts");
const BA = await imp("lib/actions/billing.ts");
const BL = await imp("lib/billing.ts");
const u = (id) => db().users.find((x) => x.id === id);
const ord = (id) => db().orders.find((x) => x.id === id);
const invOf = (id) => db().invoices.find((i) => i.id === ord(id).invoiceId && i.status !== "void");
const rowOf = (id) => BT.todayBilling(db(), today, () => true).prepay.find((r) => r.order.id === id);
const staffFields = { workStaffSent: "1", "workStaff.survey": "u_pp_staff", "workStaff.pickup": "u_pp_staff", "workStaff.delivery": "u_pp_staff", "workStaff.install.none": "1" };

section("1. 前払いの案件の見分けと支払期限の初期値");
{
  eq(["a", "b", "c", "d"].map((k) => P.isPrepayOrder(db(), ord(`o_pp_${k}`))), [true, false, true, false], "お客様の請求の条件・案件の支払い方法のどちらでも前払い");
  eq([P.prepayDueDate({ scheduledStart: day(10) }, today), P.prepayDueDate({}, today), P.prepayDueDate({ scheduledStart: today }, today)], [day(9), day(7), day(7)], "支払期限 = 納品・施工の前の日 (日程がなければ 7 日後)");
  eq(P.withPrepayMethod(["現金", "カード", "振込"]), ["前払い", "現金", "カード"], "支払い方法は 3 つまで");
  eq([rowOf("o_pp_a")?.state, rowOf("o_pp_b")], ["issue", undefined], "「今日の請求・送付」に発行待ちとして出る (前払いでない案件は出ない)");
  eq(CF.caseFlow(db(), { orderId: "o_pp_a" }, new Date()).next?.button, "請求書を発行", "案件の「次にやること」= 請求書を発行");
}

section("2. 発行: 作業の担当・ポスティングを聞かない。受注の状態は変わらず、送る画面へ進む");
{
  let r = await act(u("u_pp_staff"), () => PA.issuePrepayInvoice("o_pp_a", form({ issueDate: today, dueDate: day(-1), then: "send" })));
  ok(/お支払期限/.test(r.err ?? "") && !invOf("o_pp_a"), `発行日より前の期限は断る (${r.err})`);
  r = await act(u("u_pp_staff"), () => PA.issuePrepayInvoice("o_pp_a", form({ issueDate: today, dueDate: day(9), notes: P.PREPAY_NOTE, then: "send", returnTo: "/orders/o_pp_a" })));
  const inv = invOf("o_pp_a");
  eq([r.err, inv?.total, inv?.dueDate, inv?.issueDate, inv?.notes, inv?.sentAt], [null, 66000, day(9), today, P.PREPAY_NOTE, undefined], "請求書 (見積の明細・支払期限・備考)");
  eq([r.path, r.sp?.get("doc"), r.sp?.get("back")], ["/docs/send", `i:${inv.id}`, "/orders/o_pp_a#prepay"], "そのまま帳票を送る画面へ");
  eq([ord("o_pp_a").status, ord("o_pp_a").salesDate], ["scheduled", undefined], "売上にはまだならない");
  r = await act(u("u_pp_staff"), () => PA.issuePrepayInvoice("o_pp_a", form({ issueDate: today, dueDate: day(9) })));
  ok(/すでに/.test(r.err ?? ""), "二重には発行しない");
  eq(rowOf("o_pp_a").state, "send", "次は送付待ち");
  const info = DS.sendDocInfo(db(), u("u_pp_staff"), { kind: "invoice", id: inv.id });
  ok(/前払いにてお願い/.test(info.texts.mailBody) && /ご入金を確認いたしましたら/.test(info.texts.mailBody) && !/誠にありがとうございました/.test(info.texts.mailBody), "送る文面は前払いの文");
  ok(/前払い/.test(info.texts.coverBody) && /前払い/.test(info.texts.lineBody), "FAX 送付状・LINE も前払いの文");
  const acc = AC.buildJournal(db(), { from: today, to: day(30), kinds: ["sales"] }).filter((x) => x.ref === ord("o_pp_a").number || x.ref === inv.number);
  eq(acc.length, 0, "売上の仕訳はまだない");
}

section("3. 送付 → 入金 (前受金)。全額の入金のあとも進行中のまま、売上確定ができる");
{
  await store.mutate((x) => IS.markSent(x.invoices.find((i) => i.id === ord("o_pp_a").invoiceId), "email", "u_pp_staff", now));
  eq([rowOf("o_pp_a").state, rowOf("o_pp_a").overdue], ["pay", false], "送ったら入金待ち");
  await store.mutate((x) => {
    const err = PAY.applyPayment(x, "u_pp_mgr", x.invoices.find((i) => i.id === ord("o_pp_a").invoiceId), { date: today, amount: 66000, method: "transfer" });
    if (err) throw new Error(err);
  });
  eq([ord("o_pp_a").status, invOf("o_pp_a").status, rowOf("o_pp_a").state], ["scheduled", "paid", "work"], "請求書は入金済み・受注は施工予定のまま (入金済にしない)");
  eq([CA.completedCaseReason(db(), ord("o_pp_a")), CA.completedCaseLock(db(), u("u_pp_staff"), ord("o_pp_a")).locked], ["", false], "納品・施工の前は一般社員も変更できる");
  const j = AC.buildJournal(db(), { from: today, to: today, kinds: ["receipt"] }).find((x) => x.ref === invOf("o_pp_a").number);
  eq(j?.credit.account, AC.accountingSettings(db()).advance, "入金の仕訳は前受金");
  let r = await act(u("u_pp_mgr"), () => OA.cancelOrder("o_pp_a", form({ reason: "中止" })));
  ok(/入金の記録/.test(r.err ?? "") && ord("o_pp_a").status === "scheduled", `入金のある案件はそのままキャンセルできない (${r.err})`);
  r = await act(u("u_pp_staff"), () => SA.saveSales("o_pp_a", form({ intent: "confirm", salesDate: day(10), ...staffFields })));
  eq([r.err, ord("o_pp_a").status, ord("o_pp_a").salesDate, db().invoices.filter((i) => i.orderId === "o_pp_a").length], [null, "paid", day(10), 1], `売上確定で「入金済」・請求書は増えない (${r.msg})`);
  ok(/ご入金済み/.test(r.msg ?? ""), "知らせに ご入金済み");
  eq(rowOf("o_pp_a"), undefined, "一覧から外れる");
}

section("4. 前払いでない案件からの発行・途中の入金・キャンセル");
{
  let r = await act(u("u_pp_staff"), () => PA.issuePrepayInvoice("o_pp_b", form({ issueDate: today, dueDate: day(5), then: "stay", returnTo: "/cases/q_pp_b" })));
  eq([r.err, r.path, ord("o_pp_b").siteInfo?.paymentMethods, P.isPrepayOrder(db(), ord("o_pp_b"))], [null, "/cases/q_pp_b", ["前払い", "振込"], true], "発行すると案件の支払い方法に「前払い」(見積の支払い方法は残る)");
  await store.mutate((x) => void PAY.applyPayment(x, "u_pp_mgr", x.invoices.find((i) => i.id === ord("o_pp_b").invoiceId), { date: today, amount: 30000, method: "transfer" }));
  eq([rowOf("o_pp_b").state, rowOf("o_pp_b").remaining], ["pay", 36000], "一部の入金は残りの入金待ち");
  await act(u("u_pp_mgr"), () => PA.issuePrepayInvoice("o_pp_c", form({ issueDate: today, dueDate: day(5), then: "stay" })));
  const no = invOf("o_pp_c").id;
  r = await act(u("u_pp_mgr"), () => OA.cancelOrder("o_pp_c", form({ reason: "ご都合" })));
  eq([r.err, ord("o_pp_c").status, db().invoices.find((i) => i.id === no).status], [null, "cancelled", "void"], "入金前のキャンセルは請求書も無効になる");
  r = await act(u("u_pp_staff"), () => SA.saveSales("o_pp_d", form({ intent: "confirm" })));
  ok(Boolean(r.err) && ord("o_pp_d").status === "scheduled", "売上確定は今までどおり作業の担当が必要");
  eq(db().invoices.some((i) => i.orderId === "o_pp_d"), false, "ほかの案件には影響しない");
}

section("5. まとめ請求のお客様の前払いの案件");
{
  await act(u("u_pp_mgr"), () => PA.issuePrepayInvoice("o_pp_e", form({ issueDate: today, dueDate: day(5), then: "stay" })));
  const r = await act(u("u_pp_staff"), () => SA.saveSales("o_pp_e", form({ intent: "confirm", salesDate: today, ...staffFields })));
  ok(!r.err && /発行済み/.test(r.msg ?? "") && !/締め日/.test(r.msg ?? ""), `発行済みと知らせる (${r.msg})`);
  const t = BT.todayBilling(db(), day(60), () => true);
  ok(!t.closings.some((g) => g.orders.some((x) => x.order.id === "o_pp_e")), "締め日のまとめ請求には入らない");
}

section("6. お客様の「前払いのお取引先」の設定");
{
  const r = await act(u("u_pp_mgr"), () => BA.updateBillingTerms("c_pp_d", form({ prepay: "on", closingDay: "31", payMonthOffset: "1", payDay: "31" })));
  eq([r.err, db().customers.find((c) => c.id === "c_pp_d").billingTerms?.prepay, P.isPrepayOrder(db(), ord("o_pp_d"))], [null, true, true], "設定すると受注が前払いの案件になる");
  eq(BL.normalizeTerms({ prepay: false }).prepay, undefined, "オフは残さない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log(" ✗", f);
  process.exit(1);
}
process.exit(0);
