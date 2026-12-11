import { readObject } from "@/lib/storage";

/** 預けた以前の棚卸表 (storage の imports/stocktake/<キー>.xlsx と .json。取り込むか閉じると消す) */
export const IMPORT_KEY_RE = /^st[0-9a-f]{16}$/;
export const importFileKey = (key: string, ext: "xlsx" | "json") => `imports/stocktake/${key}.${ext}`;
export const IMPORT_MAX = 4 * 1024 * 1024;

export async function readImportFile(key: string): Promise<{ name: string; userId: string; buf: Buffer } | null> {
  if (!IMPORT_KEY_RE.test(key)) return null;
  const meta = await readObject(importFileKey(key, "json"));
  const buf = await readObject(importFileKey(key, "xlsx"));
  if (!meta || !buf) return null;
  const m = JSON.parse(meta.toString("utf8")) as { name: string; userId: string };
  return { name: m.name, userId: m.userId, buf };
}
