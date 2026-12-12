/**
 * お客様のご連絡 2026-12-10 (現金出納帳・経費精算・チャットの通知) のテスト
 *   node scripts/tests/finance/expense-cash.test.mjs   (npm run test:finance)
 * 1. 経費の「現金で精算する店舗」: 現金の経費は精算した店舗の現金出納帳に出金として記帳・法人カード / 振込は記帳しない・
 *    精算は現金で精算する店舗の社員もできる・現金出納帳の画面からまとめて精算・記帳の削除で精算待ちに戻る・会計の仕訳と店番
 * 2. 金種表: 店舗を切り替えたら入力欄を作り直す (前の店舗の枚数を残さない)
 * 3. チャットの通知: チャンネルの初期設定も「すべて」・本人の設定はそのまま・この端末で通知を受け取る案内
 * データはこのファイルの中の架空の記録だけ (2025 年)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-expense-cash-test-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
fs.mkdirSync(path.join(work, "src"), { recursive: true });
fs.symlinkSync(path.join(root, "src/assets"), path.join(work, "src/assets"));
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "expense-cash-test-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  CHAT_DB_PATH: path.join(work, "chat.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  SESSION_SECRET: "test-secret-for-expense-cash",
  CRON_SECRET: "test-cron-expense-cash",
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
const src = (p) => fs.readFileSync(path.join(root, "src", p), "utf8");

let pass = 0;
const fails = [];
const ok = (cond, msg) => (cond ? (pass++, console.log("  ✓", msg)) : (fails.push(msg), console.log("  ✗", msg)));
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(b) ? msg : `${msg} (実際: ${JSON.stringify(a)} / 期待: ${JSON.stringify(b)})`);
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

const X = await imp("lib/expense-cash.ts");
const PERM = await imp("lib/auth/permissions.ts");
const A = await imp("lib/accounting.ts");
const MARKS = await imp("lib/cash-marks.ts");
const store = await imp("lib/db/store.ts");
await store.syncDb();
const EA = await imp("lib/actions/expenses.ts");
const CA = await imp("lib/actions/cashbook.ts");

/* ================================================================== */
section("1. 現金で精算する店舗 (expense-cash.ts)");
{
  eq(X.expenseCashStore({ paymentMethod: "cash", storeId: "s_a" }), "s_a", "現金・未設定 = 経費の店舗");
  eq(X.expenseCashStore({ paymentMethod: "cash", storeId: "s_a", cashStoreId: "s_b" }), "s_b", "現金・別の店舗で精算");
  eq([X.expenseCashStore({ paymentMethod: "card", storeId: "s_a", cashStoreId: "s_b" }), X.expenseCashStore({ paymentMethod: "transfer", storeId: "s_a" })], [undefined, undefined], "法人カード・振込は現金出納帳に記帳しない");
  eq([X.settlesElsewhere({ paymentMethod: "cash", storeId: "s_a", cashStoreId: "s_b" }), X.settlesElsewhere({ paymentMethod: "cash", storeId: "s_a", cashStoreId: "s_a" })], [true, false], "経費の店舗と別の店舗で精算するか");
  const stores = [{ id: "s_a" }, { id: "s_b" }, { id: "s_old", closedOn: "2030-01-01" }];
  eq([X.cashStoreFromForm("cash", "s_b", stores), X.cashStoreFromForm("cash", "s_old", stores), X.cashStoreFromForm("cash", "nope", stores), X.cashStoreFromForm("card", "s_b", stores)], ["s_b", undefined, undefined, undefined], "フォームの値: 使える店舗だけ・カードは持たない");
}

/* ================================================================== */
section("2. 登録 → 承認 → 精算した店舗の現金出納帳に記帳 (所属と別の店舗)");
const now = new Date().toISOString();
let A_ID = "";
let B_ID = "";
await store.mutate((x) => {
  const shops = x.stores.filter((s) => s.kind !== "hq" && !s.closedOn);
  A_ID = shops[0].id;
  B_ID = shops[1].id;
  const u = (id, role, storeId) => ({ id, name: `試験 ${id}`, email: `${id}@example.test`, role, storeId, active: true, createdAt: now, updatedAt: now });
  x.users.push(u("u_xc_admin", "admin", "hq"), u("u_xc_staff_a", "store_staff", A_ID), u("u_xc_mgr_a", "store_manager", A_ID), u("u_xc_staff_b", "store_staff", B_ID), u("u_xc_mgr_b", "store_manager", B_ID));
});
const db = () => store.getDb();
const user = (id) => db().users.find((x) => x.id === id);
{
  // A 店のスタッフが、B 店のレジから現金で精算する経費を登録
  let r = await act(user("u_xc_staff_a"), () => EA.createExpense(form({ date: "2025-04-02", paymentMethod: "cash", cashStoreId: B_ID, vendor: "架空ホームセンター", amount: 3300, account: "消耗品費", description: "養生テープ", intent: "submit" })));
  const e1 = db().expenses.find((e) => e.vendor === "架空ホームセンター");
  ok(e1 && !r.err, `登録して申請 (${r.msg ?? r.err})`);
  eq([e1?.storeId, e1?.cashStoreId, e1?.status], [A_ID, B_ID, "pending_approval"], "経費の店舗は所属 (A)・現金で精算する店舗は B");
  eq(X.cashExpensesFor(db(), B_ID).waiting.map((e) => e.id), [e1.id], "承認待ちのあいだは B 店の現金出納帳に「承認待ち」として出る");
  ok(![...X.cashExpensesFor(db(), A_ID).waiting, ...X.cashExpensesFor(db(), A_ID).ready].some((e) => e.id === e1.id), "A 店の現金出納帳には出ない");

  // 法人カードの経費 (現金出納帳に記帳しない)
  r = await act(user("u_xc_staff_a"), () => EA.createExpense(form({ date: "2025-04-02", paymentMethod: "card", cashStoreId: B_ID, vendor: "架空カード払い", amount: 5500, account: "消耗品費", intent: "submit" })));
  const card = db().expenses.find((e) => e.vendor === "架空カード払い");
  eq([card?.paymentMethod, card?.cashStoreId ?? null], ["card", null], "カードの経費は「現金で精算する店舗」を持たない");

  // 承認 (A 店の店長)
  await store.mutate((x) => {
    for (const e of x.expenses.filter((v) => v.submittedBy === "u_xc_staff_a")) {
      e.status = "approved";
      e.approvedBy = "u_xc_mgr_a";
      e.approvedAt = now;
    }
  });
  // サンプルデータにも B 店の承認済みの現金の経費があるので、このテストで登録した経費だけを見る (日付によってサンプルの経費が並ぶため)
  eq(X.cashExpensesFor(db(), B_ID).ready.filter((e) => e.submittedBy === "u_xc_staff_a").map((e) => e.id), [e1.id], "承認のあとは B 店の「現金で精算する経費」に精算待ちとして出る (カードの経費は出ない)");

  // 権限: B 店の社員・本部・管理者は精算できる / A 店のスタッフ (B 店にアクセスできない) はできない / カードは本部・管理者だけ
  eq([PERM.canSettleExpense(user("u_xc_staff_b"), e1), PERM.canSettleExpense(user("u_xc_staff_a"), e1), PERM.canSettleExpense(user("u_xc_admin"), e1)], [true, false, true], "現金の経費の精算: 精算する店舗の社員・管理者");
  eq([PERM.canSettleExpense(user("u_xc_staff_b"), card), PERM.canSettleExpense(user("u_xc_mgr_a"), card), PERM.canSettleExpense(user("u_xc_admin"), card)], [false, false, true], "法人カードの経費の精算は本部・管理者だけ");

  // A 店のスタッフが B 店の分を精算しようとしても断る
  r = await act(user("u_xc_staff_a"), () => CA && EA.settleCashExpenses(form({ storeId: B_ID, expenseId: [e1.id], paidAt: "2025-04-03", returnTo: `/cashbook?store=${B_ID}` })));
  ok(r.err && db().expenses.find((e) => e.id === e1.id).status === "approved", `ほかの店舗の社員は精算できない (${r.err})`);
  // 先の日付は断る
  r = await act(user("u_xc_staff_b"), () => EA.settleCashExpenses(form({ storeId: B_ID, expenseId: [e1.id], paidAt: "2099-01-01", returnTo: `/cashbook?store=${B_ID}` })));
  ok(r.err && /先の日付/.test(r.err), "精算日に先の日付は入れられない");
  // ほかの店舗の現金で精算する経費を、この店舗の画面から精算しようとしたら断る
  r = await act(user("u_xc_admin"), () => EA.settleCashExpenses(form({ storeId: A_ID, expenseId: [e1.id], paidAt: "2025-04-03", returnTo: `/cashbook?store=${A_ID}` })));
  ok(r.err && /この店舗の現金で精算する経費ではありません/.test(r.err), "精算する店舗が違う画面からは精算しない");

  // B 店のスタッフが現金出納帳の画面からまとめて精算
  r = await act(user("u_xc_staff_b"), () => EA.settleCashExpenses(form({ storeId: B_ID, expenseId: [e1.id], paidAt: "2025-04-03", returnTo: `/cashbook?store=${B_ID}` })));
  ok(r.msg && !r.err, `B 店で精算して記帳 (${r.msg ?? r.err})`);
  const line = db().cashEntries.find((c) => c.source === "expense" && c.sourceId === e1.id);
  eq([line?.storeId, line?.direction, line?.amount, line?.date, line?.account, line?.recordedBy], [B_ID, "out", 3300, "2025-04-03", "消耗品費", "u_xc_staff_b"], "B 店の現金出納帳に出金 1 行 (経費の内容のまま)");
  eq([db().expenses.find((e) => e.id === e1.id).status, db().expenses.find((e) => e.id === e1.id).paidAt], ["paid", "2025-04-03"], "経費は精算済み");
  ok(!db().cashEntries.some((c) => c.source === "expense" && c.storeId === A_ID && c.sourceId === e1.id), "A 店の現金出納帳には記帳しない");
  eq(MARKS.cashMarksOf(db())(line).burden, [A_ID], "店番 (費用を負担する店舗) は経費の店舗 (A) のまま");

  // 会計の仕訳: 精算の貸方 (現金) は B 店、借方 (未払金) は A 店
  const rows = A.buildJournal(db(), { from: "2025-04-01", to: "2025-04-30" }).filter((x) => x.ref === e1.number);
  const reimb = rows.find((x) => x.kind === "reimburse");
  const stName = (id) => db().stores.find((s) => s.id === id)?.name;
  eq([reimb?.credit.account, reimb?.credit.dept, reimb?.debit.dept], ["現金", stName(B_ID), stName(A_ID)], "会計: 経費の精算の現金は B 店の部門・未払金は A 店の部門");
  ok(A.buildJournal(db(), { from: "2025-04-01", to: "2025-04-30", storeId: B_ID }).some((x) => x.ref === e1.number && x.kind === "reimburse"), "B 店を選んだ出力にも精算の行が出る");
  ok(!A.buildJournal(db(), { from: "2025-04-01", to: "2025-04-30", storeId: B_ID }).some((x) => x.ref === e1.number && x.kind === "expense"), "経費の計上の行は A 店の出力だけ");

  // 精算の取り消し: 精算した本人が現金出納帳の行を削除 → 精算待ちに戻る
  eq([PERM.canEditCashEntry(user("u_xc_staff_b"), line), PERM.canEditCashEntry(user("u_xc_mgr_b"), line), PERM.canEditCashEntry(user("u_xc_staff_a"), line)], [true, true, false], "精算の行の削除: 精算した本人・その店舗の店長");
  r = await act(user("u_xc_staff_b"), () => CA.deleteCashEntry(line.id, form({ returnTo: `/cashbook?store=${B_ID}` })));
  ok(r.msg && /精算待ちに戻しました/.test(r.msg), `記帳を削除 (${r.msg ?? r.err})`);
  const back = db().expenses.find((e) => e.id === e1.id);
  eq([back.status, back.paidAt ?? null, db().cashEntries.some((c) => c.sourceId === e1.id)], ["approved", null, false], "経費は精算待ちに戻り、もう一度精算できる");
  ok(X.cashExpensesFor(db(), B_ID).ready.some((e) => e.id === e1.id), "B 店の「現金で精算する経費」に戻る");

  // 経費の画面からも精算できる (B 店の店長)
  r = await act(user("u_xc_mgr_b"), () => EA.markExpensePaid(e1.id, form({ paidAt: "2025-04-04" })));
  ok(r.msg && r.msg.includes("現金出納帳に出金として記帳しました"), `経費の画面から精算 (${r.msg ?? r.err})`);
  eq(db().cashEntries.filter((c) => c.sourceId === e1.id).map((c) => [c.storeId, c.date]), [[B_ID, "2025-04-04"]], "B 店の現金出納帳に 1 行だけ");

  // 法人カードの経費は精算しても現金出納帳に記帳しない
  r = await act(user("u_xc_admin"), () => EA.markExpensePaid(card.id, form({ paidAt: "2025-04-04" })));
  ok(r.msg && !db().cashEntries.some((c) => c.sourceId === card.id), "法人カードの経費は現金出納帳に記帳しない");
}

/* ================================================================== */
section("3. 経費の修正で支払方法・精算する店舗を変える");
{
  let r = await act(user("u_xc_staff_a"), () => EA.createExpense(form({ date: "2025-04-05", paymentMethod: "cash", vendor: "架空文具店", amount: 1100, account: "事務用品費", intent: "draft" })));
  const e = db().expenses.find((x) => x.vendor === "架空文具店");
  eq(e?.cashStoreId, A_ID, "選ばなければ経費の店舗 (所属) で精算");
  r = await act(user("u_xc_staff_a"), () => EA.updateExpense(e.id, form({ date: "2025-04-05", paymentMethod: "cash", cashStoreId: B_ID, vendor: "架空文具店", amount: 1100, account: "事務用品費", intent: "save" })));
  const log = db().auditLogs.filter((l) => l.entityId === e.id).at(-1);
  ok(r.msg && db().expenses.find((x) => x.id === e.id).cashStoreId === B_ID && log.changes.some((c) => c.field === "cashStoreId"), "精算する店舗を変えると変更履歴に残す");
  r = await act(user("u_xc_staff_a"), () => EA.updateExpense(e.id, form({ date: "2025-04-05", paymentMethod: "card", cashStoreId: B_ID, vendor: "架空文具店", amount: 1100, account: "事務用品費", intent: "save" })));
  ok(r.msg && db().expenses.find((x) => x.id === e.id).cashStoreId === undefined, "カードに変えたら精算する店舗を外す");
}

/* ================================================================== */
section("4. 画面: 経費の登録・現金出納帳・金種表");
{
  const newPage = src("app/(app)/expenses/new/page.tsx");
  const fields = src("components/features/ExpenseMethodFields.tsx");
  ok(newPage.includes("ExpenseMethodFields") && fields.includes('name="cashStoreId"') && fields.includes('method === "cash"'), "経費の登録: 支払方法が現金のときだけ「現金で精算する店舗」を選ぶ");
  ok(src("app/(app)/expenses/[id]/edit/page.tsx").includes("ExpenseMethodFields"), "経費の修正の画面も同じ欄");
  const extras = src("components/finance/CashExtras.tsx");
  ok(extras.includes("settleCashExpenses") && extras.includes("cashExpensesFor") && extras.includes("<NoEnterSubmit />"), "現金出納帳の「現金で精算する経費」(Enter キーでは記帳しない)");
  ok(/<CashCountForm key=\{storeId\}/.test(extras), "金種表: 店舗が変わったら入力欄を作り直す (前の店舗の枚数を残さない)");
  ok(/<div key=\{storeId\}>/.test(src("app/(app)/cashbook/page.tsx")), "現金出納帳の画面の欄は店舗ごとに作り直す");
}

/* ================================================================== */
section("5. チャットの通知の初期設定");
{
  const R = await imp("lib/chat/repo.ts");
  eq([R.defaultNotify({ kind: "all" }), R.defaultNotify({ kind: "store" }), R.defaultNotify({ kind: "custom" }), R.defaultNotify({ kind: "dm" })], ["all", "all", "all", "all"], "チャンネルも DM も初期設定は「すべて」");
  eq(R.notifyFor("u_xc_staff_a", { id: "store:x", kind: "store" }, new Map()), "all", "設定していない社員は「すべて」");
  R.setChannelNotify("u_xc_staff_b", "all", "priority");
  eq(R.notifyFor("u_xc_staff_b", { id: "all", kind: "all" }), "priority", "本人が「自分あてだけ」にしたチャンネルはそのまま");
  eq(R.prefsOf("u_xc_staff_a"), { sound: true, push: true }, "通知音・プッシュ通知は初期設定でオン");
  const shell = src("components/layout/AppShell.tsx");
  const prompt = src("components/chat/PushPrompt.tsx");
  ok(shell.includes("<PushPrompt pushOn={chat.prefs.push} />"), "ログインした画面に「この端末で通知を受け取る」の案内");
  ok(prompt.includes("pushDeviceOff()") && prompt.includes('Notification.permission === "granted"') && prompt.includes("enablePush"), "案内: 許可済みの端末は自動で登録・この端末で受け取らないを選んだ端末には出さない");
  ok(src("components/chat/client.ts").includes("setPushDeviceOff(true)"), "「この端末では受け取らない」を覚える");
}

console.log(`\n${pass} 件 OK / ${fails.length} 件 NG`);
fs.rmSync(work, { recursive: true, force: true });
if (fails.length) {
  console.log("NG:\n- " + fails.join("\n- "));
  process.exit(1);
}
