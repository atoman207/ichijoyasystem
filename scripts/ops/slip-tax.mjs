#!/usr/bin/env node
/**
 * 移行した過去の売上の消費税の直し (開発担当用。お客様のご連絡 2026-12-03「■9」)。
 * コンパスの最終の売上明細の CSV を読み、伝票を分けて /api/cron/data-fix?task=slip-tax に送る (CRON_SECRET)。
 *
 *   node scripts/ops/slip-tax.mjs --base http://127.0.0.1:3000 --new 売上明細.CSV [--csv 一覧.csv] [--apply]
 *
 * --apply がなければ確認だけ (書き込まない)。--csv = 一覧を CSV に書く。CRON_SECRET は環境変数で渡す
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const base = (opt("--base") ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const secret = (process.env.CRON_SECRET ?? "").trim();
if (!secret || !opt("--new")) {
  console.error("使い方: CRON_SECRET=… node scripts/ops/slip-tax.mjs --new <最終の CSV> [--csv 一覧.csv] [--apply]");
  process.exit(2);
}
const CHUNK = 5000;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") } });
const { parseSalesCsv } = await jiti.import(path.join(root, "src/lib/sales-ledger.ts"));
const { slips, skipped } = parseSalesCsv(new TextDecoder("shift_jis").decode(fs.readFileSync(opt("--new"))));
console.log(`伝票 ${slips.length} 枚 (読めない行 ${skipped.length})`);

const call = async (list, query) => {
  const res = await fetch(`${base}/api/cron/data-fix?task=slip-tax${query}`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ slips: list }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 500)}`);
  return text;
};
const total = { rows: 0, net: 0, same: 0, undecided: 0, ledger: 0, missing: 0, leftCount: 0, written: 0, writtenNet: 0 };
const years = {};
const left = [];
let csv = "";
for (let i = 0; i < slips.length; i += CHUNK) {
  const list = slips.slice(i, i + CHUNK);
  if (opt("--csv")) {
    const t = (await call(list, "&csv=1")).replace(/^\uFEFF/, "");
    csv += csv ? t.slice(t.indexOf("\r\n") + 2) : t;
  }
  const r = JSON.parse(await call(list, ""));
  for (const k of ["rows", "net", "same", "undecided", "ledger", "missing", "leftCount"]) total[k] += r[k];
  left.push(...r.left);
  for (const [y, v] of Object.entries(r.years)) {
    const e = (years[y] ??= { n: 0, net: 0 });
    e.n += v.n;
    e.net += v.net;
  }
  if (!args.includes("--apply") || !r.rows) continue;
  for (let n = 0; n < 20; n++) {
    const a = JSON.parse(await call(list, "&apply=1&limit=2000"));
    if (!a.applied) break;
    total.written += a.result.orders;
    total.writtenNet += a.result.net;
    console.log(`  ${i + 1}〜: ${a.result.orders} 件を修正 (残り ${a.result.rest})`);
    if (!a.result.rest) break;
  }
}
if (opt("--csv")) fs.writeFileSync(opt("--csv"), `\uFEFF${csv}`);
console.table(years);
console.log(JSON.stringify({ ...total, left }, null, 1));
