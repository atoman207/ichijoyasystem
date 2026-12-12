/**
 * 資料・写真のフォルダの名前 (お客様のご要望 2026-12-13「■6」。import なし = 画面とサーバーで共通)
 * ------------------------------------------------------------
 * フォルダは 1 段だけ (フォルダの中にフォルダは作らない)。名前は前後の空白を外し、続く空白は 1 つにし、
 * 使えない文字 (/ \ と制御文字) は外す。「すべて」「未分類」は画面の絞り込みの名前なので使わない
 */

export const FOLDER_NAME_MAX = 30;

/** 画面の絞り込みで「未分類 (フォルダに入っていない)」を表す値 */
export const FOLDER_NONE = "__none__";

const RESERVED = new Set(["すべて", "未分類", FOLDER_NONE]);

/** フォルダの名前を整える。使えない名前は error */
export function cleanFolderName(raw: unknown): { name?: string; error?: string } {
  const name = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f/\\]/g, " ")
    .replace(/[\s　]+/g, " ")
    .trim();
  if (!name) return { error: "フォルダの名前を入力してください。" };
  if (Array.from(name).length > FOLDER_NAME_MAX) return { error: `フォルダの名前は ${FOLDER_NAME_MAX} 文字までにしてください。` };
  if (RESERVED.has(name)) return { error: `「${name}」はフォルダの名前に使えません。` };
  return { name };
}

/** 同じフォルダか (全角・半角の英数字・大文字小文字の違いは同じとみなす) */
export function sameFolder(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  return a.normalize("NFKC").toLowerCase() === b.normalize("NFKC").toLowerCase();
}

/** フォルダの並び (名前の順。日本語の読み順に近い並び) */
export function sortFolders<T extends { name: string }>(list: T[]): T[] {
  return [...list].sort((x, y) => x.name.localeCompare(y.name, "ja", { numeric: true }));
}
