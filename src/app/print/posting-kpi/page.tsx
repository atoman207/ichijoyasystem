import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canReadStoreRecords, canViewPostingKpi } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { fmtDate, toDateKey } from "@/lib/format";
import { defaultPostingWeek, postingKpiReport, postingWeek } from "@/lib/posting-kpi";
import { PrintToolbar } from "@/components/features/PrintToolbar";
import { PostingPropertyTable, PostingStaffTable, PostingStoreTable, PostingTrendTable, type PostingNames } from "@/components/kpi/PostingKpiTables";

export const dynamic = "force-dynamic";

/** ポスティングの KPI の印刷 (A4 横。週 1 回の会議用。画面と同じ集計 = src/lib/posting-kpi.ts の postingKpiReport) */
export default async function PostingKpiPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canViewPostingKpi(user)) redirect("/kpi");
  const db = await syncDb();
  const today = toDateKey(new Date());
  const week = sp.week && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? postingWeek(sp.week).from : defaultPostingWeek(today).from;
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
  const withDetails = sp.details !== "0";

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 8mm; } @media print { .pk-break { break-before: page; } }"}</style>
      <PrintToolbar backHref={`/kpi/posting?week=${report.from}`} />
      <div className="mx-auto w-[287mm] max-w-full bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-wide">ポスティング KPI</h1>
            <p className="text-[11px] text-ink-2">
              {fmtDate(report.from, { weekday: true })} 〜 {fmtDate(report.to, { weekday: true })} · 個人のお客様の物件 · 集計日 = 配った日 · 1 物件あたりの平均配布枚数 = 配布枚数 ÷ 物件件数 (目標は店舗全体で判断)
            </p>
            <p className="text-[9px] text-ink-3">出力 {today.replaceAll("-", "/")} · 前週 = {fmtDate(report.prevFrom)} 〜 {fmtDate(report.prevTo)}</p>
          </div>
        </div>
        <h2 className="mb-1 text-[12px] font-semibold">全店舗の比較</h2>
        <PostingStoreTable report={report} names={names} print />
        <h2 className="mb-1 mt-4 text-[12px] font-semibold">担当者別 (物件件数 = 引取・現地見積に行った物件)</h2>
        <PostingStaffTable report={report} names={names} print />
        <h2 className="mb-1 mt-4 text-[12px] font-semibold">週ごとの推移 (1 物件あたり・かっこは物件件数)</h2>
        <PostingTrendTable report={report} names={names} print />
        {withDetails && report.properties.length > 0 && (
          <div className="pk-break">
            <h2 className="mb-1 mt-4 text-[12px] font-semibold">物件の明細 ({report.properties.length} 件)</h2>
            <PostingPropertyTable report={report} names={names} print />
          </div>
        )}
      </div>
    </div>
  );
}
