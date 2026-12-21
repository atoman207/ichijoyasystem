import "server-only";
import { spawn } from "node:child_process";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { parseCastimeText, type CastimeParse, type CastimeRecord } from "./castime-record";

/**
 * キャスタイムの勤務記録表 (PDF) の文字の取り出しと、読み取った記録の保存 (サーバーだけ)
 * 記録は月ごとに storage.ts の imports/castime/<YYYY-MM>.json (出勤表の表示・勤務表の作り直しに使う。取り込み直すと置き換える)
 */

const key = (ym: string) => `imports/castime/${ym}.json`;

export interface CastimeFile {
  yearMonth: string;
  fileName: string;
  by: string;
  at: string;
  records: CastimeRecord[];
}

/** PDF の文字 (pdftotext -layout)。読めないときは例外 */
export function pdfLayoutText(pdf: Buffer): Promise<string> {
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

/** 勤務記録表の PDF を読む */
export async function readCastimePdf(pdf: Buffer): Promise<CastimeParse> {
  let text: string;
  try {
    text = await pdfLayoutText(pdf);
  } catch {
    return { records: [], problems: ["PDF を読めませんでした (壊れているか、パスワードがかかっています)。キャスタイムで出力し直した PDF を選んでください"] };
  }
  return parseCastimeText(text);
}

export const isPdf = (name: string, bytes: Uint8Array) => Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF") || /\.pdf$/i.test(name);

export async function saveCastimeFile(f: CastimeFile): Promise<void> {
  if (!/^\d{4}-\d{2}$/.test(f.yearMonth)) return;
  // ストレージは同じキーへの上書きを断るため、前のものを消してから書く
  await removeObjects([key(f.yearMonth)]);
  await putObject(key(f.yearMonth), Buffer.from(JSON.stringify(f)));
}

export async function readCastimeFile(ym: string | undefined): Promise<CastimeFile | null> {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return null;
  const buf = await readObject(key(ym)).catch(() => null);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as CastimeFile;
    return v && Array.isArray(v.records) ? v : null;
  } catch {
    return null;
  }
}
