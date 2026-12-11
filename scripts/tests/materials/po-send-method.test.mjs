// 実行: npm run test:materials (または node scripts/tests/materials/po-send-method.test.mjs)
// 仕入先ごとの発注書の送り方 (FAX 連携の第 1 段階「仕入先ごとの送り方 (FAX／メール／両方) の登録」) と、送れなかった発注書の赤の表示
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-po-send-method-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "po-send-method-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-po-send-method",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_MAPS_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|FAX_)/.test(k)) delete process.env[k];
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
    return { msg: null, err: null, url: null };
  } catch (e) {
    if (e && typeof e.digest === "string" && e.digest.startsWith("NEXT_REDIRECT")) {
      const u = new URL(e.url, "http://test.local");
      return { msg: u.searchParams.get("msg"), err: u.searchParams.get("err"), url: u.pathname };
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
const M = await imp("lib/po-send-method.ts");
const P = await imp("lib/material-orders/plan.ts");
const R = await imp("lib/actions/order-rules.ts");
const db = () => store.getDb();
const now = new Date().toISOString();
const manager = db().users.find((u) => u.active && u.role === "store_manager");
const staff = db().users.find((u) => u.active && u.role === "store_staff");
const admin = db().users.find((u) => u.active && u.role === "admin");
await store.mutate((x) => {
  x.suppliers.push({ id: "sup_sm_fax", name: "架空 FAX商店", kind: "supplier", fax: "0961112222", email: "fax@example.invalid", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_sm_mail", name: "架空 メール商会", kind: "supplier", email: "mail@example.invalid", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_sm_line", name: "架空 建具", kind: "partner", lineId: "U0123456789abcdef0123456789abcdef", active: true, createdAt: now, updatedAt: now });
  x.suppliers.push({ id: "sup_sm_none", name: "架空 未登録", kind: "supplier", active: true, createdAt: now, updatedAt: now });
});
const sup = (id) => db().suppliers.find((s) => s.id === id);

section("登録がないときは仕入先の登録から推定 (FAX が中心)");
{
  eq(M.sendMethodOf(db(), sup("sup_sm_fax")), { via: "fax", source: "auto" }, "FAX とメールの両方がある仕入先は FAX");
  eq(M.sendMethodOf(db(), sup("sup_sm_mail")), { via: "mail", source: "auto" }, "メールだけの仕入先はメール");
  eq(M.sendMethodOf(db(), sup("sup_sm_line")), { via: "line", source: "auto" }, "LINE だけの仕入先は LINE");
  eq(M.sendMethodOf(db(), sup("sup_sm_none")), undefined, "どれもない仕入先は未設定");
  eq(M.sendMethodOf(db(), sup("sup_sm_none"), { hasLine: true })?.via, "line", "LINE グループをひも付けた仕入先は LINE");
  eq(M.sendMethodOf(db(), undefined), undefined, "仕入先がなければ未設定");
}

section("送信の欄の並びと、足りない連絡先");
{
  eq(M.channelOrder("mail"), ["mail", "fax", "line"], "メールの仕入先はメールの欄が先");
  eq(M.channelOrder("fax_mail"), ["fax", "mail", "line"], "両方の仕入先は FAX → メール");
  eq(M.channelOrder("line"), ["line", "fax", "mail"], "LINE の仕入先は LINE の欄が先");
  eq(M.channelOrder(undefined), ["fax", "mail", "line"], "未設定は FAX → メール → LINE");
  eq(M.sendMethodProblems("fax_mail", sup("sup_sm_mail")), ["FAX 番号が未登録です"], "両方なのに FAX 番号がなければ知らせる");
  eq(M.sendMethodProblems("line", sup("sup_sm_fax")), ["LINE が未登録です (発注のトークの連携番号で登録)"], "LINE なのに LINE がなければ知らせる");
  eq(M.sendMethodProblems("line", sup("sup_sm_fax"), true), [], "ひも付けた LINE グループがあれば LINE で送れる");
  eq(M.sendMethodProblems("fax", sup("sup_sm_fax")), [], "FAX 番号があれば問題なし");
}

section("仕入先の画面で送り方を保存する (店長・本部・管理者)");
{
  const denied = await act(staff, () => R.saveSupplierSendMethod(form({ supplierId: "sup_sm_fax", via: "mail", returnTo: "/suppliers/sup_sm_fax" })));
  ok(Boolean(denied.err) && !M.readSendMethods(db()).sup_sm_fax, "店舗スタッフは変えられない");
  const r = await act(manager, () => R.saveSupplierSendMethod(form({ supplierId: "sup_sm_fax", via: "fax_mail", returnTo: "/suppliers/sup_sm_fax#send-method" })));
  ok(r.msg?.includes("保存しました") && r.url === "/suppliers/sup_sm_fax", "店長は保存でき、仕入先の画面に戻る");
  eq(M.sendMethodOf(db(), sup("sup_sm_fax")), { via: "fax_mail", source: "set" }, "登録した送り方が推定より優先");
  eq(M.readSendMethods(db()).sup_sm_fax.by, manager.id, "登録した社員を残す");
  const log = db().auditLogs.find((l) => l.entity === "supplier" && l.entityId === "sup_sm_fax" && l.changes?.some((c) => c.field === "poSendVia"));
  eq(log?.changes?.find((c) => c.field === "poSendVia"), { field: "poSendVia", before: "自動 (登録から推定: FAX)", after: "FAX とメールの両方" }, "仕入先の変更履歴に前後を残す");
  const same = await act(manager, () => R.saveSupplierSendMethod(form({ supplierId: "sup_sm_fax", via: "fax_mail" })));
  ok(same.msg?.includes("変更はありません"), "同じ内容なら変えない");
  const bad = await act(manager, () => R.saveSupplierSendMethod(form({ supplierId: "sup_sm_fax", via: "telepathy" })));
  ok(Boolean(bad.err) && M.readSendMethods(db()).sup_sm_fax.via === "fax_mail", "知らない送り方は断る");
  const unknownSup = await act(manager, () => R.saveSupplierSendMethod(form({ supplierId: "sup_nothing", via: "fax" })));
  ok(Boolean(unknownSup.err), "ない仕入先は断る");
  const off = await act(manager, () => R.saveSupplierSendMethod(form({ supplierId: "sup_sm_fax", via: "" })));
  ok(off.msg?.includes("保存しました") && !M.readSendMethods(db()).sup_sm_fax, "「自動」を選ぶと登録を外して推定に戻る");
}

section("一覧でまとめて保存する");
{
  const r = await act(admin, () => R.saveSupplierSendMethods(form({ ids: "sup_sm_fax,sup_sm_mail,sup_sm_none", "via:sup_sm_fax": "", "via:sup_sm_mail": "fax_mail", "via:sup_sm_none": "line", returnTo: "/material-orders/settings?tab=send" })));
  ok(r.msg?.includes("2 社"), "変わった 2 社だけ保存したと知らせる");
  const m = M.readSendMethods(db());
  eq([m.sup_sm_fax?.via, m.sup_sm_mail?.via, m.sup_sm_none?.via], [undefined, "fax_mail", "line"], "選んだ送り方を保存");
  eq(M.sendMethodProblems(M.sendMethodOf(db(), sup("sup_sm_none"))?.via, sup("sup_sm_none")), ["LINE が未登録です (発注のトークの連携番号で登録)"], "LINE にした未登録の仕入先は LINE の登録を促す");
  const bad = await act(admin, () => R.saveSupplierSendMethods(form({ ids: "sup_sm_mail", "via:sup_sm_mail": "pigeon" })));
  ok(Boolean(bad.err) && M.readSendMethods(db()).sup_sm_mail.via === "fax_mail", "知らない送り方があれば何も変えない");
  const denied = await act(staff, () => R.saveSupplierSendMethods(form({ ids: "sup_sm_mail", "via:sup_sm_mail": "mail" })));
  ok(Boolean(denied.err), "店舗スタッフは一覧でも変えられない");
}

section("送れなかった発注書 (最後の送信が失敗・届いたか不明)");
{
  const po = { id: "po_t1", status: "issued", version: 2 };
  const fx = (status, at, poVersion = 2) => ({ purchaseOrderId: "po_t1", direction: "outbound", status, at, poVersion });
  const dl = (status, createdAt) => ({ relatedType: "purchase_order", relatedId: "po_t1", status, createdAt });
  eq(M.poSendTrouble(po, [], []), undefined, "送信の操作がなければ印なし");
  eq(M.poSendTrouble(po, [fx("failed", "2026-12-11T01:00:00Z")], []), "failed", "FAX が失敗 = 送れませんでした");
  eq(M.poSendTrouble(po, [fx("unknown", "2026-12-11T01:00:00Z")], []), "unknown", "届いたか不明 = 確認が必要");
  eq(M.poSendTrouble(po, [fx("sending", "2026-12-11T01:00:00Z")], []), undefined, "送信中は印なし");
  eq(M.poSendTrouble(po, [fx("failed", "2026-12-11T01:00:00Z", 1)], []), undefined, "訂正の前の版の失敗は数えない");
  eq(M.poSendTrouble(po, [fx("failed", "2026-12-11T01:00:00Z")], [dl("failed", "2026-12-11T02:00:00Z")]), "failed", "メール・LINE の失敗も");
  eq(M.poSendTrouble(po, [fx("failed", "2026-12-11T01:00:00Z")], [dl("skipped", "2026-12-11T02:00:00Z")]), "failed", "設定がなくて送らなかったのも送れなかった");
  eq(M.poSendTrouble({ ...po, status: "sent" }, [fx("failed", "2026-12-11T01:00:00Z")], []), undefined, "別の方法で送れた発注書 (送信済み) は印なし");
  eq(M.poSendTrouble(po, [fx("queued", "2026-12-11T03:00:00Z")], [dl("failed", "2026-12-11T02:00:00Z")]), undefined, "失敗のあとに送り直していれば印なし");
  eq(M.poSendTrouble(po, [], [{ ...dl("failed", "2026-12-11T02:00:00Z"), relatedId: "po_other" }]), undefined, "ほかの発注書の失敗は数えない");
}

section("材料発注の行の発注書に、送れなかった印");
{
  const mk = (id, status) => ({ id, number: `PO-2031-${id}`, status, version: 1, supplierId: "sup_sm_fax", storeId: staff.storeId, issuedOn: "2026-12-11", lines: [{ id: "l1", name: "襖紙", qty: 1, unit: "本", materialKey: `key_${id}` }], orderIds: [], createdBy: staff.id, createdAt: now, updatedAt: now });
  const idx = P.materialPoIndex({
    purchaseOrders: [mk("a", "issued"), mk("b", "issued"), mk("c", "cancelled")],
    faxMessages: [{ purchaseOrderId: "a", direction: "outbound", status: "failed", at: now, poVersion: 1 }],
    deliveries: [],
  });
  eq(idx.get("key_a"), [{ id: "a", number: "PO-2031-a", status: "issued", trouble: "failed" }], "送れなかった発注書に trouble");
  eq(idx.get("key_b"), [{ id: "b", number: "PO-2031-b", status: "issued" }], "送っていない発注書は印なし");
  eq(idx.get("key_c"), undefined, "取り消した発注書は出さない");
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
