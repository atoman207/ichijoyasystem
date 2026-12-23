/** アンケートはがきをまとめて読み取る画面の一時保存 (storage の imports/postcards/<社員>/<キー>.<拡張子>。読み取りが終わったら消す) */

export const POSTCARD_UPLOAD_MAX = Math.floor(9.5 * 1024 * 1024);
/** 1 つの PDF のページ (= はがき) の上限 */
export const POSTCARD_MAX_PAGES = 60;

export interface PostcardUpload {
  name: string;
  ext: string;
  pages: number;
  storeId: string;
  /** 集計月 (消印の月。YYYY-MM) */
  countMonth?: string;
  at: string;
}

export const POSTCARD_KEY_RE = /^pc[0-9a-f]{16}$/;

export function postcardUploadKey(userId: string, key: string, ext: string): string {
  return `imports/postcards/${userId.replace(/[^A-Za-z0-9_-]/g, "_")}/${key}.${ext}`;
}
