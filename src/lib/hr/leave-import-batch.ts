import "server-only";
import { randomBytes } from "node:crypto";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { decodeCsv, parseCsv } from "@/lib/csv";
import { readXlsx } from "@/lib/xlsx";
import type { BalanceEdit, ImportTable } from "./leave-import";

/** 勤怠のデータの取込の、読み込んだ表の一時保存 (確認の画面 → 取り込む。storage.ts の imports/leave/)。取り込むか、やめると消す */

export const LEAVE_BATCH_RE = /^[0-9a-f]{16}$/;
const key = (id: string) => `imports/leave/${id}.json`;

export interface LeaveBatch {
  id: string;
  by: string;
  at: string;
  tables: ImportTable[];
  /** 確認の画面で直した行 (balanceRowKey → 直した内容) */
  edits?: Record<string, BalanceEdit>;
}

/** ファイル (CSV・TSV・xlsx) を表にする。xlsx はシートごと */
export function tablesOfFile(name: string, bytes: Uint8Array): ImportTable[] {
  if (/\.xlsx$/i.test(name)) {
    return readXlsx(Buffer.from(bytes))
      .map((s) => ({ name: `${name} / ${s.name}`, rows: xlsxRows(s.rows) }))
      .filter((t) => t.rows.some((r) => r.some((c) => c.trim())));
  }
  return [{ name, rows: rowsOfText(decodeCsv(bytes).text) }];
}

/** 列の記号 (A・B…AA) → 0 からの番号 */
const colNo = (c: string) => [...c].reduce((t, ch) => t * 26 + ch.charCodeAt(0) - 64, 0) - 1;

function xlsxRows(rows: Map<number, Map<string, string>>): string[][] {
  const last = Math.max(0, ...rows.keys());
  return Array.from({ length: last }, (_, i) => {
    const r = rows.get(i + 1);
    if (!r) return [];
    const out: string[] = [];
    for (const [c, v] of r) out[colNo(c)] = v;
    return Array.from(out, (v) => v ?? "");
  });
}

/** 貼り付け・CSV の文字を行に (タブ区切り・カンマ区切り) */
export function rowsOfText(text: string): string[][] {
  const t = text.replace(/\r\n?/g, "\n");
  if (t.split("\n").slice(0, 5).some((l) => l.includes("\t"))) return t.split("\n").map((l) => l.split("\t").map((c) => c.replace(/^"|"$/g, "")));
  return parseCsv(t);
}

export async function saveLeaveBatch(by: string, tables: ImportTable[]): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(key(id), Buffer.from(JSON.stringify({ id, by, at: new Date().toISOString(), tables } satisfies LeaveBatch)));
  return id;
}

export async function readLeaveBatch(id: string | undefined): Promise<LeaveBatch | null> {
  if (!id || !LEAVE_BATCH_RE.test(id)) return null;
  const buf = await readObject(key(id)).catch(() => null);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as LeaveBatch;
    if (!v || !Array.isArray(v.tables)) return null;
    return { ...v, edits: v.edits && typeof v.edits === "object" ? v.edits : {} };
  } catch {
    return null;
  }
}

/** 直した行を保存する (読み込んだファイルはそのまま) */
export async function saveLeaveBatchEdits(batch: LeaveBatch, edits: Record<string, BalanceEdit>): Promise<void> {
  if (!LEAVE_BATCH_RE.test(batch.id)) return;
  // ストレージは同じキーへの上書きを断るため、前のものを消してから書く (kpi-check.ts と同じ)
  const body = Buffer.from(JSON.stringify({ ...batch, edits } satisfies LeaveBatch));
  await removeObjects([key(batch.id)]);
  await putObject(key(batch.id), body);
}

export async function removeLeaveBatch(id: string): Promise<void> {
  if (LEAVE_BATCH_RE.test(id)) await removeObjects([key(id)]);
}
