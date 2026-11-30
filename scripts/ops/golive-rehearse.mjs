#!/usr/bin/env node
/**
 * 12/1 の本番の開始の予行 (本番のデータベースで書いて照合し、最後にすべて取り消す。本番は変わらない)
 * ------------------------------------------------------------
 *   node scripts/ops/golive-rehearse.mjs --plan <carryover-plan.json> [--out <出力先>]
 *
 * 1 つのトランザクションで、
 *   1. 11/23 の誤った予定表の取込の取り消し (revert-prod-sheet-import.mjs の runRevert)
 *   2. 試験期間のデータの引き継ぎ (testweek-carryover.mjs の runApply。突き合わせ → 書き込み → 読み直して照合)
 * を続けて行い、最後に rollback する。JSON の写しでの予行では分からない、本番のデータベースの表・列・型・制約の問題を前もって見つける。
 * ファイル (写真・資料) は写さない (書き込み先に同じ名前のファイルがないことだけ確かめる)
 */
import path from "node:path";
import { pgTarget, runApply } from "./testweek-carryover.mjs";
import { runRevert } from "./revert-prod-sheet-import.mjs";

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) a[argv[i].slice(2)] = argv[++i];
  return a;
}

const a = parseArgs(process.argv.slice(2));
if (!a.plan) {
  console.error("--plan <carryover-plan.json> を指定してください");
  process.exit(2);
}
const out = a.out ?? path.join(path.dirname(a.plan), "rehearse");
const target = await pgTarget();
let ok = false;
try {
  console.log("1. 取込の取り消し (予行)");
  const rv = await runRevert({ sharedTarget: target, rehearse: true, out });
  if (!rv.ok) throw new Error(`取り消しで止まりました: ${rv.error}`);
  console.log("2. 引き継ぎ (予行)");
  const ap = await runApply({ sharedTarget: target, mode: "apply", plan: a.plan });
  if (!ap.ok) throw new Error(`引き継ぎで止まりました (${ap.conflicts?.length ?? 0} 件)`);
  ok = true;
  console.log("予行: 取り消し → 引き継ぎ → 照合まで通りました。取り消します (本番は変わりません)");
} catch (e) {
  console.error(`予行で問題: ${e.message}`);
} finally {
  await target.finish(false).catch(() => {});
}
process.exit(ok ? 0 : 1);
