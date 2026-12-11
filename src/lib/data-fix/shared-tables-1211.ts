import "server-only";
import { NextResponse } from "next/server";
import type { Database, User } from "@/lib/db/types";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { canCreateSharedTable } from "@/lib/auth/permissions";
import { gridsFromFile, MAX_IMPORT_BYTES, SheetReadError } from "@/lib/shared-tables/read-sheet";
import { buildPlan, cleanSettings, stageImport, type StagedImport } from "@/lib/shared-tables/import-stage";
import { applyImport, jstYear, SharedTableError } from "@/lib/shared-tables/ops";
import { choiceKey } from "@/lib/shared-tables/columns";
import { sharedTablesMissing } from "@/lib/shared-tables/tables";
import type { ImportPlan, SourceGrid } from "@/lib/shared-tables/import";

/**
 * 開発担当用の手直し task = shared-table-import (/api/cron/data-fix)。スプレッドシートの表を「共有の表」に取り込む
 * (画面の 共有の表 →「Excel・CSV から作る」と同じ処理。src/lib/shared-tables/import-stage.ts・ops.ts の applyImport)。
 * 2026-12-11 の移行計画書の「共有の表で管理する」(車両点検表・設備関係・SNS 管理表・イベント関連) を 1 回で取り込むため。
 * 本文 (JSON) = {
 *   owner: "表の担当者 (社員の ID かログイン ID。店長・本部・管理者)",
 *   files: [{ name: "車両点検表.xlsx", base64 }],
 *   tables: [{ name: "表の名前", description?, file: "files の name", sheets: [{ sheet: "シート名", settings?: 画面の取込の指定 (headerRow・headerRows・stopAtRepeat・columns) }] }]
 * }
 * 2 つ目からのシートは 1 つ目のシートで作った表に足す (列は名前で対応)。
 * 既定は確認だけ (表ごとの列・行数・読めなかった値)、apply=1 で書く。同じ名前の表に同じファイル・シートの取込があれば取り込まない (何度送っても同じ)。
 * 同じ名前の別の表があれば止める (何も書かない)
 */

interface SheetInput {
  sheet?: unknown;
  settings?: unknown;
}
interface TableInput {
  name?: unknown;
  description?: unknown;
  file?: unknown;
  sheets?: SheetInput[];
}
interface Body {
  owner?: unknown;
  files?: { name?: unknown; base64?: unknown }[];
  tables?: TableInput[];
}

const MAX_TABLES = 30;

/** シート名 (末尾の空白の違いは同じとみなす) */
function gridOf(grids: SourceGrid[], name: string): SourceGrid | undefined {
  return grids.find((g) => g.sheet === name) ?? grids.find((g) => g.sheet.trim() === name.trim());
}

function sheetSummary(plan: ImportPlan) {
  return {
    sheet: plan.sheet,
    headerRow: plan.headerRow,
    headerRows: plan.headerRows,
    rows: plan.rows.length,
    columns: plan.columns.map((c) => ({ key: c.key, letters: c.letters, name: c.name, type: c.type, skip: c.skip || undefined, fillDown: c.fillDown || undefined, filled: c.filled, rejected: c.rejected || undefined, samples: c.samples.slice(0, 3) })),
    rejected: plan.rejected.length,
    rejectedSample: plan.rejected.slice(0, 5),
    rejectedRows: plan.rejectedRows.slice(0, 10),
    skipped: plan.skipped,
    stoppedAt: plan.stoppedAt ?? null,
    notes: plan.notes,
  };
}

type TableStatus = "new" | "done" | "conflict";

interface TablePlan {
  name: string;
  description?: string;
  file: string;
  status: TableStatus;
  sheets: { sheet: string; settings: ReturnType<typeof cleanSettings> }[];
  summaries: ReturnType<typeof sheetSummary>[];
}

/** 取り込みの計画 (書かない) */
function planTables(db: Database, body: Body, gridsByFile: Map<string, SourceGrid[]>, problems: string[]): TablePlan[] {
  const out: TablePlan[] = [];
  const seen = new Set<string>();
  const year = jstYear();
  for (const [i, t] of (body.tables ?? []).slice(0, MAX_TABLES).entries()) {
    const name = String(t?.name ?? "").trim();
    const file = String(t?.file ?? "").trim();
    const label = name || `${i + 1} 番目の表`;
    if (!name) {
      problems.push(`${label}: name (表の名前) がありません`);
      continue;
    }
    if (seen.has(choiceKey(name))) {
      problems.push(`${label}: 同じ名前の表が本文に 2 つあります`);
      continue;
    }
    seen.add(choiceKey(name));
    const grids = gridsByFile.get(file);
    if (!grids) {
      problems.push(`${label}: file「${file}」が files にありません`);
      continue;
    }
    const sheets: TablePlan["sheets"] = [];
    for (const s of (Array.isArray(t.sheets) ? t.sheets : []).slice(0, 20)) {
      const g = gridOf(grids, String(s?.sheet ?? ""));
      if (!g) {
        problems.push(`${label}: シート「${String(s?.sheet ?? "")}」が ${file} にありません (${grids.map((x) => x.sheet).join("・")})`);
        continue;
      }
      sheets.push({ sheet: g.sheet, settings: cleanSettings(s?.settings, year) });
    }
    if (!sheets.length) {
      problems.push(`${label}: 取り込むシート (sheets) がありません`);
      continue;
    }
    const existing = (db.sharedTables ?? []).filter((x) => !x.deletedAt && choiceKey(x.name) === choiceKey(name));
    let status: TableStatus = "new";
    if (existing.length) {
      const done = existing.some((x) => sheets.every((s) => (x.imports ?? []).some((imp) => !imp.undoneAt && imp.fileName === file.slice(0, 200) && (imp.sheet ?? "") === s.sheet)));
      status = done ? "done" : "conflict";
      if (!done) problems.push(`${label}: 同じ名前の表がすでにあります (取込の記録が違うため取り込みません。名前を変えるか、画面で確かめてください)`);
    }
    const summaries = sheets.map((s) => sheetSummary(buildPlan(db, grids, s.sheet, s.settings).plan));
    for (const sm of summaries) if (!sm.rows) problems.push(`${label} / ${sm.sheet}: 取り込める行がありません (見出しの行を見直してください)`);
    out.push({ name, description: typeof t.description === "string" ? t.description : undefined, file, status, sheets, summaries });
  }
  return out;
}

function ownerOf(db: Database, key: string): User | undefined {
  const k = key.trim().toLowerCase();
  if (!k) return undefined;
  return db.users.find((u) => u.id === key.trim() || u.email?.toLowerCase() === k);
}

export async function sharedTableImportFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as Body | null;
  if (!body || !Array.isArray(body.tables) || !body.tables.length) return NextResponse.json({ error: "本文 (JSON) の tables (取り込む表) と files (ファイル) を送ってください" }, { status: 400 });
  const problems: string[] = [];
  // ファイル
  const files = new Map<string, Buffer>();
  const gridsByFile = new Map<string, SourceGrid[]>();
  for (const f of (Array.isArray(body.files) ? body.files : []).slice(0, 10)) {
    const name = String(f?.name ?? "").trim().slice(0, 200);
    const b64 = typeof f?.base64 === "string" ? f.base64.replace(/^data:[^,]*,/, "") : "";
    if (!name || !b64) {
      problems.push("files: name と base64 のそろわないファイルがあります");
      continue;
    }
    const buf = Buffer.from(b64, "base64");
    if (!buf.length || buf.length > MAX_IMPORT_BYTES) {
      problems.push(`${name}: ファイルの大きさを確かめてください (${(buf.length / 1048576).toFixed(1)} MB。9.5 MB まで)`);
      continue;
    }
    try {
      gridsByFile.set(name, gridsFromFile(name, buf));
      files.set(name, buf);
    } catch (e) {
      problems.push(`${name}: 読めません (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const db0 = await syncDb();
  const owner = ownerOf(db0, String(body.owner ?? ""));
  if (!owner) problems.push("owner (表の担当者。社員の ID かログイン ID) が見つかりません");
  else if (!canCreateSharedTable(owner)) problems.push(`owner「${owner.name}」は表を作れません (店長・本部・管理者の有効な社員を選んでください)`);
  const plans = planTables(db0, body, gridsByFile, problems);
  const summary = plans.map((p) => ({ name: p.name, file: p.file, status: p.status === "new" ? "新しく取り込む" : p.status === "done" ? "取込済み (取り込まない)" : "同じ名前の別の表がある", sheets: p.summaries }));
  const apply = url.searchParams.get("apply") === "1";
  if (!apply || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, owner: owner ? { id: owner.id, name: owner.name } : null, tables: summary, problems });
  const todo = plans.filter((p) => p.status === "new");
  if (!todo.length) return NextResponse.json({ ok: true, applied: false, tables: summary, problems: [], note: "どの表も取込済みです (書いていません)" });
  const missing = await sharedTablesMissing();
  if (missing) return NextResponse.json({ ok: false, applied: false, problems: [missing] }, { status: 503 });

  // 元のファイルを控える (画面の取込と同じ場所。取り込んだあとも残す)
  const stages = new Map<string, StagedImport>();
  try {
    for (const p of todo) {
      if (stages.has(p.file)) continue;
      const { stage } = await stageImport(owner!, p.file, files.get(p.file)!, /\.csv$/i.test(p.file) ? "csv" : "xlsx");
      stages.set(p.file, stage);
    }
  } catch (e) {
    const msg = e instanceof SheetReadError ? e.message : e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, applied: false, problems: [`ファイルを控えられません: ${msg}`] }, { status: 500 });
  }

  const created: { name: string; tableId: string; rows: number }[] = [];
  let failed: string | undefined;
  try {
    await mutate((db) => {
      created.length = 0;
      const user = db.users.find((u) => u.id === owner!.id)!;
      for (const p of todo) {
        // 書く直前に、同じ名前の表がないか確かめ直す
        if ((db.sharedTables ?? []).some((x) => !x.deletedAt && choiceKey(x.name) === choiceKey(p.name))) throw new SharedTableError(`「${p.name}」と同じ名前の表がすでにあります`);
        const grids = gridsByFile.get(p.file)!;
        const stage = stages.get(p.file)!;
        let tableId: string | undefined;
        let rows = 0;
        for (const s of p.sheets) {
          const { plan } = buildPlan(db, grids, s.sheet, s.settings, tableId);
          const r = applyImport(db, user, { plan, tableId, name: tableId ? undefined : p.name, description: tableId ? undefined : p.description, file: { name: stage.fileName, key: stage.key, source: stage.source } });
          tableId = r.table.id;
          rows += r.rows;
        }
        created.push({ name: p.name, tableId: tableId!, rows });
      }
      addAudit(db, {
        userId: SYSTEM_USER,
        action: "import",
        entity: "shared_table",
        entityId: created.map((c) => c.tableId).join(",").slice(0, 200),
        entityLabel: "スプレッドシートの移行 (共有の表)",
        summary: `スプレッドシートの表を共有の表に取込: ${created.map((c) => `${c.name} ${c.rows} 行`).join("・")} (表の担当者 ${owner!.name})`,
        changes: created.map((c) => ({ field: c.name, before: null, after: `${c.rows} 行` })),
      });
    });
  } catch (e) {
    failed = e instanceof Error ? e.message : String(e);
  }
  if (failed) return NextResponse.json({ ok: false, applied: false, tables: summary, problems: [failed] }, { status: 409 });
  return NextResponse.json({ ok: true, applied: true, created, tables: summary });
}
