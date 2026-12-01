/**
 * 2026-12-02 の点検で直した入金・現金出納帳・売上確定の不具合のテスト
 *   node scripts/tests/finance/review-1202.test.mjs   (npm run test:finance)
 * 1. 繰越 (帳簿の起点) より前に記帳した現金の入金を取り消しても、残高が減らない (打ち消しの行も帳簿の外)
 * 2. 決済会社からの入金・商品券の換金の確認 (1 件ずつ) は店長・本部・管理者 (まとめての消込と同じ)
 * 3. 繰越は 0 円でも登録できる / 4. 退職した社員のポスティング・作業の担当の記録のまま保存できる
 * データはこのファイルの中の架空の記録だけ (2031 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-review1202-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "review-1202-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-review1202",
  CRON_SECRET: "test-cron-review1202",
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

const P = await imp("lib/payments.ts");
const CB = await imp("lib/cashbook.ts");
const S = await imp("lib/payment-status.ts");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const CA = await imp("lib/actions/cases.ts");
const CBA = await imp("lib/actions/cashbook.ts");
const OA = await imp("lib/actions/orders.ts");
const now = new Date().toISOString();
const SID = "rtest";
await store.mutate((x) => {
  for (const id of ["rtest", "rtest2"]) x.stores.push({ id, code: id.toUpperCase(), name: `試験 ${id}`, shortName: id, kind: "store", color: "#888888", address: "", phone: "" });
  const u = (id, role, storeId, active = true) => ({ id, name: id, kana: id, email: `${id}@example.test`, role, storeId, active, createdAt: now, updatedAt: now });
  x.users.push(u("u_r_admin", "admin", "hq"), u("u_r_mgr", "store_manager", SID), u("u_r_staff", "store_staff", SID), u("u_r_left", "store_staff", SID, false));
  x.customers.push({ id: "c_r", code: "C-9902", name: "架空 太郎", kana: "", phone: "", address: "", storeId: SID, type: "individual", preferredChannel: "phone", tags: [], createdAt: now, updatedAt: now });
});
const db = () => store.getDb();
const user = (id) => db().users.find((u) => u.id === id);

/* ================================================================== */
section("1. 繰越より前の現金の入金の取消し");
{
  await store.mutate((x) => {
    x.invoices.push({ id: "i_r1", number: "I-R-1", customerId: "c_r", storeId: SID, total: 300000, tax: 27272, paidAmount: 0, status: "issued", issueDate: "2031-11-28", dueDate: "2031-12-31", items: [], createdBy: "u_r_admin", createdAt: now, updatedAt: now });
    // 11/28 に店舗で受け取った現金 (すぐに記帳) → 12/01 の朝に数えた手元の現金を繰越として登録 (11/28 の現金を含む)
    P.applyPayment(x, "u_r_admin", x.invoices.find((i) => i.id === "i_r1"), { date: "2031-11-28", amount: 300000, method: "cash" });
    x.cashEntries.push({ id: "cash_r_open", number: "CASH-R-1", storeId: SID, date: "2031-12-01", direction: "in", amount: 500000, account: "前期繰越", description: "帳簿の開始時の手元現金", source: "opening", recordedBy: "u_r_admin", createdAt: now, updatedAt: now });
  });
  const bal = () => CB.cashBalance(db().cashEntries, SID, "2031-12-31");
  eq(bal(), 500000, "繰越より前の記帳は残高に数えない (残高 = 繰越)");
  const pay = db().payments.find((p) => p.invoiceId === "i_r1");
  let r;
  await store.mutate((x) => {
    r = P.voidPayment(x, "u_r_mgr", pay.id, "支払方法の誤り (実際はカード)", "2031-12-02");
  });
  ok(!r.error, `取り消す (${r.error ?? "ok"})`);
  const rev = db().cashEntries.find((c) => c.source === "payment_void" && c.sourceId === pay.id);
  eq(rev?.date, "2031-11-28", "打ち消しの行は元の記帳の日 (繰越より前 = 帳簿の外)");
  eq(bal(), 500000, "取り消しても残高は繰越のまま (以前は 30 万円足りなくなっていた)");
  // 帳簿の中の現金の取消しは、これまでどおり取り消した日に打ち消す
  await store.mutate((x) => {
    x.invoices.push({ id: "i_r2", number: "I-R-2", customerId: "c_r", storeId: SID, total: 10000, tax: 909, paidAmount: 0, status: "issued", issueDate: "2031-12-03", dueDate: "2031-12-31", items: [], createdBy: "u_r_admin", createdAt: now, updatedAt: now });
    P.applyPayment(x, "u_r_admin", x.invoices.find((i) => i.id === "i_r2"), { date: "2031-12-03", amount: 10000, method: "cash" });
  });
  eq(bal(), 510000, "繰越のあとの現金は残高に入る");
  const pay2 = db().payments.find((p) => p.invoiceId === "i_r2");
  await store.mutate((x) => {
    P.voidPayment(x, "u_r_mgr", pay2.id, "二重の登録", "2031-12-05");
  });
  eq([db().cashEntries.find((c) => c.source === "payment_void" && c.sourceId === pay2.id)?.date, bal()], ["2031-12-05", 500000], "繰越のあとの現金の取消しは取り消した日に打ち消す");
}

/* ================================================================== */
section("2. 決済会社からの入金の確認 (1 件ずつ) は店長・本部・管理者");
{
  await store.mutate((x) => {
    x.invoices.push({ id: "i_r3", number: "I-R-3", customerId: "c_r", storeId: SID, total: 20000, tax: 1818, paidAmount: 0, status: "issued", issueDate: "2031-12-03", dueDate: "2031-12-31", items: [], createdBy: "u_r_admin", createdAt: now, updatedAt: now });
    P.applyPayment(x, "u_r_admin", x.invoices.find((i) => i.id === "i_r3"), { date: "2031-12-03", amount: 20000, method: "card" });
  });
  const pay = () => db().payments.find((p) => p.invoiceId === "i_r3");
  const r1 = await act(user("u_r_staff"), () => CA.settlePayment(pay().id, form({ returnTo: "/invoices/i_r3", settledOn: "2031-12-10" })));
  ok(r1.err && !pay().settledOn, `店舗スタッフは確認できない (${r1.err ?? r1.msg})`);
  const r2 = await act(user("u_r_mgr"), () => CA.settlePayment(pay().id, form({ returnTo: "/invoices/i_r3", settledOn: "12/10" })));
  ok(r2.err && !pay().settledOn, `日付の形が違うと断る (${r2.err ?? r2.msg})`);
  const r3 = await act(user("u_r_mgr"), () => CA.settlePayment(pay().id, form({ returnTo: "/invoices/i_r3", settledOn: "2031-12-10" })));
  ok(r3.msg && pay().settledOn === "2031-12-10", `店長は確認できる (${r3.msg ?? r3.err})`);
  await store.mutate((x) => {
    x.invoices.push({ id: "i_r5", number: "I-R-5", customerId: "c_r", storeId: SID, total: 5000, tax: 454, paidAmount: 0, status: "issued", issueDate: "2031-12-03", dueDate: "2031-12-31", items: [], createdBy: "u_r_admin", createdAt: now, updatedAt: now });
    P.applyPayment(x, "u_r_admin", x.invoices.find((i) => i.id === "i_r5"), { date: "2031-12-03", amount: 5000, method: "transfer" });
  });
  const bank = db().payments.find((p) => p.invoiceId === "i_r5");
  const r4 = await act(user("u_r_mgr"), () => CA.settlePayment(bank.id, form({ returnTo: "/invoices/i_r5", settledOn: "2031-12-10" })));
  ok(r4.err && !db().payments.find((p) => p.id === bank.id)?.settledOn, `決済会社の入金を待たない入金 (振込) は確認しない (${r4.err ?? r4.msg})`);
}

/* ================================================================== */
section("3. 繰越は 0 円でも登録できる");
{
  const sid = "rtest2";
  const r = await act(user("u_r_admin"), () => CBA.createCashEntry(form({ storeId: sid, kind: "opening", date: "2031-12-01", amount: "0", returnTo: `/cashbook?store=${sid}` })));
  ok(r.msg && db().cashEntries.some((c) => c.storeId === sid && c.source === "opening" && c.amount === 0), `0 円の繰越 (${r.msg ?? r.err})`);
  const r2 = await act(user("u_r_admin"), () => CBA.createCashEntry(form({ storeId: sid, direction: "in", accountIn: "雑収入", date: "2031-12-02", amount: "0", returnTo: `/cashbook?store=${sid}` })));
  ok(r2.err, `ふつうの記帳は 0 円を断る (${r2.err ?? r2.msg})`);
}

/* ================================================================== */
section("4. 退職した社員の記録のまま、作業の担当・ポスティングを保存できる");
{
  await store.mutate((x) => {
    x.orders.push({ id: "o_r4", number: "O-R-4", customerId: "c_r", storeId: SID, title: "表替え", status: "scheduled", total: 33000, workerIds: [], progressNotes: [], createdBy: "u_r_admin", createdAt: now, updatedAt: now, contractDate: "2031-12-01",
      posting: { status: "done", entries: [{ userId: "u_r_left", count: 30 }], updatedAt: now, updatedBy: "u_r_staff" },
      workStaff: { survey: ["u_r_left"], pickup: [], delivery: [], install: [], none: ["pickup", "delivery", "install"], updatedAt: now, updatedBy: "u_r_staff" } });
  });
  const o = () => db().orders.find((x) => x.id === "o_r4");
  const r = await act(user("u_r_mgr"), () =>
    OA.saveWorkStaff("o_r4", form({ returnTo: "/orders/o_r4#work-staff", workStaffSent: "1", "workStaff.survey": ["u_r_left"], "workStaff.pickup.none": "1", "workStaff.delivery.none": "1", "workStaff.install": ["u_r_mgr"], postingSent: "1", "posting.status": "done", "posting.user": ["u_r_left", "u_r_staff"], "posting.count": ["30", "20"] })),
  );
  ok(r.msg && !r.err, `保存できる (${r.msg ?? r.err})`);
  eq(o().workStaff?.survey, ["u_r_left"], "見積の担当 (退職した社員) は記録のまま");
  eq(o().posting?.entries, [{ userId: "u_r_left", count: 30 }, { userId: "u_r_staff", count: 20 }], "ポスティングの退職した社員の枚数も記録のまま");
  const r2 = await act(user("u_r_mgr"), () => OA.saveWorkStaff("o_r4", form({ returnTo: "/orders/o_r4", workStaffSent: "1", "workStaff.survey": ["u_nobody"], "workStaff.pickup.none": "1", "workStaff.delivery.none": "1", "workStaff.install.none": "1" })));
  ok(!o().workStaff?.survey?.includes("u_nobody"), `記録にない・いない社員は選べない (${r2.err ?? r2.msg})`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
