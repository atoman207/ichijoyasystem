"use client";

import { useEffect } from "react";

const LATIN_TYPES = new Set(["password", "email", "number", "tel", "url", "date", "time", "datetime-local", "month", "week", "hidden", "checkbox", "radio", "file", "submit", "button", "reset", "range", "color"]);

function latinField(el: HTMLInputElement): boolean {
  if (LATIN_TYPES.has(el.type)) return true;
  const mode = (el.inputMode || "").toLowerCase();
  if (mode === "numeric" || mode === "decimal" || mode === "tel" || mode === "email" || mode === "url") return true;
  const ac = (el.autocomplete || "").toLowerCase();
  return ac === "username" || ac === "email" || ac === "current-password" || ac === "new-password";
}

function applyJa(el: EventTarget | null) {
  if (el instanceof HTMLTextAreaElement) {
    if (!el.lang) el.lang = "ja";
    return;
  }
  if (el instanceof HTMLInputElement && !latinField(el) && !el.lang) el.lang = "ja";
}

/**
 * パソコンの文字入力を、できる限り日本語 (ひらがな) で始められるようにする (お客様のご要望 2026-12-23「■6」)。
 * OS の入力方式を完全には切り替えられないが、欄の lang="ja" で Windows などの IME が日本語を選びやすくなる
 */
export function JapaneseIme() {
  useEffect(() => {
    const onFocus = (e: FocusEvent) => applyJa(e.target);
    document.addEventListener("focusin", onFocus);
    document.querySelectorAll("input, textarea").forEach(applyJa);
    return () => document.removeEventListener("focusin", onFocus);
  }, []);
  return null;
}
