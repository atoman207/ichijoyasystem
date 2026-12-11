import "server-only";
import type { User } from "@/lib/db/types";
import type { SharedFile } from "@/lib/db/types-shared";
import { MAX_ATTACHMENT_BYTES, MAX_THUMB_BYTES, UserError, detectType, type IncomingFile } from "@/lib/attachments";
import { newId, nowIso } from "@/lib/db/store";
import { putObject, removeObjects } from "@/lib/storage";

/**
 * 共有の表の写真・ファイルの本体 (VPS のディスク。storage.ts の shared-tables/files/<表>/<ID>.<拡張子>)。
 * 台帳は行のセル (SharedFile[])。表示は /api/tables/files/<行>/<ファイル> (表を見られる人だけ)。
 * 取込の元のファイルの控えは shared-tables/imports/<取込の ID>/<ファイル名>
 */

export async function storeSharedFile(opts: { user: User; tableId: string; file: IncomingFile; thumb?: IncomingFile | null }): Promise<SharedFile> {
  const { file } = opts;
  const t = detectType(file.name, file.type);
  if (!t) throw new UserError(`「${file.name}」は登録できない形式です (写真・PDF・Office の文書など)。`);
  if (!file.bytes.length) throw new UserError(`「${file.name}」が空のファイルです。`);
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) throw new UserError(`「${file.name}」は ${(file.bytes.length / 1048576).toFixed(1)} MB です。1 件 4 MB までにしてください (写真は画面から登録すると自動で縮小します)。`);
  const id = newId("stf");
  const safeTable = opts.tableId.replace(/[^A-Za-z0-9_-]/g, "");
  const key = `shared-tables/files/${safeTable}/${id}.${t.ext}`;
  const useThumb = t.photo && opts.thumb && opts.thumb.bytes.length > 0 && opts.thumb.bytes.length <= MAX_THUMB_BYTES;
  const thumbKey = useThumb ? `shared-tables/files/${safeTable}/${id}_thumb.jpg` : undefined;
  await putObject(key, file.bytes);
  if (thumbKey) {
    try {
      await putObject(thumbKey, opts.thumb!.bytes);
    } catch (err) {
      await removeObjects([key]).catch(() => undefined);
      throw err;
    }
  }
  return { id, key, thumbKey, fileName: file.name.slice(0, 200), contentType: t.contentType, size: file.bytes.length, uploadedBy: opts.user.id, uploadedAt: nowIso() };
}

export async function discardSharedFiles(list: Pick<SharedFile, "key" | "thumbKey">[]): Promise<void> {
  await removeObjects(list.flatMap((p) => [p.key, p.thumbKey ?? ""]).filter(Boolean)).catch((err) => console.warn("[shared-tables] cleanup failed:", (err as Error).message));
}

/** 取込の元のファイルの控えのキー */
export const importFileKey = (importId: string, fileName: string) => `shared-tables/imports/${importId.replace(/[^A-Za-z0-9_-]/g, "")}/${fileName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120) || "file"}`;
