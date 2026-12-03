#!/usr/bin/env node
/**
 * コンパスの最終の売上明細 (2026-11-30 まで) を、動いているサーバーに取り込む (開発担当用。お客様のご連絡 2026-12-03)。
 * 2 つの CSV を読み、取り込んでいない伝票と内容の変わった伝票だけを /api/cron/data-fix?task=sales-cutover に送る (CRON_SECRET)。
 *
 *   node scripts/ops/sales-cutover.mjs --base http://127.0.0.1:3000 --new 売上明細.CSV --old "2026.11.13 11時時点.CSV" \
 *     [--map map.json] [--csv 一覧.csv] [--apply]
 *
 * --map = { "stores": { 伝票№: 店舗 }, "customers": { 得意先コード: お客様の ID } } (人が確かめたもの。リポジトリに置かない)
 * --csv = 一覧を CSV に書く。--apply がなければ確認だけ (書き込まない)。CRON_SECRET は環境変数で渡す
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const base = (opt("--base") ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const secret = (process.env.CRON_SECRET ?? "").trim();
if (!secret || !opt("--new") || !opt("--old")) {
  console.error("使い方: CRON_SECRET=… node scripts/ops/sales-cutover.mjs --new <最終の CSV> --old <以前の CSV> [--map map.json] [--csv 一覧.csv] [--apply]");
  process.exit(2);
}
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") } });
const { parseSalesCsv } = await jiti.import(path.join(root, "src/lib/sales-ledger.ts"));
const read = (f) => parseSalesCsv(new TextDecoder("shift_jis").decode(fs.readFileSync(f)));
const now = read(opt("--new"));
const old = read(opt("--old"));
const before = new Map(old.slips.map((s) => [s.no, s]));
const slips = now.slips.filter((s) => before.get(s.no)?.fingerprint !== s.fingerprint);
const previous = slips.map((s) => before.get(s.no)).filter(Boolean);
const map = opt("--map") ? JSON.parse(fs.readFileSync(opt("--map"), "utf8")) : {};
console.log(`最終の CSV: 伝票 ${now.slips.length} 枚 (読めない行 ${now.skipped.length}) / 以前の CSV: ${old.slips.length} 枚 / 送る伝票 ${slips.length} 枚 (内容の変わったもの ${previous.length})`);

const call = async (query) => {
  const res = await fetch(`${base}/api/cron/data-fix?task=sales-cutover${query}`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ slips, previous, ...map }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 500)}`);
  return text;
};
if (opt("--csv")) {
  fs.writeFileSync(opt("--csv"), await call("&csv=1"));
  console.log(`一覧: ${opt("--csv")}`);
}
console.log(JSON.stringify(JSON.parse(await call(args.includes("--apply") ? "&apply=1" : "")), null, 1));
