import { FileSpreadsheet, Printer } from "lucide-react";
import type { Database, User } from "@/lib/db/types";
import { canEditPromoPlanStore } from "@/lib/auth/permissions";
import { individualReport } from "@/lib/promo-plan/individual";
import { readIndividual } from "@/lib/promo-plan/model";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { saveIndividualTargets } from "@/lib/actions/promo-plan";
import { Button, Card, CardHeader, Note } from "@/components/ui";
import { PlanScopeForm, ToolLink } from "./plan-parts";

const n = (v: number | undefined) => (v === undefined ? "" : Math.round(v).toLocaleString("ja-JP"));
const mon = (m: string) => `${Number(m.slice(5))}月`;

/**
 * 販促と媒体の分析 → 個人件数売上 (スプレッドシート「個人件数売上」の代わり)。
 * 実績は受注から自動 (src/lib/promo-plan/individual.ts)。目標は店長 (自店舗)・本部スタッフ・管理者が入力
 */
export function IndividualTab({ db, realUser, scope, back }: { db: Database; realUser: User; scope: PromoPlanScope; back: string }) {
  const r = individualReport(db, scope.fy, scope.storeIds, scope.startMonth);
  const saved = readIndividual(db)[String(scope.fy)] ?? {};
  const q = new URLSearchParams({ kind: "individual", pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}) }).toString();
  return (
    <div className="space-y-4">
      <PlanScopeForm tab="individual" scope={scope}>
        <ToolLink href={`/print/promo-plan?${q}`} icon={<Printer className="h-3.5 w-3.5" aria-hidden />}>印刷</ToolLink>
        <ToolLink href={`/api/promotions/plan?${q}`} download icon={<FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}>Excel</ToolLink>
      </PlanScopeForm>
      <Note>
        件数 = 個人のお客様の案件 (売上計上日の月。KPI の個人件数と同じ数え方で、同じお客様の続けての案件は 1 件)。売上は税別 (同じお客様の続けての案件の売上も入れます)。客単価 = 売上 ÷ 件数。
        前年実績はスプレッドシートから取り込んだ値 (なければシステムの前年の同じ月)。
      </Note>

      <Card padded={false}>
        <div className="px-5 pt-5"><CardHeader title={`全店の比較 (${scope.fy}年度)`} description="前年実績 / 目標 / 実績の件数と、実績の売上 (税別)・客単価" /></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs" data-testid="individual-summary">
            <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-2 text-left font-medium">店舗</th><th className="px-2 py-2 text-right font-medium">前年実績</th><th className="px-2 py-2 text-right font-medium">目標</th><th className="px-2 py-2 text-right font-medium">実績</th><th className="px-2 py-2 text-right font-medium">達成</th><th className="px-2 py-2 text-right font-medium">売上 (税別)</th><th className="px-2 py-2 text-right font-medium">客単価</th><th className="px-3 py-2 text-right font-medium">目標客単価</th></tr></thead>
            <tbody>
              {r.stores.map((s) => (
                <tr key={s.storeId} className="border-t border-line">
                  <td className="px-3 py-1.5">{scope.storeName(s.storeId)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.total.prior)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.total.target || undefined)}</td>
                  <td className="px-2 py-1.5 text-right tnum font-semibold">{n(s.total.count)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{s.total.target ? `${Math.round((s.total.count / s.total.target) * 100)}%` : ""}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.total.sales)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.total.unit)}</td>
                  <td className="px-3 py-1.5 text-right tnum">{n(s.unitTarget)}</td>
                </tr>
              ))}
              <tr className="border-t border-line bg-subtle/60 font-semibold">
                <td className="px-3 py-1.5">合計</td>
                <td className="px-2 py-1.5 text-right tnum">{n(r.total.prior)}</td>
                <td className="px-2 py-1.5 text-right tnum">{n(r.total.target || undefined)}</td>
                <td className="px-2 py-1.5 text-right tnum">{n(r.total.count)}</td>
                <td className="px-2 py-1.5 text-right tnum">{r.total.target ? `${Math.round((r.total.count / r.total.target) * 100)}%` : ""}</td>
                <td className="px-2 py-1.5 text-right tnum">{n(r.total.sales)}</td>
                <td className="px-2 py-1.5 text-right tnum">{n(r.total.unit)}</td>
                <td className="px-3 py-1.5" />
              </tr>
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-2">
        {r.stores.map((s) => {
          const editable = canEditPromoPlanStore(realUser, s.storeId);
          const formId = `ind-${s.storeId}`;
          return (
            <Card key={s.storeId} padded={false}>
              <div className="px-5 pt-5">
                <CardHeader title={`${scope.storeName(s.storeId)} (${scope.fy}年度)`} description={`目標客単価 ${n(s.unitTarget) || "-"} 円${s.unitPrior ? ` (前年 ${n(s.unitPrior)} 円)` : ""}${saved[s.storeId]?.manual ? "・画面で入力した目標" : ""}`} />
              </div>
              {editable && (
                <form id={formId} action={saveIndividualTargets}>
                  <input type="hidden" name="fy" value={scope.fy} />
                  <input type="hidden" name="storeId" value={s.storeId} />
                  <input type="hidden" name="returnTo" value={back} />
                  {s.months.map((m) => <input key={m.month} type="hidden" name="months" value={m.month} />)}
                </form>
              )}
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-xs" data-testid={`individual-${s.storeId}`}>
                  <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-2 text-left font-medium">月</th><th className="px-2 py-2 text-right font-medium">前年実績</th><th className="px-2 py-2 text-right font-medium">目標</th><th className="px-2 py-2 text-right font-medium">実績</th><th className="px-2 py-2 text-right font-medium">売上 (税別)</th><th className="px-3 py-2 text-right font-medium">客単価</th></tr></thead>
                  <tbody>
                    {s.months.map((m) => (
                      <tr key={m.month} className="border-t border-line">
                        <td className="px-3 py-1">{mon(m.month)}</td>
                        <td className={`px-2 py-1 text-right tnum ${m.priorSource === "system" ? "text-ink-3" : ""}`} title={m.priorSource === "system" ? "システムの前年の同じ月" : m.priorSource === "sheet" ? "スプレッドシートの値" : undefined}>{n(m.prior)}</td>
                        <td className="px-2 py-1 text-right tnum">
                          {editable ? <input form={formId} name={`t_${m.month}`} defaultValue={m.target ?? ""} inputMode="numeric" className="field h-7 w-16 px-1.5 py-0 text-right text-xs" aria-label={`${mon(m.month)}の目標`} /> : n(m.target)}
                        </td>
                        <td className={`px-2 py-1 text-right tnum font-semibold ${m.target !== undefined && m.actual.count < m.target ? "text-critical" : ""}`}>{n(m.actual.count)}</td>
                        <td className="px-2 py-1 text-right tnum">{n(m.actual.sales)}</td>
                        <td className="px-3 py-1 text-right tnum">{m.actual.count ? n(m.actual.sales / m.actual.count) : ""}</td>
                      </tr>
                    ))}
                    <tr className="border-t border-line bg-subtle/60 font-semibold">
                      <td className="px-3 py-1.5">合計</td>
                      <td className="px-2 py-1.5 text-right tnum">{n(s.total.prior)}</td>
                      <td className="px-2 py-1.5 text-right tnum">{n(s.total.target || undefined)}</td>
                      <td className="px-2 py-1.5 text-right tnum">{n(s.total.count)}</td>
                      <td className="px-2 py-1.5 text-right tnum">{n(s.total.sales)}</td>
                      <td className="px-3 py-1.5 text-right tnum">{n(s.total.unit)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {editable && (
                <div className="flex flex-wrap items-end gap-2 border-t border-line px-5 py-3">
                  <label className="block">
                    <span className="label">目標客単価 (税別・円)</span>
                    <input form={formId} name="unitTarget" defaultValue={s.unitTarget ?? ""} inputMode="numeric" className="field h-9 w-32 py-1 text-right text-sm" />
                  </label>
                  <Button form={formId} type="submit" size="sm">目標を保存</Button>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
