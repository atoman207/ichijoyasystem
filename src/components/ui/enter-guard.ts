/**
 * Enter キーでフォームを送信させないかの判定 (import なし。NoEnterSubmit とテストが使う)
 * ------------------------------------------------------------
 * お客様のご要望 2026-11-30「見積書を手入力で作成する際、Enter キーを複数回押しても保存・確定されないように。
 * 保存・確定ボタンを押した場合のみ確定する」。
 * 文字の入力欄で Enter を押すと、ブラウザーはフォームの最初の送信ボタンを押したことにする (暗黙の送信)。
 * 日本語の変換の確定で Enter を続けて押すと、意図せず下書き保存・確定になっていた。
 * 現金出納帳・入金の登録でも同じ (お客様のご要望 2026-12-03: 金額の入力で Enter を押して誤って記帳していた)。
 * 止めるのは 1 行の入力欄 (input) の Enter だけ:
 *  - 変換中の Enter (isComposing・keyCode 229) は変換の確定なので触らない (止めると文字が確定しない端末がある)
 *  - 複数行の欄 (textarea) の Enter は改行なので止めない
 *  - ボタン (button・input の submit / button / reset / image) にフォーカスがあるときの Enter は「ボタンを押す」なので止めない
 *  - ファイルの選択 (input type=file) と選択の欄 (select) は送信しないので触らない
 */

/** 送信のボタンとして働く input の type */
const BUTTON_TYPES = new Set(["submit", "button", "reset", "image", "file"]);

export interface EnterKeyLike {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
}

export interface TargetLike {
  tagName?: string;
  type?: string;
}

/** この Enter を止める (preventDefault する) か */
export function blocksImplicitSubmit(e: EnterKeyLike, target: TargetLike | null | undefined): boolean {
  if (e.key !== "Enter") return false;
  if (e.isComposing || e.keyCode === 229) return false;
  if (!target || String(target.tagName ?? "").toUpperCase() !== "INPUT") return false;
  return !BUTTON_TYPES.has(String(target.type ?? "text").toLowerCase());
}
