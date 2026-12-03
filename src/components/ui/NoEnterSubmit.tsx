"use client";

import { useEffect, useRef } from "react";
import { blocksImplicitSubmit } from "./enter-guard";

/**
 * 置いたフォームを Enter キーでは送信しないようにする (保存・確定はボタンを押したときだけ)。
 * お客様のご要望 2026-11-30「見積書を手入力で作成する際、Enter キーを複数回押しても保存・確定されないように」。
 * 現金出納帳の記帳・入金の登録も同じ (お客様のご要望 2026-12-03「金額等の入力で Enter キーを押すと記帳されてしまう」)。
 * フォームの先頭に <NoEnterSubmit /> を 1 つ置く (サーバーの画面のフォームのまま使える)。判定は enter-guard.ts
 * 画面を開いてすぐ (スクリプトが動く前) は、先頭に置いた押せない送信ボタンで止める
 * (ブラウザーの暗黙の送信は「最初の送信ボタンを押す」こと。それが押せないボタンなら送信しない)
 */
export function NoEnterSubmit() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const onKey = (e: KeyboardEvent) => {
      if (blocksImplicitSubmit(e, e.target as HTMLInputElement | null)) e.preventDefault();
    };
    form.addEventListener("keydown", onKey);
    return () => form.removeEventListener("keydown", onKey);
  }, []);
  return (
    <span ref={ref} hidden aria-hidden data-no-enter-submit>
      <button type="submit" disabled tabIndex={-1} />
    </span>
  );
}
