/**
 * お客様のご要望 2026-11-30「見積書・請求書の件名を任意に変更できるように。初期値は問い合わせ内容ではなく見積・受注の内容」のテスト
 *   node scripts/tests/finance/doc-title.test.mjs   (npm run test:finance)
 * - 明細から件名を作る (src/lib/doc-title.ts の titleFromItems)
 * - 見積の作成: 件名が空欄なら明細から (問い合わせの言葉は使わない)
 * - 確定した見積の件名だけの変更: 承認・版なしで反映し、同じ件名のままの受注と入金前の請求書もそろえる (別の件名にした請求書は変えない)
 * - 請求書の件名: 受注の件名、問い合わせの言葉のままなら明細から。売上確定・請求書発行の画面と受注の画面で件名を入れられる
 * - 以前の見積の件名のまとめての直し (/api/cron/data-fix?task=doc-titles)
 * データは一時フォルダーの JSON (サンプルデータ)。名前は架空
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-doc-title-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "doc-title-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-doc-title",
  CRON_SECRET: "test-cron-doc-title",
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
      return { path: u.pathname, url: e.url, msg: u.searchParams.get("msg"), err: u.searchParams.get("err") };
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

section("1. 明細から件名を作る (titleFromItems)");
{
  const { titleFromItems, isInquiryTitle, inquiryTitleText } = await imp("lib/doc-title.ts");
  const t = (rows) => titleFromItems(rows.map((r) => (typeof r === "string" ? { name: r } : r)));
  eq(t(["畳表替え めぐみ　縁代込"]), "畳表替え", "畳表替え (縁代込は畳の言い方)");
  eq(t(["襖", "襖", { name: "襖", spec: "引手 S-186" }]), "襖張替え", "襖の行が何行あっても 1 回。仕様の引手の行は件名にしない");
  eq(t([{ name: "新調" }, { name: "縁" }, { name: "諸経費" }]), "畳新調", "新調 + 縁 + 諸経費 = 畳新調");
  eq(t(["畳表替え", "縁", "襖片面裏無し", "天袋裏無し"]), "畳表替え・襖張替え", "明細の順に「・」でつなぐ");
  eq(t(["障子張替", "DM値引"]), "障子張替え", "値引きは件名にしない");
  eq(t(["ショウジ", "障子張替え エコノミーウンリュウ中", "骨部分補修", "諸経費"]), "障子張替え", "種類の分からない行は、分かる行があれば使わない");
  eq(t(["骨部分補修"]), "骨部分補修", "分かる行がなければ品名");
  eq(t(["クロス張替え", "フローリング張替え"]), "クロス張替え・フローリング張替え", "リフォームは品名");
  eq(t([{ name: "畳", spec: "縁無し 表替え" }]), "縁無し畳表替え", "縁無し畳");
  eq(t(["襖 新調", "障子 張替", "網戸 張替"]), "襖新調・障子張替え・網戸張替え", "新調と張替え");
  eq(t(["畳表替え", "襖", "障子", "網戸", "カーテン"]), "畳表替え・襖張替え・障子張替え・網戸張替えほか", "5 つ以上は「ほか」");
  eq(t([]), "", "明細がなければ空");
  eq(t([{ name: "" }, { name: "マイトスタット 巻き込み" }]), "", "空の行・マイトスタットだけなら空");
  eq(inquiryTitleText("電話: 畳8、夕方を希望"), "畳8、夕方を希望", "問い合わせの要約の頭 (電話:) を外す");
  ok(isInquiryTitle("畳8、夕方を希望", { summary: "電話: 畳8、夕方を希望" }), "問い合わせの言葉のままの件名を見分ける");
  ok(!isInquiryTitle("畳表替え", { summary: "電話: 畳8、夕方を希望" }), "手で書いた件名は問い合わせの言葉ではない");
}

const store = await imp("lib/db/store.ts");
await store.syncDb();
const db = () => store.getDb();
const S = db().stores.find((s) => s.kind === "store").id;
const now = new Date().toISOString();
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const lines = [
  { id: "qi_1", name: "畳表替え", spec: "さくら", qty: 6, unit: "畳", unitPrice: 10000, amount: 60000 },
  { id: "qi_2", name: "襖", spec: "鳥の子", qty: 2, unit: "枚", unitPrice: 5000, amount: 10000 },
];
await store.mutate((x) => {
  for (const u of x.users) if (u.storeId === S && u.role === "store_manager") u.active = false;
  const mk = (id, role) => x.users.push({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, title: role, storeId: S, active: true, createdAt: now, updatedAt: now });
  mk("u_dt_mgr", "store_manager");
  mk("u_dt_staff", "store_staff");
  const cust = (id) => x.customers.push({ id, code: `C-7${id.slice(-4)}`, name: `架空 ${id}`, kana: "", phone: "", postalCode: "", address: "熊本県テスト市テスト町5", storeId: S, type: "individual", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now });
  const inquiry = (id, cid, summary) => x.inquiries.push({ id, number: `INQ-2026-9${id.slice(-3)}`, customerId: cid, storeId: S, channel: "phone", category: "tatami", summary, status: "in_progress", receivedAt: now, createdBy: "u_dt_staff", createdAt: now, updatedAt: now, media: "unknown" });
  const quote = (id, cid, title, extra = {}) => x.quotes.push({ id, number: `Q-2026-9${id.slice(-3)}`, version: 1, customerId: cid, storeId: S, title, category: "tatami", items: lines.map((l) => ({ ...l })), subtotal: 70000, discount: 0, tax: 6363, total: 70000, taxIncluded: true, status: "accepted", createdBy: "u_dt_staff", createdAt: now, updatedAt: now, ...extra });
  const order = (id, qid, cid, title, extra = {}) => x.orders.push({ id, number: `O-2026-9${id.slice(-3)}`, quoteId: qid, customerId: cid, storeId: S, title, category: "tatami", contractDate: today, total: 70000, status: "scheduled", workerIds: ["u_dt_staff"], progressNotes: [], createdBy: "u_dt_staff", createdAt: now, updatedAt: now, ...extra });
  // a: 問い合わせの言葉が件名のままの見積・受注 (以前の初期値)
  cust("c_dt_a");
  inquiry("inq_dt_a", "c_dt_a", "電話: 11月26日に現場見積");
  quote("q_dt_a", "c_dt_a", "11月26日に現場見積", { inquiryId: "inq_dt_a", orderId: "o_dt_a" });
  order("o_dt_a", "q_dt_a", "c_dt_a", "11月26日に現場見積", { inquiryId: "inq_dt_a" });
  // b: 確定した見積 + 受注 + 入金前の請求書 (件名は同じ)
  cust("c_dt_b");
  quote("q_dt_b", "c_dt_b", "畳表替え", { orderId: "o_dt_b" });
  order("o_dt_b", "q_dt_b", "c_dt_b", "畳表替え", { status: "invoiced", invoiceId: "inv_dt_b", completedAt: today, salesDate: today });
  x.invoices.push({ id: "inv_dt_b", number: "INV-2026-9001", orderId: "o_dt_b", customerId: "c_dt_b", storeId: S, issueDate: today, dueDate: today, subtotal: 63637, tax: 6363, total: 70000, paidAmount: 0, status: "issued", sentVia: "visit", title: "畳表替え", items: lines.map((l) => ({ ...l })), createdBy: "u_dt_staff", createdAt: now, updatedAt: now });
  // c: 請求書だけ別の件名
  cust("c_dt_c");
  quote("q_dt_c", "c_dt_c", "畳表替え", { orderId: "o_dt_c" });
  order("o_dt_c", "q_dt_c", "c_dt_c", "畳表替え", { status: "invoiced", invoiceId: "inv_dt_c", completedAt: today, salesDate: today });
  x.invoices.push({ id: "inv_dt_c", number: "INV-2026-9002", orderId: "o_dt_c", customerId: "c_dt_c", storeId: S, issueDate: today, dueDate: today, subtotal: 63637, tax: 6363, total: 70000, paidAmount: 0, status: "issued", sentVia: "visit", title: "和室 畳工事一式", items: lines.map((l) => ({ ...l })), createdBy: "u_dt_staff", createdAt: now, updatedAt: now });
  // d: data-fix 用 (問い合わせの言葉のまま・受注なし)
  cust("c_dt_d");
  inquiry("inq_dt_d", "c_dt_d", "LINE: 畳8、夕方を希望");
  quote("q_dt_d", "c_dt_d", "畳8、夕方を希望", { inquiryId: "inq_dt_d", status: "sent" });
});
const u = (id) => db().users.find((x) => x.id === id);
const QA = await imp("lib/actions/quotes.ts");
const SA = await imp("lib/actions/sales.ts");
const OA = await imp("lib/actions/orders.ts");
const IA = await imp("lib/actions/invoices.ts");
const DT = await imp("lib/doc-title-sync.ts");
const quote = (id) => db().quotes.find((x) => x.id === id);
const ord = (id) => db().orders.find((x) => x.id === id);
const inv = (id) => db().invoices.find((x) => x.id === id);
const itemsJson = JSON.stringify(lines.map(({ name, spec, qty, unit, unitPrice }) => ({ name, spec, qty, unit, unitPrice })));

section("2. 見積の作成: 件名が空欄なら明細から");
{
  const before = db().quotes.length;
  const r = await act(u("u_dt_staff"), () => QA.createQuote(form({ customerId: "c_dt_a", inquiryId: "inq_dt_a", storeId: S, category: "tatami", title: "", items: itemsJson, discount: "0", taxMode: "included", intent: "draft" })));
  ok(!r.err, `空欄の件名でも作れる (${r.err ?? r.msg ?? r.path})`);
  const q = db().quotes.length > before ? db().quotes[db().quotes.length - 1] : undefined;
  eq(q?.title, "畳表替え・襖張替え", "件名は明細から (問い合わせの「11月26日に現場見積」ではない)");
  const r2 = await act(u("u_dt_staff"), () => QA.createQuote(form({ customerId: "c_dt_a", storeId: S, category: "tatami", caseId: "inq_dt_a", title: "和室6畳 表替え (さくら)", items: itemsJson, discount: "0", taxMode: "included", intent: "draft" })));
  ok(!r2.err, `書いた件名で作れる (${r2.err ?? "ok"})`);
  eq(db().quotes[db().quotes.length - 1].title, "和室6畳 表替え (さくら)", "書いた件名のまま");
}

section("3. 確定した見積の件名だけの変更: 承認・版なしで、受注と入金前の請求書もそろえる");
{
  const approvals = db().approvals.length;
  const r = await act(u("u_dt_staff"), () => QA.updateQuote("q_dt_b", form({ title: "和室 畳表替え (さくら)", items: itemsJson, discount: "0", taxMode: "included" })));
  ok(!r.err, `一般社員でも件名を変えられる (${r.err ?? r.msg})`);
  eq(quote("q_dt_b").title, "和室 畳表替え (さくら)", "見積の件名");
  eq(quote("q_dt_b").version, 1, "版は増えない");
  eq(db().approvals.length, approvals, "承認の申請を作らない");
  ok(!quote("q_dt_b").pendingChange, "承認待ちの変更にしない");
  eq(ord("o_dt_b").title, "和室 畳表替え (さくら)", "同じ件名だった受注もそろえる");
  eq(inv("inv_dt_b").title, "和室 畳表替え (さくら)", "入金前の請求書もそろえる");
  ok(/件名/.test(r.msg ?? ""), `知らせに件名 (${r.msg})`);
  const log = db().auditLogs.find((l) => l.entity === "quote" && l.entityId === "q_dt_b" && l.changes?.some((c) => c.field === "title"));
  ok(Boolean(log), "変更履歴に件名の変更前・変更後");

  await act(u("u_dt_staff"), () => QA.updateQuote("q_dt_c", form({ title: "畳表替え・襖張替え", items: itemsJson, discount: "0", taxMode: "included" })));
  eq(ord("o_dt_c").title, "畳表替え・襖張替え", "受注は見積に合わせる");
  eq(inv("inv_dt_c").title, "和室 畳工事一式", "別の件名にした請求書は変えない");

  const r2 = await act(u("u_dt_staff"), () => QA.updateQuote("q_dt_b", form({ title: "和室 畳表替え (さくら)", items: itemsJson, discount: "0", taxMode: "included" })));
  ok(/変更された内容がありません/.test(r2.err ?? ""), `同じ件名なら変更なし (${r2.err})`);
}

section("4. 請求書の件名: 問い合わせの言葉のままの受注は明細から");
{
  eq(DT.invoiceTitleOf(db(), ord("o_dt_a")), "畳表替え・襖張替え", "初期値は明細から");
  eq(DT.invoiceTitleOf(db(), ord("o_dt_b")), "和室 畳表替え (さくら)", "受注の件名があればそのまま");
  const staff = { workStaffSent: "1", "workStaff.survey": "u_dt_staff", "workStaff.pickup": "u_dt_staff", "workStaff.delivery": "u_dt_staff", "workStaff.install.none": "1", postingSent: "1", "posting.status": "none" };
  const r = await act(u("u_dt_staff"), () => SA.saveSales("o_dt_a", form({ intent: "confirm", workDetails: "和室6畳 表替え", ...staff })));
  ok(!r.err, `売上確定・請求書発行 (${r.err ?? r.msg})`);
  const i = db().invoices.find((x) => x.orderId === "o_dt_a" && x.status !== "void");
  eq(i?.title, "畳表替え・襖張替え", "件名の欄を送らなくても請求書の件名は明細から");

  const r2 = await act(u("u_dt_staff"), () => SA.saveSales("o_dt_a", form({ intent: "save", title: "和室・洋室 畳工事", ...staff })));
  ok(!r2.err, `売上・請求書の修正の画面で件名を変える (${r2.err ?? r2.msg})`);
  eq(ord("o_dt_a").title, "和室・洋室 畳工事", "受注の件名");
  eq(db().invoices.find((x) => x.orderId === "o_dt_a" && x.status !== "void")?.title, "和室・洋室 畳工事", "請求書の件名");
}

section("5. 受注の画面: 請求書の件名を入れて発行・案件情報の件名");
{
  await store.mutate((x) => {
    const o = x.orders.find((y) => y.id === "o_dt_c");
    x.invoices.find((y) => y.id === "inv_dt_c").status = "void";
    o.invoiceId = undefined;
    o.status = "completed";
  });
  const staff = { workStaffSent: "1", "workStaff.survey": "u_dt_staff", "workStaff.pickup": "u_dt_staff", "workStaff.delivery": "u_dt_staff", "workStaff.install.none": "1", postingSent: "1", "posting.status": "none" };
  const r = await act(u("u_dt_mgr"), () => OA.createInvoiceFromOrder("o_dt_c", form({ title: "畳・襖 工事代金", dueDays: "14", sentVia: "visit", ...staff })));
  ok(!r.err, `請求書を発行 (${r.err ?? r.msg})`);
  const i = db().invoices.find((x) => x.orderId === "o_dt_c" && x.status !== "void");
  eq(i?.title, "畳・襖 工事代金", "入れた件名の請求書");
  const r2 = await act(u("u_dt_mgr"), () => IA.updateInvoiceInfo(i.id, form({ title: "畳表替え・襖張替え 工事代金", dueDate: i.dueDate, notes: "" })));
  ok(!r2.err, `請求書の記載を修正で件名を変える (${r2.err ?? r2.msg})`);
  eq(db().invoices.find((x) => x.id === i.id).title, "畳表替え・襖張替え 工事代金", "請求書の件名");
}

section("6. 以前の見積の件名をまとめて直す (data-fix task=doc-titles)");
{
  const route = await imp("app/api/cron/data-fix/route.ts");
  const call = (q) => route.POST(new Request(`http://test.local/api/cron/data-fix?task=doc-titles${q}`, { method: "POST", headers: { authorization: "Bearer test-cron-doc-title" } }));
  let res = await (await call("")).json();
  ok(res.ok && res.applied === false, "既定は確認だけ");
  const d = res.quotes.find((x) => x.number === "Q-2026-9_d" || x.before === "畳8、夕方を希望");
  eq(d?.after, "畳表替え・襖張替え", "問い合わせの言葉の件名 → 明細から");
  eq(quote("q_dt_d").title, "畳8、夕方を希望", "確認だけでは変えない");
  ok(!res.quotes.some((x) => x.before === "和室 畳表替え (さくら)"), "手で書いた件名は対象にしない");
  res = await (await call("&apply=1")).json();
  ok(res.applied && res.count >= 1, `apply=1 で書く (${res.count} 件)`);
  eq(quote("q_dt_d").title, "畳表替え・襖張替え", "見積の件名を直した");
  ok(db().auditLogs.some((l) => l.entity === "quote" && l.entityId === "q_dt_d" && /明細から作り直しました/.test(l.summary)), "変更履歴に残す");
  res = await (await call("")).json();
  eq(res.count, 0, "2 回目は対象なし");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  for (const f of fails) console.log("  ✗", f);
  process.exit(1);
}
