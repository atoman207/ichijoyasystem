"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { LANDING_PATH } from "@/lib/landing";
import { nextStack, parentPath } from "@/lib/back-stack";

/**
 * 前の画面に戻る (お客様のご要望 2026-12-04「■3」: スマートフォンで、どの画面からも前の画面に戻れるように)
 * ------------------------------------------------------------
 * ホーム画面に追加したアプリ (iPhone) にはブラウザーの「戻る」がないため、スマートフォン・タブレット (画面の幅が狭い・指で操作する端末) で
 * 本文のいちばん上に「‹ 前の画面に戻る」を出す。パソコンはブラウザー・アプリの戻るがあるので出さない。
 * - このタブでシステムの中を移動してきた → ブラウザーの履歴を 1 つ戻る (前の画面の表示のまま)
 * - 通知・ほかのアプリのリンクから直接開いた (このタブに前の画面がない) → 1 つ上の画面 (/inquiries/<ID> → /inquiries)。
 *   最初の画面 (予定表)・ホームでは出さない
 * 前の画面があるかは、このタブで開いた画面の並び (sessionStorage。画面の場所だけ・検索の値は数えない) で決める
 */
const STACK_KEY = "ichijoya:back-stack";
const MAX = 50;

function readStack(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(STACK_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeStack(s: string[]) {
  try {
    sessionStorage.setItem(STACK_KEY, JSON.stringify(s.slice(-MAX)));
  } catch {
    /* 使えないブラウザー */
  }
}

export function BackBar() {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const [depth, setDepth] = useState<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      const s = nextStack(readStack(), pathname);
      writeStack(s);
      setDepth(s.length);
    }, 0);
    return () => clearTimeout(t);
  }, [pathname]);

  const top = pathname === "/" || pathname === LANDING_PATH;
  const canBack = (depth ?? 0) > 1;
  if (depth === null || (!canBack && top)) return null;
  return (
    <div className="mb-3 hidden max-lg:flex pointer-coarse:flex print:hidden" data-testid="back-bar">
      <button
        type="button"
        onClick={() => (canBack && window.history.length > 1 ? router.back() : router.push(parentPath(pathname, LANDING_PATH)))}
        className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-line bg-panel px-3 py-1.5 text-sm font-medium text-ink-2 shadow-sm hover:border-accent/50 hover:text-ink"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden />
        前の画面に戻る
      </button>
    </div>
  );
}
