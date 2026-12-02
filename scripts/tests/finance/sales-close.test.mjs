/**
 * お客様のご要望 2026-11-27「■1 売上確定・請求書発行の動線」のテスト
 *   node scripts/tests/finance/sales-close.test.mjs   (npm run test:finance)
 * 帳票の「売上確定・請求書発行」の画面 (src/lib/actions/sales.ts): 施工内容・明細と金額・担当者・ポスティング → 売上確定 + 請求書の発行。
 * 確定のあとの修正: 施工内容・担当者・ポスティングはそのまま、明細・金額は一般社員 = 店長の承認・店長以上 = 承認なしで、受注・請求書 (入金前・案件ごと) に反映。
 * データは一時フォルダーの JSON (サンプルデータ)。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-sales-close-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
// PDF のフォントは作業フォルダーの src/assets/fonts から読む
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "sales-close-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-sales-close",
  CRON_SECRET: "test-cron-sales-close",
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
const items = (price = 10000) => [{ id: "qi_a", name: "畳表替え", spec: "さくら", qty: 6, unit: "畳", unitPrice: price, amount: 6 * price }];
await store.mutate((x) => {
  // 同じ店舗のほかの店長がいると承認者がその人になるので、テスト用の店長だけにする
  for (const u of x.users) if (u.storeId === S && u.role === "store_manager") u.active = false;
  const mk = (id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
  mk("u_sc_mgr", "store_manager");
  mk("u_sc_staff", "store_staff");
  const cust = (id, extra = {}) => x.customers.push({ id, code: `C-6${id.slice(-4)}`, name: `架空 ${id}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町3", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now, ...extra });
  const quote = (id, cid, price = 10000) => x.quotes.push({ id, number: `Q-2026-${id.slice(-4)}`, version: 1, customerId: cid, storeId: S, title: `表替え ${id}`, category: "tatami", items: items(price), subtotal: 6 * price, discount: 0, tax: Math.floor((6 * price * 10) / 110), total: 6 * price, taxIncluded: true, status: "accepted", createdBy: "u_sc_staff", createdAt: now, updatedAt: now, orderId: `o${id.slice(1)}` });
  const order = (id, qid, cid, price = 10000) => x.orders.push({ id, number: `O-2026-${id.slice(-4)}`, quoteId: qid, customerId: cid, storeId: S, title: `表替え ${qid}`, category: "tatami", contractDate: today, total: 6 * price, status: "scheduled", workerIds: ["u_sc_staff"], siteAddress: "熊本県テスト市テスト町3", progressNotes: [], createdBy: "u_sc_staff", createdAt: now, updatedAt: now });
  cust("c_sc_a"); quote("q_sc_a", "c_sc_a"); order("o_sc_a", "q_sc_a", "c_sc_a");
  cust("c_sc_b", { billingTerms: { batch: true, closingDay: 20, payMonthOffset: 1, payDay: 10 } }); quote("q_sc_b", "c_sc_b"); order("o_sc_b", "q_sc_b", "c_sc_b");
  cust("c_sc_c"); quote("q_sc_c", "c_sc_c"); order("o_sc_c", "q_sc_c", "c_sc_c");
});
const u = (id) => db().users.find((x) => x.id === id);
const SA = await imp("lib/actions/sales.ts");
const AA = await imp("lib/actions/approvals.ts");
const ord = (id) => db().orders.find((x) => x.id === id);
const invOf = (o) => db().invoices.find((i) => i.id === o.invoiceId && i.status !== "void");
const staffFields = { workStaffSent: "1", "workStaff.survey": "u_sc_staff", "workStaff.pickup": "u_sc_staff", "workStaff.delivery": "u_sc_staff", "workStaff.install.none": "1" };
const posting = { postingSent: "1", "posting.status": "done", "posting.user": ["u_sc_staff"], "posting.count": ["50"], "posting.date": today };
const lines = (price) => JSON.stringify([{ id: "qi_a", name: "畳表替え", spec: "さくら", qty: 6, unit: "畳", unitPrice: price }]);

section("1. 売上確定・請求書発行 (一般社員も。施工内容・担当者・ポスティング・明細そのまま)");
{
  let r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_a", form({ intent: "confirm", workDetails: "和室6畳 表替え", linesSent: "1", items: lines(10000), discount: "0", ...staffFields })));
  ok(/ポスティング/.test(r.err ?? ""), `ポスティングが未入力なら確定しない (${r.err})`);
  eq(ord("o_sc_a").status, "scheduled", "確定していない (入力はまとめて取り消し)");
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_a", form({ intent: "confirm", workDetails: "和室6畳 表替え", linesSent: "1", items: lines(10000), discount: "0", ...staffFields, ...posting, returnTo: "/schedule?qe=ev_x" })));
  const o = ord("o_sc_a");
  const inv = invOf(o);
  eq([o.status, o.salesDate, o.completedAt, o.workDetails, inv?.total, o.posting?.entries], ["invoiced", today, today, "和室6畳 表替え", 60000, [{ userId: "u_sc_staff", count: 50 }]], `売上確定 + 請求書の発行 ${r.err ?? ""}`);
  ok(Boolean(o.workStaff?.confirmedAt) && o.workStaff.none?.includes("install"), "作業の担当を確定 (施工は「なし」)");
  eq(r.path, "/schedule", "予定表の小さな画面から開いたら確定のあとそこに戻る (ボタンが「請求書」になる)");
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_a", form({ intent: "confirm", ...staffFields, ...posting })));
  ok(/すでに売上確定済み/.test(r.err ?? ""), "二度は確定しない");
}

section("2. まとめ請求のお客様は確定だけ (請求書は締め日)");
{
  const r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_b", form({ intent: "confirm", ...staffFields, ...posting })));
  const o = ord("o_sc_b");
  eq([o.status, Boolean(o.invoiceId)], ["completed", false], `売上確定・請求書は発行しない ${r.err ?? ""}`);
  ok(/まとめ請求/.test(r.msg ?? ""), "まとめ請求のため締め日に発行と知らせる");
}

section("3. 確定のあとの修正 (一般社員): 担当者・施工内容はそのまま、金額は店長の承認");
{
  let r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_a", form({ intent: "save", workDetails: "和室6畳 表替え (縁 マス菊)", linesSent: "1", items: lines(11000), discount: "0", reason: "単価の入力の誤り", ...staffFields, "workStaff.install": "u_sc_mgr", "workStaff.install.none": "", ...posting })));
  const o = ord("o_sc_a");
  const ap = db().approvals.find((a) => a.type === "quote_amend" && a.targetId === "q_sc_a" && a.status === "pending");
  eq([o.workDetails, o.workStaff?.install, o.total, invOf(o)?.total], ["和室6畳 表替え (縁 マス菊)", ["u_sc_mgr"], 60000, 60000], `施工内容・担当者はすぐ反映、金額はまだ ${r.err ?? ""}`);
  eq([ap?.requiredRole, ap?.storeId], ["store_manager", S], "金額の修正は店長の承認 (差額にかかわらず。金額の基準で管理者に回さない)");
  ok(/店長へ申請/.test(r.msg ?? ""), "店長へ申請したと知らせる");
  r = await act(u("u_sc_mgr"), () => AA.decideApproval(ap.id, "approved", form({ returnTo: "/approvals" })));
  const o2 = ord("o_sc_a");
  const q = db().quotes.find((x) => x.id === "q_sc_a");
  eq([q.version, q.total, o2.total, invOf(o2)?.total, invOf(o2)?.items?.[0]?.unitPrice, invOf(o2)?.number === invOf(o)?.number], [2, 66000, 66000, 66000, 11000, true], `店長の承認で 見積の版・受注・請求書 (同じ番号) に反映 ${r.err ?? ""}`);
  ok(db().auditLogs.some((l) => l.entity === "invoice" && l.entityId === o2.invoiceId && /売上の修正/.test(l.summary)), "請求書の変更履歴");
}

section("4. 店長以上は自分の権限で金額を直す");
{
  await act(u("u_sc_mgr"), () => SA.saveSales("o_sc_c", form({ intent: "confirm", ...staffFields, ...posting })));
  const r = await act(u("u_sc_mgr"), () => SA.saveSales("o_sc_c", form({ intent: "save", linesSent: "1", items: lines(9000), discount: "0", ...staffFields, ...posting })));
  const o = ord("o_sc_c");
  eq([o.total, invOf(o)?.total, db().approvals.filter((a) => a.type === "quote_amend" && a.targetId === "q_sc_c" && a.status === "pending").length], [54000, 54000, 0], `承認なしで受注・請求書に反映 ${r.err ?? ""}`);
}

section("5. 入金の記録がある請求書は金額を直さない");
{
  await store.mutate((x) => {
    const o = x.orders.find((y) => y.id === "o_sc_c");
    const inv = x.invoices.find((i) => i.id === o.invoiceId);
    inv.paidAmount = 1000;
    inv.status = "partial";
  });
  const r = await act(u("u_sc_mgr"), () => SA.saveSales("o_sc_c", form({ intent: "save", linesSent: "1", items: lines(8000), discount: "0", ...staffFields, ...posting })));
  ok(/入金の記録/.test(r.err ?? "") && ord("o_sc_c").total === 54000, `断る (${r.err})`);
  const r2 = await act(u("u_sc_mgr"), () => SA.saveSales("o_sc_c", form({ intent: "save", linesSent: "1", items: lines(9000), discount: "0", ...staffFields, "workStaff.install": "u_sc_staff", "workStaff.install.none": "", ...posting })));
  ok(!r2.err && ord("o_sc_c").workStaff?.install?.includes("u_sc_staff"), "金額を変えない修正 (担当者) はできる");
}

section("6. 承認待ちの金額の変更があるときの売上確定");
{
  await store.mutate((x) => {
    x.customers.push({ id: "c_sc_d", code: "C-60099", name: "架空 d", kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町4", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
    x.quotes.push({ id: "q_sc_d", number: "Q-2026-SC-D", version: 1, customerId: "c_sc_d", storeId: S, title: "表替え d", category: "tatami", items: items(10000), subtotal: 60000, discount: 0, tax: 5454, total: 60000, taxIncluded: true, status: "accepted", createdBy: "u_sc_staff", createdAt: now, updatedAt: now, orderId: "o_sc_d" });
    x.orders.push({ id: "o_sc_d", number: "O-2026-SC-D", quoteId: "q_sc_d", customerId: "c_sc_d", storeId: S, title: "表替え d", category: "tatami", contractDate: today, total: 60000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: "u_sc_staff", createdAt: now, updatedAt: now });
  });
  const r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_d", form({ intent: "confirm", linesSent: "1", items: lines(20000), discount: "0", ...staffFields, ...posting })));
  const o = ord("o_sc_d");
  eq([o.status, Boolean(o.invoiceId), Boolean(o.posting)], ["scheduled", false, true], `差額の大きい変更は承認待ちのため確定しない (担当者・ポスティングは保存) ${r.err ?? ""}`);
  ok(/承認されたら、もう一度/.test(r.msg ?? ""), "承認のあとに確定するよう知らせる");
}

section("8. ポスティングは個人のお客様だけ (お客様のご連絡 2026-11-27「ポスティングは個人のみです」)");
{
  await store.mutate((x) => {
    x.customers.push({ id: "c_sc_e", code: "C-60100", name: "架空 工務店", kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町5", storeId: S, type: "corporate", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
    x.quotes.push({ id: "q_sc_e", number: "Q-2026-SC-E", version: 1, customerId: "c_sc_e", storeId: S, title: "表替え e", category: "tatami", items: items(10000), subtotal: 60000, discount: 0, tax: 5454, total: 60000, taxIncluded: true, status: "accepted", createdBy: "u_sc_staff", createdAt: now, updatedAt: now, orderId: "o_sc_e" });
    x.orders.push({ id: "o_sc_e", number: "O-2026-SC-E", quoteId: "q_sc_e", customerId: "c_sc_e", storeId: S, title: "表替え e", category: "tatami", contractDate: today, total: 60000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: "u_sc_staff", createdAt: now, updatedAt: now });
  });
  const r = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_e", form({ intent: "confirm", workDetails: "事務所 表替え", ...staffFields, ...posting })));
  const o = ord("o_sc_e");
  eq([o.status, Boolean(invOf(o)), o.posting], ["invoiced", true, undefined], `法人の案件はポスティングなしで売上確定・請求書の発行 (送られたポスティングは保存しない) ${r.err ?? ""}`);
  ok(!/ポスティング/.test(r.msg ?? ""), `法人の案件の知らせにポスティングを書かない (${r.msg})`);
  const r2 = await act(u("u_sc_staff"), () => SA.saveSales("o_sc_e", form({ intent: "save", workDetails: "事務所 表替え 6畳", ...staffFields })));
  ok(!r2.err && /作業の担当を保存/.test(r2.msg ?? ""), `確定のあとの修正もポスティングなしで保存できる (${r2.err ?? r2.msg})`);
}

// ---- 売上日と請求書の発行日 (お客様のご要望 2026-12-02) ----
// 「売上日は任意の日付」「請求書の作成日と売上日を別々に」「売上確定のあとも売上日を修正」「修正した売上日は売上集計・月次集計に連動」
const day = (offset) => {
  const d = new Date(`${today}T12:00:00+09:00`);
  d.setDate(d.getDate() + offset);
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
};
const mkCase = (x, k, extra = {}) => {
  x.customers.push({ id: `c_sd_${k}`, code: `C-61${k.charCodeAt(0)}`, name: `架空 売上日 ${k}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町7", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  x.quotes.push({ id: `q_sd_${k}`, number: `Q-2026-SD-${k}`, version: 1, customerId: `c_sd_${k}`, storeId: S, title: `表替え sd ${k}`, category: "tatami", items: items(10000), subtotal: 60000, discount: 0, tax: 5454, total: 60000, taxIncluded: true, status: "accepted", createdBy: "u_sc_staff", createdAt: now, updatedAt: now, orderId: `o_sd_${k}` });
  x.orders.push({ id: `o_sd_${k}`, number: `O-2026-SD-${k}`, quoteId: `q_sd_${k}`, customerId: `c_sd_${k}`, storeId: S, title: `表替え sd ${k}`, category: "tatami", contractDate: today, total: 60000, status: "scheduled", workerIds: [], siteAddress: "", progressNotes: [], createdBy: "u_sc_staff", createdAt: now, updatedAt: now, ...extra });
};
const AR = await imp("lib/ar-ap.ts");
const AC = await imp("lib/accounting.ts");
const MG = await imp("lib/management.ts");
const PD = await imp("lib/pdf/data.ts");
const admin = db().users.find((x) => x.role === "admin" && x.active);
const arLine = (orderId, asOf) => AR.receivablesAsOf(db(), asOf).customers.flatMap((c) => c.lines).find((l) => l.kind === "order" && l.id === orderId);
const salesRow = (o, from, to) => AC.buildJournal(db(), { from, to, kinds: ["sales"] }).find((r) => r.ref === o.number);

section("9. 売上日と請求書の発行日を別々に決める (前日に翌日の納品分の請求書を準備)");
{
  await store.mutate((x) => ["f", "g", "h", "i", "j"].forEach((k) => mkCase(x, k)));
  // 翌日の納品分: 売上日 = 明日・請求書の発行日 = 今日
  let r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_f", form({ intent: "confirm", salesDate: day(1), issueDate: today, ...staffFields, ...posting })));
  let o = ord("o_sd_f");
  let inv = invOf(o);
  eq([o.status, o.salesDate, o.completedAt, inv?.issueDate, inv?.dueDate], ["invoiced", day(1), day(1), today, day(14)], `売上日 = 明日・請求書の発行日 = 今日 ${r.err ?? ""}`);
  ok(/売上日/.test(r.msg ?? "") && /発行日/.test(r.msg ?? ""), `知らせに売上日と請求書の発行日 (${r.msg})`);
  eq([Boolean(arLine("o_sd_f", today)), arLine("o_sd_f", day(1))?.balance], [false, 60000], "売掛: 今日の時点では計上せず、売上日から計上");
  eq([salesRow(o, today, today)?.date, salesRow(o, day(1), day(1))?.date], [undefined, day(1)], "会計データの売上の仕訳は売上日の日付");
  const pdf = PD.invoicePdfData(db(), inv);
  eq([pdf.issuedOn, pdf.transactionDate], [today, day(1)], "請求書: 発行日 = 今日・取引年月日 = 売上日");

  // 前の日付の売上日・先の日付の発行日も選べる (互いに関係なく)
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_g", form({ intent: "confirm", salesDate: day(-3), issueDate: day(2), dueDays: "10", ...staffFields, ...posting })));
  o = ord("o_sd_g");
  inv = invOf(o);
  eq([o.status, o.salesDate, inv?.issueDate, inv?.dueDate], ["invoiced", day(-3), day(2), day(12)], `売上日 = 3 日前・発行日 = 2 日後 (支払期限は発行日から) ${r.err ?? ""}`);

  // 日付を入れなければ今日 (これまでどおり)。以前の項目名 (施工完了日 = 売上計上日) も受ける
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_h", form({ intent: "confirm", completedAt: day(-1), ...staffFields, ...posting })));
  eq([ord("o_sd_h").salesDate, invOf(ord("o_sd_h"))?.issueDate], [day(-1), today], `以前の項目名の日付も売上日として受ける・発行日は今日 ${r.err ?? ""}`);

  // 実在しない日付は断る
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_i", form({ intent: "confirm", salesDate: "2026-02-30", ...staffFields, ...posting })));
  ok(/売上日/.test(r.err ?? "") && ord("o_sd_i").status === "scheduled", `実在しない売上日は断る (${r.err})`);
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_i", form({ intent: "confirm", salesDate: today, issueDate: "2026-13-01", ...staffFields, ...posting })));
  ok(/発行日/.test(r.err ?? "") && ord("o_sd_i").status === "scheduled" && !ord("o_sd_i").invoiceId, `実在しない発行日は断る (${r.err})`);

  // 断られて戻ったとき (ポスティングの未入力など) も、入れていた売上日・請求書の発行日を画面に残す (今日の日付に戻さない)
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_i", form({ intent: "confirm", salesDate: day(1), issueDate: day(2), returnTo: "/schedule?qe=ev_y", ...staffFields })));
  eq([/ポスティング/.test(r.err ?? ""), r.path, r.sp?.get("salesDate"), r.sp?.get("issueDate"), r.sp?.get("returnTo"), ord("o_sd_i").status], [true, "/orders/o_sd_i/sales", day(1), day(2), "/schedule?qe=ev_y", "scheduled"], `断られても入れた日付と戻り先は残る (${r.err})`);

  // 売上確定済みで請求書のない案件の発行 (発行日を選ぶ)
  await store.mutate((x) => {
    const y = x.orders.find((z) => z.id === "o_sd_j");
    Object.assign(y, { status: "completed", completedAt: day(-2), salesDate: day(-2), workStaff: { survey: ["u_sc_staff"], pickup: ["u_sc_staff"], delivery: ["u_sc_staff"], install: [], none: ["install"], confirmedAt: now, confirmedBy: "u_sc_staff" }, posting: { status: "none", updatedBy: "u_sc_staff", updatedAt: now } });
  });
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_j", form({ intent: "invoice", salesDate: day(-2), issueDate: day(3) })));
  o = ord("o_sd_j");
  eq([o.status, o.salesDate, invOf(o)?.issueDate], ["invoiced", day(-2), day(3)], `あとから発行する請求書も発行日を選べる (売上日は変わらない) ${r.err ?? ""}`);
}

section("10. 売上確定のあとの売上日の修正 (お客様のご指示 2026-12-02 夜: 管理者・店長・一般社員とも承認なし・その場で反映・履歴に残すだけ・通知なし)");
{
  const OA = await imp("lib/actions/orders.ts");
  const counts = () => [db().approvals.length, (db().changeNotices ?? []).length, db().threads.length, db().messages.length];
  const dateLog = (id, before, after) => db().auditLogs.filter((l) => l.entity === "order" && l.entityId === id && (l.changes ?? []).some((c) => c.field === "salesDate" && c.before === before && c.after === after)).at(-1);

  // 管理者: その場で反映。施工完了日 (売上日と同じ日) も一緒に動く。請求書の発行日は変わらない。承認の記録・通知は作らない
  let n0 = counts();
  let r = await act(admin, () => SA.saveSales("o_sd_f", form({ intent: "save", salesDate: day(5), salesDateReason: "納品が延びた", ...staffFields, ...posting })));
  let o = ord("o_sd_f");
  eq([o.salesDate, o.completedAt, invOf(o)?.issueDate, o.status], [day(5), day(5), today, "invoiced"], `管理者の修正はすぐ反映 (請求書の発行日はそのまま) ${r.err ?? ""}`);
  ok(/売上日を直しました/.test(r.msg ?? ""), `直したと知らせる (${r.msg})`);
  eq(counts(), n0, "承認の申請・変更のお知らせ・メンションは作らない (履歴だけ)");
  let log = dateLog("o_sd_f", day(1), day(5));
  eq([log?.userId, Boolean(log?.at), /納品が延びた/.test(log?.summary ?? "")], [admin.id, true, true], "変更履歴に 変更前・変更後の日付・変更した人・日時 (理由も)");
  ok(o.progressNotes.some((p) => p.kind === "change" && /売上日を変更/.test(p.body)), "受注の経過メモにも残す");
  eq([Boolean(arLine("o_sd_f", day(1))), arLine("o_sd_f", day(5))?.salesDate, salesRow(o, day(1), day(4))?.date, salesRow(o, day(5), day(5))?.date, PD.invoicePdfData(db(), invOf(o)).transactionDate], [false, day(5), undefined, day(5), day(5)], "売掛・会計データ・請求書の取引年月日も新しい売上日");

  // 同じ日付のままなら何もしない
  const logs = db().auditLogs.length;
  r = await act(admin, () => SA.saveSales("o_sd_f", form({ intent: "save", salesDate: day(5), ...staffFields, ...posting })));
  ok(!/売上日/.test(r.msg ?? "") && !db().auditLogs.slice(logs).some((l) => (l.changes ?? []).some((c) => c.field === "salesDate")), "売上日を変えていなければ履歴も残さない");

  // 店長: 承認なしでその場で反映
  n0 = counts();
  r = await act(u("u_sc_mgr"), () => SA.saveSales("o_sd_g", form({ intent: "save", salesDate: day(-1), ...staffFields, ...posting })));
  eq([ord("o_sd_g").salesDate, ord("o_sd_g").completedAt, /売上日を直しました/.test(r.msg ?? ""), /申請/.test(r.msg ?? "")], [day(-1), day(-1), true, false], `店長の修正も承認なしですぐ反映 ${r.err ?? r.msg}`);
  eq([counts(), dateLog("o_sd_g", day(-3), day(-1))?.userId], [n0, "u_sc_mgr"], "店長: 申請・通知なし・変更履歴に店長の名前");

  // 一般社員: 承認なしでその場で反映
  n0 = counts();
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_h", form({ intent: "save", salesDate: day(2), salesDateReason: "日付の入力の誤り", ...staffFields, ...posting })));
  eq([ord("o_sd_h").salesDate, ord("o_sd_h").completedAt, /売上日を直しました/.test(r.msg ?? "")], [day(2), day(2), true], `一般社員の修正も承認なしですぐ反映 ${r.err ?? r.msg}`);
  eq([counts(), dateLog("o_sd_h", day(-1), day(2))?.userId], [n0, "u_sc_staff"], "一般社員: 申請・通知なし・変更履歴に本人の名前");

  // 入金済みの案件: ほかの内容は管理者だけ (今までどおり) だが、売上日は一般社員・店長もその場で直せる
  await store.mutate((x) => {
    const y = x.orders.find((z) => z.id === "o_sd_g");
    y.status = "paid";
    const inv = x.invoices.find((i) => i.id === y.invoiceId);
    if (inv) Object.assign(inv, { status: "paid", paidAmount: inv.total });
  });
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_g", form({ intent: "save", salesDate: day(-2), ...staffFields, ...posting })));
  ok(/入金/.test(r.err ?? "") && ord("o_sd_g").salesDate === day(-1), `入金済みの案件のほかの内容の修正は今までどおり管理者だけ (${r.err})`);
  n0 = counts();
  r = await act(u("u_sc_staff"), () => SA.changeOrderSalesDate("o_sd_g", form({ salesDate: day(-2), salesDateReason: "入金のあとに気づいた", returnTo: "/schedule?qe=ev_z" })));
  eq([ord("o_sd_g").salesDate, ord("o_sd_g").completedAt, ord("o_sd_g").status, /売上日を直しました/.test(r.msg ?? ""), r.path, r.sp?.get("returnTo")], [day(-2), day(-2), "paid", true, "/orders/o_sd_g/sales", "/schedule?qe=ev_z"], `入金済みの案件も一般社員が売上日を直せる ${r.err ?? r.msg}`);
  eq([counts(), dateLog("o_sd_g", day(-1), day(-2))?.userId], [n0, "u_sc_staff"], "入金済みの案件: 申請・通知なし・変更履歴に残す");
  r = await act(u("u_sc_mgr"), () => SA.changeOrderSalesDate("o_sd_g", form({ salesDate: day(-3) })));
  eq([ord("o_sd_g").salesDate, Boolean(r.err)], [day(-3), false], `入金済みの案件も店長が売上日を直せる ${r.err ?? ""}`);
  r = await act(u("u_sc_staff"), () => SA.changeOrderSalesDate("o_sd_g", form({ salesDate: day(-3) })));
  ok(!r.err && /変わっていません/.test(r.msg ?? ""), `同じ日付なら変えない (${r.msg})`);
  // 全処理完了にした案件も同じ
  await store.mutate((x) => {
    Object.assign(x.orders.find((z) => z.id === "o_sd_g"), { closedAt: now, closedBy: admin.id });
  });
  r = await act(u("u_sc_staff"), () => SA.changeOrderSalesDate("o_sd_g", form({ salesDate: day(-4) })));
  eq([ord("o_sd_g").salesDate, Boolean(r.err)], [day(-4), false], `全処理完了の案件も売上日は直せる ${r.err ?? ""}`);

  // 作業の担当が未確定の以前の受注 (「修正を保存」は担当者の入力を求めて断る) も、売上日だけは直せる
  await store.mutate((x) => {
    mkCase(x, "m");
    Object.assign(x.orders.find((z) => z.id === "o_sd_m"), { status: "completed", completedAt: day(-6), salesDate: day(-6), workStaff: undefined, posting: undefined });
  });
  r = await act(admin, () => SA.saveSales("o_sd_m", form({ intent: "save", salesDate: day(-7) })));
  ok(Boolean(r.err) && ord("o_sd_m").salesDate === day(-6), `担当が未確定の受注の「修正を保存」は今までどおり担当者を求める (${r.err})`);
  r = await act(u("u_sc_staff"), () => SA.changeOrderSalesDate("o_sd_m", form({ salesDate: day(-7) })));
  eq([ord("o_sd_m").salesDate, ord("o_sd_m").completedAt, Boolean(r.err)], [day(-7), day(-7), false], `担当が未確定の受注も「売上日を保存」で売上日を直せる ${r.err ?? ""}`);

  // 売上確定の前・キャンセル・ほかの店舗の社員は直せない
  r = await act(u("u_sc_staff"), () => SA.changeOrderSalesDate("o_sd_i", form({ salesDate: day(3) })));
  ok(/売上確定のあと/.test(r.err ?? "") && !ord("o_sd_i").salesDate, `売上確定の前の受注は、この操作では直さない (${r.err})`);
  const other = db().users.find((x) => x.active && x.role === "store_staff" && x.storeId !== S && x.storeId !== "hq");
  if (other) {
    r = await act(other, () => SA.changeOrderSalesDate("o_sd_g", form({ salesDate: day(-5) })));
    ok(Boolean(r.err) && ord("o_sd_g").salesDate === day(-4), `ほかの店舗の店舗スタッフは売上日を直せない (${r.err})`);
  }

  // 施工完了日を別の日にしてある受注は、売上日だけを変える
  await store.mutate((x) => {
    x.orders.find((z) => z.id === "o_sd_h").completedAt = day(-4);
  });
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_h", form({ intent: "save", salesDate: day(3), ...staffFields, ...posting })));
  eq([ord("o_sd_h").salesDate, ord("o_sd_h").completedAt], [day(3), day(-4)], `施工完了日が別の日の受注は売上日だけ ${r.err ?? ""}`);

  // 実在しない日付
  r = await act(admin, () => SA.saveSales("o_sd_h", form({ intent: "save", salesDate: "2026-06-31", ...staffFields, ...posting })));
  ok(/売上日/.test(r.err ?? "") && ord("o_sd_h").salesDate === day(3), `実在しない売上日は断る (${r.err})`);

  // 受注の画面の「契約内容の変更」は施工完了日だけ (承認の決まりは今までどおり)。売上日はここでは直さない
  r = await act(u("u_sc_staff"), () => OA.requestOrderChange("o_sd_h", form({ reason: "日付の誤り", salesDate: day(4) })));
  ok(/売上・請求書の修正/.test(r.err ?? "") && ord("o_sd_h").salesDate === day(3), `契約内容の変更では売上日を直さない (売上・請求書の修正の画面へ) (${r.err})`);
  r = await act(u("u_sc_staff"), () => OA.requestOrderChange("o_sd_h", form({ reason: "完了日の入力の誤り", completedAt: day(-5) })));
  const pend = db().approvals.find((a) => a.type === "order_change" && a.targetId === "o_sd_h" && a.status === "pending");
  eq([Boolean(r.err), (pend?.changes ?? []).map((c) => c.field), ord("o_sd_h").completedAt, ord("o_sd_h").salesDate], [false, ["completedAt"], day(-4), day(3)], `施工完了日だけの変更は今までどおり承認 (売上日は動かさない) ${r.err ?? ""}`);
  // 承認待ちの施工完了日の変更があるあいだは、売上日を直さない (承認のときに食い違わないように)
  r = await act(admin, () => SA.saveSales("o_sd_h", form({ intent: "save", salesDate: day(6), ...staffFields, ...posting })));
  ok(/承認待ちの施工完了日/.test(r.err ?? "") && ord("o_sd_h").salesDate === day(3), `承認待ちの施工完了日の変更があるあいだは売上日を直さない (${r.err})`);
  r = await act(admin, () => AA.decideApproval(pend.id, "approved", form({ returnTo: "/approvals" })));
  eq([ord("o_sd_h").completedAt, ord("o_sd_h").salesDate], [day(-5), day(3)], `承認で施工完了日だけが変わる ${r.err ?? ""}`);
  r = await act(u("u_sc_staff"), () => SA.saveSales("o_sd_h", form({ intent: "save", salesDate: day(6), ...staffFields, ...posting })));
  eq([ord("o_sd_h").salesDate, ord("o_sd_h").completedAt], [day(6), day(-5)], `承認のあとは売上日を直せる ${r.err ?? ""}`);
}

section("11. 修正した売上日は売上の集計・月次の集計に連動する");
{
  // 今月 → 来月 15 日へ。経営ダッシュボード (月ごとの売上) の今月が減り、来月が増える
  const [y, m] = today.split("-").map(Number);
  const pad = (v) => String(v).padStart(2, "0");
  const thisFrom = `${y}-${pad(m)}-01`;
  const thisTo = `${y}-${pad(m)}-${pad(new Date(y, m, 0).getDate())}`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nextFrom = `${ny}-${pad(nm)}-01`;
  const nextTo = `${ny}-${pad(nm)}-${pad(new Date(ny, nm, 0).getDate())}`;
  const target = `${ny}-${pad(nm)}-15`;
  await store.mutate((x) => mkCase(x, "k"));
  await act(admin, () => SA.saveSales("o_sd_k", form({ intent: "confirm", salesDate: thisFrom, ...staffFields, ...posting })));
  const sales = (from, to) => MG.managementReport(db(), admin, { from, to }).totals.sales;
  const a = [sales(thisFrom, thisTo), sales(nextFrom, nextTo)];
  const r = await act(admin, () => SA.saveSales("o_sd_k", form({ intent: "save", salesDate: target, ...staffFields, ...posting })));
  const b = [sales(thisFrom, thisTo), sales(nextFrom, nextTo)];
  eq([ord("o_sd_k").salesDate, b[0] - a[0], b[1] - a[1]], [target, -60000, 60000], `経営ダッシュボード: 今月の売上から来月の売上へ移る ${r.err ?? ""}`);
  const rep = MG.managementReport(db(), admin, { from: thisFrom, to: nextTo });
  ok((rep.months.find((x) => x.month === target.slice(0, 7))?.sales ?? 0) >= 60000, "月ごとの表も来月に入る");
  eq([Boolean(salesRow(ord("o_sd_k"), thisFrom, thisTo)), salesRow(ord("o_sd_k"), nextFrom, nextTo)?.date], [false, target], "会計データ (月の仕訳) も来月");

  // 月次確定した月には動かせない・月次確定した月の売上日は直せない
  await store.mutate((x) => {
    (x.periodCloses ??= []).push({ id: "pc_sd_test", month: target.slice(0, 7), status: "closed", history: [], updatedAt: now });
  });
  let r2 = await act(admin, () => SA.saveSales("o_sd_k", form({ intent: "save", salesDate: thisFrom, ...staffFields, ...posting })));
  ok(/月次確定/.test(r2.err ?? "") && ord("o_sd_k").salesDate === target, `月次確定した月の売上日は直せない (${r2.err})`);
  r2 = await act(admin, () => SA.saveSales("o_sd_f", form({ intent: "save", salesDate: target, ...staffFields, ...posting })));
  ok(/月次確定/.test(r2.err ?? "") && ord("o_sd_f").salesDate === day(5), `月次確定した月へは動かせない (${r2.err})`);
  await store.mutate((x) => {
    x.periodCloses = x.periodCloses.filter((c) => c.id !== "pc_sd_test");
  });
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exit(1);
}
