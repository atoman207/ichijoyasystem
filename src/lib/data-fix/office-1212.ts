import "server-only";
import { NextResponse } from "next/server";
import type { Database, User } from "@/lib/db/types";
import { mutate, syncDb } from "@/lib/db/store";
import { canEditCondolences, canEditOfficeImprovements } from "@/lib/auth/permissions";
import {
  applyCondolenceImport,
  applyImprovementImport,
  officeCtx,
  planCondolenceImport,
  planImprovementImport,
  readUploadTables,
  type OfficeImportPlan,
} from "@/lib/office";
import { officeTablesMissing } from "@/lib/office-tables";

/**
 * 開発担当用の手直し task = office-import (/api/cron/data-fix)。事務改善シート・慶弔リストのスプレッドシートを、
 * 事務の画面 (/office) の「取込」と同じ処理で取り込む (src/lib/office.ts の planImprovementImport・planCondolenceImport)。
 * スプレッドシートの移行のご契約 (2026-12-11「■5 事務改善シート・慶弔リストのように、画面と取り込みの機能がすでにあるものは、データの取り込みまで」)。
 * 本文 (JSON) = { owner: "取り込んだ人 (社員の ID かログイン ID。事務担当・本部・管理者)", files: [{ kind: "kaizen" | "keicho", name: "事務改善シート.xlsx", base64 }] }。
 * 既定は確認だけ (新規・登録済み・取り込めない行の数と行ごとの理由)、apply=1 で書く。登録済みと同じ行は取り込まないので、何度送っても同じ
 */

const MAX_FILE = 10 * 1024 * 1024;
type Kind = "kaizen" | "keicho";
const LABEL: Record<Kind, string> = { kaizen: "事務改善シート", keicho: "慶弔リスト" };

interface Body {
  owner?: unknown;
  files?: { kind?: unknown; name?: unknown; base64?: unknown }[];
}

function ownerOf(db: Database, key: string): User | undefined {
  const k = key.trim().toLowerCase();
  if (!k) return undefined;
  return db.users.find((u) => u.active && (u.id.toLowerCase() === k || (u.email ?? "").toLowerCase() === k));
}

const planOf = (db: Database, kind: Kind, tables: { name: string; table: string[][] }[]): OfficeImportPlan<unknown> =>
  kind === "kaizen" ? planImprovementImport(db, tables) : planCondolenceImport(db, tables);

function summary(kind: Kind, name: string, plan: OfficeImportPlan<unknown>) {
  return {
    kind,
    label: LABEL[kind],
    file: name,
    sheet: plan.sheet ?? null,
    problem: plan.problem ?? null,
    counts: plan.counts,
    rows: plan.rows.map((r) => ({ row: r.row, status: r.status, message: r.message })),
  };
}

export async function officeImportFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as Body | null;
  const files = Array.isArray(body?.files) ? body.files.slice(0, 4) : [];
  if (!files.length) return NextResponse.json({ error: "本文 (JSON) の files に { kind: kaizen | keicho, name, base64 } を入れてください" }, { status: 400 });
  const db0 = await syncDb();
  const problems: string[] = [];
  const owner = ownerOf(db0, String(body?.owner ?? ""));
  const ctx = officeCtx(db0);
  if (!owner) problems.push("owner (取り込んだ人。社員の ID かログイン ID) が見つかりません");
  const parsed: { kind: Kind; name: string; tables: { name: string; table: string[][] }[] }[] = [];
  for (const [i, f] of files.entries()) {
    const kind = f?.kind === "kaizen" || f?.kind === "keicho" ? f.kind : null;
    const name = String(f?.name ?? `${i + 1} 番目のファイル`).slice(0, 80);
    if (!kind) {
      problems.push(`${name}: kind は kaizen (事務改善シート) か keicho (慶弔リスト) です`);
      continue;
    }
    if (owner && kind === "kaizen" && !canEditOfficeImprovements(owner, ctx)) problems.push(`owner「${owner.name}」は事務改善シートを登録できません (事務担当・本部・管理者)`);
    if (owner && kind === "keicho" && !canEditCondolences(owner, ctx)) problems.push(`owner「${owner.name}」は慶弔リストを登録できません (事務担当・本部・管理者)`);
    const buf = Buffer.from(String(f?.base64 ?? "").replace(/^data:[^,]*,/, ""), "base64");
    if (!buf.length || buf.length > MAX_FILE) {
      problems.push(`${name}: ファイルの大きさを確かめてください (10 MB まで)`);
      continue;
    }
    try {
      parsed.push({ kind, name, tables: readUploadTables(buf) });
    } catch (e) {
      problems.push(`${name}: 読み取れません (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const plans = parsed.map((p) => ({ ...p, plan: planOf(db0, p.kind, p.tables) }));
  for (const p of plans) if (p.plan.problem) problems.push(`${p.name}: ${p.plan.problem}`);
  const preview = plans.map((p) => summary(p.kind, p.name, p.plan));
  const apply = url.searchParams.get("apply") === "1";
  if (!apply || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, files: preview, problems });
  const missing = await officeTablesMissing();
  if (missing) return NextResponse.json({ ok: false, applied: false, files: preview, problems: [missing] }, { status: 409 });
  if (!plans.some((p) => p.plan.records.length)) return NextResponse.json({ ok: true, applied: false, files: preview, problems: [], note: "取り込む行はありません (すべて登録済みです)" });
  const created: Record<string, number> = {};
  await mutate((db) => {
    for (const p of plans) {
      // 書き込みの直前の内容で判定し直す (確認のあとに登録された行と重ならないように)
      const fresh = planOf(db, p.kind, p.tables);
      const n = p.kind === "kaizen" ? applyImprovementImport(db, owner!, fresh as Parameters<typeof applyImprovementImport>[2], p.name) : applyCondolenceImport(db, owner!, fresh as Parameters<typeof applyCondolenceImport>[2], p.name);
      created[p.name] = n;
    }
  });
  return NextResponse.json({ ok: true, applied: true, created, files: preview });
}
