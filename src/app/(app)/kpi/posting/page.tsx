import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditPostingStoreTarget, canEditPostingUserTarget, canReadStoreRecords, canViewPostingKpi } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { addDays, fmtDate, fmtDateTime, toDateKey } from "@/lib/format";
import { defaultPostingWeek, postingKpiReport, postingWeek, readPostingTargetSet, targetOn } from "@/lib/posting-kpi";
import { savePostingTargets, removePostingTarget } from "@/lib/actions/posting-kpi";
import { KpiTabs } from "@/components/kpi/KpiTabs";
import { PostingPropertyTable, PostingStaffTable, PostingStoreTable, PostingTrendTable, type PostingNames } from "@/components/kpi/PostingKpiTables";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Button, Card, CardHeader, Field, Flash, Input, LinkButton, Note, PageHeader, Select } from "@/components/ui";

export const metadata: Metadata = { title: "KPI · ポスティング" };

const isDate = (v: string | undefined): v is string => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));

/**
 * KPI → ポスティング (お客様のご要望 2026-12-09「■3」・ご回答 2026-12-10「■4」。src/lib/posting-kpi.ts)
 * 週 (月〜日) ごとの店舗別・担当者別の配布枚数・物件件数・1 物件あたりの平均配布枚数と目標の達成、全店舗の比較・前週との比較・推移。
 * 印刷 /print/posting-kpi・Excel /api/kpi/posting
 */
export default async function PostingKpiPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canViewPostingKpi(user)) redirect("/kpi");
  const db = getDb();
  const today = toDateKey(new Date());
  const thisWeek = postingWeek(today).from;
  const week = isDate(sp.week) ? postingWeek(sp.week).from : defaultPostingWeek(today).from;
  const report = postingKpiReport(db, week);
  const reader = policyReader(db, user);
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const users = new Map(db.users.map((u) => [u.id, u]));
  const names: PostingNames = {
    store: (id) => stores.get(id)?.shortName ?? stores.get(id)?.name ?? id,
    user: (id) => users.get(id)?.name ?? "-",
    userStore: (id) => {
      const s = stores.get(users.get(id)?.storeId ?? "");
      return s ? (s.shortName ?? s.name) : "";
    },
    customerVisible: (storeId) => canReadStoreRecords(reader, storeId),
  };
  const href = (from: string) => `/kpi/posting?week=${from}`;
  const here = href(report.from);
  const label = (from: string, to: string) => `${fmtDate(from, { weekday: true })} 〜 ${fmtDate(to, { weekday: true })}`;

  // 目標
  const set = readPostingTargetSet(db);
  const targetStores = db.stores.filter((s) => s.kind !== "hq");
  const editableStores = targetStores.filter((s) => canEditPostingStoreTarget(user, s.id));
  const userTargetIds = Object.keys(set.users).filter((id) => users.has(id));
  const canUsers = canEditPostingUserTarget(user);
  const historyRows = [
    ...Object.entries(set.stores).flatMap(([id, list]) => list.map((e) => ({ kind: "store" as const, id, name: names.store(id), canEdit: canEditPostingStoreTarget(user, id), ...e }))),
    ...Object.entries(set.users).flatMap(([id, list]) => list.map((e) => ({ kind: "user" as const, id, name: `${names.user(id)} (個人)`, canEdit: canUsers, ...e }))),
  ].sort((a, b) => b.from.localeCompare(a.from) || a.name.localeCompare(b.name, "ja"));
  const activeStaff = db.users.filter((u) => u.active).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const weekIsCurrent = report.from === thisWeek;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="KPI · ポスティング"
        description="週 (月曜〜日曜) ごとに、個人のお客様の物件のポスティングを集計します。集計日は配った日、1 物件あたりの平均配布枚数 = 配布枚数 ÷ 物件件数 (配れなかった物件は 0 枚で数えます)。目標は店舗全体の実績で判断します。"
        actions={
          <>
            <LinkButton href={`/print/posting-kpi?week=${report.from}`} size="sm" variant="secondary">印刷</LinkButton>
            <LinkButton href={`/api/kpi/posting?week=${report.from}`} size="sm" variant="secondary" download>Excel</LinkButton>
          </>
        }
      />
      <KpiTabs current="/kpi/posting" sp={sp} user={user} />

      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm" data-testid="posting-week-nav">
        <LinkButton href={href(addDays(report.from, -7))} size="sm" variant="secondary">← 前の週</LinkButton>
        <span className="rounded-xl bg-panel px-3 py-1.5 font-semibold text-ink shadow-xs" data-testid="posting-week-label">
          {label(report.from, report.to)}
          {weekIsCurrent && <span className="ml-1.5 text-xs font-normal text-ink-3">(今週・集計の途中)</span>}
        </span>
        <LinkButton href={href(addDays(report.from, 7))} size="sm" variant="secondary">次の週 →</LinkButton>
        {!weekIsCurrent && <LinkButton href={href(thisWeek)} size="sm" variant="ghost">今週</LinkButton>}
        {report.from !== defaultPostingWeek(today).from && <LinkButton href={href(defaultPostingWeek(today).from)} size="sm" variant="ghost">先週</LinkButton>}
        <AutoApplyForm action="/kpi/posting" className="ml-auto flex items-center gap-2" label="週を選ぶ" testId="posting-week">
          <span className="text-xs text-ink-2">日付から選ぶ</span>
          <Input type="date" name="week" defaultValue={report.from} className="w-40" aria-label="週 (その日を含む月曜〜日曜)" />
        </AutoApplyForm>
      </div>

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader
            title="全店舗の比較"
            description={`物件件数 = 個人のお客様の受注で、この週に配った (配れなかった) 物件。店舗 = 施工店舗。前週 = ${label(report.prevFrom, report.prevTo)}`}
          />
        </div>
        <div className="overflow-x-auto pb-2">
          <PostingStoreTable report={report} names={names} />
        </div>
      </Card>

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader
            title="担当者別"
            description="物件件数 = この週の物件のうち、その人が引取か現地見積 (見積・現調・現見・採寸) に行った物件 (受注の作業の担当。確定前は予定の担当者)。配布枚数 = その人が配った枚数。目標の判断は店舗全体で、個人の目標は本部の社員など店舗の目標で見ない人だけです"
          />
        </div>
        <div className="overflow-x-auto pb-2">
          <PostingStaffTable report={report} names={names} />
        </div>
      </Card>

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader title="週ごとの推移" description="1 物件あたりの平均配布枚数 (かっこは物件件数)。緑 = 目標達成・赤 = 未達。週の見出しを押すとその週を開きます" />
        </div>
        <div className="overflow-x-auto pb-2">
          <PostingTrendTable report={report} names={names} weekHref={href} />
        </div>
      </Card>

      <Card padded={false} className="mb-4">
        <details>
          <summary className="cursor-pointer px-5 py-4 text-[15px] font-semibold text-ink">
            物件の明細 ({report.properties.length} 件)
          </summary>
          <div className="overflow-x-auto pb-2">
            <PostingPropertyTable report={report} names={names} links />
          </div>
        </details>
      </Card>

      {report.missing.length > 0 && (
        <Card padded={false} className="mb-4">
          <details>
            <summary className="cursor-pointer px-5 py-4 text-[15px] font-semibold text-ink">
              ポスティングがまだ入力されていない物件 ({report.missing.length} 件)
              <span className="ml-2 text-xs font-normal text-ink-3">この週に引取があった個人のお客様の受注。入力すると配った日の週に数えます</span>
            </summary>
            <ul className="divide-y divide-line border-t border-line text-sm" data-testid="posting-missing">
              {report.missing.map((m) => (
                <li key={m.orderId} className="flex flex-wrap items-center gap-3 px-5 py-2">
                  <span className="tnum text-ink-2">{fmtDate(m.date, { weekday: true })} 引取</span>
                  <span>{names.store(m.storeId)}</span>
                  <Link href={`/orders/${m.orderId}#work-staff`} className="text-accent-ink hover:underline">{m.number}</Link>
                  <span>{names.customerVisible(m.storeId) ? m.customerName : ""}</span>
                </li>
              ))}
            </ul>
          </details>
        </Card>
      )}

      <Card id="targets" className="mb-4">
        <CardHeader
          title="目標 (1 物件あたりの平均配布枚数)"
          description="店舗の目標は店舗全体の実績で判断します。変えるときは使い始める週を選んでください (それより前の週の判定は変わりません)。店長は自店舗の目標、管理者・本部スタッフはすべての目標を変えられます"
        />
        <div className="mb-4 overflow-x-auto">
          <table className="w-full min-w-[480px] text-sm" data-testid="posting-targets">
            <thead>
              <tr className="bg-subtle text-xs text-ink-2">
                <th className="px-3 py-2 text-left font-medium">対象</th>
                <th className="px-3 py-2 text-right font-medium">この週 ({fmtDate(report.from)} 〜) の目標</th>
                <th className="px-3 py-2 text-right font-medium">今週の目標</th>
              </tr>
            </thead>
            <tbody>
              {targetStores.map((s) => (
                <tr key={s.id} className="border-t border-line">
                  <td className="px-3 py-2">{s.shortName ?? s.name}</td>
                  <td className="px-3 py-2 text-right tnum">{fmtTarget(targetOn(set.stores[s.id], report.from))}</td>
                  <td className="px-3 py-2 text-right tnum">{fmtTarget(targetOn(set.stores[s.id], thisWeek))}</td>
                </tr>
              ))}
              {userTargetIds.map((id) => (
                <tr key={id} className="border-t border-line">
                  <td className="px-3 py-2">{names.user(id)} <span className="text-xs text-ink-3">(個人の目標)</span></td>
                  <td className="px-3 py-2 text-right tnum">{fmtTarget(targetOn(set.users[id], report.from))}</td>
                  <td className="px-3 py-2 text-right tnum">{fmtTarget(targetOn(set.users[id], thisWeek))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {(editableStores.length > 0 || canUsers) && (
          <form action={savePostingTargets} className="rounded-xl border border-line p-4" data-testid="posting-targets-form">
            <input type="hidden" name="returnTo" value={here} />
            <div className="mb-3 grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-4">
              <Field label="使い始める週" hint="選んだ日を含む週 (月曜) から">
                <Input type="date" name="from" defaultValue={report.from} required />
              </Field>
            </div>
            {editableStores.length > 0 && (
              <div className="mb-3 grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-4">
                {editableStores.map((s) => (
                  <Field key={s.id} label={`${s.shortName ?? s.name} (枚)`} hint="空欄 = 目標なし">
                    <input type="hidden" name="stores" value={s.id} />
                    <Input name={`st_${s.id}`} inputMode="decimal" defaultValue={valueText(targetOn(set.stores[s.id], report.from))} placeholder="例: 4" />
                  </Field>
                ))}
              </div>
            )}
            {canUsers && (
              <div className="mb-3 grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-4">
                {userTargetIds.map((id) => (
                  <Field key={id} label={`${names.user(id)} 個人 (枚)`} hint="空欄 = 目標なし">
                    <input type="hidden" name="users" value={id} />
                    <Input name={`us_${id}`} inputMode="decimal" defaultValue={valueText(targetOn(set.users[id], report.from))} />
                  </Field>
                ))}
                <Field label="個人の目標を足す" hint="店舗の目標で見ない人 (本部の社員など)">
                  <Select name="newUser" defaultValue="">
                    <option value="">選ばない</option>
                    {activeStaff
                      .filter((u) => !userTargetIds.includes(u.id))
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                          {names.userStore(u.id) ? ` (${names.userStore(u.id)})` : ""}
                        </option>
                      ))}
                  </Select>
                </Field>
                <Field label="その人の目標 (枚)">
                  <Input name="newUserTarget" inputMode="decimal" placeholder="例: 3" />
                </Field>
              </div>
            )}
            <Button type="submit" size="sm">目標を保存</Button>
          </form>
        )}

        {historyRows.length > 0 && (
          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-medium text-ink-2">目標の変更の履歴 ({historyRows.length} 件)</summary>
            <ul className="mt-2 divide-y divide-line text-sm" data-testid="posting-target-history">
              {historyRows.map((h) => (
                <li key={`${h.kind}:${h.id}:${h.from}`} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="tnum">{fmtDate(h.from, { weekday: true })} の週から</span>
                  <span>{h.name}</span>
                  <span className="font-semibold tnum">{h.value === null ? "目標なし" : `${h.value.toFixed(1)} 枚`}</span>
                  <span className="text-xs text-ink-3">{names.user(h.by)} {h.at ? fmtDateTime(h.at) : ""}</span>
                  {h.canEdit && (
                    <form action={removePostingTarget} className="ml-auto">
                      <input type="hidden" name="returnTo" value={here} />
                      <input type="hidden" name="kind" value={h.kind} />
                      <input type="hidden" name="id" value={h.id} />
                      <input type="hidden" name="from" value={h.from} />
                      <Button type="submit" size="sm" variant="ghost">この変更を取り消す</Button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <Note>
        ポスティングは、売上確定・請求書発行の画面、予定表の案件、受注の画面の「作業の担当・ポスティング」で入力したものを集計します。配った日を入れていない物件は売上日 (なければ入力した日) で数えます。法人のお客様の物件は数えません。
      </Note>
    </div>
  );
}

function fmtTarget(n: number | undefined): string {
  return n === undefined ? "なし" : `${n.toFixed(1)} 枚`;
}

function valueText(n: number | undefined): string {
  return n === undefined ? "" : String(n);
}
