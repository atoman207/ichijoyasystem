import "server-only";
import fs from "node:fs";
import path from "node:path";

/**
 * いま動いているアプリの組み立ての印 (.next/BUILD_ID)。新しい版を公開すると変わる。
 * 開いたままの画面 (店舗の打刻端末など) が、自分より新しい版が動いていると知って読み込み直すのに使う
 * (以前の版の画面からは、サーバーの操作 (Server Action) が呼べなくなるため。お客様のご要望 2026-12-11「■4」)
 */
let cached: string | undefined;

export function buildId(): string {
  if (cached !== undefined) return cached;
  try {
    cached = fs.readFileSync(path.join(process.cwd(), ".next", "BUILD_ID"), "utf8").trim().slice(0, 64) || "dev";
  } catch {
    cached = "dev";
  }
  return cached;
}
