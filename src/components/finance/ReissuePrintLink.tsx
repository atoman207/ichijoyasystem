import clsx from "clsx";
import { Printer } from "lucide-react";
import { PdfLink } from "@/components/features/PdfLink";

/**
 * 領収書を「再発行」と印字して印刷する (お客様のご要望 2026-11-30「領収書の再発行の印字」):
 * 宛名・内訳の修正や印刷のし直しでは「再発行」と印字しない。お客様にお渡しした領収書を再発行するときだけ、ここから選ぶ。
 * 出力の記録 (誰が・いつ・「再発行」と印字したか) は doc_outputs に残る
 */
export function ReissuePrintLink({ receiptId, returnTo, className }: { receiptId: string; returnTo?: string; className?: string }) {
  return (
    <details className={clsx("text-[11px]", className)} data-testid="receipt-reissue">
      <summary className="cursor-pointer text-ink-3 hover:text-ink">お渡し済みの領収書を再発行するとき</summary>
      <div className="mt-1 space-y-1.5 rounded-lg border border-line bg-subtle/40 p-2">
        <p className="text-ink-2">お客様にお渡しした領収書を、もう一度お渡しするときだけ使います。宛名・内訳の修正や印刷のし直しでは「再発行」と印字されません。</p>
        <PdfLink href={`/api/pdf/receipts/${receiptId}?reissue=1`} returnTo={returnTo} className="inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2 py-1 font-medium text-ink hover:bg-subtle" testId="receipt-reissue-print">
          <Printer className="h-3.5 w-3.5" />
          「再発行」と印字して印刷
        </PdfLink>
      </div>
    </details>
  );
}
