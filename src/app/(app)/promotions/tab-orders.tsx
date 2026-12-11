import { FileSpreadsheet, Printer } from "lucide-react";
import type { Database, User } from "@/lib/db/types";
import { canManagePromoPlan, canMarkPromoDistributed } from "@/lib/auth/permissions";
import { orderSheets } from "@/lib/promo-plan/calc";
import { PROMO_MEDIUM_LABEL, allVendorAreas, readPlan, readTowns, readVendors } from "@/lib/promo-plan/model";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { markPlanDistributed, markPlanOrdered } from "@/lib/actions/promo-plan";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { Badge, Button, Card, Note } from "@/components/ui";
import { PlanScopeForm, ToolLink } from "./plan-parts";

const n = (v: number) => v.toLocaleString("ja-JP");

/**
 * 販促と媒体の分析 → 発注 (業者 × 配布日 の部数表)。Excel・印刷で業者に渡し、「発注済み」(誰・いつ) を記録する。
 * 配布が済んだら「配布済み」= 町別反応率の実績
 */
export function OrdersTab({ db, realUser, scope, back, today }: { db: Database; realUser: User; scope: PromoPlanScope; back: string; today: string }) {
  const plan = readPlan(db, scope.fy);
  const sheets = orderSheets(plan, readVendors(db), allVendorAreas(db), scope.storeIds, readTowns(db).aliases);
  const manage = canManagePromoPlan(realUser);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const lineById = new Map(plan.lines.map((l) => [l.id, l]));
  const base = { kind: "orders", pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}) };
  const q = new URLSearchParams(base).toString();
  const upcoming = sheets.filter((s) => !s.distributed);
  const past = sheets.filter((s) => s.distributed);
  // 配布日の過ぎた、配布済みの記録のない行 (町別反応率の実績に入らない)
  const overdueIds = upcoming.filter((s) => s.date < today).flatMap((s) => s.lineIds).filter((id) => canMarkPromoDistributed(realUser, lineById.get(id)?.storeId ?? ""));
  const card = (s: (typeof sheets)[number]) => {
    const key = `${s.vendorId}|${s.date}|${s.vendorId ? "" : s.medium}`;
    const sq = new URLSearchParams({ ...base, sheet: key }).toString();
    const first = lineById.get(s.lineIds[0]);
    const orderedBy = first?.ordered ? `${users.get(first.ordered.by) ?? ""} ${first.ordered.at.slice(0, 10).replaceAll("-", "/")}` : "";
    const canDist = s.lineIds.every((id) => canMarkPromoDistributed(realUser, lineById.get(id)?.storeId ?? ""));
    return (
      <Card key={key} padded={false}>
        <div className="flex flex-wrap items-start justify-between gap-2 px-5 pt-4">
          <div>
            <div className="text-sm font-semibold text-ink">{s.date.replaceAll("-", "/")} {s.vendorName}</div>
            <div className="text-xs text-ink-3">{PROMO_MEDIUM_LABEL[s.medium]}・合計 {n(s.total)} 部・{s.rows.length} 行</div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {s.distributed ? <Badge tone="good">配布済み</Badge> : s.ordered ? <Badge tone="info">発注済み {orderedBy}</Badge> : s.partlyOrdered ? <Badge tone="warn">一部だけ発注済み</Badge> : <Badge tone="warn">未発注</Badge>}
            <ToolLink href={`/print/promo-plan?${sq}`} icon={<Printer className="h-3.5 w-3.5" aria-hidden />}>印刷</ToolLink>
            <ToolLink href={`/api/promotions/plan?${sq}`} download icon={<FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}>Excel</ToolLink>
          </div>
        </div>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[560px] text-xs">
            <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">店舗</th><th className="px-2 py-1.5 text-left font-medium">番号</th><th className="px-2 py-1.5 text-left font-medium">発注エリア</th><th className="px-2 py-1.5 text-left font-medium">町名</th><th className="px-3 py-1.5 text-right font-medium">部数</th></tr></thead>
            <tbody>
              {s.rows.map((r, i) => (
                <tr key={`${r.lineId}-${i}`} className="border-t border-line">
                  <td className="px-3 py-1">{scope.storeName(r.storeId)}</td>
                  <td className="px-2 py-1 tnum">{r.code ?? ""}</td>
                  <td className="px-2 py-1">{r.areaName}</td>
                  <td className="px-2 py-1 text-ink-3">{r.towns.join("・")}</td>
                  <td className="px-3 py-1 text-right tnum">{n(r.copies)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-2 px-5 py-3">
          {manage && !s.distributed && (
            <form action={markPlanOrdered}>
              <input type="hidden" name="fy" value={scope.fy} />
              <input type="hidden" name="returnTo" value={back} />
              {s.ordered && <input type="hidden" name="undo" value="1" />}
              {s.lineIds.map((id) => <input key={id} type="hidden" name="lineIds" value={id} />)}
              <Button type="submit" size="sm" variant={s.ordered ? "ghost" : "primary"}>{s.ordered ? "発注の記録を取り消す" : "発注済みにする"}</Button>
            </form>
          )}
          {canDist && s.date <= today && (
            <form action={markPlanDistributed}>
              <input type="hidden" name="fy" value={scope.fy} />
              <input type="hidden" name="returnTo" value={back} />
              {s.distributed && <input type="hidden" name="undo" value="1" />}
              {s.lineIds.map((id) => <input key={id} type="hidden" name="lineIds" value={id} />)}
              <Button type="submit" size="sm" variant={s.distributed ? "ghost" : "secondary"}>{s.distributed ? "配布済みの記録を取り消す" : "配布済みにする"}</Button>
            </form>
          )}
        </div>
      </Card>
    );
  };
  return (
    <div className="space-y-4">
      <PlanScopeForm tab="orders" scope={scope}>
        <ToolLink href={`/print/promo-plan?${q}`} icon={<Printer className="h-3.5 w-3.5" aria-hidden />}>すべて印刷</ToolLink>
        <ToolLink href={`/api/promotions/plan?${q}`} download icon={<FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}>すべて Excel</ToolLink>
      </PlanScopeForm>
      <Note>
        年間チラシ計画の行を 業者 × 配布日 でまとめた部数表です。業者に渡したら「発注済みにする」(本部スタッフ・管理者)。発注エリアごとの部数は計画の行で入れます (入れていない行は「エリアの指定なし」の 1 行)。
        部数の変更はオリコミ日の 3 週前までに業者へ連絡してください。
      </Note>
      {overdueIds.length > 0 && (
        <Card>
          <form action={markPlanDistributed} className="flex flex-wrap items-center gap-3" data-testid="bulk-distributed">
            <input type="hidden" name="fy" value={scope.fy} />
            <input type="hidden" name="returnTo" value={back} />
            {overdueIds.map((id) => <input key={id} type="hidden" name="lineIds" value={id} />)}
            <p className="min-w-0 flex-1 text-sm text-ink-2">配布日の過ぎた行のうち {overdueIds.length} 行に配布済みの記録がありません。配布済みの行の部数だけが町別反応率の実績に入ります。配れなかった回は計画の行を直すか削除してください。</p>
            <ConfirmSubmit message={`配布日の過ぎた ${overdueIds.length} 行を配布済みにしますか？`} className="h-9 rounded-lg border border-line px-3 text-sm hover:bg-subtle">過ぎた回をまとめて配布済みにする</ConfirmSubmit>
          </form>
        </Card>
      )}
      {sheets.length === 0 && <Card><p className="text-sm text-ink-3">この年度の計画の行はまだありません。</p></Card>}
      {upcoming.length > 0 && <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-2">{upcoming.map(card)}</div>}
      {past.length > 0 && (
        <details className="rounded-2xl border border-line/70 bg-panel p-4">
          <summary className="cursor-pointer text-sm font-medium text-ink">配布済みの部数表 ({past.length} 件)</summary>
          <div className="mt-3 grid grid-cols-1 gap-4 @5xl:grid-cols-2">{past.map(card)}</div>
        </details>
      )}
    </div>
  );
}
