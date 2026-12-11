import "server-only";
import { randomBytes } from "node:crypto";
import { putObject, readObject } from "@/lib/storage";
import type { PlanAreaCopies } from "./model";

/**
 * 計画の行の「部数表のファイルから読み込む」で読んだ部数の一時保存 (storage の imports/promo-plan/line/)。
 * 計画の行の画面が開いて欄に入れる (保存するまで計画の行は変わらない)。読めるのは読み込んだ本人だけ・1 日まで
 */
export interface StagedLineFile {
  by: string;
  at: string;
  vendorId: string;
  names: string[];
  areas: PlanAreaCopies[];
  total: number;
  /** 区域表のエリアに当たらなかった部数 */
  free: number;
  label?: string;
  warnings: string[];
}

const keyOf = (key: string) => `imports/promo-plan/line/${key}.json`;

export async function stageLineFile(v: StagedLineFile): Promise<string> {
  const key = randomBytes(8).toString("hex");
  await putObject(keyOf(key), Buffer.from(JSON.stringify(v)));
  return key;
}

export async function readStagedLineFile(key: string, userId: string): Promise<StagedLineFile | undefined> {
  if (!/^[a-f0-9]{16}$/.test(key)) return undefined;
  const buf = await readObject(keyOf(key));
  if (!buf) return undefined;
  try {
    const v = JSON.parse(buf.toString("utf8")) as StagedLineFile;
    if (v.by !== userId || !(Date.now() - Date.parse(v.at) < 86400000)) return undefined;
    return v;
  } catch {
    return undefined;
  }
}
