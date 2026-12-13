import "server-only";
import { createHash } from "node:crypto";
import { putObject, readObject } from "@/lib/storage";
import type { EvidenceDoc, EvidenceFile } from "./evidence";

/**
 * 証憑のファイルの保存 (サーバーだけ。src/lib/evidence/evidence.ts)。mutate の前に呼び、返した EvidenceFile を addEvidence に渡す。
 * ファイルは消さない (訂正・削除は記録の履歴だけ)。1 件 12 ファイル・1 ファイル 30 MB まで (請求書の受信箱に画面から取り込むまとめてスキャンした PDF は maxBytes で 150 MB まで)
 */

export const EVIDENCE_FILE_MAX = 30 * 1024 * 1024;
const MAX_FILES = 12;

const SNIFF: [RegExp | ((b: Buffer) => boolean), string, string][] = [
  [(b) => b.subarray(0, 1024).toString("latin1").includes("%PDF-"), "application/pdf", "pdf"],
  [(b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, "image/jpeg", "jpg"],
  [(b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png", "png"],
  [(b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP", "image/webp", "webp"],
  [(b) => b.subarray(0, 4).toString("latin1") === "GIF8", "image/gif", "gif"],
  [(b) => b.subarray(4, 12).toString("latin1").startsWith("ftyphei") || b.subarray(4, 12).toString("latin1").startsWith("ftypmif"), "image/heic", "heic"],
];

const BY_EXT: Record<string, string> = {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  eml: "message/rfc822",
  html: "text/html",
  htm: "text/html",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  json: "application/json",
};

/** ファイルの種類 (中身から。分からなければ拡張子から。それでも分からなければ application/octet-stream) */
export function evidenceType(name: string, bytes: Buffer): string {
  for (const [test, type] of SNIFF) if (typeof test === "function" ? test(bytes) : test.test(name)) return type;
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  return BY_EXT[ext] ?? "application/octet-stream";
}

const safeName = (name: string) => (name.normalize("NFKC").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").slice(-100) || "file");

/** ファイルを保存して記録の項目を返す。種類が分からない・大きすぎるファイルは除き、skipped に理由 */
export async function putEvidenceFiles(id: string, month: string, files: { name: string; bytes: Buffer; type?: string }[], opts: { maxBytes?: number } = {}): Promise<{ files: EvidenceFile[]; skipped: string[] }> {
  const max = opts.maxBytes ?? EVIDENCE_FILE_MAX;
  const out: EvidenceFile[] = [];
  const skipped: string[] = [];
  for (const [i, f] of files.slice(0, MAX_FILES).entries()) {
    if (!f.bytes.length) {
      skipped.push(`${f.name}: 空のファイル`);
      continue;
    }
    if (f.bytes.length > max) {
      skipped.push(`${f.name}: ${Math.round(max / 1048576)} MB を超えています`);
      continue;
    }
    const name = safeName(f.name);
    const key = `evidence/${month}/${id}/${i + 1}-${name}`;
    await putObject(key, f.bytes);
    out.push({ key, name, type: f.type || evidenceType(name, f.bytes), size: f.bytes.length, sha256: createHash("sha256").update(f.bytes).digest("hex") });
  }
  if (files.length > MAX_FILES) skipped.push(`ファイルは 1 件 ${MAX_FILES} 個までです (${files.length - MAX_FILES} 個は保存していません)`);
  return { files: out, skipped };
}

/** 保存した文字のファイル (メールの本文など) を作る */
export const textFile = (name: string, text: string) => ({ name, bytes: Buffer.from(text, "utf8"), type: "text/plain; charset=utf-8" });

/** 証憑のファイルを読む (権限の確認は呼ぶ側) */
export async function readEvidenceFile(d: Pick<EvidenceDoc, "files">, n: number): Promise<{ file: EvidenceFile; bytes: Buffer } | null> {
  const file = d.files[n];
  if (!file) return null;
  const bytes = await readObject(file.key);
  return bytes ? { file, bytes } : null;
}
