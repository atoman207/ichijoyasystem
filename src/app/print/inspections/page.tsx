import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseInspections } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { CALL_FILTER, INSPECTION_RESULT, jstDay, periodText } from "@/lib/inspections/model";
import { phonesOfCall } from "@/lib/inspections/targets";
import { filterCalls, inspectionScope, isCallFilter } from "@/lib/inspections/view";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

const ymd = (d?: string) => (d ? d.replaceAll("-", "/") : "");

/** 点検電話の一覧の印刷 (A4 横。過去の点検リストと同じ並び + 手で書ける かけた日・反応・担当・備考の欄) */
export default async function InspectionsPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canUseInspections(user)) redirect("/");
  const db = await syncDb();
  const today = toDateKey(new Date());
  const scope = inspectionScope(db, user, { campaign: sp.campaign, store: sp.store }, today);
  const filter = isCallFilter(sp.filter) ? sp.filter : "todo";
  const rows = filterCalls(scope.calls, { filter });
  const storeName = (id: string) => db.stores.find((s) => s.id === id)?.shortName ?? id;
  const userName = (id?: string) => (id ? (db.users.find((u) => u.id === id)?.name ?? "") : "");
  const back = `/inspections?${new URLSearchParams({ ...(scope.campaign ? { campaign: scope.campaign.id } : {}), store: scope.store }).toString()}`;

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 8mm; } .ip td, .ip th { border: 1px solid #999; padding: 2px 4px; } .ip tr { break-inside: avoid; }"}</style>
      <PrintToolbar backHref={back} />
      <div className="mx-auto w-[287mm] max-w-full bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        <h1 className="text-lg font-semibold tracking-wide">
          点検電話 {scope.campaign?.name ?? ""} {scope.store === "all" ? "" : storeName(scope.store)}
        </h1>
        <p className="mb-2 text-[11px] text-ink-2">
          {scope.campaign ? `施工時期 ${periodText(scope.campaign.salesFrom, scope.campaign.salesTo)} · ` : ""}
          {CALL_FILTER[filter]} {rows.length} 件 · 出力 {ymd(today)}
        </p>
        <table className="ip w-full border-collapse text-[10px]">
          <thead>
            <tr className="bg-subtle">
              <th className="w-6">No</th>
              {scope.store === "all" && <th>店舗</th>}
              <th>得意先名</th>
              <th>住所</th>
              <th>最新売上</th>
              <th>電話1</th>
              <th>電話2</th>
              <th>前回の結果</th>
              <th className="w-16">かけた日</th>
              <th className="w-24">反応</th>
              <th className="w-12">担当</th>
              <th className="w-32">備考</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c, i) => {
              const phones = phonesOfCall(db, c);
              return (
                <tr key={c.id}>
                  <td className="text-right">{i + 1}</td>
                  {scope.store === "all" && <td>{storeName(c.storeId)}</td>}
                  <td>{c.name}</td>
                  <td>{c.address ?? ""}</td>
                  <td>{ymd(c.lastSaleDate)}</td>
                  <td className="whitespace-nowrap">{phones[0]?.number ?? ""}</td>
                  <td className="whitespace-nowrap">{phones[1]?.number ?? ""}</td>
                  <td>{c.lastResult && c.lastCalledAt ? `${ymd(jstDay(c.lastCalledAt)).slice(5)} ${INSPECTION_RESULT[c.lastResult].short} ${userName(c.lastCalledBy)}` : ""}</td>
                  <td />
                  <td />
                  <td>{userName(c.assigneeId)}</td>
                  <td>{c.note ?? ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
