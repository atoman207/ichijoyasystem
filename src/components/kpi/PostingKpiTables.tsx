import Link from "@/components/ui/Link";
import clsx from "clsx";
import { Badge } from "@/components/ui";
import type { PostingKpiReport, StaffPostingStat, StorePostingStat } from "@/lib/posting-kpi";

/**
 * ポスティングの KPI の表 (KPI → ポスティング の画面と印刷で共通。src/lib/posting-kpi.ts の postingKpiReport)
 */

export interface PostingNames {
  store: (id: string) => string;
  user: (id: string) => string;
  /** 社員の所属 (店舗の略称) */
  userStore: (id: string) => string;
  /** その店舗の物件のお客様の名前を出してよいか (顧客情報の閲覧の範囲) */
  customerVisible: (storeId: string) => boolean;
}

const n0 = (n: number) => n.toLocaleString("ja-JP");
const avgText = (n: number | null | undefined) => (n === null || n === undefined ? "-" : n.toFixed(1));
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const diffText = (cur: number | null, prev: number | null | undefined) => {
  if (cur === null || prev === null || prev === undefined) return "-";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "±0" : `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}`;
};

function Judge({ row, print }: { row: Pick<StorePostingStat, "achieved" | "rate" | "target">; print?: boolean }) {
  if (row.target === undefined) return <span className="text-ink-3">-</span>;
  if (row.achieved === undefined) return <span className="text-ink-3">物件なし</span>;
  if (print) return <span className={clsx("font-semibold", row.achieved ? "text-good-ink" : "text-critical-ink")}>{row.achieved ? "○ 達成" : "× 未達"} ({row.rate}%)</span>;
  return (
    <Badge tone={row.achieved ? "good" : "critical"}>
      {row.achieved ? "達成" : "未達"} {row.rate}%
    </Badge>
  );
}

const TH = "px-3 py-2 font-medium";
const TD = "px-3 py-2";

/** 全店舗の比較 (今週・前週・前週との差) */
export function PostingStoreTable({ report, names, print }: { report: PostingKpiReport; names: PostingNames; print?: boolean }) {
  const prev = new Map(report.prevStores.map((r) => [r.storeId, r]));
  return (
    <table className={clsx("w-full", print ? "text-[11px]" : "min-w-[760px] text-sm")} data-testid="posting-stores">
      <thead>
        <tr className="bg-subtle text-xs text-ink-2">
          <th className={clsx(TH, "text-left")}>店舗</th>
          <th className={clsx(TH, "text-right")}>物件件数</th>
          <th className={clsx(TH, "text-right")}>配布枚数</th>
          <th className={clsx(TH, "text-right")}>1 物件あたり</th>
          <th className={clsx(TH, "text-right")}>目標</th>
          <th className={clsx(TH, "text-left")}>達成</th>
          <th className={clsx(TH, "text-right")}>前週 (物件・1 物件あたり)</th>
          <th className={clsx(TH, "text-right")}>前週との差</th>
        </tr>
      </thead>
      <tbody>
        {report.stores.map((r) => {
          const p = prev.get(r.storeId);
          const all = r.storeId === "all";
          return (
            <tr key={r.storeId} className={clsx("border-t border-line", all && "bg-subtle/60 font-semibold")} data-store={r.storeId}>
              <td className={TD}>{all ? "全店" : names.store(r.storeId)}</td>
              <td className={clsx(TD, "text-right tnum")}>
                {n0(r.properties)}
                {r.notPosted > 0 && <span className="ml-1 text-[11px] font-normal text-ink-3">(配れず {r.notPosted})</span>}
              </td>
              <td className={clsx(TD, "text-right tnum")}>{n0(r.sheets)}</td>
              <td className={clsx(TD, "text-right tnum text-base font-semibold", print && "text-[12px]")}>{avgText(r.avg)}</td>
              <td className={clsx(TD, "text-right tnum")}>{all ? "" : r.target !== undefined ? `${r.target.toFixed(1)} 枚` : "-"}</td>
              <td className={TD}>{all ? "" : <Judge row={r} print={print} />}</td>
              <td className={clsx(TD, "text-right tnum text-ink-2")}>{p ? `${n0(p.properties)} 件・${avgText(p.avg)}` : "-"}</td>
              <td className={clsx(TD, "text-right tnum")}>{diffText(r.avg, p?.avg)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** 担当者別 (引取・現地見積に行った物件・配った枚数) */
export function PostingStaffTable({ report, names, print }: { report: PostingKpiReport; names: PostingNames; print?: boolean }) {
  const prev = new Map(report.prevStaff.map((r) => [r.userId, r]));
  const rows: StaffPostingStat[] = report.staff;
  if (!rows.length) return <p className="px-3 py-4 text-sm text-ink-3">この週に配った物件・引取・現地見積の担当がありません。</p>;
  return (
    <table className={clsx("w-full", print ? "text-[11px]" : "min-w-[720px] text-sm")} data-testid="posting-staff">
      <thead>
        <tr className="bg-subtle text-xs text-ink-2">
          <th className={clsx(TH, "text-left")}>担当者</th>
          <th className={clsx(TH, "text-left")}>所属</th>
          <th className={clsx(TH, "text-right")}>物件件数 (引取・現地見積)</th>
          <th className={clsx(TH, "text-right")}>配布枚数</th>
          <th className={clsx(TH, "text-right")}>1 物件あたり</th>
          <th className={clsx(TH, "text-right")}>個人の目標</th>
          <th className={clsx(TH, "text-left")}>達成</th>
          <th className={clsx(TH, "text-right")}>前週 (物件・1 物件あたり)</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const p = prev.get(r.userId);
          return (
            <tr key={r.userId} className="border-t border-line" data-user={r.userId}>
              <td className={TD}>{names.user(r.userId)}</td>
              <td className={clsx(TD, "text-ink-2")}>{names.userStore(r.userId)}</td>
              <td className={clsx(TD, "text-right tnum")}>{n0(r.properties)}</td>
              <td className={clsx(TD, "text-right tnum")}>{n0(r.sheets)}</td>
              <td className={clsx(TD, "text-right tnum font-semibold")}>{avgText(r.avg)}</td>
              <td className={clsx(TD, "text-right tnum")}>{r.target !== undefined ? `${r.target.toFixed(1)} 枚` : ""}</td>
              <td className={TD}>{r.target !== undefined ? <Judge row={r} print={print} /> : ""}</td>
              <td className={clsx(TD, "text-right tnum text-ink-2")}>{p ? `${n0(p.properties)} 件・${avgText(p.avg)}` : "-"}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** 週ごとの推移 (店舗 × 週。セル = 1 物件あたり (物件件数)) */
export function PostingTrendTable({ report, names, print, weekHref }: { report: PostingKpiReport; names: PostingNames; print?: boolean; weekHref?: (from: string) => string }) {
  const ids = [...new Set(report.trend.flatMap((w) => w.stores.map((s) => s.storeId)))];
  return (
    <table className={clsx("w-full", print ? "text-[10px]" : "min-w-[720px] text-sm")} data-testid="posting-trend">
      <thead>
        <tr className="bg-subtle text-xs text-ink-2">
          <th className={clsx(TH, "text-left")}>店舗</th>
          {report.trend.map((w) => (
            <th key={w.from} className={clsx(TH, "text-right whitespace-nowrap", w.from === report.from && "text-accent-ink")}>
              {weekHref && !print ? <Link href={weekHref(w.from)} className="hover:underline">{md(w.from)}〜</Link> : `${md(w.from)}〜`}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {ids.map((id) => (
          <tr key={id} className={clsx("border-t border-line", id === "all" && "bg-subtle/60 font-semibold")}>
            <td className={TD}>{id === "all" ? "全店" : names.store(id)}</td>
            {report.trend.map((w) => {
              const s = w.stores.find((x) => x.storeId === id);
              return (
                <td key={w.from} className={clsx(TD, "text-right tnum", s?.achieved === true && "text-good-ink", s?.achieved === false && "text-critical-ink")}>
                  {s && s.properties ? (
                    <>
                      {avgText(s.avg)}
                      <span className="ml-0.5 text-[10px] font-normal text-ink-3">({s.properties})</span>
                    </>
                  ) : (
                    <span className="text-ink-3">-</span>
                  )}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** その週の物件の明細 */
export function PostingPropertyTable({ report, names, print, links }: { report: PostingKpiReport; names: PostingNames; print?: boolean; links?: boolean }) {
  if (!report.properties.length) return <p className="px-3 py-4 text-sm text-ink-3">この週に配った日のある物件はありません。</p>;
  return (
    <table className={clsx("w-full", print ? "text-[10px]" : "min-w-[860px] text-sm")} data-testid="posting-properties">
      <thead>
        <tr className="bg-subtle text-xs text-ink-2">
          <th className={clsx(TH, "text-left")}>配った日</th>
          <th className={clsx(TH, "text-left")}>店舗</th>
          <th className={clsx(TH, "text-left")}>受注</th>
          <th className={clsx(TH, "text-left")}>お客様</th>
          <th className={clsx(TH, "text-left")}>配った人・枚数</th>
          <th className={clsx(TH, "text-right")}>計</th>
          <th className={clsx(TH, "text-left")}>地域</th>
          <th className={clsx(TH, "text-left")}>引取・現地見積</th>
        </tr>
      </thead>
      <tbody>
        {report.properties.map((p) => (
          <tr key={p.orderId} className="border-t border-line align-top">
            <td className={clsx(TD, "whitespace-nowrap tnum")}>{md(p.date)}</td>
            <td className={TD}>{names.store(p.storeId)}</td>
            <td className={clsx(TD, "whitespace-nowrap")}>{links ? <Link href={`/orders/${p.orderId}#work-staff`} className="text-accent-ink hover:underline">{p.number}</Link> : p.number}</td>
            <td className={TD}>{names.customerVisible(p.storeId) ? p.customerName || "-" : <span className="text-ink-3">(閲覧の範囲外)</span>}</td>
            <td className={TD}>{p.status === "none" ? <span className="text-warn-ink">配れなかった</span> : p.entries.map((e) => `${names.user(e.userId)} ${n0(e.count)}`).join("・")}</td>
            <td className={clsx(TD, "text-right tnum")}>{n0(p.sheets)}</td>
            <td className={clsx(TD, "text-ink-2")}>{p.area ?? ""}</td>
            <td className={clsx(TD, "text-ink-2")}>{p.visitors.length ? p.visitors.map((id) => names.user(id)).join("・") : "-"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
