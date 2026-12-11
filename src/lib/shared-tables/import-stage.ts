import "server-only";
import type { Database, User } from "@/lib/db/types";
import type { SharedImport } from "@/lib/db/types-shared";
import { newId, nowIso } from "@/lib/db/store";
import { putObject, readObject } from "@/lib/storage";
import { displayValue } from "./columns";
import { gridFromCsvText, gridsFromFile, SheetReadError } from "./read-sheet";
import { planImport, type ImportPlan, type ImportSettings, type SourceGrid } from "./import";
import { importFileKey } from "./files";
import { tableOf, valueCtx } from "./ops";

/**
 * 取込のファイルの控えと確認の内容
 * ------------------------------------------------------------
 * 選んだファイル (Google スプレッドシートは CSV にしたもの) を元のままストレージ (shared-tables/imports/<ID>/) に置き、
 * 確認の画面で見出しの行・列の種類を選び直すたびにサーバーで計画を作り直す。取り込むときも同じファイルから作り直す (画面の計画を信用しない)。
 * 取り込んだあとも元のファイルは残す (取込の記録の fileKey)
 */

export interface StagedImport {
  id: string;
  fileName: string;
  source: SharedImport["source"];
  key: string;
  by: string;
  at: string;
}

const metaKey = (id: string) => `shared-tables/imports/${id.replace(/[^A-Za-z0-9_-]/g, "")}/meta.json`;

export async function stageImport(user: User, fileName: string, bytes: Buffer, source: SharedImport["source"]): Promise<{ stage: StagedImport; grids: SourceGrid[] }> {
  const grids = source === "google" ? [gridFromCsvText(bytes.toString("utf8"), fileName.replace(/\.csv$/i, ""))] : gridsFromFile(fileName, bytes);
  if (!grids.some((g) => g.rows.some((r) => r.some((c) => c.trim())))) throw new SheetReadError("ファイルに値がありません。");
  const id = newId("sti");
  const key = importFileKey(id, fileName);
  await putObject(key, bytes);
  const stage: StagedImport = { id, fileName: fileName.slice(0, 200), source, key, by: user.id, at: nowIso() };
  await putObject(metaKey(id), Buffer.from(JSON.stringify(stage)));
  return { stage, grids };
}

export async function loadStage(user: User, id: string): Promise<{ stage: StagedImport; grids: SourceGrid[] }> {
  if (!/^sti_[A-Za-z0-9]+$/.test(id)) throw new SheetReadError("取込のファイルが見つかりません。もう一度ファイルを選んでください。");
  const meta = await readObject(metaKey(id));
  if (!meta) throw new SheetReadError("取込のファイルが見つかりません。もう一度ファイルを選んでください。");
  const stage = JSON.parse(meta.toString("utf8")) as StagedImport;
  if (stage.by !== user.id) throw new SheetReadError("ほかの人が選んだファイルです。もう一度ファイルを選んでください。");
  const body = await readObject(stage.key);
  if (!body) throw new SheetReadError("取込のファイルが見つかりません。もう一度ファイルを選んでください。");
  const grids = stage.source === "google" ? [gridFromCsvText(body.toString("utf8"), stage.fileName.replace(/\.csv$/i, ""))] : gridsFromFile(stage.fileName, body);
  return { stage, grids };
}

/** 確認の画面の内容 (計画 + 取り込む行の見本) */
export interface ImportPreview {
  stageId: string;
  fileName: string;
  sheets: { name: string; rows: number }[];
  sheet: string;
  plan: Omit<ImportPlan, "rows" | "rejected"> & { rowCount: number; rejectedCount: number };
  /** 取り込む行の見本 (はじめの 30 行。表示の文字) */
  sample: { row: number; cells: Record<string, string> }[];
  /** 読めなかった値 (はじめの 300 件) */
  rejected: ImportPlan["rejected"];
  /** 見出しの行の候補の中身 (選び直す欄) */
  headerOptions: { row: number; text: string }[];
}

type Db = Pick<Database, "users" | "stores" | "sharedTables">;

export function buildPlan(db: Db, grids: SourceGrid[], sheet: string | undefined, settings: ImportSettings, tableId?: string): { grid: SourceGrid; plan: ImportPlan } {
  const grid = grids.find((g) => g.sheet === sheet) ?? grids.find((g) => g.rows.some((r) => r.some((c) => c.trim()))) ?? grids[0];
  const ctx = valueCtx(db);
  const target = tableId ? tableOf(db, tableId)?.columns : undefined;
  return { grid, plan: planImport(grid, settings, { users: ctx.users.filter((u) => u.active !== false), stores: ctx.stores, target }) };
}

export function previewOf(db: Db, stage: StagedImport, grids: SourceGrid[], grid: SourceGrid, plan: ImportPlan): ImportPreview {
  const labels = { user: (id: string) => db.users.find((u) => u.id === id)?.name, store: (id: string) => db.stores.find((s) => s.id === id)?.name, record: () => undefined };
  const sample = plan.rows.slice(0, 30).map((r) => ({ row: r.row, cells: Object.fromEntries(plan.columns.filter((c) => !c.skip).map((c) => [c.key, displayValue(c, r.cells[c.key] ?? null, labels)])) }));
  const { rows, rejected, ...rest } = plan;
  const headerOptions = [...new Set([plan.headerRow, ...plan.headerCandidates].filter((n) => n > 0))].slice(0, 10).map((n) => ({ row: n, text: (grid.rows[n - 1] ?? []).filter((c) => c.trim()).slice(0, 8).join(" | ").slice(0, 80) }));
  return {
    stageId: stage.id,
    fileName: stage.fileName,
    sheets: grids.map((g) => ({ name: g.sheet, rows: g.rows.filter((r) => r.some((c) => c.trim())).length })),
    sheet: grid.sheet,
    plan: { ...rest, rowCount: rows.length, rejectedCount: rejected.length },
    sample,
    rejected: rejected.slice(0, 300),
    headerOptions,
  };
}

/** 画面から来た取込の指定を確かめる */
export function cleanSettings(raw: unknown, baseYear: number): ImportSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100000 ? v : undefined);
  const columns: ImportSettings["columns"] = {};
  if (o.columns && typeof o.columns === "object") {
    for (const [k, v] of Object.entries(o.columns as Record<string, Record<string, unknown>>).slice(0, 200)) {
      if (!/^c\d+(_\d+)?$/.test(k) || !v || typeof v !== "object") continue;
      columns[k] = {
        name: typeof v.name === "string" ? v.name.slice(0, 60) : undefined,
        type: typeof v.type === "string" ? (v.type as never) : undefined,
        skip: typeof v.skip === "boolean" ? v.skip : undefined,
        fillDown: typeof v.fillDown === "boolean" ? v.fillDown : undefined,
        target: typeof v.target === "string" ? v.target.slice(0, 60) : undefined,
      };
    }
  }
  const year = n(o.baseYear);
  return {
    headerRow: n(o.headerRow),
    headerRows: o.headerRows === 2 ? 2 : o.headerRows === 1 ? 1 : undefined,
    baseYear: year && year >= 1990 && year <= 2100 ? year : baseYear,
    stopAtRepeat: o.stopAtRepeat === false ? false : true,
    lastRow: n(o.lastRow) || undefined,
    columns,
  };
}
