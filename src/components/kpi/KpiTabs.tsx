import { LinkTabs } from "@/components/ui";
import { canImportData } from "@/lib/auth/permissions";
import type { User } from "@/lib/db/types";

/** KPI 画面のタブ (期間の条件を引き継ぐ)。「スプレッドシートの取込」「分母・照合」は本部スタッフ・管理者だけ */
export function KpiTabs({ current, sp, user }: { current: string; sp: Record<string, string | undefined>; user?: User }) {
  const keep = new URLSearchParams();
  for (const k of ["p", "fy", "period", "from", "to"]) if (sp[k]) keep.set(k, sp[k]!);
  const q = keep.toString();
  const href = (path: string) => (q ? `${path}?${q}` : path);
  const items = [
    { path: "/kpi", label: "概要" },
    // 読み込み (はがきを取り込む作業だけの画面) と集計を分ける (お客様のご要望 2026-12-25)
    { path: "/kpi/surveys/bulk", label: "アンケート読み込み" },
    { path: "/kpi/surveys", label: "アンケート集計" },
    { path: "/kpi/voice", label: "お客様の声" },
    { path: "/kpi/quality", label: "クレーム・手直し" },
    { path: "/kpi/reviews", label: "Google 口コミ" },
    // 整理整頓チェック (src/lib/tidy.ts。インセンティブには入れない)
    { path: "/kpi/tidy", label: "整理整頓" },
    // ポスティング (週ごとの配布枚数・物件件数・目標。src/lib/posting-kpi.ts)
    { path: "/kpi/posting", label: "ポスティング" },
    { path: "/kpi/incentives", label: "インセンティブ" },
    ...(user && canImportData(user) ? [{ path: "/kpi/import", label: "スプレッドシートの取込" }, { path: "/kpi/basis", label: "分母・照合" }] : []),
  ];
  return <LinkTabs current={href(current)} items={items.map((i) => ({ href: href(i.path), label: i.label }))} />;
}
