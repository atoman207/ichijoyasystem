"use client";

import { useTransition } from "react";
import clsx from "clsx";
import { Check, Undo2 } from "lucide-react";
import { markInquiryHandled, unmarkInquiryHandled } from "@/lib/actions/inquiries";
import { toast } from "@/components/ui/toast";

/**
 * 問い合わせ一覧の「対応済み」・「元に戻す」(お客様のご要望 2026-12-03「■10」)。
 * 押すとその場で切り替わる (一覧の絞り込み・位置は変わらない)。処理は src/lib/actions/inquiries.ts の markInquiryHandled / unmarkInquiryHandled
 */
export function HandledButton({ inquiryId, number, handled }: { inquiryId: string; number: string; handled: boolean }) {
  const [pending, start] = useTransition();
  const run = () =>
    start(async () => {
      try {
        const r = handled ? await unmarkInquiryHandled(inquiryId) : await markInquiryHandled(inquiryId);
        if (r.ok) toast.success(r.message ?? "");
        else toast.error(r.error ?? "変更できませんでした。");
      } catch {
        toast.error("変更できませんでした。通信を確かめて、もう一度押してください。");
      }
    });
  return (
    <button
      type="button"
      onClick={run}
      disabled={pending}
      className={clsx(
        "mt-1 inline-flex min-h-8 items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium whitespace-nowrap disabled:opacity-50",
        handled ? "border-line bg-panel text-ink-2 hover:bg-subtle" : "border-good/50 bg-good-soft/50 text-good-ink hover:bg-good-soft",
      )}
      aria-label={handled ? `${number} を元に戻す` : `${number} を対応済みにする`}
      title={handled ? "対応済みを取り消して、前の状態に戻します" : "対応が終わった問い合わせを片付けます (見積・受注・予定はそのまま。あとで元に戻せます)"}
      data-testid={handled ? "inquiry-unhandle" : "inquiry-handle"}
    >
      {handled ? <Undo2 className="h-3.5 w-3.5" aria-hidden /> : <Check className="h-3.5 w-3.5" aria-hidden />}
      {handled ? "元に戻す" : "対応済み"}
    </button>
  );
}
