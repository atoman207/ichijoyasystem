#!/usr/bin/env node
/**
 * 試験期間のデータの引き継ぎのあと、本番のデータベースがテスト用のデータベース (期間の終わり) と同じになったかを確かめる (読むだけ)
 * ------------------------------------------------------------
 *   node scripts/ops/testweek-verify.mjs --test <testweek-db.json | testweek-final-*.tar.gz> [--target json:<file>] [--out <出力先>]
 *
 * お客様のご要望 (2026-11-30「データの引き継ぎ前後で、登録件数や売上・請求・入金金額、予定表などに相違がないことについても、ご確認を」)。
 * 1. 表ごとに すべての行 (ID と中身。引き継ぎの道具と同じ比べ方 canonRow) を比べる
 * 2. 業務の数字 (件数・受注金額・請求・入金・領収書・予定表の件数 (月ごと)) を並べる
 * 違ってよいもの (本番にだけあるもの・引き継がないもの) は理由を付けて分ける:
 *   - 引き継がない設定 (サーバーの動きの記録・引き継ぎの判断 = carryover.ts の RUNTIME_SETTINGS)
 *   - 社員の行のうち引き継がない項目 (USER_FIELDS 以外。試験期間はアカウントの変更を止めていた)
 *   - 本番にだけある行で、期間中に本番の側で登録したもの (--prod-only <表:ID の前方一致,...>。例: 11/24 の畳原価の材料の取込)
 *   - 試験期間の終わり (--since-prod。既定 12/1 0:00) より後に本番で登録・変更した行 (お知らせ・パスワードの変更など)
 *   - 自動で入れる項目だけの違い (carryover.ts の DERIVED_FIELDS = 郵便番号。本番でも /api/cron/data-fix?task=postal-codes で入れる)
 * 結果は表ごとの一致・違いの数と、違いの例。違い (理由のないもの) が 0 なら終了コード 0
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TABLES } from "../../src/lib/db/schema.ts";
import { DERIVED_FIELDS, RUNTIME_SETTINGS, USER_FIELDS, canonField, canonRow } from "../../src/lib/carryover.ts";
import { pgTarget, jsonTarget } from "./testweek-carryover.mjs";

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (["--json", "--quiet"].includes(s)) a[s.slice(2)] = true;
    else if (s.startsWith("--")) a[s.slice(2)] = argv[++i];
  }
  return a;
}

function readTest(file) {
  if (/\.tar\.gz$|\.tgz$/.test(file)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-verify-"));
    try {
      execFileSync("tar", ["-xzf", file, "-C", dir, "testweek-db.json"]);
      return JSON.parse(fs.readFileSync(path.join(dir, "testweek-db.json"), "utf8"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const yen = (n) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const sum = (rows, f) => rows.reduce((n, r) => n + (Number(f(r)) || 0), 0);
const month = (d) => String(d ?? "").slice(0, 7);

/** 業務の数字 (画面・お客様に見せる単位で) */
export function figures(db, monthsWanted) {
  const live = (rows) => rows.filter((r) => !r.deleted);
  const inq = (db.inquiries ?? []).filter((i) => !i.deleted);
  const orders = live(db.orders ?? []).filter((o) => o.status !== "cancelled");
  const invoices = (db.invoices ?? []).filter((i) => i.status !== "void");
  const receipts = (db.receipts ?? []).filter((r) => r.status !== "void");
  const ev = db.schedule ?? [];
  const out = [
    ["お客様", `${(db.customers ?? []).length} 件`],
    ["問い合わせ (削除済みを除く)", `${inq.length} 件`],
    ["見積 (削除済みを除く)", `${live(db.quotes ?? []).length} 件 / ${yen(sum(live(db.quotes ?? []), (q) => q.total))}`],
    ["受注 (取消・削除を除く)", `${orders.length} 件 / ${yen(sum(orders, (o) => o.total))}`],
    ["受注のうち 2026 年度 (11/23 以降の登録)", `${orders.filter((o) => (o.createdAt ?? "") >= "2026-11-22T15:00").length} 件 / ${yen(sum(orders.filter((o) => (o.createdAt ?? "") >= "2026-11-22T15:00"), (o) => o.total))}`],
    ["請求書 (無効を除く)", `${invoices.length} 件 / 請求 ${yen(sum(invoices, (i) => i.total))} / 入金済み ${yen(sum(invoices, (i) => i.paidAmount))}`],
    ["入金", `${(db.payments ?? []).length} 件 / ${yen(sum(db.payments ?? [], (p) => p.amount))}`],
    ["領収書 (取消を除く)", `${receipts.length} 件 / ${yen(sum(receipts, (r) => r.amount))}`],
    ["経費", `${(db.expenses ?? []).length} 件 / ${yen(sum(db.expenses ?? [], (e) => e.amount))}`],
    ["仕入", `${(db.purchases ?? []).length} 件 / ${yen(sum(db.purchases ?? [], (p) => p.amount))}`],
    ["予定表 (すべて)", `${ev.length} 件`],
  ];
  const months = monthsWanted ?? [...new Set(ev.map((e) => month(e.date)).filter((m) => m >= "2026-11"))].sort().slice(0, 4);
  for (const m of months) out.push([`予定表 ${m}`, `${ev.filter((e) => month(e.date) === m).length} 件`]);
  out.push(["写真・資料 (添付)", `${(db.attachments ?? []).length} 件`]);
  out.push(["承認", `${(db.approvals ?? []).length} 件`]);
  out.push(["変更履歴", `${(db.auditLogs ?? []).length} 件`]);
  return out;
}

export async function runVerify(opts) {
  if (!opts.test) throw new Error("--test <テスト用のデータベース> を指定してください");
  const test = readTest(opts.test);
  const prodOnly = String(opts["prod-only"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const sinceProd = new Date(opts["since-prod"] ?? "2026-12-01T00:00:00+09:00").toISOString();
  // 変更の日時 (updatedAt) があればそれだけを見る。移行した予定・問い合わせの createdAt は業務の日付 (予定の日 8:00 など) で、先の日付の行を
  // 「12/1 以降に本番で登録」と取り違えるため (2026-12-01 に見つけた)
  const after = (r) => {
    const t = r?.updatedAt ?? r?.at ?? r?.uploadedAt ?? r?.createdAt;
    return typeof t === "string" && new Date(t).toISOString() >= sinceProd;
  };
  const target = opts.target?.startsWith("json:") ? jsonTarget(opts.target.slice(5)) : await pgTarget();
  const prodDb = {};
  try {
    for (const def of TABLES) prodDb[def.collection] = await target.all(def);
  } finally {
    await target.finish(false).catch(() => {});
  }
  const tables = [];
  let unexplained = 0;
  // 12/1 以降に本番で本人・管理者が変えた社員 (変更履歴)
  const userChangedAfter = new Set(prodDb.auditLogs.filter((l) => l.entity === "user" && after(l)).map((l) => l.entityId));
  for (const def of TABLES) {
    const t = new Map(((test[def.collection] ?? [])).map((r) => [r.id, r]));
    const p = new Map(prodDb[def.collection].map((r) => [r.id, r]));
    const row = { table: def.collection, label: def.label, test: t.size, prod: p.size, same: 0, diff: [], expected: [] };
    const why = (id, kind) => {
      if (def.collection === "settings" && RUNTIME_SETTINGS.has(id)) return "引き継がない設定 (サーバーの動きの記録・引き継ぎの判断)";
      if (kind === "prod" && prodOnly.some((x) => `${def.collection}:${id}`.startsWith(x))) return "本番の側で登録したもの (期間中の本番の取込)";
      if (kind !== "test" && after(p.get(id))) return "12/1 以降に本番で登録・変更";
      return null;
    };
    for (const [id, tr] of t) {
      const pr = p.get(id);
      if (!pr) {
        const w = why(id, "test");
        (w ? row.expected : row.diff).push({ id, kind: "テスト用だけ", why: w });
        continue;
      }
      if (def.collection === "users") {
        // 社員は引き継ぐ項目 (本人のプロフィール) だけを比べる
        const bad = USER_FIELDS.filter((f) => canonField(def, f, tr[f]) !== canonField(def, f, pr[f]));
        if (!bad.length) row.same++;
        else if (userChangedAfter.has(id)) row.expected.push({ id, kind: "違う", fields: bad, why: "12/1 以降に本番で変更 (パスワード・ログイン ID など)" });
        else row.diff.push({ id, kind: "違う", fields: bad });
        continue;
      }
      if (canonRow(def, tr) === canonRow(def, pr)) row.same++;
      else {
        const fields = def.columns.map(([f]) => f).filter((f) => JSON.stringify(canonRow({ columns: def.columns.filter(([x]) => x === f) }, tr)) !== JSON.stringify(canonRow({ columns: def.columns.filter(([x]) => x === f) }, pr)));
        const derived = DERIVED_FIELDS[def.collection] ?? [];
        const w = why(id, "both") ?? (fields.length && fields.every((f) => derived.includes(f)) ? "自動で入れる項目だけ (郵便番号。本番でも同じ処理で入れる)" : null);
        (w ? row.expected : row.diff).push({ id, kind: "違う", fields, why: w });
      }
    }
    for (const [id] of p) {
      if (t.has(id)) continue;
      const w = why(id, "prod");
      (w ? row.expected : row.diff).push({ id, kind: "本番だけ", why: w });
    }
    unexplained += row.diff.length;
    tables.push(row);
  }
  // 業務の数字は、本番にだけある行 (--prod-only) を除いて比べる
  const prodFig = Object.fromEntries(Object.entries(prodDb).map(([c, rows]) => [c, rows.filter((r) => !prodOnly.some((x) => `${c}:${r.id}`.startsWith(x)))]));
  // 予定表の月は両方の月を合わせて (行は項目の名前で並べる)
  const monthsOf = (db) => (db.schedule ?? []).map((e) => month(e.date)).filter((m) => m >= "2026-11");
  const months = [...new Set([...monthsOf(test), ...monthsOf(prodFig)])].sort().slice(0, 6);
  const ft = figures(test, months), fpMap = new Map(figures(prodFig, months));
  const fp = ft.map(([k]) => [k, fpMap.get(k)]);
  const result = { at: new Date().toISOString(), test: opts.test, target: target.label, ok: unexplained === 0, unexplained, tables: tables.filter((r) => r.diff.length || r.expected.length || r.test || r.prod).map((r) => ({ ...r, diff: r.diff.slice(0, 30), diffCount: r.diff.length, expected: r.expected.slice(0, 30), expectedCount: r.expected.length })), figures: ft.map(([k, v], i) => ({ item: k, test: v, prod: fp[i]?.[1], same: v === fp[i]?.[1] })) };
  if (opts.out) {
    fs.mkdirSync(opts.out, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(opts.out, `verify-${result.at.replace(/[:.]/g, "-")}.json`), JSON.stringify(result, null, 1), { mode: 0o600 });
  }
  if (!opts.quiet) {
    console.log(`比べたもの: テスト用 ${opts.test} / ${result.target}`);
    for (const r of result.tables) {
      if (!r.diffCount && !r.expectedCount) continue;
      console.log(`  ${r.diffCount ? "✗" : "△"} ${r.label} (${r.table}): テスト用 ${r.test} 行・本番 ${r.prod} 行・同じ ${r.same}${r.diffCount ? `・違い ${r.diffCount}` : ""}${r.expectedCount ? `・違ってよいもの ${r.expectedCount} (${[...new Set(r.expected.map((e) => e.why))].join(" / ")})` : ""}`);
      for (const d of r.diff.slice(0, 8)) console.log(`      - ${d.kind} ${d.id}${d.fields ? ` (${d.fields.join(", ")})` : ""}`);
    }
    const sameTables = result.tables.filter((r) => !r.diffCount && !r.expectedCount).length;
    console.log(`  ○ ほかの ${sameTables} 表はすべての行が同じ`);
    console.log("業務の数字 (テスト用 | 本番):");
    for (const f of result.figures) console.log(`  ${f.same ? "○" : "✗"} ${f.item}: ${f.test}${f.same ? "" : ` | ${f.prod}`}`);
    console.log(result.ok ? "結果: 一致 (違ってよいものだけ)" : `結果: 理由の分からない違いが ${unexplained} 行あります`);
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  runVerify(parseArgs(process.argv.slice(2)))
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e) => {
      console.error(`エラー: ${e.message}`);
      process.exit(1);
    });
}
