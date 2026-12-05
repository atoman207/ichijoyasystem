import "server-only";
import { randomBytes } from "node:crypto";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { xlsxRows } from "@/lib/survey-workbook/read";
import { readXlsx } from "@/lib/xlsx";
import { readTakeover, type TakeoverFile, type TakeoverOverride } from "./takeover";

/** 仕入先・買掛残高の引き継ぎの、読み込んだ表の一時保存 (確認の画面 → 取り込む。storage.ts の imports/payables/)。取り込むか、やめると消す */

const RE = /^[0-9a-f]{16}$/;
const key = (id: string) => `imports/payables/${id}.json`;

export interface TakeoverBatch {
  id: string;
  by: string;
  at: string;
  files: string[];
  file: TakeoverFile;
  /** 残高の手直し (確認の画面で入れたもの) */
  overrides?: TakeoverOverride[];
}

/** 従来の買掛一覧の月の写しのシート (「8.9」= 令和8年9月) */
const LEDGER_SHEET = /^\s*(?:R|令和)?\s*(\d{1,2})\.(\d{1,2})\s*$/;

/**
 * 必要なシートだけを読む (取引先マスター・月別買掛入力・支払予定表の月のシート・従来の買掛一覧の一番新しい月のシート)。
 * 買掛一覧は月ごとに 1 万行を超える写しのシートがあるので、一番新しい月の 1 枚だけを読む
 */
export function readTakeoverXlsx(files: { name: string; bytes: Uint8Array }[]): TakeoverFile {
  const tables = files.flatMap((f) => {
    const buf = Buffer.from(f.bytes);
    const names: string[] = [];
    readXlsx(buf, { sheet: (n) => (names.push(n), false) });
    const ledger = names
      .map((n) => ({ n, m: n.normalize("NFKC").match(LEDGER_SHEET) }))
      .filter((x) => x.m && Number(x.m[2]) >= 1 && Number(x.m[2]) <= 12)
      .sort((a, b) => Number(b.m![1]) * 12 + Number(b.m![2]) - (Number(a.m![1]) * 12 + Number(a.m![2])))[0]?.n;
    return readXlsx(buf, { sheet: (n) => n === ledger || /取引先|マスタ|買掛|\d{4}\.\d{1,2}\s*$/.test(n.normalize("NFKC")) }).map((s) => ({ name: `${f.name} / ${s.name}`, rows: xlsxRows(s.rows) }));
  });
  return readTakeover(tables);
}

export async function saveTakeoverBatch(by: string, files: string[], file: TakeoverFile): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(key(id), Buffer.from(JSON.stringify({ id, by, at: new Date().toISOString(), files, file } satisfies TakeoverBatch)));
  return id;
}

/** 読み込んだ表に残高の手直しを残す (保存先は上書きできないため、新しい ID で保存して前のものを消す。新しい ID を返す) */
export async function saveTakeoverOverrides(batch: TakeoverBatch, overrides: TakeoverOverride[]): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(key(id), Buffer.from(JSON.stringify({ ...batch, id, overrides } satisfies TakeoverBatch)));
  if (RE.test(batch.id)) await removeObjects([key(batch.id)]);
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
