import { Plus } from "lucide-react";
import Link from "@/components/ui/Link";

/**
 * 「＋問い合わせ登録」: 問い合わせがあったときにすぐ登録できるよう、色付きの目立つボタン (お客様のご要望 2026-12-01「■2」)。
 * 予定表 (ログインのあとの最初の画面) とホームの見出しに置く。問合せ登録 (手書きメモの撮影・話して入力など) を開く
 */
export function NewInquiryButton({ testId }: { testId?: string }) {
  return (
    <Link href="/inquiries/reception" className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-[#c2410c] px-5 text-base font-bold whitespace-nowrap text-white shadow-card transition hover:bg-[#9a3412] focus:outline-none focus-visible:ring-4 focus-visible:ring-serious/40 active:translate-y-px" data-testid={testId}>
      <Plus className="h-5 w-5" aria-hidden />
      問い合わせ登録
    </Link>
  );
}
