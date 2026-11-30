"use client";

import { useEffect, useRef } from "react";
import { blocksImplicitSubmit } from "./enter-guard";

/**
 * 置いたフォームを Enter キーでは送信しないようにする (保存・確定はボタンを押したときだけ)。
 * お客様のご要望 2026-11-30「見積書を手入力で作成する際、Enter キーを複数回押しても保存・確定されないように」。
 * フォームの中に <NoEnterSubmit /> を 1 つ置く (サーバーの画面のフォームのまま使える)。判定は enter-guard.ts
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
  return <span ref={ref} hidden aria-hidden data-no-enter-submit />;
}
