import "server-only";

/**
 * 取り込んだ写真の向きを 90 度単位で回して保存する (お客様のご要望 2026-12-11「■9」)
 * ------------------------------------------------------------
 * 写真の本体を回した画像に置き換え、縮小画像も作り直す (保存先のキーは新しくする = 前の向きの画像がブラウザに残らない)。
 * JPEG・PNG・WebP だけ (GIF・PDF などは回さない)。撮影の向きの情報 (EXIF) は先に反映してから回す。壊れた画像 (途中で切れた画像) は回さない。
 * キーの名前: <元の場所>/<ID>_r<回数>-<印>.<拡張子> と <ID>_r<回数>-<印>_thumb.jpg
 * (回数 = 何回目の保存か = 画面の URL の版。印 = 保存ごとに違う文字。同時に 2 人が保存しても、ほかの人のファイルを上書き・削除しない)。
 * 登録したときの写真 (<元の場所>/<ID>.<拡張子>) は消さずに残す (originalKeys)。途中の向きのファイルだけ、次に回したときに消す
 */

export const ROTATABLE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** 縮小画像の長い辺 (写真の登録 image-prep.ts と同じ) */
const THUMB_EDGE = 480;

export interface RotatedImage {
  body: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
}

/** turns = 右回りに 90 度を何回 (1 = 右に 90 度・2 = 180 度・3 = 左に 90 度) */
export async function rotateImage(input: Buffer, contentType: string, turns: number): Promise<RotatedImage> {
  const sharp = (await import("sharp")).default;
  const deg = (((Math.round(turns) % 4) + 4) % 4) * 90;
  let pipe = sharp(input, { failOn: "truncated" }).autoOrient();
  if (deg) pipe = pipe.rotate(deg);
  if (contentType === "image/png") pipe = pipe.png({ compressionLevel: 9 });
  else if (contentType === "image/webp") pipe = pipe.webp({ quality: 90 });
  else pipe = pipe.jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
  const { data, info } = await pipe.toBuffer({ resolveWithObject: true });
  const thumb = await sharp(data).resize({ width: THUMB_EDGE, height: THUMB_EDGE, fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 72 }).toBuffer();
  return { body: data, thumb, width: info.width, height: info.height };
}

/** 保存の回数 (キーの _r<回数>。回していない写真は 0) */
export function rotationCount(storageKey: string): number {
  const m = /_r(\d+)(?:-[a-z0-9]+)?\.[a-z0-9]+$/i.exec(storageKey);
  return m ? Number(m[1]) : 0;
}

/** 回した画像の新しいキー (元のフォルダー・元の拡張子のまま)。token = 保存ごとに違う文字 (英小文字・数字) */
export function rotatedKeys(storageKey: string, id: string, token: string): { key: string; thumbKey: string; rev: number } {
  const dir = storageKey.includes("/") ? storageKey.slice(0, storageKey.lastIndexOf("/")) : "";
  const ext = /\.([a-z0-9]+)$/i.exec(storageKey)?.[1] ?? "jpg";
  const n = rotationCount(storageKey) + 1;
  const tok = token.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "x";
  const base = `${dir ? `${dir}/` : ""}${id}_r${n}-${tok}`;
  return { key: `${base}.${ext}`, thumbKey: `${base}_thumb.jpg`, rev: n };
}

/** 回したファイルか (登録したときのファイルではない) */
export const isRotatedKey = (key: string | undefined) => Boolean(key) && rotationCount(key!) > 0;

/**
 * 回した写真の、登録したときのファイル (<元の場所>/<ID>.<拡張子> と <ID>_thumb.jpg)。回していなければ空。
 * 回したあとも残しておき、写真を削除したときに一緒に消す
 */
export function originalKeys(a: { id: string; storageKey: string }): string[] {
  if (!isRotatedKey(a.storageKey)) return [];
  const dir = a.storageKey.includes("/") ? a.storageKey.slice(0, a.storageKey.lastIndexOf("/")) : "";
  const ext = /\.([a-z0-9]+)$/i.exec(a.storageKey)?.[1] ?? "jpg";
  const base = `${dir ? `${dir}/` : ""}${a.id}`;
  return [`${base}.${ext}`, `${base}_thumb.jpg`];
}
