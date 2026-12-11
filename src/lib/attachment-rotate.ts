import "server-only";

/**
 * 取り込んだ写真の向きを 90 度単位で回して保存する (お客様のご要望 2026-12-11「■9」)
 * ------------------------------------------------------------
 * 写真の本体を回した画像に置き換え、縮小画像も作り直す (保存先のキーは新しくする = 前の向きの画像がブラウザに残らない)。
 * JPEG・PNG・WebP だけ (GIF・PDF などは回さない)。撮影の向きの情報 (EXIF) は先に反映してから回す。
 * キーの名前: <元の場所>/<ID>_r<回数>.<拡張子> と <ID>_r<回数>_thumb.jpg (回数 = 何回目の保存か。画面の URL の版 = attachmentRev)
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
  let pipe = sharp(input, { failOn: "none" }).autoOrient();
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
  const m = /_r(\d+)\.[a-z0-9]+$/i.exec(storageKey);
  return m ? Number(m[1]) : 0;
}

/** 回した画像の新しいキー (元のフォルダー・元の拡張子のまま) */
export function rotatedKeys(storageKey: string, id: string): { key: string; thumbKey: string } {
  const dir = storageKey.includes("/") ? storageKey.slice(0, storageKey.lastIndexOf("/")) : "";
  const ext = /\.([a-z0-9]+)$/i.exec(storageKey)?.[1] ?? "jpg";
  const n = rotationCount(storageKey) + 1;
  const base = `${dir ? `${dir}/` : ""}${id}_r${n}`;
  return { key: `${base}.${ext}`, thumbKey: `${base}_thumb.jpg` };
}
