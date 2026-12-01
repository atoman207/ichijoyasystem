import { Newspaper } from "lucide-react";
import type { Database, Order, User } from "@/lib/db/types";
import { Badge, Card, CardHeader } from "@/components/ui";
import { postingEntryOf } from "@/lib/posting-entry";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { PostingEntryForm } from "./PostingEntryForm";

/**
 * 案件の画面のポスティング (お客様のご要望 2026-12-01「■2 ポスティング枚数の入力動線」)。
 * 実際に配った現場の担当者がここ (と予定表の小さな画面) で入れておくと、売上確定・請求書発行の画面の ④ にそのまま入る。
 * 個人のお客様の受注だけ (法人・キャンセルは出さない)
 */
export function OrderPostingCard({ db, user, order, returnTo, multi = false }: { db: Database; user: User; order: Order; returnTo: string; multi?: boolean }) {
  const entry = postingEntryOf(db, user, order);
  if (!entry) return null;
  return (
    <Card id={multi ? `posting-${order.id}` : "posting"}>
      <CardHeader
        icon={<Newspaper className="h-4 w-4" />}
        title={`ポスティング (チラシの配布)${multi ? ` · ${order.number}` : ""}`}
        description="配った人が枚数を入れておくと、売上確定・請求書発行のときにそのまま入ります。入っていなければ売上確定のときに入れます"
        action={entry.done ? <Badge tone="good">入力済み</Badge> : <Badge tone="warn">未入力</Badge>}
      />
      {entry.done ? (
        <p className="text-sm text-ink">
          {entry.label}
          {entry.area ? ` · ${entry.area}` : ""}
          {entry.date ? ` · ${fmtDate(entry.date)}` : ""}
          <span className="ml-1 text-xs text-ink-3">(入力: {entry.by}{entry.at ? ` ${fmtDateTime(entry.at)}` : ""})</span>
        </p>
      ) : (
        <p className="text-xs text-ink-2">まだ入っていません。配っていなければ「配れてない」を選んでください。</p>
      )}
      {entry.canEdit ? (
        <details className="mt-2" open={!entry.done}>
          <summary className="cursor-pointer text-sm font-medium text-accent">{entry.done ? "ポスティングを直す" : "ポスティングを入力する"}</summary>
          <div className="mt-2">
            <PostingEntryForm entry={entry} returnTo={returnTo} via="case" />
          </div>
        </details>
      ) : (
        entry.reason && <p className="mt-2 text-xs text-ink-3">{entry.reason}</p>
      )}
    </Card>
  );
}
