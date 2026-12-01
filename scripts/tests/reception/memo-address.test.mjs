/**
 * お客様のご要望 2026-12-01「■1 問い合わせ・案件の内容の編集」「■2 受付メモの略称」「■3 住所の補完・帳票の表記・郵便番号」のテスト
 *   node scripts/tests/reception/memo-address.test.mjs   (npm run test:reception)
 * データは一時フォルダーの JSON (サンプルデータ)。外部への送信・AI は使わない。住所は公開の地名だけ (お客様の住所は使わない)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-memo-address-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, { DATA_BACKEND: "json", DATA_FILE_NAME: "memo-address-test-db.json", FILE_STORAGE_DIR: path.join(work, "uploads"), DB_SNAPSHOT: "off", ICHIJOYA_DATA_DB: "off", ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"), CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"), ROUTING_DB_PATH: path.join(work, "routing.sqlite"), SESSION_SECRET: "test-secret-for-memo-address", TZ: "Asia/Tokyo" });
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|PHONE_INTAKE_|AI_VOICE)/.test(k)) delete process.env[k];
fs.symlinkSync(path.join(root, "src"), path.join(work, "src"));
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: { "next/navigation": path.join(stubs, "next-navigation.cjs"), "next/cache": path.join(stubs, "next-cache.cjs"), "@/lib/auth/session": path.join(stubs, "session.cjs"), "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") },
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
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.append(k, v);
  return f;
};

const M = await imp("lib/memo-marks.ts");
const F = await imp("lib/postal/formal.ts");
const PL = await imp("lib/postal/lookup.ts");
const AS = await imp("lib/address-save.ts");
const FIX = await imp("lib/address-fix.ts");
const AI = await imp("lib/ai/reception.ts");
const R = await imp("lib/reception.ts");
const DATA = await imp("lib/pdf/data.ts");
const CC = await imp("lib/case-content.ts");
const CA = await imp("lib/actions/case-content.ts");
const CUST = await imp("lib/actions/customers.ts");
const RC = await imp("lib/request-context.ts");
const store = await imp("lib/db/store.ts");
const db = () => store.getDb();

section("■2 受付メモの略称 (タ・フ・シ・ア・カ・ク・リ。丸で囲んだ文字も)");
{
  eq(M.MEMO_MARKS.map((m) => `${m.mark}${m.circled}${m.label}`), ["タ㋟畳", "フ㋫襖", "シ㋛障子", "ア㋐網戸", "カ㋕カーテン", "ク㋗クロス", "リ㋷リフォーム"], "お客様の一覧のとおりの略称");
  eq(M.expandMemoMarks("㋟6 ㋫2 ㋛4 ㋐1"), "畳6 襖2 障子4 網戸1", "丸で囲んだ文字");
  eq(M.expandMemoMarks("タ6 フ2、シ 4・ア新2"), "畳6 襖2、障子 4・網戸新2", "1 文字 + 数字");
  eq(M.expandMemoMarks("(タ) 表替え、○フ 張替え"), "畳 表替え、○フ 張替え", "かっこの文字は直す (閉じない丸は AI に任せる)");
  eq(M.expandMemoMarks("フローリング6帖・シート・アパート2階・カーテン3・リビング8"), "フローリング6帖・シート・アパート2階・カーテン3・リビング8", "カタカナの言葉の一部は変えない");
  eq(M.expandMemoMarks("山田ア2"), "山田ア2", "漢字に続く文字は変えない (お名前・地名)");
  eq(M.memoMarkLabels("○○様\nタ・フ\n090-0000-0000"), ["畳", "襖"], "略称だけの行から種別");
  eq(M.memoMarkLabels("㋗と㋷の見積"), ["クロス", "リフォーム"], "丸の文字の順に種別");
  for (const w of ["タ = 畳", "リ = リフォーム", "㋟", "丸で囲", "お名前・住所・地名には入れません"]) ok(M.MEMO_MARK_GUIDE.includes(w), `AI への説明に「${w}」`);
  const base = R.normalizeReception({});
  const a = AI.finishReception(db(), { ...base, memoText: "㋟6 表替え\n須屋1-1", summary: "㋟6の表替え", detail: "㋟6\n㋫2" });
  eq([a.fields.category, a.fields.summary, a.fields.detail, a.fields.memoText], ["畳", "畳6の表替え", "畳6\n襖2", "㋟6 表替え\n須屋1-1"], "種別・要件・内容を品目の名前に (メモの文字はそのまま)");
  eq(AI.finishReception(db(), { ...base, category: "襖", memoText: "㋟6" }).fields.category, "襖", "AI が決めた種別は変えない");
  eq([R.ruleReception("㋛4 張替え").category, R.ruleReception("ク 2部屋\nタ6").category, R.ruleReception("リフォームの相談").category], ["障子", "畳", "リフォーム"], "AI を使わない読み取りでも略称を読む");
}

section("■3 住所の補完 (熊本県内 = 市・郡から / 県外 = 県名から)");
{
  const t = (a, o) => F.formalAddress(a, o).text;
  const cases = [
    ["須屋1234-5", "合志市須屋1234-5"],
    ["熊本県合志市須屋1234", "合志市須屋1234"],
    ["合志市須屋1234", "合志市須屋1234"],
    ["大津町室123", "菊池郡大津町室123"],
    ["菊陽町光の森1丁目1-1", "菊池郡菊陽町光の森1丁目1-1"],
    ["光の森７丁目1-2", "菊池郡菊陽町光の森７丁目1-2"],
    ["横島町横島1", "玉名市横島町横島1"],
    ["北区植木町岩野1", "熊本市北区植木町岩野1"],
    ["植木岩野1", "熊本市北区植木町岩野1"],
    ["泗水町永12", "菊池市泗水町永12"],
    ["熊本市国府1丁目2", "熊本市中央区国府1丁目2"],
    ["大津引水5", "菊池郡大津町引水5"],
    ["菊池隈府5", "菊池市隈府5"],
    ["菊地市隈府5", "菊池市隈府5"],
    ["大牟田市有明町1", "福岡県大牟田市有明町1"],
    ["福岡県大牟田市有明町1", "福岡県大牟田市有明町1"],
    ["西宮市甲子園町1-1", "兵庫県西宮市甲子園町1-1"],
    ["世田谷区世田谷1-1-1", "東京都世田谷区世田谷1-1-1"],
    ["中央区銀座1丁目1-1", "東京都中央区銀座1丁目1-1"],
    ["中央区大江1-1", "熊本市中央区大江1-1"],
    ["〒861-1102 須屋12", "合志市須屋12"],
    ["植木", "熊本市北区植木町"],
    ["武蔵ヶ丘北1-1", "菊池郡菊陽町武蔵ヶ丘北1-1"],
  ];
  for (const [a, b] of cases) eq(t(a), b, `${a} → ${b}`);
  for (const a of ["清水", "合志", "帯山4-1", "ナスク", "信誠ハウス", "田中不動産", "一般", "", "持ち込み", "池田屋", "坪井川", "090-1234-5678", "〃"]) eq(t(a), a, `決まらない・住所でない文字は変えない: 「${a}」`);
  eq(t("帯山4-1", { pick: F.areaKnowledge([{ address: "熊本市中央区帯山4-10" }, { address: "熊本市中央区帯山4-2" }]).pick() }), "熊本市中央区帯山4-1", "同じ町名が 2 つの区にあるときは、登録済みのお客様の同じ丁目から");
  eq(t("栄1234"), "合志市栄1234", "1 文字の町名は、番地が続いて 1 つに決まるときだけ");
  eq([t("合志市須屋1-1 コーポＡ 203号"), t("須屋1-1　コーポＡ 203号")], ["合志市須屋1-1 コーポＡ 203号", "合志市須屋1-1　コーポＡ 203号"], "番地・建物名は書かれたまま (全角・半角も)");
  eq(F.formalAddress(t("須屋1")).changed, false, "もう一度かけても変わらない");
  // 郵便番号: 遠くの同じ町名の番号を入れない (2026-12-01 に見つけた取り違え)
  ok(!PL.postalFromAddress("植木").ok && !PL.postalFromAddress("清水").ok && !PL.postalFromAddress("大津").ok, "「植木」「清水」「大津」だけの住所に、遠くの同じ町名の郵便番号を入れない");
  eq(PL.postalFromAddress("須屋1-1").hit?.postalCode, "861-1102", "町名から決まる郵便番号は今までどおり");
  eq([AS.postalForDoc("8611102", "x"), AS.postalForDoc("", "合志市須屋1"), AS.postalForDoc("", "ナスク")], ["861-1102", "861-1102", undefined], "帳票の郵便番号: 登録 → 住所から");
}

section("■3 登録・帳票・登録済みのお客様");
const admin = db().users.find((u) => u.active && u.role === "admin");
{
  let r = await act(admin, () => CUST.createCustomer(form({ name: "住所 太郎", type: "individual", phone: "090-8400-0001", address: "須屋1234-5", storeId: "koshi" })));
  const c = db().customers.find((x) => x.name === "住所 太郎");
  eq([r.err, c?.address, c?.postalCode], [null, "合志市須屋1234-5", "861-1102"], "顧客の登録: 町名から書いた住所を市から登録し、郵便番号も入る");
  r = await act(admin, () => CUST.updateCustomer(c.id, form({ name: c.name, type: "individual", phone: c.phone, address: "大津町室12", postalCode: c.postalCode, preferredChannel: "phone", returnTo: "/cases/x" })));
  const c2 = db().customers.find((x) => x.id === c.id);
  eq([r.err, r.path, c2.address, c2.postalCode], [null, "/cases/x", "菊池郡大津町室12", "869-1235"], "顧客の変更: 住所・郵便番号をそろえ、元の画面に戻る");
  await store.mutate((d) => {
    const x = d.customers.find((y) => y.id === c.id);
    x.address = "大津町室12";
  });
  r = await act(admin, () => CUST.updateCustomer(c.id, form({ name: "住所 太郎", type: "individual", phone: "090-8400-0002", address: "大津町室12", preferredChannel: "phone" })));
  eq(db().customers.find((x) => x.id === c.id).address, "大津町室12", "住所に触れていない保存では住所を変えない (電話だけの変更で住所の変更の申請にならない)");
  // 帳票: 登録が古い書き方のままでも、そろえて印字する
  const cust = db().customers.find((x) => x.id === c.id);
  eq(DATA.docAddresses(db(), cust, "須屋9"), { customerAddress: "菊池郡大津町室12", customerPostal: "869-1235", siteAddress: "合志市須屋9" }, "帳票の住所・郵便番号・施工場所の書き方");
  eq(DATA.docAddresses(db(), cust, "菊池郡大津町室12").siteAddress, undefined, "施工場所がお客様の住所と同じなら載せない");
  const order = db().orders.find((o) => db().invoices.some((i) => i.orderId === o.id));
  const inv = db().invoices.find((i) => i.orderId === order.id);
  await store.mutate((d) => {
    d.invoices.find((i) => i.id === inv.id).customerId = c.id;
  });
  const p = DATA.invoicePdfData(db(), db().invoices.find((i) => i.id === inv.id));
  eq([p.customerAddress, p.customerPostal], ["菊池郡大津町室12", "869-1235"], "請求書のデータに郵便番号と市・郡からの住所");
  eq(DATA.deliveryPdfData(db(), order, "2031-01-01").customerPostal, "869-1235", "納品書も同じ");
  const { renderInvoicePdf } = await imp("lib/pdf/render.ts");
  const bytes = await renderInvoicePdf({ ...p, company: { ...p.company } });
  ok(bytes.length > 1000, "請求書の PDF を作れる");
  // 登録済みのお客様の一括の修正 (計画)
  await store.mutate((d) => {
    const mk = (id, address, postalCode, extra = {}) => d.customers.push({ ...cust, id, code: id, name: id, address, postalCode, storeId: "koshi", ...extra });
    mk("af1", "豊岡100", "");
    mk("af2", "植木", "868-0611");
    mk("af3", "ナスク", "");
    mk("af4", "清水", "861-4715");
    mk("af5", "合志市御代志1", "861-1104");
  });
  AS.resetAddressKnowledge();
  const plan = FIX.planAddressFix(db());
  const f = (id) => plan.fixes.find((x) => x.id === id);
  eq([f("af1")?.after, f("af1")?.zipAfter], ["合志市豊岡100", "861-1115"], "市が抜けた住所を直し、郵便番号も入れる");
  eq([f("af2")?.after, f("af2")?.zipAfter], ["熊本市北区植木町", ""], "町名だけの住所に入っていた遠くの郵便番号は空にする");
  ok(!f("af3") && !f("af5") && plan.unresolved.some((u) => u.code === "af3"), "会社名・正しい住所は変えない");
  eq(plan.zipOnly.find((x) => x.id === "af4")?.zipAfter, "", "決まらない地区に入った遠くの郵便番号も空にする");
  ok(FIX.addressFixCsv(plan).includes("合志市豊岡100"), "一覧の CSV を出せる");
}

section("■1 問い合わせ・案件の内容の編集");
{
  const staff = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "koshi");
  const other = db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === "tamana");
  await store.mutate((d) => {
    d.inquiries.push({ id: "inq_edit1", number: "INQ-2031-9001", contactName: "読違 太朗", contactPhone: "090-8400-1111", channel: "phone", storeId: "koshi", category: "other", summary: "畳の表替ぇ", detail: "読み違いの内容", status: "new", receivedAt: "2031-01-10T01:00:00.000Z", createdBy: staff.id, updatedAt: "2031-01-10T01:00:00.000Z", media: "web", intake: { address: "豊岡" } });
    d.threads.push({ id: "th_edit1", kind: "request", title: "依頼", participants: [staff.id, admin.id], createdBy: admin.id, createdAt: "2031-01-10T01:00:00.000Z", updatedAt: "2031-01-10T01:00:00.000Z", status: "open", relatedType: "inquiry", relatedId: "inq_edit1", taskStatus: "requested", assigneeIds: [staff.id], storeId: "koshi" });
  });
  const inq = () => db().inquiries.find((i) => i.id === "inq_edit1");
  ok(CC.inquiryContentEdit(db(), staff, inq())?.contact, "担当店舗の社員に「内容を編集」(お客様が未登録ならお名前・電話・住所も)");
  // ほかの店舗の一般社員も編集できる (お客様の決定 2026-12-01: 全社員が全店舗の案件を扱える)。無効のアカウントには出ない
  ok(CC.inquiryContentEdit(db(), other, inq()), "ほかの店舗の一般社員にも出る");
  ok(!CC.inquiryContentEdit(db(), { ...other, active: false }, inq()), "無効のアカウントには出ない");
  const ctx = RC.requestContext(db(), staff, db().threads.find((t) => t.id === "th_edit1"), "2031-01-11");
  ok(ctx?.content[0]?.edit?.id === "inq_edit1", "チャット (依頼) から開く案件の確認の画面でも編集できる");
  let r = await act(staff, () => CA.saveInquiryContent(form({ id: "inq_edit1", returnTo: "/messages/th_edit1", summary: "和室6畳の表替え", detail: "6畳 表替え・縁は無地", category: "tatami", siteAddress: "須屋10", contactName: "読違 太郎", contactPhone: "090-8400-1112", contactAddress: "豊岡100" })));
  eq([r.err, r.path], [null, "/messages/th_edit1"], "保存すると依頼の画面に戻る");
  eq([inq().summary, inq().detail, inq().category, inq().siteAddress, inq().contactName, inq().contactPhone, inq().intake.address], ["和室6畳の表替え", "6畳 表替え・縁は無地", "tatami", "合志市須屋10", "読違 太郎", "090-8400-1112", "合志市豊岡100"], "要件・内容・種別・施工現場・お名前・電話・住所を直せる (住所は市から)");
  const log = db().auditLogs.at(-1);
  ok(log.entity === "inquiry" && log.changes.some((c) => c.field === "summary" && c.before === "畳の表替ぇ"), "直す前の内容は変更履歴に残る");
  ok(db().changeNotices.some((n) => n.targetId === "inq_edit1" || n.caseIds?.includes("inq_edit1")), "担当店舗・本部への変更のお知らせ");
  r = await act(staff, () => CA.saveInquiryContent(form({ id: "inq_edit1", summary: "", detail: "x", category: "tatami" })));
  ok(r.err?.includes("要件"), "要件は空にできない");
  r = await act(other, () => CA.saveInquiryContent(form({ id: "inq_edit1", summary: "和室6畳の表替え", detail: "6畳 表替え・縁は無地", category: "tatami" })));
  ok(!r.err, `ほかの店舗の一般社員も保存できる (${r.msg ?? r.err})`);
  const before = JSON.stringify(inq());
  r = await act(staff, () => CA.saveInquiryContent(form({ id: "inq_edit1", summary: "和室6畳の表替え", detail: "6畳 表替え・縁は無地", category: "tatami" })));
  eq([r.msg, JSON.stringify(inq()) === before], ["変更はありませんでした。", true], "変更がなければ何も書かない (欄のない項目は変えない)");
  // 受注の内容
  const o = db().orders.find((x) => x.storeId === "koshi" && !x.deleted && !["paid", "cancelled", "invoiced", "completed"].includes(x.status));
  ok(CC.orderContentEdit(db(), staff, o), "受注の内容 (件名・施工内容) も編集できる");
  r = await act(staff, () => CA.saveOrderContent(form({ id: o.id, returnTo: "/cases/x", title: "編集した件名", workDetails: "施工内容の修正" })));
  const o2 = db().orders.find((x) => x.id === o.id);
  eq([r.err, r.path, o2.title, o2.workDetails], [null, "/cases/x", "編集した件名", "施工内容の修正"], "受注の件名・施工内容を直せる");
  const paid = db().orders.find((x) => x.status === "paid" && !x.deleted);
  if (paid) ok(!CC.orderContentEdit(db(), db().users.find((u) => u.active && u.role === "store_staff" && u.storeId === paid.storeId) ?? staff, paid), "入金完了の案件の内容は一般社員には編集を出さない");
  await store.mutate((d) => {
    d.inquiries.find((i) => i.id === "inq_edit1").deleted = { by: admin.id, at: "2031-01-12T00:00:00.000Z", reason: "x", prevStatus: "new" };
  });
  ok(!CC.inquiryContentEdit(db(), admin, inq()), "削除済みの問い合わせは編集できない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) console.log("FAILED:\n - " + fails.join("\n - "));
fs.rmSync(work, { recursive: true, force: true });
process.exit(fails.length ? 1 : 0);
