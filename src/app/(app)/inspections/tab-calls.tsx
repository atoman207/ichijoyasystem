import Link from "@/components/ui/Link";
import { Phone, Search } from "lucide-react";
import { canManageInspectionCampaigns, canManageInspectionStore } from "@/lib/auth/permissions";
import { assignInspectionCallers } from "@/lib/actions/inspections";
import { CALL_FILTER, INSPECTION_RESULT, INSPECTION_STATUS, jstDay, jstTime, matchesFilter, phoneDigitsOf, type CallFilter } from "@/lib/inspections/model";
import { phonesOfCall } from "@/lib/inspections/targets";
import { filterCalls, isCallFilter } from "@/lib/inspections/view";
import { Badge, Button, Card, EmptyState, Input, LinkButton, Note, Pager, Select, paginate } from "@/components/ui";
import { ymd, type Ctx } from "./parts";

/** 電話の一覧 (スマートフォンで片手で押せるように、1 件 1 枚のカード・電話番号は大きなボタン) */
export function CallsTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, scope } = ctx;
  if (!scope.campaign) {
    return (
      <EmptyState
        title="点検の回がまだありません"
        description={canManageInspectionCampaigns(user) ? "「回と対象の一覧」で回 (例: 2027年 春の点検) を登録し、対象の一覧を作ってください。" : "本部が点検の回を登録すると、ここに電話の一覧が出ます。"}
        action={canManageInspectionCampaigns(user) ? <LinkButton href={ctx.href({ tab: "campaigns" })}>回を登録する</LinkButton> : undefined}
      />
    );
  }
  const filter: CallFilter = isCallFilter(sp.filter) ? sp.filter : "todo";
  const mine = sp.mine === "1" ? user.id : undefined;
  const rows = filterCalls(scope.calls, { filter, mine, q: sp.q });
  const paged = paginate(rows, sp.page, 50);
  const count = (f: CallFilter) => scope.calls.filter((c) => matchesFilter(c, f) && (!mine || c.assigneeId === mine)).length;
  const here = ctx.href({ filter: filter === "todo" ? undefined : filter, mine: sp.mine, q: sp.q, page: sp.page });
  const manage = scope.store !== "all" ? canManageInspectionStore(user, scope.store) : scope.storeIds.every((s) => canManageInspectionStore(user, s));
  const staff = db.users.filter((u) => u.active && (scope.store === "all" || u.storeId === scope.store || u.role === "admin" || u.role === "hq_staff")).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const events = new Map(db.schedule.map((e) => [e.id, e]));
  const mineCount = scope.calls.filter((c) => c.assigneeId === user.id).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="状態">
        {(Object.keys(CALL_FILTER) as CallFilter[]).map((f) => (
          <Link
            key={f}
            href={ctx.href({ filter: f === "todo" ? undefined : f, mine: sp.mine, q: sp.q })}
            aria-current={f === filter ? "page" : undefined}
            className={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-sm ${f === filter ? "bg-accent text-white" : "border border-line bg-panel text-ink-2 hover:bg-subtle"}`}
          >
            {CALL_FILTER[f]}
            <span className="tnum text-[11px] opacity-80">{count(f)}</span>
          </Link>
        ))}
        {mineCount > 0 && (
          <Link href={ctx.href({ filter: sp.filter, q: sp.q, mine: mine ? undefined : "1" })} className={`ml-1 inline-flex items-center rounded-full px-3 py-1.5 text-sm ${mine ? "bg-info-soft font-semibold text-info-ink" : "border border-line bg-panel text-ink-2"}`}>
            {mine ? "✓ " : ""}自分の担当 ({mineCount})
          </Link>
        )}
      </div>

      <form action="/inspections" className="flex flex-wrap items-center gap-2" role="search">
        {scope.campaign && <input type="hidden" name="campaign" value={scope.campaign.id} />}
        <input type="hidden" name="store" value={scope.store} />
        {sp.filter && <input type="hidden" name="filter" value={sp.filter} />}
        {mine && <input type="hidden" name="mine" value="1" />}
        <Input name="q" defaultValue={sp.q ?? ""} placeholder="お名前・住所・電話番号で探す" className="w-full @xl:w-72" aria-label="検索" />
        <Button type="submit" size="sm" variant="secondary">
          <Search /> 探す
        </Button>
      </form>

      {manage && paged.items.length > 0 && (
        <form id="assign-form" action={assignInspectionCallers} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-subtle/60 px-3 py-2 text-sm">
          <input type="hidden" name="returnTo" value={here} />
          <span className="text-xs text-ink-2">チェックした行の電話の担当:</span>
          <Select name="assigneeId" className="w-auto" defaultValue="">
            <option value="">担当なし (外す)</option>
            {staff.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </Select>
          <Button type="submit" size="sm" variant="secondary">
            担当を決める
          </Button>
        </form>
      )}

      {paged.items.length === 0 ? (
        <Note>{scope.calls.length ? "この条件の行はありません。" : "この回の電話の一覧はまだありません。「回と対象の一覧」で対象の一覧を作ります。"}</Note>
      ) : (
        <ul className="grid grid-cols-1 gap-2 @3xl:grid-cols-2" data-testid="inspection-calls">
          {paged.items.map((c) => {
            const phones = phonesOfCall(db, c);
            const ev = c.eventId ? events.get(c.eventId) : undefined;
            const st = INSPECTION_STATUS[c.status];
            return (
              <li key={c.id}>
                <Card padded={false} className="p-3">
                  <div className="flex items-start gap-2">
                    {manage && <input type="checkbox" name="callIds" value={c.id} form="assign-form" className="mt-1 h-4 w-4" aria-label={`${c.name} を選ぶ`} />}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link href={`/inspections/${c.id}?back=${encodeURIComponent(here)}`} className="text-[15px] font-semibold text-accent-ink hover:underline">
                          {c.name} 様
                        </Link>
                        <Badge tone={st.tone}>{st.label}</Badge>
                        {scope.store === "all" && <span className="text-xs text-ink-3">{ctx.storeName(c.storeId)}</span>}
                        {ev && <Badge tone="good">点検 {ymd(ev.date).slice(5)}</Badge>}
                        {(c.inquiryId || c.orderId) && <Badge tone="accent">案件あり</Badge>}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-ink-2">{c.address ?? "住所の登録なし"}</p>
                      <p className="text-[11px] text-ink-3">
                        前回の施工 {ymd(c.lastSaleDate) || "-"}
                        {c.assigneeId ? ` · 担当 ${ctx.userName(c.assigneeId)}` : ""}
                      </p>
                      {c.lastResult && c.lastCalledAt && (
                        <p className="mt-1 text-xs">
                          <Badge tone={INSPECTION_RESULT[c.lastResult].tone}>{INSPECTION_RESULT[c.lastResult].short}</Badge>{" "}
                          <span className="text-ink-3">
                            {ymd(jstDay(c.lastCalledAt)).slice(5)} {jstTime(c.lastCalledAt)} {c.lastCalledBy ? ctx.userName(c.lastCalledBy) : ""}
                            {c.attempts.length > 1 ? ` (${c.attempts.length} 回)` : ""}
                          </span>
                        </p>
                      )}
                      {c.status === "excluded" && c.excludedReason && <p className="mt-1 text-xs text-ink-3">対象外: {c.excludedReason}</p>}
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {phones.map((p) => (
                      <a key={p.number} href={`tel:${phoneDigitsOf(p.number)}`} className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-sm font-medium text-ink shadow-xs hover:bg-subtle">
                        <Phone className="h-4 w-4 text-accent" aria-hidden />
                        <span className="text-[11px] text-ink-3">{p.label}</span>
                        <span className="tnum">{p.number}</span>
                      </a>
                    ))}
                    <LinkButton href={`/inspections/${c.id}?back=${encodeURIComponent(here)}`} size="sm" variant="soft" className="h-10">
                      結果を記録
                    </LinkButton>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
      <Pager paged={paged} path="/inspections" sp={{ campaign: scope.campaign.id, store: scope.store, filter: sp.filter, mine: sp.mine, q: sp.q }} />
    </div>
  );
}
