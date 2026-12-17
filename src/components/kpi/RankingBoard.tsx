import { Trophy } from "lucide-react";
import type { Store } from "@/lib/db/types";
import { Card, CardHeader, StoreTag } from "@/components/ui";

/**
 * 部門ごとのランキング (KPI → インセンティブ のベスト 5・Google 口コミの MVP のベスト 3。お客様のご要望 2026-12-17 夜「■1」「■3」)
 * 順位は同点を同じ順位にし、次の順位を飛ばす (計算は src/lib/incentive.ts の competitionRanks)
 */
export interface RankingBoardRow {
  rank: number;
  name: string;
  storeId?: string;
  points: number;
  detail?: string;
}

const MEDAL = ["bg-amber-100 text-amber-800 ring-amber-300", "bg-slate-100 text-slate-700 ring-slate-300", "bg-orange-100 text-orange-800 ring-orange-300"];

export function RankingBoard({ title, description, rankings, stores, testId = "ranking-board" }: { title: string; description?: string; rankings: { key: string; label: string; unit: string; rows: RankingBoardRow[] }[]; stores: Store[]; testId?: string }) {
  return (
    <Card className="mb-4" id={testId}>
      <CardHeader icon={<Trophy className="h-4 w-4 text-amber-600" aria-hidden />} title={title} description={description} />
      <div className={`grid grid-cols-1 gap-3 ${rankings.length > 1 ? "@3xl:grid-cols-3" : ""}`}>
        {rankings.map((k) => (
          <section key={k.key} className="rounded-xl border border-line" data-testid={`ranking-${k.key}`}>
            <h3 className="border-b border-line bg-subtle/60 px-3 py-1.5 text-xs font-semibold text-ink">{k.label}</h3>
            {k.rows.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-ink-3">まだ記録がありません</p>
            ) : (
              <ol className="divide-y divide-line">
                {k.rows.map((r, i) => (
                  <li key={`${r.rank}-${r.name}-${i}`} className="flex items-center gap-2 px-3 py-1.5 text-sm">
                    <span className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ring-1 ${MEDAL[r.rank - 1] ?? "bg-panel text-ink-2 ring-line"}`}>{r.rank}</span>
                    <span className="min-w-0 flex-1">
                      <span className="font-medium text-ink">{r.name}</span>
                      {r.storeId && <span className="ml-1"><StoreTag store={stores.find((s) => s.id === r.storeId)} short /></span>}
                      {r.detail && <span className="block text-[10px] text-ink-3">{r.detail}</span>}
                    </span>
                    <span className="shrink-0 text-right font-semibold tnum text-ink">{r.points.toLocaleString("ja-JP")}<span className="ml-0.5 text-[10px] font-normal text-ink-3">{k.unit}</span></span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        ))}
      </div>
    </Card>
  );
}
