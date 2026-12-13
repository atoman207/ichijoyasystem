import "server-only";
import fsp from "node:fs/promises";
import path from "node:path";
import { revalidatePath } from "next/cache";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { putObject, readObject, removeObjects, storageDir } from "@/lib/storage";
import { getDb } from "@/lib/db/store";
import { aiEnabled } from "@/lib/ai/provider";
import { billMeta, canSeeNotice, findNotice } from "./inbox";
import { BILL_UPLOAD_MAX, intakeBill, readBillsLater } from "./intake";

/**
 * 画面から請求書の受信箱へ追加する (src/app/api/bills/upload と upload-part で共通。サーバーだけ)
 * ------------------------------------------------------------
 * - 9.5 MB までのファイルは 1 回で送る (/api/bills/upload)。それより大きなファイル (まとめてスキャンした 50 通ほどの PDF) は、
 *   画面が 8 MB ずつに分けて送り (/api/bills/upload-part。nginx の 1 回 10 MB の上限の中)、ここでつないでから取り込む。
 *   途中のかけらはファイルの置き場所の imports/bills-upload/<社員>/<送信の印>/ に置き、つないだら消す (1 日より古いかけらも消す)
 */

export const PART_SIZE = 8 * 1024 * 1024;
const PART_MAX = Math.ceil(BILL_UPLOAD_MAX / PART_SIZE) + 1;
const PART_DIR = "imports/bills-upload";

export interface UploadReply {
  status: number;
  body: { ok: boolean; ids?: string[]; existing?: string[]; skipped?: string[]; note?: string; error?: string; received?: number };
}

const err = (status: number, error: string): UploadReply => ({ status, body: { ok: false, error } });

/** つないだファイルを受信箱に入れる */
export async function intakeUpload(user: User, db: Database, f: { name: string; bytes: Buffer; storeId?: string; noticeId?: string }): Promise<UploadReply> {
  const notice = f.noticeId ? findNotice(db, f.noticeId) : undefined;
  if (f.noticeId && (!notice || !canSeeNotice(user, notice))) return err(404, "お知らせが見つかりません。");
  const asked = f.storeId ?? "";
  // 店長は自店舗の請求書として入れる。本部・管理者は選んだ店舗 (選ばなければ仕入先のいつもの店舗 → 本部)
  const storeId: StoreId | undefined = !canSeeAllStores(user) ? user.storeId : db.stores.some((s) => s.id === asked) ? asked : notice && notice.storeId !== "hq" ? notice.storeId : undefined;
  try {
    const r = await intakeBill({
      via: "upload",
      from: notice ? (notice.fromName ?? notice.service) : undefined,
      fromAddress: notice?.fromAddress,
      subject: notice?.subject,
      supplierId: notice?.supplierId,
      supplierBy: notice?.supplierId ? notice.supplierBy : undefined,
      storeId,
      noticeId: notice?.id,
      files: [{ name: f.name || "請求書", bytes: f.bytes }],
      userId: user.id,
    });
    readBillsLater(r.ids, user.id);
    revalidatePath("/payables/inbox");
    if (!r.ids.length && r.existing.length) return { status: 200, body: { ok: true, ids: [], existing: r.existing, skipped: r.skipped, note: `「${f.name}」は受信箱にあります (同じファイル)。` } };
    if (!r.ids.length) return err(400, r.skipped[0] ?? "取り込めませんでした。");
    // まとめてスキャンした PDF (文字がなく、まだ分けていない): このあと AI がページを見分けて請求書ごとに分ける
    const only = r.ids.length === 1 ? getDb().documents.find((d) => d.id === r.ids[0]) : undefined;
    const m = only ? billMeta(only) : undefined;
    const note = m && m.split === "unclear" && (m.totalPages ?? 1) > 1 ? `「${f.name}」(${m.totalPages} ページ) を受け取りました。${aiEnabled() ? "AI がページを見分けて請求書ごとに分け、横向き・逆さまのページを直してから読み取ります (50 通ほどで 10〜20 分。画面を閉じてもかまいません)。" : "「ページの分け方」で請求書ごとのページを入れてください。"}` : undefined;
    return { status: 200, body: { ok: true, ids: r.ids, existing: r.existing, skipped: r.skipped, ...(note ? { note } : {}) } };
  } catch (e) {
    console.error("[bills/upload] failed:", (e as Error).message);
    return err(500, "保存に失敗しました。時間をおいてもう一度お試しください。");
  }
}

/** 送信の印 (画面が作る 16〜32 文字の英数字) */
export const validUploadId = (v: string) => /^[a-z0-9]{16,32}$/.test(v);

const partKey = (userId: string, uploadId: string, index: number) => `${PART_DIR}/${userId.replace(/[^A-Za-z0-9_-]/g, "_")}/${uploadId}/${String(index).padStart(3, "0")}.part`;

/** 1 日より古い、つながなかったかけらを消す (この社員の分) */
async function cleanOld(userId: string): Promise<void> {
  const dir = path.join(storageDir(), PART_DIR, userId.replace(/[^A-Za-z0-9_-]/g, "_"));
  const list = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const limit = Date.now() - 24 * 3600 * 1000;
  for (const d of list) {
    if (!d.isDirectory()) continue;
    const st = await fsp.stat(path.join(dir, d.name)).catch(() => undefined);
    if (st && st.mtimeMs < limit) await fsp.rm(path.join(dir, d.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * かけらを 1 つ受け取る。最後のかけら (index = total - 1) を受け取ったら、すべてをつないで取り込む。
 * 同じかけらを送り直したとき (通信が切れたあとなど) は、同じ大きさなら受け取ったことにする
 */
export async function receivePart(user: User, db: Database, p: { uploadId: string; index: number; total: number; size: number; name: string; chunk: Buffer; storeId?: string; noticeId?: string }): Promise<UploadReply> {
  if (!validUploadId(p.uploadId)) return err(400, "送信の印が正しくありません。画面を読み込み直してください。");
  if (!Number.isInteger(p.total) || p.total < 1 || p.total > PART_MAX || !Number.isInteger(p.index) || p.index < 0 || p.index >= p.total) return err(400, "ファイルの分け方が正しくありません。");
  if (!Number.isFinite(p.size) || p.size <= 0) return err(400, "ファイルの大きさが正しくありません。");
  if (p.size > BILL_UPLOAD_MAX) return err(413, `「${p.name}」は ${(p.size / 1048576).toFixed(1)} MB あります。1 ファイル ${Math.round(BILL_UPLOAD_MAX / 1048576)} MB までです (いくつかの PDF に分けてください)。`);
  if (!p.chunk.length || p.chunk.length > PART_SIZE) return err(400, "ファイルのかけらの大きさが正しくありません。");
  if (p.index === 0) await cleanOld(user.id);
  const key = partKey(user.id, p.uploadId, p.index);
  try {
    await putObject(key, p.chunk);
  } catch {
    const had = await readObject(key);
    if (!had || had.length !== p.chunk.length) return err(409, "同じかけらが 2 回届きました。もう一度最初から送ってください。");
  }
  if (p.index < p.total - 1) return { status: 200, body: { ok: true, received: p.index + 1 } };
  // 最後のかけら: すべてそろっているか確かめてつなぐ
  const keys = Array.from({ length: p.total }, (_, i) => partKey(user.id, p.uploadId, i));
  const chunks: Buffer[] = [];
  for (const k of keys) {
    const b = await readObject(k);
    if (!b) {
      await removeObjects(keys);
      return err(400, "ファイルの一部が届いていません。もう一度送ってください。");
    }
    chunks.push(b);
  }
  await removeObjects(keys);
  await fsp.rm(path.join(storageDir(), path.dirname(keys[0])), { recursive: true, force: true }).catch(() => undefined);
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== p.size) return err(400, `ファイルの大きさが合いません (${bytes.length} / ${p.size} バイト)。もう一度送ってください。`);
  return intakeUpload(user, db, { name: p.name, bytes, storeId: p.storeId, noticeId: p.noticeId });
}
