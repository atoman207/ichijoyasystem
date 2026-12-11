import "server-only";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { canManagePromoPlan } from "@/lib/auth/permissions";
import { applyVendorImport, planVendorImport, vendorImportSummary, type VendorImportFile } from "@/lib/promo-plan/vendor-import";
import { VENDOR_FILE_MAX, isVendorWorkbookName, readVendorBytes } from "@/lib/promo-plan/vendor-read";
import { putObject, readObject, storageDir } from "@/lib/storage";

/**
 * 開発担当用の手直し task = promo-vendor-files (/api/cron/data-fix)
 * これまでの業者の部数表のファイル (ハイコムポスティングのエリア表・西日本新聞総合オリコミの折込部数表・すぱいすの配布予定表) を年間チラシ計画に入れる
 * = 業者と区域表 (発注エリア) の登録 + 計画の行への発注エリアごとの部数 (発注済み・配布日が過ぎていれば配布済み)。src/lib/promo-plan/vendor-import.ts
 * 本文 (JSON) = { owner: "社員の ID かログイン ID (本部スタッフ・管理者)", files: [{ name: "2025年度/2026.4/【按分】R8.4月2.3日ポス合志店…xlsx", base64 }],
 *   assign?: { "ファイルの名前#回": "計画の行の ID" | "skip" } }。name のフォルダー (「2026.4」「2025年配布実績」) は配布日の年の手がかり。
 * 同じ中身・同じ名前のファイルは 1 つ。年間チラシ計画の取込 (promo-plan-workbook) のあとに送る。確認だけ → apply=1 で書く。何度実行しても同じ
 *
 * ファイルが多いとき (1 回の本文が大きくなるとき) は分けて預ける:
 *   &stage=<名前> + 本文 { files }        … サーバーのディスク (storage の imports/promo-vendor/<名前>/) に預けるだけ (同じファイルは 1 回)
 *   &stage=<名前>&run=1 + 本文 { owner, assign? } … 預けたすべてのファイルで確認 (apply=1 で書く)。ファイルは 1 つずつ読む
 */

type Body = { owner?: unknown; files?: { name?: unknown; base64?: unknown }[]; assign?: unknown };

function ownerOf(db: Database, key: string): User | undefined {
  const k = key.trim().toLowerCase();
  if (!k) return undefined;
  return db.users.find((u) => u.active && (u.id.toLowerCase() === k || (u.email ?? "").toLowerCase() === k));
}

const STAGE_ROOT = "imports/promo-vendor";
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

/** 本文の 1 ファイル → 名前とバイト列 (Excel でない・大きすぎるときは問題の文) */
function decodeInput(f: { name?: unknown; base64?: unknown } | undefined, i: number): { name: string; buf?: Buffer; problem?: string } {
  const name = String(f?.name ?? "").trim().slice(0, 200) || `ファイル ${i + 1}`;
  if (!isVendorWorkbookName(name)) return { name, problem: `${name}: Excel (.xlsx・.xlsm) ではありません` };
  const buf = Buffer.from(String(f?.base64 ?? "").replace(/^data:[^,]*,/, ""), "base64");
  if (!buf.length || buf.length > VENDOR_FILE_MAX) return { name, problem: `${name}: ファイルの大きさを確かめてください (4 MB まで)` };
  return { name, buf };
}

/** 預ける (&stage=)。ファイルの本体は中身の hash・名前は名前の hash の JSON。同じものはもう一度書かない */
async function stageFiles(stage: string, inputs: { name?: unknown; base64?: unknown }[]) {
  const problems: string[] = [];
  let staged = 0;
  let already = 0;
  for (const [i, f] of inputs.entries()) {
    const { name, buf, problem } = decodeInput(f, i);
    if (problem || !buf) {
      problems.push(problem ?? name);
      continue;
    }
    const h = sha1(buf);
    const fileKey = `${STAGE_ROOT}/${stage}/f-${h}.xlsx`;
    const nameKey = `${STAGE_ROOT}/${stage}/n-${sha1(Buffer.from(`${h}|${name}`))}.json`;
    if (await readObject(nameKey)) {
      already++;
      continue;
    }
    if (!(await readObject(fileKey))) await putObject(fileKey, buf);
    await putObject(nameKey, Buffer.from(JSON.stringify({ name, sha1: h })));
    staged++;
  }
  const total = (await fsp.readdir(path.join(storageDir(), STAGE_ROOT, stage)).catch(() => [] as string[])).filter((n) => n.startsWith("n-")).length;
  return NextResponse.json({ ok: !problems.length, stage, staged, already, total, problems });
}

/** 預けたファイル (名前とバイト列を 1 つずつ) */
async function* stagedInputs(stage: string): AsyncGenerator<{ name: string; buf: Buffer | null }> {
  const dir = path.join(storageDir(), STAGE_ROOT, stage);
  const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => /^n-[a-f0-9]{40}\.json$/.test(n)).sort();
  for (const n of names) {
    const meta = JSON.parse((await readObject(`${STAGE_ROOT}/${stage}/${n}`))?.toString("utf8") ?? "{}") as { name?: string; sha1?: string };
    if (!meta.name || !/^[a-f0-9]{40}$/.test(meta.sha1 ?? "")) continue;
    yield { name: meta.name, buf: await readObject(`${STAGE_ROOT}/${stage}/f-${meta.sha1}.xlsx`) };
  }
}

export async function promoVendorFilesFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as Body | null;
  const stage = url.searchParams.get("stage") ?? "";
  if (stage && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(stage)) return NextResponse.json({ error: "stage は半角の英小文字・数字・- (40 文字まで)" }, { status: 400 });
  const inputs = Array.isArray(body?.files) ? body.files : [];
  if (stage && url.searchParams.get("run") !== "1") {
    if (!inputs.length) return NextResponse.json({ error: "本文 (JSON) の files に [{ name, base64 }] を入れてください (預けたファイルで確認するときは &run=1)" }, { status: 400 });
    return stageFiles(stage, inputs);
  }
  if (!stage && !inputs.length) return NextResponse.json({ error: "本文 (JSON) の files に [{ name, base64 }] を入れてください" }, { status: 400 });
  const db0 = await syncDb();
  const problems: string[] = [];
  const owner = ownerOf(db0, String(body?.owner ?? ""));
  if (!owner) problems.push("owner (取り込んだ人。社員の ID かログイン ID) が見つかりません");
  else if (!canManagePromoPlan(owner)) problems.push(`owner「${owner.name}」は業者・区域表を登録できません (本部スタッフ・管理者)`);
  const assign: Record<string, string> = {};
  if (body?.assign && typeof body.assign === "object") for (const [k, v] of Object.entries(body.assign as Record<string, unknown>)) if (typeof v === "string") assign[k] = v;
  const files: VendorImportFile[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  const take = (name: string, buf: Buffer) => {
    const key = `${sha1(buf)}|${(name.split("/").pop() ?? name).normalize("NFKC")}`;
    if (seen.has(key)) {
      duplicates++;
      return;
    }
    seen.add(key);
    try {
      files.push({ name, read: readVendorBytes(buf) });
    } catch (e) {
      problems.push(`${name}: 読めません (${e instanceof Error ? e.message : String(e)})`);
    }
  };
  if (stage) {
    for await (const { name, buf } of stagedInputs(stage)) {
      if (buf) take(name, buf);
      else problems.push(`${name}: 預けたファイルが見つかりません`);
    }
    if (!files.length && !problems.length) problems.push(`預けたファイルがありません (stage = ${stage})`);
  } else {
    for (const [i, f] of inputs.entries()) {
      const { name, buf, problem } = decodeInput(f, i);
      if (problem || !buf) problems.push(problem ?? name);
      else take(name, buf);
    }
  }
  const today = toDateKey(new Date());
  const by = owner?.id ?? "";
  const p = planVendorImport(db0, files, { by, at: nowIso(), today, assign });
  const report = {
    summary: vendorImportSummary(p),
    counts: { ...p.counts, duplicates },
    vendors: p.vendors,
    lines: p.lines,
    files: p.files,
    unknown: p.unknown,
  };
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, ...report, problems });
  let changed: string[] = [];
  let summary = "";
  await mutate((db) => {
    const now = nowIso();
    const plan = planVendorImport(db, files, { by, at: now, today, assign });
    changed = applyVendorImport(db, plan, by, now);
    summary = vendorImportSummary(plan);
    if (changed.length) addAudit(db, { userId: by, action: "import", entity: "settings", entityId: "promo_vendor_files", entityLabel: "業者の部数表のファイルの取込", summary: `業者の部数表のファイルを取込 (${files.length} ファイル)`, changes: [{ field: "取込の内容", before: "", after: summary }] });
  });
  return NextResponse.json({ ok: true, applied: changed.length > 0, ...report, summary, changed, ...(changed.length ? {} : { note: "前回と同じ内容のため書き込みませんでした" }), problems, at: nowIso() });
}
