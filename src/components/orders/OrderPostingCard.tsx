import { Newspaper } from "lucide-react";
import type { Database, Inquiry, Order, Quote, User } from "@/lib/db/types";
import { Badge, Card, CardHeader } from "@/components/ui";
import { postingEntryOf, type PostingEntry } from "@/lib/posting-entry";
import { POSTING_STAGE_LABEL, stagePostingEntry, type PostingStageKey, type StagePostingEntry } from "@/lib/posting-stages";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { PostingEntryForm } from "./PostingEntryForm";

/**
 * 案件の画面のポスティング (お客様のご要望 2026-12-01「■2 ポスティング枚数の入力動線」)。
 * 実際に配った現場の担当者がここ (と予定表の小さな画面) で入れておくと、売上確定・請求書発行の画面の ④ にそのまま入る。
 * 個人のお客様の受注だけ (法人・キャンセルは出さない)
 */
export function OrderPostingCard({ db, user, order, returnTo, multi = false }: { db: Database; user: User; order: Order; returnTo: string; multi?: boolean }) {
  return <CasePostingCard db={db} user={user} order={order} returnTo={returnTo} multi={multi} />;
}

const STAGES: { key: PostingStageKey; kind: "survey" | "pickup" | "delivery" }[] = [
  { key: "quote", kind: "survey" },
  { key: "pickup", kind: "pickup" },
  { key: "delivery", kind: "delivery" },
];

function toEntry(s: StagePostingEntry): PostingEntry {
  return {
    orderId: s.orderId ?? s.recordId,
    orderNumber: "",
    recordType: s.recordType,
    recordId: s.recordId,
    stage: s.stage,
    stageLabel: s.stageLabel,
    pickup: s.pickup,
    done: s.done,
    label: s.label,
    by: s.by,
    at: s.at,
    area: s.area,
    date: s.date,
    canEdit: s.canEdit,
    reason: s.reason,
    value: s.value,
    groups: s.groups,
    defaultDate: s.defaultDate,
    defaultUserIds: s.defaultUserIds,
  };
}

/**
 * 見積時・引取時・納品時のポスティング (受注の前でも。お客様のご要望 2026-12-22「■4」)。
 * 納品の欄では引取時に配ったかどうかも出す
 */
export function CasePostingCard({
  db,
  user,
  order,
  quote,
  inquiry,
  returnTo,
  multi = false,
}: {
  db: Database;
  user: User;
  order?: Order;
  quote?: Quote;
  inquiry?: Inquiry;
  returnTo: string;
  multi?: boolean;
}) {
  const stages = STAGES.map((s) => stagePostingEntry(db, user, { order, quote, inquiry, kind: s.kind })).filter((s): s is StagePostingEntry => Boolean(s));
  if (!stages.length) {
    if (!order) return null;
    const entry = postingEntryOf(db, user, order);
    if (!entry) return null;
    return <LegacyPostingCard entry={entry} order={order} returnTo={returnTo} multi={multi} />;
  }
  const head = order ?? quote ?? inquiry;
  const anyDone = stages.some((s) => s.done);
  return (
    <Card id={multi && order ? `posting-${order.id}` : "posting"}>
      <CardHeader
        icon={<Newspaper className="h-4 w-4" />}
        title={`ポスティング (チラシの配布)${multi && order ? ` · ${order.number}` : ""}`}
        description="見積時・引取時・納品時のどの段階でも枚数を入れられます。納品のときは引取時に配ったかも出ます。入れた枚数は売上確定・請求書発行のときにまとめて入ります"
        action={anyDone ? <Badge tone="good">入力あり</Badge> : <Badge tone="warn">未入力</Badge>}
      />
      <div className="space-y-3">
        {stages.map((s) => (
          <div key={s.stage} className="rounded-lg border border-line px-2.5 py-2" data-testid={`posting-stage-${s.stage}`}>
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink">{POSTING_STAGE_LABEL[s.stage]}</span>
              {s.done ? <Badge tone="good">入力済み</Badge> : <Badge tone="warn">未入力</Badge>}
            </div>
            {s.pickup && (
              <p className="mb-1 text-[11px] text-ink-2" data-testid="pickup-posting-status">
                引取時のポスティング: {s.pickup.done ? s.pickup.label : "未登録"}
              </p>
            )}
            {s.done ? (
              <p className="text-sm text-ink">
                {s.label}
                {s.area ? ` · ${s.area}` : ""}
                {s.date ? ` · ${fmtDate(s.date)}` : ""}
                <span className="ml-1 text-xs text-ink-3">
                  (入力: {s.by}
                  {s.at ? ` ${fmtDateTime(s.at)}` : ""})
                </span>
              </p>
            ) : (
              <p className="text-xs text-ink-2">まだ入っていません。配っていなければ「配れてない」を選んでください。</p>
            )}
            {s.canEdit ? (
              <details className="mt-2" open={!s.done}>
                <summary className="cursor-pointer text-sm font-medium text-accent">{s.done ? "ポスティングを直す" : "ポスティングを入力する"}</summary>
                <div className="mt-2">
                  <PostingEntryForm entry={toEntry(s)} returnTo={returnTo} via="case" />
                </div>
              </details>
            ) : (
              s.reason && <p className="mt-2 text-xs text-ink-3">{s.reason}</p>
            )}
          </div>
        ))}
      </div>
      {head && !order && <p className="mt-2 text-[11px] text-ink-3">受注の前でも登録できます。受注にしたあとは、この枚数が受注のポスティングにまとまります。</p>}
    </Card>
  );
}

function LegacyPostingCard({ entry, order, returnTo, multi }: { entry: PostingEntry; order: Order; returnTo: string; multi: boolean }) {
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
          <span className="ml-1 text-xs text-ink-3">
            (入力: {entry.by}
            {entry.at ? ` ${fmtDateTime(entry.at)}` : ""})
          </span>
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
