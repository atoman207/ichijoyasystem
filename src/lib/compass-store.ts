import { putObject, readObject } from "@/lib/storage";
import { normalizeCompassData, type CompassData } from "@/lib/compass-check";

/**
 * コンパスの売上 (伝票・月の集計表) の保存先: サーバーのディスク (storage.ts の imports/compass/data.json)。
 * コンパスは 2026-11-30 で使い終わったため、最後に出力していただいたデータを 1 つだけ持つ (Supabase には入れない)。
 * 保存は開発担当の /api/cron/data-fix?task=compass-check&apply=1、照合の計算は compass-check.ts
 */
const KEY = "imports/compass/data.json";

export async function readCompassData(): Promise<CompassData | null> {
  const buf = await readObject(KEY).catch(() => null);
  if (!buf) return null;
  try {
    const raw = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    const data = normalizeCompassData(raw);
    return data ? { ...data, ...(typeof raw.savedAt === "string" ? { savedAt: raw.savedAt } : {}) } : null;
  } catch {
    return null;
  }
}

export async function saveCompassData(data: CompassData, savedAt: string): Promise<void> {
  await putObject(KEY, Buffer.from(JSON.stringify({ ...data, savedAt })));
}
