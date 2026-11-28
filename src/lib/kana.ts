/**
 * フリガナの表記をカタカナにそろえる (お客様のご要望 2026-11-28「■6 フリガナの表記統一」)
 * ------------------------------------------------------------
 * 手入力・AI の読み取り・取込のどれでも、ひらがなで入ったフリガナを保存の前にカタカナにする。
 * 半角カタカナは全角に (NFKC)。漢字・英数字・記号はそのまま。import のない関数 (画面・サーバー・テストで共通)
 */

const HIRAGANA = /[ぁ-ゖゝゞ]/g;

/** ひらがな → カタカナ (ゝゞ → ヽヾ)。半角カタカナは全角にする */
export function toKatakana(s: string): string {
  return s.normalize("NFKC").replace(HIRAGANA, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

/** 保存するフリガナ (空は undefined のまま。ひらがな・半角カタカナが入っていればカタカナにする) */
export function kanaForSave<T extends string | undefined | null>(v: T): T {
  if (typeof v !== "string" || !v) return v;
  return toKatakana(v) as T;
}

/** カタカナにそろえる必要があるか (ひらがな・半角カタカナを含む) */
export function needsKatakana(v: string | undefined | null): boolean {
  if (!v) return false;
  return /[ぁ-ゖゝゞｦ-ﾟ]/.test(v);
}
