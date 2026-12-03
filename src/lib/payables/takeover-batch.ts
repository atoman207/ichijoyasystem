import "server-only";
import { randomBytes } from "node:crypto";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { xlsxRows } from "@/lib/survey-workbook/read";
import { readXlsx } from "@/lib/xlsx";
import { readTakeover, type TakeoverFile } from "./takeover";

/** 仕入先・買掛残高の引き継ぎの、読み込んだ表の一時保存 (確認の画面 → 取り込む。storage.ts の imports/payables/)。取り込むか、やめると消す */

const RE = /^[0-9a-f]{16}$/;
const key = (id: string) => `imports/payables/${id}.json`;

export interface TakeoverBatch {
  id: string;
  by: string;
  at: string;
  files: string[];
  file: TakeoverFile;
}

/** 必要なシートだけを読む (取引先マスター・月別買掛入力・支払予定表の月のシート) */
export function readTakeoverXlsx(files: { name: string; bytes: Uint8Array }[]): TakeoverFile {
  const tables = files.flatMap((f) =>
    readXlsx(Buffer.from(f.bytes), { sheet: (n) => /取引先|マスタ|買掛|\d{4}\.\d{1,2}\s*$/.test(n.normalize("NFKC")) }).map((s) => ({ name: `${f.name} / ${s.name}`, rows: xlsxRows(s.rows) })),
  );
  return readTakeover(tables);
}

export async function saveTakeoverBatch(by: string, files: string[], file: TakeoverFile): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(key(id), Buffer.from(JSON.stringify({ id, by, at: new Date().toISOString(), files, file } satisfies TakeoverBatch)));
  return id;
}

export async function readTakeoverBatch(id: string | undefined): Promise<TakeoverBatch | null> {
  if (!id || !RE.test(id)) return null;
  const buf = await readObject(key(id)).catch(() => null);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as TakeoverBatch;
    return v?.file && Array.isArray(v.file.suppliers) && Array.isArray(v.file.lines) ? v : null;
  } catch {
    return null;
  }
}

export async function removeTakeoverBatch(id: string): Promise<void> {
  if (RE.test(id)) await removeObjects([key(id)]);
}
