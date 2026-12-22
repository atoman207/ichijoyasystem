"use client";

import { Button } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PostingFields } from "@/components/features/PostingFields";
import { saveCasePosting, saveOrderPosting } from "@/lib/actions/posting";
import type { PostingEntry } from "@/lib/posting-entry";

/**
 * ポスティングの枚数だけを入れて保存する (お客様のご要望 2026-12-01「■2」。src/lib/actions/posting.ts の saveOrderPosting)。
 * 保存した枚数は売上確定・請求書発行の画面の ④ ポスティングにそのまま入る
 */
export function PostingEntryForm({ entry, returnTo, via }: { entry: PostingEntry; returnTo: string; via: "schedule" | "case" }) {
  const staged = Boolean(entry.stage && entry.recordId);
  return (
    <form action={staged ? saveCasePosting : saveOrderPosting.bind(null, entry.orderId)} className="space-y-2" data-testid="posting-entry">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      <input type="hidden" name="via" value={via} />
      {staged && <input type="hidden" name="recordId" value={entry.recordId} />}
      {staged && <input type="hidden" name="stage" value={entry.stage} />}
      {entry.stageLabel && <p className="text-xs font-medium text-ink">{entry.stageLabel}のポスティング</p>}
      {entry.pickup && (
        <p className="rounded-lg bg-subtle px-2 py-1 text-[11px] text-ink-2" data-testid="pickup-posting-status">
          引取時のポスティング: {entry.pickup.done ? entry.pickup.label : "未登録"}
        </p>
      )}
      <PostingFields groups={entry.groups} value={entry.value} defaultDate={entry.defaultDate} defaultUserIds={entry.defaultUserIds} />
      <Button type="submit" size="sm" data-testid="posting-entry-save">
        ポスティングを保存
      </Button>
    </form>
  );
}
