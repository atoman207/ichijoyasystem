import type { ReactNode } from "react";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { Button } from "@/components/ui";

/** 年度・店舗の選択 (個人件数売上・年間チラシ計画・発注・町別反応率で共通) */
export function PlanScopeForm({ tab, scope, children, extra }: { tab: string; scope: PromoPlanScope; children?: ReactNode; extra?: ReactNode }) {
  return (
    <form action="/promotions" className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="tab" value={tab} />
      <label className="block">
        <span className="label">年度 ({scope.startMonth} 月〜)</span>
        <select name="pfy" defaultValue={scope.fy} className="field h-9 py-1 text-sm">
          {scope.fyChoices.map((y) => <option key={y} value={y}>{y}年度{y === scope.curFy ? " (今年度)" : ""}</option>)}
        </select>
      </label>
      {scope.canAll && (
        <label className="block">
          <span className="label">店舗</span>
          <select name="store" defaultValue={scope.store} className="field h-9 py-1 text-sm">
            <option value="">全店</option>
            {scope.visible.map((id) => <option key={id} value={id}>{scope.storeName(id)}</option>)}
          </select>
        </label>
      )}
      {extra}
      <Button type="submit" size="sm" variant="secondary">表示</Button>
      {children && <span className="ml-auto flex flex-wrap items-center gap-2">{children}</span>}
    </form>
  );
}

export function ToolLink({ href, icon, children, download }: { href: string; icon?: ReactNode; children: ReactNode; download?: boolean }) {
  return (
    <a href={href} download={download || undefined} className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-xs font-medium text-ink shadow-xs hover:bg-subtle">
      {icon}
      {children}
    </a>
  );
}

export const yen = (v: number | undefined) => (v === undefined ? "" : `${Math.round(v).toLocaleString("ja-JP")}`);
export const ymd = (d: string) => d.replaceAll("-", "/");
export const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
export const rate = (r: number | undefined) => (r === undefined ? "" : `${r.toFixed(2)}%`);
