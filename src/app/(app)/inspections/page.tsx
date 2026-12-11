import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PhoneOutgoing } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageInspectionCampaigns, canUseInspections } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { periodText } from "@/lib/inspections/model";
import { inspectionScope } from "@/lib/inspections/view";
import { inspectionTablesReady } from "@/lib/inspections/tables";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { LinkButton, LinkTabs, Note, PageHeader, Select } from "@/components/ui";
import { makeHref, type Ctx } from "./parts";
import { CallsTab } from "./tab-calls";
import { StatsTab } from "./tab-stats";
import { IncentiveTab } from "./tab-incentive";
import { CampaignsTab } from "./tab-campaigns";
import { GuideTab } from "./tab-guide";

export const metadata: Metadata = { title: "点検電話" };

const TABS = ["calls", "stats", "incentive", "campaigns", "guide"] as const;
type Tab = (typeof TABS)[number];

/**
 * 点検電話 (src/lib/inspections)。以前に施工したお客様へ点検のご案内の電話をかけ、結果・点検の予定・案件へのつなぎを記録する。
 * タブ: 電話の一覧 / 集計 (店舗別・担当者別・日ごと) / インセンティブ (勤怠のインセンティブと同じ数え方) / 回と対象の一覧 / トークマニュアル・点検ルール
 */
export default async function InspectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canUseInspections(user)) redirect("/");
  const db = getDb();
  const today = toDateKey(new Date());
  const scope = inspectionScope(db, user, { campaign: sp.campaign, store: sp.store }, today);
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "calls";
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const users = new Map(db.users.map((u) => [u.id, u]));
  const base = { campaign: scope.campaign?.id, store: scope.store === "all" ? "all" : scope.store };
  const ctx: Ctx = {
    db,
    user,
    sp,
    scope,
    today,
    storeName: (id) => stores.get(id)?.shortName ?? stores.get(id)?.name ?? id,
    userName: (id) => users.get(id)?.name ?? "-",
    href: makeHref(base),
  };
  const c = scope.campaign;
  const tabs = [
    { key: "calls", label: "電話の一覧" },
    { key: "stats", label: "集計" },
    { key: "incentive", label: "インセンティブ" },
    { key: "campaigns", label: canManageInspectionCampaigns(user) ? "回と対象の一覧" : "回" },
    { key: "guide", label: "トークマニュアル・点検ルール" },
  ];
  const exportQs = new URLSearchParams({ ...(c ? { campaign: c.id } : {}), store: scope.store, ...(sp.from ? { from: sp.from } : {}), ...(sp.to ? { to: sp.to } : {}) }).toString();

  return (
    <div className="@container">
      <PageHeader
        icon={<PhoneOutgoing />}
        title="点検電話"
        description="以前に施工したお客様へ、点検のご案内の電話をかけます。結果をその場で選び、点検の予定・問い合わせにつなげます。点検に伺った件数は、電話をした人の点検のインセンティブになります。"
        actions={
          c ? (
            <>
              <LinkButton href={`/print/inspections?${exportQs}&filter=${sp.filter ?? "todo"}`} size="sm" variant="secondary">
                一覧を印刷
              </LinkButton>
              <LinkButton href={`/api/inspections?${exportQs}&format=xlsx`} size="sm" variant="secondary" download>
                Excel
              </LinkButton>
              <LinkButton href={`/api/inspections?${exportQs}&format=csv`} size="sm" variant="secondary" download>
                CSV
              </LinkButton>
            </>
          ) : undefined
        }
      />
      {!inspectionTablesReady() && <Note tone="warn">点検電話の記録の準備ができていません。システムの管理担当に連絡してください (一覧の作成・記録はできません)。</Note>}

      {scope.campaigns.length > 0 && (
        <AutoApplyForm action="/inspections" label="回と店舗" className="mb-3 flex flex-wrap items-end gap-2" testId="inspection-scope">
          <input type="hidden" name="tab" value={tab} />
          <label className="block">
            <span className="label">回</span>
            <Select name="campaign" defaultValue={c?.id} className="w-auto">
              {scope.campaigns.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                  {x.status === "closed" ? " (終了)" : ""}
                </option>
              ))}
            </Select>
          </label>
          {scope.storeIds.length > 1 && (
            <label className="block">
              <span className="label">店舗</span>
              <Select name="store" defaultValue={scope.store} className="w-auto">
                <option value="all">すべての店舗</option>
                {scope.storeIds.map((s) => (
                  <option key={s} value={s}>
                    {ctx.storeName(s)}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {c && (
            <p className="pb-2 text-xs text-ink-3">
              施工時期 {periodText(c.salesFrom, c.salesTo)}
              {c.callFrom || c.callTo ? ` · 電話の期間 ${periodText(c.callFrom, c.callTo)}` : ""}
            </p>
          )}
        </AutoApplyForm>
      )}

      <LinkTabs items={tabs.map((t) => ({ href: ctx.href({ tab: t.key === "calls" ? undefined : t.key }), label: t.label }))} current={ctx.href({ tab: tab === "calls" ? undefined : tab })} />

      {tab === "calls" && <CallsTab ctx={ctx} />}
      {tab === "stats" && <StatsTab ctx={ctx} />}
      {tab === "incentive" && <IncentiveTab ctx={ctx} />}
      {tab === "campaigns" && <CampaignsTab ctx={ctx} />}
      {tab === "guide" && <GuideTab ctx={ctx} />}
    </div>
  );
}
