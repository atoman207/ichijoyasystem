#!/usr/bin/env node
/**
 * 2026-11-23 22:59 (日本時間) に誤って本番のデータベースへ書いた「予定表の取込」を取り消す (12/1 の引き継ぎの前に 1 回だけ使う)
 * ------------------------------------------------------------
 *   node scripts/ops/revert-prod-sheet-import.mjs                       … 確かめるだけ (本番は読むだけ)
 *   node scripts/ops/revert-prod-sheet-import.mjs --rehearse            … 書いて照合してから取り消す (予行)
 *   node scripts/ops/revert-prod-sheet-import.mjs --yes                 … 書く
 *   [--from 2026-11-23T13:50:00Z] [--to 2026-11-23T14:20:00Z] [--base <期間の始まりの控え>] [--target json:<file>] [--out <出力先>]
 *
 * 試験期間 (11/23〜11/30) のあいだ、画面はテスト用のデータベースを使っていたが、11/23 の夜に予定表 (スプレッドシート) の取込の道具を
 * 本番のデータベースに向けて実行してしまった (お客様・問い合わせ・予定・予定表の取込の設定・作業の内容・変更履歴)。同じ取込は 11/24 に
 * テスト用のデータベースへ正しく行い、お客様は 1 週間そちらを使ったため、本番の側の取込を「期間の始まりの控え」の状態に戻してから
 * 試験期間のデータを引き継ぐ (scripts/ops/testweek-carryover.mjs。戻さないと番号・予定が重なって引き継ぎが止まる)。
 *
 * やること: 本番のすべての表を期間の始まりの控え (testweek-baseline-*.ndjson.gz) と行ごとに比べ、違う行を
 *   - 取込の時間 (--from〜--to) に作った・変えた行、取込の時間の変更履歴で消した行、取り消す行が参照する消えた行 → 控えの状態に戻す
 *   - それ以外 (11/24 の畳原価の材料の取込など) → そのまま (一覧に出す)
 *   - 時間の分からない違い → 中止 (--accept-unknown で「そのまま」として続ける)
 * 書く前に、戻す行の本番の内容を revert-before-*.json に残す。1 つのトランザクションで書き、読み直して控えと照合し、
 * record_changes で動いているサーバーに知らせてから commit。2 回実行しても同じ (戻す行がなければ何もしない)。
 */
import fs from "node:fs";
import path from "node:path";
import { TABLES } from "../../src/lib/db/schema.ts";
import { canonRow } from "../../src/lib/carryover.ts";
import { openBase, pgTarget, jsonTarget } from "./testweek-carryover.mjs";

const BACKUPS = "/var/backups/ichijoya";

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (["--yes", "--rehearse", "--accept-unknown", "--quiet"].includes(s)) a[s.slice(2)] = true;
    else if (s.startsWith("--")) a[s.slice(2)] = argv[++i];
  }
  return a;
}

function newest(dir, re) {
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).filter((n) => re.test(n)).sort().pop();
  return f ? path.join(dir, f) : null;
}

/** 行の作った・変えた日時 (システムが付けた日時) */
const tsOf = (r, kind) => (kind === "add" ? r.createdAt ?? r.at ?? r.uploadedAt ?? r.requestedAt ?? r.updatedAt : r.updatedAt ?? r.at) ?? null;

/** 行の中の文字 (ID の参照を探す) */
function strings(v, out = new Set()) {
  if (typeof v === "string") out.add(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

export async function runRevert(opts) {
  const from = opts.from ?? "2026-11-23T13:50:00.000Z";
  const to = opts.to ?? "2026-11-23T14:20:00.000Z";
  const inWin = (t) => Boolean(t) && t >= from && t <= to;
  const baseFile = opts.base ?? newest(BACKUPS, /^testweek-baseline-.*\.ndjson\.gz$/);
  if (!baseFile || !fs.existsSync(baseFile)) throw new Error("期間の始まりの控え (--base) が見つかりません");
  const outDir = opts.out ?? path.join(BACKUPS, "carryover", `revert-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const write = Boolean(opts.yes);
  const rehearse = Boolean(opts.rehearse);
  const log = (m) => opts.quiet || console.log(m);

  // 1. 控え
  const base = new Map(TABLES.map((d) => [d.collection, new Map()]));
  const { head, lines } = await openBase(baseFile);
  for await (const [coll, row] of lines) base.get(coll)?.set(row.id, row);
  log(`控え: ${baseFile} (リビジョン ${head.revision}・${head.savedAt})`);

  // 2. 本番を読んで比べる
  // sharedTarget: ほかの処理と同じトランザクションで使う (scripts/ops/golive-rehearse.mjs。閉じるのは呼んだ側)
  const shared = opts.sharedTarget;
  const target = shared ?? (opts.target?.startsWith("json:") ? jsonTarget(opts.target.slice(5)) : await pgTarget());
  let committed = false;
  try {
    const diffs = [];
    for (const def of TABLES) {
      const b = base.get(def.collection);
      const prod = new Map((await target.all(def)).map((r) => [r.id, r]));
      for (const [id, r] of prod) {
        const br = b.get(id);
        if (!br) diffs.push({ def, id, kind: "add", prod: r, base: null });
        else if (canonRow(def, r) !== canonRow(def, br)) diffs.push({ def, id, kind: "mod", prod: r, base: br });
      }
      for (const [id, br] of b) if (!prod.has(id)) diffs.push({ def, id, kind: "del", prod: null, base: br });
    }
    // 3. 取込のものを決める: 時間内に作った・変えた行 → 時間内の変更履歴で消した行 → 取り消す行が参照する消えた行
    const auditIds = new Set();
    for (const d of diffs) if (d.def.collection === "auditLogs" && d.kind === "add" && inWin(d.prod.at) && typeof d.prod.entityId === "string") auditIds.add(d.prod.entityId);
    for (const d of diffs) {
      if (d.kind !== "del") d.revert = inWin(tsOf(d.prod, d.kind)) ? "時間内" : tsOf(d.prod, d.kind) ? null : undefined;
      else d.revert = auditIds.has(d.id) ? "時間内の変更履歴で削除" : undefined;
    }
    const revertIds = new Set(diffs.filter((d) => d.revert).map((d) => d.id));
    let grew = true;
    while (grew) {
      grew = false;
      for (const d of diffs) {
        if (d.revert || d.kind !== "del") continue;
        const refs = strings(d.base);
        if ([...refs].some((s) => s !== d.id && revertIds.has(s))) {
          d.revert = "取り消す行に付いていた行";
          revertIds.add(d.id);
          grew = true;
        }
      }
    }
    const unknown = diffs.filter((d) => d.revert === undefined);
    const keep = diffs.filter((d) => d.revert === null);
    const todo = diffs.filter((d) => d.revert);
    const sum = (list) => {
      const o = {};
      for (const d of list) ((o[d.def.collection] ??= { add: 0, mod: 0, del: 0 })[d.kind]++);
      return o;
    };
    const result = { at: new Date().toISOString(), base: baseFile, window: { from, to }, target: target.label, revert: sum(todo), keep: sum(keep), unknown: sum(unknown), mode: write ? "apply" : rehearse ? "rehearse" : "check" };
    log(`本番と控えの違い: ${diffs.length} 行 (取込の時間 ${from} 〜 ${to})`);
    log(`  戻す: ${JSON.stringify(result.revert)}`);
    log(`  そのまま (時間外の変更): ${JSON.stringify(result.keep)}`);
    for (const d of keep.slice(0, 20)) log(`    - ${d.def.collection} ${d.id} (${d.kind} ${tsOf(d.prod, d.kind)})`);
    if (unknown.length) {
      log(`  時間の分からない違い: ${JSON.stringify(result.unknown)}`);
      for (const d of unknown.slice(0, 20)) log(`    - ${d.def.collection} ${d.id} (${d.kind})`);
    }
    fs.writeFileSync(path.join(outDir, `revert-before-${result.at.replace(/[:.]/g, "-")}.json`), JSON.stringify(todo.map((d) => ({ coll: d.def.collection, id: d.id, kind: d.kind, why: d.revert, prod: d.prod, base: d.base })), null, 1), { mode: 0o600 });
    if (unknown.length && !opts["accept-unknown"]) {
      result.ok = false;
      result.error = "時間の分からない違いがあります (確かめて --accept-unknown で「そのまま」として続ける)";
    } else if (!todo.length) {
      result.ok = true;
      result.nothing = true;
      log("戻す行はありません (取り消し済み)");
    } else if (write || rehearse) {
      // 4. 書く: 増えた行は消す・変わった行と消えた行は控えの行に戻す
      const changes = {};
      const note = (def, k, id) => ((changes[def.table] ??= {})[k] ??= []).push(id);
      for (const def of TABLES) {
        const back = todo.filter((x) => x.kind !== "add" && x.def === def);
        if (!back.length) continue;
        await target.upsertMany(def, back.map((d) => d.base));
        for (const d of back) note(def, "u", d.id);
      }
      for (const def of TABLES) {
        const ids = todo.filter((x) => x.kind === "add" && x.def === def).map((x) => x.id);
        if (!ids.length) continue;
        await target.remove(def, ids);
        for (const id of ids) note(def, "d", id);
      }
      // 5. 読み直して控えと照合
      const mismatch = [];
      for (const def of TABLES) {
        const mine = todo.filter((x) => x.def === def);
        if (!mine.length) continue;
        const now = await target.get(def, mine.map((x) => x.id));
        for (const d of mine) if (canonRow(def, now.get(d.id)) !== canonRow(def, d.base)) mismatch.push(`${def.collection} ${d.id}`);
      }
      if (mismatch.length) {
        result.ok = false;
        result.error = `書いた内容が控えと一致しません: ${mismatch.slice(0, 10).join(", ")}`;
      } else {
        result.revisionAfter = await target.record(changes);
        if (!shared) await target.finish(write);
        committed = write;
        result.ok = true;
        result.written = todo.length;
      }
    } else {
      result.ok = true;
    }
    const outFile = path.join(outDir, `revert-result-${result.mode}-${result.at.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(outFile, JSON.stringify(result, null, 1), { mode: 0o600 });
    log(result.ok ? (result.nothing ? "完了 (変更なし)" : write ? `完了: ${result.written} 行を控えの状態に戻しました (リビジョン → ${result.revisionAfter})` : rehearse ? `予行: ${result.written} 行を戻して照合し、取り消しました` : "確かめただけです (書くときは --rehearse → --yes)") : `中止: ${result.error}`);
    log(`結果: ${outFile}`);
    return result;
  } finally {
    if (!committed && !shared) await target.finish(false).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  runRevert(parseArgs(process.argv.slice(2)))
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e) => {
      console.error(`エラー: ${e.message}`);
      process.exit(1);
    });
}
