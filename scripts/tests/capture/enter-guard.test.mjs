/**
 * 見積の手入力で Enter キーを押しても保存・確定しないことのテスト
 *   node scripts/tests/capture/enter-guard.test.mjs   (npm run test:capture)
 * お客様のご要望 2026-11-30「見積書を手入力で作成する際、Enter キーを複数回押しても保存・確定されないように。
 * 保存・確定ボタンを押した場合のみ確定する」。
 * 1. 判定 (src/components/ui/enter-guard.ts の blocksImplicitSubmit): 1 行の入力欄の Enter は止める・変換中・改行・ボタンは止めない
 * 2. 見積の作成・編集・売上確定・予定表の小さな画面の明細の修正のフォームに <NoEnterSubmit /> がある
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src") } });
const { blocksImplicitSubmit } = await jiti.import(path.join(root, "src/components/ui/enter-guard.ts"));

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
const comp = fs.readFileSync(path.join(root, "src/components/ui/NoEnterSubmit.tsx"), "utf8");
ok(comp.startsWith('"use client"'), "NoEnterSubmit はブラウザーで動く部品");
ok(comp.includes('closest("form")') && comp.includes("preventDefault") && comp.includes("removeEventListener"), "置いたフォームの Enter を止め、画面を閉じたら外す");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
