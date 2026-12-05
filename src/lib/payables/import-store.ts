import "server-only";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { readStatementFile } from "@/lib/statements/read";
import { readPurchaseTables, type PiExclude, type PiRow } from "./purchase-import";
import { parseTransferStatementText, readTransferStatementTable, type TransferStatement } from "./transfer-statement";

/**
 * 11 月の買掛金の締めの読み込み (月の仕入の一覧・銀行の総合振込の明細) の一時保存 (確認の画面 → 登録。storage.ts の imports/payables/)。
 * 登録するか、やめると消す
 */

const RE = /^[0-9a-f]{16}$/;
type Kind = "purchases" | "statement";
const key = (kind: Kind, id: string) => `imports/payables/${kind}-${id}.json`;

export interface PurchaseImportBatch {
  id: string;
  by: string;
  at: string;
  files: string[];
  rows: PiRow[];
  problems: string[];
  month?: string;
  exclude?: PiExclude[];
}

export interface StatementImportBatch {
  id: string;
  by: string;
  at: string;
  file: string;
  statement: TransferStatement;
  /** 明細の No. → 仕入先 (選んだもの) */
  assign?: Record<string, string>;
}

/** 保存して ID を返す。直したもの (value.id あり) も新しい ID で保存し、前のものを消す (保存先は上書きできないため) */
async function save<T extends { id: string }>(kind: Kind, value: Omit<T, "id"> & { id?: string }): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(key(kind, id), Buffer.from(JSON.stringify({ ...value, id })));
  if (value.id && RE.test(value.id)) await removeObjects([key(kind, value.id)]);
  return id;
}

async function read<T>(kind: Kind, id: string | undefined, ok: (v: T) => boolean): Promise<T | null> {
  if (!id || !RE.test(id)) return null;
  const buf = await readObject(key(kind, id)).catch(() => null);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as T;
    return v && ok(v) ? v : null;
  } catch {
    return null;
  }
}

export const savePurchaseImport = (v: Omit<PurchaseImportBatch, "id"> & { id?: string }) => save<PurchaseImportBatch>("purchases", v);
export const readPurchaseImport = (id: string | undefined) => read<PurchaseImportBatch>("purchases", id, (v) => Array.isArray(v.rows));
export const saveStatementImport = (v: Omit<StatementImportBatch, "id"> & { id?: string }) => save<StatementImportBatch>("statement", v);
export const readStatementImport = (id: string | undefined) => read<StatementImportBatch>("statement", id, (v) => Boolean(v.statement && Array.isArray(v.statement.rows)));
export async function removeImport(kind: Kind, id: string): Promise<void> {
  if (RE.test(id)) await removeObjects([key(kind, id)]);
}

/** 月の仕入の一覧のファイル (CSV・Excel) を読む */
export function readPurchaseFiles(files: { name: string; bytes: Uint8Array }[], refDate: string): { rows: PiRow[]; problems: string[] } {
  const tables = files.flatMap((f) => readStatementFile(f.name, Buffer.from(f.bytes)).map((t) => ({ name: t.sheet ? `${f.name} / ${t.sheet}` : f.name, rows: t.rows })));
  const r = readPurchaseTables(tables, { refDate });
  return { rows: r.rows, problems: r.problems };
}

/** pdftotext -layout (文字の位置をそろえた文字)。ないとき・読めないときは例外 */
function pdfLayoutText(pdf: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("pdftotext", ["-layout", "-enc", "UTF-8", "-q", "-", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > 20 * 1024 * 1024) child.kill("SIGKILL");
      else out.push(b);
    });
    child.stderr.on("data", () => undefined);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new Error(`pdftotext ${code ?? "中断"}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(pdf);
  });
}

/** 銀行の総合振込の明細のファイル (文字のある PDF・CSV・Excel) を読む。読めなければ error */
export async function readStatementFileOf(name: string, bytes: Uint8Array, refDate: string): Promise<{ statement?: TransferStatement; error?: string }> {
  const buf = Buffer.from(bytes);
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") {
    let text: string;
    try {
      text = await pdfLayoutText(buf);
    } catch {
      return { error: "PDF を読めませんでした (壊れているか、パスワードがかかっています)。銀行の画面で保存し直した PDF か、CSV を選んでください" };
    }
    const st = parseTransferStatementText(text, { refDate });
    return st ? { statement: st } : { error: "「総合振込送信データ一覧」の形が読み取れませんでした (文字のない PDF・写真は読めません)。銀行の画面で保存した PDF か、CSV を選んでください" };
  }
  for (const t of readStatementFile(name, buf)) {
    const st = readTransferStatementTable(t.rows, { refDate });
    if (st) return { statement: st };
  }
  return { error: "総合振込の明細の列 (受取人名・口座番号・振込金額・振込指定日) が見つかりません" };
}
