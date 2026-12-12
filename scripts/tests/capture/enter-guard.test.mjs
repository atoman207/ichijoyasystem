/**
 * 見積の手入力で Enter キーを押しても保存・確定しないことのテスト
 *   node scripts/tests/capture/enter-guard.test.mjs   (npm run test:capture)
 * お客様のご要望 2026-11-30「見積書を手入力で作成する際、Enter キーを複数回押しても保存・確定されないように。
 * 保存・確定ボタンを押した場合のみ確定する」。
 * 1. 判定 (src/components/ui/enter-guard.ts の blocksImplicitSubmit): 1 行の入力欄の Enter は止める・変換中・改行・ボタンは止めない
 * 2. 見積の作成・編集・売上確定・予定表の小さな画面の明細の修正のフォームに <NoEnterSubmit /> がある
 * 3. 現金出納帳の記帳・入金の登録 (お客様のご要望 2026-12-03「金額等の数値を入力する際に Enter キーを押すと記帳されてしまう。
 *    Enter キーでは記帳されないように」): 現金出納帳に記帳する・入金を記録するフォームに <NoEnterSubmit /> がある・金種表も Enter では記録しない
 * 5. 画面全体 (お客様のご要望 2026-12-13「■1」: 顧客情報の編集・メールの作成・そのほかの入力画面で Enter キーで確定しない):
 *    AppShell がどの保存のフォーム (method POST / action 関数) の Enter も止める。検索・絞り込み (GET) はそのまま。action のない保存のフォームには NoEnterSubmit
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src") } });
const { blocksImplicitSubmit, guardsFormSubmit } = await jiti.import(path.join(root, "src/components/ui/enter-guard.ts"));

let pass = 0;
const fails = [];
const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${msg}`);
  } else {
    fails.push(msg);
    console.log(`  ✗ ${msg}`);
  }
};

console.log("\n1. Enter キーの判定");
const enter = { key: "Enter", isComposing: false, keyCode: 13 };
const input = (type) => ({ tagName: "INPUT", type });
for (const t of ["text", "number", "date", "tel", "search", "email", "checkbox", "radio"]) ok(blocksImplicitSubmit(enter, input(t)), `入力欄 (type=${t}) の Enter は送信しない`);
ok(blocksImplicitSubmit(enter, { tagName: "input" }), "type のない入力欄 (= text) も止める");
ok(!blocksImplicitSubmit({ key: "Enter", isComposing: true, keyCode: 229 }, input("text")), "日本語の変換中の Enter (変換の確定) は触らない");
ok(!blocksImplicitSubmit({ key: "Enter", isComposing: false, keyCode: 229 }, input("text")), "変換の確定の Enter (Safari: isComposing なし・keyCode 229) も触らない");
ok(!blocksImplicitSubmit(enter, { tagName: "TEXTAREA" }), "複数行の欄 (施工内容・備考) の Enter は改行のまま");
ok(!blocksImplicitSubmit(enter, { tagName: "BUTTON", type: "submit" }), "保存・確定のボタンにフォーカスがあるときの Enter は「ボタンを押す」のまま");
for (const t of ["submit", "button", "reset", "image", "file"]) ok(!blocksImplicitSubmit(enter, input(t)), `input type=${t} は止めない`);
ok(!blocksImplicitSubmit(enter, { tagName: "SELECT" }), "選択の欄は触らない");
ok(!blocksImplicitSubmit({ key: "Tab" }, input("text")), "Enter 以外のキーは触らない");
ok(!blocksImplicitSubmit(enter, null), "対象のない Enter は触らない");

console.log("\n2. フォームに NoEnterSubmit がある");
const forms = [
  ["src/app/(app)/quotes/new/page.tsx", "<form action={createQuote}", "見積の作成 (手入力・撮影した見積書)"],
  ["src/app/(app)/quotes/[id]/edit/page.tsx", "<form action={updateQuote.bind(null, id)}", "見積の編集 (下書き・確定済みの変更)"],
  ["src/app/(app)/orders/[id]/sales/page.tsx", "<form action={saveSales.bind(null, o.id)}", "売上確定・請求書発行"],
  ["src/components/schedule/EventQuick.tsx", "<form action={quickAmendLines.bind(null, q.id)}", "予定表の小さな画面の明細の修正"],
];
for (const [file, open, label] of forms) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  const at = src.indexOf(open);
  const close = at < 0 ? -1 : src.indexOf("</form>", at);
  const body = at < 0 ? "" : src.slice(at, close);
  ok(at >= 0 && close > at, `${label}: フォームがある`);
  ok(body.includes("<NoEnterSubmit />"), `${label}: フォームの中に <NoEnterSubmit />`);
  ok(/import \{ NoEnterSubmit \} from "@\/components\/ui\/NoEnterSubmit";/.test(src), `${label}: NoEnterSubmit を読み込んでいる`);
}

console.log("\n3. 現金出納帳の記帳・入金の登録");
/** 開始タグの文字 open で始まるフォームの本文 (すべて) */
const bodiesOf = (src, open) => {
  const out = [];
  for (let at = src.indexOf(open); at >= 0; at = src.indexOf(open, at + 1)) out.push(src.slice(at, src.indexOf("</form>", at)));
  return out;
};
const cash = [
  ["src/app/(app)/cashbook/page.tsx", "<form action={createCashEntry}", "現金出納帳: 入金・出金の記帳と繰越の登録", 3],
  ["src/app/(app)/cashbook/page.tsx", "<form action={updateCashEntry.bind(null, editing.id)}", "現金出納帳: 記帳の修正", 1],
  ["src/app/(app)/cashbook/page.tsx", "<form action={cancelPayment.bind(null, c.sourceId)}", "現金出納帳: 訂正 (入金の取消し)", 1],
  ["src/components/finance/CashExpectedForm.tsx", "<form action={postCashReceipts}", "現金の入金予定の記帳 (内訳の金額を含む)", 1],
  ["src/components/finance/CashExtras.tsx", "<form action={confirmCashDeposits}", "以前の方法の現金の記帳", 1],
  ["src/components/finance/CashCountForm.tsx", "<form action={saveCashCount}", "金種表の記録", 1],
  ["src/app/(app)/invoices/[id]/page.tsx", "<form action={recordPayment.bind(null, inv.id)}", "請求書: 入金を登録", 1],
  ["src/app/(app)/invoices/[id]/page.tsx", "<form action={settlePayment.bind(null, p.id)}", "請求書: 決済会社からの入金の確認", 1],
  ["src/app/(app)/invoices/[id]/page.tsx", "<form action={cancelPayment.bind(null, p.id)}", "請求書: 入金の取消し", 1],
  ["src/components/features/CaseStatusCard.tsx", "<form action={recordCollection.bind(null, o.id)}", "受注: 納品時の集金・決済の記録", 1],
  ["src/components/finance/ReceiptForm.tsx", "<form action={issueReceipt}", "領収書の発行 (入金の記録を含む)", 1],
  ["src/components/finance/ReceiptsCard.tsx", "<form action={recordReceiptPayments.bind(null, r.id)}", "領収書の内訳で入金を記録", 1],
  ["src/components/finance/ReceiptsCard.tsx", "<form action={voidReceipt.bind(null, r.id)}", "領収書の取り消し", 1],
  ["src/components/finance/ReceiptEditForm.tsx", "<form action={reviseReceipt.bind(null, p.receiptId)}", "領収書の修正", 1],
  ["src/components/finance/SettleBulk.tsx", "<form action={settlePaymentsBulk}", "未収入金のまとめての消込 (銀行入金額)", 1],
  ["src/app/(app)/finance/page.tsx", "<form action={cancelSettlement.bind(null, b.id)}", "銀行への入金の記録の取り消し", 1],
  ["src/app/(app)/expenses/[id]/page.tsx", "<form action={markExpensePaid.bind(null, e.id)}", "経費の精算 (現金は出納帳に記帳)", 1],
  ["src/app/(app)/purchases/[id]/page.tsx", "<form action={markPurchasePaid.bind(null, p.id)}", "仕入の支払完了 (現金は出納帳に記帳)", 1],
];
for (const [file, open, label, count] of cash) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  const bodies = bodiesOf(src, open);
  ok(bodies.length === count, `${label}: フォームが ${count} つ (${bodies.length})`);
  ok(bodies.length > 0 && bodies.every((b) => b.indexOf("<NoEnterSubmit />") > 0), `${label}: どのフォームにも <NoEnterSubmit />`);
  // 押せない送信ボタンが「最初の送信ボタン」になるように、ほかの送信ボタンより前に置く
  ok(bodies.every((b) => b.search(/type="submit"/) < 0 || b.indexOf("<NoEnterSubmit />") < b.search(/type="submit"/)), `${label}: 送信のボタンより前にある`);
  ok(/import \{ NoEnterSubmit \} from "@\/components\/ui\/NoEnterSubmit";/.test(src), `${label}: NoEnterSubmit を読み込んでいる`);
}
// 現金出納帳の画面に、文字・数字の入力欄のあるフォームを足したら必ず付ける (店舗・月の絞り込み = GET は除く)
for (const file of ["src/app/(app)/cashbook/page.tsx", "src/app/(app)/cashbook/accounts/page.tsx", ...fs.readdirSync(path.join(root, "src/components/finance")).map((f) => `src/components/finance/${f}`)]) {
  if (!file.endsWith(".tsx")) continue;
  const src = fs.readFileSync(path.join(root, file), "utf8");
  const missing = bodiesOf(src, "<form ").filter((b) => /<(input|Input)\b(?![^>]*type="(hidden|radio|checkbox)")/.test(b.replace(/<input type="hidden"[^>]*>/g, "")) && !b.includes("<NoEnterSubmit />"));
  // 締め日・支払期限の設定 (BillingTermsCard) は記帳ではない
  if (file.endsWith("BillingTermsCard.tsx")) continue;
  ok(missing.length === 0, `${file.split("/").pop()}: 入力欄のあるフォームはどれも Enter で送信しない${missing.length ? ` — ${missing[0].slice(0, 60)}` : ""}`);
}
const count = fs.readFileSync(path.join(root, "src/components/finance/CashCountForm.tsx"), "utf8");
ok(count.includes("focusAt(e.shiftKey ? i - 1 : i + 1)"), "金種表: Enter で次の金種の欄へ・Shift + Enter で前へ (そのまま)");
ok(!/focusSubmit|data-count-submit|もう一度 Enter で記録/.test(count), "金種表: 最後の欄の Enter でも記録のボタンに移らない (Enter を続けて押しても記録しない)");
ok(count.includes("Enter キーでは記録しません"), "金種表: 説明の文も「Enter キーでは記録しません」");

console.log("\n4. 部品");
const comp = fs.readFileSync(path.join(root, "src/components/ui/NoEnterSubmit.tsx"), "utf8");
ok(comp.startsWith('"use client"'), "NoEnterSubmit はブラウザーで動く部品");
ok(comp.includes('closest("form")') && comp.includes("preventDefault") && comp.includes("removeEventListener"), "置いたフォームの Enter を止め、画面を閉じたら外す");

ok(/<button type="submit" disabled tabIndex=\{-1\} \/>/.test(comp) && /<span ref=\{ref\} hidden aria-hidden/.test(comp), "スクリプトが動く前も送信しない (先頭の押せない送信ボタン。画面には出ない・Tab でも移らない)");

console.log("\n5. 画面全体の保存のフォーム (お客様のご要望 2026-12-13「■1」)");
const form = (attrs) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null), hasAttribute: (k) => k in attrs });
ok(guardsFormSubmit(form({ method: "POST", action: "", enctype: "multipart/form-data" })), "サーバーの画面の保存のフォーム (Server Action = method POST) は Enter で送らない (顧客情報の編集など)");
ok(guardsFormSubmit(form({ action: "javascript:throw new Error('A React form was unexpectedly submitted.')" })), "画面で作った保存のフォーム (React の action 関数 = javascript:) も Enter で送らない");
ok(guardsFormSubmit(form({ method: "post", action: "/api/x" })), "method post (小文字) のフォームも止める");
ok(!guardsFormSubmit(form({ action: "/customers", method: "get", role: "search" })), "ヘッダーの検索 (GET) は Enter で検索できる");
ok(!guardsFormSubmit(form({ action: "/schedule" })), "一覧の絞り込み (method なし = GET) は Enter のまま");
ok(!guardsFormSubmit(form({})), "action のない画面のフォーム (onSubmit で動く検索など) は対象外 (保存のフォームは NoEnterSubmit を置く)");
ok(!guardsFormSubmit(form({ method: "POST", "data-enter-submit": "" })), "data-enter-submit を付けたフォームは Enter で送れる");
ok(!guardsFormSubmit(null), "フォームの外の入力欄は対象外");
const shell = fs.readFileSync(path.join(root, "src/components/layout/AppShell.tsx"), "utf8");
ok(/addEventListener\("keydown", onKey, true\)/.test(shell) && shell.includes("guardsFormSubmit(t?.form)") && shell.includes("blocksImplicitSubmit(e, t)"), "AppShell が画面全体で Enter の送信を止める (変換中・textarea・ボタンは今までどおり)");
ok(!/stopPropagation/.test(shell.slice(shell.indexOf("guardsFormSubmit(t?.form)") - 400, shell.indexOf("guardsFormSubmit(t?.form)") + 200)), "イベントそのものは止めない (部品の Enter の操作を邪魔しない)");
for (const [file, label] of [
  ["src/components/features/MailComposeForm.tsx", "メールの作成"],
  ["src/components/reception/ReceptionInput.tsx", "問合せ登録の文章の入力"],
  ["src/components/attachments/AttachmentGallery.tsx", "写真・資料のファイル名・メモの変更"],
  ["src/components/maps/MapDocUploader.tsx", "住宅地図の登録"],
  ["src/components/shared-tables/RowCard.tsx", "共有の表の行の編集 (スマートフォン)"],
  ["src/components/features/CaseCommsCard.tsx", "案件のやりとりの記録"],
  ["src/app/(app)/docs/send/page.tsx", "帳票の送信 (メール・LINE)"],
  ["src/components/fax/FaxSendForm.tsx", "FAX の送信"],
  ["src/components/attachments/AttachmentsPanel.tsx", "資料・写真のフォルダの作成・名前の変更・移動"],
]) {
  const src = fs.readFileSync(path.join(root, file), "utf8");
  ok(src.includes("<NoEnterSubmit />"), `${label}: Enter キーでは送らない (NoEnterSubmit)`);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
