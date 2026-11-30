import type { ReactNode } from "react";
import type { GanttPage } from "@/lib/costing/koutei";

/**
 * 工程表の表 (お客様の「工事予定日・工程表.xlsx」の工程表のシートと同じ形)。
 * 1 枚 = 18 日。左の列 = 工事の見出し、日付の列に棒 (工程の名前)。休業日は灰色。画面の確かめと印刷 (/print/koutei/<ID>) で共通。
 * フックを使わないので、サーバーの画面でも画面の部品の中でも使える
 */

export interface KouteiChartMeta {
  customer: string;
  site: string;
  orderNumber?: string;
  staff: string;
  remarks: string;
  company: string;
}

const MIN_ROWS = 8;

export function KouteiChart({ pages, meta, print }: { pages: GanttPage[]; meta: KouteiChartMeta; print?: boolean }) {
  if (!pages.length) return <p className="text-sm text-ink-3">工程がありません。</p>;
  return (
    <div className={print ? "" : "space-y-4"}>
      {pages.map((pg, pi) => (
        <section key={pi} className={print ? "koutei-page mx-auto bg-white px-[10mm] py-[8mm] text-[11px] text-black" : "overflow-x-auto rounded-lg border border-line bg-white p-3 text-[11px]"} data-testid="koutei-page">
          <div className={print ? "" : "min-w-[760px]"}>
            <h2 className="mb-1 text-center text-[20px] font-semibold tracking-[0.6em]">工程表{pages.length > 1 ? <span className="ml-2 text-[11px] font-normal tracking-normal">({pi + 1}/{pages.length})</span> : null}</h2>
            <div className="grid grid-cols-[1fr_2fr_1.2fr] items-end gap-2 border-b border-black pb-1">
              <div className="text-[15px] font-semibold">{meta.customer} 様</div>
              <div className="text-[12px]">工事場所：{meta.site}</div>
              <div className="text-right text-[13px] font-semibold">株式会社　一畳屋</div>
            </div>
            <div className="mb-1 flex justify-end gap-6 pt-1 text-[12px]">
              <span>工事№ {meta.orderNumber ?? ""}</span>
              <span>担当者　：　{meta.staff}</span>
            </div>
            <table className="w-full table-fixed border-collapse">
              <colgroup>
                <col style={{ width: "19%" }} />
                {pg.days.map((d) => (
                  <col key={d.date} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th rowSpan={2} className="border border-black bg-[#f3f6fb] px-1 font-medium">工事</th>
                  {pg.days.map((d, i) => (
                    <th key={d.date} className={`border border-black px-0 py-0.5 text-center font-normal tnum ${d.closed ? "bg-[#e5e7eb]" : ""}`}>
                      {i === 0 || d.day === 1 ? `${d.month}/${d.day}` : d.day}
                    </th>
                  ))}
                </tr>
                <tr>
                  {pg.days.map((d) => (
                    <th key={d.date} className={`border border-black px-0 py-0.5 text-center font-normal ${d.wd === "日" ? "text-[#b91c1c]" : d.wd === "土" ? "text-[#1d4ed8]" : ""} ${d.closed ? "bg-[#e5e7eb]" : ""}`}>
                      {d.wd}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...pg.rows, ...Array.from({ length: Math.max(0, MIN_ROWS - pg.rows.length) }, () => null)].map((row, ri) => {
                  const cells: ReactNode[] = [];
                  let c = 0;
                  const bars = row?.bars ?? [];
                  while (c < pg.days.length) {
                    const b = bars.find((x) => x.col === c);
                    if (b) {
                      cells.push(
                        <td key={c} colSpan={b.span} className="border border-black p-0.5 align-middle">
                          <div className="flex h-[18px] items-center justify-center overflow-hidden whitespace-nowrap rounded-sm border border-[#2563eb] bg-[#dbeafe] px-0.5 text-[10px] leading-none text-[#1e3a8a]" title={b.label}>
                            {b.cont === "left" || b.cont === "both" ? "◀ " : ""}
                            {b.label}
                            {b.cont === "right" || b.cont === "both" ? " ▶" : ""}
                          </div>
                        </td>,
                      );
                      c += b.span;
                    } else {
                      cells.push(<td key={c} className={`h-[24px] border border-black ${pg.days[c].closed ? "bg-[#e5e7eb]" : ""}`} />);
                      c++;
                    }
                  }
                  return (
                    <tr key={ri} data-testid={row ? "koutei-row" : undefined}>
                      <td className="border border-black px-1 text-[11px] leading-tight">{row?.first ? row.group : ""}</td>
                      {cells}
                    </tr>
                  );
                })}
                <tr>
                  <td className="border border-black px-1 align-top">備考</td>
                  <td colSpan={pg.days.length} className="h-[48px] whitespace-pre-wrap border border-black px-1 align-top">{meta.remarks}</td>
                </tr>
              </tbody>
            </table>
            <div className="mt-1 text-right text-[12px]">{meta.company}</div>
          </div>
        </section>
      ))}
    </div>
  );
}
