import Link from "next/link";
import { FileSpreadsheet, Printer } from "lucide-react";
import type { Database, User } from "@/lib/db/types";
import { canEditPromoPlanStore, canManagePromoPlan, canMarkPromoDistributed } from "@/lib/auth/permissions";
import { monthGrid, planTotals, storeSummaries, unitCost } from "@/lib/promo-plan/calc";
import { PROMO_ALLOC_LABEL, PROMO_MEDIA, PROMO_MEDIUM_LABEL, lineCopies, readPlan, readVendors } from "@/lib/promo-plan/model";
import { promoFyMonths } from "@/lib/ops-reports/promo-products";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { markPlanDistributed, savePlanBudget } from "@/lib/actions/promo-plan";
import { Badge, Button, Card, CardHeader, LinkButton, Note } from "@/components/ui";
import { PlanScopeForm, ToolLink, md, yen } from "./plan-parts";

const n = (v: number | undefined) => (v === undefined ? "" : Math.round(v).toLocaleString("ja-JP"));

/**
 * 販促と媒体の分析 → 年間チラシ計画 (スプレッドシート「YYYY年度チラシ計画」の代わり)。
 * 予算・店舗の配分・単価 (本部スタッフ・管理者) と、店舗の計画の行 (店長は自店舗)。計算は src/lib/promo-plan/calc.ts
 */
export function PlanTab({ db, realUser, scope, back, today }: { db: Database; realUser: User; scope: PromoPlanScope; back: string; today: string }) {
  const plan = readPlan(db, scope.fy);
  const summaries = storeSummaries(plan, scope.storeIds);
  const totals = planTotals(plan, scope.storeIds);
  const months = promoFyMonths(scope.fy, scope.startMonth);
  const grid = monthGrid(plan, scope.storeIds, months);
  const vendors = new Map(readVendors(db).map((v) => [v.id, v.name]));
  const manage = canManagePromoPlan(realUser);
  const canAdd = scope.storeIds.some((s) => canEditPromoPlanStore(realUser, s));
  const q = new URLSearchParams({ kind: "plan", pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}) }).toString();
  const lines = plan.lines.filter((l) => scope.storeIds.includes(l.storeId));
  const due = lines.filter((l) => !l.distributed && l.date <= today && canMarkPromoDistributed(realUser, l.storeId));
  return (
    <div className="space-y-4">
      <PlanScopeForm tab="plan" scope={scope}>
        {canAdd && <LinkButton href={`/promotions/plan/line?${new URLSearchParams({ fy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}), returnTo: back }).toString()}`} size="sm">+ 計画の行を追加</LinkButton>}
        <ToolLink href={`/print/promo-plan?${q}`} icon={<Printer className="h-3.5 w-3.5" aria-hidden />}>印刷</ToolLink>
        <ToolLink href={`/api/promotions/plan?${q}`} download icon={<FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}>Excel</ToolLink>
      </PlanScopeForm>
      <Note>
        店長が自店舗の行 (配布日・種類・業者・チラシの内容・按分 / 店舗別・発注エリアごとの部数) を作り、本部が予算・店舗の配分・単価を決めます。費用 = 部数 × (印刷費 + 配布・折込の費用)。
        配布が済んだ行を「配布済み」にすると、町別反応率の実績 (配布部数) に入ります。
      </Note>

      <Card padded={false}>
        <div className="px-5 pt-5"><CardHeader title={`店舗ごとの合計 (${scope.fy}年度)`} description={`按分予算 ${n(plan.budget.totalCopies) || "-"} 部・計画の合計 ${n(totals.total)} 部・費用の目安 ${yen(totals.cost)} 円 (1 部あたり ${totals.average.toFixed(2)} 円)`} /></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-xs" data-testid="plan-summary">
            <thead>
              <tr className="bg-subtle text-ink-2">
                <th className="px-3 py-2 text-left font-medium">店舗</th>
                <th className="px-2 py-2 text-right font-medium">配分部数</th>
                <th className="px-2 py-2 text-right font-medium">計画の合計</th>
                {PROMO_MEDIA.filter((m) => m !== "other" || totals.byMedium.other).map((m) => <th key={m} className="px-2 py-2 text-right font-medium">{PROMO_MEDIUM_LABEL[m]}</th>)}
                <th className="px-2 py-2 text-right font-medium">配分を超えた部数</th>
                <th className="px-2 py-2 text-right font-medium">店舗別の部数</th>
                <th className="px-2 py-2 text-right font-medium">費用 (目安)</th>
                <th className="px-2 py-2 text-right font-medium">店舗の費用</th>
                <th className="px-3 py-2 text-right font-medium">配布済み</th>
              </tr>
            </thead>
            <tbody>
              {summaries.map((s) => (
                <tr key={s.storeId} className="border-t border-line">
                  <td className="px-3 py-1.5">{scope.storeName(s.storeId)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.allocated)}</td>
                  <td className="px-2 py-1.5 text-right tnum font-semibold">{n(s.total)}</td>
                  {PROMO_MEDIA.filter((m) => m !== "other" || totals.byMedium.other).map((m) => <td key={m} className="px-2 py-1.5 text-right tnum">{n(s.byMedium[m] || undefined)}</td>)}
                  <td className={`px-2 py-1.5 text-right tnum ${s.over ? "font-semibold text-critical" : ""}`}>{s.over ? n(s.over) : ""}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(s.storeOwn || undefined)}</td>
                  <td className="px-2 py-1.5 text-right tnum">{yen(s.cost)}</td>
                  <td className="px-2 py-1.5 text-right tnum" title="店舗別の行の費用 (配分を超えた部数の費用の目安は別)">{yen(s.storeCost || undefined)}{s.overCost ? <span className="block text-[10px] text-ink-3">超過分の目安 {yen(s.overCost)}</span> : null}</td>
                  <td className="px-3 py-1.5 text-right tnum">{n(s.distributed || undefined)}</td>
                </tr>
              ))}
              <tr className="border-t border-line bg-subtle/60 font-semibold">
                <td className="px-3 py-1.5">合計</td>
                <td className="px-2 py-1.5 text-right tnum">{n(totals.allocated || undefined)}</td>
                <td className="px-2 py-1.5 text-right tnum">{n(totals.total)}</td>
                {PROMO_MEDIA.filter((m) => m !== "other" || totals.byMedium.other).map((m) => <td key={m} className="px-2 py-1.5 text-right tnum">{n(totals.byMedium[m] || undefined)}</td>)}
                <td className="px-2 py-1.5" />
                <td className="px-2 py-1.5" />
                <td className="px-2 py-1.5 text-right tnum">{yen(totals.cost)}</td>
                <td className="px-2 py-1.5" />
                <td className="px-3 py-1.5" />
              </tr>
            </tbody>
          </table>
        </div>
      </Card>

      <Card padded={false}>
        <div className="px-5 pt-5"><CardHeader title="月ごとの計画" description="配布日・内容・部数 (印 = 按分 / 店 = 店舗別)。行を押すと変えられます" /></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] table-fixed text-xs" data-testid="plan-grid">
            <thead><tr className="bg-subtle text-ink-2"><th className="w-14 px-3 py-2 text-left font-medium">月</th>{scope.storeIds.map((s) => <th key={s} className="px-2 py-2 text-left font-medium">{scope.storeName(s)}</th>)}</tr></thead>
            <tbody>
              {months.map((m) => (
                <tr key={m} className="border-t border-line align-top">
                  <td className="px-3 py-1.5">{Number(m.slice(5))}月</td>
                  {scope.storeIds.map((sid) => (
                    <td key={sid} className="px-2 py-1">
                      {(grid.get(sid)?.get(m) ?? []).map((l) => {
                        const edit = canEditPromoPlanStore(realUser, l.storeId);
                        const body = (
                          <>
                            <span className="tnum">{l.dateText ?? md(l.date)}</span> <span className="text-ink-3">{PROMO_MEDIUM_LABEL[l.medium]}</span> {l.content} <span className="tnum font-semibold">{n(lineCopies(l))}</span>
                            <span className="ml-1 text-[10px] text-ink-3">{l.alloc === "store" ? "店" : "按"}</span>
                            {l.distributed ? <span className="ml-1 text-[10px] text-good">配布済</span> : l.ordered ? <span className="ml-1 text-[10px] text-info">発注済</span> : null}
                          </>
                        );
                        return (
                          <div key={l.id} className="py-0.5 leading-snug">
                            {edit ? <Link href={`/promotions/plan/line?${new URLSearchParams({ fy: String(scope.fy), id: l.id, returnTo: back }).toString()}`} className="hover:underline">{body}</Link> : body}
                          </div>
                        );
                      })}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {due.length > 0 && (
        <Card id="due">
          <CardHeader title={`配布日を過ぎた行 (${due.length} 件)`} description="配布が済んだら選んで「配布済みにする」。町別反応率の実績になります" />
          <form action={markPlanDistributed} className="space-y-2">
            <input type="hidden" name="fy" value={scope.fy} />
            <input type="hidden" name="returnTo" value={`${back}#due`} />
            <div className="max-h-72 space-y-1 overflow-y-auto text-xs">
              {due.map((l) => (
                <label key={l.id} className="flex items-center gap-2">
                  <input type="checkbox" name="lineIds" value={l.id} defaultChecked />
                  <span className="tnum">{l.date.replaceAll("-", "/")}</span>
                  <span>{scope.storeName(l.storeId)}</span>
                  <span className="text-ink-3">{PROMO_MEDIUM_LABEL[l.medium]}</span>
                  <span>{l.content}</span>
                  <span className="tnum font-semibold">{n(lineCopies(l))} 部</span>
                  {l.areas.length === 0 && <Badge tone="warn">発注エリアなし</Badge>}
                </label>
              ))}
            </div>
            <Button type="submit" size="sm">配布済みにする</Button>
          </form>
        </Card>
      )}

      <Card padded={false}>
        <div className="px-5 pt-5"><CardHeader title="計画の行" description="業者・発注エリア・発注と配布の状況" /></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-xs" data-testid="plan-lines">
            <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-2 text-left font-medium">配布日</th><th className="px-2 py-2 text-left font-medium">店舗</th><th className="px-2 py-2 text-left font-medium">種類</th><th className="px-2 py-2 text-left font-medium">業者</th><th className="px-2 py-2 text-left font-medium">内容</th><th className="px-2 py-2 text-left font-medium">按分 / 店舗別</th><th className="px-2 py-2 text-right font-medium">部数</th><th className="px-2 py-2 text-left font-medium">発注エリア</th><th className="px-3 py-2 text-left font-medium">状況</th></tr></thead>
            <tbody>
              {lines.length === 0 && <tr><td colSpan={9} className="px-3 py-6 text-center text-ink-3">この年度の計画はまだありません。</td></tr>}
              {lines.map((l) => (
                <tr key={l.id} className="border-t border-line">
                  <td className="px-3 py-1.5 tnum">{canEditPromoPlanStore(realUser, l.storeId) ? <Link className="text-accent hover:underline" href={`/promotions/plan/line?${new URLSearchParams({ fy: String(scope.fy), id: l.id, returnTo: back }).toString()}`}>{l.date.replaceAll("-", "/")}</Link> : l.date.replaceAll("-", "/")}{l.dateText && l.dateText !== md(l.date) ? <span className="ml-1 text-ink-3">({l.dateText})</span> : null}</td>
                  <td className="px-2 py-1.5">{scope.storeName(l.storeId)}</td>
                  <td className="px-2 py-1.5">{PROMO_MEDIUM_LABEL[l.medium]}</td>
                  <td className="px-2 py-1.5">{l.vendorId ? vendors.get(l.vendorId) ?? "" : <span className="text-ink-3">未定</span>}</td>
                  <td className="px-2 py-1.5">{l.content}{l.note ? <span className="block text-[10px] text-ink-3">{l.note}</span> : null}</td>
                  <td className="px-2 py-1.5">{PROMO_ALLOC_LABEL[l.alloc]}</td>
                  <td className="px-2 py-1.5 text-right tnum">{n(lineCopies(l))}</td>
                  <td className="px-2 py-1.5">{l.areas.length ? `${l.areas.length} エリア` : <span className="text-ink-3">指定なし</span>}</td>
                  <td className="px-3 py-1.5">{l.distributed ? <Badge tone="good">配布済み</Badge> : l.ordered ? <Badge tone="info">発注済み</Badge> : <Badge>未発注</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card id="budget">
        <CardHeader title="予算・店舗の配分・単価" description={manage ? "本部スタッフ・管理者が入力します" : "本部が決めた予算と単価"} />
        <form action={savePlanBudget} className="space-y-4">
          <input type="hidden" name="fy" value={scope.fy} />
          <input type="hidden" name="returnTo" value={`${back}#budget`} />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3 @4xl:grid-cols-5">
            <label className="block"><span className="label">按分予算の部数 (全店)</span><input name="totalCopies" defaultValue={plan.budget.totalCopies ?? ""} disabled={!manage} inputMode="numeric" className="field text-right" /></label>
            {db.stores.filter((s) => s.kind !== "hq").map((s) => (
              <label key={s.id} className="block"><span className="label">{s.shortName} の配分部数</span><input name={`alloc_${s.id}`} defaultValue={plan.budget.stores[s.id] ?? ""} disabled={!manage} inputMode="numeric" className="field text-right" /></label>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-xs">
              <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-2 text-left font-medium">種類</th><th className="px-2 py-2 text-right font-medium">印刷費 (1 部・円)</th><th className="px-2 py-2 text-right font-medium">配布・折込の費用 (1 部・円)</th><th className="px-2 py-2 text-right font-medium">1 部あたり</th><th className="px-3 py-2 text-right font-medium">費用 (目安)</th></tr></thead>
              <tbody>
                {PROMO_MEDIA.map((m) => (
                  <tr key={m} className="border-t border-line">
                    <td className="px-3 py-1.5">{PROMO_MEDIUM_LABEL[m]}</td>
                    <td className="px-2 py-1 text-right"><input name={`print_${m}`} defaultValue={plan.budget.prices[m]?.print ?? ""} disabled={!manage} inputMode="decimal" className="field h-8 w-24 py-0 text-right text-xs" /></td>
                    <td className="px-2 py-1 text-right"><input name={`delivery_${m}`} defaultValue={plan.budget.prices[m]?.delivery ?? ""} disabled={!manage} inputMode="decimal" className="field h-8 w-24 py-0 text-right text-xs" /></td>
                    <td className="px-2 py-1.5 text-right tnum">{unitCost(plan.budget, m) ? unitCost(plan.budget, m).toFixed(2) : ""}</td>
                    <td className="px-3 py-1.5 text-right tnum">{yen(totals.costByMedium[m] || undefined)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-xs">
              <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-2 text-left font-medium">配布できる最大の部数</th>{PROMO_MEDIA.filter((m) => m !== "other").map((m) => <th key={m} className="px-2 py-2 text-right font-medium">{PROMO_MEDIUM_LABEL[m]}</th>)}</tr></thead>
              <tbody>
                {db.stores.filter((s) => s.kind !== "hq").map((s) => (
                  <tr key={s.id} className="border-t border-line">
                    <td className="px-3 py-1.5">{s.shortName}</td>
                    {PROMO_MEDIA.filter((m) => m !== "other").map((m) => <td key={m} className="px-2 py-1 text-right"><input name={`max_${s.id}_${m}`} defaultValue={plan.budget.max[s.id]?.[m] ?? ""} disabled={!manage} inputMode="numeric" className="field h-8 w-24 py-0 text-right text-xs" /></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <label className="block"><span className="label">メモ</span><input name="note" defaultValue={plan.budget.note ?? ""} disabled={!manage} className="field" /></label>
          {manage && <Button type="submit" size="sm">予算・配分・単価を保存</Button>}
        </form>
      </Card>
    </div>
  );
}
