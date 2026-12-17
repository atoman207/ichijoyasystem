/**
 * お客様のご連絡 2026-12-17 夜 (■2 発注書の宛名 / ■3 複数の現場分の発注書の照合 / ■4 請求書の発行のあとの納品日 / ■5 畳のお手入れ方法 / ■7 カードの控え)
 *   node scripts/tests/schedule/requests-1217b.test.mjs   (npm run test:schedule)
 * ■1 (「質問する」の印刷) は画面の部品 (print-chat.ts)、■6 (追加工事) は test:kpi-import の basis.test.mjs。データはすべて架空
 */
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
for (const k of Object.keys(process.env)) if (/^(OPENAI_|ANTHROPIC_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|SMTP_|LINE_)/.test(k)) delete process.env[k];
process.env.DATA_BACKEND = "json";
process.env.TZ = "Asia/Tokyo";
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
const jst = (s) => new Date(`${s}+09:00`);

const stores = [
  { id: "koshi", name: "合志店", shortName: "合志", kind: "store", color: "#3340b8", address: "熊本県合志市架空1-1", phone: "096-000-0001" },
  { id: "chuo", name: "中央店", shortName: "中央", kind: "store", color: "#14a39a", address: "熊本県熊本市中央区架空2-2", phone: "" },
  { id: "hq", name: "本部・ショールーム", shortName: "本部", kind: "hq", color: "#888888", address: "熊本県熊本市中央区架空3-3", phone: "096-000-0003" },
];


/* ================================================================== */
section("■2 発注書の宛名 = 請求書の正式名称から法人格を外す");
const SN = await imp("lib/supplier-name.ts");
eq(SN.supplierPoName({ name: "久永", formalName: "株式会社インハウス久永" }), "インハウス久永", "株式会社インハウス久永 → インハウス久永 (呼び名の「久永」ではない)");
eq(SN.supplierPoName({ name: "つぼみ", formalName: "有限会社つぼみ内装工業" }), "つぼみ内装工業", "有限会社を外す");
eq(SN.supplierPoName({ name: "竹田", formalName: "(株)竹田コーポレーション" }), "竹田コーポレーション", "(株) を外す");
eq(SN.supplierPoName({ name: "GS", formalName: "株式会社GSタカハシ 熊本営業所" }), "GSタカハシ 熊本営業所", "営業所の名前は残す");
eq(SN.supplierPoName({ name: "佐藤", formalName: "佐藤株式会社" }), "佐藤", "後ろの株式会社も外す");
eq(SN.supplierPoName({ name: "松本建具" }), "松本建具", "正式名称がなければ呼び名");
eq(SN.supplierPoName({ name: "株式会社" }), "株式会社", "外すと何も残らないときは元のまま");
eq(SN.supplierFormalName({ name: "久永", formalName: "株式会社インハウス久永" }), "株式会社インハウス久永", "仕入先の画面などの正式名称は法人格つきのまま");

/* ================================================================== */
section("■3 1 枚の発注書で複数の現場分: 発注番号 + 現場名・数量で案件を決める");
const PL = await imp("lib/mgmt/purchase-lines.ts");
const poLine = (id, orderId, orderNumber, qty, extra = {}) => ({ id, name: "化学表 銀白", qty, unit: "枚", orderId, orderNumber, ...extra });
const dbPO = {
  suppliers: [{ id: "s1", name: "畳材料店" }, { id: "s2", name: "ほか" }],
  customers: [{ id: "c1", name: "田中 一郎" }, { id: "c2", name: "山本 花子" }],
  orders: [{ id: "o1", number: "O-2031-0001", customerId: "c1" }, { id: "o2", number: "O-2031-0002", customerId: "c2" }],
  purchaseOrders: [
    { id: "po1", number: "PO-2031-0005", supplierId: "s1", status: "sent", lines: [poLine("l1", "o1", "O-2031-0001", 6), poLine("l2", "o2", "O-2031-0002", 4), { id: "l3", name: "畳縁 浮", qty: 12, orderId: "o1", orderNumber: "O-2031-0001" }] },
  ],
};
const hit = (line) => PL.poOfInvoiceLine(dbPO, "s1", { poText: "PO-2031-0005", ...line });
eq(hit({ name: "畳縁 浮" }).poLine?.orderId, "o1", "品目が 1 行だけなら発注番号だけで案件が決まる");
eq(hit({ name: "化学表 銀白", siteText: "山本邸" }).poLine?.orderId, "o2", "同じ品目が 2 つの現場分 → 請求書の明細の現場名 (山本邸) で決める");
eq(hit({ name: "化学表 銀白", note: "田中様分" }).poLine?.orderId, "o1", "備考の「田中様」でも決まる");
eq(hit({ name: "化学表 銀白", qty: 4 }).poLine?.orderId, "o2", "現場名がなくても数量が違えば数量で決める");
eq(hit({ name: "化学表 銀白", siteText: "O-2031-0001" }).poLine?.orderId, "o1", "受注番号でも決まる");
const amb = hit({ name: "化学表 銀白" });
ok(!amb.poLine && amb.po?.id === "po1" && /2 つの現場分/.test(amb.problem ?? ""), "現場名も数量もなく決められないときは案件を決めずに要確認 (発注書は分かる)");
ok(/別の仕入先/.test(PL.poOfInvoiceLine(dbPO, "s2", { poText: "PO-2031-0005", name: "化学表" }).problem ?? ""), "ほかの仕入先の発注番号は要確認");

/* ================================================================== */
section("■4 請求書の発行のあとも納品日を変えられる (全社員)");
const SC = await imp("lib/db/schedule.ts");
eq(["scheduled", "in_progress", "completed", "invoiced", "paid"].map((status) => SC.handoverDatesEditable({ status })), [true, true, true, true, true], "施工完了・請求済・入金済の受注も日程を変えられる");
eq([SC.handoverDatesEditable({ status: "cancelled" }), SC.handoverDatesEditable({ status: "invoiced", deleted: { by: "u", at: "x", reason: "r" } })], [false, false], "取消・削除した受注は変えない");
eq(["invoiced", "paid", "scheduled"].map((status) => SC.salesSettledOrder({ status })), [true, true, false], "売上日は変わらないことを知らせる受注");

/* ================================================================== */
section("■5 請求書の畳のお手入れ方法");
const TC = await imp("lib/tatami-care.ts");
eq(TC.tatamiCareKindOf("畳表替え", "きずな"), "igusa", "い草の銘柄 → い草");
eq(TC.tatamiCareKindOf("畳新調", "美草 ラスティ"), "resin", "美草 → 樹脂");
eq(TC.tatamiCareKindOf("畳表替え", "気分爽快"), "resin", "気分爽快 → 樹脂");
eq(TC.tatamiCareKindOf("畳表替え", "さくら"), "resin", "さくら (見本の銘柄) → 樹脂");
eq(TC.tatamiCareKindOf("畳表替え", "ダイケン 清流"), "washi", "ダイケン → 和紙");
eq(TC.tatamiCareKindOf("畳表替え 銀白"), "washi", "銀白 (ダイケン) → 和紙");
eq(TC.tatamiCareKindOf("畳表替え", "化学表"), undefined, "化学表だけでは種類が分からない → 載せない");
eq([TC.tatamiCareKindOf("襖張替え", "鳥の子"), TC.tatamiCareKindOf("畳縁", "浮")], [undefined, undefined], "畳でない行・縁の行は見ない");
eq(TC.tatamiCareKinds([{ name: "畳表替え", spec: "ダイケン" }, { name: "畳裏返し" }, { name: "畳表替え", spec: "きずな" }]), ["igusa", "washi"], "い草 → 樹脂 → 和紙 の順・重ねない");
const settings = { enabled: true, texts: { ...TC.DEFAULT_TATAMI_CARE, resin: "" } };
eq(TC.tatamiCareNotes([{ name: "畳表替え", spec: "美草" }], settings), [], "文を空にした種類は載せない");
eq(TC.tatamiCareNotes([{ name: "畳表替え" }], { ...settings, enabled: false }), [], "載せない設定");
const notes = TC.tatamiCareNotes([{ name: "畳表替え" }], settings);
ok(notes.length === 1 && notes[0].label === "い草の畳" && /畳のカビは予防が一番/.test(notes[0].body) && /エタノール/.test(notes[0].body), "い草の畳の文 (見本)");
ok(/樹脂表（美草・気分爽快）/.test(TC.DEFAULT_TATAMI_CARE.resin) && /和紙表（ダイケン健やか表）/.test(TC.DEFAULT_TATAMI_CARE.washi), "樹脂・和紙の見本の見出し");
const DS = await imp("lib/doc-settings.ts");
const ds0 = DS.documentSettings({ stores, settings: [] });
ok(ds0.tatamiCare.enabled && ds0.tatamiCare.texts.igusa && ds0.tatamiCare.texts.resin && ds0.tatamiCare.texts.washi, "設定の既定: 載せる・3 種類の文");
const ds1 = DS.documentSettings({ stores, settings: [{ id: "documents", value: { tatamiCare: { enabled: false, texts: { washi: "和紙の見本の文" } } } }] });
eq([ds1.tatamiCare.enabled, ds1.tatamiCare.texts.washi, ds1.tatamiCare.texts.igusa === ds0.tatamiCare.texts.igusa], [false, "和紙の見本の文", true], "保存した文だけ置き換え・ほかは既定");
const ds2 = DS.documentSettings({ stores, settings: [{ id: "documents", value: { companyName: "一畳屋" } }] });
ok(ds2.tatamiCare.enabled && ds2.tatamiCare.texts.igusa === ds0.tatamiCare.texts.igusa, "以前の帳票の設定 (お手入れの項目なし) は既定の文");
const ds3 = DS.documentSettings({ stores, settings: [{ id: "documents", value: { tatamiCare: { enabled: true, texts: { igusa: "・ふだんのお掃除は、畳の目に沿って掃除機をかけるか、乾いた布でから拭きしてください。", resin: "人が直した樹脂の文", washi: "・ふだんのお掃除は、乾拭き。" } } } }] });
eq([ds3.tatamiCare.texts.igusa === ds0.tatamiCare.texts.igusa, ds3.tatamiCare.texts.resin, ds3.tatamiCare.texts.washi === ds0.tatamiCare.texts.washi], [true, "人が直した樹脂の文", true], "見本前の仮の文だけ差し替え・人が直した文はそのまま");

/* ================================================================== */
section("■7 入金済みの案件でもカードの控えを撮影できる (記録済みのカードの入金に付ける)");
const SL = await imp("lib/cashless/slip-link.ts");
const OPS = await imp("lib/cashless/ops.ts");
const staffK = { id: "u_k", name: "社員k", email: "k@example.test", role: "store_staff", storeId: "koshi", active: true };
const mkSlipDb = () => ({
  stores, users: [staffK], settings: [], auditLogs: [], changeNotices: [], schedule: [], receipts: [], cashbook: [],
  customers: [{ id: "c1", name: "架空 太郎", storeId: "koshi", type: "individual" }],
  orders: [{ id: "o1", number: "O-2031-0100", storeId: "koshi", customerId: "c1", status: "paid", total: 1195000, progressNotes: [], workerIds: [] }],
  invoices: [{ id: "i1", number: "INV-2031-0001", orderId: "o1", customerId: "c1", storeId: "koshi", status: "paid", total: 1195000, subtotal: 1086364, tax: 108636, paidAmount: 1195000, issueDate: "2031-03-01", dueDate: "2031-03-31" }],
  payments: [
    { id: "p_card", invoiceId: "i1", date: "2031-03-02", amount: 1075000, method: "card", memo: "領収書 R-2031-0001 (カード)", createdBy: "u_k", createdAt: "2031-03-02T00:00:00Z" },
    { id: "p_v", invoiceId: "i1", date: "2031-03-02", amount: 120000, method: "voucher", createdBy: "u_k", createdAt: "2031-03-02T00:00:00Z" },
  ],
});
let sdb = mkSlipDb();
eq(SL.slipLessCardPayments(sdb, ["i1"]).map((p) => p.id), ["p_card"], "控えの写真のないカードの入金 (商品券は対象外)");
eq(SL.cardSlipTarget(sdb, staffK, sdb.orders[0]), { invoiceId: "i1" }, "入金済みの請求書でも、控えのないカードの入金があれば撮影のボタンを出す (以前は出なかった)");
ok(/invoice=i1/.test(SL.cardSlipHref(sdb, staffK, sdb.orders[0], "/orders/o1") ?? ""), "受注の画面のボタンの行き先は請求書");
const slip = (o = {}) => ({ invoiceId: "i1", date: "2031-03-02", amount: 1075000, cardLast4: "1234", evidence: { id: "evd_t1", month: "2031-03", files: [{ name: "card-slip.jpg", key: "evidence/2031-03/evd_t1/card-slip.jpg", size: 10, sha256: "x", mime: "image/jpeg" }] }, ...o });
let r = OPS.recordCardSlip(sdb, "u_k", slip({ attachPaymentId: "p_card", amount: 1000 }), "2031-03-03T00:00:00Z");
ok(/違います/.test(r.error ?? ""), "金額が記録済みの入金と違えば断る");
r = OPS.recordCardSlip(sdb, "u_k", slip({ attachPaymentId: "p_card" }), "2031-03-03T00:00:00Z");
ok(!r.error && r.payment?.id === "p_card", "記録済みのカードの入金に控えを付ける");
eq([sdb.payments.length, sdb.invoices[0].paidAmount], [2, 1195000], "入金は増えない (二重の入金にならない)");
eq(SL.slipLessCardPayments(sdb, ["i1"]).length, 0, "控えを付けた入金は一覧から外れる");
eq(SL.cardSlipTarget(sdb, staffK, sdb.orders[0]), undefined, "すべて控えが付いた入金済みの案件にはボタンを出さない");
ok(sdb.auditLogs.some((l) => /控えの写真を付けました/.test(l.summary ?? "")), "変更履歴に残る");
r = OPS.recordCardSlip(sdb, "u_k", slip({ attachPaymentId: "p_card", evidence: { id: "evd_t2", month: "2031-03", files: slip().evidence.files } }), "2031-03-03T00:00:00Z");
ok(/もう控えが付いて/.test(r.error ?? ""), "同じ入金に 2 回は付けない");
// 入金の残っている請求書は今までどおり (新しい入金)
sdb = mkSlipDb();
sdb.invoices[0].status = "partially_paid";
sdb.invoices[0].paidAmount = 120000;
sdb.payments = sdb.payments.filter((p) => p.id !== "p_card");
eq(SL.cardSlipTarget(sdb, staffK, sdb.orders[0]), { invoiceId: "i1" }, "入金の残っている請求書");
r = OPS.recordCardSlip(sdb, "u_k", slip({ evidence: { id: "evd_t3", month: "2031-03", files: slip().evidence.files } }), "2031-03-03T00:00:00Z");
ok(!r.error && sdb.payments.length === 2 && sdb.invoices[0].paidAmount === 1195000, "控えから新しいカードの入金を記録 (今までどおり)");

console.log(`\n${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log("  ✗", f);
process.exit(fails.length ? 1 : 0);
