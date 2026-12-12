import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores } from "@/lib/auth/permissions";
import { SCHEDULE_KIND } from "@/lib/constants";
import { dayOfWeek } from "@/lib/calendar";
import { fmtDateTime, toDateKey } from "@/lib/format";
import { scheduleHref } from "@/lib/schedule-find";
import { MIGRATED_CHECK_FROM, migratedCheckGroups, type MigratedGroup } from "@/lib/schedule-sheet/migrated-check";
import { checkMigratedEvents } from "@/lib/actions/schedule-migrated";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Badge, Card, Flash, LinkButton, LinkTabs, Note, PageHeader, Select, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "移行した予定の確認" };

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}(${WEEK[dayOfWeek(d)]})`;

/**
 * スプレッドシートから移行した予定のお客様の確認 (src/lib/schedule-sheet/migrated-check.ts)。
 * お客様ごとに、スプレッドシートの書き込みと、いまひも付いているお客様を並べ、正しければ「正しい」、違えば予定を開いて「お客様の付け替え」
 */
export default async function MigratedCheckPage({ searchParams }: { searchParams: Promise<{ store?: string; show?: string; past?: string; msg?: string; err?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const today = toDateKey(new Date());
  const storeIds = new Set(db.stores.map((s) => s.id));
  const store = sp.store === "all" ? "" : sp.store && storeIds.has(sp.store) ? sp.store : canSeeAllStores(user) ? "" : user.storeId;
  const includePast = sp.past === "1";
  const show = sp.show === "done" || sp.show === "all" ? sp.show : "open";
  const all = migratedCheckGroups(db, { today, includePast, storeId: store });
  const open = all.filter((g) => g.state !== "checked");
  const done = all.filter((g) => g.state === "checked");
  const rows = show === "open" ? open : show === "done" ? done : all;
  const stores = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const v = { store: sp.store, show, past: includePast ? "1" : undefined, ...patch };
    for (const [k, x] of Object.entries(v)) if (x) p.set(k, x);
    return `/schedule/migrated?${p.toString()}`;
  };
  const here = qs({});

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="移行した予定の確認"
        description="スプレッドシートの予定表から移した予定は、「(地区) 名字」から登録済みのお客様を推定してひも付けています。お客様ごとに、ひも付いているお客様が正しいかを確かめてください。"
        actions={<LinkButton href="/schedule" variant="secondary" size="sm">予定表に戻る</LinkButton>}
      />
      <div className="mb-4 space-y-2">
        <Note tone="accent">
          <span className="font-semibold">確かめ方</span>: 左の「スプレッドシートの書き込み」と、右の「ひも付いているお客様」(お名前・住所・電話番号) を見比べます。
          正しければ「正しい」を押します。違うお客様のときは「予定を開いて直す」を押し、予定表で開いた画面の「お客様の付け替え (紐付け間違いの修正)」で正しいお客様を検索して「付け替える」を押してください (同じ案件の予定・問い合わせ・見積・受注がまとめて付け替わります)。
          赤い「確認の目安」は、名字・地区の違いなどを機械的に見つけたものです。目安がなくても、お心当たりと違えば直してください。
        </Note>
        <p className="text-xs text-ink-3">
          対象: {Number(MIGRATED_CHECK_FROM.slice(5, 7))}月{Number(MIGRATED_CHECK_FROM.slice(8, 10))}日以降の移行した予定のうち、お客様につながる予定 (引取・納品・見積など)。会議・メモの予定は対象外です。
          {includePast ? " 過ぎた予定だけのお客様も表示しています。" : " 今日以降の予定があるお客様を表示しています。"}
        </p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <LinkTabs
          current={here}
          items={[
            { href: qs({ show: "open" }), label: "未確認", count: open.length },
            { href: qs({ show: "done" }), label: "確認済み", count: done.length },
            { href: qs({ show: "all" }), label: "すべて", count: all.length },
          ]}
        />
        <AutoApplyForm action="/schedule/migrated" className="flex flex-wrap items-center gap-2" label="移行した予定の絞り込み" testId="migrated-filter">
          <input type="hidden" name="show" value={show} />
          <Select name="store" defaultValue={store || "all"} aria-label="店舗" className="field w-auto">
            <option value="all">全店舗</option>
            {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
          <label className="flex items-center gap-1.5 text-xs">
            <input type="checkbox" name="past" value="1" defaultChecked={includePast} />
            過ぎた予定だけのお客様も表示
          </label>
        </AutoApplyForm>
      </div>

      {rows.length === 0 ? (
        <Card>
          <p className="flex items-center gap-2 text-sm text-good-ink" data-testid="migrated-empty">
            <CircleCheck className="h-4 w-4" />
            {show === "open" ? "確かめていないお客様はありません。" : "該当する予定はありません。"}
          </p>
        </Card>
      ) : (
        <ul className="space-y-2" data-testid="migrated-list">
          {rows.map((g) => <GroupRow key={g.key} g={g} stores={stores} today={today} back={here} />)}
        </ul>
      )}
    </div>
  );
}

function GroupRow({ g, stores, today, back }: { g: MigratedGroup; stores: Map<string, string>; today: string; back: string }) {
  const ids = g.events.map((e) => e.id).join(",");
  const label = g.customer ? `${g.customer.name} 様` : g.events[0].title;
  const texts = [...new Set(g.events.map((e) => e.sheetText))];
  return (
    <li className={`rounded-xl border bg-panel p-3 ${g.state === "checked" ? "border-good/40" : g.hints.length ? "border-critical/40" : "border-line"}`} data-testid="migrated-row" data-state={g.state}>
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto]">
        <div className="min-w-0 space-y-1 text-xs">
          <div className="font-semibold text-ink-2">スプレッドシートの書き込み</div>
          {texts.map((t) => <div key={t} className="break-all text-sm text-ink">{t}</div>)}
          <ul className="space-y-0.5 text-ink-3">
            {g.events.map((e) => (
              <li key={e.id}>
                <Link href={scheduleHref(e)} className="hover:underline">
                  {md(e.date)}
                  {e.startTime ? ` ${e.startTime}` : ""} {SCHEDULE_KIND[e.kind].label} ({stores.get(e.storeId) ?? e.storeId}){e.date < today ? " ・過ぎた予定" : ""}
                </Link>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0 space-y-1 text-xs">
          <div className="font-semibold text-ink-2">ひも付いているお客様</div>
          {g.customer ? (
            <>
              <div className="text-sm">
                <Link href={`/customers/${g.customer.id}`} className="font-semibold text-accent hover:underline">{g.customer.name} 様</Link>
                <span className="ml-2 text-ink-3">{g.customer.code}</span>
                {g.customer.placeholder && <Badge tone="warn" className="ml-2">仮に登録</Badge>}
              </div>
              <div className="break-all text-ink-2">住所: {g.customer.address || "(登録なし)"}</div>
              <div className="break-all text-ink-2">電話: {g.customer.phone || "(登録なし)"}</div>
            </>
          ) : (
            <div className="text-sm text-ink-3">(お客様なし)</div>
          )}
          {g.hints.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-critical-ink" data-testid="migrated-hints">
              {g.hints.map((h) => (
                <li key={h} className="flex items-start gap-1">
                  <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
                  {h}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap items-start gap-2 @3xl:flex-col @3xl:items-stretch">
          {g.state === "checked" ? (
            <>
              <span className="flex items-center gap-1 text-xs text-good-ink">
                <CircleCheck className="h-4 w-4" />
                確認済み{g.checkedBy ? ` (${g.checkedBy}・${fmtDateTime(g.checkedAt)})` : ""}
              </span>
              <form action={checkMigratedEvents}>
                <input type="hidden" name="ids" value={ids} />
                <input type="hidden" name="undo" value="1" />
                <input type="hidden" name="label" value={label} />
                <input type="hidden" name="back" value={back} />
                <PendingButton className={buttonClass("ghost", "sm")}>確認を取り消す</PendingButton>
              </form>
            </>
          ) : (
            g.customer && (
              <form action={checkMigratedEvents}>
                <input type="hidden" name="ids" value={ids} />
                <input type="hidden" name="label" value={label} />
                <input type="hidden" name="back" value={back} />
                <PendingButton className={buttonClass("primary", "sm")} data-testid="migrated-ok">
                  <CircleCheck />
                  正しい
                </PendingButton>
              </form>
            )
          )}
          <LinkButton href={scheduleHref(g.openEvent)} variant="secondary" size="sm">
            予定を開いて直す
          </LinkButton>
        </div>
      </div>
    </li>
  );
}
