import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewAllTidyChecks, canViewTidyCheck } from "@/lib/auth/permissions";
import { TIDY_SHEET_LEGEND, tidyItemPrintLabel, tidySheetDays, tidySheetDefaultMonth, tidySheetLines, tidySheetPages, tidyStoreSheet } from "@/lib/tidy-sheet";
import { isClosedDay } from "@/lib/schedule-capacity";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

/** 整理整頓チェックシートの印刷 (A4 横。区画ごとに 1 枚・月の日付・曜日と週ごとの当番を自動。空欄に手で〇△×) */
export default async function TidySheetPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = await syncDb();
  const stores = db.stores.filter((s) => s.kind === "store" && (canViewAllTidyChecks(user) || canViewTidyCheck(user, { storeId: s.id })));
  if (!stores.length) redirect("/kpi/tidy");
  const storeId = sp.store && stores.some((s) => s.id === sp.store) ? sp.store : stores[0]!.id;
  const month = /^\d{4}-\d{2}$/.test(sp.month ?? "") ? sp.month! : tidySheetDefaultMonth();
  const store = stores.find((s) => s.id === storeId)!;
  const sheet = tidyStoreSheet(db, storeId);
  // 会社の休業日の列は灰色 (チェックしない日が分かるように)
  const days = tidySheetDays(month).map((d) => ({ ...d, closed: isClosedDay(db, d.date) }));
  const pages = tidySheetPages(sheet, db.users, month);
  const back = `/kpi/tidy/sheet?store=${storeId}&month=${month}`;
  const titleMonth = `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{`
        @page { size: A4 landscape; margin: 8mm; }
        .ts th, .ts td { border: 1px solid #666; padding: 1px 2px; }
        .ts .item { text-align: left; white-space: nowrap; }
        .ts .cell { width: 6.2mm; height: 5.5mm; }
        .ts .wk { font-size: 7px; line-height: 1; }
        .ts .sun { color: #b91c1c; }
        .ts .sat { color: #1d4ed8; }
        .ts tr { break-inside: avoid; }
        .ts .closed { background: #e5e7eb; }
        .ts .grp td { background: #f3f4f6; font-weight: 600; text-align: left; }
        .ts .duty th { font-weight: 600; font-size: 10px; }
        .ts-page + .ts-page { break-before: page; }
      `}</style>
      <PrintToolbar backHref={back} />
      <div className="mx-auto w-[287mm] max-w-full bg-white px-[5mm] py-[5mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        {!days.length ? (
          <p className="text-sm text-critical">月 (YYYY-MM) を指定してください。</p>
        ) : (
          pages.map((page, pi) => (
            <div key={page.area ?? "_"} className={`ts-page ${pi ? "mt-6 print:mt-0" : ""}`} data-testid="tidy-print-page">
              <div className="mb-1 flex flex-wrap items-end justify-between gap-2">
                <h1 className="text-base font-semibold tracking-wide">
                  {titleMonth}　{store.name}　{page.area ? `${page.area}　` : ""}整理整頓チェックシート
                </h1>
                <p className="text-[10px] text-ink-2">
                  {TIDY_SHEET_LEGEND.map((l) => (
                    <span key={l.mark} className="mr-3">
                      {l.mark} {l.label}
                    </span>
                  ))}
                </p>
              </div>
              <table className="ts w-full border-collapse text-[9px]">
                <thead>
                  {page.weeks && (
                    <tr className="duty">
                      <th className="item">当番</th>
                      {page.weeks.map((w) => (
                        <th key={w.from} colSpan={w.days}>{w.name}</th>
                      ))}
                    </tr>
                  )}
                  <tr className="bg-subtle">
                    <th className="item min-w-[4.5rem]">項目</th>
                    {days.map((d) => (
                      <th key={d.date} className={`cell ${d.closed ? "closed" : ""} ${d.weekday === "日" ? "sun" : d.weekday === "土" ? "sat" : ""}`}>
                        <div>{d.day}</div>
                        <div className="wk">{d.weekday}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {tidySheetLines(page.items).map((line, li) =>
                    line.kind === "group" ? (
                      <tr key={`g${li}`} className="grp">
                        <td colSpan={days.length + 1}>{line.label}</td>
                      </tr>
                    ) : (
                      <tr key={line.item.key}>
                        <td className="item">{tidyItemPrintLabel(line.item, sheet, db.users)}</td>
                        {days.map((d) => (
                          <td key={d.date} className={`cell ${d.closed ? "closed" : ""}`} />
                        ))}
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
          ))
        )}
        {!sheet.items.length && <p className="mt-2 text-sm text-critical">この店舗のチェック項目がありません。KPI → 整理整頓 → チェックシート で登録してください。</p>}
      </div>
    </div>
  );
}
