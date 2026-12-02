import { Plus } from "lucide-react";
import Link from "@/components/ui/Link";

/**
 * 「＋問い合わせ登録」: 問い合わせがあったときにすぐ登録できるよう、大きめのボタン (お客様のご要望 2026-12-01「■2」)。
 * 色はほかの主なボタンと同じ青 (お客様のご要望 2026-12-02。以前はオレンジ)。
 * 予定表 (ログインのあとの最初の画面) とホームの見出しに置く。問合せ登録 (手書きメモの撮影・話して入力など) を開く
 */
export function NewInquiryButton({ testId }: { testId?: string }) {
  return (
    <Link href="/inquiries/reception" className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-accent px-5 text-base font-bold whitespace-nowrap text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_8px_18px_-10px_rgba(74,90,232,0.95)] transition hover:bg-accent-hover focus:outline-none focus-visible:ring-4 focus-visible:ring-accent/25 active:translate-y-px" data-testid={testId}>
      <Plus className="h-5 w-5" aria-hidden />
      問い合わせ登録
    </Link>
  );
}
